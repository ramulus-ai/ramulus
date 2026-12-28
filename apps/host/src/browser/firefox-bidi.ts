import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { lstatSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { BrowserAppearanceOverride } from "@ramulus/core";
import { zipSync } from "fflate";
import { firefoxEnv } from "./executable.ts";

type Result = Record<string, unknown>;
type Reply = { resolve: (value: Result) => void; reject: (error: Error) => void };
type EventHandler = (method: string, params: Result) => void;

// A temporary, script-free theme changes Firefox's actual media queries, including
// those evaluated before the first script on the next navigation.
function contentTheme(scheme: "dark" | "light") {
  const manifest = {
    manifest_version: 2,
    name: `Ramulus ${scheme}`,
    version: "1.0",
    browser_specific_settings: { gecko: { id: `ramulus-${scheme}@ramulus.invalid` } },
    theme: { properties: { color_scheme: "system", content_color_scheme: scheme } },
  };
  const zip = zipSync({ "manifest.json": Buffer.from(JSON.stringify(manifest)) }, { level: 0 });
  return { type: "base64", value: Buffer.from(zip).toString("base64") };
}

export function privateDirectory(path: string): string {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
    throw new Error("Firefox requires a private, user-owned directory");
  }
  return path;
}

function prepareProfile(path: string) {
  privateDirectory(path);
  const prefs = {
    "dom.ipc.processCount": 2,
    "gfx.webrender.software": true,
    "browser.shell.checkDefaultBrowser": false,
    "browser.sessionstore.resume_from_crash": false,
    "browser.startup.page": 0,
    "browser.newtabpage.enabled": false,
    "browser.download.dir": privateDirectory(join(path, "downloads")),
    "browser.download.folderList": 2,
    "browser.download.useDownloadDir": true,
  };
  const temp = join(path, `user.js.${process.pid}`);
  const text = Object.entries(prefs).map(([key, value]) => `user_pref("${key}", ${JSON.stringify(value)});`);
  writeFileSync(temp, text.join("\n"), { flag: "wx", mode: 0o600 });
  renameSync(temp, join(path, "user.js"));
}

export class FirefoxConnection {
  private readonly child: ChildProcess;
  private readonly exited: Promise<void>;
  private readonly pending = new Map<number, Reply>();
  private socket?: WebSocket;
  private sequence = 0;
  private closing?: Promise<void>;
  private theme: { extension: string; scheme: "dark" | "light" } | undefined;
  onEvent?: EventHandler;
  onDisconnect?: () => void;

  private constructor(executable: string, profile: string) {
    prepareProfile(profile);
    this.child = spawn(
      executable,
      ["--no-remote", "--headless", "--profile", profile, "--remote-debugging-port", "0", "about:blank"],
      { env: firefoxEnv(process.env), stdio: ["ignore", "ignore", "pipe"] },
    );
    this.exited = new Promise((resolve) => {
      this.child.once("error", () => resolve());
      this.child.once("exit", () => resolve());
    });
    void this.exited.then(() => this.disconnect());
  }

  static async launch(executable: string, profile: string, signal: AbortSignal): Promise<FirefoxConnection> {
    signal.throwIfAborted();
    const connection = new FirefoxConnection(executable, profile);
    try {
      await connection.connect(AbortSignal.any([signal, AbortSignal.timeout(18_000)]));
      return connection;
    } catch (error) {
      await connection.close();
      throw error;
    }
  }

