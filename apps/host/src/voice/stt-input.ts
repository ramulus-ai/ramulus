import { type FileHandle, open, stat, statfs, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { VoiceError } from "./recognizer.ts";
import { VAD_DEFAULT_INITIAL_NOISE_FLOOR } from "./vad.ts";

const PCM_PER_SECOND = 32_000;
const SEGMENT_SECONDS = 30;
const MAX_SECONDS = 60 * 120;
const MAX_PCM_BYTES = PCM_PER_SECOND * MAX_SECONDS;
const WAV_OVERHEAD = 1024 * 1024;
const ACTIVE = 2;

// One FIFO per Host voice manager. Count the entire job, including conversion,
// worker/CLI fallback and file cleanup. Leave room for short dictation alongside
// one long recording. The eight-request limit matches the Sherpa worker.
export class TranscriptionQueue {
  readonly lifetime = new AbortController();
  private readonly waiting = new Set<() => void>();
  private readonly active = new Set<Promise<unknown>>();

  async run<T>(signal: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const stop = signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal;
    stop.throwIfAborted();
    if (this.active.size + this.waiting.size >= 8)
      throw new VoiceError(503, "stt_failed", "Voice worker queue is full");
    return new Promise<T>((resolve, reject) => {
      const abort = () => {
        this.waiting.delete(start);
        reject(stop.reason);
      };
      const start = () => {
        this.waiting.delete(start);
        stop.removeEventListener("abort", abort);
        const job = Promise.resolve().then(() => {
          stop.throwIfAborted();
          return work(stop);
        });
        this.active.add(job);
        job.then(resolve, reject).finally(() => {
          this.active.delete(job);
          this.waiting.values().next().value?.();
        });
      };
      if (this.active.size < ACTIVE) start();
      else {
        this.waiting.add(start);
        stop.addEventListener("abort", abort, { once: true });
      }
    });
  }

  async close() {
    this.lifetime.abort();
    await Promise.allSettled(this.active);
  }
}

function tooLarge() {
  return new VoiceError(413, "audio_too_large", "Decoded audio exceeds the local transcription limit");
}

// Leave room for a canonical segment and the other active converter.
async function audioSpace(dir: string, required: number) {
  const disk = await statfs(dir);
  const available = Math.floor((disk.bavail * disk.bsize) / ACTIVE) - 4 * WAV_OVERHEAD;
  if (available < required) throw new VoiceError(503, "audio_convert_failed", "Insufficient audio workspace");
  return available;
}

// Cap FFmpeg itself one second beyond the accepted duration so truncation is
// always detectable, including a successful exit when the muxer hits -fs.
export async function conversionLimit(dir: string) {
  const available = await audioSpace(dir, PCM_PER_SECOND);
  const pcm = Math.min(MAX_PCM_BYTES, Math.floor(available / PCM_PER_SECOND) * PCM_PER_SECOND);
  return { pcm, file: pcm + WAV_OVERHEAD, seconds: pcm / PCM_PER_SECOND + 1 };
}

export async function convertWav(
  output: string,
  limit: number,
  signal: AbortSignal,
  convert: (signal: AbortSignal) => Promise<unknown>,
) {
  const guard = new AbortController();
  const stop = AbortSignal.any([signal, guard.signal]);
  stop.throwIfAborted();
  // CoreAudio has no -fs equivalent. Stop an expanding file during conversion
  // as well as checking the final extent before reading a single sample.
  let checking = false;
  const timer = setInterval(async () => {
    if (checking) return;
    checking = true;
    const info = await stat(output).catch(() => null);
    if (info && info.size >= limit) guard.abort(tooLarge());
    checking = false;
  }, 100);
  timer.unref();
  try {
    await convert(stop);
    if ((await stat(output)).size >= limit) throw tooLarge();
  } finally {
    clearInterval(timer);
    stop.throwIfAborted();
  }
}

async function readFully(file: FileHandle, buffer: Buffer, position: number) {
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, position + offset);
    if (!bytesRead) throw new VoiceError(400, "audio_convert_failed", "Incomplete PCM audio");
    offset += bytesRead;
  }
}

interface PcmFormat {
  sampleRate: number;
  channels: number;
  frameBytes: number;
  sampleBytes: number;
  float: boolean;
}

