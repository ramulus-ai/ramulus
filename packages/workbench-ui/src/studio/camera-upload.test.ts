// @vitest-environment node
import { execFileSync } from "node:child_process";
import {
  type StudioCameraCommand,
  type StudioCameraConfirmation,
  type StudioProject,
  studioCameraLimits,
} from "@ramulus/core";
import { ALL_FORMATS, BufferSource, EncodedPacketSink, EncodedVideoPacketSource, Input, Output } from "mediabunny";
import { expect, it, vi } from "vitest";
import type { CameraCache, CameraJournal } from "./camera-cache.ts";
import { fragmentOutput, readCameraFrame } from "./camera-fragments.ts";
import { type CameraFragment, CameraUpload, emptyProgress } from "./camera-upload.ts";

const project = {
  id: `vs-${crypto.randomUUID()}`,
  workspaceId: "local~w",
  version: 1,
  cameraUpload: { uploadId: crypto.randomUUID(), sessionId: "cs-1", segment: 1, ...studioCameraLimits },
  takes: [{ id: "take-1" }],
} as unknown as StudioProject;

function fixture(budget?: number) {
  let journal: CameraJournal | undefined;
  const files = new Map<number, Blob>();
  const cache: CameraCache = {
    read: async () => journal,
    data: async (seq) => files.get(seq),
    write: async (value, put, remove) => {
      journal = structuredClone(value);
      if (put) files.set(put.seq, put.blob);
      for (const seq of remove ?? []) files.delete(seq);
    },
    clear: async () => {
      files.clear();
      journal = undefined;
    },
  };
  let progress = emptyProgress;
  const pause = vi.fn();
  const ack: StudioCameraConfirmation = {
    id: project.id,
    uploadId: project.cameraUpload!.uploadId,
    state: "reserved",
    received: [],
    missing: [],
    gaps: [],
    version: project.version,
    screenMs: 0,
    recoverableMs: 0,
    bytes: 0,
    contiguous: 0,
    lowSpace: false,
    takeId: "take-1",
  };
  const state = { offline: false, loseAppend: false, loseFinish: false };
  const sent: number[] = [];
  const studioCameraChunks = vi.fn(async (workspace: string, input: StudioCameraCommand, data?: Blob) => {
    expect(workspace).toBe(project.workspaceId);
    if (state.offline) throw new Error("offline");
    if (input.action === "init") {
      ack.offsetMs = input.offsetMs;
      ack.state = "receiving";
    }
    if (input.action === "append") {
      const { seq, endMs } = input.part;
      if (!data || data.size !== input.part.bytes || !files.has(seq) || seq !== ack.contiguous)
        throw new Error("out of order");
      sent.push(seq);
      ack.received.push(seq);
      ack.contiguous++;
      ack.recoverableMs = endMs;
      ack.bytes += data.size;
      if (state.loseAppend) {
        state.loseAppend = false;
        throw new Error("lost append");
      }
    }
    if (input.action === "finalize" || input.action === "cancel" || input.action === "abandon") {
      ack.state = input.action === "finalize" ? input.mode : "cancelled";
      ack.version++;
      if (state.loseFinish) throw new Error("lost finalization");
    }
    return structuredClone(ack);
  });
  const reopen = () =>
    new CameraUpload(
      { studioCameraChunks },
      project.workspaceId,
      project,
      (p) => {
        progress = p;
      },
      pause,
      cache,
      budget,
    );
  const uploader = reopen();
  uploader.start(25);
  return {
    get progress() {
      return progress;
    },
    cache,
    files,
    uploader,
    pause,
    reopen,
    state,
    sent,
    studioCameraChunks,
    ack,
  };
}

const frame = (seq: number, bytes = 32) => ({
  startMs: Math.max(0, seq - 1) * 2000,
  endMs: seq * 2000,
  chunk: new Blob([new Uint8Array(bytes)]),
});

