import type { HostClient } from "@ramulus/client";
import { expect, it, vi } from "vitest";
import { startCloudLiveDictation } from "./cloud-live-dictation.ts";

function begin() {
  const previewVoiceDictation = vi.fn<NonNullable<HostClient["previewVoiceDictation"]>>();
  const discardVoicePreview = vi.fn<NonNullable<HostClient["discardVoicePreview"]>>().mockResolvedValue({ ok: true });
  const show = vi.fn();
  const session = startCloudLiveDictation({
    client: { previewVoiceDictation, discardVoicePreview } as unknown as HostClient,
    language: "zh",
    provider: "volcengine",
    model: "seed-asr-realtime-2.5-261225",
    show,
  });
  expect(session).not.toBeNull();
  return { previewVoiceDictation, discardVoicePreview, show, session: session! };
}

it("opens at index zero and commits the remaining tail without a second cleanup request", async () => {
  const { previewVoiceDictation, discardVoicePreview, show, session } = begin();
  previewVoiceDictation.mockResolvedValueOnce("").mockResolvedValueOnce("实时预览").mockResolvedValueOnce("最终文字");

  session.append(new Uint8Array(220 * 32).fill(1), 0);
  await vi.waitFor(() => expect(show).toHaveBeenCalledWith("实时预览"));
  session.append(new Uint8Array(40 * 32).fill(2), 0);

  await expect(session.finish()).resolves.toMatchObject({
    text: "最终文字",
    engine: "cloud_api",
    cloudProvider: "volcengine",
    cloudModel: "seed-asr-realtime-2.5-261225",
  });
  expect(previewVoiceDictation.mock.calls.map(([chunk]) => [chunk.index, chunk.pcm.byteLength, chunk.final])).toEqual([
    [0, 0, false],
    [1, 220 * 32, false],
    [2, 40 * 32, true],
  ]);
  session.cancel();
  expect(discardVoicePreview).not.toHaveBeenCalled();
});

it("opens with 160 ms and retains the normal cadence after the first delta", async () => {
  const { previewVoiceDictation, session } = begin();
  previewVoiceDictation.mockResolvedValue("caption");
  session.append(new Uint8Array(160 * 32), 0.1);
  await vi.waitFor(() => expect(previewVoiceDictation).toHaveBeenCalledTimes(2));
  session.append(new Uint8Array(160 * 32), 0.1);
  await Promise.resolve();
  expect(previewVoiceDictation).toHaveBeenCalledTimes(2);
  session.append(new Uint8Array(60 * 32), 0.1);
  await vi.waitFor(() => expect(previewVoiceDictation).toHaveBeenCalledTimes(3));
  await session.finish();
  expect(previewVoiceDictation.mock.calls.map(([c]) => [c.pcm.length / 32, c.final])).toEqual([
    [0, false],
    [160, false],
    [220, false],
    [0, true],
  ]);
});

it("coalesces a slow connection's backlog into bounded ordered sends and commits exactly once", async () => {
  const { previewVoiceDictation, session } = begin();
  let release!: (text: string) => void;
  previewVoiceDictation
    .mockResolvedValueOnce("")
    .mockReturnValueOnce(
      new Promise((r) => {
        release = r;
      }),
    )
    .mockResolvedValue("final");
  const audio = Uint8Array.from({ length: 9300 * 32 }, (_, i) => i % 251);
  session.append(audio.subarray(0, 200 * 32), 0.1);
  await vi.waitFor(() => expect(previewVoiceDictation).toHaveBeenCalledTimes(2));
  for (let i = 200 * 32; i < audio.length; i += 87 * 32) session.append(audio.subarray(i, i + 87 * 32), 0.1);
  const done = session.finish();
  expect(session.finish()).toBe(done);
  expect(previewVoiceDictation).toHaveBeenCalledTimes(2);
  release("partial");
  expect((await done)?.text).toBe("final");
  const chunks = previewVoiceDictation.mock.calls.map(([chunk]) => chunk);
  expect(chunks.map((c) => [c.index, c.pcm.length / 32, c.final])).toEqual([
    [0, 0, false],
    [1, 200, false],
    [2, 4000, false],
    [3, 4000, false],
    [4, 1100, true],
  ]);
  expect(Buffer.concat(chunks.map((c) => c.pcm)).equals(audio)).toBe(true);
});

it("includes speech recorded during a pending handshake in a single final request", async () => {
  const { previewVoiceDictation, session } = begin();
  previewVoiceDictation.mockResolvedValueOnce("").mockResolvedValueOnce("final");
  session.append(new Uint8Array(500 * 32), 0.1);
  await expect(session.finish()).resolves.toMatchObject({ text: "final" });
  expect(previewVoiceDictation.mock.calls.map(([c]) => [c.index, c.pcm.length / 32, c.final])).toEqual([
    [0, 0, false],
    [1, 500, true],
  ]);
});

it("forwards a later upstream interim without waiting for finalization", async () => {
  const { previewVoiceDictation, show, session } = begin();
  previewVoiceDictation.mockResolvedValueOnce("").mockResolvedValueOnce("").mockResolvedValueOnce("首字草稿");

  session.append(new Uint8Array(220 * 32).fill(1), 0);
  await vi.waitFor(() => expect(previewVoiceDictation).toHaveBeenCalledTimes(2));
  expect(show).not.toHaveBeenCalled();

  session.append(new Uint8Array(220 * 32).fill(2), 0);
  await vi.waitFor(() => expect(show).toHaveBeenCalledWith("首字草稿"));
  session.cancel();
});

it("returns null after a stream error so the caller can submit the retained WAV", async () => {
  const { previewVoiceDictation, session, show } = begin();
  previewVoiceDictation.mockResolvedValueOnce("").mockRejectedValueOnce(new Error("stream closed"));
  session.append(new Uint8Array(220 * 32).fill(1), 0.1);

  await expect(session.finish()).resolves.toBeNull();
  expect(show).not.toHaveBeenCalled();
});

it("does not publish a late preview after cancellation", async () => {
  const { previewVoiceDictation, discardVoicePreview, session, show } = begin();
  let release!: (text: string) => void;
  previewVoiceDictation.mockResolvedValueOnce("").mockReturnValueOnce(new Promise((resolve) => (release = resolve)));
  session.append(new Uint8Array(220 * 32).fill(1), 0.1);
  await vi.waitFor(() => expect(previewVoiceDictation).toHaveBeenCalledTimes(2));

  session.append(new Uint8Array(1000 * 32), 0.1);
  session.cancel();
  expect(previewVoiceDictation.mock.calls[1]?.[1]?.aborted).toBe(true);
  await vi.waitFor(() => expect(discardVoicePreview).toHaveBeenCalledOnce());
  expect(discardVoicePreview).toHaveBeenCalledWith(previewVoiceDictation.mock.calls[1]?.[0].session);
  release("late");
  await expect(session.finish()).resolves.toBeNull();
  expect(previewVoiceDictation).toHaveBeenCalledTimes(2);
  expect(show).not.toHaveBeenCalled();
});
