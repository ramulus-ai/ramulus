import { describe, expect, it } from "vitest";
import {
  requiresExtendedVocabulary,
  VOICE_ASR_HOTWORDS_MAX,
  VOICE_TERM_MAX_ALIASES,
  VOICE_TERM_MAX_CHARS,
  VOICE_TERMS_MAX,
  VoiceTerm,
  VoiceTerms,
} from "./voice.ts";

describe("voice vocabulary contracts", () => {
  it("keeps regular legacy vocabularies editable and detects each extended feature", () => {
    const terms = Array.from({ length: 48 }, (_, i) => ({ term: String(i).padStart(48, "a") }));
    expect(requiresExtendedVocabulary(terms)).toBe(false);
    expect(requiresExtendedVocabulary([...terms, { term: "one more" }])).toBe(true);
    expect(requiresExtendedVocabulary([{ term: "a".repeat(49) }])).toBe(true);
    expect(requiresExtendedVocabulary([{ term: "issue", aliases: ["衣袖"] }])).toBe(true);
  });
  it("accepts the expanded limits and keeps legacy records compatible", () => {
    const terms = Array.from({ length: VOICE_TERMS_MAX }, (_, index) => ({ term: `Term-${index}` }));
    expect(VoiceTerms.safeParse(terms).success).toBe(true);
    expect(VoiceTerms.safeParse([...terms, { term: "overflow" }]).success).toBe(false);
    expect(VoiceTerm.safeParse({ term: "Legacy", pronunciation: "L E G" }).data).toEqual({
      term: "Legacy",
      pronunciation: "L E G",
    });
  });

  it("trims aliases, removes case-insensitive duplicates and excludes the canonical term", () => {
    const parsed = VoiceTerm.safeParse({
      term: "  Magpie ",
      aliases: [" Mac泰 ", "mACTAI", "Mac泰", " MAGPIE "],
    });
    expect(parsed.success).toBe(true);
    expect(parsed.data).toEqual({ term: "Magpie", aliases: ["Mac泰", "mACTAI"] });
    expect(VoiceTerm.parse({ term: "No aliases", aliases: ["NO ALIASES"] })).toEqual({ term: "No aliases" });
  });

  it("rejects invalid term characters and overlong aliases", () => {
    expect(VoiceTerm.safeParse({ term: "a,b" }).success).toBe(false);
    expect(VoiceTerm.safeParse({ term: "a".repeat(VOICE_TERM_MAX_CHARS + 1) }).success).toBe(false);
    expect(VoiceTerm.safeParse({ term: "valid", aliases: ["x".repeat(VOICE_TERM_MAX_CHARS + 1)] }).success).toBe(false);
    expect(
      VoiceTerm.safeParse({
        term: "valid",
        aliases: Array.from({ length: VOICE_TERM_MAX_ALIASES + 1 }, (_, i) => `a${i}`),
      }).success,
    ).toBe(false);
    expect(VOICE_ASR_HOTWORDS_MAX).toBe(64);
  });
});

import { Buffer } from "node:buffer";
import {
  CLOUD_STT_PRESETS,
  CloudSttTestRequest,
  CloudSttTestResult,
  DASHSCOPE_REALTIME_MODELS,
  DashScopeModelProtocol,
  DictationChunk,
  RetiredCloudSttPresetId,
  VOICE_ACCEPT_HEADER,
  VOICE_VOCABULARY_ACCEPT,
  VoiceConfig,
  VoiceConfigUpdate,
} from "./voice.ts";

