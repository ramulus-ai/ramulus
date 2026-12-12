import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CheckpointRevertResult,
  CheckpointRoutes,
  type Command,
  type CommandInput,
  type CommandType,
  deviceProofPayload,
  type HostInvitation,
  type RedeemInvite,
  type TurnCheckpoint,
} from "@ramulus/core";
import { afterEach, describe, expect, it } from "vitest";
import { executeCommand } from "../application/commands.ts";
import type { HostConfig } from "../config.ts";
import { createHost } from "../host.ts";
import { createApp } from "../server.ts";
import { openDb } from "../storage/db.ts";
import { createControlledAdapter, fullCaps } from "../testing/controlled-adapter.ts";
import { CheckpointService } from "./checkpoints.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function prepareRedeem(invite: HostInvitation, name: string): Promise<RedeemInvite> {
  const key = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  if (!("publicKey" in key)) throw new Error("Expected Ed25519 key pair");
  const input = {
    id: invite.id,
    code: invite.code,
    name,
    deviceToken: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url"),
    devicePublicKey: Buffer.from(await crypto.subtle.exportKey("spki", key.publicKey)).toString("base64url"),
  };
  return {
    ...input,
    proof: Buffer.from(
      await crypto.subtle.sign("Ed25519", key.privateKey, deviceProofPayload(invite.hostId, input)),
    ).toString("base64url"),
  };
}

