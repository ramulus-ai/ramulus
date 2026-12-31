import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CompanionNotificationRule } from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDb } from "../storage/db.ts";
import { Repo } from "../storage/repo.ts";
import { deferredProvider } from "../testing/deferred-provider.ts";
import { SecretVault } from "./vault.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function directory() {
  const dir = mkdtempSync(join(tmpdir(), "vault-generation-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function open(dir: string) {
  const db = openDb(join(dir, "host.db"));
  const repo = new Repo(db, () => ({ unavailable: null, git: null, branch: null, primary: true, worktree: false }));
  const vault = new SecretVault(dir, "local", repo, { RAMULUS_VAULT_FILE_ONLY: "1" });
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    vault.close();
    db.close();
  }
  cleanups.push(close);
  return { repo, vault, close };
}
const input = {
  label: "Testing",
  kind: "api_key" as const,
  provider: "openai",
  secrets: { apiKey: "test-previous-value" },
};
function initialize(dir: string) {
  const { vault, close } = open(dir);
  expect(vault.health.state).toBe("empty");
  const credential = vault.publishWithSecrets(() => {
    vault.setInternalSecret("fixture", "key", "test-internal-value");
    return vault.create(input);
  });
  close();
  return credential;
}

function savePeer(repo: Repo, paired: boolean) {
  repo.savePeerHost({
    hostId: "peer",
    dataEpoch: "epoch",
    name: "Peer",
    alias: "Peer",
    paired,
    connection: "disabled",
    enabled: false,
    activeRoute: null,
    paths: ["lan"],
    capabilities: ["read"],
    scope: "all_workspaces",
    allowedWorkspaceIds: [],
    expiresAt: Date.now() + 60_000,
    capacity: null,
    error: null,
  });
}

