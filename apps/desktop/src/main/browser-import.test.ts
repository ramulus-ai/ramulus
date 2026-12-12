import { createCipheriv, createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  cookieHostMatchesDomains,
  decryptChromiumCookieValue,
  deriveMacChromiumKey,
  discoverChromiumProfiles,
  extractChromiumBookmarksFromJson,
  normalizeDomainFilters,
  readChromiumCookiesFromDb,
} from "./browser-import.ts";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ramulus-import-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

function encryptMacChromiumCookie(plainText: string, key: Buffer, hostKey?: string): Buffer {
  const iv = Buffer.alloc(16, 0x20);
  const cipher = createCipheriv("aes-128-cbc", key, iv);
  const payload = hostKey
    ? Buffer.concat([createHash("sha256").update(hostKey, "utf8").digest(), Buffer.from(plainText, "utf8")])
    : Buffer.from(plainText, "utf8");
  return Buffer.concat([Buffer.from("v10", "utf8"), cipher.update(payload), cipher.final()]);
}

describe("local browser import helpers", () => {
  it("normalizes and matches domain filters including subdomains", () => {
    const filters = normalizeDomainFilters(["https://www.github.com/org/repo", ".linear.app ", "localhost:5173"]);
    expect(filters).toEqual(["www.github.com", "linear.app", "localhost"]);
    expect(cookieHostMatchesDomains(".linear.app", filters)).toBe(true);
    expect(cookieHostMatchesDomains("api.linear.app", filters)).toBe(true);
    expect(cookieHostMatchesDomains("github.com", filters)).toBe(true);
    expect(cookieHostMatchesDomains("evil-linear.app", filters)).toBe(false);
    expect(cookieHostMatchesDomains("example.com", [])).toBe(true);
  });

  it("decrypts macOS Chromium v10 cookies for both legacy (<v24) and hashed-host (v24+) schemas", () => {
    const key = deriveMacChromiumKey("synthetic-test-keychain-secret");
    const legacyEnc = encryptMacChromiumCookie("tok_legacy_123", key);
    expect(decryptChromiumCookieValue(legacyEnc, key, ".github.com", "cbc", 23)).toBe("tok_legacy_123");

    const v24Enc = encryptMacChromiumCookie("tok_v24_xyz", key, ".github.com");
    expect(decryptChromiumCookieValue(v24Enc, key, ".github.com", "cbc", 24)).toBe("tok_v24_xyz");

    // Windows Chrome App-Bound v20 cookies are cleanly ignored instead of throwing
    expect(decryptChromiumCookieValue(Buffer.from("v20opaque-blob"), key, ".github.com", "gcm", 24)).toBeNull();
  });

  it("discovers Chromium profiles from Local State and directory layout without mutating source files", async () => {
    const root = await makeTempDir();
    await mkdir(join(root, "Default", "Network"), { recursive: true });
    await mkdir(join(root, "Profile 1"), { recursive: true });
    await writeFile(join(root, "Default", "Network", "Cookies"), "placeholder");
    await writeFile(
      join(root, "Default", "Bookmarks"),
      JSON.stringify({
        roots: {
          bookmark_bar: {
            type: "folder",
            children: [
              { type: "url", name: "GitHub", url: "https://github.com" },
              { type: "url", name: "Bad", url: "javascript:alert(1)" },
            ],
          },
        },
      }),
    );
    await writeFile(join(root, "Profile 1", "Cookies"), "placeholder");
    await writeFile(
      join(root, "Local State"),
      JSON.stringify({
        profile: {
          info_cache: {
            Default: { name: "Personal", user_name: "alice@example.com" },
            "Profile 1": { name: "Work", user_name: "alice@acme.dev" },
            "../escape": { name: "Malicious" },
          },
        },
      }),
    );

    const profiles = await discoverChromiumProfiles(root);
    expect(profiles).toEqual([
      {
        id: "Default",
        name: "Personal",
        email: "alice@example.com",
        hasCookies: true,
        hasBookmarks: true,
        bookmarkCount: 1,
      },
      {
        id: "Profile 1",
        name: "Work",
        email: "alice@acme.dev",
        hasCookies: true,
        hasBookmarks: false,
      },
    ]);
  });

  it("extracts valid deduplicated HTTP(S) bookmarks from Chromium Bookmarks JSON", () => {
    const bookmarks = extractChromiumBookmarksFromJson({
      roots: {
        bookmark_bar: {
          type: "folder",
          children: [
            { type: "url", name: "Docs", url: "https://ramulus.dev/docs" },
            {
              type: "folder",
              children: [
                { type: "url", name: "Docs Dup", url: "https://ramulus.dev/docs" },
                { type: "url", name: "Linear", url: "https://linear.app" },
                { type: "url", name: "File", url: "file:///etc/passwd" },
              ],
            },
          ],
        },
      },
    });
    expect(bookmarks).toEqual([
      { url: "https://ramulus.dev/docs", title: "Docs" },
      { url: "https://linear.app/", title: "Linear" },
    ]);
  });

  it("reads and decrypts cookies from a read-only SQLite copy with domain and expiry filtering", async () => {
    const dir = await makeTempDir();
    const dbPath = join(dir, "Cookies");
    const key = deriveMacChromiumKey("my-secret-pass");
    const futureWebkit = BigInt(Math.floor(Date.now() / 1000) + 11_644_473_600 + 3600) * 1_000_000n;
    const pastWebkit = BigInt(Math.floor(Date.now() / 1000) + 11_644_473_600 - 3600) * 1_000_000n;

    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
      INSERT INTO meta (key, value) VALUES ('version', '24');
      CREATE TABLE cookies (
        host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB,
        path TEXT, expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, samesite INTEGER
      );
    `);
    const ins = db.prepare("INSERT INTO cookies VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
    ins.run(
      ".github.com",
      "_gh_sess",
      "",
      encryptMacChromiumCookie("gh_secret_val", key, ".github.com"),
      "/",
      futureWebkit,
      1,
      1,
      1,
    );
    ins.run(
      ".github.com",
      "expired_tok",
      "",
      encryptMacChromiumCookie("old", key, ".github.com"),
      "/",
      pastWebkit,
      1,
      0,
      1,
    );
    ins.run("example.com", "other_site", "plain_val", Buffer.alloc(0), "/", futureWebkit, 1, 0, 2);
    db.close();

    const ghOnly = await readChromiumCookiesFromDb(dbPath, key, "cbc", ["github.com"]);
    expect(ghOnly.cookies).toHaveLength(1);
    expect(ghOnly.cookies[0]).toMatchObject({
      url: "https://github.com/",
      domain: ".github.com",
      name: "_gh_sess",
      value: "gh_secret_val",
      secure: true,
      httpOnly: true,
      sameSite: "lax",
    });
    expect(ghOnly.skipped).toBe(1); // expired_tok skipped

    const allSites = await readChromiumCookiesFromDb(dbPath, key, "cbc");
    expect(allSites.cookies.map((c) => c.name)).toEqual(["_gh_sess", "other_site"]);
  });
});
