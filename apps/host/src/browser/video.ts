import { spawn } from "node:child_process";
import { isIP } from "node:net";
import { BROWSER_FRAME_LIMIT, isPrivateOrLocalHostname } from "@ramulus/core";
import { BrowserFramePump } from "@ramulus/core/viewer-timing";
import { MediaStreamTrack, RTCPeerConnection, useVP8, Vp8Packetizer } from "werift";
import { resolveExecutablesOnPath } from "../runtime/manager.ts";
import { stripHostInternalChildEnv } from "../util/child-env.ts";

export class IvfReader {
  private buffer = Buffer.alloc(32);
  private offset = 0;
  private stage: "header" | "size" | "frame" = "header";

  push(chunk: Buffer, emit: (frame: Buffer) => void) {
    while (chunk.length) {
      const count = chunk.copy(this.buffer, this.offset);
      chunk = chunk.subarray(count);
      this.offset += count;
      if (this.offset < this.buffer.length) return;
      this.offset = 0;
      if (this.stage === "size") {
        const length = this.buffer.readUInt32LE();
        if (!length || length > BROWSER_FRAME_LIMIT) throw new Error("Invalid VP8 frame length");
        this.buffer = Buffer.alloc(length);
        this.stage = "frame";
        continue;
      }
      if (this.stage === "header") {
        if (
          this.buffer.toString("ascii", 0, 4) !== "DKIF" ||
          this.buffer.toString("ascii", 8, 12) !== "VP80" ||
          this.buffer.readUInt16LE(6) !== 32
        )
          throw new Error("Invalid IVF header");
      } else {
        emit(this.buffer);
      }
      this.stage = "size";
      this.buffer = Buffer.alloc(12);
    }
  }
}

// Pipe writes can finish well before their IVF results. Overlap decoding
// with encoding, but retain only the latest capture beyond those two.
export class BrowserVideoQueue {
  private readonly pump: BrowserFramePump<{ jpeg: Uint8Array; capturedAt: number }>;
  private last = -Infinity;
  private readonly encoding: number[] = [];
  private fullSince = 0;

  constructor(write: (jpeg: Uint8Array) => void) {
    this.pump = new BrowserFramePump(
      ({ jpeg, capturedAt }) => {
        this.encoding.push(capturedAt);
        if (this.encoding.length === 2) this.fullSince = performance.now();
        write(jpeg);
        return this.encoding.length < 2;
      },
      (frame) => frame.capturedAt,
    );
    this.pump.setRate(60);
  }

  setRefresh(hz: unknown): void {
    if (hz === 60 || hz === 90 || hz === 120) this.pump.setRate(hz);
  }

  get stalled() {
    // Nine missed 60 Hz refreshes with a full pipe. A quiet page or an
    // isolated capture cannot trip this and no watchdog runs while idle.
    return this.encoding.length === 2 && performance.now() - this.fullSince >= 150;
  }

  push(jpeg: Uint8Array, capturedAt: number): void {
    if (capturedAt <= this.last && capturedAt > this.last - 1_000) return;
    this.last = capturedAt;
    this.pump.push({ jpeg, capturedAt });
  }

  complete(): number | undefined {
    const timestamp = this.encoding.shift();
    this.pump.drain();
    return timestamp;
  }

  close(): void {
    this.pump.close();
    this.encoding.length = 0;
  }
}

