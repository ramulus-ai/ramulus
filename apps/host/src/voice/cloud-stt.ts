// Zero-SDK Cloud STT adapters for OpenAI-compatible transcriptions,
// Alibaba Cloud DashScope Qwen-ASR, and Volcengine Doubao Realtime WebSocket.
import { randomUUID } from "node:crypto";
import {
  type CloudSttPresetId,
  type CloudSttProtocol,
  type CloudSttTestResult,
  type DashScopeRealtimeModelDefinition,
  getCloudSttPreset,
  getDashScopeRealtimeModel,
  type VoiceTerm,
} from "@ramulus/core";
import { type RawData, WebSocket } from "ws";
import { VoiceError } from "./recognizer.ts";

export const CLOUD_STT_VAULT_NAMESPACE = "voice_cloud_stt";
const DEFAULT_CLOUD_STT_TIMEOUT_MS = 45_000;
const DEFAULT_CLOUD_TEST_TIMEOUT_MS = 15_000;
const VOLCENGINE_PCM_CHUNK_BYTES = 6_400; // 200 ms @ 16 kHz 16-bit mono PCM

export interface CloudSttSecretsStore {
  readInternalSecret(namespace: string, key: string): string | null;
  setInternalSecret(namespace: string, key: string, value: string | null): void;
}

export interface CloudSttTranscribeParams {
  preset: CloudSttPresetId;
  baseUrl: string;
  model: string;
  apiKey: string;
  appId?: string | null;
  bytes: Buffer;
  mime: string;
  fileName?: string | undefined;
  language?: string | undefined;
  terms?: readonly VoiceTerm[] | undefined;
  signal?: AbortSignal | undefined;
  fetchFn?: typeof fetch | undefined;
  ensurePcm16kMono?: (() => Promise<Buffer>) | undefined;
  timeoutMs?: number | undefined;
  now?: (() => number) | undefined;
  /** Test-only escape hatch for providers that reject a silent connection probe. */
  allowEmptyAudioProbeSuccess?: boolean | undefined;
  onEmptyAudioProbeSuccess?: (() => void) | undefined;
}

export interface CloudSttAdapterResult {
  text: string;
  language: string | null;
  durationMs: number;
  preset: CloudSttPresetId;
  model: string;
}

export function cloudSttApiKeySecretName(preset: CloudSttPresetId): string {
  return `apiKey:${preset}`;
}

export function cloudSttAppIdSecretName(preset: CloudSttPresetId): string {
  return `appId:${preset}`;
}

export function maskCloudSttSecret(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return null;
  if (trimmed.length <= 4) return "••••";
  if (trimmed.length <= 8) return `•••${trimmed.slice(-3)}`;
  const prefixMatch = /^(sk-proj-|sk-ws-|sk-|pk-|gsk_|ak-|vk-)/i.exec(trimmed);
  if (prefixMatch?.[0]) {
    return `${prefixMatch[0]}…${trimmed.slice(-4)}`;
  }
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(trimmed)) {
    return `${trimmed.slice(0, 4)}…${trimmed.slice(-4)}`;
  }
  return `${trimmed.slice(0, 3)}…${trimmed.slice(-4)}`;
}

export function redactSecretsFromText(text: string, secrets: readonly (string | null | undefined)[]): string {
  let out = text;
  for (const raw of secrets) {
    const secret = raw?.trim();
    if (!secret) continue;
    if (secret.length >= 4) {
      if (out.includes(secret)) out = out.split(secret).join("[REDACTED]");
      continue;
    }
    const escaped = secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(`(?<![A-Za-z0-9_-])${escaped}(?![A-Za-z0-9_-])`, "g"), "[REDACTED]");
  }
  return out;
}

export function createSilentProbePcm16k(durationMs = 400): Buffer {
  const sampleCount = Math.max(1, Math.round((16_000 * durationMs) / 1000));
  return Buffer.alloc(sampleCount * 2);
}

export function createSilentProbeWav16k(durationMs = 400): Buffer {
  const pcm = createSilentProbePcm16k(durationMs);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcm.byteLength, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16_000, 24);
  header.writeUInt32LE(32_000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcm.byteLength, 40);
  return Buffer.concat([header, pcm]);
}

function normalizeLanguageCode(language?: string): string | undefined {
  const trimmed = language?.trim();
  if (!trimmed || trimmed.toLowerCase() === "auto") return undefined;
  const base = trimmed.split(/[-_]/, 1)[0]?.toLowerCase() ?? "";
  return base || undefined;
}

function normalizeBaseUrl(raw: string, protocol: CloudSttProtocol): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) {
    throw new VoiceError(400, "cloud_stt_invalid_url", "Cloud STT Base URL is required.");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new VoiceError(400, "cloud_stt_invalid_url", "Cloud STT Base URL must be a valid URL.");
  }
  if (protocol === "volcengine_realtime") {
    if (parsed.protocol === "http:") parsed.protocol = "ws:";
    else if (parsed.protocol === "https:") parsed.protocol = "wss:";
    if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
      throw new VoiceError(400, "cloud_stt_invalid_url", "Volcengine Realtime endpoint must use ws:// or wss://.");
    }
    return parsed.toString().replace(/\/+$/, "");
  }
  if (parsed.protocol === "ws:" || parsed.protocol === "wss:") {
    return parsed.toString().replace(/\/+$/, "");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new VoiceError(400, "cloud_stt_invalid_url", "Cloud STT Base URL must use http:// or https://.");
  }
  return parsed.toString().replace(/\/+$/, "");
}

interface ParsedProviderError {
  providerCode?: string;
  providerMessage?: string;
}

function parseProviderErrorBody(bodyText: string): ParsedProviderError {
  const trimmed = bodyText.trim();
  if (!trimmed) return {};
  try {
    const json = JSON.parse(trimmed) as Record<string, unknown>;
    const errObj = json.error && typeof json.error === "object" ? (json.error as Record<string, unknown>) : null;
    const headerObj = json.header && typeof json.header === "object" ? (json.header as Record<string, unknown>) : null;
    const codeRaw = errObj?.code ?? json.code ?? headerObj?.code;
    const msgRaw = errObj?.message ?? json.message ?? headerObj?.message;
    return {
      ...(codeRaw !== undefined && codeRaw !== null ? { providerCode: String(codeRaw) } : {}),
      ...(typeof msgRaw === "string" && msgRaw.trim() ? { providerMessage: msgRaw.trim() } : {}),
    };
  } catch {
    return { providerMessage: trimmed.slice(0, 300) };
  }
}

