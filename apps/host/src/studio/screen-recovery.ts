import { createReadStream, createWriteStream } from "node:fs";
import { lstat, open, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import type { StudioProject, StudioTake } from "@ramulus/core";
import { recoveredCameraCutout } from "./camera-chunks.ts";
import { attachStudioInputs, studioInputManifest } from "./input.ts";
import { decodeScreen, probe } from "./media.ts";
import { inspectStudio } from "./render.ts";
import type { StudioStore } from "./store.ts";

// Recovery sidecars never authorize cursor, shortcut or media attachment.
async function checkpoint(path: string) {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.size > 512) return;
    const data = JSON.parse(await readFile(path, "utf8"));
    if (data?.version === 1) return data as { reason?: unknown; screenStartedAtMs?: unknown };
  } catch {
    // Older drivers leave no clock and use an empty interruption marker.
  }
}

// The final manifest may be lost independently of the screen. Stop, pause
// and restart must use the same verified origin for markers and camera PTS.
export async function screenStart(dir: string, request: number | undefined, final: number | undefined) {
  const verified = (ms: unknown) =>
    typeof ms === "number" &&
    Number.isSafeInteger(ms) &&
    ms > 0 &&
    (request === undefined || (ms >= request && ms - request <= 120000))
      ? ms
      : undefined;
  return verified(final) ?? verified((await checkpoint(join(dir, "studio.clock.json")))?.screenStartedAtMs);
}

export async function interruptionReason(store: StudioStore, source: string) {
  const path = await store.asset(source.replace(/recording\.mp4$/, "studio.interrupted")).catch(() => null);
  if (!path) return;
  const reason = (await checkpoint(path))?.reason;
  if (reason === "input" || reason === "microphone" || reason === "audio" || reason === "target" || reason === "screen")
    return reason;
}

// The native writer checkpoints fragmented MP4. A killed writer can leave a
// short mdat or a moof with no media. A successful metadata probe alone can
// include that incomplete fragment in its advertised duration.
async function screenBoundary(path: string) {
  const input = await open(path, "r");
  try {
    const { size } = await input.stat();
    const header = Buffer.alloc(16);
    let at = 0;
    let boundary = 0;
    let pending = false;
    while (at < size) {
      const { bytesRead } = await input.read(header, 0, 16, at);
      if (bytesRead < 8) break;
      const type = header.toString("latin1", 4, 8);
      const length = header.readUInt32BE();
      if (length === 1 && bytesRead < 16) break;
      const n = length === 1 ? Number(header.readBigUInt64BE(8)) : length || size - at;
      if (n < (length === 1 ? 16 : 8) || at + n > size) break;
      at += n;
      if (type === "moof") pending = true;
      if (type === "mdat" && pending) {
        boundary = at;
        pending = false;
      }
    }
    return (pending || at !== size) && boundary ? boundary : undefined;
  } finally {
    await input.close();
  }
}

export async function recoverScreen(store: StudioStore, p: StudioProject, source: string) {
  const path = await store.asset(source);
  const boundary = await screenBoundary(path);
  const dir = boundary ? await store.createDir(p.id, `recovered-${crypto.randomUUID()}`) : undefined;
  const file = dir ? join(dir, "screen.mp4") : path;
  const job = { cwd: store.data, signal: undefined };
  try {
    if (boundary)
      await pipeline(
        createReadStream(path, { end: boundary - 1 }),
        createWriteStream(file, { mode: 0o600, flags: "wx", flush: true }),
      );
    const media = await inspectStudio(file);
    await decodeScreen(job, file);
    const sidecar = (name: string) => source.replace(/recording\.mp4$/, name);
    const meta = await studioInputManifest(dirname(path));
    const tracks = await store.captureTracks(p.id, source);
    const request = p.captureStartedAt;
    const start = await screenStart(dirname(path), request, meta?.screenStartedAtMs);
    const offset = start && request && Number.isSafeInteger(request) && request > 0 ? request - start : undefined;
    const take: StudioTake = {
      ...media,
      id: `take-${p.takes.length + 1}`,
      screen: dir ? await store.path(file) : source,
      screenStartedAtMs: start,
      cameraOffsetMs: offset,
      cameraCutout: await recoveredCameraCutout(store, p).catch(() => false),
      markers: p.markers.map((ms) => Math.max(0, Math.min(media.durationMs, ms + (offset ?? 0)))),
    };
    for (const [key, name] of [
      ["mic", "mic.wav"],
      ["system", "system.wav"],
    ] as const) {
      if (tracks && !tracks[key]) continue;
      const relative = sidecar(name);
      const asset = await store.asset(relative).catch(() => null);
      if (!asset) continue;
      const track = await probe(job, asset).catch(() => null);
      if (!track?.audio) {
        p.warnings.push("studio_audio_missing");
        continue;
      }
      take[key] = relative;
      // The driver checkpoints a playable WAV even if its last microphone
      // samples never arrive. Use the same 500 ms tail allowance as Track::finish.
      if (key === "mic" && track.durationMs + 500 < take.durationMs)
        p.warnings.push("studio_mic_interrupted", "audio_duration_mismatch");
      // A crash can leave a checkpointed system WAV without a final manifest.
      if (key === "system" && tracks?.system && track.durationMs + 500 < take.durationMs)
        p.warnings.push("studio_system_audio_gap");
    }
    // Legacy readers identify native microphone tracks by a non-null screen
    // timestamp. Zero is outside the valid clock range and cannot prove sync.
    if (take.mic && start === undefined) take.screenStartedAtMs = 0;
    if (
      offset === undefined &&
      (take.mic || p.warnings.includes("studio_camera_pending")) &&
      !p.warnings.includes("audio_duration_mismatch")
    )
      p.warnings.push("audio_duration_mismatch");
    if ((tracks?.mic && !take.mic) || (tracks?.system && !take.system)) p.warnings.push("studio_audio_missing");
    await attachStudioInputs(dirname(path), store, take, meta, tracks, p);
    p.warnings = [...new Set(p.warnings)];
    return { take, copyDir: dir };
  } catch (error) {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}
