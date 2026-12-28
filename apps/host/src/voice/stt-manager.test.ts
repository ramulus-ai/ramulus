import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { KOKORO_EN_TTS_MODEL_ID, KOKORO_TTS_MODEL_ID, LOCAL_STT_MODELS } from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Repo } from "../storage/repo.ts";
import { kokoroModelForSpeech, kokoroSpeechText } from "./kokoro.ts";
import { resolveSherpaAsrThreads } from "./recognizer.ts";
import * as sherpa from "./sherpa-worker.ts";
import { LocalVoiceManager, type VoiceError, type VoiceExecFileFn, wrapPcm16kMonoWav } from "./stt-manager.ts";

function createFakeRepo(): Repo {
  const kv = new Map<string, unknown>();
  return {
    getKv: <T>(key: string) => kv.get(key) as T | undefined,
    setKv: (key: string, value: unknown) => {
      kv.set(key, value);
    },
  } as unknown as Repo;
}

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
      const manager = new LocalVoiceManager({
        modelsDir,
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
        expect(manager.getStatus()).toMatchObject({
          sherpaAvailable: true,
          incrementalDictation: hasBundledLibs,
          livePreviewReady: hasBundledLibs,
        });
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
        expect((await manager.synthesizeSpeech({ text: "hello" })).bytes).toHaveLength(80);
        expect(run).toHaveBeenCalledTimes(hasBundledLibs ? 4 : 0);
        for (const [options] of run.mock.calls) {
          expect(options.addon).toBe(path);
          expect(options.env.DYLD_LIBRARY_PATH).toBe(`${dir}:other`);
        }
        expect(cli).toEqual(
          ["sherpa-onnx-offline", "sherpa-onnx-offline-tts"].map((name) => join(runtime, "bin", name)),
        );
        expect(fetchFn).not.toHaveBeenCalled();
      } finally {
        await manager.close();
      }
    },
  );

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
    expect(observedSignal?.aborted).toBe(false);
    controller.abort();
    expect(observedSignal?.aborted).toBe(true);
    expect(res.text).toBe("你好远程语音");
    expect(res.language).toBe("zh");
    expect(res.engine).toBe("sherpa_onnx");
    await manager.close();
  });

  it("passes exactly one adaptive thread count to the Qwen3-ASR CLI fallback", async () => {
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
    } finally {
      await manager.close();
    }
  });

  function conversionManager(execFileFn?: VoiceExecFileFn, modelsDir = makeModelsDir(), withFfmpeg = true) {
    const model = LOCAL_STT_MODELS.find((m) => m.id === "sensevoice-small-int8")!;
    const dir = join(modelsDir, model.dirName!);
    mkdirSync(dir, { recursive: true });
    for (const name of ["model.int8.onnx", "tokens.txt"]) writeFileSync(join(dir, name), "fixture");
    const recognizer = join(modelsDir, "sherpa");
    const converter = join(modelsDir, "ffmpeg");
    writeFileSync(recognizer, "fixture");
    if (execFileFn && withFfmpeg) writeFileSync(converter, "fixture");
    return new LocalVoiceManager({
      modelsDir,
      platform: withFfmpeg ? process.platform : "linux", // Exclude system afconvert for no-converter fixtures.
      repo: createFakeRepo(),
      autoInstallRuntime: false,
      getEnv: () => ({
        RAMULUS_SHERPA_ONNX_BIN: recognizer,
        RAMULUS_FFMPEG_BIN: converter,
        NODE_EXE: process.execPath,
      }),
      ...(execFileFn ? { execFileFn } : {}),
    });
  }

  const compressed = { bytes: Buffer.from("audio"), mime: "audio/webm" };

  it("sends short canonical WAV input straight to recognition even with a converter installed", async () => {
    const exec = vi.fn<VoiceExecFileFn>().mockResolvedValue({ stdout: '{"text":"ok"}', stderr: "" });
    const manager = conversionManager(exec);
    try {
      const bytes = wrapPcm16kMonoWav(Buffer.alloc(3200));
      expect((await manager.transcribeAudio({ bytes, mime: "audio/wav" })).text).toBe("ok");
      expect(exec).toHaveBeenCalledTimes(1);
      expect(exec.mock.calls[0]?.[1].at(-1)).toMatch(/input\.wav$/);
    } finally {
      await manager.close();
    }
  });

  it("bounds conversion before spawning and removes cancelled waiters without touching disk", async () => {
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const paths: string[] = [];
    let active = 0,
      peak = 0;
    const manager = conversionManager(async (file, args) => {
      if (file.endsWith("ffmpeg")) {
        const path = args.at(-1)!;
        paths.push(dirname(path));
        peak = Math.max(peak, ++active);
        await gate;
        active--;
        writeFileSync(path, wrapPcm16kMonoWav(Buffer.alloc(64)));
      }
      return { stdout: '{"text":"ok"}', stderr: "" };
    });
    const jobs = Array.from({ length: 7 }, () => manager.transcribeAudio(compressed));
    try {
      const controller = new AbortController();
      const queued = manager.transcribeAudio({ ...compressed, signal: controller.signal });
      await vi.waitFor(() => expect(paths).toHaveLength(2));
      await expect(manager.transcribeAudio(compressed)).rejects.toMatchObject({ status: 503, code: "stt_failed" });
      controller.abort();
      await expect(queued).rejects.toMatchObject({ name: "AbortError" });
      jobs.push(manager.transcribeAudio(compressed));
      resume();
      expect((await Promise.all(jobs)).map((r) => r.text)).toEqual(Array(8).fill("ok"));
      expect(peak).toBe(2);
      expect(paths).toHaveLength(8);
      expect(paths.some((path) => existsSync(path))).toBe(false);
    } finally {
      resume();
      await manager.close();
    }
  });

  it.skipIf(process.platform === "win32")(
    "aborts a converter that ignores SIGTERM before releasing its files",
    async () => {
      const modelsDir = makeModelsDir();
      const ready = join(modelsDir, "ffmpeg.ready");
      writeFileSync(
        join(modelsDir, "ffmpeg"),
        `#!/bin/sh
exec "$NODE_EXE" -e '
process.on("SIGTERM", () => {});
require("node:fs").writeFileSync(process.argv[1], process.argv.at(-1));
setTimeout(() => process.exit(2), 7000);
' "$0.ready" "$@"
`,
        { mode: 0o700 },
      );
      const manager = conversionManager(undefined, modelsDir);
      const controller = new AbortController();
      const job = manager.transcribeAudio({ ...compressed, signal: controller.signal });
      const cancelled = expect(job).rejects.toMatchObject({ name: "AbortError" });
      try {
        await vi.waitFor(() => expect(existsSync(ready)).toBe(true), { timeout: 3000 });
        const folder = dirname(readFileSync(ready, "utf8"));
        expect(existsSync(folder)).toBe(true);
        controller.abort();
        await vi.waitFor(() => expect(existsSync(folder)).toBe(false), { timeout: 2000 });
        await cancelled;
      } finally {
        await manager.close();
      }
    },
    12_000,
  );

  it("aborts active recognition and drains its temporary files on shutdown", async () => {
    let active = "";
    const manager = conversionManager(async (_file, args, options) => {
      active = dirname(args.at(-1)!);
      await new Promise<void>((resolve) => options.signal?.addEventListener("abort", () => resolve(), { once: true }));
      return { stdout: '{"text":"late"}', stderr: "" };
    });
    const job = manager.transcribeAudio({ bytes: wrapPcm16kMonoWav(Buffer.alloc(128)), mime: "audio/wav" });
    const cancelled = expect(job).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(active).not.toBe(""));
    await manager.close();
    await cancelled;
    expect(existsSync(active)).toBe(false);
  });

  it.each([16, 24])("checks the converter format and reuses short canonical output (%i bits)", async (bits) => {
    let converted = "";
    let recognized = "";
    const manager = conversionManager(async (file, args) => {
      if (file.endsWith("ffmpeg")) {
        const wav = wrapPcm16kMonoWav(Buffer.alloc(128));
        wav.writeUInt16LE(bits, 34);
        converted = args.at(-1)!;
        writeFileSync(converted, wav);
      } else recognized = args.at(-1)!;
      return { stdout: '{"text":"short"}', stderr: "" };
    });
    try {
      const result = manager.transcribeAudio(compressed);
      if (bits === 16) {
        await expect(result).resolves.toMatchObject({ text: "short" });
        expect(recognized).toBe(converted);
      } else {
        await expect(result).rejects.toMatchObject({ code: "audio_convert_failed" });
        expect(recognized).toBe("");
      }
      expect(existsSync(dirname(converted))).toBe(false);
    } finally {
      await manager.close();
    }
  });

  it("recognizes a long converted WAV in bounded clips, retaining every sample and repeated word", async () => {
    const pcm = Buffer.alloc(32_000 * 65);
    for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(i % 32767, i);
    pcm.fill(0, 28 * 32_000, 29 * 32_000);
    const segments: Buffer[] = [];
    const manager = conversionManager(async (file, args) => {
      const path = args.at(-1)!;
      if (file.endsWith("ffmpeg")) {
        writeFileSync(path, wrapPcm16kMonoWav(pcm));
      } else {
        segments.push(readFileSync(path).subarray(44));
      }
      return { stdout: JSON.stringify({ text: ["", "one two", "two", "three"][segments.length] }), stderr: "" };
    });
    try {
      expect((await manager.transcribeAudio(compressed)).text).toBe("one two two three");
      expect(segments.every((s) => s.length <= 30 * 32_000)).toBe(true);
      expect(Buffer.concat(segments).equals(pcm)).toBe(true);
      // Both clips keep half a second of the one-second pause around the cut.
      expect(segments[0]!.length).toBe(28.5 * 32_000);
    } finally {
      await manager.close();
    }
  });

  function wavWithMetadata(pcm: Buffer, rate = 16_000, channels = 1, bits = 16) {
    const wav = wrapPcm16kMonoWav(pcm);
    const frameBytes = (channels * bits) / 8;
    wav.writeUInt16LE(channels, 22);
    wav.writeUInt32LE(rate, 24);
    wav.writeUInt32LE(rate * frameBytes, 28);
    wav.writeUInt16LE(frameBytes, 32);
    wav.writeUInt16LE(bits, 34);
    const chunks = Buffer.alloc(24);
    chunks.write("JUNK");
    chunks.writeUInt32LE(3, 4); // Odd payload followed by a pad byte.
    chunks.write("LIST", 12);
    chunks.writeUInt32LE(4, 16);
    chunks.write("INFO", 20);
    const bytes = Buffer.concat([wav.subarray(0, 36), chunks, wav.subarray(36)]);
    bytes.writeUInt32LE(bytes.length - 8, 4);
    return bytes;
  }

  it.each(["missing", "failed"])("segments a WAV with padded metadata when conversion is %s", async (mode) => {
    const pcm = Buffer.alloc(65 * 32_000);
    for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(i % 32767, i);
    const clips: Buffer[] = [];
    let attempts = 0;
    let directory = "";
    const exec: VoiceExecFileFn = async (file, args) => {
      if (file.endsWith("ffmpeg")) {
        attempts++;
        throw new Error("conversion failed");
      }
      const path = args.at(-1)!;
      directory = dirname(path);
      clips.push(readFileSync(path));
      return { stdout: '{"text":"word"}', stderr: "" };
    };
    const manager = conversionManager(exec, makeModelsDir(), mode === "failed");
    try {
      const result = await manager.transcribeAudio({ bytes: wavWithMetadata(pcm), mime: "audio/wav" });
      expect(attempts).toBe(mode === "failed" ? 1 : 0);
      expect(result.text).toBe("word word word");
      expect(clips).toHaveLength(3);
      for (const clip of clips) {
        expect(clip.toString("ascii", 36, 40)).toBe("data");
        expect(clip.readUInt32LE(40)).toBe(clip.length - 44);
        expect(clip.length - 44).toBeLessThanOrEqual(30 * 32_000);
      }
      expect(Buffer.concat(clips.map((clip) => clip.subarray(44))).equals(pcm)).toBe(true);
      expect(existsSync(directory)).toBe(false);
    } finally {
      await manager.close();
    }
  });

  it("rejects truncated PCM but preserves other WAV sample rates for native fallback", async () => {
    const bytes = wavWithMetadata(Buffer.alloc(128));
    const recognized: Buffer[] = [];
    const exec: VoiceExecFileFn = async (_file, args) => {
      recognized.push(readFileSync(args.at(-1)!));
      return { stdout: '{"text":"ok"}', stderr: "" };
    };
    const manager = conversionManager(exec, makeModelsDir(), false);
    try {
      await expect(manager.transcribeAudio({ bytes: bytes.subarray(0, -2), mime: "audio/wav" })).rejects.toMatchObject({
        code: "audio_convert_failed",
      });
      expect(recognized).toHaveLength(0);
      bytes.writeUInt32LE(8_000, 24);
      bytes.writeUInt32LE(16_000, 28);
      await manager.transcribeAudio({ bytes, mime: "audio/wav" });
      expect(recognized).toEqual([bytes]);
    } finally {
      await manager.close();
    }
  });

  it.each([8_000, 11_025, 44_100])(
    "bounds native %i Hz PCM fallback without changing its clock or samples",
    async (rate) => {
      const perSecond = rate * 2;
      const pcm = Buffer.alloc(35 * perSecond, 10);
      pcm.fill(0, 27 * perSecond, 29 * perSecond);
      pcm.fill(0, 30 * perSecond - Math.round(rate / 10) * 2, 30 * perSecond);
      const bytes = wavWithMetadata(pcm, rate);
      const segments: Buffer[] = [];
      const exec: VoiceExecFileFn = async (file, args) => {
        if (file.endsWith("ffmpeg")) throw new Error("conversion failed");
        const clip = readFileSync(args.at(-1)!);
        expect(clip.readUInt32LE(24)).toBe(rate);
        expect(clip.readUInt32LE(28)).toBe(perSecond);
        expect(clip.readUInt32LE(40)).toBe(clip.length - 44);
        segments.push(clip.subarray(44));
        return { stdout: '{"text":"again"}', stderr: "" };
      };
      const manager = conversionManager(exec, makeModelsDir(), rate === 44_100);
      try {
        const result = await manager.transcribeAudio({ bytes, mime: "audio/wav" });
        expect(result.text).toBe("again again");
        expect(segments).toHaveLength(2);
        expect(segments.every((part) => part.length <= 30 * perSecond && part.length % 2 === 0)).toBe(true);
        // Prefer the longer pause over a single quiet window at the deadline.
        expect(Math.abs(segments[0]!.length / perSecond - 28)).toBeLessThan(0.1);
        expect(Buffer.concat(segments).equals(pcm)).toBe(true);
      } finally {
        await manager.close();
      }
    },
  );

  it.each(["missing", "failed"])("bounds stereo WAV fallback when conversion is %s", async (mode) => {
    const rate = 8_000;
    const stereo = Buffer.alloc(60 * rate * 4);
    const mono = Buffer.alloc(60 * rate * 2);
    // Alternate the signal between channels with a two-second pause at each boundary.
    for (let i = 0; i < rate * 60; i++) {
      const second = Math.floor(i / rate);
      if (second === 27 || second === 28 || second === 55 || second === 56) continue;
      const sample = (i % 12_000) + 1000;
      const right = second >= 29 && second < 55;
      stereo.writeInt16LE(right ? -sample * 2 : sample * 2, i * 4 + (right ? 2 : 0));
      mono.writeInt16LE(right ? -sample : sample, i * 2);
    }
    const clips: Buffer[] = [];
    let directory = "";
    let attempts = 0;
    const exec: VoiceExecFileFn = async (file, args) => {
      const path = args.at(-1)!;
      directory = dirname(path);
      if (file.endsWith("ffmpeg")) {
        attempts++;
        writeFileSync(path, "partial");
        throw new Error("conversion failed");
      }
      const clip = readFileSync(path);
      expect(clip.readUInt16LE(22)).toBe(1);
      expect(clip.readUInt32LE(24)).toBe(rate);
      expect(clip.readUInt32LE(28)).toBe(rate * 2);
      expect(clip.readUInt16LE(32)).toBe(2);
      expect(clip.readUInt32LE(40)).toBe(clip.length - 44);
      clips.push(clip.subarray(44));
      const text = clip.readInt16LE(44 + 2 * rate * 2) > 0 ? "left" : "right";
      return { stdout: JSON.stringify({ text }), stderr: "" };
    };
    const manager = conversionManager(exec, makeModelsDir(), mode === "failed");
    try {
      const bytes = wavWithMetadata(stereo, rate, 2);
      expect((await manager.transcribeAudio({ bytes, mime: "audio/wav" })).text).toBe("left right left");
      expect(attempts).toBe(mode === "failed" ? 1 : 0);
      expect(clips.map((clip) => clip.length / (rate * 2))).toEqual([28, 28, 4]);
      expect(Buffer.concat(clips).equals(mono)).toBe(true);
      expect(existsSync(directory)).toBe(false);
    } finally {
      await manager.close();
    }
  });

  it.each([
    { channels: 1, ffmpeg: false },
    { channels: 2, ffmpeg: false },
    { channels: 2, ffmpeg: true },
  ])("rejects excessive decoded duration ($channels channels, ffmpeg $ffmpeg)", async ({ channels, ffmpeg }) => {
    const rate = 100;
    const bytes = wavWithMetadata(Buffer.alloc((2 * 3600 * rate + 1) * 2 * channels), rate, channels);
    let directory = "";
    const recognize = vi.fn();
    const exec: VoiceExecFileFn = async (file, args) => {
      if (file.endsWith("ffmpeg")) {
        directory = dirname(args.at(-1)!);
        throw new Error("conversion failed");
      }
      recognize();
      return { stdout: "", stderr: "" };
    };
    const manager = conversionManager(exec, makeModelsDir(), ffmpeg);
    try {
      await expect(manager.transcribeAudio({ bytes, mime: "audio/wav" })).rejects.toMatchObject({
        code: "audio_too_large",
        status: 413,
      });
      expect(recognize).not.toHaveBeenCalled();
      if (ffmpeg) {
        expect(directory).not.toBe("");
        expect(existsSync(directory)).toBe(false);
      }
    } finally {
      await manager.close();
    }
  });

  it("normalizes fixed-width WAV fallback samples without dropping channels or wrapping peaks", async () => {
    const samples: number[] = [];
    const exec: VoiceExecFileFn = async (_file, args) => {
      const clip = readFileSync(args.at(-1)!);
      for (let i = 44; i < clip.length; i += 2) samples.push(clip.readInt16LE(i));
      return { stdout: "", stderr: "" };
    };
    const manager = conversionManager(exec, makeModelsDir(), false);
    try {
      const pcm8 = wavWithMetadata(Buffer.from([0, 128, 128, 255]), 16_000, 2, 8);
      const pcm24 = wavWithMetadata(Buffer.from([0, 0, 128, 0, 0, 64]), 16_000, 2, 24);
      const float = wavWithMetadata(Buffer.alloc(8), 16_000, 1, 32);
      float.writeUInt16LE(3, 20);
      float.writeFloatLE(1, float.length - 8);
      float.writeFloatLE(-0.5, float.length - 4);
      for (const bytes of [pcm8, pcm24, float]) await manager.transcribeAudio({ bytes, mime: "audio/wav" });
      expect(samples).toEqual([-16384, 16256, -8192, 32767, -16384]);
    } finally {
      await manager.close();
    }
  });

  it("rejects ambiguous WAV fallback formats and partial frames before recognition", async () => {
    const recognize = vi.fn<VoiceExecFileFn>();
    const manager = conversionManager(recognize, makeModelsDir(), false);
    try {
      const stereo = wavWithMetadata(Buffer.alloc(8), 8_000, 2);
      const incomplete = wavWithMetadata(Buffer.alloc(6), 8_000, 2);
      const compressed = Buffer.from(stereo);
      compressed.writeUInt16LE(0x11, 20);
      const misaligned = Buffer.from(stereo);
      misaligned.writeUInt16LE(2, 32);
      const badFastPath = wrapPcm16kMonoWav(Buffer.alloc(8));
      badFastPath.writeUInt16LE(4, 32);
      for (const bytes of [incomplete, compressed, misaligned, badFastPath]) {
        await expect(manager.transcribeAudio({ bytes, mime: "audio/wav" })).rejects.toMatchObject({
          status: 400,
          code: "audio_convert_failed",
        });
      }
      expect(recognize).not.toHaveBeenCalled();
    } finally {
      await manager.close();
    }
  });

  it.each(["expansion", "abort", "timeout"])("cleans the conversion directory on %s", async (mode) => {
    const controller = new AbortController();
    let directory = "";
    const manager = conversionManager(async (_file, args, options) => {
      const path = args.at(-1)!;
      directory = dirname(path);
      writeFileSync(path, "partial");
      expect(options.timeout).toBe(30_000);
      if (mode === "timeout") throw new Error("timeout");
      if (mode === "abort") controller.abort();
      else truncateSync(path, Number(args[args.indexOf("-fs") + 1]));
      return { stdout: "", stderr: "" };
    });
    try {
      const job = manager.transcribeAudio({ ...compressed, signal: controller.signal });
      if (mode === "expansion") await expect(job).rejects.toMatchObject({ code: "audio_too_large" });
      else await expect(job).rejects.toThrow();
      expect(directory).not.toBe("");
      expect(existsSync(directory)).toBe(false);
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
          extensibleWav.writeUInt32LE(32_000, off + 16);
          extensibleWav.writeUInt16LE(2, off + 20);
          extensibleWav.writeUInt16LE(16, off + 22);
          extensibleWav.writeUInt16LE(22, off + 24);
          Buffer.from("0100000000001000800000aa00389b71", "hex").copy(extensibleWav, off + 32);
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
