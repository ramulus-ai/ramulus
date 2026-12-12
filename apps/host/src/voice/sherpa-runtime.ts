// Auto-managed Sherpa-ONNX v2.0.3 offline voice runtime (provides both `sherpa-onnx-offline` ASR
// and `sherpa-onnx-offline-tts` neural TTS with bundled shared libs, zero manual CLI install).
import { execFile } from "node:child_process";
import {
  chmodSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type { SherpaRuntimeStatus, VoiceDownloadMirror } from "@ramulus/core";
import { resolveExecutablesOnPath } from "../runtime/manager.ts";

const execFileAsync = promisify(execFile);

const SHERPA_ONNX_VERSION = "2.0.3";
const SHERPA_RELEASE_BASE = `https://github.com/k2-fsa/sherpa-onnx/releases/download/v${SHERPA_ONNX_VERSION}`;
const CN_GH_PROXY = "https://gh-proxy.com/";

interface SherpaRuntimeAsset {
  readonly fileName: string;
  readonly officialUrl: string;
  readonly cnMirrorUrl: string;
  readonly sizeHintMb: number;
}

function resolveSherpaRuntimeAsset(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): SherpaRuntimeAsset | null {
  let fileName: string | null = null;
  let sizeHintMb = 25;
  if (platform === "darwin" && arch === "arm64") {
    fileName = `sherpa-onnx-v${SHERPA_ONNX_VERSION}-osx-arm64-shared.tar.bz2`;
    sizeHintMb = 21;
  } else if (platform === "darwin" && arch === "x64") {
    fileName = `sherpa-onnx-v${SHERPA_ONNX_VERSION}-osx-x64-shared.tar.bz2`;
    sizeHintMb = 23;
  } else if (platform === "linux" && arch === "x64") {
    fileName = `sherpa-onnx-v${SHERPA_ONNX_VERSION}-linux-x64-shared.tar.bz2`;
    sizeHintMb = 29;
  } else if (platform === "linux" && arch === "arm64") {
    fileName = `sherpa-onnx-v${SHERPA_ONNX_VERSION}-linux-aarch64-shared-cpu.tar.bz2`;
    sizeHintMb = 28;
  } else if (platform === "win32" && arch === "x64") {
    fileName = `sherpa-onnx-v${SHERPA_ONNX_VERSION}-win-x64-shared-MD-Release.tar.bz2`;
    sizeHintMb = 26;
  }
  if (!fileName) return null;
  const officialUrl = `${SHERPA_RELEASE_BASE}/${fileName}`;
  return {
    fileName,
    officialUrl,
    cnMirrorUrl: `${CN_GH_PROXY}${officialUrl}`,
    sizeHintMb,
  };
}

function exeName(base: string, platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? `${base}.exe` : base;
}

function isRegularFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export async function extractTarArchive(archivePath: string, destDir: string): Promise<void> {
  mkdirSync(destDir, { recursive: true, mode: 0o700 });
  // Downloads still have a .part suffix. Let tar detect the compression from the file contents.
  await execFileAsync("tar", ["-xf", archivePath, "-C", destDir], {
    timeout: 180_000,
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
  });
}

/** Finds the actual payload root inside an extracted directory (handles single nested top-level folder). */
export function resolveExtractedRoot(extractDir: string): string {
  const entries = readdirSync(extractDir).filter((name) => !name.startsWith(".") && name !== "__MACOSX");
  if (entries.length === 1 && entries[0]) {
    const only = join(extractDir, entries[0]);
    try {
      if (statSync(only).isDirectory()) return only;
    } catch {
      // ignore
    }
  }
  return extractDir;
}

export interface SherpaRuntimeManagerOptions {
  runtimeRoot: string;
  getEnv: () => NodeJS.ProcessEnv;
  fetchFn: typeof fetch;
  platform?: NodeJS.Platform;
  arch?: string;
  extractArchiveFn?: (archivePath: string, destDir: string) => Promise<void>;
}

export class SherpaRuntimeManager {
  readonly #runtimeDir: string;
  readonly #getEnv: () => NodeJS.ProcessEnv;
  readonly #fetchFn: typeof fetch;
  readonly #platform: NodeJS.Platform;
  readonly #arch: string;
  readonly #extractArchiveFn: (archivePath: string, destDir: string) => Promise<void>;
  #installing = false;
  #progressPercent = 0;
  #lastError: string | null = null;
  #inFlight: Promise<SherpaRuntimeStatus> | null = null;

  constructor(options: SherpaRuntimeManagerOptions) {
    this.#runtimeDir = resolve(options.runtimeRoot, "sherpa-onnx");
    this.#getEnv = options.getEnv;
    this.#fetchFn = options.fetchFn;
    this.#platform = options.platform ?? process.platform;
    this.#arch = options.arch ?? process.arch;
    this.#extractArchiveFn = options.extractArchiveFn ?? extractTarArchive;
  }

  get managedDir(): string {
    return this.#runtimeDir;
  }

  resolveAsrBinary(): { path: string; managed: boolean } | null {
    const env = this.#getEnv();
    const explicit = env.RAMULUS_SHERPA_ONNX_BIN?.trim();
    if (explicit && isRegularFile(explicit)) return { path: explicit, managed: false };

    const managedBin = join(this.#runtimeDir, "bin", exeName("sherpa-onnx-offline", this.#platform));
    if (isRegularFile(managedBin)) return { path: managedBin, managed: true };

    for (const candidate of ["sherpa-onnx-offline", "sherpa-onnx"]) {
      const found = resolveExecutablesOnPath(candidate, env);
      if (found[0]) return { path: found[0], managed: false };
    }
    return null;
  }

  resolveTtsBinary(): { path: string; managed: boolean } | null {
    const env = this.#getEnv();
    const explicit = env.RAMULUS_SHERPA_ONNX_TTS_BIN?.trim();
    if (explicit && isRegularFile(explicit)) return { path: explicit, managed: false };

    const managedBin = join(this.#runtimeDir, "bin", exeName("sherpa-onnx-offline-tts", this.#platform));
    if (isRegularFile(managedBin)) return { path: managedBin, managed: true };

    const found = resolveExecutablesOnPath("sherpa-onnx-offline-tts", env);
    if (found[0]) return { path: found[0], managed: false };
    return null;
  }

  /** Builds child-process env with shared library search paths for Linux/macOS/Windows when running managed binaries. */
  buildExecEnv(binaryPath: string): NodeJS.ProcessEnv {
    const base = { ...this.#getEnv() };
    const managedLibDir = join(this.#runtimeDir, "lib");
    if (binaryPath.startsWith(this.#runtimeDir) && existsSync(managedLibDir)) {
      if (this.#platform === "linux") {
        base.LD_LIBRARY_PATH = base.LD_LIBRARY_PATH ? `${managedLibDir}:${base.LD_LIBRARY_PATH}` : managedLibDir;
      } else if (this.#platform === "darwin") {
        base.DYLD_LIBRARY_PATH = base.DYLD_LIBRARY_PATH ? `${managedLibDir}:${base.DYLD_LIBRARY_PATH}` : managedLibDir;
      } else if (this.#platform === "win32") {
        const binDir = join(this.#runtimeDir, "bin");
        base.PATH = base.PATH ? `${managedLibDir};${binDir};${base.PATH}` : `${managedLibDir};${binDir}`;
      }
    }
    return base;
  }

  #readManagedVersion(): string | null {
    const metaPath = join(this.#runtimeDir, "version.json");
    if (!isRegularFile(metaPath)) return null;
    try {
      const parsed = JSON.parse(readFileSync(metaPath, "utf8")) as { version?: unknown };
      return typeof parsed.version === "string" ? parsed.version : null;
    } catch {
      return null;
    }
  }

  getStatus(): SherpaRuntimeStatus {
    const asr = this.resolveAsrBinary();
    const tts = this.resolveTtsBinary();
    const installed = asr !== null;
    const managed = Boolean(asr?.managed || tts?.managed);
    return {
      installed,
      installing: this.#installing,
      managed,
      version: managed ? (this.#readManagedVersion() ?? SHERPA_ONNX_VERSION) : null,
      asrPath: asr?.path ?? null,
      ttsPath: tts?.path ?? null,
      progressPercent: this.#installing ? this.#progressPercent : installed ? 100 : 0,
      error: this.#lastError,
    };
  }

  async ensureInstalled(mirror: VoiceDownloadMirror = "official"): Promise<SherpaRuntimeStatus> {
    const existing = this.getStatus();
    if (existing.installed && existing.ttsPath) return existing;
    if (this.#inFlight) return this.#inFlight;
    const promise = this.#performInstall(mirror).finally(() => {
      this.#inFlight = null;
    });
    this.#inFlight = promise;
    return promise;
  }

  /** Kicks off runtime installation in the background and returns current status immediately (remote-safe). */
  startInstall(mirror: VoiceDownloadMirror = "official"): SherpaRuntimeStatus {
    const existing = this.getStatus();
    if (existing.installed && existing.ttsPath) return existing;
    if (!this.#inFlight) {
      const asset = resolveSherpaRuntimeAsset(this.#platform, this.#arch);
      if (!asset) {
        const msg = `Auto-install for Sherpa-ONNX is not available on ${this.#platform}/${this.#arch}. Install 'sherpa-onnx-offline' on PATH manually.`;
        this.#lastError = msg;
        throw new Error(msg);
      }
      this.#installing = true;
      this.#progressPercent = Math.max(4, this.#progressPercent);
      this.#lastError = null;
      const promise = this.#performInstall(mirror)
        .catch(() => this.getStatus())
        .finally(() => {
          this.#inFlight = null;
        });
      this.#inFlight = promise;
    }
    return this.getStatus();
  }

  async #performInstall(mirror: VoiceDownloadMirror): Promise<SherpaRuntimeStatus> {
    const asset = resolveSherpaRuntimeAsset(this.#platform, this.#arch);
    if (!asset) {
      const msg = `Auto-install for Sherpa-ONNX is not available on ${this.#platform}/${this.#arch}. Install 'sherpa-onnx-offline' on PATH manually.`;
      this.#lastError = msg;
      throw new Error(msg);
    }

    const parentDir = resolve(this.#runtimeDir, "..");
    mkdirSync(parentDir, { recursive: true, mode: 0o700 });
    const archivePath = join(parentDir, `${asset.fileName}.part`);
    const stageDir = join(parentDir, `.sherpa-stage-${Date.now()}`);

    this.#installing = true;
    this.#progressPercent = 4;
    this.#lastError = null;

    try {
      const url = mirror === "cn_mirror" ? asset.cnMirrorUrl : asset.officialUrl;
      const res = await this.#fetchFn(url);
      if (!res.ok) {
        throw new Error(`Failed to download Sherpa-ONNX runtime (HTTP ${res.status})`);
      }

      const contentLen = Number.parseInt(res.headers.get("content-length") ?? "", 10);
      const totalBytes = Number.isFinite(contentLen) && contentLen > 0 ? contentLen : asset.sizeHintMb * 1024 * 1024;
      let downloaded = 0;

      const writeStream = createWriteStream(archivePath, { flags: "w", mode: 0o600 });
      let streamError: Error | null = null;
      writeStream.on("error", (err) => {
        streamError = err;
      });
      const writeChunk = (chunk: Uint8Array) =>
        new Promise<void>((resWrite, rejWrite) => {
          if (streamError) {
            rejWrite(streamError);
            return;
          }
          const ok = writeStream.write(chunk, (err) => (err ? rejWrite(err) : undefined));
          if (ok) {
            resWrite();
          } else {
            const onDrain = () => {
              writeStream.off("error", onErr);
              resWrite();
            };
            const onErr = (err: Error) => {
              writeStream.off("drain", onDrain);
              rejWrite(err);
            };
            writeStream.once("drain", onDrain);
            writeStream.once("error", onErr);
          }
        });

      try {
        if (res.body) {
          const reader = res.body.getReader();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            await writeChunk(value);
            downloaded += value.byteLength;
            this.#progressPercent = Math.min(88, Math.max(5, Math.round((downloaded / totalBytes) * 85)));
          }
        } else {
          const buf = Buffer.from(await res.arrayBuffer());
          if (buf.byteLength > 0) {
            await writeChunk(buf);
            downloaded += buf.byteLength;
          }
        }
        await new Promise<void>((resEnd, rejEnd) => {
          writeStream.end((err?: Error | null) => (err ? rejEnd(err) : resEnd()));
        });
      } catch (err) {
        writeStream.destroy();
        throw err;
      }

      if (downloaded <= 0) {
        throw new Error("Downloaded Sherpa-ONNX runtime archive was empty");
      }

      this.#progressPercent = 90;
      await this.#extractArchiveFn(archivePath, stageDir);
      const extractedRoot = resolveExtractedRoot(stageDir);
      const asrBin = join(extractedRoot, "bin", exeName("sherpa-onnx-offline", this.#platform));
      const ttsBin = join(extractedRoot, "bin", exeName("sherpa-onnx-offline-tts", this.#platform));
      if (!isRegularFile(asrBin)) {
        throw new Error("Extracted Sherpa-ONNX runtime is missing 'bin/sherpa-onnx-offline'");
      }

      if (this.#platform !== "win32") {
        for (const bin of [asrBin, ttsBin]) {
          if (isRegularFile(bin)) chmodSync(bin, 0o755);
        }
      }

      writeFileSync(
        join(extractedRoot, "version.json"),
        JSON.stringify({ version: SHERPA_ONNX_VERSION, platform: this.#platform, arch: this.#arch }, null, 2),
        { mode: 0o600 },
      );

      // Atomic swap of managed runtime directory.
      const backupDir = `${this.#runtimeDir}.old-${Date.now()}`;
      const hadExisting = existsSync(this.#runtimeDir);
      if (hadExisting) renameSync(this.#runtimeDir, backupDir);
      try {
        renameSync(extractedRoot, this.#runtimeDir);
      } catch (swapErr) {
        if (hadExisting && existsSync(backupDir) && !existsSync(this.#runtimeDir)) {
          renameSync(backupDir, this.#runtimeDir);
        }
        throw swapErr;
      }
      if (existsSync(backupDir)) rmSync(backupDir, { recursive: true, force: true });

      this.#installing = false;
      this.#progressPercent = 100;
      this.#lastError = null;
      return this.getStatus();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.#installing = false;
      this.#progressPercent = 0;
      this.#lastError = msg;
      throw err;
    } finally {
      if (existsSync(archivePath)) {
        try {
          unlinkSync(archivePath);
        } catch {
          // ignore
        }
      }
      if (existsSync(stageDir)) {
        rmSync(stageDir, { recursive: true, force: true });
      }
    }
  }
}
