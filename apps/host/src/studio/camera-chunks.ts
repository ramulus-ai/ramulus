import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, realpath, rename, rm, statfs, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  type StudioCameraCommand,
  type StudioCameraConfirmation,
  StudioCameraPart,
  StudioCameraUpload,
  type StudioProject,
  type StudioTake,
  studioCameraLimits,
} from "@ramulus/core";
import { z } from "zod";
import type { ComputerActor } from "../computer/coordinator.ts";
import { roughCut } from "./analysis.ts";
import { checkCameraFragment, checkCameraTools, probe, remuxCamera } from "./media.ts";
import { issue, type StudioStore, syncDirectory, writeStudioJson } from "./store.ts";

const Manifest = StudioCameraUpload.extend({
  workspace: z.string(),
  project: z.string(),
  owner: z.string(),
  screen: z.string(),
  format: z.literal("avc-fmp4"),
  timebase: z.literal(1000),
  offsetMs: z.number().int().min(-120000).max(120000).optional(),
  cameraCutout: z.boolean(),
  parts: z.array(StudioCameraPart).max(studioCameraLimits.maxCount),
});
type Manifest = z.infer<typeof Manifest>;
const MiB = 1024 * 1024;
const digest = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const actorKey = (a: ComputerActor) => digest(JSON.stringify([a.kind, a.actorId]));
const partPath = (dir: string, seq: number) => join(dir, `${seq}.part`);

// Never put unconfirmed media in studio-media, which serves scoped preview tickets.
async function directory(store: StudioStore, id: string, upload: string, create = false) {
  if (!/^vs-[a-f0-9-]{36}$/.test(id) || !z.string().uuid().safeParse(upload).success)
    issue("studio_camera_invalid", 400);
  let dir = await realpath(store.data);
  for (const part of ["studio", basename(store.directory), id, `camera-${upload}`]) {
    dir = join(dir, part);
    if (create)
      await mkdir(dir, { mode: 0o700 }).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== "EEXIST" || part.startsWith("camera-")) throw err;
      });
    const info = await lstat(dir).catch(() => null);
    if (!info?.isDirectory() || info.isSymbolicLink() || (await realpath(dir)) !== dir)
      issue("studio_camera_invalid", 403);
  }
  return dir;
}

function persist(dir: string, manifest: Manifest) {
  return writeStudioJson(dir, join(dir, "manifest.json"), manifest);
}

export async function cameraSpace(dir: string, required = 0) {
  const fs = await statfs(dir);
  const free = fs.bavail * fs.bsize;
  if (required && free < required + 128 * MiB) issue("studio_disk_space");
  return free;
}

// Reserve the segment before the native recorder starts. Initialization is idempotent
// and binds the actual first-frame offset as soon as the encoder reports it.
export async function reserveCamera(
  store: StudioStore,
  p: StudioProject,
  actor: ComputerActor,
  sessionId: string,
  screen: string,
  cameraCutout: boolean,
): Promise<StudioCameraUpload> {
  await cameraSpace(store.data, 128 * MiB);
  await checkCameraTools({ cwd: store.data, signal: undefined });
  const upload: StudioCameraUpload = {
    uploadId: randomUUID(),
    sessionId,
    segment: p.takes.length + 1,
    maxBytes: studioCameraLimits.maxBytes,
    maxInFlight: studioCameraLimits.maxInFlight,
  };
  const dir = await directory(store, p.id, upload.uploadId, true);
  await persist(dir, {
    ...upload,
    workspace: store.workspace,
    project: p.id,
    owner: actorKey(actor),
    screen,
    cameraCutout,
    format: "avc-fmp4",
    timebase: 1000,
    parts: [],
  });
  return upload;
}

