import { once } from "node:events";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { QWEN_PCM_RATE, QWEN_TTS_MODEL_ID, QWEN_TTS_SPEAKERS } from "@ramulus/core";
import { resolveExecutablesOnPath } from "../runtime/manager.ts";
import type { QwenWorker } from "./qwen-worker.ts";
import type { VoiceExecFileFn } from "./stt-manager.ts";

const REVISION = "f35faf19b0cc2160865af64ecf0f22f83d335135";
const MLX_AUDIO = "mlx-audio==0.6.9";

// The revision pins small tokenizer files as well as the two independently verified weight files.
const files: readonly [name: string, bytes: number, digest?: string][] = [
  ["config.json", 6058],
  ["generation_config.json", 245],
  ["merges.txt", 1671839],
  ["model.safetensors.index.json", 71786],
  ["preprocessor_config.json", 127],
  ["speech_tokenizer/config.json", 2336],
  ["speech_tokenizer/configuration.json", 76],
  ["speech_tokenizer/preprocessor_config.json", 234],
  ["tokenizer_config.json", 7344],
  ["vocab.json", 2776833],
  ["speech_tokenizer/model.safetensors", 682293092, "836b7b357f5ea43e889936a3709af68dfe3751881acefe4ecf0dbd30ba571258"],
  ["model.safetensors", 1625226859, "45a5b5ccd3cc473b9d3890ea922937036b56b948e8bd8c678e725329abdd1d00"],
];
export const qwenDownloadBytes = files.reduce((total, [, size]) => total + size, 0);

function pythonPath(dir: string) {
  return join(dir, "runtime", "bin", "python");
}

export function qwenInstalled(dir: string): boolean {
  return (
    existsSync(pythonPath(dir)) &&
    files.every(([name, size]) => statSync(join(dir, "weights", name), { throwIfNoEntry: false })?.size === size)
  );
}

export async function installQwen(input: {
  stage: string;
  url: string;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  exec: VoiceExecFileFn;
  download: (
    dir: string,
    name: string,
    url: string,
    size: number,
    sha: string | null,
    progress: (bytes: number) => void,
  ) => Promise<void>;
  progress: (bytes: number) => void;
}) {
  const { stage, env } = input;
  const uv = resolveExecutablesOnPath("uv", env)[0];
  if (!uv) throw new Error("Install uv in Host runtime settings, then retry the Qwen download.");
  mkdirSync(stage, { recursive: true, mode: 0o700 });
  const opts = {
    env: { ...env, UV_LOCK_TIMEOUT: env.UV_LOCK_TIMEOUT ?? "1800" },
    timeout: 1_800_000,
    maxBuffer: 512 * 1024,
    signal: input.signal,
  };
  try {
    if (!existsSync(pythonPath(stage))) {
      await input.exec(uv, ["venv", "--relocatable", "--python", "3.13", join(stage, "runtime")], opts);
    }
    await input.exec(uv, ["pip", "install", "--python", pythonPath(stage), MLX_AUDIO, "audiotsm==0.1.2"], opts);
  } catch (error) {
    const diagnostic =
      error && typeof error === "object" && "stderr" in error
        ? String(error.stderr)
            .split("\n")
            .find((line) => line.startsWith("error:"))
        : undefined;
    throw new Error(
      `Could not prepare the Qwen runtime. ${diagnostic ?? "Check uv and the network connection, then retry."}`,
      { cause: error },
    );
  }
  let completed = 0;
  for (const [name, size, sha] of files) {
    const target = join(stage, "weights", name);
    if (statSync(target, { throwIfNoEntry: false })?.size !== size) {
      await input.download(
        dirname(target),
        basename(target),
        `${input.url}/resolve/${REVISION}/${name}`,
        size,
        sha ?? null,
        (n) => input.progress(completed + n),
      );
      if (statSync(target).size !== size) throw new Error(`Incomplete Qwen file: ${name}`);
    }
    completed += size;
    input.progress(completed);
  }
}

export async function streamQwen(input: {
  dir: string;
  text: string;
  speakerId: number;
  voice?: string | undefined;
  style?: string | undefined;
  rate: number;
  env: NodeJS.ProcessEnv;
  worker: Pick<QwenWorker, "render">;
  signal: AbortSignal;
  enqueue: (task: () => Promise<void>) => Promise<void>;
}) {
  input.signal.throwIfAborted();
  const requested = input.voice?.toLowerCase();
  const voice =
    QWEN_TTS_SPEAKERS.find((name) => name.toLowerCase() === requested) ??
    QWEN_TTS_SPEAKERS[input.speakerId] ??
    QWEN_TTS_SPEAKERS[0];
  const output = new PassThrough({ highWaterMark: 32 * 1024 });
  const stopped = new AbortController();
  const signal = AbortSignal.any([input.signal, stopped.signal]);
  output.once("close", () => {
    if (!output.writableFinished) stopped.abort();
  });
  // Keep errors observable across the handoff from the first packet to the HTTP body.
  output.on("error", () => {});
  const first = once(output, "readable", { signal });
  void input
    .enqueue(async () => {
      signal.throwIfAborted();
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(180_000)]);
      await input.worker.render(
        input.dir,
        { text: input.text, voice, style: input.style ?? "", rate: input.rate },
        input.env,
        deadline,
        async (bytes) => {
          deadline.throwIfAborted();
          if (!output.write(bytes)) await once(output, "drain", { signal: deadline });
        },
      );
      output.end();
    })
    .catch((error: Error) => output.destroy(error));
  await first;
  const pcm = Readable.toWeb(output, {
    strategy: { highWaterMark: output.readableHighWaterMark, size: (bytes: Uint8Array) => bytes.byteLength },
  }) as ReadableStream<Uint8Array>;
  return { pcm, voice: `${QWEN_TTS_MODEL_ID}#${voice}` };
}

/** The file-download API still returns a length-prefixed, little-endian PCM WAV. */
export async function qwenWav(pcm: ReadableStream<Uint8Array>): Promise<Buffer> {
  const samples = Buffer.from(await new Response(pcm).arrayBuffer()).swap16();
  const header = Buffer.alloc(44);
  header.write("RIFF");
  header.writeUInt32LE(36 + samples.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(QWEN_PCM_RATE, 24);
  header.writeUInt32LE(QWEN_PCM_RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(samples.length, 40);
  return Buffer.concat([header, samples]);
}
