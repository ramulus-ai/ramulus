// Local desktop browser discovery & read-only cookie/bookmark import.
// Reads temporary read-only copies of local browser databases and uses standard OS-consented
// credential lookup (macOS Keychain / Windows DPAPI) without modifying any external browser profile.
import { execFile } from "node:child_process";
import { createDecipheriv, createHash, pbkdf2Sync } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import type { Locale } from "@ramulus/i18n/runtime";
import type {
  BrowserLocalImportRequest,
  BrowserLocalImportResult,
  DetectedBrowserBrand,
  DetectedBrowserProfile,
  DetectedLocalBrowser,
} from "@ramulus/workbench-ui";
import { DESKTOP_MISC_COPY, normalizeDesktopLocale } from "./i18n.ts";
import { webLink } from "./renderer-url.ts";

const execFileAsync = promisify(execFile);

const WEBKIT_EPOCH_OFFSET_SEC = 11_644_473_600;
const CHROME_MAC_IV = Buffer.alloc(16, 0x20);
const MAX_IMPORT_BOOKMARKS = 400;
const MAX_IMPORT_COOKIES = 4000;

export interface ImportedCookieRecord {
  url: string;
  name: string;
  value: string;
  domain?: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  expirationDate?: number;
  sameSite?: "unspecified" | "no_restriction" | "lax" | "strict";
}

export interface ImportedBookmarkRecord {
  url: string;
  title: string;
  favicon?: string | null;
}

interface BrowserInstallSpec {
  id: DetectedBrowserBrand;
  name: string;
  family: "chromium" | "firefox";
  userDataDir: string;
  keychainService?: string;
  keychainAccount?: string;
}