async function load(store: StudioStore, p: StudioProject, uploadId: string) {
  const dir = await directory(store, p.id, uploadId);
  const path = join(dir, "manifest.json");
  if (!(await lstat(path)).isFile()) issue("studio_camera_invalid", 403);
  const manifest = Manifest.parse(JSON.parse(await readFile(path, "utf8")));
  if (manifest.workspace !== store.workspace || manifest.project !== p.id || manifest.uploadId !== uploadId)
    issue("studio_camera_invalid", 403);
  return { dir, manifest };
}

export async function recoveredCameraCutout(store: StudioStore, p: StudioProject) {
  if (!p.cameraUpload) return false;
  const { manifest } = await load(store, p, p.cameraUpload.uploadId);
  return manifest.screen === p.pendingRecording && manifest.cameraCutout;
}

function validateBoxes(data: Buffer, types: string[]) {
  let at = 0;
  for (const type of types) {
    if (at + 8 > data.length || data.toString("ascii", at + 4, at + 8) !== type) issue("studio_camera_invalid", 400);
    const size = data.readUInt32BE(at);
    if (size < 8 || at + size > data.length) issue("studio_camera_invalid", 400);
    at += size;
  }
  if (at !== data.length) issue("studio_camera_invalid", 400);
}

async function verifiedPart(dir: string, part: StudioCameraPart) {
  const path = partPath(dir, part.seq);
  const info = await lstat(path).catch(() => null);
  if (!info?.isFile() || info.size !== part.bytes) issue("studio_camera_invalid");
  const data = await readFile(path);
  if (digest(data) !== part.sha256) issue("studio_camera_invalid");
  return data;
}

async function append(dir: string, manifest: Manifest, part: StudioCameraPart, bytes?: ArrayBuffer) {
  if (manifest.offsetMs === undefined || !bytes || bytes.byteLength !== part.bytes) issue("studio_camera_invalid", 400);
  const data = Buffer.from(bytes);
  if (digest(data) !== part.sha256) issue("studio_camera_invalid", 400);
  const parts = manifest.parts;
  const existing = parts.find((v) => v.seq === part.seq);
  if (existing) {
    if (existing.sha256 !== part.sha256 || existing.startMs !== part.startMs || existing.endMs !== part.endMs)
      issue("studio_camera_conflict");
    await verifiedPart(dir, existing);
    return;
  }
  const init = parts[0];
  if (part.seq && init?.seq !== 0) issue("studio_camera_init_required");
  const index = parts.findIndex((item) => item.seq > part.seq);
  const at = index < 0 ? parts.length : index;
  const prev = parts[at - 1];
  const next = parts[at];
  if (
    (prev && (prev.endMs > part.startMs || (prev.seq + 1 === part.seq && prev.endMs !== part.startMs))) ||
    (next && (next.startMs < part.endMs || (next.seq === part.seq + 1 && next.startMs !== part.endMs)))
  )
    issue("studio_camera_conflict");
  validateBoxes(data, part.seq ? ["moof", "mdat"] : ["ftyp", "moov"]);
  await cameraSpace(dir, part.bytes * 2 + (init?.bytes ?? 0));
  const tmp = join(dir, `${randomUUID()}.tmp`);
  try {
    const media = init ? Buffer.concat([await verifiedPart(dir, init), data]) : data;
    await writeFile(tmp, media, { flag: "wx", mode: 0o600 });
    await checkCameraFragment({ cwd: dir, signal: undefined }, tmp, part.startMs, part.endMs).catch(() =>
      issue("studio_camera_invalid", 400),
    );
    await writeFile(tmp, data, { mode: 0o600, flush: true });
    // An orphan from a failed manifest write was never acknowledged. Replace it safely.
    await rename(tmp, partPath(dir, part.seq));
    await syncDirectory(dir);
    parts.splice(at, 0, part);
    await persist(dir, manifest);
  } finally {
    await rm(tmp, { force: true }).catch(() => {});
  }
}

