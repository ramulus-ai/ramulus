// Local-first Voice Manager:
// - Auto-managed Sherpa-ONNX offline runtime (ASR + neural TTS)
// - Offline STT multi-model manager (SenseVoice, X-ASR and Qwen3-ASR)
// - Multi-engine TTS (offline Kokoro by default, with optional VITS, Qwen and Edge voices)
// - Persists VoiceConfig in SQLite `host_kv`.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { release, tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  CLOUD_STT_PRESETS,
  CloudSttPresetId,
  type CloudSttStatus,
  type CloudSttTestRequest,
  type CloudSttTestResult,
  DEFAULT_VOICE_TERMS,
  type DictationChunk,
  getCloudSttPreset,
  hasKokoroPair,
  isLocalTtsActive,
  LOCAL_STT_MODELS,
  LOCAL_TTS_MODELS,
  LocalSttModelId,
  type LocalSttModelSpec,
  type LocalSttModelStatus,
  LocalTtsModelId,
  type LocalTtsModelSpec,
  type LocalTtsModelStatus,
  type LocalVoiceStatus,
  QWEN_TTS_MODEL_ID,
  RetiredCloudSttPresetId,
  RetiredSttModelId,
  type SherpaRuntimeStatus,
  usesKokoroDefaults,
  VoiceConfig,
  type VoiceConfigUpdate,
  type VoiceDownloadMirror,
  type VoiceSynthesizeRequest,
  type VoiceTranscribeResult,
} from "@ramulus/core";
import { resolveExecutablesOnPath } from "../runtime/manager.ts";
import type { Repo } from "../storage/repo.ts";
import {
  CLOUD_STT_VAULT_NAMESPACE,
  type CloudSttRealtimeSession,
  type CloudSttRealtimeSessionOptions,
  type CloudSttSecretsStore,
  cloudSttApiKeySecretName,
  cloudSttAppIdSecretName,
  maskCloudSttSecret,
  openCloudSttRealtimeSession,
  testCloudSttConnection,
  transcribeWithCloudStt,
} from "./cloud-stt.ts";
import { openVoiceDownload } from "./download.ts";
import { kokoroModelForSpeech } from "./kokoro.ts";
import { installQwen, qwenDownloadBytes, qwenInstalled, qwenWav, streamQwen } from "./qwen-tts.ts";
import { QwenWorker } from "./qwen-worker.ts";
import { hasRecognitionFiles, parseSherpaAsrOutput, recognizerFor, VoiceError } from "./recognizer.ts";
import {
  extractTarArchive,
  resolveExtractedRoot,
  type SherpaNodeAddon,
  SherpaRuntimeManager,
} from "./sherpa-runtime.ts";
import { resolveSherpaAddonInfo, type SherpaAddonInfo, SherpaWorker } from "./sherpa-worker.ts";
import { compressSpeech } from "./speech-encoding.ts";
import {
  defaultEdgeSynthesize,
  type EdgeSynthesizeFn,
  kokoroModelFiles,
  resolveEdgeVoice,
  type SynthesizedSpeech,
  synthesizeWithSherpaLocal,
} from "./tts-service.ts";
import type { VadMode } from "./vad.ts";
import { applyVoiceTerms, createDictationMatcher } from "./voice-terms.ts";

const execFileAsync = promisify(execFile);
const VOICE_CONFIG_KV_KEY = "voice_config";
const DEFAULT_TRANSCRIBE_TIMEOUT_MS = 120_000;
const MAX_AUDIO_BYTES = 25 * 1024 * 1024; // 25 MiB
const CLOUD_REALTIME_MAX_SESSIONS = 8;
const CLOUD_REALTIME_IDLE_TTL_MS = 30_000;

export { VoiceError } from "./recognizer.ts";
export type VoiceExecFileFn = (
  file: string,
  args: readonly string[],
  options: {
    env?: NodeJS.ProcessEnv;
    timeout?: number;
    maxBuffer?: number;
    windowsHide?: boolean;
    signal?: AbortSignal | undefined;
  },
) => Promise<{ stdout: string; stderr: string }>;

export interface LocalVoiceManagerOptions {
  repo: Repo;
  vault?: CloudSttSecretsStore;
  modelsDir: string;
  getEnv?: () => NodeJS.ProcessEnv;
  fetchFn?: typeof fetch;
  execFileFn?: VoiceExecFileFn;
  extractArchiveFn?: (archivePath: string, destDir: string) => Promise<void>;
  edgeSynthesizeFn?: EdgeSynthesizeFn;
  loadOnlineAddonFn?: () => Promise<SherpaNodeAddon | null>;
  catalog?: readonly LocalSttModelSpec[];
  ttsCatalog?: readonly LocalTtsModelSpec[];
  autoInstallRuntime?: boolean;
  platform?: NodeJS.Platform;
  arch?: string;
  osRelease?: string;
  now?: () => number;
}

export interface StreamingVoiceReadiness {
  readonly streamingSupported: boolean;
  readonly onlineModelReady: boolean;
  readonly offlineFallbackReady: boolean;
  readonly vadMode: VadMode;
  readonly onlineModelId: string | null;
  readonly sileroVadPath: string | null;
}

export type LocalVoiceStatusWithStreaming = LocalVoiceStatus & StreamingVoiceReadiness;

export interface TranscribeAudioInput {
  /** Short WAV windows produced internally by the retained Live recognizer. */
  livePcm?: true;
  /** Internal opt-in for Studio captions. Keep timings out of dictation responses. */
  onTokenTiming?: (tokens: unknown, timestamps: unknown, durations: unknown) => void;
  bytes: Buffer;
  mime: string;
  fileName?: string | undefined;
  language?: string | undefined;
  signal?: AbortSignal | undefined;
}

interface DownloadProgressState {
  downloading: boolean;
  progressPercent: number;
  downloadedBytes: number;
  totalBytes: number | null;
  error: string | null;
}

function sha256File(filePath: string): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", rejectPromise);
    stream.on("end", () => resolvePromise(hash.digest("hex")));
  });
}

function isWavAudio(mime: string, fileName?: string): boolean {
  const lowerMime = mime.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (lowerMime === "audio/wav" || lowerMime === "audio/x-wav" || lowerMime === "audio/wave") {
    return true;
  }
  return Boolean(fileName && extname(fileName).toLowerCase() === ".wav");
}

function isCanonical16kMonoWav(bytes: Buffer): boolean {
  if (bytes.byteLength <= 44) return false;
  if (bytes.toString("ascii", 0, 4) !== "RIFF") return false;
  if (bytes.toString("ascii", 8, 12) !== "WAVE") return false;
  if (bytes.toString("ascii", 12, 16) !== "fmt ") return false;
  if (bytes.readUInt32LE(16) !== 16) return false; // canonical PCM fmt chunk (sherpa-onnx rejects 40-byte extensible headers)
  if (bytes.readUInt16LE(20) !== 1) return false; // PCM
  if (bytes.readUInt16LE(22) !== 1) return false; // mono
  if (bytes.readUInt32LE(24) !== 16_000) return false; // 16 kHz
  if (bytes.readUInt16LE(34) !== 16) return false; // 16-bit
  if (bytes.toString("ascii", 36, 40) !== "data") return false;
  return bytes.readUInt32LE(40) > 0;
}

// Bound the extra base64 IPC allocation to five seconds of mono speech.
// Only strip the precise header produced by wrapPcm16kMonoWav. Other
// containers and longer recordings retain the file decoder's semantics.
function livePcm16({ bytes, livePcm }: TranscribeAudioInput) {
  if (!livePcm || bytes.length > 44 + 5 * 32_000 || bytes.length % 2 || !isCanonical16kMonoWav(bytes)) return null;
  if (
    bytes.readUInt32LE(4) !== bytes.length - 8 ||
    bytes.readUInt32LE(28) !== 32_000 ||
    bytes.readUInt16LE(32) !== 2 ||
    bytes.readUInt32LE(40) !== bytes.length - 44
  )
    return null;
  return bytes.toString("base64", 44);
}

function extractWavDataChunk(bytes: Buffer): Buffer | null {
  if (bytes.byteLength < 44) return null;
  if (bytes.toString("ascii", 0, 4) !== "RIFF" || bytes.toString("ascii", 8, 12) !== "WAVE") return null;
  let offset = 12;
  while (offset + 8 <= bytes.byteLength) {
    const chunkId = bytes.toString("ascii", offset, offset + 4);
    const chunkSize = bytes.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    const dataEnd = Math.min(bytes.byteLength, dataStart + chunkSize);
    if (chunkId === "data") {
      return bytes.subarray(dataStart, dataEnd);
    }
    // RIFF chunks are word-aligned (padded to even byte boundary)
    offset = dataStart + chunkSize + (chunkSize % 2);
  }
  return null;
}

// FFmpeg may insert metadata between the PCM format and data chunks.
function* qwenWavSegments(path: string, workDir: string) {
  const limit = 25 * 32_000;
  if (statSync(path).size <= limit + 44) {
    yield path;
    return;
  }
  const wav = readFileSync(path);
  const pcm = extractWavDataChunk(wav);
  if (
    !pcm ||
    pcm.length <= limit ||
    pcm.length % 2 ||
    wav.toString("ascii", 12, 16) !== "fmt " ||
    wav.readUInt16LE(20) !== 1 ||
    wav.readUInt16LE(22) !== 1 ||
    wav.readUInt32LE(24) !== 16_000 ||
    wav.readUInt16LE(34) !== 16
  ) {
    yield path;
    return;
  }

  // Minimize RMS over 100 ms windows in the last two seconds. Prefer the latest tie.
  const window = 3200;
  const segment = join(workDir, "segment.wav");
  let start = 0;
  while (start < pcm.length) {
    const end = Math.min(start + limit, pcm.length);
    let cut = end;
    if (end < pcm.length) {
      let lowest = Infinity;
      for (let offset = end - window; offset >= end - 64_000; offset -= window) {
        let energy = 0;
        for (let i = offset; i < offset + window; i += 2) energy += pcm.readInt16LE(i) ** 2;
        if (energy < lowest) {
          lowest = energy;
          cut = offset + window / 2;
        }
      }
    }
    writeFileSync(segment, wrapPcm16kMonoWav(pcm.subarray(start, cut)), { mode: 0o600 });
    yield segment;
    start = cut;
  }
}

export function wrapPcm16kMonoWav(pcm: Buffer): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcm.byteLength, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(16_000, 24); // sample rate
  header.writeUInt32LE(32_000, 28); // byte rate (16000 * 1 * 2)
  header.writeUInt16LE(2, 32); // block align
  header.writeUInt16LE(16, 34); // bits per sample
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcm.byteLength, 40);
  return Buffer.concat([header, pcm]);
}

