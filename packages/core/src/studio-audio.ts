import { z } from "zod";
import type { StudioClip, StudioTake, StudioTimeline } from "./studio.ts";

const ms = z.number().min(0).max(86_400_000);
const ramp = z.object({ offsetMs: ms, durationMs: ms.positive() }).strict();
const db = z.number().min(-60).max(12);
export const studioVoiceoverLimit = 32;

// A shortened ramp may end below unity only at the cut itself.
function validRamp(clock: z.infer<typeof ramp> | undefined, fadeMs: number | undefined, length: number) {
  if (!clock) return true;
  const remaining = clock.durationMs - clock.offsetMs;
  return remaining > 0 && fadeMs === Math.min(length, remaining);
}

// Added material is pinned to the finished programme clock. The media itself
// stays in the authorized Studio library, including after a punch-in or undo.
export const StudioAudioRegion = z
  .object({
    path: z
      .string()
      .max(512)
      .regex(/^\.ramulus-studio\/library\/sa-[a-f0-9-]{36}\/[^/\\\p{Cc}]+$/u)
      .refine((p) => ![".", "..", "asset.json"].includes(p.split("/").at(-1) ?? "")),
    startMs: ms,
    durationMs: ms.optional(),
    inMs: ms,
    outMs: ms,
    gainDb: db.optional(),
    fadeInMs: ms.optional(),
    fadeOutMs: ms.optional(),
    // Only a punch-in through an active fade needs its original ramp clock.
    fadeInRamp: ramp.optional(),
    fadeOutRamp: ramp.optional(),
  })
  .strict()
  .refine(
    (r) =>
      r.inMs < r.outMs &&
      r.outMs <= (r.durationMs ?? 86_400_000) &&
      r.startMs + (r.outMs - r.inMs) <= 86_400_000 &&
      (r.fadeInMs ?? 0) + (r.fadeOutMs ?? 0) <= r.outMs - r.inMs &&
      validRamp(r.fadeInRamp, r.fadeInMs, r.outMs - r.inMs) &&
      validRamp(r.fadeOutRamp, r.fadeOutMs, r.outMs - r.inMs),
  );
export type StudioAudioRegion = z.infer<typeof StudioAudioRegion>;

type AudioTiming = Pick<StudioAudioRegion, "startMs" | "inMs" | "outMs">;

export function studioAudioEnd(r: AudioTiming) {
  return r.startMs + (r.outMs - r.inMs);
}

const options = {
  primaryMuted: z.boolean().optional(),
  systemMuted: z.boolean().optional(),
  denoise: z.boolean().optional(),
  background: StudioAudioRegion.optional(),
  backgroundMuted: z.boolean().optional(),
  ducking: z.boolean().optional(),
  voiceovers: z
    .array(StudioAudioRegion)
    .max(studioVoiceoverLimit)
    .refine((rs) =>
      rs.every((r, i) => {
        const previous = rs[i - 1];
        return !previous || r.startMs >= studioAudioEnd(previous);
      }),
    )
    .optional(),
};

export const StudioMix = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal(["legacy", "equal"]), ...options }).strict(),
  z.object({ mode: z.literal("custom"), primaryDb: db, systemDb: db, ...options }).strict(),
]);
export type StudioMix = z.infer<typeof StudioMix>;
export type StudioAudioBus = "primary" | "system" | "background";

export const studioAudio = {
  sampleRate: 48_000,
  secondary: 0.24,
  click: { duration: 0.04, level: 0.052, decay: 160, low: 1150, high: 2270, limit: 64 },
  gate: { threshold: 0.012, ratio: 2, attack: 3, release: 180, range: 0.08 },
  duck: { threshold: 0.025, ratio: 4, attack: 20, release: 300 },
} as const;

export function studioGain(db: number) {
  return 10 ** (db / 20);
}

type Sources = Pick<StudioTake, "mic" | "screen" | "system" | "hasAudio">;
export function studioAudioSources(take: Sources) {
  const primary = take.mic ?? (take.hasAudio ? take.screen : undefined);
  const system = take.system === primary ? undefined : take.system;
  return { primary, system, embedded: !!primary && primary === take.screen };
}

// A muted primary is still present. Muting must never change the other
// channel's gain. Keep the exact legacy factor until the user edits a fader.
export function studioMixLevels(mix: StudioMix | undefined, hasPrimary: boolean) {
  if (mix?.mode === "custom") return { primaryDb: mix.primaryDb, systemDb: mix.systemDb };
  return { primaryDb: 0, systemDb: hasPrimary && mix?.mode !== "equal" ? 20 * Math.log10(studioAudio.secondary) : 0 };
}

export function studioMixRegions(mix?: StudioMix) {
  return [...(mix?.voiceovers ?? []), ...(mix?.background ? [mix.background] : [])];
}

export function studioTrimAudio(r: StudioAudioRegion, patch: Partial<StudioAudioRegion>): StudioAudioRegion {
  const next = { ...r, ...patch };
  const length = next.outMs - next.inMs;
  if (next.fadeInMs !== undefined) next.fadeInMs = Math.min(next.fadeInMs, length);
  if (next.fadeOutMs !== undefined) next.fadeOutMs = Math.min(next.fadeOutMs, length - (next.fadeInMs ?? 0));
  // A trim can expose material beyond a punched ramp or remove it entirely.
  if (!validRamp(next.fadeInRamp, next.fadeInMs, length)) delete next.fadeInRamp;
  if (!validRamp(next.fadeOutRamp, next.fadeOutMs, length)) delete next.fadeOutRamp;
  return next;
}

