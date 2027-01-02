import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { bunPrincipal, cachedBun, getBunRelease, installBun, localBun, release, resolveBun } from "./bun-install.ts";

it.each([
  ["darwin", "arm64", "bun-darwin-aarch64"],
  ["darwin", "x64", "bun-darwin-x64-baseline"],
  ["linux", "arm64", "bun-linux-aarch64"],
  ["linux", "x64", "bun-linux-x64-baseline"],
  ["win32", "x64", "bun-windows-x64-baseline"],
])("pins the official %s %s archive and its executable independently", (platform, arch, stem) => {
  const binary = platform === "win32" ? "bun.exe" : "bun";
  const target = getBunRelease(platform, arch);
  expect(target).toMatchObject({
    platform,
    arch,
    version: "1.4.2",
    binary,
    team: platform === "darwin" ? "7FRXF46ZSN" : "",
    entry: `${stem}/${binary}`,
    url: `https://github.com/oven-sh/bun/releases/download/bun-v1.4.2/${stem}.zip`,
    digest: expect.stringMatching(/^[0-9a-f]{64}$/),
    archiveDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
  });
  expect(target?.digest).not.toBe(target?.archiveDigest);
  expect(Object.isFrozen(target)).toBe(true);
});
it("does not substitute another target when a pin is missing", () => {
  expect(getBunRelease("win32", "arm64")).toBeUndefined();
  expect(getBunRelease("linux", "ia32")).toBeUndefined();
  expect(getBunRelease("android", "arm64")).toBeUndefined();
});
it("binds the running account to its Windows SID or POSIX uid", async () => {
  const id = await bunPrincipal();
  if (process.platform === "win32") expect(id).toMatch(/^S-1-\d+(-\d+)+$/);
  else expect(id).toBe(userInfo().uid);
});

it.runIf(!!release.digest && statSync(localBun(), { throwIfNoEntry: false })?.size === release.bytes)(
  "checks the pinned runtime offline, caches it once and refuses a poisoned cache until explicit repair",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "plugin-bun-"));
    const cache = join(root, "managed"),
      bad = join(root, "bad"),
      good = localBun();
    try {
      expect(await resolveBun("doctor", cache, good)).toBe(good);
      expect(existsSync(cache)).toBe(false);
      const binary = await resolveBun("start", cache, good);
      expect(binary).toBe(join(cache, release.digest, release.binary));
      expect(await resolveBun("start", cache, bad)).toBe(binary);
      writeFileSync(bad, "bad");
      await expect(installBun(cache, bad)).rejects.toThrow("digest_mismatch");
      expect(await cachedBun(cache)).toBe(binary);
      chmodSync(binary, 0o700);
      writeFileSync(binary, "changed");
      await expect(resolveBun("start", cache, good)).rejects.toThrow();
      expect(readFileSync(binary, "utf8")).toBe("changed");
      expect(await installBun(cache, good)).toBe(binary);
      expect(readdirSync(join(cache, release.digest))).toEqual([release.binary]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  20000,
);
it.runIf(!!release.digest)(
  "never follows a custom release origin, installs an unchecked archive or writes through a link",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "plugin-pins-"));
    try {
      const request = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(Response.redirect("https://example.invalid/untrusted", 302))
        .mockResolvedValueOnce(new Response("wrong bytes"));
      await expect(installBun(root, "download", request)).rejects.toThrow("invalid_source");
      expect(request).toHaveBeenCalledExactlyOnceWith(
        release.url,
        expect.objectContaining({ redirect: "manual", credentials: "omit" }),
      );
      await expect(installBun(root, "download", request)).rejects.toThrow("digest_mismatch");
      const target = join(root, "target");
      mkdirSync(target);
      const second = join(root, "alt");
      mkdirSync(second);
      symlinkSync(target, join(second, release.digest), process.platform === "win32" ? "junction" : "dir");
      await expect(installBun(second, "download", request)).rejects.toThrow();
      expect(request).toHaveBeenCalledTimes(2);
      expect(readdirSync(target)).toEqual([]);
      expect(readdirSync(join(root, release.digest))).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
