import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KOKORO_EN_TTS_MODEL_ID, KOKORO_TTS_MODEL_ID, LOCAL_STT_MODELS, VoiceConfig } from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { SecretVault } from "../security/vault.ts";
import { openDb } from "../storage/db.ts";
import { Repo } from "../storage/repo.ts";
import type { CloudSttRealtimeSession } from "./cloud-stt.ts";
import { kokoroModelForSpeech, kokoroSpeechText } from "./kokoro.ts";
import { resolveSherpaAsrThreads } from "./recognizer.ts";
import * as sherpa from "./sherpa-worker.ts";
import {
  CloudRealtimeSessionStore,
  LocalVoiceManager,
  normalizeStoredVoiceConfig,
  type VoiceError,
  type VoiceExecFileFn,
  wrapPcm16kMonoWav,
} from "./stt-manager.ts";

function createFakeRepo(): Repo {
  const kv = new Map<string, unknown>();
  return {
    getKv: <T>(key: string) => kv.get(key) as T | undefined,
    setKv: (key: string, value: unknown) => {
      kv.set(key, value);
    },
  } as unknown as Repo;
}

function fakeCloudSession(text = "") {
  let latestText = text;
  return {
    open: vi.fn<CloudSttRealtimeSession["open"]>().mockResolvedValue(undefined),
    pushPcm16k: vi.fn<CloudSttRealtimeSession["pushPcm16k"]>((pcm) => {
      if (pcm.byteLength > 0) latestText = "partial";
    }),
    commit: vi.fn<CloudSttRealtimeSession["commit"]>().mockResolvedValue({
      text: "final",
      language: null,
      durationMs: 1,
      preset: "openai",
      model: "gpt-live-transcribe",
    }),
    getLatestText: vi.fn<CloudSttRealtimeSession["getLatestText"]>(() => latestText),
    close: vi.fn<CloudSttRealtimeSession["close"]>(),
  } satisfies CloudSttRealtimeSession;
}