describe("vault file and SQLite publication", () => {
  it.each(["read", "missing", "corrupt", "wrong-key"])("protects credentials and internal records on %s", (fault) => {
    const dir = directory();
    const { id } = initialize(dir);
    const file = join(dir, "vault.enc");
    const key = join(dir, "vault.key");
    const originalKey = readFileSync(key);
    const before = readFileSync(file);
    if (fault === "read") {
      renameSync(file, `${file}.original`);
      mkdirSync(file);
    } else if (fault === "missing") unlinkSync(file);
    else if (fault === "wrong-key") writeFileSync(key, "12".repeat(32));
    else writeFileSync(file, "not a vault");
    const { vault, close } = open(dir);
    expect(vault.available).toBe(false);
    expect(vault.readSecrets(id)).toBeNull();
    expect(vault.readInternalSecret("fixture", "key")).toBeNull();
    for (const write of [
      () => vault.create(input),
      () => vault.update(id, { label: "edited" }),
      () => vault.remove(id),
      () => vault.setInternalSecret("fixture", "other", "test"),
      () => vault.publishWithSecrets(() => vault.remove(id)),
    ]) {
      expect(write).toThrow(expect.objectContaining({ code: "vault_unavailable" }));
    }
    expect(readFileSync(`${file}.backup`)).toEqual(before);
    if (fault === "read") {
      rmSync(file, { recursive: true });
      renameSync(`${file}.original`, file);
      vault.recover("recheck");
    } else if (fault === "wrong-key") {
      expect(vault.health.canRestore).toBe(false);
      writeFileSync(key, originalKey);
      vault.recover("recheck");
    } else {
      expect(vault.health).toEqual({ state: "recovery", canRestore: true });
      vault.recover("restore");
    }
    expect(vault.health.state).toBe("ready");
    expect(readFileSync(file)).toEqual(before);
    expect(vault.readSecrets(id)?.secrets).toEqual(input.secrets);
    expect(vault.readInternalSecret("fixture", "key")).toBe("test-internal-value");
    expect(vault.update(id, { label: "Available" }).label).toBe("Available");
    close();
    const next = open(dir);
    expect(next.vault.get(id)?.label).toBe("Available");
  });

  it("rejects a changed backup and preserves external changes across restore attempts", () => {
    const dir = directory();
    const { id } = initialize(dir);
    const file = join(dir, "vault.enc");
    const old = readFileSync(file);
    const first = open(dir);
    first.vault.update(id, { secrets: { apiKey: "new-value" } });
    first.close();
    writeFileSync(file, "other content");
    const next = open(dir);
    expect(next.vault.health.canRestore).toBe(true);
    writeFileSync(`${file}.backup`, old);
    next.vault.recover("restore");
    expect(next.vault.available).toBe(false);
    expect(readFileSync(file, "utf8")).toBe("other content");
  });

  it.each(["profile", "cloud", "paired"])("checks the %s dependency before adopting a legacy file", (kind) => {
    const dir = directory();
    const { id } = initialize(dir);
    const first = open(dir);
    const file = join(dir, "vault.enc");
    const backup = `${file}.backup`;
    // Same credential IDs, with another key in the right bucket but no required entry.
    const namespace = kind === "profile" ? "profile_oauth" : kind === "cloud" ? "cloud-account" : "host-connections";
    const key = kind === "profile" ? "selected" : kind === "cloud" ? "hostToken" : "state";
    first.vault.setInternalSecret(namespace, "other", "fixture");
    const incomplete = readFileSync(file);
    first.vault.setInternalSecret(namespace, key, "stored privately");
    const complete = readFileSync(backup);
    first.repo.write(() => {
      if (kind === "profile") {
        first.repo.saveAgentProfile({
          id: key,
          executor: "claude",
          name: "Selected",
          mode: "managed",
          directory: dir,
          clonedFromDefault: false,
          envOverrides: {},
          lastAccountSummary: null,
          vaultSecretBacked: true,
          createdAt: 1,
          updatedAt: 1,
        });
      } else if (kind === "cloud") {
        first.repo.db
          .stmt(`INSERT INTO cloud_binding
            (slot, control_plane_origin, account_id, display_name, bound_at, updated_at)
            VALUES (1, 'https://fixture.invalid', 'fixture', 'Fixture', 1, 1)`)
          .run();
      } else {
        savePeer(first.repo, true);
      }
      first.repo.deleteKv("vault.generation");
    });
    first.close();
    writeFileSync(file, incomplete);
    for (let i = 0; i < 2; i++) {
      const { repo, vault, close } = open(dir);
      expect(vault.health).toEqual({ state: "recovery", canRestore: false });
      expect(vault.readSecrets(id)).toBeNull();
      expect(() => vault.create(input)).toThrow(expect.objectContaining({ code: "vault_unavailable" }));
      expect(repo.vaultGeneration()).toBeNull();
      expect(readFileSync(file)).toEqual(incomplete);
      expect(readFileSync(backup)).toEqual(complete);
      close();
    }
    writeFileSync(file, complete);
    const restored = open(dir);
    expect(restored.vault.health.state).toBe("ready");
    expect(restored.repo.vaultGeneration()).not.toBeNull();
    expect(restored.vault.readSecrets(id)?.secrets).toEqual(input.secrets);
    expect(restored.vault.readInternalSecret(namespace, key)).toBe("stored privately");
  });

  it.each([true, false])("checks legacy paired projections before treating a vault as empty (paired=%s)", (paired) => {
    const dir = directory();
    const first = open(dir);
    first.vault.setInternalSecret("host-connections", "state", "stored privately");
    first.repo.write(() => {
      savePeer(first.repo, paired);
      first.repo.deleteKv("vault.generation");
    });
    first.close();
    const file = join(dir, "vault.enc");
    const original = readFileSync(file);
    unlinkSync(file);
    unlinkSync(`${file}.backup`);
    for (let i = 0; i < 2; i++) {
      const current = open(dir);
      expect(current.vault.health.state).toBe(paired ? "recovery" : "empty");
      expect(current.repo.peerHosts()).toHaveLength(1);
      expect(current.repo.vaultGeneration()).toBeNull();
      if (paired) expect(() => current.vault.create(input)).toThrow();
      expect(existsSync(file)).toBe(false);
      current.close();
    }
    writeFileSync(file, original);
    const restored = open(dir);
    expect(restored.vault.health.state).toBe("ready");
    expect(restored.repo.vaultGeneration()).not.toBeNull();
    expect(restored.vault.readInternalSecret("host-connections", "state")).toBe("stored privately");
  });

  it("keeps an internal-only generation protected even without credential metadata", () => {
    const dir = directory();
    const first = open(dir);
    first.vault.setInternalSecret("fixture", "key", "stored privately");
    first.close();
    unlinkSync(join(dir, "vault.enc"));
    unlinkSync(join(dir, "vault.enc.backup"));
    const second = open(dir);
    expect(second.vault.health).toEqual({ state: "recovery", canRestore: false });
    expect(() => second.vault.create(input)).toThrow();
  });

  it.each(["save", "delete", "publish", "commit"])(
    "rolls back disk, references and in-memory state on %s failure",
    (fault) => {
      const dir = directory();
      const { id, configRevision } = initialize(dir);
      const { vault, repo, close } = open(dir);
      const file = join(dir, "vault.enc");
      const before = readFileSync(file);
      const fail = () => {
        throw new Error("test write failed");
      };
      const events: string[] = [];
      repo.subscribe((ev) => events.push(ev.type));
      if (fault === "save") vi.spyOn(repo, "saveVaultCredential").mockImplementationOnce(fail);
      if (fault === "delete") vi.spyOn(repo, "deleteVaultCredential").mockImplementationOnce(fail);
      if (fault === "publish") vi.spyOn(repo, "setKv").mockImplementationOnce(fail);
      expect(() =>
        repo.write(() => {
          vault.setInternalSecret("fixture", "key", "rotated-internal");
          if (fault === "delete") vault.remove(id);
          else vault.update(id, { secrets: { apiKey: "test-new-value" } });
          if (fault === "commit") repo.beforeCommit(fail);
        }),
      ).toThrow("test write failed");
      expect(events).toEqual([]);
      expect(readFileSync(file)).toEqual(before);
      expect(vault.readSecrets(id)?.secrets).toEqual(input.secrets);
      expect(vault.readInternalSecret("fixture", "key")).toBe("test-internal-value");
      close();
      const after = open(dir);
      expect(after.vault.get(id)?.configRevision).toBe(configRevision);
      expect(after.vault.readSecrets(id)?.secrets).toEqual(input.secrets);
      after.vault.remove(id);
      expect(after.vault.get(id)).toBeNull();
    },
  );

  it.each([false, true])(
    "recovers after a real process exits during publication, committed=%s",
    (committed) => {
      const dir = directory();
      const { id, configRevision } = initialize(dir);
      const program = `
      import {openDb} from "${new URL("../storage/db.ts", import.meta.url).href}";
      import {Repo} from "${new URL("../storage/repo.ts", import.meta.url).href}";
      import {SecretVault} from "${new URL("./vault.ts", import.meta.url).href}";
      const dir=process.argv[1];
      const repo=new Repo(openDb(dir+"/host.db"),()=>null);
      const vault=new SecretVault(dir,"local",repo,{RAMULUS_VAULT_FILE_ONLY:"1"});
      repo.write(()=>{
        if(${committed})repo.afterCommit(()=>process.exit(82));
        vault.update(process.argv[2],{secrets:{apiKey:"test-new-value"}});
        vault.setInternalSecret("fixture","key","test-new-internal");
        if(!${committed})repo.beforeCommit(()=>process.exit(81));
      });
    `;
      const result = spawnSync(process.execPath, ["--input-type=module", "-e", program, dir, id], {
        encoding: "utf8",
        timeout: 15000,
      });
      expect(result.status, result.stderr).toBe(committed ? 82 : 81);
      const file = join(dir, "vault.enc");
      expect(readFileSync(`${file}.prepared`, "utf8")).not.toMatch(/test-(new|internal|previous)/);
      for (let i = 0; i < 2; i++) {
        const { vault, close } = open(dir);
        expect(vault.available).toBe(true);
        expect(vault.get(id)?.configRevision === configRevision).toBe(!committed);
        expect(vault.readSecrets(id)?.secrets.apiKey).toBe(committed ? "test-new-value" : "test-previous-value");
        expect(vault.readInternalSecret("fixture", "key")).toBe(
          committed ? "test-new-internal" : "test-internal-value",
        );
        expect(existsSync(`${file}.prepared`)).toBe(false);
        expect(readFileSync(`${file}.backup`)).toEqual(readFileSync(file));
        expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
        close();
      }
    },
    25000,
  );
});

