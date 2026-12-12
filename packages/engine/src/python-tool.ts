// Sandboxed Python script execution via managed `uv` (with fallback to python3/python),
// process-group cleanup, live output streaming, and network isolation for package-free runs.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import type { Location } from "@ramulus/core";
import { resolveBinaryOnPath, wrapSandboxedCommand } from "./sandbox.ts";

const DEFAULT_TIMEOUT_SEC = 60;
const MIN_TIMEOUT_SEC = 1;
const MAX_TIMEOUT_SEC = 300;
const MAX_PACKAGES = 16;
const MAX_OUTPUT_CHARS = 32_000;
const MAX_CAPTURE_BYTES = 4 * 1024 * 1024;
const SNAPSHOT_MAX_DEPTH = 3;
const SNAPSHOT_MAX_FILES = 600;
const IGNORED_DIRS = new Set([".git", "node_modules", "__pycache__", ".venv", "venv", ".mypy_cache", ".pytest_cache"]);

/** Allowlist for PyPI package specifiers (no leading flags, URLs, paths, or shell metacharacters). */
const PYTHON_PACKAGE_SPEC_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*(?:[=<>!~]=?[A-Za-z0-9_.*-]+)?$/;

export function sanitizePythonPackages(raw: unknown): { ok: true; packages: string[] } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, packages: [] };
  if (!Array.isArray(raw)) {
    return { ok: false, error: "Invalid packages parameter: expected an array of PyPI package specifiers." };
  }
  if (raw.length > MAX_PACKAGES) {
    return { ok: false, error: `Too many Python packages requested (maximum ${MAX_PACKAGES}).` };
  }
  const seen = new Set<string>();
  const packages: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      return { ok: false, error: "Invalid package entry: each package specifier must be a string." };
    }
    const spec = item.trim();
    if (!spec || spec.length > 128 || !PYTHON_PACKAGE_SPEC_RE.test(spec)) {
      return {
        ok: false,
        error: `Rejected invalid Python package specifier "${spec}". Only standard PyPI names with optional version constraints are allowed.`,
      };
    }
    if (!seen.has(spec)) {
      seen.add(spec);
      packages.push(spec);
    }
  }
  return { ok: true, packages };
}

async function snapshotWorkspaceFiles(
  root: string,
  dir = root,
  depth = 0,
  out = new Map<string, { size: number; mtimeMs: number }>(),
): Promise<Map<string, { size: number; mtimeMs: number }>> {
  if (depth > SNAPSHOT_MAX_DEPTH || out.size >= SNAPSHOT_MAX_FILES) return out;
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const subdirs: string[] = [];
  const files: string[] = [];
  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) subdirs.push(full);
    else if (entry.isFile()) files.push(full);
  }
  const remaining = Math.max(0, SNAPSHOT_MAX_FILES - out.size);
  const filesToStat = files.slice(0, remaining);
  // Batch file stats in parallel (chunks of 16) instead of serial per-file awaits.
  for (let i = 0; i < filesToStat.length; i += 16) {
    const slice = filesToStat.slice(i, i + 16);
    const stats = await Promise.all(slice.map((full) => stat(full).catch(() => null)));
    for (const [j, full] of slice.entries()) {
      const info = stats[j];
      if (info) {
        out.set(relative(root, full), { size: info.size, mtimeMs: info.mtimeMs });
      }
    }
  }
  for (const sub of subdirs) {
    if (out.size >= SNAPSHOT_MAX_FILES) break;
    await snapshotWorkspaceFiles(root, sub, depth + 1, out);
  }
  return out;
}

export interface RunPythonOptions {
  code: string;
  packages?: unknown;
  timeoutSec?: number | undefined;
  allowNetwork?: boolean | undefined;
  cwd: string;
  env: NodeJS.ProcessEnv;
  permissionMode: "read-only" | "ask" | "auto" | "full";
  writableRoots?: string[] | undefined;
  signal: AbortSignal;
  onOutputDelta?: ((delta: string) => void) | undefined;
}

export interface RunPythonResult {
  output: string;
  isError: boolean;
  exitCode: number | null;
  locations: Location[];
  outputFiles: string[];
  runner: "uv" | "python3" | "python" | "none";
  sandboxed: boolean;
}

