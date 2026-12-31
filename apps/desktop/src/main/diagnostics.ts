// Local-first crash reporter setup, secret redaction, zero-dependency ZIP writer,
// and atomic diagnostics bundle export.
import { randomBytes } from "node:crypto";
import { open, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { arch, platform, release, uptime } from "node:os";
import { dirname, join } from "node:path";
import type { Locale } from "@ramulus/i18n/runtime";
import type { DesktopDiagnosticsExportResult } from "@ramulus/workbench-ui";
import { app, type BrowserWindow, dialog } from "electron";
import { DESKTOP_MISC_COPY, normalizeDesktopLocale } from "./i18n.ts";

const MAX_LOG_TAIL_BYTES = 1024 * 1024; // 1 MiB per log file
const MAX_DESKTOP_LOG_FILES = 20;

export interface ZipEntry {
  name: string;
  data: Buffer | string;
  mtime?: Date;
}

export interface CollectDiagnosticsOptions {
  desktopData: string;
  ramulusHome: string;
  crashDumpsDir?: string | null;
  getLocalHostDoctor?: () => Promise<unknown>;
  now?: Date;
}

export interface ExportDiagnosticsOptions extends CollectDiagnosticsOptions {
  locale?: Locale;
  showSaveDialog?: (win: BrowserWindow, options: Electron.SaveDialogOptions) => Promise<Electron.SaveDialogReturnValue>;
}

/**
 * Scrubs Bearer/Basic/Ramulus tokens, provider API keys, RAMULUS_*_TOKEN env entries,
 * vault references/keys, cookies, PEM private keys, and 48+ char hex/base64url secrets.
 */
export function redactDiagnosticsText(raw: string): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    const structured = redactRecord(trimmed, 0);
    if (structured !== null) return structured + (raw.endsWith("\n") ? "\n" : "");
  }
  const scrubbed = raw.replace(/[^\r\n]+/gu, (line) => {
    const start = line.indexOf("{");
    if (start < 0) return line;
    const end = line.lastIndexOf("}");
    if (end < start) return line;
    const record = redactRecord(line.slice(start, end + 1), 0);
    return record === null ? line : line.slice(0, start) + record + line.slice(end + 1);
  });
  return redactText(scrubbed);
}

const privateField =
  /^(?:triedidentities|accountid|workspaceaccountid|organizationid|orgorworkspace|email|displayname|accountlabel|profilename|conversationtitle|prompt|usermessage|messages|content|attachments|filecontents?|toolinput|tooloutput|toolresult|cookies?)$/iu;

function redactRecord(raw: string, depth: number): string | null {
  let record: unknown;
  try {
    record = JSON.parse(raw);
  } catch {
    return null;
  }
  try {
    return JSON.stringify(
      record,
      (key, value: unknown) => {
        const field = key.replace(/[-_]/gu, "");
        if (
          privateField.test(field) ||
          /token|secret|apikey|password|passwd|authorization|credential|privatekey|vault/iu.test(field)
        )
          return "[REDACTED]";
        if (typeof value !== "string") return value;
        if (value.trimStart().startsWith("{") || value.trimStart().startsWith("[")) {
          if (depth >= 2) return "[REDACTED]";
          return redactRecord(value, depth + 1) ?? redactText(value);
        }
        return redactText(value);
      },
      raw.includes("\n") ? 2 : undefined,
    );
  } catch {
    return '"[REDACTED]"';
  }
}