function classifyProviderError(
  status: number,
  bodyText: string,
  secrets: readonly (string | null | undefined)[],
  headerCode?: string | null,
  headerMessage?: string | null,
): VoiceError {
  const parsed = parseProviderErrorBody(bodyText);
  const combinedCode = (parsed.providerCode ?? headerCode ?? "").trim();
  const combinedMessage = redactSecretsFromText(
    [parsed.providerMessage, headerMessage].filter(Boolean).join(" — ") || bodyText.trim().slice(0, 240),
    secrets,
  );
  const lower = `${combinedCode} ${combinedMessage}`.toLowerCase();

  if (
    status === 402 ||
    lower.includes("arrearage") ||
    lower.includes("insufficient_quota") ||
    lower.includes("insufficient balance") ||
    lower.includes("allocationquota") ||
    lower.includes("billing")
  ) {
    return new VoiceError(
      503,
      "cloud_stt_quota",
      combinedMessage
        ? `Provider account balance or quota is unavailable (${combinedMessage}). Check billing or credits in the provider console.`
        : "Provider account balance or quota is unavailable. Check billing or credits in the provider console.",
    );
  }
  if (
    status === 401 ||
    lower.includes("invalid x-api-key") ||
    lower.includes("invalid_api_key") ||
    lower.includes("unauthorized")
  ) {
    return new VoiceError(
      503,
      "cloud_stt_auth",
      "API key was rejected by the provider (401). Verify the key and provider region in Settings › Voice.",
    );
  }
  if (status === 403 || lower.includes("not granted") || combinedCode === "45000030") {
    return new VoiceError(
      503,
      "cloud_stt_forbidden",
      combinedMessage
        ? `Provider denied access (403: ${combinedMessage}). Confirm this model/service is enabled for your key.`
        : "Provider denied access (403). Confirm this model/service is enabled for your key.",
    );
  }
  if (status === 404 || lower.includes("model_not_found") || lower.includes("does not exist")) {
    return new VoiceError(
      404,
      "cloud_stt_not_found",
      combinedMessage
        ? `Endpoint or model was not found (${combinedMessage}). Verify Base URL and model ID.`
        : "Endpoint or model was not found (404). Verify Base URL and model ID.",
    );
  }
  if (status === 429 || lower.includes("rate_limit") || lower.includes("too many requests")) {
    return new VoiceError(
      503,
      "cloud_stt_rate_limited",
      "Provider rate limit exceeded (429). Retry shortly or enable local fallback.",
    );
  }
  if (status === 400) {
    return new VoiceError(
      400,
      "cloud_stt_bad_request",
      combinedMessage ? `Provider rejected the request: ${combinedMessage}` : "Provider rejected the request (400).",
    );
  }
  return new VoiceError(
    503,
    "cloud_stt_upstream_error",
    combinedMessage ? `Cloud STT failed (HTTP ${status}): ${combinedMessage}` : `Cloud STT failed with HTTP ${status}.`,
  );
}
function extractCanonical16kMonoPcmFromWav(bytes: Buffer): Buffer | null {
  if (bytes.byteLength < 44) return null;
  if (bytes.toString("ascii", 0, 4) !== "RIFF" || bytes.toString("ascii", 8, 12) !== "WAVE") return null;
  if (bytes.toString("ascii", 12, 16) !== "fmt ") return null;
  if (bytes.readUInt16LE(20) !== 1 || bytes.readUInt16LE(22) !== 1) return null;
  if (bytes.readUInt32LE(24) !== 16_000 || bytes.readUInt16LE(34) !== 16) return null;
  let offset = 12;
  while (offset + 8 <= bytes.byteLength) {
    const id = bytes.toString("ascii", offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    const start = offset + 8;
    const end = Math.min(bytes.byteLength, start + size);
    if (id === "data") return bytes.subarray(start, end);
    offset = start + size + (size % 2);
  }
  return null;
}

function rawDataToString(raw: RawData): string {
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString("utf8");
  return raw.toString("utf8");
}

/** Convert a canonical WAV or an already-PCM payload to the session's 16 kHz mono PCM input. */
async function resolvePcm16kMono(params: CloudSttTranscribeParams): Promise<Buffer> {
  const canonical = extractCanonical16kMonoPcmFromWav(params.bytes);
  if (canonical) return Buffer.from(canonical);
  if (/^(?:audio\/(?:pcm|x-pcm|l16)|application\/pcm)/i.test(params.mime.trim())) {
    if (params.bytes.byteLength % 2 !== 0) {
      throw new VoiceError(400, "unsupported_audio_format", "Cloud STT requires 16 kHz mono 16-bit PCM audio.");
    }
    return Buffer.from(params.bytes);
  }
  if (params.ensurePcm16kMono) {
    const converted = await params.ensurePcm16kMono();
    if (converted.byteLength % 2 !== 0) {
      throw new VoiceError(400, "unsupported_audio_format", "Cloud STT requires 16 kHz mono 16-bit PCM audio.");
    }
    return Buffer.from(converted);
  }
  throw new VoiceError(400, "unsupported_audio_format", "Cloud STT requires 16 kHz mono 16-bit PCM audio.");
}

function appendEndpoint(baseUrl: string, endpoint: string): URL {
  const url = new URL(baseUrl);
  const path = url.pathname.replace(/\/+$/, "");
  url.pathname = path.endsWith(endpoint) ? path : `${path}${endpoint}`;
  return url;
}

function realtimeWsUrl(baseUrl: string, endpoint: string, query?: Record<string, string>): string {
  const url = appendEndpoint(baseUrl, endpoint);
  if (url.protocol === "http:") url.protocol = "ws:";
  else if (url.protocol === "https:") url.protocol = "wss:";
  if (url.protocol !== "ws:" && url.protocol !== "wss:") {
    throw new VoiceError(400, "cloud_stt_invalid_url", "Cloud STT Base URL must use ws:// or wss://.");
  }
  if (query) {
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  }
  return url.toString();
}

function providerSessionUrl(
  protocol: CloudSttProtocol,
  baseUrl: string,
  model: string,
  dashScopeModel?: DashScopeRealtimeModelDefinition,
): string {
  if (protocol === "volcengine_realtime") return realtimeWsUrl(baseUrl, "");
  if (protocol === "dashscope_realtime") {
    if (dashScopeModel?.protocol === "run_task_binary") {
      const url = new URL(realtimeWsUrl(baseUrl, dashScopeModel.endpointSuffix));
      url.search = "";
      return url.toString();
    }
    const url = new URL(realtimeWsUrl(baseUrl, dashScopeModel?.endpointSuffix ?? "/realtime"));
    for (const key of [...url.searchParams.keys()]) if (key.toLowerCase() === "model") url.searchParams.delete(key);
    url.searchParams.set("model", model);
    return url.toString();
  }
  const url = new URL(realtimeWsUrl(baseUrl, "/realtime"));
  // OpenAI transcription sessions select the model in session.update. A model query
  // is an accidental non-transcription parameter and is deliberately removed.
  for (const key of [...url.searchParams.keys()]) if (key.toLowerCase() === "model") url.searchParams.delete(key);
  if (!url.searchParams.has("intent")) url.searchParams.set("intent", "transcription");
  return url.toString();
}

export interface CloudSttRealtimeSessionOptions {
  preset: CloudSttPresetId;
  baseUrl: string;
  model: string;
  apiKey: string;
  appId?: string | null | undefined;
  language?: string | undefined;
  signal?: AbortSignal | undefined;
  timeoutMs?: number | undefined;
  now?: (() => number) | undefined;
  allowEmptyAudioProbeSuccess?: boolean | undefined;
  onEmptyAudioProbeSuccess?: (() => void) | undefined;
}

export interface CloudSttRealtimeSession {
  open(): Promise<void>;
  pushPcm16k(pcm: Buffer): void;
  commit(): Promise<CloudSttAdapterResult>;
  getLatestText(): string;
  close(): void;
}

type RealtimeProvider = CloudSttProtocol;
type SocketMessage = Record<string, unknown>;

const OPENAI_TRANSCRIPTION_MODEL = "gpt-live-transcribe";
const OPENAI_INPUT_RATE = 16_000;
const OPENAI_OUTPUT_RATE = 24_000;

/**
 * Upsample signed little-endian PCM16 from 16 kHz to 24 kHz using linear interpolation.
 * The output length is deterministic for every chunk and keeps the final source sample.
 */
export function upsamplePcm16kTo24k(pcm: Buffer): Buffer {
  if (pcm.byteLength === 0) return Buffer.alloc(0);
  if (pcm.byteLength % 2 !== 0) {
    throw new VoiceError(400, "unsupported_audio_format", "Cloud STT requires 16-bit PCM audio.");
  }
  const inputSamples = pcm.byteLength / 2;
  const outputSamples = Math.max(1, Math.round((inputSamples * OPENAI_OUTPUT_RATE) / OPENAI_INPUT_RATE));
  const output = Buffer.allocUnsafe(outputSamples * 2);
  const ratio = OPENAI_INPUT_RATE / OPENAI_OUTPUT_RATE;
  for (let index = 0; index < outputSamples; index += 1) {
    const sourcePosition = index * ratio;
    const leftIndex = Math.min(inputSamples - 1, Math.floor(sourcePosition));
    const rightIndex = Math.min(inputSamples - 1, leftIndex + 1);
    const fraction = sourcePosition - leftIndex;
    const left = pcm.readInt16LE(leftIndex * 2);
    const right = pcm.readInt16LE(rightIndex * 2);
    const sample = Math.round(left + (right - left) * fraction);
    output.writeInt16LE(Math.max(-32768, Math.min(32767, sample)), index * 2);
  }
  return output;
}

/** Downsample signed little-endian PCM16 from the Host's 16 kHz canonical path to 8 kHz. */
export function downsamplePcm16kTo8k(pcm: Buffer): Buffer {
  if (pcm.byteLength === 0) return Buffer.alloc(0);
  if (pcm.byteLength % 2 !== 0) {
    throw new VoiceError(400, "unsupported_audio_format", "Cloud STT requires 16-bit PCM audio.");
  }
  const inputSamples = pcm.byteLength / 2;
  const outputSamples = Math.ceil(inputSamples / 2);
  const output = Buffer.allocUnsafe(outputSamples * 2);
  for (let index = 0; index < outputSamples; index += 1) {
    const first = pcm.readInt16LE(index * 4);
    const secondOffset = index * 4 + 2;
    const second = secondOffset < pcm.byteLength ? pcm.readInt16LE(secondOffset) : first;
    output.writeInt16LE(Math.round((first + second) / 2), index * 2);
  }
  return output;
}

export const downsamplePcm16To8k = downsamplePcm16kTo8k;

function messageType(message: SocketMessage): string {
  if (typeof message.type === "string") return message.type;
  const header = message.header && typeof message.header === "object" ? (message.header as SocketMessage) : null;
  for (const key of ["name", "event", "action", "type"]) {
    if (typeof header?.[key] === "string") return header[key] as string;
  }
  return "";
}

function messageError(message: SocketMessage): { code: string; message: string } {
  const nested = message.error && typeof message.error === "object" ? (message.error as SocketMessage) : null;
  const header = message.header && typeof message.header === "object" ? (message.header as SocketMessage) : null;
  const payload = message.payload && typeof message.payload === "object" ? (message.payload as SocketMessage) : null;
  const payloadError = payload?.error && typeof payload.error === "object" ? (payload.error as SocketMessage) : null;
  const code = [
    nested?.code,
    header?.code,
    header?.error_code,
    header?.status_code,
    payloadError?.code,
    message.code,
  ].find((value) => typeof value === "string" || typeof value === "number");
  const text = [
    nested?.message,
    nested?.msg,
    header?.message,
    header?.error_message,
    header?.status_text,
    payloadError?.message,
    message.message,
  ].find((value) => typeof value === "string" && value.trim());
  return {
    code: code === undefined ? "" : String(code),
    message: text === undefined ? "Realtime session failed" : String(text),
  };
}

function isDashScopeEmptyAudioError(message: SocketMessage): boolean {
  const parsed = messageError(message);
  const normalize = (value: string) => value.toLowerCase().replace(/[\s_-]+/g, "");
  const code = normalize(parsed.code);
  const text = normalize(parsed.message);
  return code === "emptyaudio" || text.includes("emptyaudio") || text.includes("audiodataisempty");
}

function isClassifiedEmptyAudioError(error: unknown): boolean {
  if (!(error instanceof VoiceError)) return false;
  const providerCode = (error as VoiceError & { providerCode?: unknown }).providerCode;
  const normalize = (value: string) => value.toLowerCase().replace(/[\s_-]+/g, "");
  const code = typeof providerCode === "string" ? normalize(providerCode) : "";
  const text = normalize(error.message);
  return code === "emptyaudio" || text.includes("emptyaudio") || text.includes("audiodataisempty");
}

function dashScopeEmptyAudioProbeMessage(latencyMs: number): string {
  return `Connected and authenticated (${latencyMs} ms), but DashScope rejected the silent probe (EmptyAudio). Use the Composer microphone with real audio to verify transcription.`;
}

function classifyRealtimeError(
  message: SocketMessage,
  secrets: readonly (string | null | undefined)[],
  fallbackStatus = 502,
): VoiceError {
  const parsed = messageError(message);
  const code = parsed.code.toLowerCase();
  const status =
    code.includes("auth") || code.includes("unauthorized") || code.includes("api_key") || code === "401"
      ? 401
      : code === "403" || code.includes("forbidden")
        ? 403
        : code === "404" || code.includes("not_found")
          ? 404
          : code === "429" || code.includes("rate")
            ? 429
            : code.includes("invalid") || code.includes("missing") || code === "400"
              ? 400
              : fallbackStatus;
  const safeMessage = redactSecretsFromText(parsed.message, secrets);
  return classifyProviderError(status, JSON.stringify({ error: { code: parsed.code, message: safeMessage } }), secrets);
}

class CloudSttRealtimeSessionImpl implements CloudSttRealtimeSession {
  private readonly provider: RealtimeProvider;
  private readonly dashScopeModel: DashScopeRealtimeModelDefinition | undefined;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly apiKey: string;
  private readonly appId: string | null;
  private readonly language: string | undefined;
  private readonly signal: AbortSignal | undefined;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly allowEmptyAudioProbeSuccess: boolean;
  private readonly onEmptyAudioProbeSuccess: (() => void) | undefined;
  private readonly startedAt: number;
  private readonly taskId = randomUUID();
  private readonly pendingPcm: Buffer[] = [];
  private ws: WebSocket | null = null;
  private openPromise: Promise<void> | null = null;
  private openResolve: (() => void) | null = null;
  private openReject: ((error: VoiceError) => void) | null = null;
  private openSettled = false;
  private ready = false;
  private commitSent = false;
  private closeFrameSent = false;
  private commitPromise: Promise<CloudSttAdapterResult> | null = null;
  private commitResolve: ((result: CloudSttAdapterResult) => void) | null = null;
  private commitReject: ((error: VoiceError) => void) | null = null;
  private completed = false;
  private closed = false;
  private latestText = "";
  private qwenText = "";
  private qwenFinalText: string | null = null;
  private volcengineTranscriptReceived = false;
  private readonly runTaskSentences = new Map<number, string>();
  private runTaskFallbackText = "";
  private dashScopeFinishSent = false;
  private timeoutTimer: ReturnType<typeof setTimeout> | null = null;
  private abortListener: (() => void) | null = null;

  constructor(options: CloudSttRealtimeSessionOptions) {
    const preset = getCloudSttPreset(options.preset);
    this.provider = preset.protocol;
    this.dashScopeModel = this.provider === "dashscope_realtime" ? getDashScopeRealtimeModel(options.model) : undefined;
    if (this.provider === "dashscope_realtime" && !this.dashScopeModel) {
      throw new VoiceError(
        400,
        "cloud_stt_model_unsupported",
        `DashScope realtime model is unsupported: ${options.model.trim() || "(empty)"}.`,
      );
    }
    this.baseUrl = normalizeBaseUrl(options.baseUrl, this.provider);
    this.model = options.model.trim();
    this.apiKey = options.apiKey.trim();
    this.appId = options.appId?.trim() || null;
    this.language = normalizeLanguageCode(options.language);
    this.signal = options.signal;
    this.timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_CLOUD_STT_TIMEOUT_MS);
    this.now = options.now ?? (() => Date.now());
    this.allowEmptyAudioProbeSuccess = options.allowEmptyAudioProbeSuccess ?? false;
    this.onEmptyAudioProbeSuccess = options.onEmptyAudioProbeSuccess;
    this.startedAt = this.now();
  }

  private isDashScopeRunTask(): boolean {
    return this.provider === "dashscope_realtime" && this.dashScopeModel?.protocol === "run_task_binary";
  }

  private dashScopeInputRate(): 8_000 | 16_000 {
    return this.dashScopeModel?.sampleRate === 8_000 ? 8_000 : 16_000;
  }

  open(): Promise<void> {
    if (this.openPromise) return this.openPromise;
    if (this.closed) return Promise.reject(new VoiceError(409, "aborted", "Cloud STT request was aborted."));
    this.openPromise = new Promise<void>((resolve, reject) => {
      this.openResolve = resolve;
      this.openReject = reject;
    });
    this.timeoutTimer = setTimeout(() => {
      this.fail(
        new VoiceError(
          503,
          "cloud_stt_timeout",
          `Cloud STT realtime session timed out after ${Math.round(this.timeoutMs / 1000)}s.`,
        ),
      );
    }, this.timeoutMs);
    this.abortListener = () => this.fail(new VoiceError(409, "aborted", "Cloud STT request was aborted."));
    if (this.signal) {
      if (this.signal.aborted) {
        this.abortListener();
        return this.openPromise;
      }
      this.signal.addEventListener("abort", this.abortListener, { once: true });
    }
    try {
      const url = providerSessionUrl(this.provider, this.baseUrl, this.model, this.dashScopeModel);
      const headers: Record<string, string> =
        this.provider === "volcengine_realtime"
          ? { "X-Api-Key": this.apiKey }
          : {
              Authorization: `Bearer ${this.apiKey}`,
              ...(this.provider === "dashscope_realtime" ? { "OpenAI-Beta": "realtime=v1" } : {}),
            };
      this.ws = new WebSocket(url, { headers });
      this.attachSocketHandlers(this.ws);
    } catch (error) {
      this.fail(this.networkError(error));
    }
    return this.openPromise;
  }

  pushPcm16k(pcm: Buffer): void {
    if (this.closed || this.completed || pcm.byteLength === 0) return;
    if (pcm.byteLength % 2 !== 0) {
      this.fail(new VoiceError(400, "unsupported_audio_format", "Cloud STT requires 16-bit PCM audio."));
      return;
    }
    const copy = Buffer.from(pcm);
    if (this.ready && this.isSocketOpen()) {
      try {
        this.sendPcm(copy);
      } catch (error) {
        this.fail(this.networkError(error));
      }
      return;
    }
    this.pendingPcm.push(copy);
  }

  commit(): Promise<CloudSttAdapterResult> {
    if (this.commitPromise) return this.commitPromise;
    if (this.closed) return Promise.reject(new VoiceError(409, "aborted", "Cloud STT request was aborted."));
    this.commitPromise = new Promise<CloudSttAdapterResult>((resolve, reject) => {
      this.commitResolve = resolve;
      this.commitReject = reject;
    });
    if (this.completed) {
      this.resolveCommit();
      return this.commitPromise;
    }
    void this.open()
      .then(() => this.maybeCommit())
      .catch((error: unknown) => this.fail(error instanceof VoiceError ? error : this.networkError(error)));
    return this.commitPromise;
  }

  getLatestText(): string {
    return this.latestText;
  }

  close(): void {
    if (this.closed) return;
    this.sendProviderClose();
    this.closed = true;
    this.cleanup();
    const socket = this.ws;
    this.ws = null;
    if (socket) {
      try {
        socket.close();
      } catch {
        // Best effort. Closing a provider socket must not mask a transcript or caller error.
      }
    }
    if (!this.openSettled) {
      this.openSettled = true;
      this.openReject?.(new VoiceError(409, "aborted", "Cloud STT request was aborted."));
    }
    if (this.commitReject && !this.completed) {
      this.commitReject(new VoiceError(409, "aborted", "Cloud STT request was aborted."));
      this.commitReject = null;
      this.commitResolve = null;
    }
  }

  private attachSocketHandlers(socket: WebSocket): void {
    socket.on("open", () => {
      if (this.closed) return;
      try {
        this.onSocketOpen();
        if (!this.openSettled) {
          this.openSettled = true;
          this.openResolve?.();
          this.openResolve = null;
          this.openReject = null;
        }
      } catch (error) {
        this.fail(error instanceof VoiceError ? error : this.networkError(error));
      }
    });
    socket.on("message", (raw: RawData) => this.onMessage(raw));
    socket.on("unexpected-response", (_request, response) => {
      let body = "";
      response.on("data", (chunk: Buffer | string) => {
        body += chunk.toString();
      });
      response.on("end", () => {
        const headerCode =
          typeof response.headers["x-api-status-code"] === "string" ? response.headers["x-api-status-code"] : null;
        const headerMessage =
          typeof response.headers["x-api-message"] === "string" ? response.headers["x-api-message"] : null;
        const error = classifyProviderError(
          response.statusCode ?? 502,
          body,
          [this.apiKey, this.appId],
          headerCode,
          headerMessage,
        );
        const providerCode = parseProviderErrorBody(body).providerCode ?? headerCode;
        if (providerCode) Object.defineProperty(error, "providerCode", { configurable: true, value: providerCode });
        Object.defineProperty(error, "providerErrorSource", { configurable: true, value: "upgrade" });
        this.fail(error);
      });
    });
    socket.on("error", (error) => this.fail(this.networkError(error)));
    socket.on("close", (code, reason) => {
      if (this.closed || this.completed) return;
      const safeReason = redactSecretsFromText(reason.toString("utf8").trim(), [this.apiKey, this.appId]);
      this.fail(
        new VoiceError(
          503,
          "cloud_stt_ws_closed",
          safeReason
            ? `Cloud STT realtime closed unexpectedly (code ${code}: ${safeReason}).`
            : `Cloud STT realtime closed unexpectedly (code ${code}).`,
        ),
      );
    });
  }

  private onSocketOpen(): void {
    if (this.provider === "volcengine_realtime") {
      this.sendJson({
        type: "session.create",
        event_id: randomUUID(),
        session: {
          type: "transcription",
          audio: {
            input: {
              format: { type: "pcm", rate: 16_000 },
              // Volcengine defaults to the high-latency transcription mode when
              // delay is omitted. Realtime dictation needs the low-latency mode
              // so partial transcripts are emitted while the user is speaking.
              transcription: { model: this.model, delay: "low" },
              turn_detection: null,
            },
          },
        },
        ...(this.model === "seed-asr-realtime-2.5-261225"
          ? {
              extension: {
                request: {
                  mode: "transcribe",
                  enable_accelerate_text: true,
                  accelerate_score: 20,
                },
              },
            }
          : {}),
      });
      return;
    }
    if (this.provider === "dashscope_realtime") {
      if (this.isDashScopeRunTask()) {
        const sampleRate = this.dashScopeInputRate();
        this.sendJson({
          header: { action: "run-task", task_id: this.taskId, streaming: "duplex" },
          payload: {
            task_group: "audio",
            task: "asr",
            function: "recognition",
            model: this.model,
            parameters: {
              format: "pcm",
              sample_rate: sampleRate,
              ...(this.dashScopeModel?.intermediateResultEnabled ? { intermediate_result_enabled: true } : {}),
              ...(this.language ? { language_hints: [this.language] } : {}),
            },
            input: {},
          },
        });
      }
      return;
    }
    this.sendJson({
      type: "session.update",
      session: {
        type: "transcription",
        audio: {
          input: {
            format: { type: "audio/pcm", rate: OPENAI_OUTPUT_RATE },
            transcription: {
              model: OPENAI_TRANSCRIPTION_MODEL,
              ...(this.language ? { languages: [this.language] } : {}),
            },
            turn_detection: null,
          },
        },
      },
    });
    this.ready = true;
    this.flushPending();
    this.maybeCommit();
  }

  private onMessage(raw: RawData): void {
    if (this.closed || this.completed) return;
    let message: SocketMessage;
    try {
      const text = rawDataToString(raw);
      message = JSON.parse(text) as SocketMessage;
    } catch {
      return;
    }
    const type = messageType(message).toLowerCase();
    try {
      if (this.provider === "volcengine_realtime") {
        this.onVolcengineMessage(type, message);
        return;
      }
      if (this.provider === "dashscope_realtime") {
        if (this.isDashScopeRunTask()) this.onRunTaskMessage(type, message);
        else this.onQwenMessage(type, message);
        return;
      }
      this.onOpenAiMessage(type, message);
    } catch (error) {
      this.fail(error instanceof VoiceError ? error : this.networkError(error));
    }
  }

  private onVolcengineMessage(type: string, message: SocketMessage): void {
    if (type === "session.created") {
      this.ready = true;
      this.flushPending();
      this.maybeCommit();
      return;
    }
    if (type === "conversation.item.input_audio_transcription.partial") {
      const text =
        typeof message.partial_transcript === "string"
          ? message.partial_transcript
          : typeof message.delta === "string"
            ? message.delta
            : message.text;
      if (typeof text === "string") this.latestText = text;
      return;
    }
    if (type === "conversation.item.input_audio_transcription.completed") {
      const text =
        typeof message.transcript === "string" && message.transcript.trim()
          ? message.transcript
          : typeof message.text === "string" && message.text.trim()
            ? message.text
            : this.latestText;
      this.latestText = text.trim();
      this.volcengineTranscriptReceived = true;
      // Volcengine requires the client to keep receiving until session.closed.
      // Sending close here is the documented end-of-input signal. The socket is
      // closed only after the provider acknowledges it below.
      this.sendProviderClose();
      return;
    }
    if (type === "session.closed") {
      // A silent connection probe can close without a transcript. Once the
      // provider has accepted the session, that is still a successful probe.
      if (this.volcengineTranscriptReceived || this.commitResolve) this.finish(this.latestText);
      return;
    }
    if (type === "session.failed" || type === "error")
      this.fail(classifyRealtimeError(message, [this.apiKey, this.appId]));
  }

  private onQwenMessage(type: string, message: SocketMessage): void {
    if (type === "session.created") {
      this.sendJson({
        event_id: randomUUID(),
        type: "session.update",
        session: {
          input_audio_format: "pcm",
          sample_rate: 16_000,
          turn_detection: null,
          ...(this.language ? { input_audio_transcription: { language: this.language } } : {}),
        },
      });
      return;
    }
    if (type === "session.updated") {
      this.ready = true;
      this.flushPending();
      this.maybeCommit();
      return;
    }
    if (type.endsWith(".delta") || type === "delta") {
      const delta = typeof message.delta === "string" ? message.delta : "";
      if (delta) {
        this.qwenText += delta;
        this.latestText = this.qwenText;
      }
      return;
    }
    if (type.endsWith(".text") || type === "text") {
      const payload =
        message.payload && typeof message.payload === "object" ? (message.payload as SocketMessage) : null;
      const output = payload?.output && typeof payload.output === "object" ? (payload.output as SocketMessage) : null;
      const sentence =
        output?.sentence && typeof output.sentence === "object" ? (output.sentence as SocketMessage) : null;
      const stashValue = message.stash ?? sentence?.stash ?? output?.stash;
      const stash =
        typeof stashValue === "string"
          ? stashValue
          : stashValue && typeof stashValue === "object"
            ? (stashValue as SocketMessage).text
            : undefined;
      const confirmedValue = message.text ?? sentence?.text ?? output?.text;
      const transcriptValue = message.transcript ?? sentence?.transcript ?? output?.transcript;
      const hasConfirmedText = typeof confirmedValue === "string";
      const hasStash = typeof stash === "string";
      const hasTranscript = typeof transcriptValue === "string";
      if (hasConfirmedText || hasStash) {
        // Qwen sends the confirmed prefix in `text` and the still-correctable
        // first words in `stash`. The UI needs both for a true interim result.
        const text = `${hasConfirmedText ? confirmedValue : ""}${hasStash ? stash : ""}`;
        this.qwenText = text;
        this.latestText = text;
      } else if (hasTranscript) {
        const text = transcriptValue as string;
        this.qwenText = text;
        this.latestText = text;
      }
      return;
    }
    if (type.endsWith(".completed") || type === "completed") {
      const payload =
        message.payload && typeof message.payload === "object" ? (message.payload as SocketMessage) : null;
      const output = payload?.output && typeof payload.output === "object" ? (payload.output as SocketMessage) : null;
      const sentence =
        output?.sentence && typeof output.sentence === "object" ? (output.sentence as SocketMessage) : null;
      const text =
        typeof message.transcript === "string" && message.transcript.trim()
          ? message.transcript
          : typeof sentence?.text === "string" && sentence.text.trim()
            ? sentence.text
            : typeof message.text === "string" && message.text.trim()
              ? message.text
              : typeof output?.text === "string" && output.text.trim()
                ? output.text
                : this.latestText;
      this.qwenFinalText = text.trim();
      this.latestText = this.qwenFinalText;
      return;
    }
    if (type === "session.finished") {
      const eventText =
        typeof message.transcript === "string" && message.transcript.trim()
          ? message.transcript
          : typeof message.text === "string" && message.text.trim()
            ? message.text
            : null;
      this.finish(this.qwenFinalText ?? eventText ?? this.latestText);
      return;
    }
    if (type === "error" || type === "session.failed" || type.endsWith(".failed")) {
      this.fail(classifyRealtimeError(message, [this.apiKey, this.appId]));
    }
  }

  private onRunTaskMessage(type: string, message: SocketMessage): void {
    if (type === "task-started" || type.endsWith(".task-started")) {
      this.ready = true;
      this.flushPending();
      this.maybeCommit();
      return;
    }
    if (type === "result-generated" || type.endsWith(".result-generated")) {
      this.updateRunTaskSentence(message);
      return;
    }
    if (type === "task-finished" || type.endsWith(".task-finished")) {
      this.updateRunTaskSentence(message);
      this.finish(this.latestText);
      return;
    }
    if (type === "error" || type === "task-failed" || type.endsWith(".failed")) {
      if (this.allowEmptyAudioProbeSuccess && this.ready && isDashScopeEmptyAudioError(message)) {
        this.onEmptyAudioProbeSuccess?.();
        this.finish(this.latestText);
        return;
      }
      this.fail(classifyRealtimeError(message, [this.apiKey, this.appId]));
    }
  }

  private updateRunTaskSentence(message: SocketMessage): void {
    const payload = message.payload && typeof message.payload === "object" ? (message.payload as SocketMessage) : null;
    const output = payload?.output && typeof payload.output === "object" ? (payload.output as SocketMessage) : null;
    const sentenceValue = output?.sentence;
    const sentence =
      sentenceValue && typeof sentenceValue === "object" && !Array.isArray(sentenceValue)
        ? (sentenceValue as SocketMessage)
        : Array.isArray(sentenceValue) && sentenceValue[0] && typeof sentenceValue[0] === "object"
          ? (sentenceValue[0] as SocketMessage)
          : null;
    if (sentence?.heartbeat === true || output?.heartbeat === true || message.heartbeat === true) return;
    const text = [sentence?.text, output?.text, message.text].find((value) => typeof value === "string");
    if (typeof text !== "string") return;
    const sentenceId = [sentence?.sentence_id, sentence?.sentenceId, message.sentence_id, message.sentenceId].find(
      (value) => typeof value === "number" || (typeof value === "string" && /^\d+$/.test(value)),
    );
    if (sentenceId !== undefined) {
      this.runTaskSentences.set(Number(sentenceId), text);
    } else {
      this.runTaskFallbackText = text;
    }
    this.latestText =
      this.runTaskSentences.size > 0 ? [...this.runTaskSentences.values()].join("") : this.runTaskFallbackText;
  }

  private onOpenAiMessage(type: string, message: SocketMessage): void {
    if (type.endsWith(".delta") || type === "delta") {
      const delta = typeof message.delta === "string" ? message.delta : "";
      if (delta) this.latestText += delta;
      return;
    }
    if (type.endsWith(".completed") || type === "completed") {
      const text =
        typeof message.transcript === "string" && message.transcript.trim()
          ? message.transcript
          : typeof message.text === "string" && message.text.trim()
            ? message.text
            : this.latestText;
      this.finish(text);
      return;
    }
    if (type === "error" || type.endsWith(".failed"))
      this.fail(classifyRealtimeError(message, [this.apiKey, this.appId]));
  }

  private sendPcm(pcm: Buffer): void {
    if (this.provider === "volcengine_realtime") {
      for (let offset = 0; offset < pcm.byteLength; offset += VOLCENGINE_PCM_CHUNK_BYTES) {
        const slice = pcm.subarray(offset, offset + VOLCENGINE_PCM_CHUNK_BYTES);
        this.sendJson({ type: "input_audio_buffer.append", event_id: randomUUID(), audio: slice.toString("base64") });
      }
      return;
    }
    if (this.isDashScopeRunTask()) {
      const audio = this.dashScopeInputRate() === 8_000 ? downsamplePcm16kTo8k(pcm) : pcm;
      this.sendBinary(audio);
      return;
    }
    const audio =
      this.provider === "openai_realtime" ? upsamplePcm16kTo24k(pcm).toString("base64") : pcm.toString("base64");
    this.sendJson({ type: "input_audio_buffer.append", event_id: randomUUID(), audio });
  }

  private maybeCommit(): void {
    if (!this.commitResolve || this.commitSent || this.completed || !this.ready) return;
    this.flushPending();
    if (this.closed) return;
    this.commitSent = true;
    if (this.isDashScopeRunTask()) {
      this.dashScopeFinishSent = true;
      this.sendJson({
        header: { action: "finish-task", task_id: this.taskId, streaming: "duplex" },
        payload: { input: {} },
      });
      return;
    }
    this.sendJson({ type: "input_audio_buffer.commit", event_id: randomUUID() });
    if (this.provider === "dashscope_realtime") {
      this.closeFrameSent = true;
      this.sendJson({ type: "session.finish", event_id: randomUUID() });
    }
  }

  private flushPending(): void {
    if (!this.ready || !this.isSocketOpen() || this.pendingPcm.length === 0) return;
    const pending = this.pendingPcm.splice(0, this.pendingPcm.length);
    try {
      for (const pcm of pending) this.sendPcm(pcm);
    } catch (error) {
      this.fail(error instanceof VoiceError ? error : this.networkError(error));
    }
  }

  private sendJson(message: Record<string, unknown>): void {
    if (!this.ws || !this.isSocketOpen()) throw new Error("Cloud STT WebSocket is not open");
    this.ws.send(JSON.stringify(message));
  }

  private sendBinary(pcm: Buffer): void {
    if (!this.ws || !this.isSocketOpen()) throw new Error("Cloud STT WebSocket is not open");
    this.ws.send(pcm);
  }

  private isSocketOpen(): boolean {
    if (!this.ws) return false;
    const state = this.ws.readyState as number;
    return state === undefined || state === 1 || state === WebSocket.OPEN;
  }

  private finish(text: string): void {
    if (this.completed || this.closed) return;
    this.latestText = text.trim();
    this.completed = true;
    this.cleanup();
    this.sendProviderClose();
    this.resolveCommit();
    const socket = this.ws;
    this.ws = null;
    try {
      socket?.close();
    } catch {
      // ignore close errors
    }
  }

  private sendProviderClose(): void {
    if (!this.isSocketOpen()) return;
    try {
      if (this.provider === "volcengine_realtime") {
        if (this.closeFrameSent) return;
        this.closeFrameSent = true;
        this.sendJson({ type: "session.close", event_id: randomUUID() });
        return;
      }
      if (this.provider === "dashscope_realtime") {
        if (this.isDashScopeRunTask()) {
          if (!this.ready || this.dashScopeFinishSent) return;
          this.dashScopeFinishSent = true;
          this.sendJson({
            header: { action: "finish-task", task_id: this.taskId, streaming: "duplex" },
            payload: { input: {} },
          });
          return;
        }
        if (!this.closeFrameSent) {
          this.closeFrameSent = true;
          this.sendJson({ type: "session.finish", event_id: randomUUID() });
        }
      }
    } catch {
      // Best effort cleanup. Do not delay the completed transcript or cancellation.
    }
  }

  private resolveCommit(): void {
    if (!this.commitResolve) return;
    const resolve = this.commitResolve;
    this.commitResolve = null;
    this.commitReject = null;
    resolve({
      text: this.latestText,
      language: this.provider === "volcengine_realtime" ? null : (this.language ?? null),
      durationMs: Math.max(0, this.now() - this.startedAt),
      preset:
        this.provider === "volcengine_realtime"
          ? "volcengine"
          : this.provider === "dashscope_realtime"
            ? "dashscope"
            : "openai",
      model: this.model,
    });
  }

  private fail(error: VoiceError): void {
    if (this.closed || this.completed) return;
    if (error.code === "aborted" || error.code === "cloud_stt_timeout") this.sendProviderClose();
    this.closed = true;
    this.cleanup();
    const socket = this.ws;
    this.ws = null;
    try {
      socket?.close();
    } catch {
      // ignore close errors
    }
    if (!this.openSettled) {
      this.openSettled = true;
      this.openReject?.(error);
      this.openResolve = null;
      this.openReject = null;
    }
    if (this.commitReject) {
      this.commitReject(error);
      this.commitResolve = null;
      this.commitReject = null;
    }
  }

  private cleanup(): void {
    if (this.timeoutTimer) {
      clearTimeout(this.timeoutTimer);
      this.timeoutTimer = null;
    }
    if (this.signal && this.abortListener) {
      this.signal.removeEventListener("abort", this.abortListener);
      this.abortListener = null;
    }
  }

  private networkError(error: unknown): VoiceError {
    const message = redactSecretsFromText(error instanceof Error ? error.message : String(error), [
      this.apiKey,
      this.appId,
    ]);
    return new VoiceError(
      503,
      "cloud_stt_network",
      `Could not reach Cloud STT endpoint: ${message || "connection failed"}`,
    );
  }
}

