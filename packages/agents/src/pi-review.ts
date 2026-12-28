// Ephemeral Pi RPC adapter for one human-approved review. This entry is
// independent of normal user sessions, their profiles and their extensions.
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, mkdtemp, open, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import { resolveAgentLaunch } from "./internal/process.ts";

type Launch = (opts: { root: string; profile: string; port: number; args: string[] }) => {
  executable: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
};
type Turn = {
  content: string;
  signal: AbortSignal;
  complete: () => Promise<string>;
};
export interface PiReview {
  version: string;
  revision: string;
  run: (turn: Turn) => Promise<string>;
}

function unavailable(): never {
  throw Error("pi_review_unavailable");
}

async function readFileBounded(file: string, max: number) {
  const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = await fd.stat();
    if (!st.isFile() || st.size > max) unavailable();
    const data = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await fd.read(data, offset, data.length - offset, offset);
      if (!bytesRead) unavailable();
      offset += bytesRead;
    }
    return data;
  } finally {
    await fd.close();
  }
}

// Only accept the self-contained upstream JS bundle. Never execute a
// user-supplied shell wrapper or look for code in an active workspace.
async function installedRoot(env: NodeJS.ProcessEnv) {
  const launch = await resolveAgentLaunch("pi", "pi", { env });
  if (!launch) unavailable();
  let binary = await realpath(launch.binary);
  if (basename(binary) === "pi" && basename(dirname(binary)) === "bin") {
    const install = join(dirname(dirname(binary)), "install");
    const version = (await readFileBounded(join(install, "current-version"), 64)).toString().trim();
    if (!/^\d+\.\d+\.\d+$/.test(version)) unavailable();
    binary = await realpath(join(install, "releases", version, "node_modules", ".bin", "pi"));
  }
  if (!binary.endsWith("/dist/bundle/cli.js")) unavailable();
  return dirname(dirname(dirname(binary)));
}

// Bind an approval to the exact bundle contents. Run a checked private copy
// so a package manager update during a turn cannot replace a lazy chunk.
async function snapshot(source: string, signal: AbortSignal, root?: string) {
  const bundle = join(source, "dist/bundle");
  const chunks = join(bundle, "chunks");
  if ((await realpath(chunks)) !== chunks) unavailable();
  const pkg = await readFileBounded(join(source, "package.json"), 65536);
  const manifest = z
    .object({
      name: z.literal("@earendil-works/pi-coding-agent"),
      version: z
        .string()
        .max(32)
        .regex(/^\d+\.\d+\.\d+$/),
      type: z.literal("module"),
      bin: z.object({ pi: z.literal("dist/bundle/cli.js") }),
    })
    .parse(JSON.parse(pkg.toString()));
  const names = [
    ...(await readdir(bundle)).filter((n) => n !== "chunks"),
    ...(await readdir(chunks)).map((n) => `chunks/${n}`),
  ].sort();
  if (names.length > 192 || !names.includes("cli.js")) unavailable();
  const hash = createHash("sha256").update(pkg);
  if (root) {
    await mkdir(join(root, "dist/bundle/chunks"), { recursive: true, mode: 0o700 });
    await writeFile(join(root, "package.json"), pkg, { flag: "wx", mode: 0o400 });
  }
  let bytes = 0;
  for (const name of names) {
    signal.throwIfAborted();
    if (!/^(?:chunks\/)?[a-zA-Z0-9_.-]+\.js$/.test(name)) unavailable();
    const sourceFile = await readFileBounded(join(bundle, name), 32 * 1024 * 1024 - bytes);
    bytes += sourceFile.length;
    hash.update(JSON.stringify([name, sourceFile.length])).update(sourceFile);
    if (root) await writeFile(join(root, "dist/bundle", name), sourceFile, { flag: "wx", mode: 0o400 });
  }
  return { version: manifest.version, revision: hash.digest("hex") };
}

// Pi's supplied provider must request precisely this one turn. In particular
// neither a continuation nor an extra tool or message may reach the broker.
function parseTurn(body: unknown, role: string, content: string) {
  const system = z
    .string()
    .refine(
      (text) =>
        text === role ||
        text ===
          role +
            "\n\n<model>\nYou are powered by the model Review (id: review, provider: ramulus).\n</model>\n\n<cwd>\n/\n</cwd>",
    );
  return z
    .strictObject({
      model: z.literal("review"),
      stream: z.literal(true),
      store: z.literal(false),
      max_completion_tokens: z.literal(1024),
      stream_options: z.strictObject({ include_usage: z.literal(true) }),
      messages: z.tuple([
        z.strictObject({ role: z.literal("system"), content: system }),
        z.strictObject({
          role: z.literal("user"),
          content: z.tuple([z.strictObject({ type: z.literal("text"), text: z.literal(content) })]),
        }),
      ]),
    })
    .safeParse(body).success;
}

