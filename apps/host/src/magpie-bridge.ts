import { type ChildProcess, execFile, type SpawnOptions, spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { isAbsolute, join } from "node:path";
import { promisify, stripVTControlCharacters } from "node:util";
import {
  isLoopbackHostname,
  type MagpieHandoffRequest,
  type MagpieHandoffResult,
  type MagpieObservation,
  magpieOrigin,
} from "@ramulus/core";
import { MagpieWeb } from "./magpie-web.ts";
import { resolveExecutablesOnPath } from "./runtime/manager.ts";
import { stripHostInternalChildEnv } from "./util/child-env.ts";

const run = promisify(execFile);
type Sync = MagpieObservation["sync"];
const unknownSync: Sync = { state: "unknown", provider: null };
const unknown: MagpieObservation = {
  state: "unknown",
  version: null,
  endpoint: null,
  sync: unknownSync,
  canOpen: false,
};

export interface MagpieBridgeOptions {
  env?: () => NodeJS.ProcessEnv;
  resolve?: (env: NodeJS.ProcessEnv) => string | undefined;
  timeoutMs?: number;
  launch?: (file: string, args: string[], options: SpawnOptions) => ChildProcess;
}

function findMagpie(env: NodeJS.ProcessEnv): string | undefined {
  const binary = resolveExecutablesOnPath("magpie", env).find(
    (file) => isAbsolute(file) && (process.platform !== "win32" || file.toLowerCase().endsWith(".exe")),
  );
  if (binary) return binary;
  const fallback =
    process.platform === "darwin"
      ? "/Applications/magpie.app/Contents/MacOS/magpie"
      : process.platform === "win32" && env.LOCALAPPDATA
        ? join(env.LOCALAPPDATA, "magpie", "magpie.exe")
        : undefined;
  if (!fallback || !isAbsolute(fallback)) return;
  try {
    accessSync(fallback, constants.X_OK);
    return fallback;
  } catch {
    return;
  }
}

// Preserve native address and opt-out settings without passing provider keys, Host tokens or update hooks.
function childEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { NO_COLOR: "1" };
  for (const [key, value] of Object.entries(stripHostInternalChildEnv(source))) {
    if (
      /^(?:HOME|USER|LOGNAME|USERPROFILE|APPDATA|LOCALAPPDATA|PATH|PATHEXT|SYSTEMROOT|WINDIR|TEMP|TMP|TMPDIR|LANG|LC_ALL|DISPLAY|WAYLAND_DISPLAY|XAUTHORITY|DBUS_SESSION_BUS_ADDRESS|XDG_(?:RUNTIME|CONFIG|DATA|CACHE)_HOME|XDG_RUNTIME_DIR|MAGPIE_(?:ADDR|NO_ACCOUNTS|NO_KEYCHAIN|NO_INSTALL|NO_SHORTCUT))$/i.test(
        key,
      )
    ) {
      env[key] = value;
    }
  }
  return env;
}

function hasDesktop(env: NodeJS.ProcessEnv): boolean {
  return process.platform === "darwin" || process.platform === "win32" || Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
}

