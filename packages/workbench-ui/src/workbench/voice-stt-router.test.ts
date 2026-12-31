import type { HostClient, HostStore } from "@ramulus/client";
import type { LocalVoiceStatus } from "@ramulus/core";
import { describe, expect, it, vi } from "vitest";
import { inspectHostSttReadiness, invalidateCachedVoiceStatus, resolveVoiceDictationPlan } from "./voice-stt-router.ts";

function makeStatus(overrides?: Partial<LocalVoiceStatus>): LocalVoiceStatus {
  return {
    config: {
      sttProvider: "auto",
      activeModelId: "sensevoice-small-int8",
      language: "auto",
      mirror: "official",
      ttsEnabled: true,
      ttsProvider: "local_neural",
      ttsRate: 1,
      ttsEdgeVoice: "auto",
      ttsLocalModelId: "kokoro-int8-multi-lang-v1_1",
      ttsLocalSpeakerId: 3,
      ttsVoice: null,
      cloudStt: {
        preset: "volcengine",
        fallbackToLocal: true,
      },
      ...(overrides?.config ?? {}),
    },
    models: overrides?.models ?? [],
    ttsModels: overrides?.ttsModels ?? [],
    sherpaRuntime: overrides?.sherpaRuntime ?? {
      installed: false,
      installing: false,
      managed: true,
      version: null,
      asrPath: null,
      ttsPath: null,
      progressPercent: 0,
      error: null,
    },
    whisperCliAvailable: overrides?.whisperCliAvailable ?? false,
    whisperCliPath: overrides?.whisperCliPath ?? null,
    sherpaAvailable: overrides?.sherpaAvailable ?? false,
    sherpaTtsAvailable: overrides?.sherpaTtsAvailable ?? false,
    modelsDir: "/tmp/models",
    ...(overrides?.cloudStt !== undefined ? { cloudStt: overrides.cloudStt } : {}),
  };
}

function makeInstalledLocalModel(): LocalVoiceStatus["models"][number] {
  return {
    id: "sensevoice-small-int8",
    engine: "sherpa_onnx",
    modelKind: "sense_voice",
    tier: "zh_en",
    fileName: "sensevoice.tar.bz2",
    dirName: "sensevoice",
    sizeMb: 158,
    languages: ["zh", "en"],
    officialUrl: "https://example.com/sensevoice.tar.bz2",
    cnMirrorUrl: "https://example.com/cn/sensevoice.tar.bz2",
    sha256: null,
    recommended: true,
    installed: true,
    active: true,
    downloading: false,
    progressPercent: 100,
    downloadedBytes: 158_000_000,
    totalBytes: 158_000_000,
    localPath: "/tmp/models/sensevoice",
    error: null,
  };
}

function makeHostStore(status: LocalVoiceStatus): HostStore {
  const client = {
    getVoiceStatus: vi.fn(async () => status),
    transcribeVoiceAudio: vi.fn(),
  } as unknown as HostClient;
  invalidateCachedVoiceStatus(client);
  return {
    client,
    getState: () => ({
      connection: "live",
      host: { id: "host-1", name: "Local Host" },
      hostSources: [],
    }),
  } as unknown as HostStore;
}