function redactText(raw: string): string {
  return (
    raw
      // Legacy Host builds appended raw provider text to late account errors.
      .replace(/(\[runtime\] [^:\r\n]+: (?:auth_required|rate_limited|billing_required)):[^\r\n]*/giu, "$1")
      .replace(
        /("(?:accountId|workspaceAccountId|organizationId|orgOrWorkspace|email|displayName|accountLabel|profileName|conversationTitle|prompt|userMessage|fileContents?|toolOutput)"\s*:\s*)"(?:[^"\\]|\\.)*"/giu,
        '$1"[REDACTED]"',
      )
      .replace(/\b[\w.%+-]+@[\w.-]+\.[a-z]{2,}\b/giu, "[REDACTED]")
      // 1. PEM private keys
      .replace(
        /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu,
        "[REDACTED_PRIVATE_KEY]",
      )
      // 2. Authorization headers / typed tokens
      .replace(/\b(Bearer|Basic|Ramulus-Host|Ramulus-Device|Ramulus-Agent)\s+[A-Za-z0-9._~+/-]+=*/giu, "$1 [REDACTED]")
      // 3. HTTP Cookie / Set-Cookie headers & key=value lines
      .replace(/\b((?:Set-)?Cookie)\s*:\s*[^\r\n]+/giu, "$1: [REDACTED]")
      .replace(/("(?:set-)?cookies?"\s*:\s*)(?:"[^"]*"|\[[^\]]*\])/giu, '$1"[REDACTED]"')
      // 4. Known API key prefixes, JWTs, and ramulus-invite tokens
      .replace(
        /\b(sk-ant-[A-Za-z0-9_-]{8,}|sk-proj-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{16,}|ghp_[A-Za-z0-9]{16,}|gho_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/gu,
        "[REDACTED]",
      )
      .replace(/\bramulus-invite:[A-Za-z0-9_-]{6,}\b/giu, "ramulus-invite:[REDACTED]")
      // 5. Vault references and vault key/secret assignments
      .replace(/\bvault:[A-Za-z0-9_.:/-]+/giu, "vault:[REDACTED]")
      .replace(
        /\b(vault(?:[._-]?(?:key|secret|token|pass(?:word)?|data|blob))?)\s*[:=]\s*(?:"[^"]*"|'[^']*'|\S+)/giu,
        "$1=[REDACTED]",
      )
      // 6. RAMULUS_*_TOKEN and general *_TOKEN / *_SECRET / *_API_KEY / *_PASSWORD assignments
      .replace(
        /\b(RAMULUS_[A-Z0-9_]*(?:TOKEN|SECRET|KEY|PASSWORD|COOKIE)[A-Z0-9_]*|[A-Z0-9_]*(?:TOKEN|SECRET|API_KEY|PASSWORD)[A-Z0-9_]*)\s*[:=]\s*(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\s"'&]+)/giu,
        "$1=[REDACTED]",
      )
      // 7. JSON secret fields
      .replace(
        /("(?:[a-z0-9_.-]*(?:token|secret|api[_-]?key|password|passwd|authorization|credential|private[_-]?key|vault(?:[_-]?key)?)[a-z0-9_.-]*)"\s*:\s*)"(?:[^"\\]|\\.)*"/giu,
        '$1"[REDACTED]"',
      )
      // 8. Secret URL query params
      .replace(
        /([?&](?:token|access_token|refresh_token|api_key|apikey|key|secret|password|sig|signature|auth|invite)=)[^&#\s"']+/giu,
        "$1[REDACTED]",
      )
      // 9. Long (48+ char) standalone hex or base64url secrets
      .replace(/(?<![A-Za-z0-9_.-])(?:[0-9a-fA-F]{48,}|[A-Za-z0-9_-]{48,}=*)(?![A-Za-z0-9_.-])/gu, "[REDACTED]")
  );
}