function defaultBrowserSpecs(platform = process.platform, home = homedir(), env = process.env): BrowserInstallSpec[] {
  if (platform === "darwin") {
    const appSupport = join(home, "Library", "Application Support");
    return [
      {
        id: "chrome",
        name: "Google Chrome",
        family: "chromium",
        userDataDir: join(appSupport, "Google", "Chrome"),
        keychainService: "Chrome Safe Storage",
        keychainAccount: "Chrome",
      },
      {
        id: "arc",
        name: "Arc",
        family: "chromium",
        userDataDir: join(appSupport, "Arc", "User Data"),
        keychainService: "Arc Safe Storage",
        keychainAccount: "Arc",
      },
      {
        id: "dia",
        name: "Dia",
        family: "chromium",
        userDataDir: join(appSupport, "Dia", "User Data"),
        keychainService: "Dia Safe Storage",
        keychainAccount: "Dia",
      },
      {
        id: "brave",
        name: "Brave",
        family: "chromium",
        userDataDir: join(appSupport, "BraveSoftware", "Brave-Browser"),
        keychainService: "Brave Safe Storage",
        keychainAccount: "Brave",
      },
      {
        id: "edge",
        name: "Microsoft Edge",
        family: "chromium",
        userDataDir: join(appSupport, "Microsoft Edge"),
        keychainService: "Microsoft Edge Safe Storage",
        keychainAccount: "Microsoft Edge",
      },
      {
        id: "vivaldi",
        name: "Vivaldi",
        family: "chromium",
        userDataDir: join(appSupport, "Vivaldi"),
        keychainService: "Vivaldi Safe Storage",
        keychainAccount: "Vivaldi",
      },
      {
        id: "chrome-canary",
        name: "Chrome Canary",
        family: "chromium",
        userDataDir: join(appSupport, "Google", "Chrome Canary"),
        keychainService: "Chrome Safe Storage",
        keychainAccount: "Chrome Canary",
      },
      {
        id: "chrome-beta",
        name: "Chrome Beta",
        family: "chromium",
        userDataDir: join(appSupport, "Google", "Chrome Beta"),
        keychainService: "Chrome Safe Storage",
        keychainAccount: "Chrome",
      },
      {
        id: "chromium",
        name: "Chromium",
        family: "chromium",
        userDataDir: join(appSupport, "Chromium"),
        keychainService: "Chromium Safe Storage",
        keychainAccount: "Chromium",
      },
      {
        id: "firefox",
        name: "Firefox",
        family: "firefox",
        userDataDir: join(appSupport, "Firefox"),
      },
    ];
  }
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA || join(home, "AppData", "Local");
    const appData = env.APPDATA || join(home, "AppData", "Roaming");
    return [
      {
        id: "chrome",
        name: "Google Chrome",
        family: "chromium",
        userDataDir: join(localAppData, "Google", "Chrome", "User Data"),
      },
      {
        id: "edge",
        name: "Microsoft Edge",
        family: "chromium",
        userDataDir: join(localAppData, "Microsoft", "Edge", "User Data"),
      },
      {
        id: "brave",
        name: "Brave",
        family: "chromium",
        userDataDir: join(localAppData, "BraveSoftware", "Brave-Browser", "User Data"),
      },
      {
        id: "arc",
        name: "Arc",
        family: "chromium",
        userDataDir: join(
          localAppData,
          "Packages",
          "TheBrowserCompany.Arc_ttt1ap7aakyb4",
          "LocalCache",
          "Local",
          "Arc",
          "User Data",
        ),
      },
      {
        id: "vivaldi",
        name: "Vivaldi",
        family: "chromium",
        userDataDir: join(localAppData, "Vivaldi", "User Data"),
      },
      {
        id: "chromium",
        name: "Chromium",
        family: "chromium",
        userDataDir: join(localAppData, "Chromium", "User Data"),
      },
      {
        id: "firefox",
        name: "Firefox",
        family: "firefox",
        userDataDir: join(appData, "Mozilla", "Firefox"),
      },
    ];
  }
  const configDir = env.XDG_CONFIG_HOME || join(home, ".config");
  return [
    {
      id: "chrome",
      name: "Google Chrome",
      family: "chromium",
      userDataDir: join(configDir, "google-chrome"),
    },
    {
      id: "brave",
      name: "Brave",
      family: "chromium",
      userDataDir: join(configDir, "BraveSoftware", "Brave-Browser"),
    },
    {
      id: "edge",
      name: "Microsoft Edge",
      family: "chromium",
      userDataDir: join(configDir, "microsoft-edge"),
    },
    {
      id: "vivaldi",
      name: "Vivaldi",
      family: "chromium",
      userDataDir: join(configDir, "vivaldi"),
    },
    {
      id: "chromium",
      name: "Chromium",
      family: "chromium",
      userDataDir: join(configDir, "chromium"),
    },
    {
      id: "firefox",
      name: "Firefox",
      family: "firefox",
      userDataDir: join(home, ".mozilla", "firefox"),
    },
  ];
}

function chromiumCookieDbPath(profileDir: string): string | null {
  const networkPath = join(profileDir, "Network", "Cookies");
  if (existsSync(networkPath)) return networkPath;
  const rootPath = join(profileDir, "Cookies");
  if (existsSync(rootPath)) return rootPath;
  return null;
}

export function extractChromiumBookmarksFromJson(raw: unknown, max = MAX_IMPORT_BOOKMARKS): ImportedBookmarkRecord[] {
  if (!raw || typeof raw !== "object") return [];
  const roots = (raw as { roots?: Record<string, unknown> }).roots;
  if (!roots || typeof roots !== "object") return [];
  const results: ImportedBookmarkRecord[] = [];
  const seen = new Set<string>();

  const walk = (node: unknown) => {
    if (!node || typeof node !== "object" || results.length >= max) return;
    const rec = node as { type?: unknown; url?: unknown; name?: unknown; children?: unknown };
    if (rec.type === "url" && typeof rec.url === "string") {
      const safe = webLink(rec.url);
      if (safe && !seen.has(safe)) {
        seen.add(safe);
        const title =
          typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : (URL.parse(safe)?.host ?? safe);
        results.push({ url: safe, title });
      }
      return;
    }
    if (Array.isArray(rec.children)) {
      for (const child of rec.children) {
        if (results.length >= max) break;
        walk(child);
      }
    }
  };

  for (const key of ["bookmark_bar", "other", "synced"]) {
    if (key in roots) walk(roots[key]);
  }
  return results;
}