export function openCloudSttRealtimeSession(options: CloudSttRealtimeSessionOptions): CloudSttRealtimeSession {
  const apiKey = options.apiKey.trim();
  if (!apiKey) throw new VoiceError(400, "cloud_stt_not_configured", "Cloud STT API key is not configured.");
  const model = options.model.trim();
  if (!model) throw new VoiceError(400, "cloud_stt_invalid_model", "Cloud STT model ID is required.");
  return new CloudSttRealtimeSessionImpl({ ...options, apiKey, model });
}

export async function transcribeWithCloudStt(params: CloudSttTranscribeParams): Promise<CloudSttAdapterResult> {
  const apiKey = params.apiKey.trim();
  if (!apiKey) throw new VoiceError(400, "cloud_stt_not_configured", "Cloud STT API key is not configured.");
  const model = params.model.trim();
  if (!model) throw new VoiceError(400, "cloud_stt_invalid_model", "Cloud STT model ID is required.");
  const preset = getCloudSttPreset(params.preset);
  const baseUrl = normalizeBaseUrl(params.baseUrl, preset.protocol);
  const pcm = await resolvePcm16kMono({ ...params, apiKey, model });
  if (pcm.byteLength === 0) throw new VoiceError(400, "empty_audio", "Audio payload is empty.");
  const session = openCloudSttRealtimeSession({
    preset: params.preset,
    baseUrl,
    model,
    apiKey,
    appId: params.appId,
    language: params.language,
    signal: params.signal,
    timeoutMs: params.timeoutMs ?? DEFAULT_CLOUD_STT_TIMEOUT_MS,
    now: params.now,
    allowEmptyAudioProbeSuccess: params.allowEmptyAudioProbeSuccess,
    onEmptyAudioProbeSuccess: params.onEmptyAudioProbeSuccess,
  });
  try {
    await session.open();
    session.pushPcm16k(pcm);
    return await session.commit();
  } catch (error) {
    session.close();
    throw error;
  }
}