it("uses a committed journal after 20 seconds offline, reconciles lost replies and only resends missing parts", async () => {
  const f = fixture();
  f.state.loseAppend = true;
  await f.uploader.store(frame(0));
  await vi.waitFor(() => expect(f.sent).toEqual([0]));
  f.state.offline = true;
  for (let i = 1; i <= 10; i++) await f.uploader.store(frame(i));
  await f.uploader.seal(true);
  expect(f.files.size).toBeGreaterThanOrEqual(10);
  f.state.offline = false;
  const recovered = f.reopen();
  f.state.loseFinish = true;
  const result = await recovered.finish(project, "complete");
  expect(result.state).toBe("complete");
  expect(result.offsetMs).toBe(25);
  expect(result.recoverableMs).toBe(20000);
  expect(f.sent).toEqual(Array.from({ length: 11 }, (_, i) => i));
  expect(f.studioCameraChunks.mock.calls.filter(([, c]) => c.action === "finalize")).toHaveLength(1);
  expect(f.files.size).toBe(0);
  expect(f.pause).not.toHaveBeenCalled();
});

it("warns before a bounded backlog fills, pauses once and never silently completes interrupted footage", async () => {
  const f = fixture(128);
  f.state.offline = true;
  for (let i = 0; i < 3; i++) await f.uploader.store(frame(i));
  expect(f.progress.issue).toBe("space");
  await f.uploader.store(frame(3));
  await expect(f.uploader.store(frame(4))).rejects.toThrow();
  expect(f.pause).toHaveBeenCalledOnce();
  expect(f.progress.peakCacheBytes).toBe(128);
  expect(f.files.size).toBe(4);
  f.state.offline = false;
  const recovered = f.reopen();
  await expect(recovered.finish(project, "complete")).rejects.toThrow("studio_track_missing");
  expect(f.sent).toEqual([0, 1, 2, 3]);
  expect((await recovered.finish(project, "prefix")).state).toBe("prefix");
  expect(f.files.size).toBe(0);
});