async function review(source: string, revision: string, role: string, launch: Launch, turn: Turn) {
  const finished = new AbortController();
  const signal = AbortSignal.any([turn.signal, finished.signal, AbortSignal.timeout(60000)]);
  signal.throwIfAborted();
  if (Buffer.byteLength(turn.content) > 8192 || !turn.content.startsWith("{")) unavailable();
  const dir = await mkdtemp(join(await realpath(tmpdir()), "pi-review-"));
  const profile = join(dir, "profile"),
    root = join(dir, "runtime");
  const key = randomBytes(32).toString("hex");
  let answer: string | undefined,
    claimed = false;
  const server = createServer({ maxHeaderSize: 4096, requestTimeout: 5000 }, async (req, res) => {
    res.on("error", () => {});
    try {
      if (
        claimed ||
        req.method !== "POST" ||
        req.url !== "/v1/chat/completions" ||
        req.headers.authorization !== `Bearer ${key}` ||
        !req.headers["content-type"]?.startsWith("application/json")
      )
        unavailable();
      claimed = true;
      const bits: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 32768) unavailable();
        bits.push(chunk);
      }
      if (
        !parseTurn(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(Buffer.concat(bits))), role, turn.content)
      )
        unavailable();
      signal.throwIfAborted();
      answer = await turn.complete();
      signal.throwIfAborted();
      if (!answer.trim() || Buffer.byteLength(answer) > 16384) unavailable();
      res.writeHead(200, { "Content-Type": "text/event-stream", Connection: "close" });
      for (const [index, delta] of [{ role: "assistant", content: answer }, {}].entries()) {
        const event = {
          id: "review",
          object: "chat.completion.chunk",
          created: 1,
          model: "review",
          choices: [{ index: 0, delta, finish_reason: index ? "stop" : null }],
        };
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      }
      res.end("data: [DONE]\n\n");
    } catch {
      if (!res.headersSent) res.writeHead(400);
      res.end();
    }
  });
  server.maxConnections = 2;
  try {
    if ((await snapshot(source, signal, root)).revision !== revision) unavailable();
    await mkdir(profile, { mode: 0o700 });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") unavailable();
    const { port } = addr;
    const provider = {
      baseUrl: `http://127.0.0.1:${port}/v1`,
      api: "openai-completions",
      apiKey: key,
      models: [
        { id: "review", name: "Review", reasoning: false, input: ["text"], contextWindow: 30000, maxTokens: 1024 },
      ],
    };
    await writeFile(join(profile, "models.json"), JSON.stringify({ providers: { ramulus: provider } }), {
      mode: 0o600,
      flag: "wx",
    });
    const { executable, args, cwd, env } = launch({
      root,
      profile,
      port,
      args: [
        join(root, "dist/bundle/cli.js"),
        "--mode",
        "rpc",
        "--offline",
        "--no-session",
        "--no-tools",
        "--no-mcp",
        "--no-context-files",
        "--no-prompt-templates",
        "--no-themes",
        "--no-skills",
        "--no-extensions",
        "--system-prompt",
        role,
        "--provider",
        "ramulus",
        "--model",
        "review",
        "--thinking",
        "off",
      ],
    });
    signal.throwIfAborted();
    const proc = spawn(executable, args, {
      cwd,
      env: {
        ...env,
        HOME: profile,
        PI_CODING_AGENT_DIR: profile,
        TMPDIR: profile,
        PI_OFFLINE: "1",
        NODE_DISABLE_COMPILE_CACHE: "1",
      },
      stdio: ["pipe", "pipe", "ignore"],
      signal,
      killSignal: "SIGKILL",
    });
    const closed = new Promise<boolean>((resolve) => {
      let failed = false;
      proc.on("error", () => {
        failed = true;
      });
      proc.once("close", (code) => resolve(!failed && code === 0));
    });
    proc.stdin.on("error", () => {});
    const lines = createInterface({ input: proc.stdout, crlfDelay: Infinity });
    let total = 0,
      accepted = false,
      ended = false,
      settled = false;
    proc.stdout.on("data", (b: Buffer) => {
      total += b.length;
      if (total > 512 * 1024) proc.kill("SIGKILL");
    });
    try {
      proc.stdin.write(`${JSON.stringify({ id: "review", type: "prompt", message: turn.content })}\n`);
      for await (const line of lines) {
        const event = JSON.parse(line);
        if (event.type === "response") {
          if (
            accepted ||
            event.id !== "review" ||
            event.command !== "prompt" ||
            !event.success ||
            event.data?.disposition !== "started"
          )
            unavailable();
          accepted = true;
        } else if (event.type === "agent_end") {
          const last = event.messages?.at(-1);
          if (
            ended ||
            !answer ||
            last?.role !== "assistant" ||
            last.stopReason !== "stop" ||
            last.content?.length !== 1 ||
            last.content[0]?.type !== "text" ||
            last.content[0].text !== answer
          )
            unavailable();
          ended = true;
        } else if (event.type === "agent_settled") {
          if (!ended || event.aborted || settled) unavailable();
          settled = true;
          proc.stdin.end();
        } else if (
          !["message_start", "message_update", "message_end", "agent_start", "turn_start", "turn_end"].includes(
            event.type,
          )
        )
          unavailable();
      }
      if (!(await closed) || !accepted || !settled || !answer || total > 512 * 1024) unavailable();
      signal.throwIfAborted();
      return answer;
    } finally {
      lines.close();
      if (proc.exitCode === null) proc.kill("SIGKILL");
      await closed;
    }
  } finally {
    finished.abort();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true, maxRetries: 2 });
  }
}

// Probe a synthetic turn, with no account, directory or real provider supplied.
export async function qualifyPiReview(
  launch: Launch,
  role: string,
  signal: AbortSignal,
  env: NodeJS.ProcessEnv = process.env,
): Promise<PiReview | undefined> {
  try {
    if (process.platform !== "darwin" || process.versions.electron) return;
    const source = await installedRoot(env);
    const identity = await snapshot(source, signal);
    const run = async (turn: Turn) => {
      turn.signal.throwIfAborted();
      if ((await installedRoot(env)) !== source) unavailable();
      return review(source, identity.revision, role, launch, turn);
    };
    let calls = 0;
    const answer = await run({
      signal,
      content: JSON.stringify({ instruction: "Check this expression.", diff: "+1 + 2" }),
      complete: async () => {
        calls++;
        return "3";
      },
    });
    if (calls === 1 && answer === "3") return { ...identity, run };
  } catch {
    // An unsupported distribution or RPC contract cannot opt into delegation.
  }
  return;
}
