import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify, stripVTControlCharacters } from "node:util";
import { gzip } from "node:zlib";
import type { MagpieWebRequest, MagpieWebResponse, MagpieWebSession } from "@ramulus/core";

const compress = promisify(gzip);
const MB = 1024 * 1024;
const idleMs = 120_000;
const assetPath = /^(?:[\w.-]+\/)*[\w.-]+\.(?:css|js)(?:\?[\w=&.-]+)?$/;

function resolveAssetPath(value: string, relativeTo = "") {
  if (!relativeTo || !value.startsWith(".")) return value.replace(/^\.\//, "");
  const url = new URL(value, `https://magpie.invalid/${relativeTo}`);
  return url.pathname.slice(1) + url.search;
}

// Optional native modules attach their own stylesheets outside the JS import map.
function* styles(source: string) {
  for (const match of source.matchAll(/\.href\s*=\s*["']([\w./-]+\.css(?:\?[\w=&.-]+)?)["']/g)) {
    const path = resolveAssetPath(match[1] ?? "");
    if (path && assetPath.test(path) && !path.split("/").includes("..")) yield path;
  }
}

function* modules(source: string, relativeTo = "") {
  for (const match of source.matchAll(/\b(?:from|import|export)\s*(["'])(\.\.?\/[\w./-]+\.js(?:\?[\w=&.-]+)?)\1/g)) {
    const path = resolveAssetPath(match[2] ?? "", relativeTo);
    if (path && assetPath.test(path) && !path.split("/").includes("..")) yield path;
  }
}

async function readBytes(response: Response, max: number) {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        await reader.cancel();
        throw new Error("Magpie response too large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, size);
}

// Only accept the first native CLI announcement, never a network or reverse proxy link.
// The CLI may hand us an already running service and exit successfully.
function announcement(child: ChildProcess, signal: AbortSignal): Promise<{ url: URL; owned: boolean }> {
  return new Promise((resolve, reject) => {
    let output = "";
    const fail = () => reject(new Error("Magpie Web unavailable"));
    const data = (chunk: Buffer) => {
      output += chunk.toString();
      if (output.length > 128 * 1024) return fail();
      const line = stripVTControlCharacters(output).match(
        /(?:magpie web on|the magpie (?:service|app) serves this page:)\s+(http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+\/\?k=[\w.~%-]{16,})\s/,
      );
      if (!line?.[1]) return;
      const url = URL.parse(line[1]);
      if (!url?.port) return fail();
      if (url.hostname === "localhost") url.hostname = "127.0.0.1";
      child.stdout?.off("data", data).resume();
      resolve({ url, owned: line[0].startsWith("magpie web on") });
    };
    child.stdout?.on("data", data);
    child.once("error", fail);
    child.once("close", fail);
    signal.addEventListener("abort", fail, { once: true });
  });
}

interface Page {
  origin: string;
  cookie: string;
  secret: string;
}

async function signIn(url: URL, signal: AbortSignal): Promise<Page> {
  const login = await fetch(url, { redirect: "manual", signal });
  await login.body?.cancel();
  const cookie = login.headers.get("set-cookie")?.split(";")[0];
  const secret = url.searchParams.get("k");
  if (!secret || login.status !== 303 || cookie !== `magpie_web_${url.port}=${secret}`) {
    throw new Error("Magpie sign-in failed");
  }
  return { origin: url.origin, cookie, secret };
}

async function resource(page: Page, path: string, signal: AbortSignal, max: number, request?: MagpieWebRequest) {
  const url = new URL(`/${path}`, page.origin);
  if (url.origin !== page.origin || url.searchParams.has("k")) throw new Error("Invalid resource");
  const response = await fetch(url, {
    method: request?.method ?? "GET",
    redirect: "error",
    signal,
    headers: {
      cookie: page.cookie,
      origin: page.origin,
      // This hop stays on loopback. Compress the bundle once, not every
      // individual script before immediately decoding it on the Host.
      "accept-encoding": "identity",
      "content-type": "application/json",
      ...(request?.had && { "x-magpie-had": request.had }),
    },
    ...(request?.body !== undefined && { body: request.body }),
  });
  const bytes = await readBytes(response, max);
  if (bytes.includes(page.secret) || (!request && !response.ok)) throw new Error("Invalid Magpie response");
  return { bytes, response };
}

// Magpie lists its lazy modules in its Web import map. Ship the page's eager scripts and
// styles in one compressed transfer, then let the opaque frame fetch lazy modules through
// this same authenticated session. boot.js contains the current preferences and is fetched
// fresh on each open.
async function bundle(page: Page, signal: AbortSignal) {
  const html = (await resource(page, "", signal, MB)).bytes.toString();
  const map = html.match(/<script type="importmap">([^<]+)<\/script>/)?.[1];
  if (!map || !html.includes("boot.js")) throw new Error("Unsupported Magpie page");
  const paths = new Map<string, string>();
  const eager = new Set<string>();
  const queue: string[] = [];
  function include(value: unknown, eagerLoad = false) {
    if (typeof value !== "string") throw new Error("Invalid asset");
    const path = resolveAssetPath(value);
    const name = path.split("?")[0] ?? "";
    if (!assetPath.test(path) || name.split("/").includes("..")) throw new Error("Invalid asset path");
    if (name === "boot.js") return;
    if (!paths.has(name)) {
      if (paths.size >= 768) throw new Error("Too many Magpie assets");
      paths.set(name, path);
    }
    if (eagerLoad && !eager.has(name)) {
      eager.add(name);
      queue.push(name);
    }
  }
  // The actual page selects one language (e.g. i18n.js?v=...&l=en).
  // The import map also lists the much larger all-language variant.
  // Magpie marks page-specific plugins with rel/type="late". Keep those
  // entries in the manifest, but leave their first fetch to Magpie's own
  // lateparts loader after the first screen is visible.
  for (const match of html.matchAll(/<(script|link)\b[^>]*?(?:src|href)="([^"]+\.(?:css|js)(?:\?[^"]+)?)"[^>]*>/g)) {
    const tag = match[0] ?? "";
    const late = /\btype\s*=\s*["']late["']|\brel\s*=\s*["']late["']/i.test(tag);
    include(match[2], !late);
  }
  for (const value of Object.values(JSON.parse(map).imports)) include(value);
  if (!paths.has("app.js")) throw new Error("Unsupported Magpie assets");
  const files: Record<string, string> = Object.create(null);
  // A shared Set iterator stays exhausted if another worker hits the end
  // while an in-flight script is still discovering static dependencies.
  let size = 0;
  const load = async () => {
    for (;;) {
      const name = queue.pop();
      if (name === undefined) return;
      const path = paths.get(name);
      if (!path) throw new Error("Missing Magpie asset path");
      const { bytes } = await resource(page, path, signal, 8 * MB);
      size += bytes.length;
      if (size > 32 * MB) throw new Error("Magpie assets too large");
      files[name] = bytes.toString();
      if (name.endsWith(".js")) {
        for (const style of styles(files[name])) include(style);
        for (const module of modules(files[name], name)) include(module, true);
      }
    }
  };
  await Promise.all(Array.from({ length: 8 }, load));
  const payload = JSON.stringify({ html, files, assets: Object.fromEntries(paths) });
  return {
    payload: (await compress(payload, { level: 1 })).toString("base64"),
    assets: new Set(paths.values()),
  };
}

interface Instance {
  id: string;
  page: Page;
  bundle: string;
  assets: Set<string>;
}

/** One private loopback Web process per Host. Its key and cookie never cross the SDK boundary. */
export class MagpieWeb {
  #active: Promise<Instance> | undefined;
  #child: ChildProcess | undefined;
  #timer: NodeJS.Timeout | undefined;
  #stop = new AbortController();
  #closed = false;

  shutdown() {
    this.#closed = true;
    this.close();
  }

  #touch() {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.close(), idleMs);
    this.#timer.unref();
  }

  async #start(file: string, env: NodeJS.ProcessEnv) {
    const signal = AbortSignal.any([this.#stop.signal, AbortSignal.timeout(30_000)]);
    const child = spawn(file, ["web", "--addr", "127.0.0.1:0", "--no-open"], {
      env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    this.#child = child;
    const { url, owned } = await announcement(child, signal);
    // A launcher exits normally after handing off to the user's app. Only a
    // Web process we own invalidates its session when the process exits.
    if (owned) {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error("Magpie Web exited");
      child.once("exit", () => {
        if (this.#child === child) this.close();
      });
    }
    const page = await signIn(url, signal);
    const bundled = await bundle(page, signal);
    signal.throwIfAborted();
    return { id: randomUUID(), page, bundle: bundled.payload, assets: bundled.assets };
  }

  async open(file: string, env: NodeJS.ProcessEnv): Promise<MagpieWebSession> {
    if (this.#closed) throw new Error("Host stopped");
    this.#touch();
    this.#active ??= this.#start(file, env);
    const active = this.#active;
    try {
      const { id, page, bundle } = await active;
      const signal = AbortSignal.any([this.#stop.signal, AbortSignal.timeout(8000)]);
      const boot = (await resource(page, "boot.js", signal, 512 * 1024)).bytes.toString();
      if (!boot.includes("bootPrefs")) throw new Error("Invalid Magpie Web page");
      return { id, bundle, boot };
    } catch {
      if (active === this.#active) this.close();
      throw new Error("Magpie Web unavailable");
    }
  }

  async request(input: MagpieWebRequest, signal: AbortSignal): Promise<MagpieWebResponse | null> {
    const instance = await this.#active;
    if (!instance || instance.id !== input.id) return null;
    if (input.asset && !instance.assets.has(input.path)) {
      throw new Error("Invalid Magpie asset");
    }
    this.#touch();
    const { response, bytes } = await resource(
      instance.page,
      input.path,
      AbortSignal.any([signal, this.#stop.signal, AbortSignal.timeout(115_000)]),
      input.asset ? 8 * MB : 16 * MB,
      input,
    );
    if (input.asset && response.ok && input.path.split("?")[0]?.endsWith(".js")) {
      const source = bytes.toString();
      for (const dependencies of [styles(source), modules(source, input.path)]) {
        for (const dependency of dependencies) {
          if (instance.assets.size >= 768) break;
          instance.assets.add(dependency);
        }
      }
    }
    const headers: Record<string, string> = {};
    for (const key of ["content-type", "x-magpie-had", "x-magpie-same", "x-magpie-reading", "x-magpie-tag"]) {
      const value = response.headers.get(key);
      if (value && !value.includes(instance.page.secret)) headers[key] = value;
    }
    return { status: response.status, headers, base64: bytes.toString("base64") };
  }

  close() {
    clearTimeout(this.#timer);
    this.#stop.abort();
    this.#stop = new AbortController();
    this.#active = undefined;
    const child = this.#child;
    this.#child = undefined;
    if (child?.exitCode === null && child.signalCode === null) child.kill();
  }
}
