import { createHash } from "node:crypto";
import { access, chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invalidateBinaryCache } from "../internal/process.ts";
import {
  findNpm,
  findNpmAsync,
  type NpmTool,
  type PinnedRelease,
  stageNpmRelease,
  verifyBunLockContent,
  verifySha512Integrity,
} from "./npm.ts";

const release: PinnedRelease = {
  main: {
    installName: "@example/cli",
    version: "2.4.3",
    entry: "bin/agent",
    tarball: "https://registry.npmjs.org/@example/cli/-/cli-2.4.3.tgz",
    integrity: `sha512-${Buffer.alloc(64).toString("base64")}`,
  },
};

describe.skipIf(process.platform === "win32")("managed npm staging", () => {
  let stage: string;
  beforeEach(async () => {
    stage = await realpath(await mkdtemp(join(tmpdir(), "ramulus-agent-distribution-")));
  });
  afterEach(async () => {
    await rm(stage, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  async function npm(
    failure?: "settings" | "integrity" | "untrusted-dependency" | "abort" | "version" | "outside",
    contents = `#!/bin/sh\n[ "$1" = --version ] && echo ${failure === "version" ? "2.4.2" : release.main.version}\n`,
  ) {
    const script = join(stage, "fake-npm.mjs");
    await writeFile(
      script,
      `
      import { mkdirSync, writeFileSync, symlinkSync } from 'node:fs';
      const project = process.cwd();
      const args = process.argv.slice(2);
      const failure = ${JSON.stringify(failure)};
      const { installName, version, tarball: resolved, integrity } = ${JSON.stringify(release.main)};
      const pkg = 'node_modules/' + installName;
      if (process.env.NPM_CONFIG_USERCONFIG || !process.env.HOME.startsWith(project + '/')) process.exit(1);
      if (!args.includes('--ignore-scripts') || !args.includes('--registry=https://registry.npmjs.org')) process.exit(1);
      for (const flag of ['--fetch-retries=2', '--fetch-retry-mintimeout=500', '--fetch-retry-maxtimeout=2000',
        '--fetch-timeout=30000']) {
        if (!args.includes(flag)) process.exit(1);
      }
      if (args.includes('get')) {
        for (const flag of args.slice(args.indexOf('get') + 1)) {
          console.log(flag + (failure === 'settings' ? '=undefined' : '=all'));
        }
      } else {
        if (['git','remote','file','directory'].some((type) => !args.includes('--allow-' + type + '=none'))) process.exit(1);
        if (args.includes('install')) {
          if (!args.includes('--package-lock-only')) process.exit(1);
          const packages = { '': {}, [pkg]: { version, resolved, integrity } };
          if (failure === 'integrity') packages[pkg].integrity = 'sha512-' + Buffer.alloc(64, 1).toString('base64');
          if (failure === 'untrusted-dependency') packages['node_modules/dependency'] = {
            resolved: 'https://example.org/dependency.tgz', integrity,
          };
          writeFileSync('package-lock.json', JSON.stringify({lockfileVersion: 3, packages}));
          if (failure === 'abort') {
            writeFileSync('../started', 'started');
            setInterval(() => {}, 200);
          }
        } else if (args.includes('ci')) {
          writeFileSync('../installed', 'installed');
          mkdirSync(pkg + '/bin', { recursive: true });
          if (failure === 'outside') symlinkSync('/bin/sh', pkg + '/bin/agent');
          else writeFileSync(pkg + '/bin/agent', ${JSON.stringify(contents)}, { mode: 0o700 });
        } else {
          process.exit(1);
        }
      }
    `,
    );
    return { binary: process.execPath, args: [script] };
  }

  it("returns an absolute staged executable and isolates npm configuration", async () => {
    vi.stubEnv("NPM_CONFIG_USERCONFIG", "/unused/test-npmrc");
    const onVerify = vi.fn();
    const entry = await stageNpmRelease(
      await npm(),
      release,
      relative(process.cwd(), stage),
      AbortSignal.timeout(5_000),
      onVerify,
    );
    expect(entry).toMatch(/^\/.*\/release-[^/]+\/node_modules\/@example\/cli\/bin\/agent$/);
    expect(entry.startsWith(`${stage}/`)).toBe(true);
    await expect(access(entry)).resolves.toBeUndefined();
    expect(onVerify).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["settings", "does not support managed Agent staging source restrictions"],
    ["integrity", "disagrees with the resolved release"],
    ["untrusted-dependency", "contains an unverified npm dependency"],
  ] as const)("rejects %s before installing", async (failure, message) => {
    const onVerify = vi.fn();
    await expect(
      stageNpmRelease(await npm(failure), release, stage, AbortSignal.timeout(5_000), onVerify),
    ).rejects.toThrow(message);
    await expect(access(join(stage, "installed"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(onVerify).not.toHaveBeenCalled();
  });

  it.each([
    ["version", "did not report the resolved version"],
    ["outside", "Invalid executable"],
  ] as const)("rejects the staged executable on %s", async (failure, message) => {
    const onVerify = vi.fn();
    await expect(
      stageNpmRelease(await npm(failure), release, stage, AbortSignal.timeout(5_000), onVerify),
    ).rejects.toThrow(message);
    expect(onVerify).toHaveBeenCalledTimes(1);
  });

  it.each(["connected", "disconnected"] as const)(
    "verifies ACP initialize when the staged CLI is %s",
    async (state) => {
      const fakeAcp = new URL("../../fixtures/fake-acp.mjs", import.meta.url).href;
      const log = join(stage, "acp.ndjson");
      const disconnect = `
      import { createInterface } from "node:readline";
      import { appendFileSync } from "node:fs";
      createInterface({ input: process.stdin }).once("line", (line) => {
        appendFileSync(process.env.FAKE_LOG, JSON.stringify({ in: JSON.parse(line) }) + "\\n");
        process.stdout.end();
      });
    `;
      const launch = `#!/usr/bin/env node
      if (process.argv[2] === "--version") {
        console.log(${JSON.stringify(release.main.version)});
        process.exit(0);
      }
      if (process.argv[2] !== "acp") process.exit(2);
      ${state === "connected" ? `await import(${JSON.stringify(fakeAcp)});` : disconnect}
    `;
      const acp = { args: ["acp"], env: { FAKE_LOG: log } };
      const staged = stageNpmRelease(
        await npm(undefined, launch),
        { ...release, acp },
        stage,
        AbortSignal.timeout(5_000),
        vi.fn(),
      );
      if (state === "connected") await expect(staged).resolves.toContain(release.main.entry);
      else await expect(staged).rejects.toThrow("Staged Agent failed ACP v1 initialization");
      const frames = (await readFile(log, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line).in)
        .filter(Boolean);
      expect(frames).toEqual([
        expect.objectContaining({ method: "initialize", params: expect.objectContaining({ protocolVersion: 1 }) }),
      ]);
    },
  );

  it("aborts an in-flight npm process before installation", async () => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5_000)]);
    const onVerify = vi.fn();
    const pending = stageNpmRelease(await npm("abort"), release, stage, signal, onVerify);
    const reason = new Error("staging cancelled");
    const rejected = expect(pending).rejects.toBe(reason);
    await expect
      .poll(async () => {
        try {
          await access(join(stage, "started"));
          return true;
        } catch {
          return false;
        }
      })
      .toBe(true);
    controller.abort(reason);
    await rejected;
    await expect(access(join(stage, "installed"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(onVerify).not.toHaveBeenCalled();
  });

  async function fakeBun(failure?: "integrity" | "untrusted-dependency" | "version" | "outside"): Promise<NpmTool> {
    const script = join(stage, "fake-bun.mjs");
    const contents = `#!/bin/sh\n[ "$1" = --version ] && echo ${failure === "version" ? "2.4.2" : release.main.version}\n`;
    await writeFile(
      script,
      `
      import { mkdirSync, writeFileSync, symlinkSync } from 'node:fs';
      const project = process.cwd();
      const args = process.argv.slice(2);
      const failure = ${JSON.stringify(failure)};
      const { installName, version, integrity } = ${JSON.stringify(release.main)};
      const pkg = 'node_modules/' + installName;
      if (args[0] !== 'install') process.exit(1);
      if (!process.env.HOME.startsWith(project + '/')) process.exit(1);
      if (!args.includes('--ignore-scripts') || !args.includes('--registry=https://registry.npmjs.org')) process.exit(1);
      if (!args.includes('--linker=hoisted')) process.exit(1);
      if (args.includes('--lockfile-only')) {
        if (!args.includes('--save-text-lockfile')) process.exit(1);
        const packages = {
          [installName]: [
            installName + '@' + version,
            '',
            {},
            failure === 'integrity' ? 'sha512-' + Buffer.alloc(64, 1).toString('base64') : integrity,
          ],
        };
        if (failure === 'untrusted-dependency') {
          packages['evil-dep'] = ['evil-dep@1.0.0', 'https://evil.invalid/evil-dep-1.0.0.tgz', {}, integrity];
        }
        // Include JSONC trailing commas just like real bun.lock files.
        writeFileSync('bun.lock', JSON.stringify({ lockfileVersion: 1, packages }, null, 2).replace(/\\n\\}/g, ',\\n}'));
      } else if (args.includes('--frozen-lockfile')) {
        writeFileSync('../installed', 'installed');
        mkdirSync(pkg + '/bin', { recursive: true });
        writeFileSync(pkg + '/package.json', JSON.stringify({ name: installName, version }));
        if (failure === 'outside') symlinkSync('/bin/sh', pkg + '/bin/agent');
        else writeFileSync(pkg + '/bin/agent', ${JSON.stringify(contents)}, { mode: 0o700 });
      } else {
        process.exit(1);
      }
      `,
    );
    return { kind: "bun", binary: process.execPath, args: [script] };
  }

  it("stages and verifies managed releases cleanly through bun fallback", async () => {
    const onVerify = vi.fn();
    const entry = await stageNpmRelease(await fakeBun(), release, stage, AbortSignal.timeout(5_000), onVerify);
    expect(entry).toMatch(/^\/.*\/release-[^/]+\/node_modules\/@example\/cli\/bin\/agent$/);
    await expect(access(entry)).resolves.toBeUndefined();
    expect(onVerify).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["integrity", "bun lockfile disagrees with the resolved release"],
    ["untrusted-dependency", "contains an unverified npm dependency"],
  ] as const)("rejects bun %s before installing", async (failure, message) => {
    const onVerify = vi.fn();
    await expect(
      stageNpmRelease(await fakeBun(failure), release, stage, AbortSignal.timeout(5_000), onVerify),
    ).rejects.toThrow(message);
    await expect(access(join(stage, "installed"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(onVerify).not.toHaveBeenCalled();
  });

  it.each([
    ["version", "did not report the resolved version"],
    ["outside", "Invalid executable"],
  ] as const)("rejects bun staged executable on %s", async (failure, message) => {
    const onVerify = vi.fn();
    await expect(
      stageNpmRelease(await fakeBun(failure), release, stage, AbortSignal.timeout(5_000), onVerify),
    ).rejects.toThrow(message);
    expect(onVerify).toHaveBeenCalledTimes(1);
  });
});

describe("findNpm / findNpmAsync cross-platform & bun fallback lookup", () => {
  let dir: string;
  beforeEach(async () => {
    invalidateBinaryCache();
    dir = await realpath(await mkdtemp(join(tmpdir(), "ramulus-find-npm-")));
  });
  afterEach(async () => {
    invalidateBinaryCache();
    await rm(dir, { recursive: true, force: true });
  });

  it("discovers npm.cmd on win32 respecting PATHEXT and ignores bare POSIX shims", async () => {
    const winBin = join(dir, "nodejs");
    const fakeExec = join(dir, "electron", "Ramulus.exe");
    await mkdir(winBin, { recursive: true });
    await mkdir(join(dir, "electron"), { recursive: true });
    await writeFile(join(winBin, "npm"), "#!/bin/sh\n");
    await writeFile(join(winBin, "npm.cmd"), "@echo off\r\n");

    const env = { Path: winBin, PATHEXT: ".EXE;.CMD;.BAT;.COM" };
    const syncFound = findNpm(env, { platform: "win32", execPath: fakeExec });
    expect(syncFound).toEqual({ kind: "npm", binary: join(winBin, "npm.cmd"), args: [] });

    invalidateBinaryCache();
    const asyncFound = await findNpmAsync(env, { platform: "win32", execPath: fakeExec });
    expect(asyncFound).toEqual({ kind: "npm", binary: join(winBin, "npm.cmd"), args: [] });
  });

  it("falls back to bun from PATH or RAMULUS_BUNDLED_RUNTIMES_DIR when system npm is absent", async () => {
    const emptyPath = join(dir, "empty-path");
    const bundledRuntimes = join(dir, "runtimes", "bin");
    const fakeExec = join(dir, "electron", "Ramulus");
    await mkdir(emptyPath, { recursive: true });
    await mkdir(bundledRuntimes, { recursive: true });
    await mkdir(join(dir, "electron"), { recursive: true });

    // POSIX bundled bun fallback
    const posixBun = join(bundledRuntimes, "bun");
    await writeFile(posixBun, "#!/bin/sh\n");
    await chmod(posixBun, 0o755);
    const posixEnv = { PATH: emptyPath, RAMULUS_BUNDLED_RUNTIMES_DIR: bundledRuntimes };
    expect(findNpm(posixEnv, { platform: "darwin", execPath: fakeExec })).toEqual({
      kind: "bun",
      binary: posixBun,
      args: [],
    });
    invalidateBinaryCache();
    expect(await findNpmAsync(posixEnv, { platform: "darwin", execPath: fakeExec })).toEqual({
      kind: "bun",
      binary: posixBun,
      args: [],
    });

    // Windows bundled bun.exe fallback
    const winBun = join(bundledRuntimes, "bun.exe");
    await writeFile(winBun, "MZ");
    const winEnv = { Path: emptyPath, PATHEXT: ".EXE;.CMD", RAMULUS_BUNDLED_RUNTIMES_DIR: bundledRuntimes };
    invalidateBinaryCache();
    expect(findNpm(winEnv, { platform: "win32", execPath: fakeExec })).toEqual({
      kind: "bun",
      binary: winBun,
      args: [],
    });
    invalidateBinaryCache();
    expect(await findNpmAsync(winEnv, { platform: "win32", execPath: fakeExec })).toEqual({
      kind: "bun",
      binary: winBun,
      args: [],
    });
  });

  it("verifies SHA-512 SRI integrity digests and bun.lock JSONC entries strictly", () => {
    const payload = Buffer.from("ramulus-tarball-payload");
    const validSri = `sha512-${createHash("sha512").update(payload).digest("base64")}`;
    expect(verifySha512Integrity(payload, validSri)).toBe(true);
    expect(verifySha512Integrity(Buffer.from("tampered"), validSri)).toBe(false);
    expect(verifySha512Integrity(payload, "sha256-invalid")).toBe(false);

    const validLock = `{
      // bun text lockfile
      "lockfileVersion": 1,
      "packages": {
        "@example/cli": ["@example/cli@2.4.3", "", {}, "${release.main.integrity}"],
      },
    }`;
    expect(() => verifyBunLockContent(validLock, release)).not.toThrow();

    const gitLock = `{
      "lockfileVersion": 1,
      "packages": {
        "@example/cli": ["git+https://github.com/example/cli.git", "", {}, "${release.main.integrity}"]
      }
    }`;
    expect(() => verifyBunLockContent(gitLock, release)).toThrow("unverified npm dependency");
  });
});