describe("cloud STT contracts", () => {
  it("matches the three realtime presets and defaults", () => {
    expect(CLOUD_STT_PRESETS.map((p) => p.id)).toEqual(["volcengine", "dashscope", "openai"]);
    expect(CLOUD_STT_PRESETS.flatMap((p) => p.suggestedModels)).toEqual([
      "seed-asr-realtime-2.5-261225",
      "seed-asr-realtime-2.0",
      "qwen3-asr-flash-realtime",
      "qwen-audio-3.1-asr-flash-streaming",
      "qwen-audio-3.1-asr-flash-message",
      "qwen-audio-3.0-asr-flash-streaming",
      "fun-asr-realtime",
      "fun-asr-realtime-2026-02-28",
      "fun-asr-flash-8k-realtime",
      "fun-asr-flash-8k-realtime-2026-01-28",
      "paraformer-realtime-v2",
      "paraformer-realtime-8k-v2",
      "gpt-live-transcribe",
    ]);
    expect(CLOUD_STT_PRESETS.map((p) => p.protocol)).toEqual([
      "volcengine_realtime",
      "dashscope_realtime",
      "openai_realtime",
    ]);
    expect(CLOUD_STT_PRESETS.map((p) => p.streaming)).toEqual([true, true, true]);
    expect(CLOUD_STT_PRESETS.map((p) => p.supportsLanguage)).toEqual([false, true, true]);
    expect(CLOUD_STT_PRESETS[2]?.optionalAppId).toBeUndefined();
    expect(VoiceConfig.parse({}).cloudStt).toEqual({ preset: "volcengine", fallbackToLocal: true });
  });
  it("keeps DashScope model protocol and sample-rate metadata typed", () => {
    expect(DashScopeModelProtocol.options).toEqual(["qwen_asr_session", "run_task_binary"]);
    expect(DASHSCOPE_REALTIME_MODELS).toHaveLength(10);
    expect(DASHSCOPE_REALTIME_MODELS[0]).toMatchObject({
      id: "qwen3-asr-flash-realtime",
      protocol: "qwen_asr_session",
      transport: "json_base64",
      endpointSuffix: "/realtime",
      supportedSampleRates: [8000, 16000],
    });
    expect(DASHSCOPE_REALTIME_MODELS.filter((model) => model.sampleRate === 8_000).map((model) => model.id)).toEqual([
      "fun-asr-flash-8k-realtime",
      "fun-asr-flash-8k-realtime-2026-01-28",
      "paraformer-realtime-8k-v2",
    ]);
    expect(DASHSCOPE_REALTIME_MODELS.find((model) => model.id.endsWith("-message"))).toMatchObject({
      intermediateResultEnabled: true,
      supportsInterim: true,
      sampleRate: 16_000,
    });
  });
  it("keeps retired preset IDs outside the active schema", () => {
    expect(RetiredCloudSttPresetId.options).toEqual(["siliconflow", "groq", "custom_openai"]);
    expect(VoiceConfig.safeParse({ cloudStt: { preset: "siliconflow" } }).success).toBe(false);
    expect(VoiceConfigUpdate.safeParse({ cloudStt: { preset: "custom_openai" } }).success).toBe(false);
  });
  it("keeps secrets write-only", () => {
    const parsed = VoiceConfig.parse({ cloudSttApiKey: "secret", cloudSttAppId: "app" });
    expect(parsed).not.toHaveProperty("cloudSttApiKey");
    expect(parsed).not.toHaveProperty("cloudSttAppId");
    expect(VoiceConfigUpdate.parse({ cloudSttApiKey: "secret", cloudSttAppId: null })).toMatchObject({
      cloudSttApiKey: "secret",
      cloudSttAppId: null,
    });
  });
  it("preserves partial cloud STT updates without defaults", () => {
    expect(VoiceConfigUpdate.parse({ cloudStt: { fallbackToLocal: false } }).cloudStt).toEqual({
      fallbackToLocal: false,
    });
    expect(
      VoiceConfigUpdate.safeParse({ cloudStt: { presets: { dashscope: { model: "fun-asr-realtime" } } } }).success,
    ).toBe(true);
  });
  it("validates test request and result", () => {
    expect(CloudSttTestRequest.parse({ preset: "openai", apiKey: "draft" }).preset).toBe("openai");
    expect(
      CloudSttTestResult.parse({
        ok: true,
        latencyMs: 12,
        preset: "openai",
        model: "gpt-live-transcribe",
        message: "ok",
      }).ok,
    ).toBe(true);
  });
  it("keeps the CORS Accept header within 128 bytes and includes vocabulary", () => {
    expect(Buffer.byteLength(VOICE_ACCEPT_HEADER, "utf8")).toBeLessThanOrEqual(128);
    expect(VOICE_ACCEPT_HEADER.includes(VOICE_VOCABULARY_ACCEPT)).toBe(true);
  });
  it("accepts dictation chunk indexes through 2048 and rejects larger values", () => {
    const session = "00000000-0000-4000-8000-000000000000";
    expect(DictationChunk.safeParse({ session, index: 2048, final: false, pcm: "AA==" }).success).toBe(true);
    expect(DictationChunk.safeParse({ session, index: 2049, final: false, pcm: "AA==" }).success).toBe(false);
  });
});