async function startMockCloudPreviewServer(options: { upgradeDelayMs?: number } = {}) {
  const frames: Array<Record<string, unknown>> = [];
  const sockets = new Set<import("ws").WebSocket>();
  const server = createServer();
  const wss = new WebSocketServer({ noServer: true });
  let closedSockets = 0;
  server.on("upgrade", (request, socket, head) => {
    const handleUpgrade = () =>
      wss.handleUpgrade(request, socket, head, (ws) => {
        sockets.add(ws);
        ws.on("close", () => {
          sockets.delete(ws);
          closedSockets += 1;
        });
        ws.on("message", (raw) => {
          const message = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
          frames.push(message);
          if (message.type === "input_audio_buffer.append") {
            ws.send(JSON.stringify({ type: "conversation.item.input_audio_transcription.delta", delta: "ramulas " }));
          } else if (message.type === "input_audio_buffer.commit") {
            ws.send(
              JSON.stringify({
                type: "conversation.item.input_audio_transcription.completed",
                transcript: "final ramulas",
              }),
            );
          }
        });
      });
    const delay = Math.max(0, options.upgradeDelayMs ?? 0);
    if (delay > 0) setTimeout(handleUpgrade, delay);
    else handleUpgrade();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `ws://127.0.0.1:${port}/v1`,
    frames,
    get closedSockets() {
      return closedSockets;
    },
    async close() {
      for (const ws of sockets) ws.close();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe("normalizeStoredVoiceConfig", () => {
  const base = VoiceConfig.parse({
    terms: [{ term: "Ramulus", aliases: ["ramulas"] }],
    ttsEnabled: false,
    ttsProvider: "edge_neural",
    ttsRate: 1.15,
    ttsEdgeVoice: "zh-CN-XiaoxiaoNeural",
  });

  it.each(["siliconflow", "groq", "custom_openai"] as const)(
    "falls back from retired preset %s and prunes retired overrides without losing other settings",
    (preset) => {
      const normalized = normalizeStoredVoiceConfig({
        ...base,
        cloudStt: {
          preset,
          fallbackToLocal: false,
          presets: {
            [preset]: { baseUrl: "https://retired.example/v1", model: "retired-model" },
            openai: { model: "gpt-live-transcribe" },
          },
        },
      });
      expect(normalized.cloudStt).toEqual({
        preset: "volcengine",
        fallbackToLocal: false,
        presets: { openai: { model: "gpt-live-transcribe" } },
      });
      expect(normalized.terms).toEqual(base.terms);
      expect(normalized.ttsEnabled).toBe(false);
      expect(normalized.ttsProvider).toBe("edge_neural");
      expect(normalized.ttsRate).toBe(1.15);
    },
  );

  it("upgrades legacy DashScope and OpenAI HTTP endpoint/model pairs in place", () => {
    const normalized = normalizeStoredVoiceConfig({
      ...base,
      cloudStt: {
        preset: "openai",
        fallbackToLocal: true,
        presets: {
          dashscope: {
            baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
            model: "qwen3-asr-flash",
          },
          openai: {
            baseUrl: "https://api.openai.com/v1",
            model: "gpt-4o-mini-transcribe",
          },
        },
      },
    });
    expect(normalized.cloudStt).toEqual({
      preset: "openai",
      fallbackToLocal: true,
      presets: {
        dashscope: {
          baseUrl: "wss://dashscope.aliyuncs.com/api-ws/v1",
          model: "qwen3-asr-flash-realtime",
        },
        openai: {
          baseUrl: "wss://api.openai.com/v1/realtime?intent=transcription",
          model: "gpt-live-transcribe",
        },
      },
    });
    expect(normalized.terms).toEqual(base.terms);
    expect(normalized.ttsEnabled).toBe(false);
    expect(normalized.ttsProvider).toBe("edge_neural");
  });

  it("keeps valid settings when an unrelated stored field is malformed", () => {
    const normalized = normalizeStoredVoiceConfig({
      ...base,
      language: "x",
      terms: [{ term: "Voice" }],
      cloudStt: { preset: "siliconflow" },
    });
    expect(normalized.cloudStt.preset).toBe("volcengine");
    expect(normalized.terms).toEqual([{ term: "Voice" }]);
    expect(normalized.ttsEnabled).toBe(false);
    expect(normalized.language).toBe("auto");
  });
});

describe("LocalVoiceManager remote-safe downloads & transcription", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeModelsDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-voice-test-"));
    tempDirs.push(dir);
    return dir;
  }

  it.each([true, false])(
    "keeps the 2.0.3 CLI offline and gates all 2.0.4 workers (bundled=%s)",
    async (hasBundledLibs) => {
      const modelsDir = makeModelsDir();
      const runtime = join(modelsDir, "_runtime", "sherpa-onnx");
      const lib = join(runtime, "lib");
      const dir = join(modelsDir, "addon");
      const path = join(dir, "sherpa-onnx.node");
      const install = (target: string, files: string[]) => {
        mkdirSync(target, { recursive: true });
        for (const file of files) writeFileSync(join(target, file), "fixture");
      };
      install(join(runtime, "bin"), ["sherpa-onnx-offline", "sherpa-onnx-offline-tts"]);
      mkdirSync(lib);
      writeFileSync(join(runtime, "version.json"), '{"version":"2.0.3"}');
      const sttDir = (id: string) => join(modelsDir, LOCAL_STT_MODELS.find((model) => model.id === id)!.dirName!);
      install(sttDir("sensevoice-small-int8"), ["model.int8.onnx", "tokens.txt"]);
      install(sttDir("x-asr-160ms"), ["encoder.int8.onnx", "decoder.onnx", "joiner.int8.onnx", "tokens.txt"]);
      install(join(modelsDir, "tts", KOKORO_TTS_MODEL_ID), [
        "model.int8.onnx",
        "voices.bin",
        "tokens.txt",
        "lexicon.txt",
      ]);
      vi.spyOn(sherpa, "resolveSherpaAddonInfo").mockReturnValue({ path, dir, version: "2.0.4", hasBundledLibs });
      const run = vi.spyOn(sherpa.SherpaWorker.prototype, "run").mockImplementation(async (_, job) => {
        if (!job) return "";
        return "pcm" in job ? '{"text":"preview"}' : null; // Exercise both CLI fallbacks.
      });
      const fetchFn = vi.fn<typeof fetch>();
      const cli: string[] = [];
      const vault = { readInternalSecret: vi.fn(() => null), setInternalSecret: vi.fn() };
      const manager = new LocalVoiceManager({
        modelsDir,
        vault,
        repo: createFakeRepo(),
        platform: "darwin",
        fetchFn,
        getEnv: () => ({ DYLD_LIBRARY_PATH: "other" }),
        execFileFn: async (file, args, opts) => {
          cli.push(file);
          expect(opts.env?.DYLD_LIBRARY_PATH).toBe(`${lib}:other`);
          const output = args.find((arg) => arg.startsWith("--output-filename="));
          if (output) writeFileSync(output.slice("--output-filename=".length), Buffer.alloc(80));
          return { stdout: '{"text":"fallback"}', stderr: "" };
        },
      });
      try {
        const lookup = vi.spyOn(manager.sherpaRuntime, "resolveAsrBinary");
        expect(manager.getStatus()).toMatchObject({
          sherpaAvailable: true,
          offlineFallbackReady: true,
          incrementalDictation: hasBundledLibs,
          livePreviewReady: hasBundledLibs,
        });
        expect(lookup).toHaveBeenCalledTimes(1);
        vault.readInternalSecret.mockClear();
        expect(manager.getStreamingReadiness().offlineFallbackReady).toBe(true);
        expect(await manager.prepareDictation({ modelId: "x-asr-160ms", language: "zh" })).toBe(false);
        expect(run).not.toHaveBeenCalled();
        expect(await manager.prepareDictation({ modelId: "sensevoice-small-int8", language: "zh" })).toBe(
          hasBundledLibs,
        );
        if (hasBundledLibs) {
          expect(run.mock.calls[0]?.[0].config).toMatchObject({ modelConfig: { senseVoice: { language: "zh" } } });
          expect(run.mock.calls[0]?.[1]).toBeUndefined();
        }
        expect(await manager.prepareDictation()).toBe(hasBundledLibs);
        const preview = manager.previewDictation(
          "owner",
          { session: "session", index: 0, pcm: "AAA=", final: true },
          new AbortController().signal,
        );
        if (hasBundledLibs) await expect(preview).resolves.toBe("preview");
        else await expect(preview).rejects.toMatchObject({ code: "preview_unavailable" });
        expect(
          (await manager.transcribeAudio({ bytes: wrapPcm16kMonoWav(Buffer.alloc(128, 1)), mime: "audio/wav" })).text,
        ).toBe("fallback");
        expect(vault.readInternalSecret).not.toHaveBeenCalled();
        expect((await manager.synthesizeSpeech({ text: "hello" })).bytes).toHaveLength(80);
        expect(run).toHaveBeenCalledTimes(hasBundledLibs ? 5 : 0);
        for (const [options] of run.mock.calls) {
          expect(options.addon).toBe(path);
          expect(options.env.DYLD_LIBRARY_PATH).toBe(`${dir}:other`);
        }
        expect(cli).toEqual(
          ["sherpa-onnx-offline", "sherpa-onnx-offline-tts"].map((name) => join(runtime, "bin", name)),
        );
        const pcm = Buffer.from([0, 128, 0, 0, 255, 127]);
        const input = { bytes: wrapPcm16kMonoWav(pcm), mime: "audio/wav", livePcm: true as const };
        if (hasBundledLibs) {
          const onTokenTiming = vi.fn();
          run.mockResolvedValueOnce(
            JSON.stringify({ text: "往上滚", lang: "<|zh|>", tokens: ["往"], timestamps: [0], durations: [0.2] }),
          );
          expect(await manager.transcribeAudio({ ...input, onTokenTiming })).toMatchObject({
            text: "往上滚",
            language: "zh",
          });
          expect(onTokenTiming).toHaveBeenCalledWith(["往"], [0], [0.2]);
          expect(run.mock.calls.at(-1)?.[1]).toEqual({ pcm16: pcm.toString("base64") });
          expect(cli).toHaveLength(2);
          const wrongSize = Buffer.from(input.bytes);
          wrongSize.writeUInt32LE(2, 40);
          for (const bytes of [
            wrongSize,
            wrapPcm16kMonoWav(Buffer.alloc(160002)),
            wrapPcm16kMonoWav(Buffer.alloc(3)),
          ]) {
            run.mockResolvedValueOnce('{"text":"file"}');
            await manager.transcribeAudio({ ...input, bytes });
            expect(run.mock.calls.at(-1)?.[1]).toMatchObject({ wav: expect.any(String) });
          }
        }
        const count = run.mock.calls.length;
        expect((await manager.transcribeAudio(input)).text).toBe("fallback");
        expect(run).toHaveBeenCalledTimes(count + (hasBundledLibs ? 1 : 0));
        if (hasBundledLibs) expect(run.mock.calls.at(-1)?.[1]).toEqual({ pcm16: pcm.toString("base64") });
        expect(cli).toHaveLength(3);
        expect(cli.at(-1)).toBe(join(runtime, "bin", "sherpa-onnx-offline"));
        if (hasBundledLibs) {
          manager.updateConfig({ activeModelId: "x-asr-160ms" });
          run.mockResolvedValueOnce('{"text":"online"}');
          expect((await manager.transcribeAudio(input)).modelId).toBe("x-asr-160ms");
          expect(run.mock.calls.at(-1)?.[1]).toMatchObject({ wav: expect.any(String) });
          // Selection is checked again on the next decode if the model disappeared.
          rmSync(sttDir("x-asr-160ms"), { recursive: true });
          run.mockResolvedValueOnce('{"text":"offline"}');
          expect((await manager.transcribeAudio(input)).modelId).toBe("sensevoice-small-int8");
          expect(run.mock.calls.at(-1)?.[1]).toEqual({ pcm16: pcm.toString("base64") });
        }
        expect(fetchFn).not.toHaveBeenCalled();
      } finally {
        await manager.close();
      }
    },
  );

  it("rechecks the selected model before each decode and only measures the full directory for status", async () => {
    const modelsDir = makeModelsDir();
    const first = LOCAL_STT_MODELS.find((m) => m.id === "sensevoice-small-int8")!;
    const second = LOCAL_STT_MODELS.find((m) => m.id === "x-asr-160ms")!;
    const install = (dir: string, files: string[]) => {
      mkdirSync(dir, { recursive: true });
      for (const file of files) writeFileSync(join(dir, file), "1");
    };
    const selected = join(modelsDir, first.dirName!);
    install(selected, ["model.int8.onnx", "tokens.txt"]);
    install(join(selected, "test_wavs"), ["sample.wav"]);
    const backup = join(modelsDir, second.dirName!);
    install(backup, ["encoder.int8.onnx", "decoder.onnx", "joiner.int8.onnx", "tokens.txt"]);
    install(join(modelsDir, "_runtime", "sherpa-onnx", "bin"), ["sherpa-onnx-offline"]);
    vi.spyOn(sherpa, "resolveSherpaAddonInfo").mockReturnValue({
      path: "mock",
      dir: modelsDir,
      version: "2.0.4",
      hasBundledLibs: true,
    });
    vi.spyOn(sherpa.SherpaWorker.prototype, "run").mockResolvedValue('{"text":"decoded"}');
    const manager = new LocalVoiceManager({
      repo: createFakeRepo(),
      modelsDir,
      platform: "darwin",
      autoInstallRuntime: false,
    });
    const decode = () => manager.transcribeAudio({ bytes: wrapPcm16kMonoWav(Buffer.alloc(128, 1)), mime: "audio/wav" });
    try {
      manager.updateConfig({ activeModelId: first.id, sttProvider: "local_model" });
      expect(manager.getStatus().models.find((m) => m.id === first.id)?.downloadedBytes).toBe(3);
      expect((await decode()).modelId).toBe(first.id);
      rmSync(join(selected, "tokens.txt"));
      expect((await decode()).modelId).toBe(second.id);
      rmSync(join(backup, "joiner.int8.onnx"));
      await expect(decode()).rejects.toMatchObject({ code: "stt_model_not_installed" });
      install(selected, ["tokens.txt"]);
      expect((await decode()).modelId).toBe(first.id);
    } finally {
      await manager.close();
    }
  });

  it("only activates a complete Kokoro pack and preserves saved provider and voice choices", async () => {
    const repo = createFakeRepo();
    const modelsDir = makeModelsDir();
    const path = join(modelsDir, "tts", KOKORO_TTS_MODEL_ID);
    mkdirSync(path, { recursive: true });
    const manager = new LocalVoiceManager({ repo, modelsDir });
    try {
      const kokoro = () => manager.getStatus().ttsModels.find((m) => m.id === KOKORO_TTS_MODEL_ID);
      for (const name of ["voices.bin", "model.int8.onnx", "tokens.txt", "lexicon-zh.txt", "lexicon-us-en.txt"]) {
        expect(kokoro()?.installed).toBe(false);
        writeFileSync(join(path, name), "test");
      }
      expect(kokoro()).toMatchObject({ installed: true, active: true, recommended: true });
      manager.updateConfig({ ttsProvider: "edge_neural", ttsLocalSpeakerId: 59 });
    } finally {
      await manager.close();
    }
    const reopened = new LocalVoiceManager({ repo, modelsDir });
    try {
      reopened.updateConfig({ language: "zh" });
      expect(reopened.getConfig()).toMatchObject({ ttsProvider: "edge_neural", ttsLocalSpeakerId: 59 });
    } finally {
      await reopened.close();
    }
  });

  it("keeps English numbers in English and leaves other languages unassigned", async () => {
    const text = "All 12 tests passed. The update is 85% complete.";
    expect(await kokoroModelForSpeech(text)).toBe(KOKORO_EN_TTS_MODEL_ID);
    expect(kokoroSpeechText(text, KOKORO_EN_TTS_MODEL_ID)).toBe(
      "All twelve tests passed. The update is eighty five percent complete.",
    );
    expect(kokoroSpeechText("Build 101 reached 99.5%.", KOKORO_EN_TTS_MODEL_ID)).toBe(
      "Build one hundred one reached ninety nine point five percent.",
    );
    expect(kokoroSpeechText("进度达到85%。", KOKORO_TTS_MODEL_ID)).toBe("进度达到百分之85。");
    expect(kokoroSpeechText("85%", KOKORO_TTS_MODEL_ID)).toBe("百分之85");
    expect(await kokoroModelForSpeech("Bonjour tout le monde.")).toBeNull();
    expect(await kokoroModelForSpeech("今日は晴れです。")).toBeNull();
    expect(await kokoroModelForSpeech("1234")).toBeNull();
    expect(await kokoroModelForSpeech("Hello", "es-ES")).toBeNull();
  });

  it("chooses installed Kokoro defaults by language and retains explicit model and speaker choices", async () => {
    const modelsDir = makeModelsDir();
    const binary = join(modelsDir, "tts-cli");
    writeFileSync(binary, "test");
    const install = (id: string) => {
      const dir = join(modelsDir, "tts", id);
      mkdirSync(dir, { recursive: true });
      for (const f of ["voices.bin", "model.int8.onnx", "tokens.txt", "lexicon.txt"])
        writeFileSync(join(dir, f), "test");
    };
    const manager = new LocalVoiceManager({
      repo: createFakeRepo(),
      modelsDir,
      autoInstallRuntime: false,
      getEnv: () => ({ RAMULUS_SHERPA_ONNX_TTS_BIN: binary }),
      execFileFn: async (_bin, args) => {
        const output = args.find((a) => a.startsWith("--output-filename="))!.slice("--output-filename=".length);
        writeFileSync(output, Buffer.alloc(80));
        return { stdout: "", stderr: "" };
      },
    });
    const say = async (
      text: string,
      overrides: { language?: string; speakerId?: number; modelId?: typeof KOKORO_TTS_MODEL_ID } = {},
    ) => (await manager.synthesizeSpeech({ text, ...overrides })).voice;
    try {
      const zh = `${KOKORO_TTS_MODEL_ID}#3`;
      const en = `${KOKORO_EN_TTS_MODEL_ID}#3`;
      install(KOKORO_TTS_MODEL_ID);
      expect(await say("Hello world.")).toBe(zh);
      install(KOKORO_EN_TTS_MODEL_ID);
      expect(await say("Good morning. Your report is ready.")).toBe(en);
      expect(await say("Hello!")).toBe(en);
      expect(await say("在 GitHub 查看最新的报告。")).toBe(zh);
      expect(await say("测试")).toBe(zh);
      expect(await say("42", { language: "en-US" })).toBe(en);
      expect(await say("Test", { language: "zh-CN" })).toBe(zh);
      expect(await say("Hello world.", { language: "fr" })).toBe(zh);
      expect(await say("Bonjour tout le monde.")).toBe(zh);
      expect(await say("Hello", { modelId: KOKORO_TTS_MODEL_ID })).toBe(zh);
      expect(await say("Hello", { speakerId: 59 })).toBe(`${KOKORO_TTS_MODEL_ID}#59`);
      manager.updateConfig({ ttsLocalModelId: KOKORO_TTS_MODEL_ID, ttsLocalSpeakerId: 3 });
      expect(await say("Hello")).toBe(zh);
      manager.updateConfig({ ttsKokoroAuto: true });
      expect(await say("Hello")).toBe(en);
      manager.deleteTtsModel(KOKORO_TTS_MODEL_ID);
      expect(await say("Hello")).toBe(en);
      install(KOKORO_TTS_MODEL_ID);
      expect(await say("早上好。")).toBe(zh);
    } finally {
      await manager.close();
    }
  });

  it("prefills only missing vocabularies and persists an intentional clear", async () => {
    const repo = createFakeRepo();
    const modelsDir = makeModelsDir();
    const manager = new LocalVoiceManager({ repo, modelsDir });
    expect(manager.getConfig().terms).toContainEqual({ term: "Ramulus" });
    manager.updateConfig({ terms: [] });
    manager.updateConfig({ language: "zh" });
    await manager.close();
    const reopened = new LocalVoiceManager({ repo, modelsDir });
    expect(reopened.getConfig().terms).toEqual([]);
    expect(() => reopened.updateConfig({ terms: [{ term: "pnpm" }, { term: "PNPM" }] })).toThrow();
    await reopened.close();
  });

  it("limits simultaneous downloads across speech and synthesis, deduplicates and releases slots on failure", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetchFn = vi.fn<typeof fetch>(async () => {
      await gate;
      return new Response(null, { status: 503 });
    });
    const manager = new LocalVoiceManager({
      repo: createFakeRepo(),
      modelsDir: makeModelsDir(),
      fetchFn,
      autoInstallRuntime: false,
    });
    try {
      manager.startDownloadModel("sensevoice-small-int8", "official");
      manager.startDownloadModel("sensevoice-small-int8", "official");
      manager.startDownloadTtsModel(KOKORO_TTS_MODEL_ID, "official");
      expect(manager.startDownloadModel("x-asr-160ms", "official").downloading).toBe(true);
      expect(fetchFn).toHaveBeenCalledTimes(2);
      release();
      await vi.waitFor(() => expect(fetchFn).toHaveBeenCalledTimes(3));
      await vi.waitFor(() =>
        expect(manager.getStatus().models.find((m) => m.id === "x-asr-160ms")).toMatchObject({
          installed: false,
          downloading: false,
          error: expect.stringContaining("503"),
        }),
      );
    } finally {
      release();
      await manager.close();
    }
  });

  it("restarts an invalid mirror range at the publisher and keeps a working model on a bad replacement", async () => {
    const modelsDir = makeModelsDir();
    const spec = LOCAL_STT_MODELS[0]!;
    writeFileSync(join(modelsDir, `${spec.fileName}.part`), "partial");
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("wrong", { status: 206, headers: { "content-range": "bytes 0-4/5" } }))
      .mockImplementation(async () => new Response("complete"));
    let valid = true;
    const manager = new LocalVoiceManager({
      repo: createFakeRepo(),
      modelsDir,
      fetchFn,
      autoInstallRuntime: false,
      extractArchiveFn: async (archive, dir) => {
        expect(readFileSync(archive, "utf8")).toBe("complete");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "model.int8.onnx"), valid ? "working" : "invalid");
        if (valid) writeFileSync(join(dir, "tokens.txt"), "a");
      },
    });
    try {
      expect(await manager.downloadModel(spec.id, "cn_mirror")).toMatchObject({ installed: true });
      expect(fetchFn.mock.calls.map(([url, opts]) => [url, opts?.headers])).toEqual([
        [spec.cnMirrorUrl, { Range: "bytes=7-" }],
        [spec.officialUrl, {}],
      ]);
      valid = false;
      await expect(manager.downloadModel(spec.id, "cn_mirror")).rejects.toMatchObject({ code: "incomplete_model" });
      expect(fetchFn).toHaveBeenCalledTimes(3);
      expect(readFileSync(join(modelsDir, spec.dirName!, "model.int8.onnx"), "utf8")).toBe("working");
    } finally {
      await manager.close();
    }
  });

  it("starts STT model and Sherpa runtime downloads in the background immediately (Relay/tunnel-safe)", async () => {
    const modelsDir = makeModelsDir();
    let releaseDownload!: () => void;
    const downloadGate = new Promise<void>((resolve) => {
      releaseDownload = resolve;
    });

    const mockFetch: typeof fetch = async () => {
      await downloadGate;
      return new Response(Buffer.from("fake-archive-bytes"), {
        status: 200,
        headers: { "content-length": "18" },
      });
    };

    const manager = new LocalVoiceManager({
      repo: createFakeRepo(),
      modelsDir,
      fetchFn: mockFetch,
      autoInstallRuntime: false,
      extractArchiveFn: async (_archive, destDir) => {
        mkdirSync(destDir, { recursive: true });
        writeFileSync(join(destDir, "model.int8.onnx"), Buffer.from("onnx"));
        writeFileSync(join(destDir, "tokens.txt"), "a\n");
      },
    });

    const started = manager.startDownloadModel("sensevoice-small-int8", "cn_mirror");
    expect(started.downloading).toBe(true);
    expect(started.installed).toBe(false);
    expect(manager.getStatus().models.find((m) => m.id === "sensevoice-small-int8")?.downloading).toBe(true);

    releaseDownload();
    await vi.waitFor(() => {
      const st = manager.getStatus().models.find((m) => m.id === "sensevoice-small-int8");
      expect(st?.downloading).toBe(false);
      expect(st?.installed).toBe(true);
    });
    expect(manager.getConfig().activeModelId).toBe("sensevoice-small-int8");
    await manager.close();
  });

  it("rejects header-only 44-byte WAV uploads with empty_audio instead of running ASR", async () => {
    const modelsDir = makeModelsDir();
    const modelDir = join(modelsDir, "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09");
    mkdirSync(modelDir, { recursive: true });
    writeFileSync(join(modelDir, "model.int8.onnx"), Buffer.from("onnx"));
    writeFileSync(join(modelDir, "tokens.txt"), "a\n");
    const fakeBin = join(modelsDir, "fake-sherpa");
    writeFileSync(fakeBin, "#!/bin/sh\n");

    const execSpy = vi.fn();
    const manager = new LocalVoiceManager({
      repo: createFakeRepo(),
      modelsDir,
      getEnv: () => ({ RAMULUS_SHERPA_ONNX_BIN: fakeBin }),
      execFileFn: execSpy,
      autoInstallRuntime: false,
    });

    await expect(
      manager.transcribeAudio({
        bytes: Buffer.alloc(44),
        mime: "audio/wav",
        fileName: "empty.wav",
      }),
    ).rejects.toMatchObject({
      status: 400,
      code: "empty_audio",
    } satisfies Partial<VoiceError>);
    expect(execSpy).not.toHaveBeenCalled();
    await manager.close();
  });

  it("parses Sherpa-ONNX JSON from stderr fallback and forwards AbortSignal to execFile", async () => {
    const modelsDir = makeModelsDir();
    const modelDir = join(modelsDir, "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09");
    mkdirSync(modelDir, { recursive: true });
    writeFileSync(join(modelDir, "model.int8.onnx"), Buffer.from("onnx"));
    writeFileSync(join(modelDir, "tokens.txt"), "a\n");
    const fakeBin = join(modelsDir, "fake-sherpa");
    writeFileSync(fakeBin, "#!/bin/sh\n");

    const controller = new AbortController();
    let observedSignal: AbortSignal | undefined;
    const manager = new LocalVoiceManager({
      repo: createFakeRepo(),
      modelsDir,
      getEnv: () => ({ RAMULUS_SHERPA_ONNX_BIN: fakeBin }),
      autoInstallRuntime: false,
      execFileFn: async (_file, args, opts) => {
        expect(args.filter((arg) => arg.startsWith("--num-threads="))).toEqual(["--num-threads=2"]);
        observedSignal = opts.signal;
        return {
          stdout: "",
          stderr: 'Creating recognizer...\n{"lang":"<|zh|>","text":"<|zh|>你好远程语音"}\nDone!\n',
        };
      },
    });

    const res = await manager.transcribeAudio({
      bytes: wrapPcm16kMonoWav(Buffer.alloc(128, 1)),
      mime: "audio/wav",
      fileName: "speech.wav",
      signal: controller.signal,
    });
    expect(observedSignal).toBe(controller.signal);
    expect(res.text).toBe("你好远程语音");
    expect(res.language).toBe("zh");
    expect(res.engine).toBe("sherpa_onnx");
    await manager.close();
  });

  it("uses adaptive threads and splits long Qwen3-ASR CLI input at quiet boundaries", async () => {
    const modelsDir = makeModelsDir();
    const model = LOCAL_STT_MODELS.find((m) => m.id === "qwen3-asr-0.6b")!;
    const modelDir = join(modelsDir, model.dirName!);
    mkdirSync(join(modelDir, "tokenizer"), { recursive: true });
    writeFileSync(join(modelDir, "tokenizer", "vocab.json"), "{}");
    for (const file of ["conv_frontend.onnx", "encoder.int8.onnx", "decoder.int8.onnx"]) {
      writeFileSync(join(modelDir, file), "fixture");
    }
    const fakeBin = join(modelsDir, "fake-sherpa");
    writeFileSync(fakeBin, "fixture");
    const execFileFn = vi.fn<VoiceExecFileFn>().mockResolvedValue({ stdout: '{"text":""}', stderr: "" });
    const manager = new LocalVoiceManager({
      repo: createFakeRepo(),
      modelsDir,
      getEnv: () => ({ RAMULUS_SHERPA_ONNX_BIN: fakeBin }),
      autoInstallRuntime: false,
      execFileFn,
    });
    try {
      const result = await manager.transcribeAudio({ bytes: wrapPcm16kMonoWav(Buffer.alloc(128)), mime: "audio/wav" });
      expect(result.modelId).toBe(model.id);
      expect(execFileFn).toHaveBeenCalledTimes(1);
      const [file, args] = execFileFn.mock.calls[0]!;
      expect(file).toBe(fakeBin);
      expect(args.filter((arg) => arg.startsWith("--num-threads="))).toEqual([
        `--num-threads=${resolveSherpaAsrThreads("qwen_asr")}`,
      ]);
      const pcm = Buffer.alloc(51 * 32000, 1);
      pcm.fill(0, 24 * 32000, 24.2 * 32000);
      const chunks: Buffer[] = [];
      execFileFn.mockImplementation(async (_, flags) => {
        const wav = readFileSync(flags.at(-1)!);
        chunks.push(wav.subarray(44));
        return { stdout: JSON.stringify({ text: ["hello", "world", ""][chunks.length - 1] }), stderr: "" };
      });
      const long = await manager.transcribeAudio({ bytes: wrapPcm16kMonoWav(pcm), mime: "audio/wav" });
      expect(long.text).toBe("hello world");
      expect(chunks[0]!.length).toBeGreaterThan(24 * 32000);
      expect(chunks[0]!.length).toBeLessThan(24.2 * 32000);
      expect(chunks.every((chunk) => chunk.length <= 25 * 32000)).toBe(true);
      expect(Buffer.concat(chunks).equals(pcm)).toBe(true);
    } finally {
      await manager.close();
    }
  });

  it("uses macOS afconvert fallback for m4a clips when ffmpeg is not installed", async () => {
    const modelsDir = makeModelsDir();
    const modelDir = join(modelsDir, "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09");
    mkdirSync(modelDir, { recursive: true });
    writeFileSync(join(modelDir, "model.int8.onnx"), Buffer.from("onnx"));
    writeFileSync(join(modelDir, "tokens.txt"), "a\n");
    const fakeBin = join(modelsDir, "fake-sherpa");
    writeFileSync(fakeBin, "#!/bin/sh\n");

    const calls: Array<{ file: string; args: readonly string[] }> = [];
    writeFileSync(join(modelsDir, "afconvert"), "#!/bin/sh\n", { mode: 0o755 });
    let sherpaInputHeaderSubchunk1Size: number | null = null;
    const manager = new LocalVoiceManager({
      repo: createFakeRepo(),
      modelsDir,
      platform: "darwin",
      getEnv: () => ({ PATH: modelsDir, RAMULUS_SHERPA_ONNX_BIN: fakeBin }),
      autoInstallRuntime: false,
      execFileFn: async (file, args) => {
        calls.push({ file, args });
        if (file.endsWith("afconvert")) {
          const outWav = args[args.length - 1]!;
          // Simulate real macOS `afconvert -f WAVE` output with 40-byte WAVE_FORMAT_EXTENSIBLE fmt chunk + FLLR chunk
          const pcm = Buffer.alloc(64, 7);
          const extensibleWav = Buffer.alloc(12 + 8 + 40 + 8 + 4 + 8 + pcm.byteLength);
          let off = 0;
          extensibleWav.write("RIFF", off, "ascii");
          extensibleWav.writeUInt32LE(extensibleWav.byteLength - 8, off + 4);
          extensibleWav.write("WAVE", off + 8, "ascii");
          off += 12;
          extensibleWav.write("fmt ", off, "ascii");
          extensibleWav.writeUInt32LE(40, off + 4); // WAVE_FORMAT_EXTENSIBLE (rejected by sherpa-onnx unless normalized!)
          extensibleWav.writeUInt16LE(0xfffe, off + 8);
          extensibleWav.writeUInt16LE(1, off + 10);
          extensibleWav.writeUInt32LE(16_000, off + 12);
          off += 8 + 40;
          extensibleWav.write("FLLR", off, "ascii");
          extensibleWav.writeUInt32LE(4, off + 4);
          off += 8 + 4;
          extensibleWav.write("data", off, "ascii");
          extensibleWav.writeUInt32LE(pcm.byteLength, off + 4);
          pcm.copy(extensibleWav, off + 8);
          writeFileSync(outWav, extensibleWav);
          return { stdout: "", stderr: "" };
        }
        const wavArg = args[args.length - 1]!;
        const normalized = readFileSync(wavArg);
        sherpaInputHeaderSubchunk1Size = normalized.readUInt32LE(16);
        return {
          stdout: '{"lang":"<|en|>","text":"Converted from m4a"}\n',
          stderr: "",
        };
      },
    });

    const res = await manager.transcribeAudio({
      bytes: Buffer.from("fake-m4a-data"),
      mime: "audio/mp4",
      fileName: "dictation.m4a",
    });
    expect(res.text).toBe("Converted from m4a");
    expect(calls[0]?.file).toContain("afconvert");
    expect(calls[1]?.file).toBe(fakeBin);
    expect(sherpaInputHeaderSubchunk1Size).toBe(16);
    await manager.close();
  });
});