describe("CheckpointService", () => {
  it("captures create/modify/delete in a non-Git workspace, skips .git & unchanged files, and performs 1-click undo", async () => {
    const root = makeTempDir("ramulus-cp-unit-");
    const dataDir = join(root, "data");
    const wsDir = join(root, "non-git-workspace");
    const outsideDir = join(root, "outside");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(join(wsDir, ".git"), { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const db = openDb(join(dataDir, "host.db"));
    cleanup.push(() => db.close());

    let clock = 10_000;
    const service = new CheckpointService(db, dataDir, () => ++clock);

    // Seed initial workspace files (non-Git semantics: no git init needed)
    const editPath = join(wsDir, "notes.md");
    const deletePath = join(wsDir, "obsolete.txt");
    const unchangedPath = join(wsDir, "same.txt");
    const createPath = join(wsDir, "nested", "report.md");
    const gitConfigPath = join(wsDir, ".git", "config");
    const outsidePath = join(outsideDir, "secret.txt");

    writeFileSync(editPath, "original content\n", "utf8");
    writeFileSync(deletePath, "to be deleted\n", "utf8");
    writeFileSync(unchangedPath, "never really changed\n", "utf8");
    writeFileSync(gitConfigPath, "[core]\n", "utf8");
    writeFileSync(outsidePath, "outside secret\n", "utf8");

    const rec = service.beginTurn({
      agentId: "a_1",
      workspaceId: "w_1",
      workspacePath: wsDir,
      turnId: "t_1",
    });

    // Capture before mutations (including idempotent duplicate capture of editPath)
    await rec.captureBefore(editPath);
    writeFileSync(editPath, "intermediate edit\n", "utf8");
    await rec.captureBefore(editPath); // Must keep "original content\n", NOT "intermediate edit\n"!
    writeFileSync(editPath, "final AI edit\n", "utf8");

    await rec.captureBefore(deletePath);
    unlinkSync(deletePath);

    await rec.captureBefore(unchangedPath);
    writeFileSync(unchangedPath, "temp\n", "utf8");
    writeFileSync(unchangedPath, "never really changed\n", "utf8");

    await rec.captureBefore(createPath);
    mkdirSync(join(wsDir, "nested"), { recursive: true });
    writeFileSync(createPath, "brand new report\n", "utf8");

    // Must ignore .git metadata and paths outside workspace
    await rec.captureBefore(gitConfigPath);
    writeFileSync(gitConfigPath, "[core]\nbare = false\n", "utf8");
    await rec.captureBefore(outsidePath);
    writeFileSync(outsidePath, "mutated outside\n", "utf8");

    const cp = await rec.finalize();
    expect(cp).not.toBeNull();
    if (!cp) throw new Error("Expected checkpoint");
    expect(cp.files.map((f) => [f.path, f.kind])).toEqual([
      ["nested/report.md", "created"],
      ["notes.md", "modified"],
      ["obsolete.txt", "deleted"],
    ]);

    // Check blobs stored under <dataDir>/checkpoints/<sha[0..2]>/<sha>
    const editChange = cp.files.find((f) => f.path === "notes.md");
    expect(editChange?.beforeSha256).toMatch(/^[a-f0-9]{64}$/);
    const editSha = editChange?.beforeSha256 ?? "";
    expect(existsSync(join(dataDir, "checkpoints", editSha.slice(0, 2), editSha))).toBe(true);

    // listForAgent returns newest first
    const rec2 = service.beginTurn({ agentId: "a_1", workspaceId: "w_1", workspacePath: wsDir, turnId: "t_2" });
    const secondFile = join(wsDir, "second.txt");
    await rec2.captureBefore(secondFile);
    writeFileSync(secondFile, "turn 2", "utf8");
    const cp2 = await rec2.finalize();
    expect(cp2).not.toBeNull();
    if (!cp2) throw new Error("Expected second checkpoint");
    expect(service.listForAgent("a_1").map((c) => c.id)).toEqual([cp2.id, cp.id]);

    // Clean 1-click undo of turn 1
    const reverted = await service.revert(cp.id, wsDir);
    expect(reverted.ok).toBe(true);
    expect(reverted.conflicts).toEqual([]);
    expect(reverted.restoredPaths.sort()).toEqual(["notes.md", "obsolete.txt"]);
    expect(reverted.deletedPaths).toEqual(["nested/report.md"]);
    expect(reverted.revertedAt).toBeTypeOf("number");

    expect(readFileSync(editPath, "utf8")).toBe("original content\n");
    expect(readFileSync(deletePath, "utf8")).toBe("to be deleted\n");
    expect(existsSync(createPath)).toBe(false);
    expect(service.get(cp.id)?.revertedAt).toBe(reverted.revertedAt);
  });

  it("detects human-edit conflicts without mutating anything and supports force: true override", async () => {
    const root = makeTempDir("ramulus-cp-conflict-");
    const dataDir = join(root, "data");
    const wsDir = join(root, "ws");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(wsDir, { recursive: true });

    const db = openDb(join(dataDir, "host.db"));
    cleanup.push(() => db.close());
    const service = new CheckpointService(db, dataDir);

    const fileA = join(wsDir, "a.txt");
    const fileB = join(wsDir, "b.txt");
    const fileC = join(wsDir, "c.txt");
    writeFileSync(fileA, "before-A", "utf8");
    writeFileSync(fileB, "before-B", "utf8");

    const rec = service.beginTurn({ agentId: "a_1", workspaceId: "w_1", workspacePath: wsDir, turnId: "t_1" });
    await rec.captureBefore(fileA);
    await rec.captureBefore(fileB);
    await rec.captureBefore(fileC);
    writeFileSync(fileA, "ai-A", "utf8");
    unlinkSync(fileB);
    writeFileSync(fileC, "ai-C", "utf8");
    const cp = await rec.finalize();
    if (!cp) throw new Error("Expected conflict test checkpoint");

    // User manually modifies a.txt and recreates b.txt after the turn
    writeFileSync(fileA, "human-edited-A", "utf8");
    writeFileSync(fileB, "human-recreated-B", "utf8");

    // Without force: detects both conflicts and aborts WITHOUT mutating c.txt or anything else!
    const blocked = await service.revert(cp.id, wsDir);
    expect(blocked.ok).toBe(false);
    expect(blocked.conflicts).toEqual([
      { path: "a.txt", reason: "modified_by_user" },
      { path: "b.txt", reason: "modified_by_user" },
    ]);
    expect(readFileSync(fileA, "utf8")).toBe("human-edited-A");
    expect(readFileSync(fileB, "utf8")).toBe("human-recreated-B");
    expect(readFileSync(fileC, "utf8")).toBe("ai-C");
    expect(service.get(cp.id)?.revertedAt).toBeNull();

    // With force: true: overrides human edits and restores all pre-turn states
    const forced = await service.revert(cp.id, wsDir, { force: true });
    expect(forced.ok).toBe(true);
    expect(forced.conflicts).toEqual([]);
    expect(readFileSync(fileA, "utf8")).toBe("before-A");
    expect(readFileSync(fileB, "utf8")).toBe("before-B");
    expect(existsSync(fileC)).toBe(false);
  });

  it("denies path escapes and symlink swaps on revert even with force: true", async () => {
    const root = makeTempDir("ramulus-cp-escape-");
    const dataDir = join(root, "data");
    const wsDir = join(root, "ws");
    const outsideDir = join(root, "outside");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(wsDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const db = openDb(join(dataDir, "host.db"));
    cleanup.push(() => db.close());
    const service = new CheckpointService(db, dataDir);

    // 1. Symlink swap after turn
    const subDir = join(wsDir, "sub");
    mkdirSync(subDir);
    const targetFile = join(subDir, "doc.txt");
    writeFileSync(targetFile, "original", "utf8");

    const rec = service.beginTurn({ agentId: "a_1", workspaceId: "w_1", workspacePath: wsDir, turnId: "t_1" });
    await rec.captureBefore(targetFile);
    writeFileSync(targetFile, "ai-edit", "utf8");
    const cp = await rec.finalize();
    if (!cp) throw new Error("Expected escape test checkpoint");

    // Replace sub/ with symlink pointing outside workspace
    const outsideVictim = join(outsideDir, "doc.txt");
    writeFileSync(outsideVictim, "must-not-be-overwritten", "utf8");
    rmSync(subDir, { recursive: true, force: true });
    symlinkSync(outsideDir, subDir);

    const escaped = await service.revert(cp.id, wsDir, { force: true });
    expect(escaped.ok).toBe(false);
    expect(escaped.conflicts).toEqual([{ path: "sub/doc.txt", reason: "path_outside_workspace" }]);
    expect(readFileSync(outsideVictim, "utf8")).toBe("must-not-be-overwritten");

    // 2. Direct traversal path injected into DB row
    db.stmt<[string, string, string, string, string, number]>(
      "INSERT INTO turn_checkpoints (id, agent_id, workspace_id, turn_id, files_json, created_at, reverted_at) VALUES (?, ?, ?, ?, ?, ?, NULL)",
    ).run(
      "cp_evil",
      "a_1",
      "w_1",
      "t_evil",
      JSON.stringify([
        {
          path: "../outside/doc.txt",
          kind: "created",
          beforeSha256: null,
          afterSha256: "a".repeat(64),
          beforeSize: null,
          afterSize: 10,
        },
      ]),
      Date.now(),
    );
    const evilRes = await service.revert("cp_evil", wsDir, { force: true });
    expect(evilRes.ok).toBe(false);
    expect(evilRes.conflicts).toEqual([{ path: "../outside/doc.txt", reason: "path_outside_workspace" }]);
    expect(readFileSync(outsideVictim, "utf8")).toBe("must-not-be-overwritten");
  });
});

describe("Checkpoint runtime wiring and HTTP routes", () => {
  it("records turn checkpoints via runtime and serves HTTP routes with scope checks", async () => {
    const dir = makeTempDir("ramulus-cp-http-");
    const adapter = createControlledAdapter("codex", { ...fullCaps });
    const config: HostConfig = {
      home: dir,
      dataDir: join(dir, "host"),
      personalDir: join(dir, "personal"),
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "TestHost",
    };
    const host = createHost(config, {
      adapters: [adapter],
      probeOnStart: false,
      runtime: { flushMs: 5, deltaCoalesceMs: 5 },
      routes: [{ kind: "lan", origin: "http://127.0.0.1:4317" }],
    });
    cleanup.push(() => host.close());
    await host.executors.refresh();

    let seq = 0;
    const cmd = <T extends CommandType>(type: T, input: CommandInput<T>) =>
      executeCommand(host, { ...input, type, commandId: `c-${++seq}` } as unknown as Command);

    // 1. Personal space turn checkpoint recording
    const personalWs = host.repo.workspaces().find((w) => w.role === "home");
    if (!personalWs) throw new Error("Expected personal workspace");
    const personalNote = join(personalWs.path, "draft.md");
    writeFileSync(personalNote, "hello personal", "utf8");

    const personalAgentRes = await cmd("agent.create", {
      workspaceId: personalWs.id,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "Update my draft",
      mentions: [],
    });
    expect(personalAgentRes.status).toBe("accepted");
    const personalAgentId = personalAgentRes.result?.agentId;
    if (!personalAgentId) throw new Error("Expected personalAgentId");
    const s1 = await adapter.waitForSend(1);
    expect(s1.options.assistantMode).toBeUndefined();

    // Simulate runtime capturing pre-mutation state during active turn
    const s1Ref = s1.nativeRef();
    if (!s1Ref) throw new Error("Expected nativeRef");
    await host.runtime.captureBeforeMutateFile(personalNote, {
      cwd: personalWs.path,
      sessionId: s1Ref.nativeId,
    });
    writeFileSync(personalNote, "updated by AI", "utf8");
    s1.emit({ type: "turn.done", status: "completed", message: null });
    await new Promise((r) => setTimeout(r, 30));

    // 2. Regular workspace for scope boundary checks
    const proj = await cmd("project.create", { name: "Code" });
    const projectId = proj.result?.projectId;
    if (!projectId) throw new Error("Expected projectId");
    const repoDir = join(dir, "repo");
    mkdirSync(repoDir);
    const repoWsRes = await cmd("workspace.add", { projectId, path: repoDir, name: "Repo" });
    const repoWsId = repoWsRes.result?.workspaceId;
    if (!repoWsId) throw new Error("Expected repoWsId");
    const codeAgentRes = await cmd("agent.create", {
      workspaceId: repoWsId,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "Fix bug",
      mentions: [],
    });
    const s2 = await adapter.waitForSend(2);
    s2.emit({ type: "turn.done", status: "completed", message: null });
    await new Promise((r) => setTimeout(r, 20));
    expect(codeAgentRes.status).toBe("accepted");

    // 3. HTTP routes: GET /api/agents/:id/checkpoints & POST /api/checkpoints/:id/revert
    const app = createApp(host);
    const operatorHeaders = { authorization: `Bearer ${host.token}` };

    const listRes = await app.request(CheckpointRoutes.agentCheckpoints(personalAgentId), {
      headers: operatorHeaders,
    });
    expect(listRes.status).toBe(200);
    const checkpoints = (await listRes.json()) as TurnCheckpoint[];
    expect(checkpoints).toHaveLength(1);
    const firstCp = checkpoints[0];
    if (!firstCp) throw new Error("Expected first checkpoint");
    expect(firstCp.files[0]?.path).toBe("draft.md");
    const cpId = firstCp.id;
    const page = (query: string) =>
      app.request(`${CheckpointRoutes.agentCheckpoints(personalAgentId)}?${query}`, { headers: operatorHeaders });
    const index = host.repo.turn(firstCp.turnId)!.index;
    expect(await (await page(`fromTurn=${index}&toTurn=${index}`)).json()).toEqual(checkpoints);
    expect(await (await page(`fromTurn=${index + 1}&toTurn=${index + 1}`)).json()).toEqual([]);
    expect((await page("fromTurn=3&toTurn=2")).status).toBe(400);
    expect((await page("toTurn=2")).status).toBe(400);

    // Read-only device grant for personalWs can list checkpoints, but gets 403 on revert
    const roInvite = host.devices.issue({
      scope: "selected_workspaces",
      workspaceIds: [personalWs.id],
      capabilities: ["read"],
    });
    if (!roInvite) throw new Error("Expected roInvite");
    const roRedeem = await prepareRedeem(roInvite, "RO Phone");
    const roGrant = host.devices.redeem(roRedeem, false);
    expect(roGrant?.id).toBeTruthy();
    const roHeaders = {
      authorization: `Ramulus-Device ${roRedeem.deviceToken}`,
      "x-ramulus-host": host.hostId,
      "x-ramulus-epoch": host.identity.identity.dataEpoch,
      "content-type": "application/json",
    };

    const roList = await app.request(CheckpointRoutes.agentCheckpoints(personalAgentId), { headers: roHeaders });
    expect(roList.status).toBe(200);
    const roRevert = await app.request(CheckpointRoutes.revertCheckpoint(cpId), {
      method: "POST",
      headers: roHeaders,
      body: JSON.stringify({}),
    });
    expect(roRevert.status).toBe(403);

    // Out-of-scope device grant (only repoWsId) cannot see personalAgent checkpoints or revert them
    const otherInvite = host.devices.issue({
      scope: "selected_workspaces",
      workspaceIds: [repoWsId],
      capabilities: ["read", "operate"],
    });
    if (!otherInvite) throw new Error("Expected otherInvite");
    const otherRedeem = await prepareRedeem(otherInvite, "Other Device");
    expect(host.devices.redeem(otherRedeem, false)?.id).toBeTruthy();
    const otherHeaders = {
      authorization: `Ramulus-Device ${otherRedeem.deviceToken}`,
      "x-ramulus-host": host.hostId,
      "x-ramulus-epoch": host.identity.identity.dataEpoch,
      "content-type": "application/json",
    };
    const otherList = await app.request(CheckpointRoutes.agentCheckpoints(personalAgentId), { headers: otherHeaders });
    expect(otherList.status).toBe(404);
    const otherRevert = await app.request(CheckpointRoutes.revertCheckpoint(cpId), {
      method: "POST",
      headers: otherHeaders,
      body: JSON.stringify({}),
    });
    expect(otherRevert.status).toBe(404);

    // Human edits draft.md -> operator revert without force reports conflict (200 ok: false)
    writeFileSync(personalNote, "human tweak", "utf8");
    const epochBefore = host.caches.workspaceMutationEpoch(personalWs.path);
    const conflictRes = await app.request(CheckpointRoutes.revertCheckpoint(cpId), {
      method: "POST",
      headers: { ...operatorHeaders, "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(conflictRes.status).toBe(200);
    const conflictBody = (await conflictRes.json()) as CheckpointRevertResult;
    expect(conflictBody.ok).toBe(false);
    expect(conflictBody.conflicts).toEqual([{ path: "draft.md", reason: "modified_by_user" }]);
    expect(readFileSync(personalNote, "utf8")).toBe("human tweak");

    // Operator revert with force: true succeeds and invalidates workspace caches
    const forceRes = await app.request(CheckpointRoutes.revertCheckpoint(cpId), {
      method: "POST",
      headers: { ...operatorHeaders, "content-type": "application/json" },
      body: JSON.stringify({ force: true }),
    });
    expect(forceRes.status).toBe(200);
    const forceBody = (await forceRes.json()) as CheckpointRevertResult;
    expect(forceBody.ok).toBe(true);
    expect(forceBody.restoredPaths).toEqual(["draft.md"]);
    expect(readFileSync(personalNote, "utf8")).toBe("hello personal");
    expect(host.caches.workspaceMutationEpoch(personalWs.path)).toBeGreaterThan(epochBefore);
  });
});