describe("reference reviews", () => {
  it("rejects stale reviews and preserves the non-account part of a force-detached binding", () => {
    const { repo, vault } = open(directory());
    const credential = vault.create(input);
    const binding = {
      id: "workspace-launch",
      executor: "codex",
      scope: { kind: "executor_default" as const },
      customBinary: "/opt/example",
      envOverrides: { MODE: "test" },
      target: { kind: "host_credential" as const, credentialId: credential.id },
      updatedAt: 1,
    };
    repo.write(() => repo.saveExecutorBinding(binding));
    const { id } = credential;
    const first = vault.get(id);
    repo.write(() => repo.saveExecutorBinding({ ...binding, updatedAt: 2 }));
    expect(() => vault.remove(id, { force: true, referenceVersion: first?.referenceVersion })).toThrow(
      expect.objectContaining({ code: "credential_changed" }),
    );
    expect(repo.executorBinding(binding.id)?.target).toEqual(binding.target);
    const reviewed = vault.list().find((c) => c.id === id);
    expect(vault.remove(id, { force: true, referenceVersion: reviewed?.referenceVersion })).toBe(true);
    expect(vault.get(id)).toBeNull();
    expect(repo.executorBinding(binding.id)).toMatchObject({
      target: { kind: "native_default" },
      inheritAuth: true,
      customBinary: binding.customBinary,
      envOverrides: binding.envOverrides,
    });
  });

  it("blocks a notification dependency even after review and exposes no rule details", () => {
    const { repo, vault } = open(directory());
    const { id } = vault.create(input);
    const rule = CompanionNotificationRule.parse({
      ruleId: "protected-rule",
      companionId: null,
      mode: "custom",
      outboundWebhookCredentialId: id,
      outboundWebhookUrl: "https://private.invalid/notify",
    });
    repo.write(() => repo.saveCompanionNotificationRule(rule));
    const review = vault.get(id);
    expect(review?.usedBy).toMatchObject([{ dependency: "notification" }]);
    expect(JSON.stringify(review)).not.toMatch(/protected-rule|private\.invalid/);
    expect(() => vault.remove(id, { force: true, referenceVersion: review?.referenceVersion })).toThrow(
      expect.objectContaining({ code: "account_referenced" }),
    );
    repo.write(() => repo.saveCompanionNotificationRule({ ...rule, outboundWebhookCredentialId: null }));
    expect(vault.remove(id, { referenceVersion: vault.get(id)?.referenceVersion })).toBe(true);
  });
});

