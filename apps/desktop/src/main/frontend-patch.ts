import { randomInt, randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { RAMULUS_URLS } from "@ramulus/core/official-urls";
import { authenticate, digest, type Envelope, type Identity, unpack, validateIdentity } from "./frontend-archive.ts";
import type { PatchSample } from "./startup-probe.ts";
import { verifyFrontend } from "./verify-frontend.ts";

type Phase = "staged" | "trial" | "active" | "rejected" | "bundled";
interface State {
  receipt: Envelope;
  phase: Phase;
}
export interface FrontendOptions extends Identity {
  key: string;
  home: string;
  entry: string;
  enabled(): boolean;
  request?: typeof fetch;
}

async function readBounded(request: typeof fetch, url: string, max: number) {
  const res = await request(url, {
    signal: AbortSignal.timeout(max > 4096 ? 120000 : 8000),
    redirect: "error",
    credentials: "omit",
    cache: "no-store",
  });
  if (!res.ok || !res.body || Number(res.headers.get("content-length")) > max) throw Error("Frontend unavailable");
  const buffers: Uint8Array[] = [];
  let size = 0;
  for await (const part of res.body) {
    size += part.byteLength;
    if (size > max) throw Error("Oversized frontend");
    buffers.push(part);
  }
  return Buffer.concat(buffers);
}

const mime: Record<string, string> = {
  html: "text/html; charset=utf-8",
  js: "text/javascript",
  mjs: "text/javascript",
  css: "text/css",
  json: "application/json",
  wasm: "application/wasm",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  ico: "image/x-icon",
  avif: "image/avif",
  ttf: "font/ttf",
  woff: "font/woff",
  woff2: "font/woff2",
  otf: "font/otf",
  txt: "text/plain",
  md: "text/plain",
};

/** Serve verified bytes at the existing renderer URL. No writable path becomes a trusted IPC sender. */
export function rendererResponse(
  root: string,
  files: ReadonlyMap<string, Uint8Array>,
  request: Request,
): Response | null {
  const url = new URL(request.url);
  url.search = url.hash = "";
  if (!url.href.startsWith(root)) return null;
  const name = url.href.slice(root.length);
  const bytes = files.get(name);
  if (!bytes || !["GET", "HEAD"].includes(request.method)) return new Response(null, { status: 404 });
  // Response snapshots its input. View just this file's slice of the verified
  // archive instead of copying the payload twice on the main thread.
  const body =
    request.method === "HEAD"
      ? null
      : bytes.buffer instanceof ArrayBuffer
        ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
        : Uint8Array.from(bytes);
  return new Response(body, {
    headers: {
      "content-type": mime[name.split(".").at(-1) ?? ""] ?? "application/octet-stream",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...(name === "index.html"
        ? {
            "content-security-policy":
              "script-src 'self'; object-src 'none'; frame-src 'self' ramulus-sandbox:; base-uri 'none'",
          }
        : {}),
    },
  });
}

export function frontendPatches(options: FrontendOptions) {
  validateIdentity(options);
  const { key, channel, shell, entry, request = fetch } = options;
  const base = `${RAMULUS_URLS.releases}/frontend/v1`;
  const feed = `${base}/desktop/${channel}/${shell}/index.json`;
  const dir = join(options.home, "frontend-v1", channel, shell);
  const statePath = join(dir, "state.json");
  const bundled = (name: string) => readFileSync(join(dirname(entry), name));
  const blob = (hash: string) => join(dir, `${hash}.gz`);
  let busy = false;
  let trial: Envelope | undefined;
  function write(path: string, data: Buffer | string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const temp = join(dir, `${randomUUID()}.tmp`);
    try {
      writeFileSync(temp, data, { flag: "wx", mode: 0o600 });
      renameSync(temp, path);
    } finally {
      rmSync(temp, { force: true });
    }
  }
  function read(): State | undefined {
    try {
      return JSON.parse(readFileSync(statePath, "utf8")) as State;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return undefined;
    }
  }
  function save(receipt: Envelope, phase: Phase) {
    write(statePath, JSON.stringify({ receipt, phase }));
  }
  function bucket() {
    const path = join(dir, "cohort");
    try {
      const n = Number(readFileSync(path, "utf8"));
      if (!Number.isInteger(n) || n < 0 || n >= 100) throw Error("Invalid cohort");
      return n;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const n = randomInt(100);
      write(path, String(n));
      return n;
    }
  }
  async function current() {
    const receipt = JSON.parse((await readBounded(request, feed, 4096)).toString("utf8")) as Envelope;
    const p = authenticate(receipt, key, options);
    if (p.issued > Date.now() || p.expires <= Date.now()) throw Error("Stale frontend release");
    return { receipt, p };
  }
  function collect(keep?: string) {
    for (const name of readdirSync(dir))
      if (/^[a-f0-9]{64}\.gz$/.test(name) && name !== keep) rmSync(join(dir, name), { force: true });
  }
  async function check() {
    if (!key || busy || trial || !options.enabled()) return;
    busy = true;
    try {
      const { p, receipt } = await current();
      const prior = read();
      if (prior && authenticate(prior.receipt, key, options).sequence >= p.sequence) return;
      if (!options.enabled()) return;
      if (!p.digest || bucket() >= p.percent) {
        save(receipt, "bundled");
        collect();
        return;
      }
      const archive = await readBounded(request, `${base}/assets/${p.digest}.gz`, p.bytes);
      // Do the expensive expansion during startup only. Authenticate before publishing the candidate.
      if (archive.length !== p.bytes || digest(archive) !== p.digest) throw Error("Frontend digest mismatch");
      const fresh = await current();
      if (fresh.receipt.payload !== receipt.payload || !options.enabled()) return;
      write(blob(p.digest), archive);
      save(receipt, "staged");
      collect(`${p.digest}.gz`);
    } finally {
      busy = false;
    }
  }
  function select(sample?: PatchSample) {
    if (!key || busy || trial) return;
    const state = read();
    if (!state) return;
    const { phase, receipt } = state;
    const p = authenticate(receipt, key, options);
    if (phase === "trial") {
      save(receipt, "rejected");
      return;
    }
    if (!p.digest || (phase !== "staged" && phase !== "active") || !options.enabled() || bucket() >= p.percent) return;
    if (phase === "staged" && (p.issued > Date.now() || p.expires <= Date.now())) return;
    if (sample) sample.archiveBytes = p.bytes;
    function install(files: ReadonlyMap<string, Uint8Array>) {
      if (sample) {
        sample.verifiedFiles = files.size;
        for (const bytes of files.values()) sample.verifiedBytes += bytes.length;
      }
      if (phase === "staged") {
        save(receipt, "trial");
        trial = receipt;
      }
      const root = new URL(".", pathToFileURL(entry)).href;
      return (req: Request) => rendererResponse(root, files, req);
    }
    return { p, phase, receipt, path: blob(p.digest), install };
  }
  function boot(sample?: PatchSample) {
    const candidate = select(sample);
    if (!candidate) return;
    try {
      return candidate.install(unpack(candidate.p, readFileSync(candidate.path), bundled));
    } catch (error) {
      save(candidate.receipt, "rejected");
      throw error;
    }
  }
  function bootInWorker(signal: AbortSignal, sample?: PatchSample) {
    if (signal.aborted) return;
    const candidate = select(sample);
    if (!candidate) return;
    const { p, path, phase, receipt, install } = candidate;
    busy = true;
    // A worker launch error or shutdown is not evidence of a damaged release.
    // Keep that candidate for a future cold start, without serving any bytes.
    return verifyFrontend({ pointer: p, archive: path, bundled: dirname(entry) }, signal)
      .then((files) => {
        if (signal.aborted || !options.enabled()) return;
        const latest = read();
        if (
          latest?.phase !== phase ||
          latest.receipt.payload !== receipt.payload ||
          latest.receipt.signature !== receipt.signature ||
          bucket() >= p.percent ||
          (phase === "staged" && (p.issued > Date.now() || p.expires <= Date.now()))
        )
          return;
        if (!files) {
          save(receipt, "rejected");
          throw Error("Invalid frontend archive");
        }
        return install(files);
      })
      .finally(() => {
        busy = false;
      });
  }
  function finish(ok: boolean) {
    if (!trial) return;
    const receipt = trial;
    trial = undefined;
    save(receipt, ok ? "active" : "rejected");
  }
  return { check, boot, bootInWorker, finish, testing: () => !!trial };
}
