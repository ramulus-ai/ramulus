import { open } from "node:fs/promises";
import type { StudioOutputCapabilities } from "@ramulus/core";
import { studioGifTicks } from "@ramulus/core";
import { mediaTools } from "./media.ts";

// The screen compositor uses H.264 and PCM segments even for GIF output.
// Never advertise GIF on a Host which cannot build that intermediate.
export function outputCapabilities(encoders: string, filters: string, muxers: string): StudioOutputCapabilities {
  const names = (list: string) => new Set(list.split("\n").map((line) => line.trim().split(/\s+/)[1]));
  const codecs = names(encoders);
  const available = names(filters);
  const containers = names(muxers);
  const mp4 =
    ["libx264", "pcm_s16le", "aac", "png"].every((key) => codecs.has(key)) &&
    ["mov", "mp4"].every((key) => containers.has(key)) &&
    ["fps", "scale", "overlay", "blackdetect", "loudnorm"].every((key) => available.has(key));
  const gif = mp4 && codecs.has("gif") && containers.has("gif");
  return {
    formats: gif ? ["mp4", "gif"] : mp4 ? ["mp4"] : [],
    resolutions: mp4 ? ["720p", "1080p", "4k"] : [],
    qualities: mp4 ? ["compact", "balanced", "high"] : [],
    gifSizes: gif ? [480, 800] : [],
    maxPixelsPerSecond: 3840 * 2160 * 120,
  };
}

// Share discovery across polling clients. A render rechecks the installed
// tools before saving a new revision, including after a long editing session.
let cached: { expires: number; value: Promise<StudioOutputCapabilities> } | undefined;
export function studioOutputCapabilities(refresh = false) {
  if (!cached || refresh || cached.expires <= Date.now()) {
    const value = mediaTools()
      .then(([encoders, filters, muxers]) => outputCapabilities(encoders.stdout, filters.stdout, muxers.stdout))
      .catch(() => outputCapabilities("", "", ""));
    cached = { expires: Date.now() + 30_000, value };
  }
  return cached.value;
}

function invalid(): never {
  throw new Error("studio_invalid_master");
}

// Read only generated GIF89a files. Walk length-delimited blocks instead of
// looking for marker bytes inside compressed pixels. The working set is
// bounded even for hour-long captures, and every frame needs a real delay.
export async function inspectGif(path: string, signal?: AbortSignal) {
  const file = await open(path, "r");
  try {
    const { size } = await file.stat();
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let pos = 0;
    let offset = 0;
    let length = 0;
    async function read(n: number) {
      if (pos + n > size) invalid();
      if (pos + n > offset + length) {
        signal?.throwIfAborted();
        offset = pos;
        length = (await file.read(buffer, 0, buffer.length, pos)).bytesRead;
        if (length < n) invalid();
      }
      const start = pos - offset;
      pos += n;
      return buffer.subarray(start, start + n);
    }
    async function byte() {
      return (await read(1)).readUInt8();
    }
    function palette(packed: number) {
      if (packed & 128) pos += 3 * (2 << (packed & 7));
    }
    const header = await read(13);
    if (header.toString("ascii", 0, 6) !== "GIF89a") invalid();
    const width = header.readUInt16LE(6);
    const height = header.readUInt16LE(8);
    palette(header.readUInt8(10));
    let frames = 0;
    let ticks = 0;
    let delay = 0;
    let loop = false;
    const delays: Record<number, number> = {};
    while (pos < size) {
      const kind = await byte();
      if (kind === 0x3b) {
        if (pos !== size || delay || !frames || !loop) invalid();
        return {
          width,
          height,
          frames,
          loop,
          bytes: size,
          durationMs: ticks * 10,
          fps: (100 * frames) / ticks,
          delaysCentiseconds: delays,
        };
      }
      if (kind === 0x21) {
        const extension = await byte();
        if (extension === 0xf9) {
          const control = await read(6);
          if (delay || control.readUInt8(0) !== 4 || control.readUInt8(5) !== 0) invalid();
          delay = control.readUInt16LE(2);
          if (!delay) invalid();
          continue;
        }
        if (extension === 0xff) {
          const application = await read(await byte());
          if (loop || application.toString("ascii") !== "NETSCAPE2.0") invalid();
          const data = await read(5);
          if (!data.equals(Buffer.from([3, 1, 0, 0, 0]))) invalid();
          loop = true;
          continue;
        }
        if (extension !== 0xfe) invalid();
      } else if (kind === 0x2c) {
        const image = await read(9);
        if (
          image.readUInt16LE(0) + image.readUInt16LE(4) > width ||
          image.readUInt16LE(2) + image.readUInt16LE(6) > height
        )
          invalid();
        palette(image.readUInt8(8));
        await byte(); // LZW minimum code size
        ticks += delay;
        if (!delay || ticks !== studioGifTicks(++frames)) invalid();
        delays[delay] = (delays[delay] ?? 0) + 1;
        delay = 0;
      } else invalid();
      // Image data or comment sub-blocks, terminated by a zero byte.
      for (let count = await byte(); count; count = await byte()) pos += count;
    }
    return invalid();
  } finally {
    await file.close();
  }
}

// FFmpeg's null output uses passthrough timing. Progress counts the frames
// actually decoded, independent of untrusted stream metadata or an encoder.
export function decodedFrames(stdout: string) {
  const last = Array.from(stdout.matchAll(/^frame=\s*(\d+)\s*$/gm)).at(-1);
  if (!last || !stdout.includes("progress=end")) invalid();
  return Number(last[1]);
}
