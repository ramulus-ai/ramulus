import { spawnSync } from "node:child_process";
import { BROWSER_FRAME_LIMIT } from "@ramulus/core";
import { describe, expect, it, vi } from "vitest";
import { RTCPeerConnection, useVP8 } from "werift";
import { BrowserVideo, BrowserVideoQueue, browserVideoOffer, browserVideoRoute, IvfReader } from "./video.ts";

describe("Browser video transport", () => {
  it("adapts from 60 to 120 Hz and ignores invalid hints", () => {
    vi.useFakeTimers();
    const write = vi.fn();
    const queue = new BrowserVideoQueue(write);
    try {
      for (let i = 0; i < 240; i++) {
        if (i === 60) queue.setRefresh(600);
        if (i === 120) {
          expect(write.mock.calls.length).toBeGreaterThanOrEqual(59);
          expect(write.mock.calls.length).toBeLessThanOrEqual(61);
          queue.setRefresh(120);
        }
        queue.push(Uint8Array.of(i), Math.round((i * 1000) / 120));
        vi.advanceTimersByTime(i % 3 === 2 ? 9 : 8);
        queue.complete();
      }
      expect(write.mock.calls.length).toBeGreaterThanOrEqual(179);
      expect(write.mock.calls.length).toBeLessThanOrEqual(181);
    } finally {
      queue.close();
      vi.useRealTimers();
    }
  });

  it("keeps the last capture while the encoder is blocked and drops late, duplicate and cancelled work", () => {
    vi.useFakeTimers();
    const write = vi.fn();
    const queue = new BrowserVideoQueue(write);
    try {
      for (let i = 0; i < 12; i++) {
        queue.push(Uint8Array.of(i), i * 17);
        vi.advanceTimersByTime(17);
      }
      queue.push(Uint8Array.of(8), 8 * 17);
      expect(write.mock.calls).toEqual([[Uint8Array.of(0)], [Uint8Array.of(1)]]);
      expect(queue.stalled).toBe(true);
      expect(queue.complete()).toBe(0);
      expect(queue.stalled).toBe(false);
      expect(write).toHaveBeenLastCalledWith(Uint8Array.of(11));
      queue.push(Uint8Array.of(11), 11 * 17);
      expect(queue.complete()).toBe(17);
      expect(queue.complete()).toBe(11 * 17);
      queue.push(Uint8Array.of(12), 12 * 17);
      queue.close();
      vi.runAllTimers();
      expect(queue.complete()).toBeUndefined();
      expect(write).toHaveBeenCalledTimes(3);
    } finally {
      queue.close();
      vi.useRealTimers();
    }
  });
  it("only treats a continuously full encoder as stalled", () => {
    vi.useFakeTimers();
    const queue = new BrowserVideoQueue(vi.fn());
    try {
      queue.push(Uint8Array.of(1), 0);
      vi.advanceTimersByTime(800);
      expect(queue.stalled).toBe(false);
      queue.push(Uint8Array.of(2), 800);
      vi.advanceTimersByTime(149);
      expect(queue.stalled).toBe(false);
      vi.advanceTimersByTime(1);
      expect(queue.stalled).toBe(true);
      queue.complete();
      expect(queue.stalled).toBe(false);
    } finally {
      queue.close();
      vi.useRealTimers();
    }
  });
  const vp8 = spawnSync("ffmpeg", ["-hide_banner", "-encoders"], { encoding: "utf8", timeout: 5000 }).stdout?.includes(
    "libvpx ",
  );
  it.runIf(vp8)(
    "sends isolated captures immediately over VP8 and keeps the capture cadence across delivery jitter",
    async () => {
      const capture = spawnSync(
        "ffmpeg",
        ["-v", "error", "-f", "lavfi", "-i", "color=green:size=320x180", "-frames:v", "1", "-f", "mjpeg", "pipe:1"],
        { timeout: 5000 },
      );
      expect(capture.status).toBe(0);
      const viewer = new RTCPeerConnection({
        iceServers: [],
        iceUseDefaultStunServer: false,
        iceUseTcp: false,
        iceTcpPassive: false,
        iceInterfaceAddresses: { udp4: "127.0.0.1" },
        codecs: { video: [useVP8()] },
      });
      const received = vi.fn();
      viewer.onTrack.subscribe((track) => track.onReceiveRtp.subscribe(received));
      viewer.addTransceiver("video", { direction: "recvonly" });
      const send = vi.fn();
      const video = new BrowserVideo(browserVideoRoute("127.0.0.1", "127.0.0.1"), send);
      let capturedAt = 1_800_000_000_000;
      const push = () => video.push(capture.stdout, 640, 360, Date.now(), capturedAt);
      video.enable(true);
      // Reoffer just the first image while ICE connects. The pacer admits
      // its timestamp once, so waiting for a second JPEG would deadlock.
      const timer = setInterval(push, 40);
      try {
        expect(push()).toBe(false);
        expect(send).toHaveBeenCalledWith({ type: "rtc_start", id: 1, width: 640, height: 360 });
        const offer = await viewer.createOffer();
        await viewer.setLocalDescription(offer);
        await video.signal({ type: "rtc_offer", id: 1, sdp: offer.sdp });
        const answer = send.mock.lastCall?.[0];
        expect(answer).toMatchObject({ type: "rtc_answer", id: 1 });
        await viewer.setRemoteDescription({ type: "answer", sdp: answer.sdp });
        const timestamps = () => received.mock.calls.filter(([p]) => p.header.marker).map(([p]) => p.header.timestamp);
        await vi.waitFor(() => expect(timestamps()).toHaveLength(1), { timeout: 3500 });
        clearInterval(timer);
        expect(push()).toBe(false);
        await video.signal({ type: "rtc_playing", id: 1 });
        capturedAt += 17;
        expect(push()).toBe(true);
        await vi.waitFor(() => expect(timestamps()).toHaveLength(2));
        const [first, second] = timestamps();
        expect((second - first) >>> 0).toBe(17 * 90);
        await video.signal({ type: "rtc_failed", id: 1 });
        expect(send).toHaveBeenLastCalledWith({ type: "rtc_stop", id: 1 });
        await video.signal({ type: "rtc_playing", id: 1 });
        expect(push()).toBe(false);
        expect(send).toHaveBeenLastCalledWith({ type: "rtc_stop", id: 1 });
        expect(video.available).toBe(true);
        // A new motion frame, not a timer, triggers another negotiation.
        expect(video.push(capture.stdout, 640, 360, Date.now() + 1_000)).toBe(false);
        expect(send).toHaveBeenLastCalledWith({ type: "rtc_start", id: 2, width: 640, height: 360 });
        await video.signal({ type: "rtc_failed", id: 1 });
        expect(send).toHaveBeenLastCalledWith({ type: "rtc_start", id: 2, width: 640, height: 360 });
        // A failed setup must not loop while the user keeps scrolling.
        await video.signal({ type: "rtc_failed", id: 2 });
        expect(video.available).toBe(false);
        expect(video.push(capture.stdout, 640, 360, Date.now() + 60_000)).toBe(false);
        expect(send).toHaveBeenLastCalledWith({ type: "rtc_stop", id: 2 });
      } finally {
        clearInterval(timer);
        video.stop();
        await viewer.close();
      }
    },
    10_000,
  );

  const header = Buffer.alloc(32);
  header.write("DKIF");
  header.writeUInt16LE(32, 6);
  header.write("VP80", 8);
  const length = (size: number) => {
    const prefix = Buffer.alloc(12);
    prefix.writeUInt32LE(size);
    return prefix;
  };
  it("assembles VP8 frames across arbitrary pipe boundaries", () => {
    const data = Buffer.concat([header, length(3), Buffer.from("one"), length(3), Buffer.from("two")]);
    for (let split = 0; split <= data.length; split++) {
      const reader = new IvfReader();
      const frames: string[] = [];
      for (const chunk of [data.subarray(0, split), data.subarray(split)]) {
        reader.push(chunk, (frame) => frames.push(frame.toString()));
      }
      expect(frames).toEqual(["one", "two"]);
    }
  });
  it("rejects malformed or oversized encoder output before allocating a frame", () => {
    for (const bytes of [
      Buffer.alloc(32),
      Buffer.concat([header, length(0)]),
      Buffer.concat([header, length(BROWSER_FRAME_LIMIT + 1)]),
    ]) {
      expect(() => new IvfReader().push(bytes, vi.fn())).toThrow();
    }
  });
  it("only binds to the authorized private socket addresses", () => {
    expect(browserVideoRoute("::ffff:192.168.3.8", "192.168.3.9")).toEqual({
      host: "192.168.3.8",
      viewer: "192.168.3.9",
    });
    expect(browserVideoRoute("100.64.0.1", "100.64.0.2")).toBeTruthy();
    expect(browserVideoRoute("192.168.3.8", "203.0.113.5")).toBeNull();
    expect(browserVideoRoute("203.0.113.5", "192.168.3.8")).toBeNull();
    expect(browserVideoRoute("192.168.3.8", undefined)).toBeNull();
    expect(browserVideoRoute("::1", "127.0.0.1")).toBeNull();
    const send = vi.fn();
    const blocked = new BrowserVideo(null, send);
    blocked.enable(true);
    expect(blocked.push(Buffer.from("still"), 800, 600, Date.now())).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });
  it("rejects extra media, data channels, remote candidates and conflicting directions", () => {
    const offer = "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=rtpmap:96 VP8/90000\r\na=recvonly\r\n";
    expect(browserVideoOffer(offer)).toBe(true);
    expect(browserVideoOffer(offer.replace("VP8", "H264"))).toBe(false);
    for (const line of [
      "a=sendrecv",
      "a=candidate:1 1 UDP",
      "a=ice-lite",
      "m=audio 9",
      "m=application 9",
      "x".repeat(32768),
    ]) {
      expect(browserVideoOffer(offer + line)).toBe(false);
    }
  });
});
