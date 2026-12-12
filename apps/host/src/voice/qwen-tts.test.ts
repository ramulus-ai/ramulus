import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { installQwen, qwenInstalled, qwenWav, streamQwen } from "./qwen-tts.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Qwen local synthesis", () => {
  it("exposes the first PCM packet before completion and preserves WAV sample values", async () => {
    let finish!: () => void;
    const release = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const { voice, pcm } = await streamQwen({
      dir: "/model",
      env: {},
      speakerId: 0,
      voice: "serena",
      text: "请运行 pnpm test。",
      rate: 1.25,
      style: "温和",
      signal: new AbortController().signal,
      enqueue: (task) => task(),
      worker: {
        render: async (_dir, request, _env, _signal, emit) => {
          expect(request).toEqual({ text: "请运行 pnpm test。", rate: 1.25, style: "温和", voice: "Serena" });
          await emit(Uint8Array.of(0x12, 0x34));
          await release;
          await emit(Uint8Array.of(0xff, 0xfe));
        },
      },
    });
    expect(voice).toMatch(/#Serena$/);
    const [preview, download] = pcm.tee();
    const reader = preview.getReader();
    expect((await reader.read()).value).toEqual(Uint8Array.of(0x12, 0x34));
    finish();
    const wav = await qwenWav(download);
    expect(wav.readUInt32LE(24)).toBe(24000);
    expect([...wav.subarray(44)]).toEqual([0x34, 0x12, 0xfe, 0xff]);
    await reader.cancel();
  });

  it("reuses completed files on retry and never reports a partial model as installed", async () => {
    const stage = mkdtempSync(join(tmpdir(), "qwen-download-test-"));
    dirs.push(stage);
    writeFileSync(join(stage, process.platform === "win32" ? "uv.exe" : "uv"), "", { mode: 0o755 });
    const calls: string[] = [];
    const run = () =>
      installQwen({
        stage,
        url: "https://example.invalid",
        env: { PATH: stage },
        signal: new AbortController().signal,
        exec: async () => ({ stdout: "", stderr: "" }),
        progress: () => {},
        download: async (dir, name, _url, size) => {
          calls.push(name);
          if (name === "generation_config.json") throw new Error("interrupted");
          mkdirSync(dir, { recursive: true });
          writeFileSync(join(dir, name), Buffer.alloc(size));
        },
      });
    await expect(run()).rejects.toThrow("interrupted");
    expect(qwenInstalled(stage)).toBe(false);
    await expect(run()).rejects.toThrow("interrupted");
    expect(calls).toEqual(["config.json", "generation_config.json", "generation_config.json"]);
  });

  it("rejects cancelled requests before starting the runner", async () => {
    await expect(
      streamQwen({
        enqueue: (task) => task(),
        dir: "",
        text: "hello",
        rate: 1,
        speakerId: 0,
        env: {},
        signal: AbortSignal.abort(),
        worker: {
          render: () => {
            throw new Error("unexpected runner");
          },
        },
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
  });
});