  private async connect(signal: AbortSignal) {
    const stderr = this.child.stderr;
    if (!stderr) throw new Error("Firefox startup channel unavailable");
    let tail = "";
    const endpoint = await new Promise<string>((resolve, reject) => {
      const onData = (chunk: Buffer) => {
        tail = (tail + chunk.toString()).slice(-8192);
        const match = /WebDriver BiDi listening on (ws:\/\/127\.0\.0\.1:\d{1,5})\s/.exec(tail);
        if (match?.[1]) {
          cleanup();
          resolve(match[1]);
        }
      };
      const fail = () => {
        cleanup();
        reject(new Error("Firefox did not start its loopback WebDriver BiDi endpoint"));
      };
      const cleanup = () => {
        signal.removeEventListener("abort", fail);
        stderr.off("data", onData);
        stderr.resume();
      };
      stderr.on("data", onData);
      signal.addEventListener("abort", fail, { once: true });
      void this.exited.then(fail);
    });
    const socket = new WebSocket(`${endpoint}/session`);
    this.socket = socket;
    socket.onmessage = ({ data }) => {
      try {
        const message = JSON.parse(String(data));
        if (message.type === "event") return this.onEvent?.(message.method, message.params);
        const reply = this.pending.get(message.id);
        if (!reply) return;
        if (message.error) reply.reject(new Error(`Firefox WebDriver: ${message.error}`));
        else reply.resolve(message.result);
      } catch {
        this.disconnect();
      }
    };
    socket.onclose = socket.onerror = () => this.disconnect();
    await Promise.race([
      once(socket, "open", { signal }),
      once(socket, "close", { signal }).then(() => {
        throw new Error("Firefox disconnected");
      }),
    ]);
    await this.call("session.new", { capabilities: { alwaysMatch: {} } }, signal);
    await this.call(
      "session.subscribe",
      {
        events: [
          "log.entryAdded",
          "network.beforeRequestSent",
          "network.responseCompleted",
          "network.fetchError",
          "browsingContext.contextDestroyed",
        ],
      },
      signal,
    );
  }

  get connected() {
    return this.socket?.readyState === WebSocket.OPEN && !this.closing;
  }

  get appearance(): BrowserAppearanceOverride {
    return this.theme?.scheme ?? "system";
  }

  async setAppearance(scheme: BrowserAppearanceOverride, context: string) {
    if (scheme === this.appearance) return;
    const deadline = AbortSignal.timeout(5000);
    const read = async () => {
      const { result } = await this.call<{ result?: { value?: boolean } }>(
        "script.evaluate",
        {
          expression: `matchMedia("(prefers-color-scheme: dark)").matches`,
          target: { context, sandbox: "ramulus-appearance" },
          awaitPromise: false,
        },
        deadline,
      );
      if (typeof result?.value !== "boolean") throw new Error("Firefox color scheme unavailable");
      return result.value;
    };
    if (this.theme) {
      await this.call("webExtension.uninstall", { extension: this.theme.extension }, deadline);
      this.theme = undefined;
    }
    if (scheme === "system") {
      // Flush the content process after Firefox has restored the system theme.
      await read();
      return;
    }
    if (scheme !== "dark" && scheme !== "light") throw new Error("Invalid appearance");
    const { extension } = await this.call<{ extension: string }>(
      "webExtension.install",
      { extensionData: contentTheme(scheme) },
      deadline,
    );
    this.theme = { extension, scheme };
    while ((await read()) !== (scheme === "dark")) await delay(40, undefined, { signal: deadline });
  }

  async call<T = Result>(method: string, params: Result, signal?: AbortSignal): Promise<T> {
    const ws = this.socket;
    if (ws?.readyState !== WebSocket.OPEN) throw new Error("Firefox disconnected");
    const timeout = AbortSignal.timeout(25_000);
    const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
    deadline.throwIfAborted();
    const id = ++this.sequence;
    const abort = () => this.pending.get(id)?.reject(deadline.reason);
    try {
      return (await new Promise<Result>((resolve, reject) => {
        this.pending.set(id, { resolve, reject });
        deadline.addEventListener("abort", abort, { once: true });
        ws.send(JSON.stringify({ id, method, params }));
      })) as T;
    } finally {
      deadline.removeEventListener("abort", abort);
      this.pending.delete(id);
    }
  }

  private disconnect() {
    for (const pending of this.pending.values()) pending.reject(new Error("Firefox disconnected"));
    this.pending.clear();
    if (this.closing) return;
    this.onDisconnect?.();
    void this.close();
  }

  close(): Promise<void> {
    this.closing ??= this.stop();
    return this.closing;
  }

  private async stop() {
    if (this.connected) await this.call("browser.close", {}, AbortSignal.timeout(750)).catch(() => {});
    this.socket?.close();
    for (const signal of ["SIGTERM", "SIGKILL"] as const) {
      if (await Promise.race([this.exited.then(() => true), delay(1200, false, { ref: false })])) return;
      this.child.kill(signal);
    }
    await this.exited;
  }
}
