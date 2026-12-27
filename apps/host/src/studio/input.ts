import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type StudioCapture,
  type StudioProject,
  type StudioResult,
  StudioShortcuts,
  type StudioTake,
} from "@ramulus/core";
import { z } from "zod";

import { readPointer } from "./pointer.ts";
import type { StudioStore } from "./store.ts";

// The local manifest describes packets the driver actually received. A
// silent PCM sample is still a sample, and preroll is not a mid-take gap.
const pcmFrames = z.number().int().nonnegative().max(0x7fff_ffff);
const SystemAudio = z.object({
  sampleRate: z.number().int().min(8000).max(192000),
  frames: pcmFrames,
  firstSampleOffsetMs: z.number().min(-5000).max(5000),
  paddedFrames: pcmFrames,
  gapFrames: pcmFrames.optional(),
});

function systemAudioGap(stats: z.infer<typeof SystemAudio>, durationMs: number) {
  const { sampleRate, frames, paddedFrames, firstSampleOffsetMs, gapFrames } = stats;
  const lead = Math.max(0, Math.round((firstSampleOffsetMs * sampleRate) / 1000));
  const padding = paddedFrames - lead;
  if (paddedFrames >= frames || padding < 0 || (gapFrames !== undefined && gapFrames > padding)) return false;
  const ms = (frames * 1000) / sampleRate;
  if (ms + 500 < durationMs) return true;
  // Older drivers combined clock corrections and dropped packets. Allow
  // another 0.5% of the track length for accumulated rounding in that case.
  if (gapFrames === undefined) return (padding * 1000) / sampleRate > 500 + ms * 0.005;
  return gapFrames * 2 > sampleRate;
}

// A take may have a playable screen after an interrupted stop. Never infer
// either track from leftover files or a pending request.
export async function studioInputManifest(dir: string) {
  try {
    const file = join(dir, "studio.json");
    const info = await lstat(file);
    if (!info.isFile() || info.size > 512 * 1024) return null;
    const data = JSON.parse(await readFile(file, "utf8"));
    if (data?.version !== 1) return null;
    const hints = StudioShortcuts.safeParse(data.shortcuts);
    const system = SystemAudio.safeParse(data.system);
    return {
      screenStartedAtMs: Number.isSafeInteger(data.screenStartedAtMs) ? (data.screenStartedAtMs as number) : undefined,
      cursorEmbedded: data.cursorEmbedded !== false,
      shortcuts: hints.success ? hints.data : undefined,
      system: system.success ? system.data : undefined,
    };
  } catch {
    return null;
  }
}

function attachShortcuts(take: StudioTake, hints: StudioTake["shortcuts"]) {
  if (hints?.length && hints.every((h) => h.endMs <= Math.ceil(take.durationMs))) take.shortcuts = hints;
}

// The Host remembers choices, never device labels or input data. A native
// manifest alone is not consent to attach a track to a new take.
export function selectedTracks(capture: StudioCapture) {
  return {
    mic: capture.microphone,
    system: capture.systemAudio || !!capture.applicationAudio,
    cursor: !!capture.separateCursor,
    shortcuts: !!capture.shortcutHints,
  };
}
export type SelectedTracks = ReturnType<typeof selectedTracks>;

export async function attachStudioInputs(
  dir: string,
  store: StudioStore,
  take: StudioTake,
  meta: Awaited<ReturnType<typeof studioInputManifest>>,
  selected: SelectedTracks | undefined,
  project: StudioProject,
) {
  if (selected?.system && take.system && meta?.system && systemAudioGap(meta.system, take.durationMs))
    project.warnings.push("studio_system_audio_gap");
  // Older Hosts persisted only the finalized native manifest.
  // The sampler skips stationary moves. Preserve the operator's idle preference.
  take.cursorEmbedded = selected?.cursor === false || meta?.cursorEmbedded !== false;
  if (!take.cursorEmbedded) {
    const path = join(dir, "cursor.jsonl");
    const info = await lstat(path).catch(() => undefined);
    if (
      info?.isFile() &&
      info.size &&
      (await readPointer(path).catch(() => [])).some((s) => s.kind !== "leave" && s.ms <= take.durationMs)
    ) {
      take.events = await store.path(path);
      project.timeline.cursorHideIdle ??= false;
    }
  }
  if ((selected?.cursor || !take.cursorEmbedded) && !take.events) project.warnings.push("cursor_unavailable");
  if (selected?.shortcuts !== false) attachShortcuts(take, meta?.shortcuts);
  if (selected?.shortcuts && !take.shortcuts) project.warnings.push("studio_shortcuts_empty");
}

// Shortcut preferences are strict clip fields. Legacy readers and delegated
// sessions never receive shortcut samples or a timeline they cannot decode.
export function withoutShortcuts(result: StudioResult): StudioResult {
  const { shortcutHints: _capture, shortcutDisplay: _display, ...capabilities } = result.capabilities;
  return {
    ...result,
    capabilities,
    projects: !result.projects.some(
      (p) => p.takes.some((t) => t.shortcuts) || p.timeline.clips.some((c) => c.showShortcuts),
    )
      ? result.projects
      : result.projects.map((p) => {
          if (!p.takes.some((t) => t.shortcuts) && !p.timeline.clips.some((c) => c.showShortcuts)) return p;
          return {
            ...p,
            takes: p.takes.map(({ shortcuts: _hints, ...take }) => take),
            timeline: { ...p.timeline, clips: p.timeline.clips.map(({ showShortcuts: _show, ...clip }) => clip) },
          };
        }),
  };
}