// IEEE 802.3 CRC-32 lookup table for zero-dependency store-mode ZIP generation.
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) {
    crc = (CRC32_TABLE[(crc ^ (data[i] as number)) & 0xff] as number) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function toDosDateTime(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.max(1980, Math.min(2107, date.getFullYear()));
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = Math.floor(date.getSeconds() / 2);
  const dosTime = (hours << 11) | (minutes << 5) | seconds;
  const dosDate = ((year - 1980) << 9) | (month << 5) | day;
  return { dosTime, dosDate };
}

/**
 * Packages entries into a spec-compliant store-mode ZIP archive (UTF-8 filenames + CRC-32).
 */
export function buildZipArchive(entries: readonly ZipEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const safeName = entry.name.replace(/^\/+/, "").replace(/\\/g, "/");
    const nameBuf = Buffer.from(safeName, "utf8");
    const dataBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, "utf8");
    const checksum = crc32(dataBuf);
    const { dosTime, dosDate } = toDosDateTime(entry.mtime ?? new Date());

    // Local File Header (30 bytes + filename)
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed: 2.0
    local.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    local.writeUInt16LE(0, 8); // compression method: STORE
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28); // extra length
    localParts.push(local, nameBuf, dataBuf);

    // Central Directory Header (46 bytes + filename)
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0x0800, 8); // UTF-8 filename flag
    central.writeUInt16LE(0, 10); // compression method: STORE
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(dataBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30); // extra length
    central.writeUInt16LE(0, 32); // comment length
    central.writeUInt16LE(0, 34); // disk number start
    central.writeUInt16LE(0, 36); // internal attrs
    central.writeUInt32LE(0, 38); // external attrs
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + dataBuf.length;
  }

  const centralSize = centralParts.reduce((sum, buf) => sum + buf.length, 0);

  // End of Central Directory Record (22 bytes)
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // central directory start disk
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

async function readTailRedacted(filePath: string, maxBytes = MAX_LOG_TAIL_BYTES): Promise<string | null> {
  let fh: Awaited<ReturnType<typeof open>> | null = null;
  try {
    fh = await open(filePath, "r");
    const info = await fh.stat();
    if (!info.isFile()) return null;
    const length = Math.min(info.size, maxBytes);
    const position = Math.max(0, info.size - length);
    const buf = Buffer.alloc(length);
    if (length > 0) {
      await fh.read(buf, 0, length, position);
    }
    const firstLineEnd = position > 0 ? buf.indexOf(10) : -1;
    const start = position === 0 ? 0 : firstLineEnd < 0 ? length : firstLineEnd + 1;
    const prefix = position > 0 ? `[... truncated first ${position + start} bytes ...]\n` : "";
    return prefix + redactDiagnosticsText(buf.toString("utf8", start));
  } catch {
    return null;
  } finally {
    await fh?.close().catch(() => {});
  }
}

async function listCrashDumps(crashDir: string | null): Promise<{ name: string; size: number; mtime: string }[]> {
  if (!crashDir) return [];
  const results: { name: string; size: number; mtime: string }[] = [];
  async function scan(dir: string, prefix: string, depth: number): Promise<void> {
    if (depth > 2 || results.length >= 64) return;
    let items: string[];
    try {
      items = await readdir(dir);
    } catch {
      return;
    }
    for (const item of items.sort()) {
      if (results.length >= 64) break;
      const full = join(dir, item);
      const info = await stat(full).catch(() => null);
      if (!info) continue;
      const rel = prefix ? `${prefix}/${item}` : item;
      if (info.isDirectory()) {
        await scan(full, rel, depth + 1);
      } else if (info.isFile()) {
        results.push({ name: rel, size: info.size, mtime: info.mtime.toISOString() });
      }
    }
  }
  await scan(crashDir, "", 0);
  return results;
}

