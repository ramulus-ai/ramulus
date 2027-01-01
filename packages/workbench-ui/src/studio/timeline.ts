import { type StudioClip, type StudioSpeech, type StudioTimeline, studioCaptionForRange } from "@ramulus/core";

// Mirror the high-rate Studio screen clock. Skip one fully missed slot
// on short delays, then rejoin the nearest slot after a longer pause.
export function cameraFrameSlot(position: number, next: number) {
  if (position <= next - 1) return;
  if (position < next + 1) return next;
  return position < next + 2 ? next + 1 : Math.round(position);
}

// Keep the media clock independent of the editor tree. Only the timecode,
// ruler and visible frame-dependent effects need updates on every tick.
export function createPlayhead() {
  let ms = 0;
  let selected = 0;
  let scrubbing = false;
  const listeners = new Set<() => void>();
  const selections = new Set<() => void>();
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    subscribeSelection(listener: () => void) {
      selections.add(listener);
      return () => {
        selections.delete(listener);
      };
    },
    read(clip: StudioClip) {
      return Math.max(clip.startMs, Math.min(ms, clip.endMs));
    },
    index: () => selected,
    scrubbing: () => scrubbing,
    setScrubbing(next: boolean) {
      if (scrubbing === next) return;
      scrubbing = next;
      for (const listener of listeners) listener();
    },
    // Publish clip and clock together. Setting them independently made a
    // cross-cut seek decode the previous clip's out point before the target.
    seek(next: number, index = selected) {
      if (next === ms && index === selected) return;
      const changed = selected !== index;
      selected = index;
      ms = next;
      for (const listener of listeners) listener();
      if (changed) for (const listener of selections) listener();
    },
  };
}
export type Playhead = ReturnType<typeof createPlayhead>;

export const duration = (clip: StudioClip) => (clip.endMs - clip.startMs) / clip.rate;

export function segments(clips: StudioClip[]) {
  let total = 0;
  const spans = clips.map((clip) => {
    const start = total;
    total += duration(clip);
    return { clip, start, end: total };
  });
  return { spans, total };
}

// A trim can land entirely in a gap between words. Recover its cue only
// while the draft history still proves a timed trim emptied this clip.
// An explicit deletion at the same bounds or a new clip stops the search.
export function captionBeforeGap(
  clip: StudioClip | undefined,
  past: StudioTimeline[],
  speech: readonly StudioSpeech[],
) {
  if (!clip || clip.caption !== undefined || !speech.length) return;
  let gap = clip;
  for (let i = past.length - 1; i >= 0; i--) {
    const prior = past[i]?.clips.find((c) => c.id === clip.id);
    if (!prior || prior.take !== clip.take) return;
    if (prior.caption !== undefined) {
      if (
        prior.startMs > gap.startMs ||
        prior.endMs < gap.endMs ||
        (prior.startMs === gap.startMs && prior.endMs === gap.endMs)
      )
        return;
      if (studioCaptionForRange(prior, speech, gap)?.text === "" && studioCaptionForRange(prior, speech)?.text)
        return prior;
      return;
    }
    gap = prior;
  }
}

// Keep effects anchored to source frames when trimming and retiming. The
// renderer interprets zoom offsets in the local output clock of each clip.
export function trim(
  clip: StudioClip,
  startMs: number,
  endMs: number,
  rate = clip.rate,
  speech?: readonly StudioSpeech[],
  captionSource?: StudioClip,
): StudioClip {
  const { zoom, ...base } = clip;
  const next = { ...base, startMs, endMs, rate };
  if (speech && (startMs !== clip.startMs || endMs !== clip.endMs)) {
    const source =
      clip.caption === undefined && captionSource?.id === clip.id && captionSource.take === clip.take
        ? captionSource
        : clip;
    const caption = studioCaptionForRange(source, speech, next);
    if (caption) next.caption = caption.text || undefined;
  }
  if (!zoom) return next;
  const map = (ms: number) => Math.round((ms * clip.rate + clip.startMs - startMs) / rate);
  const from = Math.max(0, map(zoom.startMs ?? 0));
  const to = Math.min(duration(next), map(zoom.endMs ?? duration(clip)));
  if (from >= to) return next;
  return { ...next, zoom: { ...zoom, startMs: from, endMs: to } };
}

export function cutSpeech(clips: StudioClip[], index: number, speech: StudioSpeech, newId: string) {
  const clip = clips[index];
  if (!clip || clip.locked || clip.take !== speech.take || clip.startMs >= speech.endMs || clip.endMs <= speech.startMs)
    return clips;
  const keep: StudioClip[] = [];
  if (clip.startMs < speech.startMs) keep.push(trim(clip, clip.startMs, speech.startMs));
  if (speech.endMs < clip.endMs)
    keep.push({ ...trim(clip, speech.endMs, clip.endMs), id: keep.length ? newId : clip.id });
  if (keep.length === 0 && clips.length === 1) return clips;
  return clips.toSpliced(
    index,
    1,
    ...keep.map((part) => {
      const { caption, ...rest } = part;
      return caption && caption === speech.text ? rest : part;
    }),
  );
}

