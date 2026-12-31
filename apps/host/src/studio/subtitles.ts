import { type StudioSpeech, studioCaptionWords } from "@ramulus/core";

// Import a plain-text transcript. Reject the entire file on ambiguity: a
// partially imported timeline could incorrectly classify speech as silence.
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_CUES = 900;
const MAX_TEXT = 1200;
const FINAL_FRAME_MS = 40;

// The recognizer's clock is in seconds from the start of the submitted
// window. Some models give only starts. In that case a token stays active
// until the next timestamp (or the end of this VAD range).
export function studioTokenTiming(
  cue: StudioSpeech,
  tokens: unknown,
  timestamps: unknown,
  durations: unknown,
): StudioSpeech["words"] {
  if (
    !Array.isArray(tokens) ||
    !Array.isArray(timestamps) ||
    tokens.length !== timestamps.length ||
    !tokens.length ||
    tokens.length > MAX_TEXT ||
    (durations != null && (!Array.isArray(durations) || (durations.length && durations.length !== tokens.length)))
  )
    return;
  const words = [];
  for (const [i, token] of tokens.entries()) {
    const at = timestamps[i];
    const duration = Array.isArray(durations) ? durations[i] : undefined;
    if (typeof token !== "string" || !Number.isFinite(at) || (duration !== undefined && !Number.isFinite(duration)))
      return;
    const text = token.replace(/^▁/u, "").trim();
    const startMs = cue.startMs + Math.round(at * 1000);
    const next = timestamps[i + 1];
    if (next !== undefined && !Number.isFinite(next)) return;
    const endMs =
      duration !== undefined
        ? cue.startMs + Math.round((at + duration) * 1000)
        : next !== undefined
          ? cue.startMs + Math.round(next * 1000)
          : cue.endMs;
    // Skip only known metadata. Do not guess matches after vocabulary
    // correction, ITN, malformed boundaries or tokenization changes.
    if (text && !/^<\|[^|>]+\|>$/u.test(text)) words.push({ text, startMs, endMs });
  }
  return studioCaptionWords({ ...cue, words })?.map(({ text, startMs, endMs }) => ({ text, startMs, endMs }));
}

function invalid(): never {
  // Never echo a producer-controlled string, caption or path in Host errors.
  throw new Error("invalid_studio_subtitles");
}

function timestamp(value: string, vtt: boolean) {
  const match = /^(?:(\d{1,6}):)?([0-5]\d):([0-5]\d)([.,])(\d{3})$/.exec(value);
  if (!match || (vtt ? match[4] !== "." : !match[1])) invalid();
  return ((Number(match[1] ?? 0) * 60 + Number(match[2])) * 60 + Number(match[3])) * 1000 + Number(match[5]);
}

// Only accept inert layout hints from VTT. Studio computes its own safe
// placement. Timestamps, regions, script and stylesheet metadata cannot alter it.
const layout =
  /^(?:align:(?:start|center|middle|end|left|right)|(?:position|size|line):(?:100|\d{1,2})(?:\.\d{1,3})?%|line:-?\d{1,4})$/;
const metadata = /^(?:NOTE|REGION|STYLE|WEBVTT)(?:\s|$)|^X-TIMESTAMP-MAP/i;
const markup = /<\/?[a-zA-Z!?]|<\d+:|\{\\|--!?>/;

export function parseStudioSubtitles(text: string, take: string, durationMs: number): StudioSpeech[] {
  const duration = Math.floor(durationMs);
  if (!take.trim() || !Number.isSafeInteger(duration) || duration <= 0 || Buffer.byteLength(text, "utf8") > MAX_BYTES)
    invalid();
  const body = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  // Tabs and line breaks are the only supported control characters. Reject
  // invalid UTF-8 replacement markers, unpaired surrogates and bidi overrides.
  if (/[\p{Cs}\p{Bidi_Control}\uFEFF\uFFFD\u2028\u2029]/u.test(body) || /\p{Cc}/u.test(body.replace(/[\t\n]/g, "")))
    invalid();

  const vtt = /^WEBVTT(?:[ \t]|\n|$)/.test(body);
  const result: StudioSpeech[] = [];
  let first = true;
  let block: string[] = [];
  let blockUnits = 0;

  const flush = () => {
    if (!block.length) return;
    const lines = block;
    block = [];
    blockUnits = 0;
    const head = lines[0] ?? "";
    if (first && vtt) {
      if (lines.length !== 1 || head.length > 256 || markup.test(head)) invalid();
      first = false;
      return;
    }
    first = false;
    if (vtt && /^NOTE(?:\s|$)/.test(head) && lines.every((line) => !markup.test(line))) return;
    if (metadata.test(head) || result.length >= MAX_CUES) invalid();

    let at = 0;
    if (!head.includes("-->")) {
      if (vtt ? !/^[\p{L}\p{N}_. -]{1,128}$/u.test(head) : !/^\d{1,10}$/.test(head)) invalid();
      at++;
    }
    const timing = lines[at++];
    if (!timing || timing.length > 256) invalid();
    const [from, arrow, to, ...hints] = timing.split(/[ \t]+/);
    if (!from || arrow !== "-->" || !to || hints.some((hint) => !vtt || !layout.test(hint))) invalid();
    const startMs = timestamp(from, vtt);
    const end = timestamp(to, vtt);
    // Container duration may round down by one frame. Never move a start or
    // trim overlapping dialogue to accommodate a mismatched sidecar.
    if (
      startMs >= duration ||
      end <= startMs ||
      end > duration + FINAL_FRAME_MS ||
      startMs < (result.at(-1)?.endMs ?? 0)
    )
      invalid();
    const caption = lines
      .slice(at)
      .join(" ")
      .replace(/[ \t]+/g, " ");
    const endMs = Math.min(end, duration);
    const cue: StudioSpeech = { take, startMs, endMs, text: caption };
    // Allow only inert inline WebVTT time boundaries. A timed phrase
    // containing multiple words still falls back to sentence display.
    if (vtt && /<\d+:/u.test(caption)) {
      const words = [];
      let offset = 0,
        from = startMs;
      cue.text = "";
      for (const match of caption.matchAll(/<((?:\d{1,6}:)?\d\d:\d\d\.\d{3})>/gu)) {
        const at = timestamp(match[1] ?? "", true);
        const text = caption.slice(offset, match.index);
        if (at < from || at >= endMs || (offset && !text.trim()) || (text.trim() && at === from)) invalid();
        if (text.trim()) words.push({ text: text.trim(), startMs: from, endMs: at });
        cue.text += text;
        offset = match.index + match[0].length;
        from = at;
      }
      const tail = caption.slice(offset);
      if (!tail.trim()) invalid();
      words.push({ text: tail.trim(), startMs: from, endMs });
      cue.text = (cue.text + tail).replace(/ +/gu, " ").trim();
      if (studioCaptionWords({ ...cue, words })) cue.words = words;
    }
    if (!cue.text || cue.text.length > MAX_TEXT || markup.test(cue.text)) invalid();
    result.push(cue);
  };

  // Bound per-cue work even for adversarial files with millions of line breaks.
  for (const match of body.matchAll(/^.*$/gm)) {
    const line = match[0].trim();
    if (!line) flush();
    else {
      blockUnits += line.length;
      if (line.length > MAX_TEXT || blockUnits > MAX_TEXT + 384) invalid();
      block.push(line);
    }
  }
  flush();
  if (result.length === 0) invalid();
  return result;
}