async function countChromiumBookmarks(bookmarksPath: string): Promise<number | null> {
  try {
    const text = await readFile(bookmarksPath, "utf8");
    return extractChromiumBookmarksFromJson(JSON.parse(text)).length;
  } catch {
    return null;
  }
}

export async function discoverChromiumProfiles(userDataDir: string): Promise<DetectedBrowserProfile[]> {
  if (!existsSync(userDataDir)) return [];
  let infoCache: Record<string, Record<string, unknown>> = {};
  try {
    const raw = JSON.parse(await readFile(join(userDataDir, "Local State"), "utf8")) as {
      profile?: { info_cache?: Record<string, Record<string, unknown>> };
    };
    if (raw?.profile?.info_cache && typeof raw.profile.info_cache === "object") {
      infoCache = raw.profile.info_cache;
    }
  } catch {
    // Missing or unreadable Local State; fall back to scanning directories.
  }

  const dirNames = new Set<string>(Object.keys(infoCache));
  try {
    const entries = await readdir(userDataDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name === "Default" || /^Profile \d+$/u.test(entry.name)) {
        dirNames.add(entry.name);
      }
    }
  } catch {
    return [];
  }

  const profiles: DetectedBrowserProfile[] = [];
  for (const dirName of dirNames) {
    // Reject any path traversal in Local State keys.
    if (!dirName || dirName.includes("/") || dirName.includes("\\") || dirName.includes("..")) continue;
    const profileDir = join(userDataDir, dirName);
    if (!existsSync(profileDir)) continue;
    const cookiePath = chromiumCookieDbPath(profileDir);
    const bookmarksPath = join(profileDir, "Bookmarks");
    const hasCookies = Boolean(cookiePath);
    const hasBookmarks = existsSync(bookmarksPath);
    if (!hasCookies && !hasBookmarks) continue;
    const info = infoCache[dirName];
    const displayName =
      (typeof info?.name === "string" && info.name.trim()) ||
      (typeof info?.shortcut_name === "string" && info.shortcut_name.trim()) ||
      (typeof info?.gaia_name === "string" && info.gaia_name.trim()) ||
      dirName;
    const email = typeof info?.user_name === "string" && info.user_name.trim() ? info.user_name.trim() : null;
    const bookmarkCount = hasBookmarks ? await countChromiumBookmarks(bookmarksPath) : null;
    profiles.push({
      id: dirName,
      name: displayName,
      ...(email ? { email } : {}),
      hasCookies,
      hasBookmarks,
      ...(bookmarkCount !== null ? { bookmarkCount } : {}),
    });
  }

  return profiles.sort((a, b) => {
    if (a.id === "Default") return -1;
    if (b.id === "Default") return 1;
    return a.name.localeCompare(b.name);
  });
}

async function discoverFirefoxProfiles(userDataDir: string): Promise<DetectedBrowserProfile[]> {
  if (!existsSync(userDataDir)) return [];
  const profilesDir = existsSync(join(userDataDir, "Profiles")) ? join(userDataDir, "Profiles") : userDataDir;
  const entries = await readdir(profilesDir, { withFileTypes: true }).catch(() => null);
  if (!entries) return [];
  const profiles: DetectedBrowserProfile[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = join(profilesDir, entry.name);
    const hasCookies = existsSync(join(dir, "cookies.sqlite"));
    const hasBookmarks = existsSync(join(dir, "places.sqlite"));
    if (!hasCookies && !hasBookmarks) continue;
    const dotIdx = entry.name.indexOf(".");
    const label = dotIdx > 0 ? entry.name.slice(dotIdx + 1) : entry.name;
    profiles.push({
      id: entry.name,
      name: label || entry.name,
      hasCookies,
      hasBookmarks,
    });
  }
  return profiles.sort((a, b) => {
    const aDef = a.name.includes("default-release") ? 0 : 1;
    const bDef = b.name.includes("default-release") ? 0 : 1;
    return aDef - bDef || a.name.localeCompare(b.name);
  });
}