function startEncoder(binary: string, emit: (frame: Buffer, capturedAt: number) => void, failed: () => void) {
  const processHandle = spawn(
    binary,
    [
      "-nostdin",
      "-loglevel",
      "error",
      "-protocol_whitelist",
      "pipe",
      "-probesize",
      "32",
      "-analyzeduration",
      "1",
      "-threads",
      "1",
      "-f",
      "mpjpeg",
      // Nominal VP8 rate control. RTP timestamps come from the actual capture cadence.
      "-r",
      "60",
      "-i",
      "pipe:0",
      "-an",
      "-filter_threads",
      "1",
      "-vf",
      "scale=w='min(1600,iw)':h='min(1000,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2:in_range=full:out_range=limited",
      "-pix_fmt",
      "yuv420p",
      "-c:v",
      "libvpx",
      "-threads",
      "2",
      "-deadline",
      "realtime",
      "-cpu-used",
      "8",
      "-lag-in-frames",
      "0",
      "-g",
      "40",
      "-b:v",
      "2500k",
      "-flush_packets",
      "1",
      "-f",
      "ivf",
      "pipe:1",
    ],
    { stdio: ["pipe", "pipe", "ignore"], env: stripHostInternalChildEnv(), windowsHide: true },
  );
  const reader = new IvfReader();
  let stopped = false;
  const queue = new BrowserVideoQueue((jpeg) => {
    const input = processHandle.stdin;
    // A length lets FFmpeg encode an isolated JPEG without waiting for
    // the next delimiter. This also releases the last frame after a stall.
    input.cork();
    input.write(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.byteLength}\r\n\r\n`);
    input.write(jpeg);
    input.write("\r\n");
    input.uncork();
  });
  const fail = () => {
    if (!stopped) failed();
  };
  processHandle.once("error", fail);
  processHandle.once("exit", fail);
  processHandle.stdin.on("error", fail);
  processHandle.stdout.on("error", fail);
  processHandle.stdout.on("data", (chunk: Buffer) => {
    if (stopped) return;
    try {
      reader.push(chunk, (frame) => {
        const capturedAt = queue.complete();
        if (capturedAt !== undefined) emit(frame, capturedAt);
      });
    } catch {
      fail();
    }
  });
  return {
    queue,
    close() {
      stopped = true;
      queue.close();
      processHandle.stdin.destroy();
      processHandle.stdout.destroy();
      if (processHandle.exitCode === null && processHandle.signalCode === null) processHandle.kill("SIGKILL");
    },
  };
}

export function browserVideoRoute(local?: string, remote?: string) {
  const host = local?.replace(/^::ffff:/, "");
  const viewer = remote?.replace(/^::ffff:/, "");
  if (
    !host ||
    !viewer ||
    !isIP(host) ||
    isIP(host) !== isIP(viewer) ||
    !isPrivateOrLocalHostname(host) ||
    !isPrivateOrLocalHostname(viewer)
  )
    return null;
  return { host, viewer };
}

export function browserVideoOffer(sdp: unknown): sdp is string {
  if (typeof sdp !== "string" || sdp.length > 32_768) return false;
  const lines = sdp.split(/\r?\n/).map((line) => line.trim());
  const media = lines.filter((line) => line.startsWith("m="));
  return (
    media.length === 1 &&
    media[0]?.startsWith("m=video ") === true &&
    lines.includes("a=recvonly") &&
    lines.some((line) => /^a=rtpmap:\d+ VP8\/90000$/i.test(line)) &&
    !lines.some((line) => /^a=(candidate:|ice-lite|sendrecv|sendonly|inactive|end-of-candidates)/i.test(line))
  );
}

let activeVideoPeers = 0;

export class BrowserVideo {
  private readonly route: ReturnType<typeof browserVideoRoute>;
  private readonly send: (message: unknown) => void;
  private attempt = 0;
  private current: {
    id: number;
    width: number;
    height: number;
    binary: string;
    peer?: RTCPeerConnection;
    encoder?: ReturnType<typeof startEncoder>;
    playing: boolean;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  private enabled = false;
  private failed = false;
  private earliestStart = 0;
  private nextRecovery = 0;

  constructor(route: ReturnType<typeof browserVideoRoute>, send: (message: unknown) => void) {
    this.route = route;
    this.send = send;
  }

  get available() {
    return this.enabled && !this.failed && this.route !== null;
  }

  enable(value: boolean) {
    this.enabled = value;
    if (!value) this.stop();
  }

  stop(failed = false) {
    const state = this.current;
    if (!state) return;
    this.current = null;
    // A setup that never produced a picture stays on JPEG. A proven peer
    // may recover from a network change without reopening the control socket.
    this.failed ||= failed && !state.playing;
    this.earliestStart = Date.now() + 1_000;
    if (failed && state.playing) {
      this.earliestStart = Math.max(this.earliestStart, this.nextRecovery);
      this.nextRecovery = this.earliestStart + 30_000;
    }
    activeVideoPeers--;
    clearTimeout(state.timer);
    state.encoder?.close();
    void state.peer?.close().catch(() => {});
    this.send({ type: "rtc_stop", id: state.id });
  }

  push(jpeg: Uint8Array, width: number, height: number, now: number, capturedAt = now) {
    if (!this.available || jpeg.byteLength > BROWSER_FRAME_LIMIT) return false;
    const state = this.current;
    if (state && (state.width !== width || state.height !== height)) this.stop();
    if (!this.current) {
      if (now < this.earliestStart || activeVideoPeers >= 4 || !width || !height) return false;
      const binary = resolveExecutablesOnPath("ffmpeg", process.env)[0];
      if (!binary) {
        this.failed = true;
        return false;
      }
      const id = ++this.attempt;
      activeVideoPeers++;
      this.current = {
        id,
        binary,
        width,
        height,
        playing: false,
        timer: setTimeout(() => this.stop(true), 4_000),
      };
      this.send({ type: "rtc_start", id, width, height });
    }
    const queue = this.current.encoder?.queue;
    if (this.current.playing && queue?.stalled) {
      // Hand this same capture to the JPEG path before the peer times out.
      this.stop(true);
      return false;
    }
    queue?.push(jpeg, capturedAt);
    return this.current.playing;
  }

  async signal(message: { type: string; id?: unknown; sdp?: unknown; displayHz?: unknown }) {
    const state = this.current;
    if (!state || state.id !== message.id || !this.route) return;
    if (message.type === "rtc_failed") return this.stop(true);
    if (message.type === "rtc_playing" && state.encoder) {
      state.encoder.queue.setRefresh(message.displayHz);
      state.playing = true;
      clearTimeout(state.timer);
      state.timer = setTimeout(() => this.stop(true), 2_000);
      return;
    }
    if (message.type !== "rtc_offer" || state.peer) return;
    if (!browserVideoOffer(message.sdp)) return this.stop(true);
    const fail = () => {
      if (state === this.current) this.stop(true);
    };
    try {
      const { host, viewer } = this.route;
      const peer = new RTCPeerConnection({
        iceServers: [],
        iceUseDefaultStunServer: false,
        iceUseTcp: false,
        iceTcpPassive: false,
        iceLite: true,
        iceInterfaceAddresses: isIP(host) === 4 ? { udp4: host } : { udp6: host },
        iceFilterCandidatePair: (pair) => pair.remoteCandidate.host === viewer,
        codecs: { video: [useVP8()] },
      });
      state.peer = peer;
      const track = new MediaStreamTrack({ kind: "video" });
      peer.addTransceiver(track, { direction: "sendonly" });
      peer.connectionStateChange.subscribe((status) => {
        if (this.current !== state) return;
        if (status === "failed" || status === "closed" || status === "disconnected") return fail();
        if (status !== "connected" || state.encoder) return;
        const packetizer = new Vp8Packetizer();
        let lastTimestamp = 0;
        try {
          state.encoder = startEncoder(
            state.binary,
            (frame, capturedAt) => {
              lastTimestamp = Math.max(lastTimestamp + 1, Math.round(capturedAt * 90));
              for (const packet of packetizer.packetize(frame, lastTimestamp >>> 0)) track.writeRtp(packet);
            },
            fail,
          );
        } catch {
          fail();
        }
      });
      await peer.setRemoteDescription({ type: "offer", sdp: message.sdp });
      if (this.current !== state) return;
      const answer = await peer.createAnswer();
      if (this.current !== state) return;
      await peer.setLocalDescription(answer);
      if (this.current !== state) return;
      const sdp = peer.localDescription?.sdp;
      if (!sdp?.includes("a=candidate:")) return fail();
      this.send({ type: "rtc_answer", id: state.id, sdp });
    } catch {
      fail();
    }
  }
}