it("closes a silent live camera read so the encoder can flush without waiting for another frame", async () => {
  vi.useFakeTimers();
  try {
    const cancel = vi.fn();
    const reader = new ReadableStream<number>({ cancel }).getReader();
    const pending = readCameraFrame(reader);
    await vi.advanceTimersByTimeAsync(1000);
    expect(cancel).toHaveBeenCalledOnce();
    expect(await pending).toEqual({ value: undefined, done: true });
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("only times a pending camera frame, not delayed storage or an operator stop", async () => {
  vi.useFakeTimers();
  try {
    const cancel = vi.fn();
    let feed!: ReadableStreamDefaultController<number>;
    const reader = new ReadableStream<number>({
      start(controller) {
        feed = controller;
      },
      cancel,
    }).getReader();
    const frame = readCameraFrame(reader);
    await vi.advanceTimersByTimeAsync(150);
    feed.enqueue(1);
    expect(await frame).toEqual({ value: 1, done: false });
    await vi.advanceTimersByTimeAsync(5000);
    expect(cancel).not.toHaveBeenCalled();
    const pending = readCameraFrame(reader);
    await reader.cancel();
    expect((await pending).done).toBe(true);
    await vi.advanceTimersByTimeAsync(1500);
    expect(cancel).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps acknowledged media after device loss until an explicit decision", async () => {
  const f = fixture();
  await f.uploader.store(frame(0));
  await f.uploader.store(frame(1));
  f.uploader.deviceLost();
  await f.uploader.seal(true);
  expect(f.pause).toHaveBeenCalledOnce();
  await expect(f.uploader.finish(project, "complete")).rejects.toThrow("studio_track_missing");
  expect(f.ack.recoverableMs).toBe(2000);
  expect((await f.uploader.finish(project, "cancel")).state).toBe("cancelled");
  expect(f.ack.version).toBe(2);
});

it("only abandons the reviewed session without a screen and reconciles a lost response", async () => {
  const f = fixture();
  f.ack.takeId = undefined;
  await f.uploader.store(frame(0));
  await f.uploader.store(frame(1));
  const reviewed = await f.uploader.inspect();
  const failed = { ...project, status: "failed" as const, takes: [] };
  await expect(f.uploader.finish(project, "abandon", reviewed)).rejects.toThrow("studio_version_conflict");
  await f.uploader.store(frame(2));
  await expect(f.uploader.finish(failed, "abandon", reviewed)).rejects.toThrow("studio_version_conflict");
  expect(f.ack.state).toBe("receiving");
  f.state.loseFinish = true;
  expect((await f.uploader.finish(failed, "abandon")).state).toBe("cancelled");
  const calls = f.studioCameraChunks.mock.calls.filter(([, c]) => c.action === "abandon");
  expect(calls).toHaveLength(1);
  expect(calls[0]?.[1]).toMatchObject({ sessionId: "cs-1", confirmedBytes: 96, version: failed.version });
  expect(await f.cache.read()).toBeUndefined();
});

it("asks for a fresh decision if the confirmed prefix changed while reviewing the gap", async () => {
  const f = fixture();
  await f.uploader.store(frame(0));
  await f.uploader.store(frame(1));
  const reviewed = await f.uploader.inspect();
  await f.uploader.store(frame(2));
  await f.uploader.seal(false);
  await expect(f.uploader.finish(project, "prefix", reviewed)).rejects.toThrow("studio_version_conflict");
  expect(f.ack.state).toBe("receiving");
  expect((await f.uploader.finish(project, "prefix")).recoverableMs).toBe(4000);
});

it("sends a synthetic hour past the legacy byte ceiling without holding the entire take", async () => {
  const f = fixture();
  const chunk = new Blob([new Uint8Array(160 * 1024)]);
  await f.uploader.store(frame(0));
  for (let seq = 1; seq <= 1800; seq++) {
    await f.uploader.store({ startMs: (seq - 1) * 2000, endMs: seq * 2000, chunk });
    if (seq % 100 === 0) await f.uploader.inspect();
  }
  await f.uploader.seal(true);
  const saved = await f.uploader.finish(project, "complete");
  expect(saved.recoverableMs).toBe(3600000);
  expect(saved.bytes).toBeGreaterThan(248 * 1024 * 1024);
  expect(f.progress.peakInFlightBytes).toBeLessThanOrEqual(32 * 1024 * 1024);
  expect(f.progress.peakCacheBytes).toBeLessThanOrEqual(studioCameraLimits.offlineBytes);
  expect(f.sent).toHaveLength(1801);
  expect(f.files.size).toBe(0);
}, 15000);

it.runIf(process.env.RAMULUS_STUDIO_MEDIA === "1")(
  "emits complete independently decodable H.264 boundaries using the production MP4 muxer",
  async () => {
    const bytes = execFileSync("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=128x96:rate=30:duration=5",
      "-c:v",
      "libx264",
      "-g",
      "60",
      "-bf",
      "0",
      "-threads",
      "1",
      "-sc_threshold",
      "0",
      "-movflags",
      "empty_moov+frag_keyframe+default_base_moof",
      "-f",
      "mp4",
      "-",
    ]);
    const input = new Input({ formats: ALL_FORMATS, source: new BufferSource(bytes) });
    const track = (await input.getPrimaryVideoTrack())!;
    const decoderConfig = (await track.getDecoderConfig())!;
    const source = new EncodedVideoPacketSource("avc");
    const fragments: CameraFragment[] = [];
    const stream = fragmentOutput((fragment) => fragments.push(fragment));
    const output = new Output({ target: stream.target, format: stream.format });
    output.addVideoTrack(source, { frameRate: 30 });
    await output.start();
    for await (const packet of new EncodedPacketSink(track).packets()) {
      stream.packet(packet);
      await source.add(packet, { decoderConfig });
    }
    await output.finalize();
    input.dispose();
    expect(fragments.map((part) => [part.startMs, part.endMs])).toEqual([
      [0, 0],
      [0, 2000],
      [2000, 4000],
      [4000, 5000],
    ]);
    for (const fragment of fragments.slice(1)) {
      const input = Buffer.from(await new Blob([fragments[0]!.chunk, fragment.chunk]).arrayBuffer());
      execFileSync("ffmpeg", ["-xerror", "-v", "error", "-i", "-", "-f", "null", "-"], { input });
    }
  },
);