export async function testCloudSttConnection(params: {
  preset: CloudSttPresetId;
  baseUrl: string;
  model: string;
  apiKey: string;
  appId?: string | null;
  signal?: AbortSignal | undefined;
  fetchFn?: typeof fetch | undefined;
  timeoutMs?: number | undefined;
  now?: (() => number) | undefined;
}): Promise<CloudSttTestResult> {
  const now = params.now ?? (() => Date.now());
  const startedAt = now();
  const apiKey = params.apiKey.trim();
  const model = params.model.trim();
  const baseUrl = params.baseUrl.trim();
  if (!apiKey) {
    return {
      ok: false,
      latencyMs: 0,
      preset: params.preset,
      model,
      code: "cloud_stt_not_configured",
      message: "Enter or save an API key before testing the connection.",
    };
  }
  if (!baseUrl) {
    return {
      ok: false,
      latencyMs: 0,
      preset: params.preset,
      model,
      code: "cloud_stt_invalid_url",
      message: "Base URL is required before testing the connection.",
    };
  }
  if (!model) {
    return {
      ok: false,
      latencyMs: 0,
      preset: params.preset,
      model,
      code: "cloud_stt_invalid_model",
      message: "Model ID is required before testing the connection.",
    };
  }

  try {
    let emptyAudioProbeRejected = false;
    const result = await transcribeWithCloudStt({
      preset: params.preset,
      baseUrl,
      model,
      apiKey,
      appId: params.appId ?? null,
      bytes: createSilentProbeWav16k(400),
      mime: "audio/wav",
      fileName: "probe-400ms.wav",
      signal: params.signal,
      fetchFn: params.fetchFn,
      timeoutMs: params.timeoutMs ?? DEFAULT_CLOUD_TEST_TIMEOUT_MS,
      now,
      allowEmptyAudioProbeSuccess: true,
      onEmptyAudioProbeSuccess: () => {
        emptyAudioProbeRejected = true;
      },
    });
    return {
      ok: true,
      latencyMs: result.durationMs,
      preset: params.preset,
      model,
      message: emptyAudioProbeRejected
        ? dashScopeEmptyAudioProbeMessage(result.durationMs)
        : `Connected (${result.durationMs} ms).`,
    };
  } catch (err) {
    const latencyMs = Math.max(0, now() - startedAt);
    const dashScopeModel = getDashScopeRealtimeModel(model);
    const providerErrorSource =
      err instanceof VoiceError
        ? (err as VoiceError & { providerErrorSource?: unknown }).providerErrorSource
        : undefined;
    if (
      params.preset === "dashscope" &&
      dashScopeModel?.protocol === "run_task_binary" &&
      providerErrorSource === "upgrade" &&
      isClassifiedEmptyAudioError(err)
    ) {
      return {
        ok: true,
        latencyMs,
        preset: params.preset,
        model,
        message: dashScopeEmptyAudioProbeMessage(latencyMs),
      };
    }
    if (err instanceof VoiceError) {
      const safeMsg = redactSecretsFromText(err.message, [apiKey, params.appId]);
      return {
        ok: false,
        latencyMs,
        preset: params.preset,
        model,
        code: err.code,
        message: safeMsg,
      };
    }
    const safeMsg = redactSecretsFromText(err instanceof Error ? err.message : String(err), [apiKey, params.appId]);
    return {
      ok: false,
      latencyMs,
      preset: params.preset,
      model,
      code: "cloud_stt_failed",
      message: safeMsg,
    };
  }
}