function report(p: StudioProject, m: Manifest, free: number, expected = 0): StudioCameraConfirmation {
  const take = p.takes[m.segment - 1];
  const receipt = take?.cameraReceipt;
  const kept = receipt ? m.parts.slice(0, receipt.count) : m.parts;
  const received = kept.map((part) => part.seq);
  const missing: number[] = [];
  const gaps: StudioCameraConfirmation["gaps"] = [];
  let cursor = 0;
  let end = 0;
  let bytes = 0;
  for (const part of kept) {
    if (cursor < part.seq) gaps.push({ startMs: end, endMs: part.startMs });
    while (cursor < part.seq) missing.push(cursor++);
    cursor++;
    end = part.endMs;
    bytes += part.bytes;
  }
  const contiguous = missing[0] ?? cursor;
  const screenMs = take?.durationMs ?? 0;
  const offsetMs = (take?.cameraOffsetMs ?? 0) + (receipt ? 0 : (m.offsetMs ?? 0));
  const tail = Math.min(86_400_000, screenMs - offsetMs);
  if (screenMs && tail > end + 80) gaps.push({ startMs: end, endMs: tail });
  while (cursor < expected) missing.push(cursor++);
  return {
    id: p.id,
    uploadId: m.uploadId,
    state: receipt?.state ?? (m.offsetMs === undefined ? "reserved" : "receiving"),
    version: receipt?.version ?? p.version,
    takeId: take?.id,
    screenMs,
    recoverableMs: receipt?.durationMs ?? m.parts[contiguous - 1]?.endMs ?? 0,
    offsetMs: Math.abs(offsetMs) <= 120000 && m.offsetMs !== undefined ? offsetMs : undefined,
    received,
    missing,
    contiguous,
    gaps,
    bytes,
    lowSpace: free < 512 * MiB + 2 * bytes,
  };
}

// Assemble only the selected prefix. The streamed copy bounds memory for multi-hour takes.
// A failed remux or revision write leaves all acknowledged parts available to retry.
async function assemble(store: StudioStore, p: StudioProject, dir: string, selected: StudioCameraPart[]) {
  await cameraSpace(dir, 2 * selected.reduce((n, part) => n + part.bytes, 0));
  const output = await store.createDir(p.id, `camera-${randomUUID()}`);
  const path = join(dir, `assembly-${randomUUID()}.mp4`);
  const final = join(output, "seekable.mp4");
  const job = { cwd: output, signal: undefined };
  try {
    const handle = await open(path, "wx", 0o600);
    try {
      for (const part of selected) await handle.writeFile(await verifiedPart(dir, part));
      await handle.sync();
    } finally {
      await handle.close();
    }
    await remuxCamera(job, path, final, p.timeline.fps);
    const media = await probe(job, final);
    if (
      media.video?.codec_name !== "h264" ||
      media.audio ||
      Math.abs(media.durationMs - (selected.at(-1)?.endMs ?? 0)) > 80
    )
      issue("studio_camera_invalid");
    const seekable = await open(final, "r");
    try {
      await seekable.sync();
    } finally {
      await seekable.close();
    }
    await syncDirectory(output);
    return { output, path: await store.path(final) };
  } catch (error) {
    await rm(output, { recursive: true, force: true }).catch(() => {});
    throw error;
  } finally {
    await rm(path, { force: true }).catch(() => {});
  }
}

async function cleanup(dir: string, parts: StudioCameraPart[]) {
  // The manifest remains a durable receipt. No committed source or historical path is a part path.
  for (const part of parts) await rm(partPath(dir, part.seq), { force: true }).catch(() => {});
}

function abandonedReceipt(id: string, uploadId: string, version: number): StudioCameraConfirmation {
  return {
    id,
    uploadId,
    version,
    state: "cancelled",
    screenMs: 0,
    recoverableMs: 0,
    contiguous: 0,
    received: [],
    missing: [],
    gaps: [],
    bytes: 0,
    lowSpace: false,
  };
}

