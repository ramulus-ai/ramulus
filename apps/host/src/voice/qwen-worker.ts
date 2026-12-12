// A Host owns one serialized MLX worker. The stdio protocol keeps model weights warm between paragraphs.
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";

const IDLE_MS = 60_000;

// Embedded so the bundled Host and the source entry point ship the same runner.
const runner = `
import base64, json, os, sys
reply = os.fdopen(os.dup(sys.stdout.fileno()), "w", buffering=1)
os.dup2(sys.stderr.fileno(), sys.stdout.fileno())
import numpy as np
from mlx_audio.tts.utils import load_model

model = load_model(sys.argv[1])
def emit(samples):
    if not np.isfinite(samples).all():
        raise ValueError("Qwen produced invalid samples")
    if samples.size:
        pcm = (np.clip(samples, -1, 1) * 32767).astype(">i2").tobytes()
        print(json.dumps({"pcm": base64.b64encode(pcm).decode("ascii")}), file=reply)

for line in sys.stdin:
    try:
        data = json.loads(line)
        parts = model.generate_custom_voice(text=data["text"], speaker=data["voice"], language="auto", instruct=data["style"] or None, stream=True, streaming_interval=0.32)
        tempo = None
        if data["rate"] != 1:
            from audiotsm import wsola
            from audiotsm.io.array import ArrayReader, ArrayWriter
            tempo = wsola(1, speed=data["rate"])
        for part in parts:
            if part.sample_rate != 24000:
                raise ValueError("Unexpected Qwen sample rate")
            samples = np.asarray(part.audio, dtype=np.float32).reshape(-1)
            if tempo:
                writer = ArrayWriter(1)
                tempo.run(ArrayReader(samples.reshape(1, -1)), writer, flush=False)
                samples = writer.data[0]
            emit(samples)
        if tempo:
            writer = ArrayWriter(1)
            tempo.run(ArrayReader(np.empty((1, 0), dtype=np.float32)), writer)
            emit(writer.data[0])
        print(json.dumps({"ok": True}), file=reply)
    except Exception as error:
        print(json.dumps({"error": str(error)}), file=reply)
`;

interface WorkerSession {
  child: ChildProcessWithoutNullStreams;
  replies: AsyncIterator<string>;
  closed: Promise<void>;
  diagnostic: string;
}

export interface QwenUtterance {
  text: string;
  voice: string;
  rate: number;
  style: string;
}

export class QwenWorker {
  #session: WorkerSession | null = null;
  #idle: ReturnType<typeof setTimeout> | undefined;
  #keepWarm = false;
  #rendering = false;

  #start(dir: string, env: NodeJS.ProcessEnv): WorkerSession {
    const child = spawn(join(dir, "runtime", "bin", "python"), ["-I", "-u", "-c", runner, join(dir, "weights")], {
      stdio: "pipe",
      env: {
        ...env,
        HF_HUB_OFFLINE: "1",
        TRANSFORMERS_OFFLINE: "1",
        HF_HOME: join(dir, "cache"),
        TOKENIZERS_PARALLELISM: "false",
      },
    });
    const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
    const session = { child, replies, closed, diagnostic: "" };
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      session.diagnostic = (session.diagnostic + chunk).slice(-1500);
    });
    child.on("error", (error) => {
      session.diagnostic = error.message;
    });
    // A write callback handles the failed request. Node also emits EPIPE on the stream.
    child.stdin.on("error", (error) => {
      session.diagnostic = error.message;
    });
    this.#session = session;
    void closed.then(() => {
      if (this.#session === session) this.#session = null;
    });
    return session;
  }

  #releaseWhenIdle() {
    clearTimeout(this.#idle);
    if (this.#keepWarm) return;
    this.#idle = setTimeout(() => {
      void this.close();
    }, IDLE_MS);
    this.#idle.unref();
  }

  setKeepWarm(value: boolean): void {
    if (this.#keepWarm === value) return;
    this.#keepWarm = value;
    if (this.#session && !this.#rendering) this.#releaseWhenIdle();
  }

  prepare(dir: string, env: NodeJS.ProcessEnv): void {
    if (this.#session) return;
    this.#start(dir, env);
    this.#releaseWhenIdle();
  }

  async render(
    dir: string,
    request: QwenUtterance,
    env: NodeJS.ProcessEnv,
    signal: AbortSignal,
    onPcm: (bytes: Uint8Array) => Promise<void>,
  ): Promise<void> {
    signal.throwIfAborted();
    clearTimeout(this.#idle);
    const session = this.#session ?? this.#start(dir, env);
    this.#rendering = true;
    const terminate = () => session.child.kill("SIGKILL");
    signal.addEventListener("abort", terminate, { once: true });
    try {
      await new Promise<void>((resolve, reject) =>
        session.child.stdin.write(`${JSON.stringify(request)}\n`, (err) => (err ? reject(err) : resolve())),
      );
      let emitted = false;
      while (true) {
        const line = await session.replies.next();
        signal.throwIfAborted();
        if (line.done) throw new Error(session.diagnostic.trim().split("\n").at(-1) || "The Qwen worker exited.");
        const reply = JSON.parse(line.value);
        if (reply.ok === true) break;
        if (typeof reply.pcm !== "string") throw new Error(reply.error || "Qwen synthesis failed");
        await onPcm(Buffer.from(reply.pcm, "base64"));
        emitted = true;
      }
      if (!emitted) throw new Error("Qwen returned empty audio");
      this.#releaseWhenIdle();
    } catch (error) {
      await this.close();
      throw error;
    } finally {
      this.#rendering = false;
      signal.removeEventListener("abort", terminate);
    }
  }

  async close(): Promise<void> {
    clearTimeout(this.#idle);
    const session = this.#session;
    this.#session = null;
    if (session) {
      try {
        session.child.kill("SIGKILL");
      } catch {
        // already exited
      }
      let timer: ReturnType<typeof setTimeout> | null = null;
      await Promise.race([
        session.closed,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 3_000);
          timer.unref?.();
        }),
      ]);
      if (timer) clearTimeout(timer);
    }
  }
}
