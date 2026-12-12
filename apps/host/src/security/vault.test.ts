import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "../storage/db.ts";
import { Repo } from "../storage/repo.ts";
import {
  loadOrCreateMacosKeychainMasterKey,
  type MacosSecurityExecSync,
  SecretVault,
  shouldSkipOsKeyring,
} from "./vault.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
});

function makeExitError(status: number, message = `Command failed with status ${status}`): Error & { status: number } {
  const err = new Error(message) as Error & { status: number };
  err.status = status;
  return err;
}

describe("SecretVault OS keyring isolation & macOS Keychain safeguards", () => {
  it("skips OS keyring whenever either injected env or ambient process env indicates test/file-only mode", () => {
    expect(shouldSkipOsKeyring({}, {})).toBe(false);
    expect(shouldSkipOsKeyring({ PATH: "", HOME: "/tmp/fake" }, { VITEST: "true" })).toBe(true);
    expect(shouldSkipOsKeyring({ PATH: "", HOME: "/tmp/fake" }, { NODE_ENV: "test" })).toBe(true);
    expect(shouldSkipOsKeyring({ PATH: "", HOME: "/tmp/fake" }, { RAMULUS_VAULT_FILE_ONLY: "1" })).toBe(true);
    expect(shouldSkipOsKeyring({ RAMULUS_VAULT_FILE_ONLY: "1" }, {})).toBe(true);
    expect(shouldSkipOsKeyring({ VITEST: "true" }, {})).toBe(true);
    expect(shouldSkipOsKeyring({ NODE_ENV: "test" }, {})).toBe(true);
  });

  it("uses file_protected in Vitest even when callers pass a stripped custom env without VITEST/NODE_ENV", () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-vault-iso-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const db = openDb(join(dir, "host.sqlite"));
    cleanups.push(() => db.close());
    const repo = new Repo(db, () => ({ unavailable: null, git: null, branch: null, primary: true, worktree: false }));

    const vault = new SecretVault(dir, "stripped-env-host", repo, { PATH: "", HOME: dir });
    cleanups.push(() => vault.close());

    expect(vault.securityLevel).toBe("file_protected");
    expect(existsSync(join(dir, "vault.key"))).toBe(true);

    const cred = vault.create({
      label: "Test Key",
      provider: "openai",
      kind: "api_key",
      secrets: { apiKey: "sk-test-vault-roundtrip-123456" },
    });

    const reopened = new SecretVault(dir, "stripped-env-host", repo, { PATH: "", HOME: dir });
    cleanups.push(() => reopened.close());
    expect(reopened.securityLevel).toBe("file_protected");
    expect(reopened.readSecrets(cred.id)?.secrets.apiKey).toBe("sk-test-vault-roundtrip-123456");
  });

  it("loads an existing macOS Keychain master key using the resolved default keychain path", () => {
    const existingHex = "ab".repeat(32);
    const calls: Array<{ file: string; args: readonly string[] }> = [];
    const exec: MacosSecurityExecSync = (file, args) => {
      calls.push({ file, args });
      if (args[0] === "default-keychain") return '    "/Users/demo/Library/Keychains/login.keychain-db"\n';
      if (args[0] === "find-generic-password") return `${existingHex}\n`;
      throw new Error(`Unexpected security subcommand: ${args.join(" ")}`);
    };

    const res = loadOrCreateMacosKeychainMasterKey("vault-host-1", {
      exec,
      keychainExists: (p) => p === "/Users/demo/Library/Keychains/login.keychain-db",
    });

    expect(res).not.toBeNull();
    expect(res?.securityLevel).toBe("os_keychain");
    expect(res?.key.toString("hex")).toBe(existingHex);
    expect(calls).toEqual([
      { file: "/usr/bin/security", args: ["default-keychain"] },
      {
        file: "/usr/bin/security",
        args: [
          "find-generic-password",
          "-s",
          "dev.ramulus.host.vault",
          "-a",
          "vault-host-1",
          "-w",
          "/Users/demo/Library/Keychains/login.keychain-db",
        ],
      },
    ]);
  });

  it("falls back without calling add-generic-password when no default keychain exists or file is missing", () => {
    const callsMissingDefault: Array<readonly string[]> = [];
    const resMissingDefault = loadOrCreateMacosKeychainMasterKey("vault-host-2", {
      exec: (_file, args) => {
        callsMissingDefault.push(args);
        throw makeExitError(1, "SecKeychainCopyDefault: A default keychain could not be found.");
      },
      keychainExists: () => true,
    });
    expect(resMissingDefault).toBeNull();
    expect(callsMissingDefault).toEqual([["default-keychain"]]);

    const callsMissingFile: Array<readonly string[]> = [];
    const resMissingFile = loadOrCreateMacosKeychainMasterKey("vault-host-3", {
      exec: (_file, args) => {
        callsMissingFile.push(args);
        return '    "/tmp/nonexistent/Library/Keychains/login.keychain-db"\n';
      },
      keychainExists: () => false,
    });
    expect(resMissingFile).toBeNull();
    expect(callsMissingFile).toEqual([["default-keychain"]]);
  });

  it("never creates or overwrites a Keychain item on non-44 lookup errors (locked, timeout, denied)", () => {
    for (const err of [
      makeExitError(36, "errSecInteractionNotAllowed"),
      makeExitError(51, "errSecAuthFailed"),
      new Error("ETIMEDOUT"),
    ]) {
      const calls: Array<readonly string[]> = [];
      const res = loadOrCreateMacosKeychainMasterKey("vault-host-locked", {
        exec: (_file, args) => {
          calls.push(args);
          if (args[0] === "default-keychain") return '"/Users/demo/Library/Keychains/login.keychain-db"\n';
          throw err;
        },
        keychainExists: () => true,
      });
      expect(res).toBeNull();
      expect(calls.map((c) => c[0])).toEqual(["default-keychain", "find-generic-password"]);
    }
  });

  it("creates a new Keychain item only on exit 44 without -U, and respects allowCreate=false when vault.key exists", () => {
    const callsDisallowed: Array<readonly string[]> = [];
    const skipped = loadOrCreateMacosKeychainMasterKey("vault-host-existing-file", {
      exec: (_file, args) => {
        callsDisallowed.push(args);
        if (args[0] === "default-keychain") return '"/Users/demo/Library/Keychains/login.keychain-db"\n';
        throw makeExitError(44);
      },
      keychainExists: () => true,
      allowCreate: false,
    });
    expect(skipped).toBeNull();
    expect(callsDisallowed.map((c) => c[0])).toEqual([
      "default-keychain",
      "find-generic-password",
      "find-generic-password",
    ]);

    const callsCreated: Array<readonly string[]> = [];
    const created = loadOrCreateMacosKeychainMasterKey("vault-host-fresh", {
      exec: (_file, args) => {
        callsCreated.push(args);
        if (args[0] === "default-keychain") return '"/Users/demo/Library/Keychains/login.keychain-db"\n';
        if (args[0] === "find-generic-password") throw makeExitError(44);
        if (args[0] === "add-generic-password") return "";
        throw new Error(`Unexpected: ${args.join(" ")}`);
      },
      keychainExists: () => true,
    });
    expect(created).not.toBeNull();
    expect(created?.securityLevel).toBe("os_keychain");
    expect(created?.key.length).toBe(32);
    const addArgs = callsCreated[3];
    expect(addArgs?.[0]).toBe("add-generic-password");
    expect(addArgs).not.toContain("-U");
    expect(addArgs?.[addArgs.length - 1]).toBe("/Users/demo/Library/Keychains/login.keychain-db");
    expect(addArgs).toContain(created?.key.toString("hex"));
  });

  it("migrates an existing key from the legacy ai.ramulus.host.vault service", () => {
    const legacyHex = "ef".repeat(32);
    const calls: Array<readonly string[]> = [];
    const res = loadOrCreateMacosKeychainMasterKey("vault-host-legacy", {
      exec: (_file, args) => {
        calls.push(args);
        if (args[0] === "default-keychain") return '"/Users/demo/Library/Keychains/login.keychain-db"\n';
        if (args[0] === "find-generic-password" && args.includes("dev.ramulus.host.vault")) throw makeExitError(44);
        if (args[0] === "find-generic-password" && args.includes("ai.ramulus.host.vault")) return `${legacyHex}\n`;
        if (args[0] === "add-generic-password") return "";
        throw new Error(`Unexpected: ${args.join(" ")}`);
      },
      keychainExists: () => true,
      allowCreate: false,
    });
    expect(res?.securityLevel).toBe("os_keychain");
    expect(res?.key.toString("hex")).toBe(legacyHex);
    expect(calls[3]).toContain("dev.ramulus.host.vault");
    expect(calls[3]).toContain(legacyHex);
  });

  it("re-reads the winning key when a concurrent writer returns exit 45 (errSecDuplicateItem)", () => {
    const winnerHex = "cd".repeat(32);
    let findAttempts = 0;
    const res = loadOrCreateMacosKeychainMasterKey("vault-host-race", {
      exec: (_file, args) => {
        if (args[0] === "default-keychain") return '"/Users/demo/Library/Keychains/login.keychain-db"\n';
        if (args[0] === "find-generic-password") {
          findAttempts += 1;
          if (findAttempts <= 2) throw makeExitError(44);
          return `${winnerHex}\n`;
        }
        if (args[0] === "add-generic-password") throw makeExitError(45);
        throw new Error(`Unexpected: ${args.join(" ")}`);
      },
      keychainExists: () => true,
    });

    expect(res).not.toBeNull();
    expect(res?.securityLevel).toBe("os_keychain");
    expect(res?.key.toString("hex")).toBe(winnerHex);
    expect(findAttempts).toBe(3);
  });
});