describe("CloudRealtimeSessionStore and Host Cloud preview", () => {
  it("bounds sessions, sweeps idle entries, and tears down on discard/close", () => {
    let now = 0;
    const sessions: ReturnType<typeof fakeCloudSession>[] = [];
    const store = new CloudRealtimeSessionStore({
      maxSessions: 2,
      idleTtlMs: 30_000,
      now: () => now,
      createSession: () => {
        const session = fakeCloudSession();
        sessions.push(session);
        return session;
      },
    });
    try {
      store.open(CloudRealtimeSessionStore.key("owner-a", "session-a"), {
        preset: "openai",
        baseUrl: "ws://example.test",
        model: "gpt-live-transcribe",
        apiKey: "test-key",
      });
      now = 1_000;
      store.open(CloudRealtimeSessionStore.key("owner-b", "session-b"), {
        preset: "openai",
        baseUrl: "ws://example.test",
        model: "gpt-live-transcribe",
        apiKey: "test-key",
      });
      expect(store.size).toBe(2);
      expect(() =>
        store.open(CloudRealtimeSessionStore.key("owner-c", "session-c"), {
          preset: "openai",
          baseUrl: "ws://example.test",
          model: "gpt-live-transcribe",
          apiKey: "test-key",
        }),
      ).toThrowError("Too many Cloud STT preview sessions");

      now = 31_001;
      expect(store.sweep()).toBe(2);
      expect(store.size).toBe(0);
      expect(sessions.every((session) => session.close.mock.calls.length === 1)).toBe(true);

      const discarded = store.open(CloudRealtimeSessionStore.key("owner-d", "session-d"), {
        preset: "openai",
        baseUrl: "ws://example.test",
        model: "gpt-live-transcribe",
        apiKey: "test-key",
      });
      expect(store.discard("owner-d", "session-d")).toBe(true);
      expect(discarded.close).toHaveBeenCalledOnce();
      store.open(CloudRealtimeSessionStore.key("owner-e", "session-e"), {
        preset: "openai",
        baseUrl: "ws://example.test",
        model: "gpt-live-transcribe",
        apiKey: "test-key",
      });
      now = 61_002;
      expect(() =>
        store.acceptChunk(CloudRealtimeSessionStore.key("owner-e", "session-e"), { index: 1, final: true }, 0),
      ).toThrowError("Preview session unavailable");
    } finally {
      store.close();
    }
    expect(store.size).toBe(0);
  });

  it("bounds cumulative preview bytes and reserves a final chunk until its commit settles", () => {
    const store = new CloudRealtimeSessionStore({ createSession: () => fakeCloudSession() });
    const options = { preset: "openai" as const, baseUrl: "ws://example.test", model: "test", apiKey: "test" };
    try {
      const key = CloudRealtimeSessionStore.key("owner", "recording");
      const session = store.open(key, options);
      expect(store.acceptChunk(key, { index: 0, final: false }, 25 * 1024 * 1024)).toBe(session);
      expect(() => store.acceptChunk(key, { index: 1, final: true }, 2)).toThrowError(/25 MB/);
      expect(session.close).toHaveBeenCalledOnce();
      expect(store.size).toBe(0);

      const next = store.open(key, options);
      expect(store.acceptChunk(key, { index: 0, final: true }, 32)).toBe(next);
      expect(() => store.acceptChunk(key, { index: 1, final: false }, 32)).toThrowError(/next preview/);
      expect(next.close).not.toHaveBeenCalled();
    } finally {
      store.close();
    }
  });

  it("keeps one Cloud session per owner/session, normalizes interim and final text, and closes after commit", async () => {
    const mock = await startMockCloudPreviewServer();
    const dir = mkdtempSync(join(tmpdir(), "ramulus-cloud-preview-test-"));
    const db = openDb(join(dir, "host.db"));
    const repo = new Repo(db, () => ({ unavailable: null, git: null, branch: null, primary: true, worktree: false }));
    const vault = new SecretVault(dir, "host-preview", repo, { ...process.env, RAMULUS_VAULT_KEYCHAIN: "off" });
    const manager = new LocalVoiceManager({ repo, vault, modelsDir: join(dir, "models"), autoInstallRuntime: false });
    const session = crypto.randomUUID();
    const signal = new AbortController().signal;
    try {
      manager.updateConfig({
        sttProvider: "cloud_api",
        language: "en",
        terms: [{ term: "Ramulus", aliases: ["ramulas"] }],
        cloudStt: {
          preset: "openai",
          fallbackToLocal: false,
          presets: { openai: { baseUrl: mock.baseUrl, model: "gpt-live-transcribe" } },
        },
        cloudSttApiKey: "sk-proj-preview-test-1234",
      });

      expect(
        await manager.previewDictation(
          "owner-a",
          { session, index: 0, final: false, pcm: Buffer.alloc(32).toString("base64") },
          signal,
        ),
      ).toBe("");
      await vi.waitFor(() =>
        expect(mock.frames.some((frame) => frame.type === "input_audio_buffer.append")).toBe(true),
      );

      expect(
        await manager.previewDictation(
          "owner-a",
          { session, index: 1, final: false, pcm: Buffer.alloc(32).toString("base64") },
          signal,
        ),
      ).toBe("Ramulus ");

      await expect(
        manager.previewDictation(
          "owner-b",
          { session, index: 1, final: false, pcm: Buffer.alloc(32).toString("base64") },
          signal,
        ),
      ).rejects.toMatchObject({ code: "preview_expired" });

      for (const index of [0, 1, 3]) {
        await expect(
          manager.previewDictation("owner-a", { session, index, final: true, pcm: "" }, signal),
        ).rejects.toMatchObject({ code: "preview_sequence" });
      }
      const final = await manager.previewDictation(
        "owner-a",
        { session, index: 2, final: true, pcm: Buffer.alloc(32).toString("base64") },
        signal,
      );
      expect(final).toBe("final Ramulus");
      expect(mock.frames.filter((frame) => frame.type === "input_audio_buffer.commit")).toHaveLength(1);
      await vi.waitFor(() => expect(mock.closedSockets).toBe(1));
    } finally {
      await manager.close();
      vault.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
      await mock.close();
    }
  });

  it("returns the first preview while the upstream WebSocket handshake is pending", async () => {
    const mock = await startMockCloudPreviewServer({ upgradeDelayMs: 400 });
    const dir = mkdtempSync(join(tmpdir(), "ramulus-cloud-preview-handshake-"));
    const db = openDb(join(dir, "host.db"));
    const repo = new Repo(db, () => ({ unavailable: null, git: null, branch: null, primary: true, worktree: false }));
    const vault = new SecretVault(dir, "host-preview-handshake", repo, {
      ...process.env,
      RAMULUS_VAULT_KEYCHAIN: "off",
    });
    const manager = new LocalVoiceManager({ repo, vault, modelsDir: join(dir, "models"), autoInstallRuntime: false });
    const session = crypto.randomUUID();
    const signal = new AbortController().signal;
    try {
      manager.updateConfig({
        sttProvider: "cloud_api",
        cloudStt: {
          preset: "openai",
          fallbackToLocal: false,
          presets: { openai: { baseUrl: mock.baseUrl, model: "gpt-live-transcribe" } },
        },
        cloudSttApiKey: "sk-proj-preview-handshake-1234",
      });

      const readSecret = vi.spyOn(vault, "readInternalSecret");
      const first = manager.previewDictation("owner-handshake", { session, index: 0, final: false, pcm: "" }, signal);
      const settledBeforeHandshake = await Promise.race([
        first.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 100)),
      ]);
      expect(settledBeforeHandshake).toBe(true);
      await expect(first).resolves.toBe("");
      expect(readSecret.mock.calls.map(([, name]) => name)).toEqual(["apiKey:openai", "appId:openai"]);
      await vi.waitFor(() => expect(mock.frames.some((frame) => frame.type === "session.update")).toBe(true));
      await expect(
        manager.previewDictation(
          "owner-handshake",
          { session, index: 1, final: false, pcm: Buffer.alloc(32).toString("base64") },
          signal,
        ),
      ).resolves.toBe("");
      await vi.waitFor(() =>
        expect(mock.frames.some((frame) => frame.type === "input_audio_buffer.append")).toBe(true),
      );
      await expect(
        manager.previewDictation(
          "owner-handshake",
          { session, index: 2, final: false, pcm: Buffer.alloc(32).toString("base64") },
          signal,
        ),
      ).resolves.toBe("ramulas ");
    } finally {
      await manager.close();
      vault.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
      await mock.close();
    }
  });

  it("removes an in-flight Cloud session when the preview request aborts", async () => {
    const mock = await startMockCloudPreviewServer();
    const dir = mkdtempSync(join(tmpdir(), "ramulus-cloud-preview-abort-"));
    const db = openDb(join(dir, "host.db"));
    const repo = new Repo(db, () => ({ unavailable: null, git: null, branch: null, primary: true, worktree: false }));
    const vault = new SecretVault(dir, "host-preview-abort", repo, { ...process.env, RAMULUS_VAULT_KEYCHAIN: "off" });
    const manager = new LocalVoiceManager({ repo, vault, modelsDir: join(dir, "models"), autoInstallRuntime: false });
    const controller = new AbortController();
    const session = crypto.randomUUID();
    try {
      manager.updateConfig({
        sttProvider: "cloud_api",
        cloudStt: {
          preset: "openai",
          fallbackToLocal: false,
          presets: { openai: { baseUrl: mock.baseUrl, model: "gpt-live-transcribe" } },
        },
        cloudSttApiKey: "sk-proj-preview-abort-1234",
      });
      await manager.previewDictation(
        "owner-a",
        { session, index: 0, final: false, pcm: Buffer.alloc(32).toString("base64") },
        controller.signal,
      );
      await vi.waitFor(() =>
        expect(mock.frames.some((frame) => frame.type === "input_audio_buffer.append")).toBe(true),
      );

      const pending = manager.previewDictation(
        "owner-a",
        { session, index: 1, final: true, pcm: Buffer.alloc(32).toString("base64") },
        controller.signal,
      );
      controller.abort();
      await expect(pending).rejects.toMatchObject({ code: "aborted" });
      await vi.waitFor(() => expect(mock.closedSockets).toBe(1));
    } finally {
      await manager.close();
      vault.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
      await mock.close();
    }
  });

  it("discards a live Cloud session and closes its upstream WebSocket", async () => {
    const mock = await startMockCloudPreviewServer();
    const dir = mkdtempSync(join(tmpdir(), "ramulus-cloud-preview-discard-"));
    const db = openDb(join(dir, "host.db"));
    const repo = new Repo(db, () => ({ unavailable: null, git: null, branch: null, primary: true, worktree: false }));
    const vault = new SecretVault(dir, "host-preview-discard", repo, { ...process.env, RAMULUS_VAULT_KEYCHAIN: "off" });
    const manager = new LocalVoiceManager({ repo, vault, modelsDir: join(dir, "models"), autoInstallRuntime: false });
    const session = crypto.randomUUID();
    const signal = new AbortController().signal;
    try {
      manager.updateConfig({
        sttProvider: "cloud_api",
        cloudStt: {
          preset: "openai",
          fallbackToLocal: false,
          presets: { openai: { baseUrl: mock.baseUrl, model: "gpt-live-transcribe" } },
        },
        cloudSttApiKey: "sk-proj-preview-discard-1234",
      });
      await manager.previewDictation(
        "owner-discard",
        { session, index: 0, final: false, pcm: Buffer.alloc(32).toString("base64") },
        signal,
      );
      await vi.waitFor(() =>
        expect(mock.frames.some((frame) => frame.type === "input_audio_buffer.append")).toBe(true),
      );

      manager.discardPreview("owner-discard", session);
      await vi.waitFor(() => expect(mock.closedSockets).toBe(1));
      await expect(
        manager.previewDictation(
          "owner-discard",
          { session, index: 1, final: false, pcm: Buffer.alloc(32).toString("base64") },
          signal,
        ),
      ).rejects.toMatchObject({ code: "preview_expired" });
    } finally {
      await manager.close();
      vault.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
      await mock.close();
    }
  });
});