function spawnWithProcessGroup(opts: {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal: AbortSignal;
  onOutputDelta?: ((delta: string) => void) | undefined;
}): Promise<{ ok: boolean; code: number | null; output: string; timedOut: boolean }> {
  return new Promise((done) => {
    if (opts.signal.aborted) {
      done({ ok: false, code: null, output: "Execution aborted.", timedOut: false });
      return;
    }

    const child = spawn(opts.command, opts.args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });

    let stdout = "";
    let stderr = "";
    let totalBytes = 0;
    let captureTruncated = false;
    let timedOut = false;
    let settled = false;
    let pendingDelta = "";
    let deltaTimer: ReturnType<typeof setTimeout> | null = null;

    const flushDelta = () => {
      if (deltaTimer) {
        clearTimeout(deltaTimer);
        deltaTimer = null;
      }
      if (pendingDelta && opts.onOutputDelta) {
        const chunk = pendingDelta;
        pendingDelta = "";
        opts.onOutputDelta(chunk);
      }
    };

    const scheduleDelta = (text: string) => {
      if (!opts.onOutputDelta || !text) return;
      pendingDelta += text;
      if (pendingDelta.length >= 2048) {
        flushDelta();
      } else if (!deltaTimer) {
        deltaTimer = setTimeout(flushDelta, 100);
        deltaTimer.unref?.();
      }
    };

    const appendChunk = (target: "stdout" | "stderr", buf: Buffer) => {
      const text = buf.toString("utf8");
      scheduleDelta(text);
      if (totalBytes >= MAX_CAPTURE_BYTES) {
        captureTruncated = true;
        return;
      }
      const remaining = MAX_CAPTURE_BYTES - totalBytes;
      const slice = buf.byteLength > remaining ? buf.subarray(0, remaining).toString("utf8") : text;
      totalBytes += Math.min(buf.byteLength, remaining);
      if (buf.byteLength > remaining) captureTruncated = true;
      if (target === "stdout") stdout += slice;
      else stderr += slice;
    };

    child.stdout.on("data", (d: Buffer) => appendChunk("stdout", d));
    child.stderr.on("data", (d: Buffer) => appendChunk("stderr", d));

    const killGroup = (sig: NodeJS.Signals) => {
      if (child.pid === undefined) return;
      try {
        if (process.platform === "win32") child.kill(sig);
        else process.kill(-child.pid, sig);
      } catch {
        try {
          child.kill(sig);
        } catch {
          // already exited
        }
      }
    };

    const onAbort = () => {
      killGroup("SIGTERM");
      setTimeout(() => killGroup("SIGKILL"), 800).unref();
    };
    opts.signal.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      killGroup("SIGTERM");
      setTimeout(() => killGroup("SIGKILL"), 1_000).unref();
    }, opts.timeoutMs);
    timer.unref();

    const finish = (ok: boolean, code: number | null, errMsg?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal.removeEventListener("abort", onAbort);
      flushDelta();
      let combined = [stdout, stderr].filter(Boolean).join("\n").trim();
      if (timedOut) {
        combined = `${combined ? `${combined}\n` : ""}[Timed out after ${Math.round(opts.timeoutMs / 1000)}s]`;
      } else if (errMsg && !combined) {
        combined = errMsg;
      }
      if (captureTruncated) {
        combined = `${combined}\n[... output exceeded capture buffer limit]`;
      }
      done({ ok, code, output: combined || "(no output)", timedOut });
    };

    child.once("error", (err) => finish(false, null, err.message));
    child.once("close", (code, sig) => {
      const ok = !timedOut && !opts.signal.aborted && code === 0;
      finish(ok, code, sig ? `Terminated by signal ${sig}` : undefined);
    });
  });
}