async function wavData(file: FileHandle, input: WavInput, signal?: AbortSignal) {
  const maxPcm = input.pcmLimit ?? MAX_PCM_BYTES;
  const { size } = await file.stat();
  if (size >= maxPcm + WAV_OVERHEAD) throw tooLarge();
  const header = Buffer.alloc(40);
  await readFully(file, header.subarray(0, 12), 0);
  const invalid = () =>
    new VoiceError(400, "audio_convert_failed", input.fallbackWav ? "Invalid WAV" : "Invalid converted WAV");
  if (header.toString("ascii", 0, 4) !== "RIFF" || header.toString("ascii", 8, 12) !== "WAVE") throw invalid();
  let format: PcmFormat | undefined;
  let simpleMono = false;
  for (let offset = 12; offset + 8 <= size && offset < WAV_OVERHEAD; ) {
    signal?.throwIfAborted();
    await readFully(file, header.subarray(0, 8), offset);
    const id = header.toString("ascii", 0, 4);
    const length = header.readUInt32LE(4);
    offset += 8;
    if (offset + length > size) throw invalid();
    if (id === "fmt ") {
      if (format || length < 16) throw invalid();
      await readFully(file, header.subarray(0, length), offset);
      let codec = header.readUInt16LE(0);
      if (codec === 0xfffe) {
        // WAVE_FORMAT_EXTENSIBLE embeds the format tag in a subtype GUID.
        if (length < 40 || header.readUInt16LE(16) < 22) throw invalid();
        if (header.toString("hex", 26, 40) !== "000000001000800000aa00389b71") throw invalid();
        codec = header.readUInt16LE(24);
      }
      const channels = header.readUInt16LE(2);
      const sampleRate = header.readUInt32LE(4);
      const byteRate = header.readUInt32LE(8);
      const frameBytes = header.readUInt16LE(12);
      const sampleBytes = header.readUInt16LE(14) / 8;
      // Compressed blocks do not describe a fixed number of decoded frames.
      const integer = codec === 1 && [1, 2, 3, 4].includes(sampleBytes);
      const float = codec === 3 && [4, 8].includes(sampleBytes);
      if (!integer && !float) throw new VoiceError(400, "audio_convert_failed", "Unsupported WAV encoding");
      if (!channels || !sampleRate || sampleRate * 2 > 0xffff_ffff) throw invalid();
      if (frameBytes !== channels * sampleBytes || byteRate !== sampleRate * frameBytes) throw invalid();
      if (!input.fallbackWav && (channels !== 1 || sampleRate !== 16_000 || sampleBytes !== 2)) throw invalid();
      format = { channels, sampleRate, frameBytes, sampleBytes, float };
      simpleMono = length === 16 && channels === 1 && sampleBytes === 2;
    }
    if (id === "data") {
      if (!length) throw new VoiceError(400, "empty_audio", "Audio payload is empty");
      if (!format || length % format.frameBytes) throw invalid();
      const frames = length / format.frameBytes;
      if (frames > format.sampleRate * MAX_SECONDS || length > maxPcm || frames * 2 > maxPcm) throw tooLarge();
      // Never pass an extensible header or unchecked trailing data to the native reader.
      const reusable = simpleMono && size === offset + length && (offset === 44 || format.sampleRate !== 16_000);
      return { offset, frames, format, reusable };
    }
    offset += length + (length % 2);
  }
  throw invalid();
}

// Mix a bounded batch at a time, retaining the source clock. Average all
// channels before rounding to the recognizer's signed 16-bit mono samples.
async function readMono(file: FileHandle, pcm: Buffer, offset: number, format: PcmFormat, signal?: AbortSignal) {
  const { channels, frameBytes, sampleBytes, float } = format;
  if (channels === 1 && sampleBytes === 2) return readFully(file, pcm, offset);
  const scale = (float ? 32768 : 2 ** (16 - sampleBytes * 8)) / channels;
  const batch = Buffer.allocUnsafe(Math.min(pcm.length / 2, Math.floor((64 * 1024) / frameBytes)) * frameBytes);
  for (let out = 0; out < pcm.length; ) {
    signal?.throwIfAborted();
    const block = batch.subarray(0, ((pcm.length - out) / 2) * frameBytes);
    await readFully(file, block, offset);
    for (let i = 0; i < block.length; ) {
      let sum = 0;
      for (let channel = 0; channel < channels; channel++) {
        if (float) sum += sampleBytes === 4 ? block.readFloatLE(i) : block.readDoubleLE(i);
        else sum += sampleBytes === 1 ? block.readUInt8(i) - 128 : block.readIntLE(i, sampleBytes);
        i += sampleBytes;
      }
      const sample = Math.round(sum * scale);
      if (!Number.isFinite(sample)) throw new VoiceError(400, "audio_convert_failed", "Invalid WAV sample");
      pcm.writeInt16LE(Math.max(-32768, Math.min(32767, sample)), out);
      out += 2;
    }
    offset += block.length;
  }
}

