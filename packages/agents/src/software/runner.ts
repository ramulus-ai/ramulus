// Streaming execution runner for native global install, in-place update, rollback, and uninstall.
// Every command is derived from the trusted declarative manifest — never arbitrary user shell strings.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExecutorId, InstallProvenance, InstallStrategy } from "@ramulus/core";
import { redact } from "../internal/json.ts";
import { resolveSafeTempDir } from "../internal/process.ts";
import { type AgentManifestEntry, getAgentManifest } from "../registry.ts";
import {
  createNpmCacheByteMonitor,
  parseCliProgressLine,
  resolveNpmPackageDownloadBytes,
  type SoftwareProgressUpdate,
  SpeedTracker,
  stripAnsi,
} from "./progress.ts";
import { type DetectedToolchains, detectToolchains, preferredGlobalNodeManager } from "./recipes.ts";

export interface SoftwareRunCallbacks {
  onPhase?: (
    phase: "resolving" | "downloading" | "installing" | "verifying" | "activating",
    stepLabel: string,
    progress: number | null,
  ) => void;
  onProgress?: (update: SoftwareProgressUpdate) => void;
  onLog?: (line: string) => void;
}

interface StreamedCommandResult {
  ok: boolean;
  code: number | null;
  signal: NodeJS.Signals | null;
  error: string | null;
}