// Measure both fades from their own edge. Repeated cuts advance the
// original clock, even when the entire surviving piece lies inside a ramp.
function sliceVoice(r: StudioAudioRegion, startMs: number, endMs: number): StudioAudioRegion {
  const head = startMs - r.startMs;
  const tail = studioAudioEnd(r) - endMs;
  const next = { ...r, startMs, inMs: r.inMs + head, outMs: r.outMs - tail };
  const length = next.outMs - next.inMs;
  for (const [fade, clock, removed] of [
    ["fadeInMs", "fadeInRamp", head],
    ["fadeOutMs", "fadeOutRamp", tail],
  ] as const) {
    const original = r[fade] ?? 0;
    if (!original || (!removed && original <= length)) continue;
    const offsetMs = (r[clock]?.offsetMs ?? 0) + removed;
    const durationMs = r[clock]?.durationMs ?? original;
    next[fade] = Math.min(length, Math.max(0, durationMs - offsetMs));
    if (next[fade]) next[clock] = { offsetMs, durationMs };
    else delete next[clock];
  }
  return next;
}

// Only the explicitly accepted interval replaces earlier narration. Preserve
// both sides, including the source offset of the surviving tail.
function remainingVoiceovers(mix: StudioMix, region: AudioTiming) {
  const end = studioAudioEnd(region);
  const voiceovers: StudioAudioRegion[] = [];
  for (const r of mix.voiceovers ?? []) {
    if (studioAudioEnd(r) <= region.startMs || r.startMs >= end) voiceovers.push(r);
    else {
      if (r.startMs < region.startMs) voiceovers.push(sliceVoice(r, r.startMs, region.startMs));
      if (studioAudioEnd(r) > end) voiceovers.push(sliceVoice(r, end, studioAudioEnd(r)));
    }
  }
  return voiceovers;
}

export function studioCanReplaceVoiceover(mix: StudioMix, region: AudioTiming) {
  return remainingVoiceovers(mix, region).length < studioVoiceoverLimit;
}

export function studioReplaceVoiceover(mix: StudioMix, region: StudioAudioRegion): StudioMix {
  const voiceovers = remainingVoiceovers(mix, region);
  voiceovers.push(region);
  return StudioMix.parse({ ...mix, voiceovers: voiceovers.sort((a, b) => a.startMs - b.startMs) });
}

// The gate and sidechain span edits. Even a clip with only narration
// can key the compressor just before the background enters on the next cut.
export function studioMixDynamics(mix: StudioMix | undefined) {
  return {
    denoise: !!mix?.denoise && !mix.primaryMuted,
    ducking: !!(mix?.ducking && mix.background && !mix.backgroundMuted && !mix.primaryMuted),
  };
}

export function studioAudioPlan(
  timeline: Pick<StudioTimeline, "mix" | "clickSound">,
  take: Sources,
  clip: StudioClip,
  startMs: number,
  clicks: readonly { ms: number }[] = [],
) {
  const mix = timeline.mix;
  const sources = studioAudioSources(take);
  const lengthMs = (clip.endMs - clip.startMs) / clip.rate;
  const intersect = (r: StudioAudioRegion) => {
    const from = Math.max(startMs, r.startMs);
    const to = Math.min(startMs + lengthMs, studioAudioEnd(r));
    if (from >= to) return [];
    return [
      {
        region: r,
        fromMs: from - startMs,
        toMs: to - startMs,
        offsetMs: from - r.startMs,
        sourceMs: r.inMs + (from - r.startMs),
        gain: studioGain(r.gainDb ?? 0),
      },
    ];
  };
  const voiceovers = (mix?.voiceovers ?? []).flatMap(intersect);
  const bed = mix?.background && intersect(mix.background)[0];
  const background = clip.muted || mix?.backgroundMuted ? undefined : bed;
  const hasPrimary = !!sources.primary || voiceovers.length > 0;
  const primaryGain =
    clip.muted || mix?.primaryMuted || !hasPrimary ? 0 : mix?.mode === "custom" ? studioGain(mix.primaryDb) : 1;
  const systemGain =
    clip.muted || mix?.systemMuted || !sources.system
      ? 0
      : mix?.mode === "custom"
        ? studioGain(mix.systemDb)
        : // Voiceovers can start midway through a clip. A punch-in must not
          // change the level of a system-only take outside the accepted interval.
          mix?.mode === "equal" || !sources.primary
          ? 1
          : studioAudio.secondary;
  const taps =
    !clip.muted && !clip.cursorHidden && timeline.clickSound
      ? clicks
          .filter(({ ms }) => ms >= clip.startMs && ms < clip.endMs)
          .slice(0, studioAudio.click.limit)
          .map(({ ms }) => (ms - clip.startMs) / clip.rate)
      : [];
  return {
    sources,
    lengthMs,
    primaryGain,
    systemGain,
    voiceovers,
    taps,
    background,
    audible: !!(primaryGain || systemGain || background || taps.length),
    hasSource: hasPrimary || !!sources.system || !!bed,
    ...studioMixDynamics(mix),
  };
}

export type StudioAudioPlan = ReturnType<typeof studioAudioPlan>;
export type StudioAudioWindow = StudioAudioPlan["voiceovers"][number];

// Return the linear envelope on the original region clock so that a cut
// inside either ramp does not restart it.
export function studioFadeGain(r: StudioAudioRegion, atMs: number) {
  const length = r.outMs - r.inMs;
  const { fadeInRamp: head, fadeOutRamp: tail } = r;
  const up = r.fadeInMs ? (atMs + (head?.offsetMs ?? 0)) / (head?.durationMs ?? r.fadeInMs) : 1;
  const down = r.fadeOutMs ? (length - atMs + (tail?.offsetMs ?? 0)) / (tail?.durationMs ?? r.fadeOutMs) : 1;
  return Math.max(0, Math.min(1, up, down));
}