export async function runPythonScript(options: RunPythonOptions): Promise<RunPythonResult> {
  const code = options.code;
  if (!code.trim()) {
    return {
      output: "Python code must not be empty.",
      isError: true,
      exitCode: null,
      locations: [],
      outputFiles: [],
      runner: "none",
      sandboxed: false,
    };
  }

  const pkgCheck = sanitizePythonPackages(options.packages);
  if (!pkgCheck.ok) {
    return {
      output: pkgCheck.error,
      isError: true,
      exitCode: null,
      locations: [],
      outputFiles: [],
      runner: "none",
      sandboxed: false,
    };
  }
  const packages = pkgCheck.packages;

  const rawTimeout =
    typeof options.timeoutSec === "number" && Number.isFinite(options.timeoutSec)
      ? Math.trunc(options.timeoutSec)
      : DEFAULT_TIMEOUT_SEC;
  const timeoutMs = Math.max(MIN_TIMEOUT_SEC, Math.min(MAX_TIMEOUT_SEC, rawTimeout)) * 1000;

  const uvPath = resolveBinaryOnPath("uv", options.env);
  let runner: RunPythonResult["runner"] = "none";
  let command: string;
  let commandArgs: string[];

  const baseTmp = options.env.TMPDIR?.trim() || tmpdir();
  const scriptDir = await mkdtemp(join(baseTmp, `ramulus-py-${randomUUID().slice(0, 8)}-`));
  const scriptPath = join(scriptDir, "script.py");

  try {
    await writeFile(scriptPath, code, { encoding: "utf8", mode: 0o600 });

    if (uvPath) {
      runner = "uv";
      command = uvPath;
      commandArgs = ["run", "--no-project", ...packages.flatMap((pkg) => ["--with", pkg]), "python", scriptPath];
    } else if (packages.length > 0) {
      return {
        output: `Cannot install Python packages (${packages.join(", ")}) because "uv" was not found on PATH. Install the managed uv runtime or omit packages.`,
        isError: true,
        exitCode: null,
        locations: [],
        outputFiles: [],
        runner: "none",
        sandboxed: false,
      };
    } else {
      const py3 = resolveBinaryOnPath("python3", options.env);
      const py = py3 ? null : resolveBinaryOnPath("python", options.env);
      const resolvedPy = py3 ?? py;
      if (!resolvedPy) {
        return {
          output: 'Neither "uv" nor "python3"/"python" was found on PATH.',
          isError: true,
          exitCode: null,
          locations: [],
          outputFiles: [],
          runner: "none",
          sandboxed: false,
        };
      }
      runner = py3 ? "python3" : "python";
      command = resolvedPy;
      commandArgs = [scriptPath];
    }

    const beforeSnapshot = await snapshotWorkspaceFiles(options.cwd);
    // Isolate network by default for package-free Python runs unless explicitly allowed.
    const allowNetwork = options.allowNetwork ?? packages.length > 0;
    const wrapped = await wrapSandboxedCommand({
      command,
      args: commandArgs,
      cwd: options.cwd,
      env: options.env,
      permissionMode: options.permissionMode,
      writableRoots: options.writableRoots,
      extraReadPaths: [scriptDir],
      allowNetwork,
    });

    try {
      const execRes = await spawnWithProcessGroup({
        command: wrapped.command,
        args: wrapped.args,
        cwd: options.cwd,
        env: wrapped.env,
        timeoutMs,
        signal: options.signal,
        onOutputDelta: options.onOutputDelta,
      });

      const afterSnapshot = await snapshotWorkspaceFiles(options.cwd);
      const outputFiles: string[] = [];
      for (const [relPath, info] of afterSnapshot) {
        const prev = beforeSnapshot.get(relPath);
        if (!prev || prev.size !== info.size || Math.abs(prev.mtimeMs - info.mtimeMs) > 1) {
          outputFiles.push(relPath);
        }
      }
      outputFiles.sort();
      const boundedFiles = outputFiles.slice(0, 32);
      const locations: Location[] = boundedFiles.map((relPath) => ({
        path: resolve(options.cwd, relPath),
        line: null,
      }));

      let finalOutput = execRes.output;
      if (finalOutput.length > MAX_OUTPUT_CHARS) {
        finalOutput = `${finalOutput.slice(0, MAX_OUTPUT_CHARS)}\n[... output truncated: showing ${MAX_OUTPUT_CHARS} of ${execRes.output.length} chars]`;
      }
      if (boundedFiles.length > 0) {
        const fileSummary = `\n\nCreated/updated workspace files:\n${boundedFiles.map((f) => `- ${f}`).join("\n")}`;
        finalOutput = `${finalOutput}${fileSummary}`;
      }
      if (wrapped.sandboxWarning) {
        finalOutput = `[Sandbox notice: ${wrapped.sandboxWarning}]\n${finalOutput}`;
      }

      return {
        output: finalOutput,
        isError: !execRes.ok,
        exitCode: execRes.code,
        locations,
        outputFiles: boundedFiles,
        runner,
        sandboxed: wrapped.sandboxed,
      };
    } finally {
      await wrapped.cleanup();
    }
  } finally {
    await rm(scriptDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
