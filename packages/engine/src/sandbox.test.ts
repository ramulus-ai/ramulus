import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpClientPool } from "@ramulus/mcp-client";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildBwrapArgs,
  buildSeatbeltProfile,
  canonicalizePathSync,
  isCanonicalPathInsideRootSync,
  isSensitiveHostPath,
  stripSensitiveEnv,
  wrapSandboxedCommand,
} from "./sandbox.ts";
import { executeEngineTool, isInsideWorkspace, toolRequiresPermission } from "./tools.ts";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) {
    await cleanups
      .pop()?.()
      .catch(() => undefined);
  }
});

describe("@ramulus/engine OS execution sandbox & path fencing", () => {
  it("flags sensitive credential, browser, and Ramulus host vault/token paths", async () => {
    const fakeHome = await mkdtemp(join(tmpdir(), "ramulus-sb-home-"));
    const fakeRamulus = await mkdtemp(join(tmpdir(), "ramulus-sb-rhome-"));
    cleanups.push(() => rm(fakeHome, { recursive: true, force: true }));
    cleanups.push(() => rm(fakeRamulus, { recursive: true, force: true }));

    const env: NodeJS.ProcessEnv = { HOME: fakeHome, RAMULUS_HOME: fakeRamulus };

    expect(isSensitiveHostPath(join(fakeHome, ".ssh"), env, "darwin")).toBe(true);
    expect(isSensitiveHostPath(join(fakeHome, ".ssh", "id_ed25519"), env, "darwin")).toBe(true);
    expect(isSensitiveHostPath(join(fakeHome, ".aws", "credentials"), env, "darwin")).toBe(true);
    expect(isSensitiveHostPath(join(fakeHome, ".gnupg", "secring.gpg"), env, "darwin")).toBe(true);
    expect(isSensitiveHostPath(join(fakeHome, ".kube", "config"), env, "darwin")).toBe(true);
    expect(
      isSensitiveHostPath(
        join(fakeHome, "Library", "Application Support", "Google", "Chrome", "Default", "Cookies"),
        env,
        "darwin",
      ),
    ).toBe(true);
    expect(isSensitiveHostPath(join(fakeHome, "Library", "Safari", "Bookmarks.plist"), env, "darwin")).toBe(true);
    expect(isSensitiveHostPath(join(fakeHome, ".config", "google-chrome", "Default", "Cookies"), env, "linux")).toBe(
      true,
    );
    expect(isSensitiveHostPath(join(fakeRamulus, "host", "vault.enc"), env, "darwin")).toBe(true);
    expect(isSensitiveHostPath(join(fakeRamulus, "host", "vault.key"), env, "darwin")).toBe(true);
    expect(isSensitiveHostPath(join(fakeRamulus, "host", "token"), env, "darwin")).toBe(true);
    expect(isSensitiveHostPath(join(fakeRamulus, "vault.enc"), env, "darwin")).toBe(true);

    // Default ~/.ramulus product home is protected even when RAMULUS_HOME is unset
    const defaultEnv: NodeJS.ProcessEnv = { HOME: fakeHome };
    expect(isSensitiveHostPath(join(fakeHome, ".ramulus", "host", "vault.enc"), defaultEnv, "darwin")).toBe(true);
    expect(isSensitiveHostPath(join(fakeHome, ".ramulus", "host", "token"), defaultEnv, "darwin")).toBe(true);
    expect(isSensitiveHostPath(join(fakeHome, "Ramulus", "Personal", "notes.md"), defaultEnv, "darwin")).toBe(false);

    // Normal non-secret paths remain allowed
    expect(isSensitiveHostPath(join(fakeRamulus, "attachments", "report.pdf"), env, "darwin")).toBe(false);
    expect(isSensitiveHostPath(join(fakeHome, "Documents", "notes.md"), env, "darwin")).toBe(false);
  });

  it("blocks symlink escapes from workspace and denies sensitive host paths outside full mode", async () => {
    const ws = await mkdtemp(join(tmpdir(), "ramulus-sb-ws-"));
    const outside = await mkdtemp(join(tmpdir(), "ramulus-sb-out-"));
    const fakeHome = await mkdtemp(join(tmpdir(), "ramulus-sb-fakehome-"));
    cleanups.push(() => rm(ws, { recursive: true, force: true }));
    cleanups.push(() => rm(outside, { recursive: true, force: true }));
    cleanups.push(() => rm(fakeHome, { recursive: true, force: true }));

    await writeFile(join(outside, "external.txt"), "outside secret", "utf8");
    await symlink(outside, join(ws, "linked-out"));

    await mkdir(join(fakeHome, ".ssh"), { recursive: true });
    const sshKeyPath = join(fakeHome, ".ssh", "id_rsa");
    await writeFile(sshKeyPath, "PRIVATE_KEY_CONTENT", "utf8");
    await symlink(sshKeyPath, join(ws, "sneaky-key"));

    expect(isCanonicalPathInsideRootSync(ws, "linked-out/external.txt")).toBe(false);
    expect(isCanonicalPathInsideRootSync(ws, "linked-out/nonexistent/new.txt")).toBe(false);
    expect(isInsideWorkspace(ws, "linked-out/external.txt")).toBe(false);
    expect(isInsideWorkspace(ws, "inside.txt")).toBe(true);

    // Outside-workspace symlink must require permission even for read_file in auto mode
    expect(toolRequiresPermission("read_file", { path: "linked-out/external.txt" }, ws, "auto")).toBe(true);
    expect(toolRequiresPermission("read_file", { path: "inside.txt" }, ws, "auto")).toBe(false);

    const env: NodeJS.ProcessEnv = { ...process.env, HOME: fakeHome };
    const mcpPool = new McpClientPool();
    const signal = new AbortController().signal;

    // Reading symlink pointing to ~/.ssh/id_rsa is denied in auto mode
    const deniedRes = await executeEngineTool(
      "read_file",
      { path: "sneaky-key" },
      { cwd: ws, env, mcpPool, signal, permissionMode: "auto" },
    );
    expect(deniedRes.isError).toBe(true);
    expect(deniedRes.output).toMatch(/Access denied|sensitive/i);

    // Explicit full mode permits reading when authorized
    const fullRes = await executeEngineTool(
      "read_file",
      { path: "sneaky-key" },
      { cwd: ws, env, mcpPool, signal, permissionMode: "full" },
    );
    expect(fullRes.isError).toBe(false);
    expect(fullRes.output).toContain("PRIVATE_KEY_CONTENT");
  });

  it("generates strict macOS Seatbelt profile with workspace writes and sensitive denials", async () => {
    const ws = await mkdtemp(join(tmpdir(), "ramulus-sb-prof-ws-"));
    const extraRoot = await mkdtemp(join(tmpdir(), "ramulus-sb-prof-wt-"));
    const fakeHome = await mkdtemp(join(tmpdir(), "ramulus-sb-prof-home-"));
    const fakeRamulus = await mkdtemp(join(tmpdir(), "ramulus-sb-prof-rhome-"));
    cleanups.push(() => rm(ws, { recursive: true, force: true }));
    cleanups.push(() => rm(extraRoot, { recursive: true, force: true }));
    cleanups.push(() => rm(fakeHome, { recursive: true, force: true }));
    cleanups.push(() => rm(fakeRamulus, { recursive: true, force: true }));

    const profile = buildSeatbeltProfile({
      cwd: ws,
      writableRoots: [extraRoot],
      tmpDir: join(ws, ".tmp"),
      env: { HOME: fakeHome, RAMULUS_HOME: fakeRamulus },
    });

    const canonicalWs = canonicalizePathSync(ws);
    const canonicalExtra = canonicalizePathSync(extraRoot);
    const canonicalSsh = canonicalizePathSync(join(fakeHome, ".ssh"));
    const canonicalToken = canonicalizePathSync(join(fakeRamulus, "host", "token"));
    const canonicalHostDir = canonicalizePathSync(join(fakeRamulus, "host"));

    expect(profile).toContain("(version 1)");
    expect(profile).toContain("(deny file-write*)");
    expect(profile).toContain(`(allow file-write* (subpath "${canonicalWs}"))`);
    expect(profile).toContain(`(allow file-write* (subpath "${canonicalExtra}"))`);
    expect(profile).toContain('(allow file-write* (subpath "/private/tmp"))');
    expect(profile).toContain(`(deny file-read* (subpath "${canonicalSsh}"))`);
    expect(profile).toContain(`(deny file-read* (literal "${canonicalToken}"))`);
    expect(profile).toContain(
      `(deny file-read* (regex #"^${canonicalHostDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/vault.*"))`,
    );

    // Sensitive deny rules must appear after allow rules (last-match-wins)
    expect(profile.indexOf(`(deny file-read* (subpath "${canonicalSsh}"))`)).toBeGreaterThan(
      profile.indexOf(`(allow file-write* (subpath "${canonicalWs}"))`),
    );
  });

  it("builds Linux bubblewrap arguments and strips sensitive environment variables", async () => {
    const ws = await mkdtemp(join(tmpdir(), "ramulus-sb-bwrap-ws-"));
    const fakeHome = await mkdtemp(join(tmpdir(), "ramulus-sb-bwrap-home-"));
    const fakeRamulus = await mkdtemp(join(tmpdir(), "ramulus-sb-bwrap-rhome-"));
    cleanups.push(() => rm(ws, { recursive: true, force: true }));
    cleanups.push(() => rm(fakeHome, { recursive: true, force: true }));
    cleanups.push(() => rm(fakeRamulus, { recursive: true, force: true }));

    await mkdir(join(fakeHome, ".ssh"), { recursive: true });
    await mkdir(join(fakeRamulus, "host"), { recursive: true });
    await writeFile(join(fakeRamulus, "host", "vault.enc"), "enc", "utf8");
    await writeFile(join(fakeRamulus, "host", "token"), "tok", "utf8");

    const args = buildBwrapArgs({
      command: "/bin/sh",
      args: ["-c", "echo hi"],
      cwd: ws,
      extraReadPaths: [ws],
      env: { HOME: fakeHome, RAMULUS_HOME: fakeRamulus },
    });

    const canonicalWs = canonicalizePathSync(ws);
    const canonicalSsh = canonicalizePathSync(join(fakeHome, ".ssh"));
    const canonicalVault = canonicalizePathSync(join(fakeRamulus, "host", "vault.enc"));
    const canonicalToken = canonicalizePathSync(join(fakeRamulus, "host", "token"));

    expect(args.slice(0, 9)).toEqual(["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp"]);
    expect(args).toContain("--tmpfs");
    expect(args).toContain(canonicalWs);
    expect(args).toContain(canonicalSsh);
    expect(args).toContain(canonicalVault);
    expect(args).toContain(canonicalToken);

    const stripped = stripSensitiveEnv({
      PATH: "/usr/bin",
      RAMULUS_AGENT_TOKEN: "scoped-token",
      RAMULUS_HOST_TOKEN: "master-host-secret",
      RAMULUS_VAULT_OPENAI_APIKEY: "vault-secret",
      OPENAI_API_KEY: "sk-secret",
      AWS_SECRET_ACCESS_KEY: "aws-secret",
    });
    expect(stripped.PATH).toBe("/usr/bin");
    expect(stripped.RAMULUS_AGENT_TOKEN).toBe("scoped-token");
    expect(stripped.RAMULUS_HOST_TOKEN).toBeUndefined();
    expect(stripped.RAMULUS_VAULT_OPENAI_APIKEY).toBeUndefined();
    expect(stripped.OPENAI_API_KEY).toBeUndefined();
    expect(stripped.AWS_SECRET_ACCESS_KEY).toBeUndefined();

    // Full mode and explicit disable opt out of sandboxing
    const bypassed = await wrapSandboxedCommand({
      command: "/bin/sh",
      args: ["-c", "echo ok"],
      cwd: ws,
      env: { PATH: "/usr/bin" },
      permissionMode: "full",
    });
    expect(bypassed.sandboxed).toBe(false);
    expect(bypassed.backend).toBe("none");

    // Windows mode strips env and validates path, and honestly reports non-kernel isolation
    const winWrapped = await wrapSandboxedCommand({
      command: "cmd.exe",
      args: ["/c", "echo ok"],
      cwd: ws,
      env: { PATH: "C:\\Windows\\System32", RAMULUS_VAULT_KEY: "secret" },
      permissionMode: "auto",
      platform: "win32",
    });
    expect(winWrapped.sandboxed).toBe(false);
    expect(winWrapped.backend).toBe("windows-restricted");
    expect(winWrapped.sandboxWarning).toMatch(/Windows restricted mode/i);
    expect(winWrapped.env.RAMULUS_VAULT_KEY).toBeUndefined();
  });

  it.skipIf(process.platform !== "darwin")(
    "enforces real macOS sandbox-exec: blocks outside writes and secret reads while allowing cwd writes",
    async () => {
      // Place workspace and outsideDir in /private/var/tmp (distinct from /private/tmp!)
      const ws = await mkdtemp("/private/var/tmp/ramulus-sb-real-ws-");
      const outsideDir = await mkdtemp("/private/var/tmp/ramulus-sb-real-out-");
      const fakeHome = await mkdtemp("/private/var/tmp/ramulus-sb-real-home-");
      const fakeRamulus = await mkdtemp("/private/var/tmp/ramulus-sb-real-rhome-");
      cleanups.push(() => rm(ws, { recursive: true, force: true }));
      cleanups.push(() => rm(outsideDir, { recursive: true, force: true }));
      cleanups.push(() => rm(fakeHome, { recursive: true, force: true }));
      cleanups.push(() => rm(fakeRamulus, { recursive: true, force: true }));

      await mkdir(join(fakeHome, ".ssh"), { recursive: true });
      const sshSecretFile = join(fakeHome, ".ssh", "id_rsa");
      await writeFile(sshSecretFile, "TOP_SECRET_SSH_MATERIAL", "utf8");

      await mkdir(join(fakeRamulus, "host"), { recursive: true });
      const vaultFile = join(fakeRamulus, "host", "vault.enc");
      const tokenFile = join(fakeRamulus, "host", "token");
      await writeFile(vaultFile, "TOP_SECRET_VAULT_DATA", "utf8");
      await writeFile(tokenFile, "TOP_SECRET_HOST_TOKEN", "utf8");

      const env: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: fakeHome,
        RAMULUS_HOME: fakeRamulus,
        RAMULUS_VAULT_TEST_KEY: "should-be-stripped",
        OPENAI_API_KEY: "sk-should-be-stripped",
      };
      const mcpPool = new McpClientPool();
      const signal = new AbortController().signal;

      // 1. Writing inside cwd MUST succeed
      const insideWrite = await executeEngineTool(
        "run_command",
        { command: 'printf "hello-from-sandbox" > allowed.txt' },
        { cwd: ws, env, mcpPool, signal, permissionMode: "auto" },
      );
      expect(insideWrite.isError).toBe(false);
      expect(insideWrite.exitCode).toBe(0);
      expect(await readFile(join(ws, "allowed.txt"), "utf8")).toBe("hello-from-sandbox");

      // 2. Writing outside cwd MUST fail with EPERM / Operation not permitted
      const escapeTarget = join(outsideDir, "escaped.txt");
      const outsideWrite = await executeEngineTool(
        "run_command",
        { command: `touch "${escapeTarget}"` },
        { cwd: ws, env, mcpPool, signal, permissionMode: "auto" },
      );
      expect(outsideWrite.isError).toBe(true);
      expect(outsideWrite.output).toMatch(/Operation not permitted|EPERM/i);
      expect(existsSync(escapeTarget)).toBe(false);

      // 3. Reading blocked secret files (~/.ssh/id_rsa, host/vault.enc, host/token) MUST fail with EPERM
      for (const [secretPath, secretText] of [
        [sshSecretFile, "TOP_SECRET_SSH_MATERIAL"],
        [vaultFile, "TOP_SECRET_VAULT_DATA"],
        [tokenFile, "TOP_SECRET_HOST_TOKEN"],
      ] as const) {
        const readRes = await executeEngineTool(
          "run_command",
          { command: `cat "${secretPath}"` },
          { cwd: ws, env, mcpPool, signal, permissionMode: "auto" },
        );
        expect(readRes.isError).toBe(true);
        expect(readRes.output).toMatch(/Operation not permitted|EPERM/i);
        expect(readRes.output).not.toContain(secretText);
      }

      // 4. Sensitive env vars are stripped inside the sandboxed process
      const envCheck = await executeEngineTool(
        "run_command",
        {
          command:
            'printf "%s|%s" "$(printenv RAMULUS_VAULT_TEST_KEY || echo empty)" "$(printenv OPENAI_API_KEY || echo empty)"',
        },
        { cwd: ws, env, mcpPool, signal, permissionMode: "auto" },
      );
      expect(envCheck.isError).toBe(false);
      expect(envCheck.output).toBe("empty|empty");
    },
  );
});