export function splitClip(
  clips: StudioClip[],
  index: number,
  sourceMs: number,
  id: string,
  speech?: readonly StudioSpeech[],
) {
  const clip = clips[index];
  if (!clip || clip.locked || sourceMs <= clip.startMs || sourceMs >= clip.endMs) return clips;
  return clips.toSpliced(index, 1, trim(clip, clip.startMs, sourceMs, clip.rate, speech), {
    ...trim(clip, sourceMs, clip.endMs, clip.rate, speech),
    id,
  });
}

export type StudioHistory = { past: StudioTimeline[]; present: StudioTimeline; future: StudioTimeline[] };
export function historyOf(present: StudioTimeline): StudioHistory {
  return { past: [], present, future: [] };
}
type Adjustment = { start: StudioTimeline; adjusted: StudioTimeline };
export function edit(
  state: StudioHistory,
  action: StudioTimeline | Adjustment | { reset: StudioTimeline } | "undo" | "redo",
): StudioHistory {
  const { past, present, future } = state;
  if (action === "undo") {
    const prev = past.at(-1);
    return prev ? { past: past.slice(0, -1), present: prev, future: [present, ...future] } : state;
  }
  if (action === "redo") {
    const next = future[0];
    return next ? { past: [...past, present], present: next, future: future.slice(1) } : state;
  }
  if ("reset" in action) return historyOf(action.reset);
  // A drag previews every input but owns just one undo step. Never merge across an intervening edit.
  if ("adjusted" in action) {
    if (past.at(-1) === action.start && !future.length) return { ...state, present: action.adjusted };
    return edit(state, action.adjusted);
  }
  return action === present ? state : { past: [...past.slice(-49), present], present: action, future: [] };
}

export function position(clientX: number, clientY: number, rect: DOMRect) {
  const ratio = (value: number) => Math.max(0, Math.min(1, value));
  return {
    x: ratio((clientX - rect.left) / Math.max(1, rect.width)),
    y: ratio((clientY - rect.top) / Math.max(1, rect.height)),
  };
}

export const defaultCamera = { layout: "overlay", x: 0.96, y: 0.96, size: 0.21, zoomFactor: 0.67 } as const;

/** Resolve a position on the whole edit. Only the final right edge is inclusive while scrubbing. */
export function locate(spans: ReturnType<typeof segments>["spans"], time: number) {
  let i = 0,
    last = spans.length - 1;
  while (i < last) {
    const middle = (i + last) >>> 1;
    if (time < (spans[middle]?.end ?? Infinity)) last = middle;
    else i = middle + 1;
  }
  const span = spans[i];
  if (!span) return;
  const { clip, start } = span;
  return { index: i, ms: Math.max(clip.startMs, Math.min(clip.endMs, clip.startMs + (time - start) * clip.rate)) };
}

/** Source trim and independent zoom handles share the output ruler, not the same units. */
export function dragTrim(
  clip: StudioClip,
  limit: number,
  edge: "left" | "right",
  delta: number,
  fps: StudioTimeline["fps"],
  speech?: readonly StudioSpeech[],
  captionSource?: StudioClip,
) {
  const minimum = Math.min(clip.endMs - clip.startMs, Math.ceil((1000 / fps) * clip.rate));
  const d = Math.round(delta * clip.rate);
  if (clip.locked || !d) return clip;
  const left = edge === "left" ? Math.max(0, Math.min(clip.endMs - minimum, clip.startMs + d)) : clip.startMs;
  const right = edge === "right" ? Math.min(limit, Math.max(clip.startMs + minimum, clip.endMs + d)) : clip.endMs;
  return left === clip.startMs && right === clip.endMs
    ? clip
    : trim(clip, left, right, clip.rate, speech, captionSource);
}

export function dragZoom(clip: StudioClip, part: "left" | "right" | "move", delta: number) {
  const z = clip.zoom;
  if (!z || clip.locked || !delta) return clip;
  const length = duration(clip);
  const start = z.startMs ?? 0,
    end = z.endMs ?? length;
  const shortest = Math.min(120, end - start);
  const shift = Math.max(-start, Math.min(length - end, delta));
  const startMs =
    part === "move" ? start + shift : part === "left" ? Math.max(0, Math.min(start + delta, end - shortest)) : start;
  const endMs =
    part === "move"
      ? Math.min(length, end + shift)
      : part === "right"
        ? Math.min(length, Math.max(end + delta, start + shortest))
        : end;
  if (startMs === start && endMs === end) return clip;
  return { ...clip, zoom: { ...z, startMs, endMs } };
}

const digits = new Map<string, Intl.NumberFormat>();
export function timecode(ms: number, locale: string, centis: boolean | "ms" = true) {
  const exact = Math.max(0, Math.round(ms));
  const n = centis === "ms" ? Math.floor(exact / 10) : Math.max(0, Math.round(ms / 10));
  let format = digits.get(locale);
  if (!format) {
    format = new Intl.NumberFormat(locale, { minimumIntegerDigits: 2, useGrouping: false });
    digits.set(locale, format);
  }
  const d = format.format;
  const hours = Math.floor(n / 360000);
  return `${hours ? `${d(hours)}:` : ""}${d(Math.floor(n / 6000) % 60)}:${d(Math.floor(n / 100) % 60)}${centis ? `.${d(n % 100)}` : ""}${centis === "ms" ? d(exact % 10).slice(-1) : ""}`;
}