// Center the cut in the longest pause so both recognizers hear the
// surrounding silence. With continuous speech use the quietest 100 ms.
// Text-only backends cannot disambiguate overlap from a repeated word.
function splitPcm(pcm: Buffer, sampleRate: number) {
  let best = pcm.length;
  let lowest = Infinity;
  let quiet = 0;
  let longest = 0;
  const samples = Math.max(1, Math.round(sampleRate / 10));
  const window = samples * 2;
  const noise = samples * (VAD_DEFAULT_INITIAL_NOISE_FLOOR * 32768) ** 2;
  for (let end = pcm.length; end - window >= pcm.length - sampleRate * 2 * 4; end -= window) {
    let energy = 0;
    for (let i = end - window; i < end; i += 2) energy += pcm.readInt16LE(i) ** 2;
    quiet = energy <= noise ? quiet + samples : 0;
    if (quiet > longest) {
      longest = quiet;
      best = end - window + Math.floor(quiet / 2) * 2;
    } else if (!longest && energy < lowest) {
      lowest = energy;
      best = end - window + Math.floor(samples / 2) * 2;
    }
  }
  return best;
}

export interface WavInput {
  path: string;
  pcmLimit?: number;
  fallbackWav?: boolean;
}

export async function* recognitionClips(input: WavInput, dir: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (input.pcmLimit === undefined && !input.fallbackWav) {
    yield input.path;
    return;
  }
  const file = await open(input.path, "r");
  try {
    const { offset, frames, format, reusable } = await wavData(file, input, signal);
    signal?.throwIfAborted();
    // A short, native-rate fallback keeps its original WAV header. Long
    // recordings must use the actual sample clock even without a converter.
    const { sampleRate, frameBytes } = format;
    const segmentFrames = sampleRate * SEGMENT_SECONDS;
    if (reusable && frames <= segmentFrames) {
      yield input.path;
      return;
    }
    const capacity = 44 + Math.min(frames, segmentFrames) * 2;
    if (input.fallbackWav) await audioSpace(dir, capacity);
    const buffer = Buffer.allocUnsafe(capacity);
    const path = join(dir, "segment.wav");
    for (let start = 0; start < frames; ) {
      signal?.throwIfAborted();
      const pcm = buffer.subarray(44, 44 + (frames - start) * 2);
      await readMono(file, pcm, offset + start * frameBytes, format, signal);
      const count = frames - start > segmentFrames ? splitPcm(pcm, sampleRate) : pcm.length;
      writeMonoHeader(buffer, count, sampleRate);
      await writeFile(path, buffer.subarray(0, 44 + count), { mode: 0o600, signal });
      yield path;
      start += count / 2;
    }
  } finally {
    await file.close();
  }
}

export function canonicalInput(path: string, bytes: Buffer): WavInput {
  const length = bytes.readUInt32LE(40);
  if (bytes.readUInt16LE(32) !== 2 || bytes.readUInt32LE(28) !== PCM_PER_SECOND)
    throw new VoiceError(400, "audio_convert_failed", "Invalid WAV");
  if (bytes.length < length + 44 || length % 2)
    throw new VoiceError(400, "audio_convert_failed", "Incomplete PCM audio");
  return bytes.length === length + 44 && length <= PCM_PER_SECOND * SEGMENT_SECONDS
    ? { path }
    : { path, pcmLimit: MAX_PCM_BYTES };
}

export function joinTranscripts(parts: string[]) {
  const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
  const chunks: string[] = [];
  for (const part of parts) {
    if (!part) continue;
    const previous = chunks.at(-1);
    if (previous && !(cjk.test(previous.slice(-1)) && cjk.test(part.slice(0, 1)))) chunks.push(" ");
    chunks.push(part);
  }
  return chunks.join("");
}

export function wrapPcm16kMonoWav(pcm: Buffer): Buffer {
  const wav = Buffer.allocUnsafe(44 + pcm.length);
  writeMonoHeader(wav, pcm.length, 16_000);
  pcm.copy(wav, 44);
  return wav;
}

function writeMonoHeader(header: Buffer, bytes: number, sampleRate: number) {
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + bytes, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32); // block align
  header.writeUInt16LE(16, 34); // bits per sample
  header.write("data", 36, "ascii");
  header.writeUInt32LE(bytes, 40);
}