export async function collectDiagnosticsEntries(options: CollectDiagnosticsOptions): Promise<ZipEntry[]> {
  const now = options.now ?? new Date();
  const entries: ZipEntry[] = [];

  // 1. OS / Electron / App metadata
  const metadata = {
    generatedAt: now.toISOString(),
    app: {
      name: typeof app?.getName === "function" ? app.getName() : "Ramulus",
      version: typeof app?.getVersion === "function" ? app.getVersion() : "0.0.0",
      isPackaged: Boolean(app?.isPackaged),
    },
    runtime: {
      electron: process.versions.electron ?? null,
      chrome: process.versions.chrome ?? null,
      node: process.versions.node ?? null,
    },
    os: {
      platform: platform(),
      arch: arch(),
      release: release(),
      uptimeSeconds: Math.round(uptime()),
    },
  };
  entries.push({
    name: "metadata.json",
    data: redactDiagnosticsText(`${JSON.stringify(metadata, null, 2)}\n`),
    mtime: now,
  });

  // 2. Host service logs (<RAMULUS_HOME>/host-service/{supervisor,host}.log)
  const hostServiceDir = join(options.ramulusHome, "host-service");
  for (const logName of ["supervisor.log", "host.log"]) {
    const content = await readTailRedacted(join(hostServiceDir, logName));
    if (content !== null) {
      entries.push({ name: `logs/${logName}`, data: content, mtime: now });
    }
  }

  // 3. Desktop logs (<desktopData>/*.log and <desktopData>/logs/*.log)
  let desktopLogCount = 0;
  for (const dirInfo of [
    { dir: options.desktopData, prefix: "logs/desktop" },
    { dir: join(options.desktopData, "logs"), prefix: "logs/desktop" },
  ]) {
    const files = await readdir(dirInfo.dir).catch(() => [] as string[]);
    for (const file of files.sort()) {
      if (desktopLogCount >= MAX_DESKTOP_LOG_FILES) break;
      if (!file.toLowerCase().endsWith(".log")) continue;
      const content = await readTailRedacted(join(dirInfo.dir, file));
      if (content !== null) {
        const entryName = `${dirInfo.prefix}/${file}`;
        if (!entries.some((e) => e.name === entryName)) {
          entries.push({ name: entryName, data: content, mtime: now });
          desktopLogCount += 1;
        }
      }
    }
  }

  // 4. Crash dump inventory (metadata only — never raw heap dumps)
  let crashDir = options.crashDumpsDir;
  if (crashDir === undefined) {
    try {
      crashDir = typeof app?.getPath === "function" ? app.getPath("crashDumps") : join(options.desktopData, "Crashpad");
    } catch {
      crashDir = join(options.desktopData, "Crashpad");
    }
  }
  const crashDumps = await listCrashDumps(crashDir ?? null);
  entries.push({
    name: "crashes/crash-dumps.json",
    data: redactDiagnosticsText(`${JSON.stringify({ count: crashDumps.length, dumps: crashDumps }, null, 2)}\n`),
    mtime: now,
  });

  // 5. Local Host /api/system/doctor snapshot (when connected)
  if (options.getLocalHostDoctor) {
    try {
      const doctor = await options.getLocalHostDoctor();
      if (doctor !== null && doctor !== undefined) {
        entries.push({
          name: "doctor.json",
          data: redactDiagnosticsText(`${JSON.stringify(doctor, null, 2)}\n`),
          mtime: now,
        });
      }
    } catch {
      entries.push({
        name: "doctor-error.json",
        data: `${JSON.stringify({ error: "doctor_unavailable" }, null, 2)}\n`,
        mtime: now,
      });
    }
  }

  return entries;
}

function formatArchiveTimestamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

export async function exportDiagnosticsBundle(
  win: BrowserWindow,
  options: ExportDiagnosticsOptions,
): Promise<DesktopDiagnosticsExportResult> {
  const now = options.now ?? new Date();
  const entries = await collectDiagnosticsEntries({ ...options, now });
  const zipBuffer = buildZipArchive(entries);

  const defaultFilename = `ramulus-diagnostics-${formatArchiveTimestamp(now)}.zip`;
  const showSave = options.showSaveDialog ?? ((target, opts) => dialog.showSaveDialog(target, opts));
  const copy = DESKTOP_MISC_COPY[normalizeDesktopLocale(options.locale)];
  const result = await showSave(win, {
    title: copy.diagTitle,
    defaultPath: defaultFilename,
    filters: [{ name: copy.diagZipFilter, extensions: ["zip"] }],
  });

  if (result.canceled || !result.filePath) {
    return { savedPath: null, filesIncluded: 0 };
  }

  const targetPath = result.filePath;
  const tmpPath = join(dirname(targetPath), `.ramulus-diag-${process.pid}-${randomBytes(6).toString("hex")}.tmp`);
  try {
    await writeFile(tmpPath, zipBuffer, { mode: 0o600, flag: "wx" });
    await rename(tmpPath, targetPath);
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }

  return { savedPath: targetPath, filesIncluded: entries.length };
}