// All provider-specific "show" commands use Magpie's syncShow, which reports the single active backend.
// Never project the storage location, account, backup path, error details or follow-up instructions.
export function parseMagpieSync(output: string): Sync {
  const [first, ...lines] = stripVTControlCharacters(output).trim().split(/\r?\n/);
  if (first === "WebDAV sync is off") return { state: "off", provider: null };
  const match = /^(WebDAV|S3|GitHub|Azure Blob|Google Drive) sync\s+\S/.exec(first ?? "");
  if (!match) return unknownSync;
  const has = (pattern: RegExp) => lines.some((line) => pattern.test(line.trimStart()));
  const mode = has(/^Syncs only when asked: magpie /)
    ? { automatic: false }
    : has(/^(?:Syncs by itself every |No gateway runs here: nothing syncs by itself until one does )/)
      ? { automatic: true }
      : {};
  const details = { provider: match[1] as Sync["provider"], ...mode };
  if (has(/^couldn't (?:sync(?: [^:]+)?|share usage):/)) return { state: "failed", ...details };
  if (
    has(
      /^(?:Replaced here by newer ones from another computer|Replaced on the server by this computer's newer ones|This computer follows the server, so what was changed here is replaced by the server's):/,
    )
  ) {
    return { state: "conflict", ...details };
  }
  if (has(/^✓ synced\s/)) return { state: "synced", ...details };
  if (has(/^not synced yet\s*$/)) return { state: "configured", ...details };
  return unknownSync;
}

type Background = NonNullable<MagpieObservation["background"]>;

// Native status can include a management URL, file paths and arbitrary diagnostic
// text. Project only documented states. Never forward stdout, stderr or exceptions.
export function parseMagpieService(output: string): Background["service"] {
  const lines = stripVTControlCharacters(output).trim().split(/\r?\n/);
  const first = lines[0] ?? "";
  if (first === "the magpie service isn't installed · magpie daemon install") return "absent";
  if (/^○ the magpie service is not running(?: · pid \d+)?$/.test(first)) return "stopped";
  if (!/^● the magpie service is running(?: · pid \d+)?$/.test(first)) return "unknown";
  if (lines.some((line) => /^\s*start\s+at boot or login$/.test(line))) return "enabled";
  if (lines.some((line) => /^\s*start\s+only when started$/.test(line))) return "manual";
  return "unknown";
}

export function parseMagpieLogin(output: string): Background["login"] {
  const line = stripVTControlCharacters(output).trim();
  if (line === "magpie doesn't open at login") return "off";
  if (line === "✓ magpie opens at login, in the tray") return "on";
  if (line.startsWith("magpie is set to open at login, but it is switched off in System Settings")) return "approval";
  return "unknown";
}

export class MagpieBridgeService {
  readonly #options: MagpieBridgeOptions;
  readonly web = new MagpieWeb();

  async openWeb() {
    const installation = this.#installation();
    if (!installation || !(await installation.version())) return null;
    return this.web.open(installation.file, installation.env);
  }
  #pending?: Promise<MagpieObservation> | undefined;
  #opening?: Promise<MagpieHandoffResult["state"]> | undefined;

  constructor(options: MagpieBridgeOptions = {}) {
    this.#options = options;
  }

  #installation() {
    const env = childEnv(this.#options.env?.() ?? process.env);
    const file = (this.#options.resolve ?? findMagpie)(env);
    if (!file) return null;
    const query = async (...args: string[]) =>
      (
        await run(file, args, {
          env,
          timeout: this.#options.timeoutMs ?? 9000,
          killSignal: "SIGKILL",
          maxBuffer: 128 * 1024,
          windowsHide: true,
          encoding: "utf8",
        })
      ).stdout;
    const version = async () => /^magpie (\d{1,9}\.\d{1,9}\.\d{1,9})$/.exec((await query("--version")).trim())?.[1];
    return { env, file, query, version };
  }

  status(): Promise<MagpieObservation> {
    // Independent request lifetimes share this bounded probe, never a persistent cache of CLI output.
    this.#pending ??= this.#observe()
      .catch(() => unknown)
      .finally(() => {
        this.#pending = undefined;
      });
    return this.#pending;
  }

  async #observe(): Promise<MagpieObservation> {
    const installation = this.#installation();
    if (!installation) return { ...unknown, state: "missing" };
    const { env, query } = installation;
    const version = await installation.version();
    if (!version) return unknown;
    // A slow Sync probe should not delay the gateway health check. Both
    // observations are still returned together and have independent deadlines.
    const sync = query("webdav").then(parseMagpieSync, () => unknownSync);
    const status = await query("status", "--json")
      .then((text) => JSON.parse(text))
      .catch(() => null);
    const base = { version, canOpen: hasDesktop(env) };
    if (typeof status?.running !== "boolean") return { ...unknown, ...base, sync: await sync };
    const origin = typeof status.url === "string" ? magpieOrigin(status.url) : null;
    const endpoint = origin && isLoopbackHostname(new URL(origin).hostname) ? origin : null;
    const health = async (): Promise<MagpieObservation["state"]> => {
      if (!status.running) return "stopped";
      if (!endpoint) return "unknown";
      try {
        await query("healthcheck");
        return "healthy";
      } catch (err) {
        const stderr = (err as { stderr?: string }).stderr ?? "";
        return / answers (401 Unauthorized|403 Forbidden), not as a magpie gateway\b/.test(stderr)
          ? "unauthorized"
          : "unreachable";
      }
    };
    const background = async (): Promise<Background | undefined> => {
      const { automatic } = await sync;
      if (automatic !== true) return;
      const [login, service] = await Promise.all([
        query("autostart").then(parseMagpieLogin, () => "unknown" as const),
        process.platform === "darwin" || process.platform === "linux"
          ? query("daemon", "status").then(parseMagpieService, () => "unknown" as const)
          : ("unsupported" as const),
      ]);
      const role =
        status.running && ["app", "tray", "web", "serve", "tui"].includes(status.role) ? status.role : "unknown";
      return { role, login, service };
    };
    const [state, observation, startup] = await Promise.all([health(), sync, background()]);
    return { ...base, state, endpoint, sync: observation, ...(startup && { background: startup }) };
  }

  async handoff({ surface }: MagpieHandoffRequest): Promise<MagpieHandoffResult> {
    this.#opening ??= this.#open()
      .catch(() => "unknown" as const)
      .finally(() => {
        this.#opening = undefined;
      });
    return { state: await this.#opening, guide: surface === "sync" ? "sync" : null };
  }

  async #open(): Promise<MagpieHandoffResult["state"]> {
    const installation = this.#installation();
    if (!installation || !hasDesktop(installation.env)) return "unavailable";
    const { env, file } = installation;
    if (!(await installation.version())) return "unavailable";
    // Explicit fallback for desktop-only actions. This never launches a browser.
    return new Promise((resolve) => {
      const child = (this.#options.launch ?? spawn)(file, [], { env, detached: true, stdio: "ignore" });
      child.once("error", () => resolve("unavailable"));
      child.once("spawn", () => {
        child.unref();
        resolve("requested");
      });
    });
  }
}