describe("voice-stt-router Cloud STT readiness & routing", () => {
  it("marks cloud_api ready and usesCloud=true when cloudStt is ready even without local Sherpa", async () => {
    const status = makeStatus({
      config: {
        sttProvider: "cloud_api",
        cloudStt: { preset: "volcengine", fallbackToLocal: false },
      } as LocalVoiceStatus["config"],
      cloudStt: {
        supported: true,
        configured: true,
        ready: true,
        apiKeyHint: "1234…90ab",
        appIdConfigured: false,
        configuredPresets: ["volcengine"],
        effectivePreset: "volcengine",
        effectiveBaseUrl: "wss://openspeech.bytedance.com/api/v3/speech-to-text/realtime",
        effectiveModel: "seed-asr-realtime-2.5-261225",
      },
    });
    const readiness = inspectHostSttReadiness(status);
    expect(readiness.ready).toBe(true);
    expect(readiness.cloudReady).toBe(true);
    expect(readiness.usesCloud).toBe(true);
    expect(readiness.cloudPreset).toBe("volcengine");
    expect(readiness.cloudModel).toBe("seed-asr-realtime-2.5-261225");

    const plan = await resolveVoiceDictationPlan({
      hostStore: makeHostStore(status),
      hasBrowserSpeech: true,
      force: true,
    });
    expect(plan.kind).toBe("host_model");
    if (plan.kind === "host_model") {
      expect(plan.readiness.usesCloud).toBe(true);
    }
  });

  it("reports cloud_not_configured instead of silently falling back to browser OS dictation when cloud_api is unconfigured", async () => {
    const status = makeStatus({
      config: {
        sttProvider: "cloud_api",
        cloudStt: { preset: "volcengine", fallbackToLocal: false },
      } as LocalVoiceStatus["config"],
      cloudStt: {
        supported: true,
        configured: false,
        ready: false,
        apiKeyHint: null,
        appIdConfigured: false,
        configuredPresets: [],
        effectivePreset: "volcengine",
        effectiveBaseUrl: "wss://openspeech.bytedance.com/api/v3/speech-to-text/realtime",
        effectiveModel: "seed-asr-realtime-2.5-261225",
      },
    });
    const plan = await resolveVoiceDictationPlan({
      hostStore: makeHostStore(status),
      hasBrowserSpeech: true,
      force: true,
    });
    expect(plan.kind).toBe("unavailable");
    if (plan.kind === "unavailable") {
      expect(plan.reason).toBe("cloud_not_configured");
    }
  });

  it("allows fallback to local model when cloud_api is unconfigured and fallbackToLocal=true with local model ready", () => {
    const status = makeStatus({
      config: {
        sttProvider: "cloud_api",
        cloudStt: { preset: "volcengine", fallbackToLocal: true },
      } as LocalVoiceStatus["config"],
      models: [makeInstalledLocalModel()],
      sherpaAvailable: true,
      cloudStt: {
        supported: true,
        configured: false,
        ready: false,
        apiKeyHint: null,
        appIdConfigured: false,
        configuredPresets: [],
        effectivePreset: "volcengine",
        effectiveBaseUrl: "wss://openspeech.bytedance.com/api/v3/speech-to-text/realtime",
        effectiveModel: "seed-asr-realtime-2.5-261225",
      },
    });
    const readiness = inspectHostSttReadiness(status);
    expect(readiness.ready).toBe(true);
    expect(readiness.usesCloud).toBe(false);
  });

  it("keeps auto mode local-first when local is ready, and uses cloud when no local model is installed", () => {
    const cloudBlock: NonNullable<LocalVoiceStatus["cloudStt"]> = {
      supported: true,
      configured: true,
      ready: true,
      apiKeyHint: "sk-proj-…1234",
      appIdConfigured: false,
      configuredPresets: ["openai"],
      effectivePreset: "openai",
      effectiveBaseUrl: "wss://api.openai.com/v1/realtime?intent=transcription",
      effectiveModel: "gpt-live-transcribe",
    };

    const bothReady = inspectHostSttReadiness(
      makeStatus({
        models: [makeInstalledLocalModel()],
        sherpaAvailable: true,
        cloudStt: cloudBlock,
      }),
    );
    expect(bothReady.ready).toBe(true);
    expect(bothReady.usesCloud).toBe(false);

    const cloudOnly = inspectHostSttReadiness(
      makeStatus({
        cloudStt: cloudBlock,
      }),
    );
    expect(cloudOnly.ready).toBe(true);
    expect(cloudOnly.usesCloud).toBe(true);
  });
});