function safeAudioExt(mime: string, fileName?: string): string {
  if (fileName) {
    const ext = extname(fileName).replace(/^\./, "").toLowerCase();
    if (/^[a-z0-9]{2,5}$/.test(ext)) return ext;
  }
  const lower = mime.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (lower === "audio/mpeg" || lower === "audio/mp3") return "mp3";
  if (lower === "audio/mp4" || lower === "audio/x-m4a" || lower === "audio/m4a") return "m4a";
  if (lower === "audio/ogg") return "ogg";
  if (lower === "audio/webm" || lower === "video/webm") return "webm";
  if (lower === "audio/flac") return "flac";
  if (lower === "audio/wav" || lower === "audio/x-wav" || lower === "audio/wave") return "wav";
  return "bin";
}

function parseContentRangeTotal(header: string | null): number | null {
  if (!header) return null;
  const match = /\/(\d+)$/.exec(header.trim());
  if (!match?.[1]) return null;
  const n = Number.parseInt(match[1], 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function isArchiveFilename(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return lower.endsWith(".tar.bz2") || lower.endsWith(".tbz2") || lower.endsWith(".tar.gz") || lower.endsWith(".tgz");
}

// Status needs the full size. Recognition only needs to establish that required
// files exist, without walking unrelated subdirectories such as test_wavs.
function inspectModelDirectory(dir: string, probe?: "onnx" | "onnx_and_tokens") {
  let bytes = 0;
  let hasOnnx = false;
  let hasTokens = false;
  const stack = [dir];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (cur === undefined) break;
    let entries: string[];
    try {
      entries = readdirSync(cur);
    } catch {
      continue;
    }
    for (const name of entries) {
      const full = join(cur, name);
      try {
        const st = lstatSync(full);
        if (st.isDirectory()) {
          stack.push(full);
        } else if (st.isFile()) {
          bytes += st.size;
          if (st.size > 0 && name.endsWith(".onnx")) hasOnnx = true;
          if (st.size > 0 && name === "tokens.txt") hasTokens = true;
          if (probe && hasOnnx && (probe === "onnx" || hasTokens)) return { hasOnnx, hasTokens, bytes: 0 };
        }
      } catch {
        // ignore
      }
    }
  }
  return { hasOnnx, hasTokens, bytes };
}

export interface CloudRealtimeSessionStoreOptions {
  maxSessions?: number;
  idleTtlMs?: number;
  now?: () => number;
  createSession?: (options: Parameters<typeof openCloudSttRealtimeSession>[0]) => CloudSttRealtimeSession;
}

interface CloudRealtimeSessionEntry {
  readonly session: CloudSttRealtimeSession;
  lastUsedAt: number;
  nextIndex: number | null;
  bytes: number;
}

/**
 * Keeps one upstream realtime socket per owner/session pair and bounds the
 * number of sockets retained by a Host. Entries are intentionally ephemeral.
 */
export class CloudRealtimeSessionStore {
  readonly #maxSessions: number;
  readonly #idleTtlMs: number;
  readonly #now: () => number;
  readonly #createSession: (options: Parameters<typeof openCloudSttRealtimeSession>[0]) => CloudSttRealtimeSession;
  readonly #entries = new Map<string, CloudRealtimeSessionEntry>();
  readonly #sweeper: ReturnType<typeof setInterval>;

  constructor(options: CloudRealtimeSessionStoreOptions = {}) {
    this.#maxSessions = Math.max(1, Math.floor(options.maxSessions ?? CLOUD_REALTIME_MAX_SESSIONS));
    this.#idleTtlMs = Math.max(1, options.idleTtlMs ?? CLOUD_REALTIME_IDLE_TTL_MS);
    this.#now = options.now ?? (() => Date.now());
    this.#createSession = options.createSession ?? openCloudSttRealtimeSession;
    this.#sweeper = setInterval(() => this.sweep(), Math.min(this.#idleTtlMs, 5_000));
    (this.#sweeper as unknown as { unref?: () => void }).unref?.();
  }

  static key(owner: string, session: string): string {
    return JSON.stringify([owner, session]);
  }

  get size(): number {
    return this.#entries.size;
  }

  // Reserve the index before waiting for the upstream handshake or commit.
  acceptChunk(key: string, chunk: Pick<DictationChunk, "index" | "final">, bytes: number): CloudSttRealtimeSession {
    const entry = this.#entries.get(key);
    const now = this.#now();
    if (!entry || now - entry.lastUsedAt >= this.#idleTtlMs) {
      if (entry) this.remove(key, entry.session);
      throw new VoiceError(409, "preview_expired", "Preview session unavailable");
    }
    if (chunk.index !== entry.nextIndex) {
      throw new VoiceError(409, "preview_sequence", "Expected the next preview audio chunk.");
    }
    if (entry.bytes + bytes > MAX_AUDIO_BYTES) {
      this.remove(key, entry.session);
      throw new VoiceError(413, "audio_too_large", "Audio payload exceeds the 25 MB limit");
    }
    entry.bytes += bytes;
    entry.nextIndex = chunk.final ? null : chunk.index + 1;
    entry.lastUsedAt = now;
    return entry.session;
  }

  open(key: string, options: Parameters<typeof openCloudSttRealtimeSession>[0]): CloudSttRealtimeSession {
    const existing = this.#entries.get(key);
    if (existing) {
      const now = this.#now();
      if (now - existing.lastUsedAt < this.#idleTtlMs) {
        return existing.session;
      }
      this.remove(key, existing.session);
    }
    this.sweep();
    if (this.#entries.size >= this.#maxSessions) {
      throw new VoiceError(
        409,
        "preview_capacity",
        "Too many Cloud STT preview sessions are active. Finish or cancel another dictation first.",
      );
    }
    const session = this.#createSession(options);
    this.#entries.set(key, { session, lastUsedAt: this.#now(), nextIndex: 0, bytes: 0 });
    return session;
  }

  remove(key: string, expected?: CloudSttRealtimeSession): boolean {
    const entry = this.#entries.get(key);
    if (!entry || (expected && entry.session !== expected)) return false;
    this.#entries.delete(key);
    try {
      entry.session.close();
    } catch {
      // Teardown is best effort and must not mask the request that caused it.
    }
    return true;
  }

  discard(owner: string, session: string): boolean {
    return this.remove(CloudRealtimeSessionStore.key(owner, session));
  }

  sweep(now = this.#now()): number {
    let removed = 0;
    for (const [key, entry] of this.#entries) {
      if (now - entry.lastUsedAt < this.#idleTtlMs) continue;
      if (this.remove(key, entry.session)) removed += 1;
    }
    return removed;
  }

  close(): void {
    clearInterval(this.#sweeper);
    for (const [key, entry] of this.#entries) this.remove(key, entry.session);
    this.#entries.clear();
  }
}

const REALTIME_DASHSCOPE_URL = "wss://dashscope.aliyuncs.com/api-ws/v1";
const REALTIME_OPENAI_URL = "wss://api.openai.com/v1/realtime?intent=transcription";

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function normalizedUrl(value: unknown): URL | null {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    return new URL(value.trim());
  } catch {
    return null;
  }
}

function isLegacyDashScopeUrl(value: unknown): boolean {
  const parsed = normalizedUrl(value);
  return parsed?.hostname === "dashscope.aliyuncs.com" && parsed.pathname.replace(/\/+$/, "") === "/compatible-mode/v1";
}

function isLegacyOpenAiUrl(value: unknown): boolean {
  const parsed = normalizedUrl(value);
  return parsed?.hostname === "api.openai.com" && parsed.pathname.replace(/\/+$/, "") === "/v1";
}

function migrateCloudSttConfig(raw: unknown): Record<string, unknown> | undefined {
  const cloud = asRecord(raw);
  if (!cloud) return undefined;

  const parsedPreset = CloudSttPresetId.safeParse(cloud.preset);
  const preset = parsedPreset.success ? parsedPreset.data : "volcengine";
  const presets = asRecord(cloud.presets);
  const migratedPresets: Record<string, Record<string, string>> = {};

  for (const [presetId, rawOverride] of Object.entries(presets ?? {})) {
    if (RetiredCloudSttPresetId.safeParse(presetId).success || !CloudSttPresetId.safeParse(presetId).success) continue;
    const override = asRecord(rawOverride);
    if (!override) continue;
    const next: Record<string, string> = {};
    if (typeof override.baseUrl === "string") next.baseUrl = override.baseUrl;
    if (typeof override.model === "string") next.model = override.model;

    if (presetId === "dashscope") {
      if (isLegacyDashScopeUrl(next.baseUrl)) next.baseUrl = REALTIME_DASHSCOPE_URL;
      if (next.model === "qwen3-asr-flash") next.model = "qwen3-asr-flash-realtime";
    } else if (presetId === "openai") {
      if (isLegacyOpenAiUrl(next.baseUrl)) next.baseUrl = REALTIME_OPENAI_URL;
      if (next.model === "gpt-transcribe" || next.model === "gpt-4o-mini-transcribe" || next.model === "whisper-1") {
        next.model = "gpt-live-transcribe";
      }
    }

    if (Object.keys(next).length > 0) migratedPresets[presetId] = next;
  }

  const nextCloud: Record<string, unknown> = {
    ...cloud,
    preset,
  };
  if (Object.keys(migratedPresets).length > 0) nextCloud.presets = migratedPresets;
  else delete nextCloud.presets;
  return nextCloud;
}

/** Normalize persisted voice preferences without dropping valid terms, TTS, or unrelated fields. */
export function normalizeStoredVoiceConfig(raw: unknown): VoiceConfig {
  if (!raw || typeof raw !== "object") return VoiceConfig.parse({});
  const record = { ...(raw as Record<string, unknown>) };
  // Migrate superseded local model IDs before validating the rest of the stored settings.
  if (RetiredSttModelId.safeParse(record.activeModelId).success) record.activeModelId = "sensevoice-small-int8";
  const migratedCloud = migrateCloudSttConfig(record.cloudStt);
  if (migratedCloud) record.cloudStt = migratedCloud;
  else delete record.cloudStt;

  const parsed = VoiceConfig.safeParse(record);
  if (parsed.success) return parsed.data;

  // A malformed optional field should not reset an otherwise usable voice profile. Validate each
  // top-level field against the full schema so defaults and all valid fields survive independently.
  const defaults = VoiceConfig.parse({}) as unknown as Record<string, unknown>;
  const preserved: Record<string, unknown> = { ...defaults };
  for (const [key, value] of Object.entries(record)) {
    const fieldCandidate = VoiceConfig.safeParse({ ...defaults, [key]: value });
    if (!fieldCandidate.success) continue;
    const candidate = fieldCandidate.data as unknown as Record<string, unknown>;
    if (Object.hasOwn(candidate, key)) preserved[key] = candidate[key];
  }
  return VoiceConfig.parse(preserved);
}

export class LocalVoiceManager {
  readonly #repo: Repo;
  readonly #vault: CloudSttSecretsStore | null;
  readonly #modelsDir: string;
  readonly #ttsModelsDir: string;
  readonly #getEnv: () => NodeJS.ProcessEnv;
  readonly #fetchFn: typeof fetch;
  readonly #execFileFn: VoiceExecFileFn;
  readonly #extractArchiveFn: (archivePath: string, destDir: string) => Promise<void>;
  readonly #edgeSynthesizeFn: EdgeSynthesizeFn;
  readonly #catalog: readonly LocalSttModelSpec[];
  readonly #ttsCatalog: readonly LocalTtsModelSpec[];
  readonly #autoInstallRuntime: boolean;
  readonly #sherpa: SherpaRuntimeManager;
  readonly #platform: NodeJS.Platform;
  readonly #now: () => number;
  #activeDownloads = 0;
  readonly #waitingDownloads: (() => void)[] = [];
  readonly #downloads = new Map<string, DownloadProgressState>();
  readonly #inFlight = new Map<string, Promise<LocalSttModelStatus>>();
  readonly #ttsInFlight = new Map<string, Promise<LocalTtsModelStatus>>();
  readonly #onlineWorker = new SherpaWorker();
  readonly #cloudRealtimeSessions: CloudRealtimeSessionStore;
  readonly #normalizeDictation = createDictationMatcher();
  readonly #asrWorker = new SherpaWorker();
  readonly #ttsWorker = new SherpaWorker();
  readonly #addonInfo: SherpaAddonInfo | null;
  readonly #qwenWorker = new QwenWorker();
  #qwenInference: Promise<void> = Promise.resolve();
  #qwenRequests = 0;
  readonly #lifetime = new AbortController();

  async close(): Promise<void> {
    this.#cloudRealtimeSessions.close();
    this.#lifetime.abort();
    await Promise.allSettled([
      this.#asrWorker.close(),
      this.#onlineWorker.close(),
      this.#ttsWorker.close(),
      this.#qwenWorker.close(),
      this.#qwenInference,
      ...this.#inFlight.values(),
      ...this.#ttsInFlight.values(),
    ]);
  }

  constructor(options: LocalVoiceManagerOptions) {
    this.#repo = options.repo;
    this.#vault = options.vault ?? null;
    this.#modelsDir = resolve(options.modelsDir);
    this.#ttsModelsDir = resolve(this.#modelsDir, "tts");
    this.#getEnv = options.getEnv ?? (() => process.env);
    this.#fetchFn = options.fetchFn ?? fetch;
    this.#execFileFn =
      options.execFileFn ??
      (async (file, args, opts) => {
        const res = await execFileAsync(file, [...args], {
          encoding: "utf8",
          env: opts.env,
          timeout: opts.timeout,
          maxBuffer: opts.maxBuffer,
          windowsHide: opts.windowsHide ?? true,
          signal: opts.signal,
        });
        return { stdout: String(res.stdout ?? ""), stderr: String(res.stderr ?? "") };
      });
    this.#extractArchiveFn = options.extractArchiveFn ?? extractTarArchive;
    this.#edgeSynthesizeFn = options.edgeSynthesizeFn ?? defaultEdgeSynthesize;
    this.#catalog = options.catalog ?? LOCAL_STT_MODELS;
    const runtimePlatform = options.platform ?? process.platform;
    this.#platform = runtimePlatform;
    this.#addonInfo = resolveSherpaAddonInfo(runtimePlatform, options.arch);
    // The MLX Metal wheels require macOS 14 (Darwin 23) or later.
    const supportsMlx =
      runtimePlatform === "darwin" &&
      (options.arch ?? process.arch) === "arm64" &&
      Number.parseInt(options.osRelease ?? release(), 10) >= 23;
    this.#ttsCatalog = (options.ttsCatalog ?? LOCAL_TTS_MODELS).filter(
      (spec) => spec.kind !== "qwen_mlx" || supportsMlx,
    );
    this.#autoInstallRuntime = options.autoInstallRuntime ?? true;
    this.#now = options.now ?? (() => Date.now());
    this.#cloudRealtimeSessions = new CloudRealtimeSessionStore({ now: this.#now });
    this.#sherpa = new SherpaRuntimeManager({
      runtimeRoot: join(this.#modelsDir, "_runtime"),
      getEnv: this.#getEnv,
      fetchFn: this.#fetchFn,
      ...(options.platform ? { platform: options.platform } : {}),
      ...(options.arch ? { arch: options.arch } : {}),
      extractArchiveFn: this.#extractArchiveFn,
      ...(options.loadOnlineAddonFn ? { loadOnlineAddonFn: options.loadOnlineAddonFn } : {}),
    });
    this.#prepareSelectedQwen(this.getConfig());
  }

  #prepareSelectedQwen(config: VoiceConfig) {
    const selected =
      config.ttsEnabled && config.ttsProvider === "local_neural" && config.ttsLocalModelId === QWEN_TTS_MODEL_ID;
    this.#qwenWorker.setKeepWarm(selected && config.ttsQwenKeepWarm === true);
    if (!selected) return;
    const spec = this.#ttsCatalog.find((model) => model.id === QWEN_TTS_MODEL_ID);
    if (spec && this.#isTtsInstalledOnDisk(spec).installed)
      this.#qwenWorker.prepare(this.#ttsTargetPath(spec), this.#getEnv());
  }

  get modelsDir(): string {
    return this.#modelsDir;
  }

  get sherpaRuntime(): SherpaRuntimeManager {
    return this.#sherpa;
  }

  getStreamingReadiness(): StreamingVoiceReadiness {
    let whisper: boolean | undefined;
    let sherpa: boolean | undefined;
    const offlineFallbackReady = this.#catalog.some((spec) => {
      if (!this.#isSttInstalledOnDisk(spec).installed) return false;
      if (spec.engine === "whisper_cpp") {
        whisper ??= !!this.#resolveWhisperBinary();
        return whisper;
      }
      sherpa ??= !!this.#sherpa.resolveAsrBinary();
      return sherpa;
    });
    return this.#streamingReadiness(offlineFallbackReady);
  }

  #streamingReadiness(offlineFallbackReady: boolean): StreamingVoiceReadiness {
    const onlineModel = this.#sherpa.resolveOnlineModel(this.#modelsDir);
    const sileroVadPath = this.#sherpa.resolveSileroVadModel(this.#modelsDir);
    return {
      streamingSupported: true,
      onlineModelReady: onlineModel !== null,
      offlineFallbackReady,
      vadMode: sileroVadPath !== null ? "silero" : "adaptive_energy",
      onlineModelId: onlineModel?.modelId ?? null,
      sileroVadPath,
    };
  }

  getConfig(): VoiceConfig {
    const stored = this.#repo.getKv<unknown>(VOICE_CONFIG_KV_KEY);
    const config = normalizeStoredVoiceConfig(stored);
    return config.terms === undefined ? { ...config, terms: DEFAULT_VOICE_TERMS.map((term) => ({ ...term })) } : config;
  }

  #resolveCloudSttSettings(config: VoiceConfig, presetOverride?: CloudSttPresetId) {
    const preset = presetOverride ?? config.cloudStt.preset;
    const def = getCloudSttPreset(preset);
    const override = config.cloudStt.presets?.[preset];
    const baseUrl = override?.baseUrl?.trim() || def.defaultBaseUrl;
    const model = override?.model?.trim() || def.defaultModel;
    const apiKey =
      this.#vault?.readInternalSecret(CLOUD_STT_VAULT_NAMESPACE, cloudSttApiKeySecretName(preset))?.trim() || "";
    const appId =
      this.#vault?.readInternalSecret(CLOUD_STT_VAULT_NAMESPACE, cloudSttAppIdSecretName(preset))?.trim() || "";
    return { preset, baseUrl, model, apiKey, appId, ready: Boolean(apiKey && baseUrl && model) };
  }

  #buildCloudSttStatus(config: VoiceConfig): CloudSttStatus {
    const resolved = this.#resolveCloudSttSettings(config);
    const configuredPresets: CloudSttPresetId[] = [];
    if (this.#vault) {
      for (const preset of CLOUD_STT_PRESETS) {
        const storedKey =
          preset.id === resolved.preset
            ? resolved.apiKey
            : this.#vault.readInternalSecret(CLOUD_STT_VAULT_NAMESPACE, cloudSttApiKeySecretName(preset.id))?.trim();
        if (storedKey) configuredPresets.push(preset.id);
      }
    }
    const configured = Boolean(resolved.apiKey);
    return {
      supported: true,
      configured,
      ready: resolved.ready,
      apiKeyHint: maskCloudSttSecret(resolved.apiKey),
      appIdHint: maskCloudSttSecret(resolved.appId),
      appIdConfigured: Boolean(resolved.appId),
      configuredPresets,
      effectivePreset: resolved.preset,
      effectiveBaseUrl: resolved.baseUrl,
      effectiveModel: resolved.model,
    };
  }

  updateConfig(patch: VoiceConfigUpdate): VoiceConfig {
    const current = this.getConfig();
    if (patch.activeModelId && !this.#isSttInstalledOnDisk(this.#findSpec(patch.activeModelId)).installed) {
      throw new VoiceError(
        409,
        "stt_model_not_installed",
        "Download the selected transcription model in Settings › Voice.",
      );
    }
    if (patch.ttsLocalModelId && !this.#isTtsInstalledOnDisk(this.#findTtsSpec(patch.ttsLocalModelId)).installed) {
      throw new VoiceError(
        409,
        "tts_model_not_installed",
        "Download the selected offline TTS model in Settings › Voice.",
      );
    }
    const { cloudSttApiKey, cloudSttAppId, cloudStt: cloudSttPatch, ...configPatch } = patch;
    const nextCloudStt = cloudSttPatch
      ? {
          ...current.cloudStt,
          ...(cloudSttPatch.preset !== undefined ? { preset: cloudSttPatch.preset } : {}),
          ...(cloudSttPatch.fallbackToLocal !== undefined ? { fallbackToLocal: cloudSttPatch.fallbackToLocal } : {}),
          ...(cloudSttPatch.presets !== undefined
            ? {
                presets: {
                  ...(current.cloudStt.presets ?? {}),
                  ...Object.fromEntries(
                    Object.entries(cloudSttPatch.presets)
                      .filter(
                        (entry): entry is [string, { baseUrl?: string; model?: string }] => entry[1] !== undefined,
                      )
                      .map(([presetKey, override]) => [
                        presetKey,
                        {
                          ...(current.cloudStt.presets?.[presetKey as CloudSttPresetId] ?? {}),
                          ...override,
                        },
                      ]),
                  ),
                },
              }
            : {}),
        }
      : current.cloudStt;
    const selectingVoice = configPatch.ttsLocalModelId !== undefined || configPatch.ttsLocalSpeakerId !== undefined;
    const merged = VoiceConfig.safeParse({
      ...current,
      ...(selectingVoice && { ttsKokoroAuto: false }),
      ...configPatch,
      cloudStt: nextCloudStt,
    });
    if (!merged.success) {
      throw new VoiceError(400, "invalid_config", merged.error.issues[0]?.message ?? "Invalid voice configuration");
    }
    if (cloudSttApiKey !== undefined || cloudSttAppId !== undefined) {
      if (!this.#vault) {
        throw new VoiceError(503, "vault_unavailable", "Encrypted secret storage is unavailable on this Host.");
      }
      const targetPreset = merged.data.cloudStt.preset;
      const apiKeyName = cloudSttApiKeySecretName(targetPreset);
      const appIdName = cloudSttAppIdSecretName(targetPreset);
      const prevApiKey = this.#vault.readInternalSecret(CLOUD_STT_VAULT_NAMESPACE, apiKeyName);
      const prevAppId = this.#vault.readInternalSecret(CLOUD_STT_VAULT_NAMESPACE, appIdName);
      try {
        if (cloudSttApiKey !== undefined) {
          const trimmedKey = cloudSttApiKey === null ? null : cloudSttApiKey.trim() || null;
          this.#vault.setInternalSecret(CLOUD_STT_VAULT_NAMESPACE, apiKeyName, trimmedKey);
        }
        if (cloudSttAppId !== undefined) {
          const trimmedAppId = cloudSttAppId === null ? null : cloudSttAppId.trim() || null;
          this.#vault.setInternalSecret(CLOUD_STT_VAULT_NAMESPACE, appIdName, trimmedAppId);
        }
        this.#repo.setKv(VOICE_CONFIG_KV_KEY, merged.data, this.#now());
      } catch (error) {
        if (cloudSttApiKey !== undefined) {
          try {
            this.#vault.setInternalSecret(CLOUD_STT_VAULT_NAMESPACE, apiKeyName, prevApiKey);
          } catch {
            // Preserve the original persistence error if compensation also fails.
          }
        }
        if (cloudSttAppId !== undefined) {
          try {
            this.#vault.setInternalSecret(CLOUD_STT_VAULT_NAMESPACE, appIdName, prevAppId);
          } catch {
            // Preserve the original persistence error if compensation also fails.
          }
        }
        throw error;
      }
    } else {
      this.#repo.setKv(VOICE_CONFIG_KV_KEY, merged.data, this.#now());
    }
    if (
      current.activeModelId !== merged.data.activeModelId ||
      current.language !== merged.data.language ||
      current.sttProvider !== merged.data.sttProvider ||
      patch.terms !== undefined
    )
      this.#asrWorker.reset();
    if (
      current.ttsLocalModelId !== merged.data.ttsLocalModelId ||
      current.ttsProvider !== merged.data.ttsProvider ||
      current.ttsEnabled !== merged.data.ttsEnabled
    )
      this.#ttsWorker.reset();
    if (
      current.ttsLocalModelId !== merged.data.ttsLocalModelId ||
      current.ttsProvider !== merged.data.ttsProvider ||
      current.ttsQwenKeepWarm !== merged.data.ttsQwenKeepWarm ||
      current.ttsEnabled !== merged.data.ttsEnabled
    )
      this.#prepareSelectedQwen(merged.data);
    return merged.data;
  }

  #findSpec(modelId: string): LocalSttModelSpec {
    const parsedId = LocalSttModelId.safeParse(modelId);
    if (!parsedId.success) {
      throw new VoiceError(404, "unknown_model", `Unknown local STT model: ${modelId}`);
    }
    const spec = this.#catalog.find((m) => m.id === parsedId.data);
    if (!spec) {
      throw new VoiceError(404, "unknown_model", `Unknown local STT model: ${modelId}`);
    }
    return spec;
  }

  #findTtsSpec(modelId: string): LocalTtsModelSpec {
    const parsedId = LocalTtsModelId.safeParse(modelId);
    if (!parsedId.success) {
      throw new VoiceError(404, "unknown_model", `Unknown local TTS model: ${modelId}`);
    }
    const spec = this.#ttsCatalog.find((m) => m.id === parsedId.data);
    if (!spec) {
      throw new VoiceError(404, "unknown_model", `Unknown local TTS model: ${modelId}`);
    }
    return spec;
  }

  #sttTargetPath(spec: LocalSttModelSpec): string {
    return spec.dirName ? join(this.#modelsDir, spec.dirName) : join(this.#modelsDir, spec.fileName);
  }

  #ttsTargetPath(spec: LocalTtsModelSpec): string {
    return join(this.#ttsModelsDir, spec.dirName);
  }

  #isSttInstalledOnDisk(spec: LocalSttModelSpec, target = this.#sttTargetPath(spec), measureSize = false) {
    if (spec.dirName) {
      try {
        const st = statSync(target);
        if (st.isDirectory()) {
          const probe = spec.modelKind === "sense_voice" ? "onnx_and_tokens" : "onnx";
          const info = inspectModelDirectory(target, measureSize ? undefined : probe);
          if (
            info.hasOnnx &&
            (spec.modelKind !== "sense_voice" || info.hasTokens) &&
            hasRecognitionFiles(spec, target)
          ) {
            return { installed: true, bytes: info.bytes, path: target };
          }
        }
      } catch {
        // not installed
      }
      return { installed: false, bytes: 0, path: target };
    }
    try {
      const st = statSync(target);
      if (st.isFile() && st.size > 0) {
        return { installed: true, bytes: st.size, path: target };
      }
    } catch {
      // not installed
    }
    return { installed: false, bytes: 0, path: target };
  }

  #isTtsInstalledOnDisk(spec: LocalTtsModelSpec, target = this.#ttsTargetPath(spec)) {
    if (spec.kind === "qwen_mlx") {
      const installed = qwenInstalled(target);
      return { installed, bytes: installed ? qwenDownloadBytes : 0, path: target };
    }
    try {
      const st = statSync(target);
      if (st.isDirectory()) {
        const info = inspectModelDirectory(target);
        if (info.hasOnnx && info.hasTokens && (spec.kind !== "kokoro" || kokoroModelFiles(target))) {
          return { installed: true, bytes: info.bytes, path: target };
        }
      }
    } catch {
      // not installed
    }
    return { installed: false, bytes: 0, path: target };
  }

  #resolveWhisperBinary(): string | null {
    const env = this.#getEnv();
    const explicit = env.RAMULUS_WHISPER_CLI_BIN?.trim();
    if (explicit && existsSync(explicit)) return explicit;
    for (const candidate of ["whisper-cli", "whisper-cpp", "whisper"]) {
      const found = resolveExecutablesOnPath(candidate, env);
      if (found[0]) return found[0];
    }
    return null;
  }

  #resolveFfmpegBinary(): string | null {
    const env = this.#getEnv();
    const explicit = env.RAMULUS_FFMPEG_BIN?.trim();
    if (explicit && existsSync(explicit)) return explicit;
    const found = resolveExecutablesOnPath("ffmpeg", env);
    return found[0] ?? null;
  }

  #resolveAfconvertBinary(): string | null {
    if (this.#platform !== "darwin") return null;
    if (existsSync("/usr/bin/afconvert")) return "/usr/bin/afconvert";
    const found = resolveExecutablesOnPath("afconvert", this.#getEnv());
    return found[0] ?? null;
  }

  #buildSttStatus(spec: LocalSttModelSpec, config: VoiceConfig): LocalSttModelStatus {
    const disk = this.#isSttInstalledOnDisk(spec, this.#sttTargetPath(spec), true);
    const dl = this.#downloads.get(`stt:${spec.id}`);
    if (dl?.downloading) {
      return {
        ...spec,
        installed: disk.installed,
        active: disk.installed && config.activeModelId === spec.id,
        downloading: true,
        progressPercent: dl.progressPercent,
        downloadedBytes: dl.downloadedBytes,
        totalBytes: dl.totalBytes,
        localPath: disk.installed ? disk.path : null,
        error: dl.error,
      };
    }
    return {
      ...spec,
      installed: disk.installed,
      active: disk.installed && config.activeModelId === spec.id,
      downloading: false,
      progressPercent: disk.installed ? 100 : 0,
      downloadedBytes: disk.installed ? disk.bytes : 0,
      totalBytes: disk.installed ? disk.bytes : Math.round(spec.sizeMb * 1024 * 1024),
      localPath: disk.installed ? disk.path : null,
      error: dl?.error ?? null,
    };
  }

  #buildTtsStatus(spec: LocalTtsModelSpec, config: VoiceConfig): LocalTtsModelStatus {
    const disk = this.#isTtsInstalledOnDisk(spec);
    const dl = this.#downloads.get(`tts:${spec.id}`);
    if (dl?.downloading) {
      return {
        ...spec,
        installed: disk.installed,
        active: disk.installed && isLocalTtsActive(config, spec.id),
        downloading: true,
        progressPercent: dl.progressPercent,
        downloadedBytes: dl.downloadedBytes,
        totalBytes: dl.totalBytes,
        localPath: disk.installed ? disk.path : null,
        error: dl.error,
      };
    }
    return {
      ...spec,
      installed: disk.installed,
      active: disk.installed && isLocalTtsActive(config, spec.id),
      downloading: false,
      progressPercent: disk.installed ? 100 : 0,
      downloadedBytes: disk.installed ? disk.bytes : 0,
      totalBytes: disk.installed ? disk.bytes : Math.round(spec.sizeMb * 1024 * 1024),
      localPath: disk.installed ? disk.path : null,
      error: dl?.error ?? null,
    };
  }

  getStatus(): LocalVoiceStatusWithStreaming {
    const config = this.getConfig();
    const whisperCliPath = this.#resolveWhisperBinary();
    const sherpaRuntime = this.#sherpa.getStatus();
    const models = this.#catalog.map((spec) => this.#buildSttStatus(spec, config));
    const ttsModels = this.#ttsCatalog.map((spec) => this.#buildTtsStatus(spec, config));
    // Reuse this request's model listings and binary lookups. A second pass
    // through the model directories and PATH would block every Host request.
    const streaming = this.#streamingReadiness(
      models.some(
        (model) => model.installed && (model.engine === "whisper_cpp" ? !!whisperCliPath : !!sherpaRuntime.asrPath),
      ),
    );
    const bridge = Boolean(this.#workerAddon(sherpaRuntime.asrPath));
    return {
      config,
      cloudStt: this.#buildCloudSttStatus(config),
      models,
      ttsModels,
      sherpaRuntime,
      whisperCliAvailable: whisperCliPath !== null,
      whisperCliPath,
      sherpaAvailable: sherpaRuntime.asrPath !== null,
      sherpaTtsAvailable: sherpaRuntime.ttsPath !== null,
      modelsDir: this.#modelsDir,
      livePreviewReady:
        models.some((m) => m.modelKind === "x_asr" && m.installed) && this.#onlineWorker.available && bridge,
      incrementalDictation:
        bridge && (config.activeModelId === "x-asr-160ms" ? this.#onlineWorker : this.#asrWorker).available,
      ...streaming,
    };
  }

  async installSherpaRuntime(mirrorOverride?: VoiceDownloadMirror): Promise<SherpaRuntimeStatus> {
    const mirror = mirrorOverride ?? this.getConfig().mirror;
    try {
      return await this.#sherpa.ensureInstalled(mirror);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new VoiceError(503, "runtime_install_failed", msg);
    }
  }

  startInstallSherpaRuntime(mirrorOverride?: VoiceDownloadMirror): SherpaRuntimeStatus {
    const mirror = mirrorOverride ?? this.getConfig().mirror;
    try {
      return this.#sherpa.startInstall(mirror);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new VoiceError(503, "runtime_install_failed", msg);
    }
  }

  // STT and TTS share one FIFO. Hand a released slot directly to the
  // next job so a burst of selections cannot run all extractors together.
  async #withDownloadSlot<T>(run: () => Promise<T>): Promise<T> {
    if (this.#activeDownloads >= 2) await new Promise<void>((resolve) => this.#waitingDownloads.push(resolve));
    else this.#activeDownloads++;
    try {
      this.#lifetime.signal.throwIfAborted();
      return await run();
    } finally {
      const next = this.#waitingDownloads.shift();
      if (next) next();
      else this.#activeDownloads--;
    }
  }

  async #downloadArtifact(input: {
    progressKey: string;
    id: string;
    baseDir: string;
    fileName: string;
    dirName: string | null;
    sizeMb: number;
    url: string;
    officialUrl: string;
    validate?: (dir: string) => boolean;
    sha256: string | null;
    expectedBytes?: number;
    onProgress?: (bytes: number) => void;
  }): Promise<void> {
    mkdirSync(input.baseDir, { recursive: true, mode: 0o700 });
    const partPath = join(input.baseDir, `${input.fileName}.part`);
    const targetPath = input.dirName ? join(input.baseDir, input.dirName) : join(input.baseDir, input.fileName);

    let existingPartBytes = 0;
    try {
      const st = statSync(partPath);
      if (st.isFile() && st.size > 0) existingPartBytes = st.size;
    } catch {
      existingPartBytes = 0;
    }
    if (input.expectedBytes && existingPartBytes >= input.expectedBytes) {
      if (existingPartBytes === input.expectedBytes && input.sha256 && (await sha256File(partPath)) === input.sha256) {
        renameSync(partPath, targetPath);
        input.onProgress?.(existingPartBytes);
        return;
      }
      unlinkSync(partPath);
      existingPartBytes = 0;
    }

    const progress: DownloadProgressState = {
      downloading: true,
      progressPercent: 0,
      downloadedBytes: existingPartBytes,
      totalBytes: Math.round(input.sizeMb * 1024 * 1024),
      error: null,
    };
    this.#downloads.set(input.progressKey, progress);

    try {
      const res = await openVoiceDownload(
        this.#fetchFn,
        input.url,
        input.officialUrl,
        existingPartBytes,
        this.#lifetime.signal,
      );
      if (!res.ok) {
        await res.body?.cancel();
        throw new VoiceError(
          503,
          "download_failed",
          `Failed to download voice model '${input.id}' (HTTP ${res.status})`,
        );
      }

      const resumed = res.status === 206 && existingPartBytes > 0;
      const startOffset = resumed ? existingPartBytes : 0;
      const contentLengthHeader = res.headers.get("content-length");
      const parsedLength = contentLengthHeader ? Number.parseInt(contentLengthHeader, 10) : Number.NaN;
      const rangeTotal = parseContentRangeTotal(res.headers.get("content-range"));
      const totalBytes =
        rangeTotal ??
        (Number.isFinite(parsedLength) && parsedLength > 0
          ? startOffset + parsedLength
          : Math.round(input.sizeMb * 1024 * 1024));

      progress.downloadedBytes = startOffset;
      progress.totalBytes = totalBytes;
      progress.progressPercent = totalBytes > 0 ? Math.min(92, Math.round((startOffset / totalBytes) * 90)) : 0;

      const file = await open(partPath, resumed ? "a" : "w", 0o600);
      const reader = res.body?.getReader();
      const writeChunk = async (chunk: Uint8Array) => {
        await file.writeFile(chunk);
        progress.downloadedBytes += chunk.byteLength;
        input.onProgress?.(progress.downloadedBytes);
        if (totalBytes > 0)
          progress.progressPercent = Math.min(92, Math.round((90 * progress.downloadedBytes) / totalBytes));
      };
      try {
        if (reader) {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value?.byteLength) await writeChunk(value);
          }
        } else {
          await writeChunk(new Uint8Array(await res.arrayBuffer()));
        }
      } catch (error) {
        await reader?.cancel().catch(() => {});
        throw error;
      } finally {
        reader?.releaseLock();
        await file.close();
      }

      if (progress.downloadedBytes <= 0) {
        try {
          unlinkSync(partPath);
        } catch {
          // ignore
        }
        throw new VoiceError(400, "empty_download", `Downloaded file for '${input.id}' was empty`);
      }

      if (
        (input.expectedBytes && progress.downloadedBytes !== input.expectedBytes) ||
        (rangeTotal && progress.downloadedBytes !== rangeTotal)
      ) {
        throw new VoiceError(503, "download_failed", "The model download was interrupted. Retry to resume.");
      }
      if (input.sha256) {
        const digest = await sha256File(partPath);
        if (digest.toLowerCase() !== input.sha256.toLowerCase()) {
          try {
            unlinkSync(partPath);
          } catch {
            // ignore
          }
          throw new VoiceError(
            400,
            "checksum_mismatch",
            `SHA-256 verification failed for '${input.id}' (expected ${input.sha256}, got ${digest})`,
          );
        }
      }

      this.#lifetime.signal.throwIfAborted();
      if (input.dirName && isArchiveFilename(input.fileName)) {
        progress.progressPercent = 94;
        const stageDir = join(input.baseDir, `.extract-${input.id}-${Date.now()}`);
        try {
          await this.#extractArchiveFn(partPath, stageDir);
          const extractedRoot = resolveExtractedRoot(stageDir);
          this.#lifetime.signal.throwIfAborted();
          if (input.validate && !input.validate(extractedRoot)) {
            throw new VoiceError(400, "incomplete_model", `Incomplete voice model '${input.id}'`);
          }
          const backupDir = `${targetPath}.old-${Date.now()}`;
          const hadOld = existsSync(targetPath);
          if (hadOld) renameSync(targetPath, backupDir);
          try {
            renameSync(extractedRoot, targetPath);
          } catch (swapErr) {
            if (hadOld && existsSync(backupDir) && !existsSync(targetPath)) {
              renameSync(backupDir, targetPath);
            }
            throw swapErr;
          }
          if (existsSync(backupDir)) rmSync(backupDir, { recursive: true, force: true });
        } finally {
          if (existsSync(stageDir)) rmSync(stageDir, { recursive: true, force: true });
          if (existsSync(partPath)) {
            try {
              unlinkSync(partPath);
            } catch {
              // ignore
            }
          }
        }
      } else {
        renameSync(partPath, targetPath);
      }

      this.#downloads.delete(input.progressKey);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.#downloads.set(input.progressKey, {
        ...progress,
        downloading: false,
        error: message,
      });
      throw err instanceof VoiceError ? err : new VoiceError(503, "download_failed", message);
    }
  }

  async downloadModel(modelId: string, mirrorOverride?: VoiceDownloadMirror): Promise<LocalSttModelStatus> {
    const spec = this.#findSpec(modelId);
    const existing = this.#inFlight.get(spec.id);
    if (existing) return existing;

    const promise = this.#withDownloadSlot(() => this.#performSttDownload(spec, mirrorOverride)).finally(() => {
      this.#inFlight.delete(spec.id);
    });
    this.#inFlight.set(spec.id, promise);
    return promise;
  }

  /** Kicks off STT model download in the background and returns current status immediately (Relay/tunnel-safe). */
  startDownloadModel(modelId: string, mirrorOverride?: VoiceDownloadMirror): LocalSttModelStatus {
    const spec = this.#findSpec(modelId);
    if (!this.#inFlight.has(spec.id) && !this.#isSttInstalledOnDisk(spec).installed) {
      this.#downloads.set(`stt:${spec.id}`, {
        downloading: true,
        progressPercent: 0,
        downloadedBytes: 0,
        totalBytes: Math.round(spec.sizeMb * 1024 * 1024),
        error: null,
      });
      void this.downloadModel(spec.id, mirrorOverride).catch(() => {});
    }
    return this.#buildSttStatus(spec, this.getConfig());
  }

  async #performSttDownload(
    spec: LocalSttModelSpec,
    mirrorOverride?: VoiceDownloadMirror,
  ): Promise<LocalSttModelStatus> {
    const config = this.getConfig();
    const mirror = mirrorOverride ?? config.mirror;
    const url = mirror === "cn_mirror" ? spec.cnMirrorUrl : spec.officialUrl;

    await this.#downloadArtifact({
      progressKey: `stt:${spec.id}`,
      id: spec.id,
      baseDir: this.#modelsDir,
      fileName: spec.fileName,
      dirName: spec.dirName,
      sizeMb: spec.sizeMb,
      url,
      officialUrl: spec.officialUrl,
      validate: (dir) => this.#isSttInstalledOnDisk(spec, dir).installed,
      sha256: spec.sha256,
    });

    if (spec.engine === "sherpa_onnx" && this.#autoInstallRuntime && !this.#sherpa.getStatus().installed) {
      try {
        await this.#sherpa.ensureInstalled(mirror);
      } catch {
        // Keep model installed; sherpaRuntime.error surfaces clearly in status.
      }
    }

    const latestConfig = this.getConfig();
    const activeSpec = latestConfig.activeModelId
      ? this.#catalog.find((m) => m.id === latestConfig.activeModelId)
      : null;
    const activeInstalled = activeSpec ? this.#isSttInstalledOnDisk(activeSpec).installed : false;
    if (!activeInstalled) {
      this.updateConfig({ activeModelId: spec.id });
    }

    return this.#buildSttStatus(spec, this.getConfig());
  }

  deleteModel(modelId: string): { deleted: boolean; status: LocalVoiceStatus } {
    const spec = this.#findSpec(modelId);
    if (this.#inFlight.has(spec.id)) {
      throw new VoiceError(409, "download_in_progress", `Model '${spec.id}' is currently downloading`);
    }

    this.#recognitionWorker(spec).reset();
    const targetPath = this.#sttTargetPath(spec);
    const partPath = join(this.#modelsDir, `${spec.fileName}.part`);
    const rawArchivePath = join(this.#modelsDir, spec.fileName);
    let deleted = false;
    for (const p of new Set([targetPath, partPath, rawArchivePath])) {
      if (existsSync(p)) {
        try {
          rmSync(p, { recursive: true, force: true });
          if (p === targetPath) deleted = true;
        } catch (err) {
          throw new VoiceError(
            400,
            "delete_failed",
            `Failed to remove model '${spec.id}': ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }
    this.#downloads.delete(`stt:${spec.id}`);

    const config = this.getConfig();
    if (config.activeModelId === spec.id) {
      const nextInstalled = this.#catalog.find((m) => m.id !== spec.id && this.#isSttInstalledOnDisk(m).installed);
      this.updateConfig({ activeModelId: nextInstalled?.id ?? null });
    }

    return { deleted, status: this.getStatus() };
  }

  async downloadTtsModel(modelId: string, mirrorOverride?: VoiceDownloadMirror): Promise<LocalTtsModelStatus> {
    const spec = this.#findTtsSpec(modelId);
    const existing = this.#ttsInFlight.get(spec.id);
    if (existing) return existing;

    const promise = this.#withDownloadSlot(() => this.#performTtsDownload(spec, mirrorOverride)).finally(() => {
      this.#ttsInFlight.delete(spec.id);
    });
    this.#ttsInFlight.set(spec.id, promise);
    return promise;
  }

  /** Kicks off TTS model download in the background and returns current status immediately (Relay/tunnel-safe). */
  startDownloadTtsModel(modelId: string, mirrorOverride?: VoiceDownloadMirror): LocalTtsModelStatus {
    const spec = this.#findTtsSpec(modelId);
    if (!this.#ttsInFlight.has(spec.id) && !this.#isTtsInstalledOnDisk(spec).installed) {
      this.#downloads.set(`tts:${spec.id}`, {
        downloading: true,
        progressPercent: 0,
        downloadedBytes: 0,
        totalBytes: spec.kind === "qwen_mlx" ? qwenDownloadBytes : Math.round(spec.sizeMb * 1024 * 1024),
        error: null,
      });
      void this.downloadTtsModel(spec.id, mirrorOverride).catch(() => {});
    }
    return this.#buildTtsStatus(spec, this.getConfig());
  }

  async #performTtsDownload(
    spec: LocalTtsModelSpec,
    mirrorOverride?: VoiceDownloadMirror,
  ): Promise<LocalTtsModelStatus> {
    const config = this.getConfig();
    const mirror = mirrorOverride ?? config.mirror;
    const url = mirror === "cn_mirror" ? spec.cnMirrorUrl : spec.officialUrl;

    if (spec.kind === "qwen_mlx") {
      if (!this.#isTtsInstalledOnDisk(spec).installed) await this.#downloadQwen(spec, url);
    } else {
      await this.#downloadArtifact({
        progressKey: `tts:${spec.id}`,
        id: spec.id,
        baseDir: this.#ttsModelsDir,
        fileName: spec.fileName,
        dirName: spec.dirName,
        sizeMb: spec.sizeMb,
        url,
        officialUrl: spec.officialUrl,
        validate: (dir) => this.#isTtsInstalledOnDisk(spec, dir).installed,
        sha256: spec.sha256,
      });

      if (this.#autoInstallRuntime && !this.#sherpa.getStatus().ttsPath) {
        try {
          await this.#sherpa.ensureInstalled(mirror);
        } catch {
          // Keep model installed; runtime status surfaces any failure.
        }
      }
    }

    const latestConfig = this.getConfig();
    const activeSpec = latestConfig.ttsLocalModelId
      ? this.#ttsCatalog.find((m) => m.id === latestConfig.ttsLocalModelId)
      : null;
    const activeInstalled = activeSpec ? this.#isTtsInstalledOnDisk(activeSpec).installed : false;
    if (!activeInstalled) {
      this.updateConfig({
        ttsLocalModelId: spec.id,
        ttsLocalSpeakerId: spec.defaultSpeakerId,
        ttsKokoroAuto: spec.kind === "kokoro",
      });
    }

    return this.#buildTtsStatus(spec, this.getConfig());
  }

  async #downloadQwen(spec: LocalTtsModelSpec, url: string): Promise<void> {
    const key = `tts:${spec.id}`;
    const target = this.#ttsTargetPath(spec);
    const stage = `${target}.part`;
    const progress: DownloadProgressState = {
      downloading: true,
      progressPercent: 0,
      downloadedBytes: 0,
      totalBytes: qwenDownloadBytes,
      error: null,
    };
    this.#downloads.set(key, progress);
    try {
      await installQwen({
        stage,
        url,
        env: this.#getEnv(),
        exec: this.#execFileFn,
        signal: this.#lifetime.signal,
        progress: (bytes) => {
          progress.downloadedBytes = bytes;
          progress.progressPercent = Math.min(99, Math.floor((100 * bytes) / qwenDownloadBytes));
        },
        download: (baseDir, fileName, source, size, sha256, onProgress) =>
          this.#downloadArtifact({
            progressKey: `${key}:file`,
            id: spec.id,
            baseDir,
            fileName,
            dirName: null,
            sizeMb: size / (1024 * 1024),
            expectedBytes: size,
            url: source,
            sha256,
            onProgress,
            officialUrl: spec.officialUrl + source.slice(url.length),
          }),
      });
      if (existsSync(target)) rmSync(target, { recursive: true });
      renameSync(stage, target);
      this.#downloads.delete(key);
    } catch (err) {
      progress.downloading = false;
      progress.error = err instanceof Error ? err.message : String(err);
      throw new VoiceError(503, "download_failed", progress.error);
    } finally {
      this.#downloads.delete(`${key}:file`);
    }
  }

  deleteTtsModel(modelId: string): { deleted: boolean; status: LocalVoiceStatus } {
    const spec = this.#findTtsSpec(modelId);
    if (spec.kind === "qwen_mlx" && this.#qwenRequests)
      throw new VoiceError(409, "tts_in_use", "Qwen is synthesizing speech.");
    if (this.#ttsInFlight.has(spec.id)) {
      throw new VoiceError(409, "download_in_progress", `TTS model '${spec.id}' is currently downloading`);
    }

    if (spec.kind === "qwen_mlx") void this.#qwenWorker.close();
    else this.#ttsWorker.reset();
    const targetPath = this.#ttsTargetPath(spec);
    const partPath = join(this.#ttsModelsDir, `${spec.fileName}.part`);
    let deleted = false;
    for (const p of [targetPath, partPath]) {
      if (existsSync(p)) {
        try {
          rmSync(p, { recursive: true, force: true });
          if (p === targetPath) deleted = true;
        } catch (err) {
          throw new VoiceError(
            400,
            "delete_failed",
            `Failed to remove TTS model '${spec.id}': ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }
    this.#downloads.delete(`tts:${spec.id}`);

    const config = this.getConfig();
    if (config.ttsLocalModelId === spec.id) {
      const nextInstalled = this.#ttsCatalog.find((m) => m.id !== spec.id && this.#isTtsInstalledOnDisk(m).installed);
      this.updateConfig({
        ttsLocalModelId: nextInstalled?.id ?? null,
        ttsKokoroAuto: nextInstalled?.kind === "kokoro",
        ...(nextInstalled && { ttsLocalSpeakerId: nextInstalled.defaultSpeakerId }),
      });
    }

    return { deleted, status: this.getStatus() };
  }

  async #ensureWavInput(
    input: TranscribeAudioInput,
    workDir: string,
    requireFfmpegForNonWav: boolean,
  ): Promise<string> {
    const ext = safeAudioExt(input.mime, input.fileName);
    const inputPath = join(workDir, `input.${ext}`);
    writeFileSync(inputPath, input.bytes, { mode: 0o600 });
    const isWav = isWavAudio(input.mime, input.fileName);
    if (isWav) {
      if (input.bytes.byteLength <= 44) {
        throw new VoiceError(400, "empty_audio", "Audio payload is empty");
      }
      if (isCanonical16kMonoWav(input.bytes)) {
        return inputPath;
      }
    }

    const wavPath = join(workDir, "audio-16k.wav");
    const ffmpegBin = this.#resolveFfmpegBinary();
    if (ffmpegBin) {
      try {
        await this.#execFileFn(
          ffmpegBin,
          ["-y", "-i", inputPath, "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", wavPath],
          { env: this.#getEnv(), timeout: 30_000, maxBuffer: 2 * 1024 * 1024, signal: input.signal },
        );
        return existsSync(wavPath) ? wavPath : inputPath;
      } catch (err) {
        if (isWav) return inputPath;
        throw new VoiceError(
          400,
          "audio_convert_failed",
          `Failed to convert audio to WAV via ffmpeg: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    // macOS built-in CoreAudio converter supports m4a/mp4/aac/mp3/caf/aiff/wav (iOS Safari / mobile MediaRecorder fallback).
    // `afconvert -f WAVE` writes a 40-byte WAVE_FORMAT_EXTENSIBLE fmt chunk (plus optional FLLR chunks) that
    // `sherpa-onnx-offline` rejects (`Expected subchunk1_size 16. Given: 40`), so we extract the raw 16kHz LEI16
    // mono PCM `data` chunk and re-wrap it in a canonical 44-byte RIFF PCM header.
    const afconvertBin = ["m4a", "mp4", "aac", "mp3", "caf", "aif", "aiff", "wav"].includes(ext)
      ? this.#resolveAfconvertBinary()
      : null;
    if (afconvertBin) {
      const afWavPath = join(workDir, "audio-afconvert.wav");
      try {
        await this.#execFileFn(afconvertBin, ["-f", "WAVE", "-d", "LEI16@16000", "-c", "1", inputPath, afWavPath], {
          env: this.#getEnv(),
          timeout: 30_000,
          maxBuffer: 2 * 1024 * 1024,
          signal: input.signal,
        });
        if (existsSync(afWavPath)) {
          const rawWav = readFileSync(afWavPath);
          const pcm = extractWavDataChunk(rawWav);
          if (!pcm || pcm.byteLength === 0) {
            throw new VoiceError(400, "empty_audio", "Audio payload is empty");
          }
          writeFileSync(wavPath, wrapPcm16kMonoWav(pcm), { mode: 0o600 });
          return wavPath;
        }
      } catch (err) {
        if (err instanceof VoiceError) throw err;
        // Fall through to structured ffmpeg_unavailable error if afconvert cannot decode this container.
      }
    }

    if (isWav) return inputPath;

    if (requireFfmpegForNonWav) {
      throw new VoiceError(
        503,
        "ffmpeg_unavailable",
        "Converting non-WAV audio requires ffmpeg. Install ffmpeg in System Runtimes or record WAV audio.",
      );
    }
    return inputPath;
  }

  #activeStt(config: VoiceConfig) {
    const selected = this.#catalog.find((spec) => spec.id === config.activeModelId);
    const installed = (spec: LocalSttModelSpec) => this.#isSttInstalledOnDisk(spec).installed;
    if (selected && installed(selected)) return selected;
    const available = (spec: LocalSttModelSpec) => spec !== selected && installed(spec);
    return (
      this.#catalog.find((m) => m.engine === "sherpa_onnx" && available(m)) ??
      this.#catalog.find((m) => m.engine !== "sherpa_onnx" && available(m))
    );
  }

  #workerAddon(binary: string | null) {
    // Respect explicit CLI overrides and keep readiness tied to an installed fallback.
    if (!binary || !this.#sherpa.isManagedBinary(binary) || !this.#addonInfo) return null;
    return this.#sherpa.supportsWorker(binary, this.#addonInfo) ? this.#addonInfo : null;
  }

  #workerOptions(binary: string | null) {
    const addon = this.#workerAddon(binary);
    return addon ? { addon: addon.path, env: this.#sherpa.buildWorkerExecEnv(binary, addon) } : null;
  }

  #recognizer(model: LocalSttModelSpec, language: string, terms: VoiceConfig["terms"]) {
    return recognizerFor(model, this.#sttTargetPath(model), language, terms);
  }

  #recognitionWorker(model: LocalSttModelSpec) {
    return model.modelKind === "x_asr" ? this.#onlineWorker : this.#asrWorker;
  }

  async #previewCloudDictation(
    owner: string,
    chunk: DictationChunk,
    signal: AbortSignal,
    config: VoiceConfig,
    resolved: CloudSttRealtimeSessionOptions,
  ): Promise<string> {
    const key = CloudRealtimeSessionStore.key(owner, chunk.session);
    let session: CloudSttRealtimeSession | undefined;
    const onAbort = () => {
      if (session) this.#cloudRealtimeSessions.remove(key, session);
    };

    if (signal.aborted) {
      throw new VoiceError(409, "aborted", "Cloud STT request was aborted.");
    }
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      if (chunk.index === 0) {
        this.#cloudRealtimeSessions.open(key, {
          preset: resolved.preset,
          baseUrl: resolved.baseUrl,
          model: resolved.model,
          apiKey: resolved.apiKey,
          appId: resolved.appId || null,
          language: (config.language ?? "auto").trim(),
          now: this.#now,
        });
      }
      const pcm = Buffer.from(chunk.pcm, "base64");
      session = this.#cloudRealtimeSessions.acceptChunk(key, chunk, pcm.byteLength);
      if (chunk.index === 0) {
        // The browser sends audio in short, sequential preview requests. Do not
        // make the first request wait for the provider's WebSocket handshake or
        // every later chunk will queue behind it with no interim text visible.
        // CloudRealtimeSession buffers PCM until the provider is ready, while a
        // final-only first request still has to await the handshake before commit.
        if (chunk.final) await session.open();
        else void session.open().catch(() => {});
      }

      if (signal.aborted) throw new VoiceError(409, "aborted", "Cloud STT request was aborted.");
      session.pushPcm16k(pcm);
      if (!chunk.final) return this.#normalizeDictation(session.getLatestText(), config.terms);

      const result = await session.commit();
      return this.#normalizeDictation(result.text, config.terms);
    } catch (error) {
      if (session) this.#cloudRealtimeSessions.remove(key, session);
      throw error;
    } finally {
      signal.removeEventListener("abort", onAbort);
      if (chunk.final && session) this.#cloudRealtimeSessions.remove(key, session);
    }
  }

  async previewDictation(owner: string, chunk: DictationChunk, signal: AbortSignal) {
    const config = this.getConfig();
    const length = Buffer.byteLength(chunk.pcm, "base64");
    if (length % 2) throw new VoiceError(400, "invalid_pcm", "Expected mono 16 kHz PCM16");

    // Recheck the current selection on every delta. The full status also reads
    // credentials for unrelated presets and is only needed by Settings.
    if (config.sttProvider === "cloud_api" || (config.sttProvider === "auto" && !this.#activeStt(config))) {
      const cloud = this.#resolveCloudSttSettings(config);
      if (cloud.ready) return this.#previewCloudDictation(owner, chunk, signal, config, cloud);
    }
    if (!length && !chunk.final) throw new VoiceError(400, "invalid_pcm", "Expected mono 16 kHz PCM16");

    const worker = this.#workerOptions(this.#sherpa.resolveAsrBinary()?.path ?? null);
    const model = this.#findSpec("x-asr-160ms");
    if (
      !worker ||
      !this.#onlineWorker.available ||
      config.livePreview === false ||
      !existsSync(this.#sttTargetPath(model))
    )
      throw new VoiceError(409, "preview_unavailable", "Live preview unavailable");
    const recognizer = this.#recognizer(model, "auto", undefined);
    const result = await this.#onlineWorker.run(
      { ...worker, config: recognizer.config },
      { key: JSON.stringify([owner, chunk.session]), index: chunk.index, pcm: chunk.pcm, final: chunk.final },
      signal,
    );
    if (!result) throw new VoiceError(409, "preview_expired", "Preview session unavailable");
    return this.#normalizeDictation(parseSherpaAsrOutput(result).text, config.terms);
  }

  discardPreview(owner: string, session: string): void {
    this.#cloudRealtimeSessions.discard(owner, session);
    this.#onlineWorker.discardPreview(JSON.stringify([owner, session]));
  }

  /** Start loading the installed preview model without delaying the Live socket or microphone. */
  prepareLivePreview(): boolean {
    const model = this.#catalog.find((spec) => spec.id === "x-asr-160ms");
    if (!model || !this.#onlineWorker.available || !this.#isSttInstalledOnDisk(model).installed) return false;
    const config = this.getConfig();
    if (config.livePreview === false) return false;
    const ready = this.#prepareRecognizer(model, config);
    if (!ready) return false;
    void ready.catch(() => {}); // A failed worker is handled by the per-utterance fallback.
    return true;
  }

  async prepareDictation(request?: {
    modelId: string;
    language?: string | undefined;
    lifetime?: AbortSignal;
  }): Promise<boolean> {
    const config = this.getConfig();
    const model = this.#activeStt(config);
    // Never load a different installed fallback for a speculative request.
    if (request && (request.modelId !== model?.id || request.modelId !== config.activeModelId)) return false;
    return this.#prepareRecognizer(model, config, request?.language, request?.lifetime) ?? false;
  }

  #prepareRecognizer(
    model: LocalSttModelSpec | undefined,
    config: VoiceConfig,
    language: string = config.language,
    lifetime?: AbortSignal,
  ) {
    const worker = this.#workerOptions(this.#sherpa.resolveAsrBinary()?.path ?? null);
    if (!model || model.engine !== "sherpa_onnx" || !worker) return null;
    const recognizer = this.#recognizer(model, language.trim(), config.terms);
    const recognizerWorker = this.#recognitionWorker(model);
    if (lifetime && recognizerWorker.retain(recognizer.config, lifetime)) return Promise.resolve(true);
    return recognizerWorker.run({ ...worker, config: recognizer.config }).then((result) => result !== null);
  }

  async testCloudStt(req: CloudSttTestRequest = {}, signal?: AbortSignal): Promise<CloudSttTestResult> {
    const config = this.getConfig();
    const resolved = this.#resolveCloudSttSettings(config, req.preset);
    const baseUrl = req.baseUrl?.trim() || resolved.baseUrl;
    const model = req.model?.trim() || resolved.model;
    const apiKey = req.apiKey?.trim() || resolved.apiKey;
    const appId = req.appId?.trim() || resolved.appId;
    return await testCloudSttConnection({
      preset: resolved.preset,
      baseUrl,
      model,
      apiKey,
      appId: appId || null,
      signal,
      fetchFn: this.#fetchFn,
      now: this.#now,
    });
  }

  async #transcribeWithCloud(
    input: TranscribeAudioInput,
    config: VoiceConfig,
    startedAt: number,
    resolved: CloudSttRealtimeSessionOptions,
  ): Promise<VoiceTranscribeResult> {
    const language = (input.language ?? config.language ?? "auto").trim();
    const result = await transcribeWithCloudStt({
      preset: resolved.preset,
      baseUrl: resolved.baseUrl,
      model: resolved.model,
      apiKey: resolved.apiKey,
      appId: resolved.appId || null,
      bytes: input.bytes,
      mime: input.mime,
      fileName: input.fileName,
      language,
      terms: config.terms,
      signal: input.signal,
      fetchFn: this.#fetchFn,
      now: this.#now,
      ensurePcm16kMono: async () => {
        const workDir = mkdtempSync(join(tmpdir(), "ramulus-cloud-stt-"));
        try {
          const wavPath = await this.#ensureWavInput(input, workDir, true);
          const wavBytes = readFileSync(wavPath);
          if (!isCanonical16kMonoWav(wavBytes)) {
            throw new VoiceError(
              400,
              "unsupported_audio_format",
              "Volcengine Realtime requires 16 kHz mono 16-bit PCM audio. Install ffmpeg to convert this WAV file.",
            );
          }
          const pcm = extractWavDataChunk(wavBytes);
          if (!pcm || pcm.byteLength === 0) {
            throw new VoiceError(400, "empty_audio", "Audio payload is empty");
          }
          return pcm;
        } finally {
          rmSync(workDir, { recursive: true, force: true });
        }
      },
    });
    return {
      text: this.#normalizeDictation(result.text, config.terms),
      language: result.language ?? (language === "auto" ? null : language),
      durationMs: Math.max(0, this.#now() - startedAt),
      engine: "cloud_api",
      modelId: null,
      cloudProvider: result.preset,
      cloudModel: result.model,
    };
  }

  async transcribeAudio(input: TranscribeAudioInput): Promise<VoiceTranscribeResult> {
    if (!input.bytes || input.bytes.byteLength === 0) {
      throw new VoiceError(400, "empty_audio", "Audio payload is empty");
    }
    if (input.bytes.byteLength > MAX_AUDIO_BYTES) {
      throw new VoiceError(413, "audio_too_large", "Audio payload exceeds the 25 MB limit");
    }

    const config = this.getConfig();
    const startedAt = this.#now();
    let activeSpec: LocalSttModelSpec | undefined;
    if (config.sttProvider === "cloud_api") {
      const cloud = this.#resolveCloudSttSettings(config);
      if (!cloud.ready) {
        if (config.cloudStt.fallbackToLocal) activeSpec = this.#activeStt(config);
        if (!activeSpec) {
          throw new VoiceError(
            400,
            "cloud_stt_not_configured",
            "Configure a Cloud STT API key, Base URL, and model in Settings › Voice.",
          );
        }
      } else {
        try {
          return await this.#transcribeWithCloud(input, config, startedAt, cloud);
        } catch (err) {
          if (!config.cloudStt.fallbackToLocal || input.signal?.aborted) throw err;
          activeSpec = this.#activeStt(config);
          if (!activeSpec) throw err;
        }
      }
    } else {
      activeSpec = this.#activeStt(config);
      if (config.sttProvider === "auto" && !activeSpec) {
        const cloud = this.#resolveCloudSttSettings(config);
        if (cloud.ready) return await this.#transcribeWithCloud(input, config, startedAt, cloud);
      }
    }

    if (!activeSpec) {
      throw new VoiceError(
        503,
        "stt_model_not_installed",
        "No local offline STT model is installed. Download SenseVoice Small or Whisper in Settings › Voice.",
      );
    }

    const modelPath = this.#sttTargetPath(activeSpec);
    const language = (input.language ?? config.language ?? "auto").trim();

    if (activeSpec.engine === "whisper_cpp") {
      const whisperBin = this.#resolveWhisperBinary();
      if (!whisperBin) {
        throw new VoiceError(
          503,
          "stt_binary_unavailable",
          "Local 'whisper-cli' binary was not found on PATH. Install whisper.cpp or switch to a Sherpa-ONNX model.",
        );
      }

      const workDir = mkdtempSync(join(tmpdir(), "ramulus-stt-"));
      try {
        const audioForWhisper = await this.#ensureWavInput(input, workDir, false);
        const args = ["-m", modelPath, "-f", audioForWhisper, "--no-timestamps"];
        if (language && language !== "auto") {
          args.push("-l", language);
        }
        const { stdout } = await this.#execFileFn(whisperBin, args, {
          env: this.#getEnv(),
          timeout: DEFAULT_TRANSCRIBE_TIMEOUT_MS,
          maxBuffer: 4 * 1024 * 1024,
          signal: input.signal,
        });
        const text = stdout
          .replace(/\r\n?/g, "\n")
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean)
          .join(" ")
          .trim();

        return {
          text: this.#normalizeDictation(text, config.terms),
          language: language === "auto" ? null : language,
          durationMs: Math.max(0, this.#now() - startedAt),
          engine: "whisper_cpp",
          modelId: activeSpec.id,
        };
      } catch (err) {
        if (err instanceof VoiceError) throw err;
        throw new VoiceError(
          503,
          "stt_failed",
          `Local offline transcription failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      } finally {
        rmSync(workDir, { recursive: true, force: true });
      }
    }

    // Resolve the managed bridge before selecting a model-specific CLI fallback.
    let sherpaBin = this.#sherpa.resolveAsrBinary()?.path ?? null;
    if (!sherpaBin && this.#autoInstallRuntime) {
      try {
        const installed = await this.#sherpa.ensureInstalled(config.mirror);
        sherpaBin = installed.asrPath;
      } catch (err) {
        throw new VoiceError(
          503,
          "stt_binary_unavailable",
          `Could not install Sherpa-ONNX voice engine: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    if (!sherpaBin) {
      throw new VoiceError(
        503,
        "stt_binary_unavailable",
        "Sherpa-ONNX voice engine is not installed. Click 'Install engine' in Settings › Voice.",
      );
    }

    let workDir: string | undefined;
    try {
      input.signal?.throwIfAborted();
      const { args, config: recognizer } = this.#recognizer(activeSpec, language, config.terms);
      const worker = this.#workerOptions(sherpaBin);
      const finish = (text: string, detectedLanguage: string | null): VoiceTranscribeResult => {
        return {
          text: this.#normalizeDictation(text, config.terms),
          language: detectedLanguage ?? (language === "auto" ? null : language),
          durationMs: Math.max(0, this.#now() - startedAt),
          engine: "sherpa_onnx",
          modelId: activeSpec.id,
        };
      };
      const pcm16 = worker && activeSpec.id === "sensevoice-small-int8" ? livePcm16(input) : null;
      if (worker && pcm16) {
        const result = await this.#recognitionWorker(activeSpec).run(
          { ...worker, config: recognizer },
          { pcm16 },
          input.signal,
        );
        input.signal?.throwIfAborted();
        if (result !== null) {
          const parsed = parseSherpaAsrOutput(result, "", input.onTokenTiming);
          return finish(parsed.text, parsed.language);
        }
      }
      workDir = mkdtempSync(join(tmpdir(), "ramulus-stt-"));
      const wavPath = await this.#ensureWavInput(input, workDir, true);
      let text = "";
      let detectedLanguage: string | null = null;
      const segments = activeSpec.modelKind === "qwen_asr" ? qwenWavSegments(wavPath, workDir) : [wavPath];
      for (const segment of segments) {
        input.signal?.throwIfAborted();
        // A failed PCM job goes directly to the CLI without a second worker attempt.
        const json =
          worker && !pcm16
            ? await this.#recognitionWorker(activeSpec).run(
                { ...worker, config: recognizer },
                { wav: segment },
                input.signal,
              )
            : null;
        input.signal?.throwIfAborted();
        const executable = activeSpec.modelKind === "x_asr" ? this.#sherpa.resolveOnlineAsrBinary()?.path : sherpaBin;
        if (json === null && !executable)
          throw new VoiceError(503, "stt_binary_unavailable", "Missing Sherpa online recognizer");
        const { stdout, stderr } =
          json !== null
            ? { stdout: json, stderr: "" }
            : await this.#execFileFn(executable ?? sherpaBin, [...args, "--debug=false", segment], {
                env: this.#sherpa.buildExecEnv(executable ?? sherpaBin),
                timeout: DEFAULT_TRANSCRIBE_TIMEOUT_MS,
                maxBuffer: 4 * 1024 * 1024,
                signal: input.signal,
              });
        const parsed = parseSherpaAsrOutput(stdout, stderr, input.onTokenTiming);
        detectedLanguage ??= parsed.language;
        if (!parsed.text) continue;
        if (/[\p{Script=Latin}\d.!?]$/u.test(text) && /^[\p{Script=Latin}\d]/u.test(parsed.text)) text += " ";
        text += parsed.text;
      }
      return finish(text, detectedLanguage);
    } catch (err) {
      if (err instanceof VoiceError) throw err;
      throw new VoiceError(
        503,
        "stt_failed",
        `Local offline transcription failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      if (workDir) rmSync(workDir, { recursive: true, force: true });
    }
  }

  async streamQwenSpeech(input: VoiceSynthesizeRequest, signal?: AbortSignal) {
    const config = this.getConfig();
    const spec = this.#ttsCatalog.find((model) => model.id === QWEN_TTS_MODEL_ID);
    if (
      (input.modelId ?? config.ttsLocalModelId) !== QWEN_TTS_MODEL_ID ||
      (input.provider ?? config.ttsProvider) !== "local_neural"
    ) {
      throw new VoiceError(400, "unsupported_audio_format", "Streaming PCM requires the local Qwen voice.");
    }
    if (!spec || !this.#isTtsInstalledOnDisk(spec).installed) {
      throw new VoiceError(
        503,
        "tts_model_not_installed",
        "Download the selected offline TTS model in Settings › Voice.",
      );
    }
    try {
      return await streamQwen({
        dir: this.#ttsTargetPath(spec),
        text: applyVoiceTerms(input.text, config.terms, "speech"),
        rate: input.rate ?? config.ttsRate,
        voice: input.voice,
        speakerId: input.speakerId ?? config.ttsLocalSpeakerId,
        style: config.ttsQwenStyle,
        env: this.#getEnv(),
        worker: this.#qwenWorker,
        signal: signal ? AbortSignal.any([signal, this.#lifetime.signal]) : this.#lifetime.signal,
        enqueue: (task) => {
          this.#qwenRequests++;
          const done = this.#qwenInference.then(task).finally(() => {
            this.#qwenRequests--;
          });
          this.#qwenInference = done.catch(() => {});
          return done;
        },
      });
    } catch (error) {
      throw new VoiceError(503, "tts_local_failed", error instanceof Error ? error.message : String(error));
    }
  }

  async synthesizeSpeech(
    input: VoiceSynthesizeRequest,
    signal?: AbortSignal,
    preferCompressed = false,
  ): Promise<SynthesizedSpeech> {
    const clip = await this.#synthesizeClip(input, signal);
    if (!preferCompressed || clip.mime !== "audio/wav") return clip;
    return compressSpeech(clip, this.#resolveFfmpegBinary(), this.#getEnv(), signal);
  }
  async #synthesizeClip(input: VoiceSynthesizeRequest, signal?: AbortSignal): Promise<SynthesizedSpeech> {
    const config = this.getConfig();
    const provider = input.provider ?? (config.ttsProvider === "system" ? "edge_neural" : config.ttsProvider);
    const rate = input.rate ?? config.ttsRate ?? 1.0;

    if (provider === "edge_neural") {
      const voice = resolveEdgeVoice(input.voice ?? config.ttsEdgeVoice, input.text, input.language);
      try {
        return await this.#edgeSynthesizeFn({
          text: input.text,
          voice,
          rate,
          ...(signal ? { signal } : {}),
        });
      } catch (err) {
        if (err instanceof VoiceError) throw err;
        throw new VoiceError(
          503,
          "tts_edge_failed",
          `Edge Neural TTS failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    // Local offline neural TTS via managed Sherpa-ONNX
    const installedTts = this.#ttsCatalog.filter((spec) => this.#isTtsInstalledOnDisk(spec).installed);
    // An explicit model/speaker is a one-shot override, including from older clients.
    const autoId =
      !input.modelId && input.speakerId === undefined && usesKokoroDefaults(config) && hasKokoroPair(installedTts)
        ? await kokoroModelForSpeech(input.text, input.language)
        : null;
    const preferredId = input.modelId ?? autoId ?? config.ttsLocalModelId;
    const preferred = installedTts.find((m) => m.id === preferredId);
    const spec = input.modelId || preferredId === QWEN_TTS_MODEL_ID ? preferred : (preferred ?? installedTts[0]);
    if (!spec) {
      throw new VoiceError(
        503,
        "tts_model_not_installed",
        "Download the selected offline TTS model in Settings › Voice.",
      );
    }

    if (spec.kind === "qwen_mlx") {
      const { pcm, voice } = await this.streamQwenSpeech({ ...input, provider, modelId: spec.id }, signal);
      return { bytes: await qwenWav(pcm), mime: "audio/wav", provider, voice };
    }

    let ttsBin = this.#sherpa.resolveTtsBinary()?.path ?? null;
    if (!ttsBin && this.#autoInstallRuntime) {
      try {
        const installed = await this.#sherpa.ensureInstalled(config.mirror);
        ttsBin = installed.ttsPath;
      } catch (err) {
        throw new VoiceError(
          503,
          "tts_binary_unavailable",
          `Could not install Sherpa-ONNX voice engine: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    if (!ttsBin) {
      throw new VoiceError(
        503,
        "tts_binary_unavailable",
        "Sherpa-ONNX TTS binary is not installed. Click 'Install engine' in Settings › Voice.",
      );
    }

    const speakerId =
      input.speakerId ??
      (autoId || spec.id !== config.ttsLocalModelId ? spec.defaultSpeakerId : config.ttsLocalSpeakerId);
    try {
      return await synthesizeWithSherpaLocal({
        ttsBin,
        spec,
        modelDir: this.#ttsTargetPath(spec),
        text: applyVoiceTerms(input.text, config.terms, "speech"),
        rate,
        speakerId,
        execFileFn: this.#execFileFn,
        env: this.#sherpa.buildExecEnv(ttsBin),
        worker: this.#ttsWorker,
        workerOptions: this.#workerOptions(ttsBin),
        signal,
      });
    } catch (err) {
      if (err instanceof VoiceError) throw err;
      throw new VoiceError(
        503,
        "tts_local_failed",
        `Local neural TTS failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
