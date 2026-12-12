import { afterEach, describe, expect, it, vi } from "vitest";
import { prepareVideoTrack } from "./prepare-video-track.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function candidate() {
  const video = document.createElement("video");
  const track = Object.assign(new EventTarget(), { stop: vi.fn() }) as unknown as MediaStreamTrack;
  const abort = new AbortController();
  let present: (() => void) | undefined;
  const cancel = vi.fn();
  Object.defineProperties(video, {
    srcObject: { value: null, writable: true },
    readyState: { value: 2 },
    videoWidth: { value: 1280 },
    videoHeight: { value: 720 },
    play: { value: vi.fn().mockResolvedValue(undefined) },
    pause: { value: vi.fn() },
    requestVideoFrameCallback: {
      value: (callback: () => void) => {
        present = callback;
        return 1;
      },
    },
    cancelVideoFrameCallback: { value: cancel },
  });
  vi.stubGlobal("MediaStream", class {});
  vi.spyOn(document, "createElement").mockReturnValueOnce(video);
  const pending = prepareVideoTrack(track, abort.signal);
  return { pending, track, video, abort, cancel, present: () => present?.() };
}

describe("WebRTC first frame", () => {
  it("waits for a decoded frame and detaches without stopping the live track", async () => {
    const c = candidate();
    expect(c.video.muted).toBe(true);
    expect(c.video.srcObject).toBeTruthy();
    c.present();
    await c.pending;
    expect(c.video.srcObject).toBeNull();
    expect(c.track.stop).not.toHaveBeenCalled();
  });
  it("cancels the hidden player when consent is withdrawn", async () => {
    const c = candidate();
    c.abort.abort();
    await expect(c.pending).rejects.toMatchObject({ name: "AbortError" });
    expect(c.cancel).toHaveBeenCalledWith(1);
    expect(c.video.srcObject).toBeNull();
  });
  it("rejects a track that ended before presentation", async () => {
    const c = candidate();
    c.track.dispatchEvent(new Event("ended"));
    await expect(c.pending).rejects.toThrow("first frame");
    expect(c.video.srcObject).toBeNull();
  });
});