describe("credential verification ordering", () => {
  it.each([200, 401])("rejects an older result after HTTP %i and validates identity edits", async (status) => {
    const dir = directory();
    const { id } = initialize(dir);
    const { vault } = open(dir);
    const late = deferredProvider<Response>();
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockReturnValueOnce(late.promise)
        .mockResolvedValueOnce(Response.json({ data: [] }, { status })),
    );
    const first = vault.verify(id);
    const latest = await vault.verify(id);
    const expected = vault.get(id);
    late.resolve(Response.json({ data: [] }, { status: status === 200 ? 401 : 200 }));
    await expect(first).rejects.toMatchObject({ code: "verification_stale" });
    expect(vault.get(id)).toEqual(expected);
    expect(vault.update(id, { label: "new label" })).toMatchObject({
      verifyStatus: latest.status,
      lastVerifiedAt: latest.checkedAt,
      configRevision: expected?.configRevision,
    });
    for (const patch of [
      { headers: { "x-region": "test" } },
      { region: "east" },
      { provider: "custom" },
      { baseUrl: "https://test.invalid" },
    ]) {
      const pending = deferredProvider<Response>();
      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockReturnValueOnce(pending.promise)
          .mockResolvedValueOnce(Response.json({ data: [] })),
      );
      const old = vault.verify(id);
      const previous = vault.get(id)?.configRevision;
      const updated = vault.update(id, patch);
      expect(updated.configRevision).not.toBe(previous);
      expect(updated).toMatchObject({ verifyStatus: "unverified", lastVerifiedAt: null, lastVerifyError: null });
      pending.resolve(Response.json({ data: [] }));
      await expect(old).rejects.toMatchObject({ code: "verification_stale" });
      expect((await vault.verify(id)).ok).toBe(true);
    }
  });
});
