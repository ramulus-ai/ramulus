import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { cachedBun, installBun, localBun, release, resolveBun } from "./bun-install.ts";
import { supportsDarwinRuntime } from "./quickjs-runner.ts";

it.runIf(supportsDarwinRuntime() && existsSync(localBun()))(
  "checks the signed runtime offline, caches it once and refuses a poisoned cache until explicit repair",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "plugin-bun-"));
    const cache = join(root, "managed"),
      bad = join(root, "bad"),
      good = localBun();
    try {
      expect(await resolveBun("doctor", cache, good)).toBe(good);
      expect(existsSync(cache)).toBe(false);
      const binary = await resolveBun("start", cache, good);
      expect(binary).toBe(join(cache, release.digest, "bun"));
      expect(await resolveBun("start", cache, bad)).toBe(binary);
      writeFileSync(bad, "bad");
      await expect(installBun(cache, bad)).rejects.toThrow("digest_mismatch");
      expect(await cachedBun(cache)).toBe(binary);
      chmodSync(binary, 0o700);
      writeFileSync(binary, "changed");
      await expect(resolveBun("start", cache, good)).rejects.toThrow();
      expect(readFileSync(binary, "utf8")).toBe("changed");
      expect(await installBun(cache, good)).toBe(binary);
      expect(readdirSync(join(cache, release.digest))).toEqual(["bun"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  20000,
);
it.runIf(supportsDarwinRuntime())(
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
      symlinkSync(target, join(second, release.digest));
      await expect(installBun(second, "download", request)).rejects.toThrow();
      expect(request).toHaveBeenCalledTimes(2);
      expect(readdirSync(target)).toEqual([]);
      expect(readdirSync(join(root, release.digest))).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