// A single-file upload can be retried after the operator has saved other
// edits. Attach the track without replacing cuts, locks or protected regions.
export function attachCameraLayout(p: StudioProject, take: StudioTake) {
  const camera = roughCut([take], [])[0]?.camera;
  if (!camera) return;
  for (const clip of p.timeline.clips) {
    if (clip.take === take.id && !clip.locked && !clip.camera && !clip.cameraCues?.length) clip.camera = camera;
  }
}

// The screen is playable and the operator has resolved the remaining
// camera decision. Keep the original interruption visible during review.
export function resolveCameraDecision(p: StudioProject) {
  p.warnings = p.warnings.filter((v) => v !== "studio_camera_pending");
  if (
    p.status === "failed" &&
    (p.error === "studio_recording_interrupted" || p.error === "studio_input_interrupted") &&
    p.takes.length &&
    !p.pendingRecording &&
    !p.cameraUpload
  ) {
    if (!p.warnings.includes(p.error)) p.warnings.push(p.error);
    p.error = undefined;
    p.status = "ready";
  }
}

export async function cameraCommand(
  store: StudioStore,
  command: StudioCameraCommand,
  actor: ComputerActor,
  bytes?: ArrayBuffer,
): Promise<StudioCameraConfirmation> {
  const p = await store.get(command.id);
  if (command.action === "discard") {
    const take = p.takes.at(-1);
    if (
      p.cameraUpload ||
      p.pendingRecording ||
      !take ||
      take.camera ||
      take.id !== command.takeId ||
      p.version !== command.version ||
      !["paused", "ready", "failed"].includes(p.status) ||
      !p.warnings.includes("studio_camera_pending")
    )
      issue("studio_camera_invalid");
    resolveCameraDecision(p);
    const saved = await store.save(p, true);
    return {
      id: p.id,
      state: "cancelled",
      version: saved.version,
      takeId: take.id,
      screenMs: take.durationMs,
      recoverableMs: 0,
      contiguous: 0,
      received: [],
      missing: [],
      gaps: [],
      bytes: 0,
      lowSpace: false,
    };
  }
  const { dir, manifest: m } = await load(store, p, command.uploadId);
  if (m.owner !== actorKey(actor)) issue("studio_forbidden", 403);
  // A later resume can reuse the segment ordinal. Resolve an earlier
  // cancellation by upload ID before looking up the new take at that index.
  const abandoned = p.abandonedCamera;
  if (command.action === "abandon" && command.confirmedBytes !== m.parts.reduce((n, part) => n + part.bytes, 0))
    issue("studio_version_conflict");
  if (abandoned?.uploadId === m.uploadId) {
    if (
      command.action !== "status" &&
      !(command.action === "abandon" && command.version + 1 === abandoned.version && command.sessionId === m.sessionId)
    )
      issue("studio_camera_conflict");
    await cleanup(dir, m.parts);
    return abandonedReceipt(p.id, m.uploadId, abandoned.version);
  }
  const take = p.takes[m.segment - 1];
  const receipt = take?.cameraReceipt;
  if (receipt?.uploadId === m.uploadId) {
    if (
      command.action !== "status" &&
      !(
        ((command.action === "cancel" && receipt.state === "cancelled") ||
          (command.action === "finalize" &&
            command.mode === receipt.state &&
            command.durationMs === receipt.durationMs &&
            command.count === receipt.count)) &&
        command.takeId === take?.id &&
        command.version + 1 === receipt.version
      )
    )
      issue("studio_camera_conflict");
    // A Host may have exited after publishing the project but before releasing its parts.
    await cleanup(dir, m.parts);
    return report(p, m, await cameraSpace(dir));
  }
  if (
    p.cameraUpload?.uploadId !== m.uploadId ||
    p.cameraUpload.segment !== m.segment ||
    p.cameraUpload.sessionId !== m.sessionId ||
    receipt ||
    take?.camera ||
    !p.warnings.includes("studio_camera_pending") ||
    (take
      ? (take.screen !== m.screen && p.pendingRecording !== m.screen) || take !== p.takes.at(-1)
      : p.pendingRecording !== m.screen ||
        p.takes.length + 1 !== m.segment ||
        (p.status === "recording" && p.sessionId !== m.sessionId))
  )
    issue("studio_camera_invalid", 403);
  if (command.action === "abandon") {
    if (
      take ||
      p.sessionId ||
      p.status !== "failed" ||
      !["studio_recording_interrupted", "studio_input_interrupted"].includes(p.error ?? "") ||
      command.sessionId !== m.sessionId ||
      command.version !== p.version
    )
      issue("studio_version_conflict");
    // Preserve the source file and every published take. The cancelled
    // upload is no longer a recovery dependency once this revision commits.
    const saved = await store.save(
      {
        ...p,
        status: p.takes.length ? "paused" : "cancelled",
        cameraUpload: undefined,
        pendingRecording: undefined,
        captureStartedAt: undefined,
        abandonedCamera: { uploadId: m.uploadId, version: p.version + 1 },
        error: undefined,
        markers: [],
        warnings: p.warnings.filter((w) => w !== "studio_camera_pending"),
      },
      true,
    );
    await cleanup(dir, m.parts);
    return abandonedReceipt(p.id, m.uploadId, saved.version);
  }
  if (command.action === "init") {
    if (m.sessionId !== command.sessionId || (m.offsetMs !== undefined && m.offsetMs !== command.offsetMs))
      issue("studio_camera_conflict");
    if (m.offsetMs === undefined) {
      await cameraSpace(dir, 1);
      m.offsetMs = command.offsetMs;
      await persist(dir, m);
    }
  } else if (command.action === "append") {
    await append(dir, m, command.part, bytes);
  }
  const result = report(p, m, await cameraSpace(dir), command.action === "status" ? command.count : undefined);
  if (command.action !== "finalize" && command.action !== "cancel") return result;
  if (
    !take ||
    take.id !== command.takeId ||
    p.version !== command.version ||
    !["ready", "paused", "failed"].includes(p.status)
  )
    issue("studio_version_conflict");
  let prepared: Awaited<ReturnType<typeof assemble>> | undefined;
  if (command.action === "finalize") {
    const complete = command.mode === "complete";
    const offset = (m.offsetMs ?? 0) + (take.cameraOffsetMs ?? 0);
    if (
      m.offsetMs === undefined ||
      Math.abs(offset) > 120000 ||
      command.count !== result.contiguous ||
      command.durationMs !== result.recoverableMs ||
      command.durationMs + offset <= 0 ||
      offset >= take.durationMs ||
      (complete && (m.parts.length !== command.count || Math.abs(command.durationMs + offset - take.durationMs) > 80))
    )
      issue("studio_track_missing");
    prepared = await assemble(store, p, dir, m.parts.slice(0, command.count));
    take.camera = prepared.path;
    take.cameraOffsetMs = offset;
    attachCameraLayout(p, take);
    if (!complete && !p.warnings.includes("studio_camera_partial")) p.warnings.push("studio_camera_partial");
  }
  take.cameraReceipt = {
    uploadId: m.uploadId,
    version: p.version + 1,
    state: command.action === "cancel" ? "cancelled" : command.mode,
    count: command.action === "cancel" ? 0 : command.count,
    durationMs: command.action === "cancel" ? 0 : command.durationMs,
  };
  p.cameraUpload = undefined;
  p.pendingRecording = undefined;
  resolveCameraDecision(p);
  const saved = await store.save(p, true).catch(async (error) => {
    if (prepared) await store.discardUnpublishedMedia(p, prepared.output, m.uploadId);
    throw error;
  });
  await cleanup(dir, m.parts);
  return report(saved, m, await cameraSpace(dir));
}