export async function detectLocalBrowsers(opts?: {
  platform?: NodeJS.Platform;
  home?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<DetectedLocalBrowser[]> {
  const platform = opts?.platform ?? process.platform;
  const specs = defaultBrowserSpecs(platform, opts?.home ?? homedir(), opts?.env ?? process.env);
  const found: DetectedLocalBrowser[] = [];
  for (const spec of specs) {
    const profiles =
      spec.family === "firefox"
        ? await discoverFirefoxProfiles(spec.userDataDir)
        : await discoverChromiumProfiles(spec.userDataDir);
    if (!profiles.length) continue;
    found.push({
      id: spec.id,
      name: spec.name,
      family: spec.family,
      requiresKeychain: platform === "darwin" && spec.family === "chromium",
      profiles,
    });
  }
  return found;
}

export function normalizeDomainFilters(domains?: readonly string[]): string[] {
  if (!domains?.length) return [];
  const out = new Set<string>();
  for (const raw of domains) {
    const trimmed = raw.trim().toLowerCase();
    if (!trimmed) continue;
    let host = trimmed;
    if (host.includes("://")) {
      host = URL.parse(host)?.hostname.toLowerCase() ?? "";
    } else {
      host = host.split(/[/?#:]/u)[0] ?? "";
    }
    host = host.replace(/^\.+|\.+$/gu, "");
    if (host) out.add(host);
  }
  return [...out];
}

export function cookieHostMatchesDomains(hostKey: string, filters: readonly string[]): boolean {
  if (!filters.length) return true;
  const cleanHost = hostKey
    .trim()
    .toLowerCase()
    .replace(/^\.+|\.+$/gu, "");
  if (!cleanHost) return false;
  for (const filter of filters) {
    if (cleanHost === filter || cleanHost.endsWith(`.${filter}`) || filter.endsWith(`.${cleanHost}`)) {
      return true;
    }
  }
  return false;
}

export function deriveMacChromiumKey(secret: string): Buffer {
  return pbkdf2Sync(secret, "saltysalt", 1003, 16, "sha1");
}

export function deriveLinuxChromiumKey(secret = "peanuts"): Buffer {
  return pbkdf2Sync(secret, "saltysalt", 1, 16, "sha1");
}

export function decryptChromiumCookieValue(
  encrypted: Uint8Array | Buffer,
  key: Buffer,
  hostKey: string,
  mode: "cbc" | "gcm",
  dbVersion = 0,
): string | null {
  const buf = Buffer.isBuffer(encrypted) ? encrypted : Buffer.from(encrypted);
  if (buf.length === 0) return "";
  const prefix = buf.subarray(0, 3).toString("utf8");
  if (prefix === "v20") {
    // Chrome App-Bound Encryption on Windows is bound to Chrome's elevation service.
    return null;
  }
  const hasVersionPrefix = prefix === "v10" || prefix === "v11";
  const payload = hasVersionPrefix ? buf.subarray(3) : buf;
  if (!payload.length) return "";

  let decrypted: Buffer;
  try {
    if (mode === "gcm") {
      if (payload.length < 28) return null;
      const iv = payload.subarray(0, 12);
      const tag = payload.subarray(payload.length - 16);
      const ciphertext = payload.subarray(12, payload.length - 16);
      const decipher = createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAuthTag(tag);
      decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } else {
      const decipher = createDecipheriv("aes-128-cbc", key, CHROME_MAC_IV);
      decrypted = Buffer.concat([decipher.update(payload), decipher.final()]);
    }
  } catch {
    return null;
  }

  // Chromium cookie DB v24+ prepends SHA-256(host_key) (32 bytes) to the plaintext before encrypting.
  if (decrypted.length >= 32) {
    const hostHash = createHash("sha256").update(hostKey, "utf8").digest();
    if (decrypted.subarray(0, 32).equals(hostHash)) {
      decrypted = decrypted.subarray(32);
    } else if (dbVersion >= 24 && decrypted.length > 32) {
      // Check without leading dot if host_key normalized differently.
      const altHash = createHash("sha256").update(hostKey.replace(/^\.+/u, ""), "utf8").digest();
      if (decrypted.subarray(0, 32).equals(altHash)) {
        decrypted = decrypted.subarray(32);
      }
    }
  }

  return decrypted.toString("utf8");
}

function mapChromiumSameSite(value: unknown): ImportedCookieRecord["sameSite"] | undefined {
  switch (value) {
    case 0:
      return "no_restriction";
    case 1:
      return "lax";
    case 2:
      return "strict";
    case -1:
      return "unspecified";
    default:
      return undefined;
  }
}

function cookieUrlFromHost(hostKey: string, path: string, secure: boolean): string | null {
  const host = hostKey.replace(/^\.+/, "").trim();
  if (!host || /[\s/@:?#\\]/u.test(host)) return null;
  const cleanPath = path.startsWith("/") ? path : `/${path}`;
  const parsed = URL.parse(`${secure ? "https" : "http"}://${host}${cleanPath}`);
  return parsed ? parsed.href : null;
}

async function lookupMacKeychainSecret(
  service: string,
  account?: string,
): Promise<{ secret: string | null; denied: boolean }> {
  const attempts: string[][] = [];
  if (account) attempts.push(["find-generic-password", "-w", "-s", service, "-a", account]);
  attempts.push(["find-generic-password", "-w", "-s", service]);

  let sawDenied = false;
  for (const args of attempts) {
    try {
      const { stdout } = await execFileAsync("security", args, { timeout: 30_000, maxBuffer: 64 * 1024 });
      const secret = stdout.replace(/\r?\n$/u, "");
      if (secret) return { secret, denied: false };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const stderr =
        typeof (err as { stderr?: unknown })?.stderr === "string" ? String((err as { stderr?: string }).stderr) : "";
      const combined = `${msg} ${stderr}`.toLowerCase();
      if (
        combined.includes("denied") ||
        combined.includes("canceled") ||
        combined.includes("cancelled") ||
        combined.includes("user interaction is not allowed") ||
        combined.includes("errsecauthfailed")
      ) {
        sawDenied = true;
      }
    }
  }
  return { secret: null, denied: sawDenied };
}

async function lookupWindowsChromiumKey(userDataDir: string): Promise<Buffer | null> {
  try {
    const raw = JSON.parse(await readFile(join(userDataDir, "Local State"), "utf8")) as {
      os_crypt?: { encrypted_key?: unknown };
    };
    const b64 = typeof raw?.os_crypt?.encrypted_key === "string" ? raw.os_crypt.encrypted_key : "";
    if (!b64) return null;
    const decoded = Buffer.from(b64, "base64");
    if (decoded.subarray(0, 5).toString("utf8") !== "DPAPI") return null;
    const encryptedBlob = decoded.subarray(5).toString("base64");
    const ps = [
      "Add-Type -AssemblyName System.Security;",
      `$b = [Convert]::FromBase64String('${encryptedBlob}');`,
      "$p = [System.Security.Cryptography.ProtectedData]::Unprotect($b, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser);",
      "[Convert]::ToBase64String($p)",
    ].join(" ");
    const { stdout } = await execFileAsync("powershell", ["-NoProfile", "-NonInteractive", "-Command", ps], {
      timeout: 15_000,
      windowsHide: true,
    });
    const out = stdout.trim();
    return out ? Buffer.from(out, "base64") : null;
  } catch {
    return null;
  }
}

async function copySqliteToTemp(dbPath: string): Promise<{ dir: string; copyPath: string }> {
  const dir = await mkdtemp(join(tmpdir(), "ramulus-browser-import-"));
  const copyPath = join(dir, "db.sqlite");
  await copyFile(dbPath, copyPath);
  for (const suffix of ["-wal", "-shm"]) {
    const sidecar = `${dbPath}${suffix}`;
    if (existsSync(sidecar)) {
      await copyFile(sidecar, `${copyPath}${suffix}`).catch(() => {});
    }
  }
  return { dir, copyPath };
}

export async function readChromiumCookiesFromDb(
  dbPath: string,
  key: Buffer | null,
  mode: "cbc" | "gcm",
  domains?: readonly string[],
): Promise<{ cookies: ImportedCookieRecord[]; skipped: number; appBoundSkipped: number }> {
  const filters = normalizeDomainFilters(domains);
  const { dir, copyPath } = await copySqliteToTemp(dbPath);
  const cookies: ImportedCookieRecord[] = [];
  let skipped = 0;
  let appBoundSkipped = 0;
  const nowSec = Math.floor(Date.now() / 1000);

  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(copyPath, { readOnly: true });
    let dbVersion = 0;
    try {
      const metaRow = db.prepare("SELECT value FROM meta WHERE key = 'version'").get() as
        | { value?: unknown }
        | undefined;
      dbVersion = Number(metaRow?.value ?? 0) || 0;
    } catch {
      dbVersion = 0;
    }

    const rows = db
      .prepare(
        "SELECT host_key, name, value, encrypted_value, path, CAST(expires_utc / 1000000 AS INTEGER) AS expires_sec, is_secure, is_httponly, samesite FROM cookies",
      )
      .all() as Array<{
      host_key: string;
      name: string;
      value: string | null;
      encrypted_value: Uint8Array | null;
      path: string | null;
      expires_sec: number | bigint | null;
      is_secure: number | null;
      is_httponly: number | null;
      samesite: number | null;
    }>;

    for (const row of rows) {
      if (cookies.length >= MAX_IMPORT_COOKIES) break;
      const hostKey = typeof row.host_key === "string" ? row.host_key.trim() : "";
      const name = typeof row.name === "string" ? row.name.trim() : "";
      if (!hostKey || !name) {
        skipped += 1;
        continue;
      }
      if (!cookieHostMatchesDomains(hostKey, filters)) continue;

      const rawExpSec = typeof row.expires_sec === "bigint" ? Number(row.expires_sec) : Number(row.expires_sec ?? 0);
      const expirationDate =
        Number.isFinite(rawExpSec) && rawExpSec > WEBKIT_EPOCH_OFFSET_SEC
          ? Math.floor(rawExpSec - WEBKIT_EPOCH_OFFSET_SEC)
          : undefined;
      if (expirationDate !== undefined && expirationDate > 0 && expirationDate < nowSec) {
        skipped += 1;
        continue;
      }

      let value = typeof row.value === "string" ? row.value : "";
      if (!value && row.encrypted_value && row.encrypted_value.byteLength > 0) {
        const prefix = Buffer.from(row.encrypted_value.subarray(0, 3)).toString("utf8");
        if (prefix === "v20") {
          appBoundSkipped += 1;
          skipped += 1;
          continue;
        }
        if (!key) {
          skipped += 1;
          continue;
        }
        const dec = decryptChromiumCookieValue(row.encrypted_value, key, hostKey, mode, dbVersion);
        if (dec === null) {
          skipped += 1;
          continue;
        }
        value = dec;
      }

      const secure = Boolean(row.is_secure);
      const path = typeof row.path === "string" && row.path.trim() ? row.path.trim() : "/";
      const url = cookieUrlFromHost(hostKey, path, secure);
      if (!url) {
        skipped += 1;
        continue;
      }
      const sameSite = mapChromiumSameSite(row.samesite);
      const isHostOnly = !hostKey.startsWith(".");
      cookies.push({
        url,
        name,
        value,
        ...(isHostOnly ? {} : { domain: hostKey }),
        path,
        secure,
        httpOnly: Boolean(row.is_httponly),
        ...(expirationDate && expirationDate > 0 ? { expirationDate } : {}),
        ...(sameSite ? { sameSite } : {}),
      });
    }
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors
    }
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }

  return { cookies, skipped, appBoundSkipped };
}

async function readFirefoxCookiesFromDb(
  dbPath: string,
  domains?: readonly string[],
): Promise<{ cookies: ImportedCookieRecord[]; skipped: number }> {
  const filters = normalizeDomainFilters(domains);
  const { dir, copyPath } = await copySqliteToTemp(dbPath);
  const cookies: ImportedCookieRecord[] = [];
  let skipped = 0;
  const nowSec = Math.floor(Date.now() / 1000);

  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(copyPath, { readOnly: true });
    const rows = db
      .prepare("SELECT host, name, value, path, expiry, isSecure, isHttpOnly, sameSite FROM moz_cookies")
      .all() as Array<{
      host: string;
      name: string;
      value: string | null;
      path: string | null;
      expiry: number | bigint | null;
      isSecure: number | null;
      isHttpOnly: number | null;
      sameSite: number | null;
    }>;
    for (const row of rows) {
      if (cookies.length >= MAX_IMPORT_COOKIES) break;
      const host = typeof row.host === "string" ? row.host.trim() : "";
      const name = typeof row.name === "string" ? row.name.trim() : "";
      if (!host || !name) {
        skipped += 1;
        continue;
      }
      if (!cookieHostMatchesDomains(host, filters)) continue;
      const exp = typeof row.expiry === "bigint" ? Number(row.expiry) : Number(row.expiry ?? 0);
      if (Number.isFinite(exp) && exp > 0 && exp < nowSec) {
        skipped += 1;
        continue;
      }
      const secure = Boolean(row.isSecure);
      const path = typeof row.path === "string" && row.path.trim() ? row.path.trim() : "/";
      const url = cookieUrlFromHost(host, path, secure);
      if (!url) {
        skipped += 1;
        continue;
      }
      const sameSite = mapChromiumSameSite(row.sameSite);
      const isHostOnly = !host.startsWith(".");
      cookies.push({
        url,
        name,
        value: typeof row.value === "string" ? row.value : "",
        ...(isHostOnly ? {} : { domain: host }),
        path,
        secure,
        httpOnly: Boolean(row.isHttpOnly),
        ...(Number.isFinite(exp) && exp > 0 ? { expirationDate: Math.floor(exp) } : {}),
        ...(sameSite ? { sameSite } : {}),
      });
    }
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  return { cookies, skipped };
}

async function readFirefoxBookmarksFromDb(dbPath: string): Promise<ImportedBookmarkRecord[]> {
  const { dir, copyPath } = await copySqliteToTemp(dbPath);
  const bookmarks: ImportedBookmarkRecord[] = [];
  const seen = new Set<string>();
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(copyPath, { readOnly: true });
    const rows = db
      .prepare(
        `SELECT p.url AS url, COALESCE(b.title, p.title, '') AS title
         FROM moz_bookmarks b
         JOIN moz_places p ON b.fk = p.id
         WHERE b.type = 1 AND p.url LIKE 'http%'
         ORDER BY b.dateAdded DESC
         LIMIT ?`,
      )
      .all(MAX_IMPORT_BOOKMARKS) as Array<{ url?: string; title?: string }>;
    for (const row of rows) {
      const safe = typeof row.url === "string" ? webLink(row.url) : null;
      if (!safe || seen.has(safe)) continue;
      seen.add(safe);
      bookmarks.push({
        url: safe,
        title: (row.title ?? "").trim() || URL.parse(safe)?.host || safe,
      });
    }
  } catch {
    // Best-effort bookmarks read.
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  return bookmarks;
}

export async function importFromLocalBrowser(
  request: BrowserLocalImportRequest,
  setCookie: (cookie: ImportedCookieRecord) => Promise<void>,
  opts?: { platform?: NodeJS.Platform; home?: string; env?: NodeJS.ProcessEnv; locale?: Locale },
): Promise<BrowserLocalImportResult> {
  const platform = opts?.platform ?? process.platform;
  const copy = DESKTOP_MISC_COPY[normalizeDesktopLocale(opts?.locale)];
  const specs = defaultBrowserSpecs(platform, opts?.home ?? homedir(), opts?.env ?? process.env);
  const spec = specs.find((s) => s.id === request.browserId);
  if (!spec || !existsSync(spec.userDataDir)) {
    return {
      cookiesImported: 0,
      cookiesSkipped: 0,
      bookmarks: [],
      warnings: [],
      error: copy.browserNotFound,
    };
  }
  const profileId = request.sourceProfileId.trim();
  if (!profileId || profileId.includes("/") || profileId.includes("\\") || profileId.includes("..")) {
    return {
      cookiesImported: 0,
      cookiesSkipped: 0,
      bookmarks: [],
      warnings: [],
      error: copy.browserInvalidProfile,
    };
  }

  const profileDir =
    spec.family === "firefox"
      ? join(
          existsSync(join(spec.userDataDir, "Profiles")) ? join(spec.userDataDir, "Profiles") : spec.userDataDir,
          profileId,
        )
      : join(spec.userDataDir, profileId);

  if (!existsSync(profileDir)) {
    return {
      cookiesImported: 0,
      cookiesSkipped: 0,
      bookmarks: [],
      warnings: [],
      error: copy.browserProfileNotFound,
    };
  }

  const warnings: string[] = [];
  let bookmarks: ImportedBookmarkRecord[] = [];
  let cookiesImported = 0;
  let cookiesSkipped = 0;

  if (request.importBookmarks) {
    if (spec.family === "firefox") {
      const placesPath = join(profileDir, "places.sqlite");
      if (existsSync(placesPath)) {
        bookmarks = await readFirefoxBookmarksFromDb(placesPath);
      }
    } else {
      const bmPath = join(profileDir, "Bookmarks");
      if (existsSync(bmPath)) {
        try {
          const parsed = JSON.parse(await readFile(bmPath, "utf8"));
          bookmarks = extractChromiumBookmarksFromJson(parsed);
        } catch {
          warnings.push(copy.browserBookmarksParseWarn);
        }
      }
    }
  }

  if (request.importCookies) {
    if (spec.family === "firefox") {
      const cookieDb = join(profileDir, "cookies.sqlite");
      if (existsSync(cookieDb)) {
        const read = await readFirefoxCookiesFromDb(cookieDb, request.domains);
        cookiesSkipped += read.skipped;
        for (const cookie of read.cookies) {
          try {
            await setCookie(cookie);
            cookiesImported += 1;
          } catch {
            cookiesSkipped += 1;
          }
        }
      }
    } else {
      const cookieDb = chromiumCookieDbPath(profileDir);
      if (cookieDb) {
        let key: Buffer | null = null;
        let mode: "cbc" | "gcm" = "cbc";
        if (platform === "darwin") {
          const res = await lookupMacKeychainSecret(
            spec.keychainService ?? `${spec.name} Safe Storage`,
            spec.keychainAccount,
          );
          if (!res.secret) {
            return {
              cookiesImported: 0,
              cookiesSkipped: 0,
              bookmarks,
              warnings,
              keychainDenied: res.denied,
              error: res.denied ? copy.browserKeychainDenied : copy.browserKeychainFailed(spec.name),
            };
          }
          key = deriveMacChromiumKey(res.secret);
          mode = "cbc";
        } else if (platform === "win32") {
          key = await lookupWindowsChromiumKey(spec.userDataDir);
          mode = "gcm";
          if (!key) {
            warnings.push(copy.browserDpapiWarn(spec.name));
          }
        } else {
          key = deriveLinuxChromiumKey("peanuts");
          mode = "cbc";
        }

        const read = await readChromiumCookiesFromDb(cookieDb, key, mode, request.domains);
        cookiesSkipped += read.skipped;
        if (read.appBoundSkipped > 0) {
          warnings.push(copy.browserAppBoundWarn(read.appBoundSkipped));
        }
        for (const cookie of read.cookies) {
          try {
            await setCookie(cookie);
            cookiesImported += 1;
          } catch {
            cookiesSkipped += 1;
          }
        }
      }
    }
  }

  return {
    cookiesImported,
    cookiesSkipped,
    bookmarks,
    warnings,
    error: null,
  };
}