function quoteWindowsCmdToken(token: string): string {
  if (!token) return '""';
  if (!/[\s"&|<>^()!]/.test(token)) return token;
  return `"${token.replaceAll('"', '\\"')}"`;
}

/**
 * Resolves spawn binary & args for streaming software commands. On Windows, Node 20+ rejects
 * direct `.cmd`/`.bat` spawns with `EINVAL`, so wrap them via `%ComSpec% /d /s /c`.
 */
export function resolveStreamingSpawn(
  binary: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): { binary: string; args: readonly string[]; windowsVerbatimArguments: boolean } {
  if (platform === "win32" && /\.(cmd|bat)$/i.test(binary)) {
    const comspec = env.ComSpec || env.COMSPEC || process.env.ComSpec || "cmd.exe";
    const quotedBinary = `"${binary.replaceAll('"', '\\"')}"`;
    const commandLine = [quotedBinary, ...args.map(quoteWindowsCmdToken)].join(" ");
    return {
      binary: comspec,
      args: ["/d", "/s", "/c", `"${commandLine}"`],
      windowsVerbatimArguments: true,
    };
  }
  return { binary, args, windowsVerbatimArguments: false };
}

/** Resolves the shell executable for official vendor installer scripts across platforms. */
export function resolveInstallerShell(
  toolchains: DetectedToolchains,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32") {
    return toolchains.bash ?? "pwsh";
  }
  return toolchains.bash ?? "/bin/bash";
}

function runStreamingCommand(
  binary: string,
  args: readonly string[],
  options: {
    env: NodeJS.ProcessEnv;
    cwd?: string;
    signal: AbortSignal;
    timeoutMs?: number;
    onLog?: ((line: string) => void) | undefined;
    onProgress?: ((update: SoftwareProgressUpdate) => void) | undefined;
  },
): Promise<StreamedCommandResult> {
  if (options.signal.aborted) {
    return Promise.resolve({ ok: false, code: null, signal: null, error: "Operation cancelled" });
  }
  return new Promise((done) => {
    const resolved = resolveStreamingSpawn(binary, args, options.env);
    const child = spawn(resolved.binary, resolved.args, {
      cwd: options.cwd ?? homedir(),
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
      ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });

    let settled = false;
    const speedTracker = new SpeedTracker();
    let lastProgressAt = 0;

    const finish = (result: StreamedCommandResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal.removeEventListener("abort", onAbort);
      done(result);
    };

    const killTree = (sig: NodeJS.Signals) => {
      if (child.pid === undefined) return;
      try {
        if (process.platform === "win32") child.kill(sig);
        else process.kill(-child.pid, sig);
      } catch {
        try {
          child.kill(sig);
        } catch {
          // already gone
        }
      }
    };

    const onAbort = () => {
      killTree("SIGTERM");
      setTimeout(() => killTree("SIGKILL"), 1500).unref();
      const isTimeout = options.signal.reason instanceof Error && options.signal.reason.name === "TimeoutError";
      finish({
        ok: false,
        code: null,
        signal: "SIGTERM",
        error: isTimeout ? "Command timed out" : "Operation cancelled",
      });
    };
    options.signal.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(
      () => {
        killTree("SIGTERM");
        setTimeout(() => killTree("SIGKILL"), 1500).unref();
        finish({ ok: false, code: null, signal: "SIGKILL", error: "Command timed out" });
      },
      options.timeoutMs ?? 12 * 60_000,
    );
    timer.unref();

    const emitParsedProgress = (raw: string, force = false) => {
      if (!options.onProgress) return;
      const parsed = parseCliProgressLine(raw);
      if (!parsed) return;
      const now = Date.now();
      if (!force && parsed.progress !== 100 && now - lastProgressAt < 120) return;
      lastProgressAt = now;
      if (
        typeof parsed.downloadedBytes === "number" &&
        parsed.downloadedBytes > 0 &&
        (parsed.bytesPerSecond === undefined || parsed.bytesPerSecond === null)
      ) {
        const bps = speedTracker.sample(parsed.downloadedBytes, now);
        if (bps !== null) parsed.bytesPerSecond = bps;
      }
      options.onProgress(parsed);
    };

    /**
     * Splits raw stream chunks on both `\r` and `\n` so carriage-return progress updates
     * (from `curl`, `brew`, `codex update`, `opencode upgrade`, etc.) stream live instead of
     * buffering until a final newline.
     */
    const pipeStream = (stream: NodeJS.ReadableStream) => {
      let buffer = "";
      stream.setEncoding("utf8");
      stream.on("data", (chunk: string) => {
        buffer += chunk;
        let idx = 0;
        while (idx < buffer.length) {
          const nl = buffer.indexOf("\n", idx);
          const cr = buffer.indexOf("\r", idx);
          if (nl === -1 && cr === -1) break;
          const isCr = cr !== -1 && (nl === -1 || cr < nl);
          const pos = isCr ? cr : nl;
          const segment = buffer.slice(idx, pos);
          // Treat `\r\n` as a single newline rather than an ephemeral CR followed by empty LF.
          const isCrLf = isCr && buffer[pos + 1] === "\n";
          idx = isCrLf ? pos + 2 : pos + 1;

          const clean = redact(stripAnsi(segment)).trim();
          if (!clean) continue;
          if (isCr && !isCrLf) {
            emitParsedProgress(clean, false);
          } else {
            options.onLog?.(clean);
            emitParsedProgress(clean, true);
          }
        }
        buffer = buffer.slice(idx);
        if (buffer.length > 16_384) {
          const clean = redact(stripAnsi(buffer)).trim();
          if (clean) emitParsedProgress(clean, false);
          buffer = buffer.slice(-2048);
        }
      });
      stream.on("end", () => {
        const clean = redact(stripAnsi(buffer)).trim();
        buffer = "";
        if (!clean) return;
        options.onLog?.(clean);
        emitParsedProgress(clean, true);
      });
    };

    pipeStream(child.stdout);
    pipeStream(child.stderr);

    child.once("error", (err) => {
      finish({ ok: false, code: null, signal: null, error: redact(err.message) });
    });
    child.once("close", (code, sig) => {
      finish({
        ok: code === 0,
        code,
        signal: sig,
        error: code === 0 ? null : `Exit code ${code ?? sig ?? "unknown"}`,
      });
    });
  });
}

async function runVendorInstallerScript(
  manifest: AgentManifestEntry,
  env: NodeJS.ProcessEnv,
  toolchains: DetectedToolchains,
  signal: AbortSignal,
  callbacks: SoftwareRunCallbacks,
): Promise<void> {
  const inst = manifest.installer;
  const scriptUrl = process.platform === "win32" ? inst?.windowsPsUrl : inst?.unixScriptUrl;
  if (!scriptUrl) throw new Error(`${manifest.name} does not configure an official native installer script`);

  // Strictly require HTTPS for downloaded vendor scripts.
  const parsedUrl = new URL(scriptUrl);
  if (parsedUrl.protocol !== "https:") {
    throw new Error(`Refusing to execute non-HTTPS installer script: ${scriptUrl}`);
  }

  callbacks.onPhase?.("downloading", `Downloading official ${manifest.name} installer script...`, null);
  callbacks.onLog?.(`Downloading official installer from ${parsedUrl.origin}${parsedUrl.pathname}`);

  const response = await fetch(scriptUrl, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    redirect: "follow",
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Failed to download installer script (HTTP ${response.status})`);
  }
  const finalUrl = new URL(response.url);
  if (finalUrl.protocol !== "https:") {
    await response.body?.cancel();
    throw new Error(`Official installer script redirected to a non-HTTPS origin: ${finalUrl.origin}`);
  }

  const contentLengthHeader = response.headers.get("content-length");
  const scriptTotalBytes = contentLengthHeader ? Number.parseInt(contentLengthHeader, 10) : null;
  const validTotal =
    scriptTotalBytes !== null && Number.isFinite(scriptTotalBytes) && scriptTotalBytes > 0 ? scriptTotalBytes : null;
  const chunks: Uint8Array[] = [];
  let downloaded = 0;
  const tracker = new SpeedTracker();
  if (response.body) {
    const reader = response.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        downloaded += value.byteLength;
        if (downloaded > 512 * 1024) {
          throw new Error("Official installer script payload is invalid");
        }
        chunks.push(value);
        callbacks.onProgress?.({
          phase: "downloading",
          downloadedBytes: downloaded,
          totalBytes: validTotal,
          bytesPerSecond: tracker.sample(downloaded),
          progress: validTotal ? Math.min(100, Math.round((downloaded / validTotal) * 100)) : null,
        });
      }
    } finally {
      reader.releaseLock();
    }
  }
  const body = Buffer.concat(chunks).toString("utf8");
  if (!body.trim() || body.length > 512 * 1024) {
    throw new Error("Official installer script payload is invalid");
  }

  const ext = process.platform === "win32" ? "ps1" : "sh";
  const workDir = join(resolveSafeTempDir(env), `ramulus-agent-install-${randomUUID()}`);
  const scriptPath = join(workDir, `install-${manifest.id}.${ext}`);
  await mkdir(workDir, { recursive: true, mode: 0o700 });
  try {
    await writeFile(scriptPath, body, { mode: 0o700 });
    await chmod(scriptPath, 0o700).catch(() => undefined);

    callbacks.onProgress?.({
      phase: "downloading",
      stepLabel: `Running official ${manifest.name} installer...`,
      progress: null,
      downloadedBytes: null,
      totalBytes: null,
      bytesPerSecond: null,
    });
    const unixArgs = inst?.unixScriptArgs ?? [];
    const winArgs = inst?.windowsPsArgs ?? [];
    const shellBinary = resolveInstallerShell(toolchains);
    const result =
      process.platform === "win32"
        ? await runStreamingCommand(
            shellBinary,
            ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptPath, ...winArgs],
            {
              env,
              signal,
              onLog: callbacks.onLog,
              onProgress: callbacks.onProgress,
            },
          )
        : await runStreamingCommand(shellBinary, [scriptPath, ...unixArgs], {
            env,
            signal,
            onLog: callbacks.onLog,
            onProgress: callbacks.onProgress,
          });

    if (!result.ok) {
      throw new Error(result.error ?? `Official ${manifest.name} installer failed`);
    }
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function packageManagerInstallCommand(
  manager: "npm" | "pnpm" | "bun" | "yarn",
  packageSpec: string,
  toolchains: DetectedToolchains,
  options: {
    prefix?: string | null | undefined;
    scope?: "global" | "local" | undefined;
    cacheDir?: string | undefined;
  } = {},
): { binary: string; args: string[]; cwd?: string } {
  if (manager === "pnpm" && toolchains.pnpm) {
    return { binary: toolchains.pnpm, args: ["add", "-g", packageSpec] };
  }
  if (manager === "bun" && toolchains.bun) {
    return { binary: toolchains.bun, args: ["add", "-g", packageSpec] };
  }
  if (manager === "yarn" && toolchains.yarn) {
    return { binary: toolchains.yarn, args: ["global", "add", packageSpec] };
  }
  if (toolchains.npm) {
    const args = ["install"];
    if (options.scope !== "local") args.push("-g");
    if (options.prefix) args.push("--prefix", options.prefix);
    if (options.cacheDir) args.push("--cache", options.cacheDir);
    args.push("--no-audit", "--no-fund", "--no-update-notifier", packageSpec);
    return {
      binary: toolchains.npm,
      args,
      ...(options.scope === "local" && options.prefix ? { cwd: options.prefix } : {}),
    };
  }
  throw new Error(`${manager} or npm was not found on PATH`);
}

function packageManagerUninstallCommand(
  manager: "npm" | "pnpm" | "bun" | "yarn",
  packageName: string,
  toolchains: DetectedToolchains,
  options: { prefix?: string | null | undefined; scope?: "global" | "local" | undefined } = {},
): { binary: string; args: string[]; cwd?: string } {
  if (manager === "pnpm" && toolchains.pnpm) {
    return { binary: toolchains.pnpm, args: ["remove", "-g", packageName] };
  }
  if (manager === "bun" && toolchains.bun) {
    return { binary: toolchains.bun, args: ["remove", "-g", packageName] };
  }
  if (manager === "yarn" && toolchains.yarn) {
    return { binary: toolchains.yarn, args: ["global", "remove", packageName] };
  }
  if (toolchains.npm) {
    const args = ["uninstall"];
    if (options.scope !== "local") args.push("-g");
    if (options.prefix) args.push("--prefix", options.prefix);
    args.push(packageName);
    return {
      binary: toolchains.npm,
      args,
      ...(options.scope === "local" && options.prefix ? { cwd: options.prefix } : {}),
    };
  }
  throw new Error(`${manager} or npm was not found on PATH`);
}

/**
 * Runs an `npm install` command with an isolated temporary `--cache` directory so we can
 * accurately measure real downloaded bytes (`X / Y MB`, `MB/s`, `%`) without touching `~/.npm`.
 */
async function runNpmWithByteProgress(
  packageName: string,
  version: string | undefined,
  toolchains: DetectedToolchains,
  options: {
    env: NodeJS.ProcessEnv;
    signal: AbortSignal;
    prefix?: string | null;
    scope?: "global" | "local";
    stepLabel: string;
    callbacks: SoftwareRunCallbacks;
  },
): Promise<void> {
  const spec = version ? `${packageName}@${version}` : `${packageName}@latest`;
  const cacheDir = join(resolveSafeTempDir(options.env), `ramulus-npm-cache-${randomUUID()}`);
  await mkdir(cacheDir, { recursive: true, mode: 0o700 });
  let monitor: { stop: () => void } | null = null;
  try {
    options.callbacks.onProgress?.({
      phase: "resolving",
      stepLabel: `Checking download size for ${spec}...`,
      progress: null,
      downloadedBytes: null,
      totalBytes: null,
      bytesPerSecond: null,
    });
    const estimatedTotalBytes = await resolveNpmPackageDownloadBytes(packageName, version, options.env, options.signal);
    const cmd = packageManagerInstallCommand("npm", spec, toolchains, {
      prefix: options.prefix,
      scope: options.scope,
      cacheDir,
    });

    options.callbacks.onProgress?.({
      phase: "downloading",
      stepLabel: options.stepLabel,
      progress: null,
      downloadedBytes: 0,
      totalBytes: estimatedTotalBytes,
      bytesPerSecond: null,
    });
    const displayArgs = cmd.args.filter((arg, idx, arr) => arg !== "--cache" && arr[idx - 1] !== "--cache");
    options.callbacks.onLog?.(`$ npm ${displayArgs.join(" ")}`);

    monitor = createNpmCacheByteMonitor(cacheDir, estimatedTotalBytes, (update) => {
      options.callbacks.onProgress?.({ ...update, stepLabel: options.stepLabel });
    });

    const result = await runStreamingCommand(cmd.binary, cmd.args, {
      env: options.env,
      ...(cmd.cwd ? { cwd: cmd.cwd } : {}),
      signal: options.signal,
      onLog: options.callbacks.onLog,
      onProgress: options.callbacks.onProgress,
    });
    if (!result.ok) throw new Error(result.error ?? "npm operation failed");
  } finally {
    monitor?.stop();
    await rm(cacheDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Execute a native global install (native_default, homebrew, or npm_global).
 * `ramulus_managed` continues to use the verified private staging pipeline in the Host.
 */
export async function runNativeInstall(
  executor: ExecutorId,
  strategy: Exclude<InstallStrategy, "ramulus_managed">,
  options: {
    env: NodeJS.ProcessEnv;
    version?: string;
    signal: AbortSignal;
    callbacks?: SoftwareRunCallbacks;
  },
): Promise<void> {
  const manifest = getAgentManifest(executor);
  const inst = manifest?.installer;
  if (!manifest || !inst) throw new Error(`${executor} does not support installation`);
  const callbacks = options.callbacks ?? {};
  const toolchains = await detectToolchains(options.env);

  if (strategy === "native_default") {
    await runVendorInstallerScript(manifest, options.env, toolchains, options.signal, callbacks);
    return;
  }

  if (strategy === "homebrew") {
    if (!toolchains.brew) throw new Error("Homebrew (brew) was not found in the environment");
    const args = inst.homebrewCask
      ? ["install", "--cask", inst.homebrewCask]
      : inst.homebrewFormula
        ? ["install", inst.homebrewFormula]
        : null;
    if (!args) throw new Error(`${manifest.name} does not configure a Homebrew formula or cask`);
    callbacks.onPhase?.("downloading", `Installing ${manifest.name} via Homebrew...`, null);
    callbacks.onLog?.(`$ brew ${args.join(" ")}`);
    const result = await runStreamingCommand(toolchains.brew, args, {
      env: { ...options.env, HOMEBREW_NO_AUTO_UPDATE: "1" },
      signal: options.signal,
      onLog: callbacks.onLog,
      onProgress: callbacks.onProgress,
    });
    if (!result.ok) throw new Error(result.error ?? "Homebrew installation failed");
    return;
  }

  if (strategy === "npm_global") {
    if (!inst.npmPackage) throw new Error(`${manifest.name} does not configure an npm package name`);
    const spec = options.version ? `${inst.npmPackage}@${options.version}` : `${inst.npmPackage}@latest`;
    // Respect user's existing global Node package manager if present (prefer npm for universal PATH reliability, or pnpm/bun if npm absent)
    const manager = preferredGlobalNodeManager(toolchains);
    if (manager === "npm" && toolchains.npm) {
      await runNpmWithByteProgress(inst.npmPackage, options.version, toolchains, {
        env: options.env,
        signal: options.signal,
        stepLabel: `Installing ${spec} globally via npm...`,
        callbacks,
      });
      return;
    }
    const cmd = packageManagerInstallCommand(manager, spec, toolchains);
    callbacks.onPhase?.("downloading", `Installing ${spec} globally via ${manager}...`, null);
    callbacks.onLog?.(`$ ${manager} ${cmd.args.join(" ")}`);
    const result = await runStreamingCommand(cmd.binary, cmd.args, {
      env: options.env,
      signal: options.signal,
      onLog: callbacks.onLog,
      onProgress: callbacks.onProgress,
    });
    if (!result.ok) throw new Error(result.error ?? `${manager} global installation failed`);
  }
}

/**
 * Update an already-installed external Agent in-place along its detected InstallProvenance.
 */
export async function runNativeUpdate(
  executor: ExecutorId,
  binaryPath: string,
  provenance: InstallProvenance,
  options: {
    env: NodeJS.ProcessEnv;
    version?: string;
    signal: AbortSignal;
    callbacks?: SoftwareRunCallbacks;
  },
): Promise<void> {
  const manifest = getAgentManifest(executor);
  const inst = manifest?.installer;
  if (!manifest || !inst) throw new Error(`${executor} does not support updates`);
  const callbacks = options.callbacks ?? {};
  const toolchains = await detectToolchains(options.env);

  if (provenance.kind === "homebrew") {
    if (!toolchains.brew) throw new Error("Homebrew (brew) was not found in the environment");
    const args = provenance.isCask ? ["upgrade", "--cask", provenance.formula] : ["upgrade", provenance.formula];
    callbacks.onPhase?.("downloading", `Updating ${manifest.name} via Homebrew...`, null);
    callbacks.onLog?.(`$ brew ${args.join(" ")}`);
    const result = await runStreamingCommand(toolchains.brew, args, {
      env: { ...options.env, HOMEBREW_NO_AUTO_UPDATE: "1" },
      signal: options.signal,
      onLog: callbacks.onLog,
      onProgress: callbacks.onProgress,
    });
    if (!result.ok) throw new Error(result.error ?? "Homebrew update failed");
    return;
  }

  // Prefer the CLI's own native self-update subcommand for native/standalone installs.
  if (
    inst.selfUpdateArgs?.length &&
    (provenance.kind === "native_self_managed" ||
      provenance.kind === "standalone_binary" ||
      provenance.kind === "custom_override")
  ) {
    const args =
      executor === "opencode" && options.version ? [...inst.selfUpdateArgs, options.version] : [...inst.selfUpdateArgs];
    callbacks.onPhase?.("downloading", `Running ${manifest.command ?? manifest.name} native self-update...`, null);
    callbacks.onLog?.(`$ ${binaryPath} ${args.join(" ")}`);
    const result = await runStreamingCommand(binaryPath, args, {
      env: options.env,
      signal: options.signal,
      onLog: callbacks.onLog,
      onProgress: callbacks.onProgress,
    });
    if (!result.ok) throw new Error(result.error ?? `${manifest.name} native self-update failed`);
    return;
  }

  if (provenance.kind === "package_manager") {
    if (
      provenance.manager === "npm" ||
      provenance.manager === "pnpm" ||
      provenance.manager === "bun" ||
      provenance.manager === "yarn"
    ) {
      const pkg = provenance.packageName || inst.npmPackage;
      if (!pkg) throw new Error(`Unknown package name; cannot update via ${provenance.manager}`);
      const spec = options.version ? `${pkg}@${options.version}` : `${pkg}@latest`;
      if (provenance.manager === "npm" && toolchains.npm) {
        const isLocal = provenance.scope === "local" && Boolean(provenance.prefix);
        await runNpmWithByteProgress(pkg, options.version, toolchains, {
          env: options.env,
          signal: options.signal,
          prefix: provenance.prefix,
          scope: isLocal ? "local" : "global",
          stepLabel: isLocal ? `Updating ${spec} in isolated npm directory...` : `Updating ${spec} in place via npm...`,
          callbacks,
        });
        return;
      }
      const cmd = packageManagerInstallCommand(provenance.manager, spec, toolchains, {
        prefix: provenance.prefix,
        scope: provenance.scope,
      });
      callbacks.onPhase?.("downloading", `Updating ${spec} in place via ${provenance.manager}...`, null);
      callbacks.onLog?.(`$ ${provenance.manager} ${cmd.args.join(" ")}`);
      const result = await runStreamingCommand(cmd.binary, cmd.args, {
        env: options.env,
        ...(cmd.cwd ? { cwd: cmd.cwd } : {}),
        signal: options.signal,
        onLog: callbacks.onLog,
        onProgress: callbacks.onProgress,
      });
      if (!result.ok) throw new Error(result.error ?? `${provenance.manager} update failed`);
      return;
    }
    if (inst.selfUpdateArgs?.length) {
      callbacks.onPhase?.("downloading", `Running ${manifest.name} native self-update...`, null);
      const result = await runStreamingCommand(binaryPath, inst.selfUpdateArgs, {
        env: options.env,
        signal: options.signal,
        onLog: callbacks.onLog,
        onProgress: callbacks.onProgress,
      });
      if (!result.ok) throw new Error(result.error ?? `${manifest.name} update failed`);
      return;
    }
    throw new Error(`Automatic updates via ${provenance.manager} are not supported yet`);
  }

  const nativeScriptUrl = process.platform === "win32" ? inst.windowsPsUrl : inst.unixScriptUrl;
  if (provenance.kind === "native_self_managed" && nativeScriptUrl) {
    await runVendorInstallerScript(manifest, options.env, toolchains, options.signal, callbacks);
    return;
  }

  throw new Error(`${manifest.name} (${provenance.label}) does not support automatic updates`);
}

export async function runNativeRollback(
  executor: ExecutorId,
  binaryPath: string,
  options: { env: NodeJS.ProcessEnv; signal: AbortSignal; callbacks?: SoftwareRunCallbacks },
): Promise<void> {
  const manifest = getAgentManifest(executor);
  const args = manifest?.installer?.rollbackArgs;
  if (!manifest || !args?.length) throw new Error(`${executor} does not support native rollback`);
  options.callbacks?.onPhase?.("installing", `Rolling back ${manifest.name}...`, null);
  options.callbacks?.onLog?.(`$ ${binaryPath} ${args.join(" ")}`);
  const result = await runStreamingCommand(binaryPath, args, {
    env: options.env,
    signal: options.signal,
    onLog: options.callbacks?.onLog,
    onProgress: options.callbacks?.onProgress,
  });
  if (!result.ok) throw new Error(result.error ?? `${manifest.name} rollback failed`);
}

export async function runNativeUninstall(
  executor: ExecutorId,
  binaryPath: string,
  provenance: InstallProvenance,
  options: { env: NodeJS.ProcessEnv; signal: AbortSignal; callbacks?: SoftwareRunCallbacks },
): Promise<void> {
  const manifest = getAgentManifest(executor);
  const inst = manifest?.installer;
  if (!manifest || !inst) throw new Error(`${executor} does not support uninstallation`);
  const callbacks = options.callbacks ?? {};
  const toolchains = await detectToolchains(options.env);

  if (provenance.kind === "homebrew") {
    if (!toolchains.brew) throw new Error("Homebrew (brew) was not found in the environment");
    const args = provenance.isCask ? ["uninstall", "--cask", provenance.formula] : ["uninstall", provenance.formula];
    callbacks.onPhase?.("installing", `Uninstalling ${manifest.name} via Homebrew...`, null);
    callbacks.onLog?.(`$ brew ${args.join(" ")}`);
    const result = await runStreamingCommand(toolchains.brew, args, {
      env: options.env,
      signal: options.signal,
      onLog: callbacks.onLog,
      onProgress: callbacks.onProgress,
    });
    if (!result.ok) throw new Error(result.error ?? "Homebrew uninstallation failed");
    return;
  }

  if (provenance.kind === "package_manager") {
    if (
      provenance.manager === "npm" ||
      provenance.manager === "pnpm" ||
      provenance.manager === "bun" ||
      provenance.manager === "yarn"
    ) {
      const pkg = provenance.packageName || inst.npmPackage;
      if (!pkg) throw new Error(`Unknown package name; cannot uninstall via ${provenance.manager}`);
      const cmd = packageManagerUninstallCommand(provenance.manager, pkg, toolchains, {
        prefix: provenance.prefix,
        scope: provenance.scope,
      });
      callbacks.onPhase?.("installing", `Uninstalling ${pkg} via ${provenance.manager}...`, null);
      callbacks.onLog?.(`$ ${provenance.manager} ${cmd.args.join(" ")}`);
      const result = await runStreamingCommand(cmd.binary, cmd.args, {
        env: options.env,
        ...(cmd.cwd ? { cwd: cmd.cwd } : {}),
        signal: options.signal,
        onLog: callbacks.onLog,
        onProgress: callbacks.onProgress,
      });
      if (!result.ok) throw new Error(result.error ?? `${provenance.manager} uninstallation failed`);
      return;
    }
  }

  if (inst.uninstallArgs?.length) {
    callbacks.onPhase?.("installing", `Running ${manifest.name} native uninstaller...`, null);
    callbacks.onLog?.(`$ ${binaryPath} ${inst.uninstallArgs.join(" ")}`);
    const result = await runStreamingCommand(binaryPath, inst.uninstallArgs, {
      env: options.env,
      signal: options.signal,
      onLog: callbacks.onLog,
      onProgress: callbacks.onProgress,
    });
    if (!result.ok) throw new Error(result.error ?? `${manifest.name} native uninstallation failed`);
    return;
  }

  throw new Error(`${manifest.name} (${provenance.label}) does not support one-click uninstallation`);
}

/**
 * Optionally expose a Ramulus-managed binary inside `~/.local/bin/<command>` when no conflicting
 * global executable already exists there, so the user can also run it in their terminal.
 */
export async function ensureUserBinSymlink(
  command: string,
  targetBinary: string,
  env: NodeJS.ProcessEnv,
): Promise<string | null> {
  if (process.platform === "win32") return null;
  const home = env.HOME;
  if (!home) return null;
  const binDir = join(home, ".local", "bin");
  const linkPath = join(binDir, command);
  try {
    await mkdir(binDir, { recursive: true, mode: 0o755 });
    // Never overwrite a non-symlink existing user file.
    await symlink(targetBinary, linkPath);
    return linkPath;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return null;
    return null;
  }
}

export async function removeUserBinSymlinkIfPointingTo(
  command: string,
  managedRoot: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  if (process.platform === "win32" || !env.HOME) return;
  const linkPath = join(env.HOME, ".local", "bin", command);
  try {
    const { lstat, readlink } = await import("node:fs/promises");
    const info = await lstat(linkPath);
    if (!info.isSymbolicLink()) return;
    const target = await readlink(linkPath);
    if (target.startsWith(managedRoot)) {
      await unlink(linkPath);
    }
  } catch {
    // ignore
  }
}
