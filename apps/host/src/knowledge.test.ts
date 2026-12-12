// Comprehensive Host, Client SDK, and CLI integration tests for Spec knowledge system.
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { serve } from "@hono/node-server";
import { createHostClient, createHostStore } from "@ramulus/client";
import { Command } from "@ramulus/core";
import { afterEach, describe, expect, it } from "vitest";
import { executeCommand } from "./application/commands.ts";
import { createHost } from "./host.ts";
import { createApp } from "./server.ts";
import { createControlledAdapter } from "./testing/controlled-adapter.ts";

const execFileAsync = promisify(execFile);
const CLI_ENTRY = resolve(new URL("../../../apps/cli/src/main.ts", import.meta.url).pathname);

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    env: {
      PATH: process.env.PATH,
      HOME: cwd,
      GIT_AUTHOR_NAME: "Ramulus Test",
      GIT_AUTHOR_EMAIL: "test@ramulus.local",
      GIT_COMMITTER_NAME: "Ramulus Test",
      GIT_COMMITTER_EMAIL: "test@ramulus.local",
    },
    encoding: "utf8",
  }).trim();
}

async function runCliBinary(
  args: string[],
  env: Record<string, string | undefined>,
  cwd?: string,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_ENTRY, ...args], {
      cwd,
      env: { PATH: process.env.PATH, HOME: env.HOME ?? tmpdir(), ...env },
      timeout: 20_000,
    });
    return { exitCode: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return {
      exitCode: typeof e.code === "number" ? e.code : 1,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
    };
  }
}

async function bootTestEnv() {
  const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "ramulus-knowledge-"));
  const home = join(root, "home");
  const dataDir = join(home, "host");
  const repoDir = join(root, "repo");
  mkdirSync(join(repoDir, "src"), { recursive: true });
  git(repoDir, ["init", "-b", "main"]);
  git(repoDir, ["config", "user.name", "Ramulus Test"]);
  git(repoDir, ["config", "user.email", "test@ramulus.local"]);
  git(repoDir, ["config", "commit.gpgsign", "false"]);
  writeFileSync(
    join(repoDir, "package.json"),
    JSON.stringify({ name: "demo-app", version: "1.0.0", dependencies: { hono: "^4.0.0" } }, null, 2),
    "utf8",
  );
  writeFileSync(
    join(repoDir, "src", "auth.ts"),
    [
      "export interface AuthToken {",
      "  token: string;",
      "  scope: string[];",
      "}",
      "export function verifyToken(raw: string): AuthToken {",
      "  if (!raw.startsWith('ram_')) throw new Error('invalid token');",
      "  return { token: raw, scope: ['read'] };",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    join(repoDir, "src", "router.ts"),
    [
      "import { verifyToken } from './auth.ts';",
      "export function handleRequest(header: string) {",
      "  const tok = verifyToken(header);",
      "  return { ok: true, scope: tok.scope };",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(join(repoDir, "README.md"), "# Demo App\n\nAuthentication and routing service.\n", "utf8");
  git(repoDir, ["add", "."]);
  git(repoDir, ["commit", "-m", "initial commit"]);

  const adapter = createControlledAdapter("codex");
  const host = createHost(
    {
      host: "127.0.0.1",
      port: 0,
      hostName: "knowledge-test-host",
      dataDir,
      home,
      personalDir: join(home, "personal"),
      webDist: null,
    },
    { adapters: [adapter], probeOnStart: false },
  );
  await host.executors.refresh();
  const app = createApp(host);
  const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
  await new Promise<void>((res) => server.once("listening", () => res()));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  const operatorToken = readFileSync(join(dataDir, "token"), "utf8").trim();

  cleanups.push(async () => {
    await new Promise<void>((res) => server.close(() => res()));
    await host.close();
    rmSync(root, { recursive: true, force: true });
  });

  const send = (raw: Record<string, unknown>) => executeCommand(host, Command.parse(raw));
  const wsReceipt = await send({
    type: "workspace.add",
    commandId: `ws-add-${Date.now()}`,
    projectId: null,
    path: repoDir,
    name: "demo-main",
  });
  expect(wsReceipt.status).toBe("accepted");
  const workspaceId = wsReceipt.result?.workspaceId ?? "";
  expect(workspaceId).toBeTruthy();

  return { root, home, dataDir, repoDir, workspaceId, host, adapter, baseUrl, operatorToken, send };
}

describe("Spec knowledge architecture integration", () => {
  it("enforces dual-mode global zero-mutation, built-in Git two-commit + rollback, path fencing, optimistic concurrency, Promote, and FTS5 CJK+short search", async () => {
    const { dataDir, repoDir, workspaceId, host, send } = await bootTestEnv();

    // 1. Mount global_bound Spec source: zero files created inside repoDir!
    const mountGlobal = await send({
      type: "knowledge.source.mount",
      commandId: "cmd-mount-global",
      domain: "spec",
      scope: "global_bound",
      workspaceId,
      label: "Demo Global Spec",
    });
    expect(mountGlobal.status).toBe("accepted");
    const globalSourceId = mountGlobal.result?.sourceId ?? "";
    expect(globalSourceId).toBeTruthy();
    expect(git(repoDir, ["status", "--porcelain"])).toBe("");
    expect(existsSync(join(dataDir, "knowledge", ".git"))).toBe(true);

    const globalSource = host.repo.knowledgeSource(globalSourceId)!;
    expect(globalSource.scope).toBe("global_bound");
    expect(globalSource.repoKey).toBeTruthy();

    // 2. Create a quick Spec change, verify FTS5 trigram CJK + 2-char fallback
    const chReceipt = await send({
      type: "spec.change.create",
      commandId: "cmd-ch-1",
      sourceId: globalSourceId,
      title: "权限边界与认证治理",
      mode: "quick",
    });
    expect(chReceipt.status).toBe("accepted");
    const changeId = chReceipt.result?.changeId ?? "";
    const ch = host.knowledge.getSpecChange(changeId);
    expect(ch.mode).toBe("quick");
    const docPath = ch.primaryFile;

    const read1 = host.knowledge.getSpecDocument(globalSourceId, docPath);
    const save1 = await send({
      type: "spec.doc.save",
      commandId: "cmd-save-1",
      sourceId: globalSourceId,
      relPath: docPath,
      content: [
        "# 权限边界与认证治理",
        "",
        "参考 [[architecture-overview]] 和 [auth.ts#L5-L8](src/auth.ts#L5-L8)。",
        "",
        "## Tasks",
        "- [ ] 1.1 实现令牌范围校验",
        "- [ ] 1.2 补充回归测试",
        "",
      ].join("\n"),
      expectedDigest: read1.digest,
    });
    expect(save1.status).toBe("accepted");

    // Stale expectedDigest must conflict (optimistic concurrency)
    const staleSave = await send({
      type: "spec.doc.save",
      commandId: "cmd-save-stale",
      sourceId: globalSourceId,
      relPath: docPath,
      content: "# Overwrite attempt\n",
      expectedDigest: read1.digest,
    });
    expect(staleSave.status).toBe("rejected");

    // Path traversal, .git access, and symlink escape must all be rejected
    expect(() => host.knowledge.getSpecDocument(globalSourceId, "../outside.md")).toThrow();
    expect(() => host.knowledge.getSpecDocument(globalSourceId, ".git/config")).toThrow();
    const outsideFile = join(dataDir, "secret-outside.md");
    writeFileSync(outsideFile, "TOP SECRET\n", "utf8");
    symlinkSync(outsideFile, join(globalSource.rootPath, "evil-link.md"));
    expect(() => host.knowledge.getSpecDocument(globalSourceId, "evil-link.md")).toThrow();

    // FTS5 trigram CJK (>=3 chars), 2-char fallback, and Latin queries
    const cjkHits = host.knowledge.searchDocuments({ query: "权限边界", domain: "spec" });
    expect(cjkHits.length).toBeGreaterThanOrEqual(1);
    expect(cjkHits[0]!.relPath).toBe(docPath);

    const shortCjkHits = host.knowledge.searchDocuments({ query: "令牌", domain: "spec" });
    expect(shortCjkHits.length).toBeGreaterThanOrEqual(1);

    // 3. Built-in Git two-commit safety boundary + rollback:
    // Human edits stay uncommitted in working tree until an AI / structured action runs;
    // then Host commits a human checkpoint FIRST, followed by the structured AI commit!
    const absDocPath = join(globalSource.rootPath, docPath);
    writeFileSync(absDocPath, `${readFileSync(absDocPath, "utf8")}\n<!-- human manual note -->\n`, "utf8");
    const docAfterHuman = host.knowledge.getSpecDocument(globalSourceId, docPath);
    const saveAi = await executeCommand(
      {
        ...host,
        authority: {
          id: "agent:a-test-ai",
          agentPrincipal: {
            agentId: "a-test-ai",
            hostId: host.hostId,
            workspaceId,
            projectId: host.repo.workspace(workspaceId)!.projectId,
            rootAgentId: "a-test-ai",
            parentAgentId: null,
            permissionMode: "read-only",
            readOnly: true,
            depth: 0,
            allowedPeerHostIds: [],
            scopeFence: {
              kind: "spec",
              allowedSourceIds: [globalSourceId],
              allowedRelativePrefixes: [],
              allowCodeWrite: false,
              changeId: null,
            },
            suiteName: null,
            profileName: "researcher",
          },
        },
      },
      Command.parse({
        type: "spec.doc.save",
        commandId: "cmd-save-ai",
        sourceId: globalSourceId,
        relPath: docPath,
        content: `${docAfterHuman.content}\n## AI Section\nAdded by AI.\n`,
        expectedDigest: docAfterHuman.digest,
      }),
    );
    expect(saveAi.status).toBe("accepted");

    const history = await host.knowledge.getSourceHistory(globalSourceId, 20);
    expect(history.length).toBeGreaterThanOrEqual(3);
    const checkpointCommit = history.find((c) => c.subject.toLowerCase().includes("checkpoint"));
    expect(checkpointCommit).toBeTruthy();

    // Rollback to the human checkpoint commit (preserving human note, undoing AI section)
    const rb = await send({
      type: "knowledge.history.rollback",
      commandId: "cmd-rollback",
      sourceId: globalSourceId,
      commit: checkpointCommit!.commit,
    });
    expect(rb.status).toBe("accepted");
    const afterRb = host.knowledge.getSpecDocument(globalSourceId, docPath);
    expect(afterRb.content).toContain("human manual note");
    expect(afterRb.content).not.toContain("Added by AI.");

    // 4. Promote preview & promote global_bound -> project
    const preview = host.knowledge.previewPromoteSource(globalSourceId, workspaceId, "specs");
    expect(preview.files.length).toBeGreaterThan(0);
    expect(preview.conflictPaths).toEqual([]);

    const promote = await send({
      type: "knowledge.source.promote",
      commandId: "cmd-promote",
      sourceId: globalSourceId,
      targetWorkspaceId: workspaceId,
      targetSubPath: "specs",
      overwriteExisting: false,
      switchToProjectScope: true,
    });
    expect(promote.status).toBe("accepted");
    expect(existsSync(join(repoDir, "specs", docPath))).toBe(true);
    const promoted = host.repo.knowledgeSource(globalSourceId)!;
    expect(promoted.scope).toBe("project");
  });

  it("runs full Spec lifecycle: structured upgrade, inline comments + fuzzy reattachment, Planning Boundary enforcement, task dispatch (draft/single/worktree/suite), Delta archive, Client SDK, and CLI E2E", async () => {
    const { home, repoDir, workspaceId, host, adapter, baseUrl, operatorToken, send } = await bootTestEnv();

    // Mount project Spec source
    const specSrcRes = await send({
      type: "knowledge.source.mount",
      commandId: "cmd-spec-proj",
      domain: "spec",
      scope: "project",
      workspaceId,
      subPath: "ramulspec",
      label: "Project Spec",
    });
    expect(specSrcRes.status).toBe("accepted");
    const specSourceId = specSrcRes.result?.sourceId ?? "";
    expect(specSourceId).toBeTruthy();

    // Create quick change -> upgrade to structured
    const chRes = await send({
      type: "spec.change.create",
      commandId: "cmd-ch-struct",
      sourceId: specSourceId,
      title: "Token Scope Enforcement",
      mode: "quick",
    });
    const changeId = chRes.result?.changeId ?? "";
    const upgradeRes = await send({
      type: "spec.change.upgradeMode",
      commandId: "cmd-upgrade",
      changeId,
      targetMode: "structured",
    });
    expect(upgradeRes.status).toBe("accepted");
    const ch = host.knowledge.getSpecChange(changeId);
    expect(ch.mode).toBe("structured");
    expect(ch.files.some((f) => f.relPath.endsWith("proposal.md"))).toBe(true);
    expect(ch.files.some((f) => f.relPath.endsWith("design.md"))).toBe(true);
    expect(ch.files.some((f) => f.relPath.endsWith("tasks.md"))).toBe(true);
    host.knowledge.getSpecTree(specSourceId);
    const indexedSeq = host.repo.lastSeq();
    expect(host.knowledge.getSpecTree(specSourceId).changes.some((change) => change.id === changeId)).toBe(true);
    expect(host.repo.lastSeq()).toBe(indexedSeq);

    // Soft lint returns issues without blocking
    const lint = host.knowledge.validateChange(changeId);
    expect(Array.isArray(lint.issues)).toBe(true);

    // Inline comment + fuzzy reattachment when lines shift
    const designPath = ch.files.find((f) => f.relPath.endsWith("design.md"))!.relPath;
    const designDoc = host.knowledge.getSpecDocument(specSourceId, designPath);
    const updatedDesign = [
      "# Design: Token Scope Enforcement",
      "",
      "## Architecture",
      "All tokens MUST carry explicit scopes and expire cleanly.",
      "",
      "Affected files: `src/auth.ts`.",
      "",
    ].join("\n");
    await send({
      type: "spec.doc.save",
      commandId: "cmd-design-write",
      sourceId: specSourceId,
      relPath: designPath,
      content: updatedDesign,
      expectedDigest: designDoc.digest,
    });

    const addComment = await send({
      type: "spec.comment.add",
      commandId: "cmd-comment-1",
      sourceId: specSourceId,
      relPath: designPath,
      changeId,
      kind: "change_request",
      anchor: {
        lineStart: 4,
        lineEnd: 4,
        quote: "All tokens MUST carry explicit scopes and expire cleanly.",
        prefix: "## Architecture\n",
        suffix: "\n\nAffected files",
      },
      body: "Clarify refresh token rotation policy here.",
    });
    expect(addComment.status).toBe("accepted");
    const threadId = addComment.result?.threadId ?? "";
    expect(threadId).toBeTruthy();

    // Insert 3 lines above line 4 -> comment should reattach to line 7!
    const designDoc2 = host.knowledge.getSpecDocument(specSourceId, designPath);
    await send({
      type: "spec.doc.save",
      commandId: "cmd-design-shift",
      sourceId: specSourceId,
      relPath: designPath,
      content: `<!-- banner 1 -->\n<!-- banner 2 -->\n<!-- banner 3 -->\n${designDoc2.content}`,
      expectedDigest: designDoc2.digest,
    });
    const designAfterShift = host.knowledge.getSpecDocument(specSourceId, designPath);
    const shiftedComment = designAfterShift.comments.find((c) => c.id === threadId)!;
    expect(shiftedComment.anchor.lineStart).toBe(7);
    expect(shiftedComment.status).toBe("open");

    // Reply to comment
    const replyRes = await send({
      type: "spec.comment.reply",
      commandId: "cmd-reply-1",
      threadId,
      body: "Will add short-lived rotation section.",
      resolve: false,
    });
    expect(replyRes.status).toBe("accepted");

    // Planning Boundary: spec.reviseWithAgent issues scoped agent token with allowCodeWrite = false
    const reviseRes = await send({
      type: "spec.reviseWithAgent",
      commandId: "cmd-revise",
      changeId,
      executor: "codex",
      instruction: "Address open review comments",
    });
    expect(reviseRes.status).toBe("accepted");
    const reviewerAgentId = reviseRes.result?.agentId ?? "";
    expect(reviewerAgentId).toBeTruthy();

    const reviewerSession = await adapter.waitForSend(1);
    const env = reviewerSession.options.env ?? {};
    expect(env.RAMULUS_SPEC_SOURCE_ID).toBe(specSourceId);
    expect(env.RAMULUS_SPEC_CHANGE_ID).toBe(changeId);
    const agentToken = env.RAMULUS_AGENT_TOKEN ?? "";
    expect(agentToken).toBeTruthy();

    // Agent CAN read Spec doc via HTTP
    const readResp = await fetch(
      `${baseUrl}/api/spec/sources/${specSourceId}/doc?path=${encodeURIComponent(designPath)}`,
      { headers: { Authorization: `Ramulus-Agent ${agentToken}` } },
    );
    expect(readResp.status).toBe(200);

    // Agent CAN write inside allowed change prefix
    const latestDesign = host.knowledge.getSpecDocument(specSourceId, designPath);
    const allowedWrite = await fetch(`${baseUrl}/api/commands`, {
      method: "POST",
      headers: {
        Authorization: `Ramulus-Agent ${agentToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        type: "spec.doc.save",
        commandId: "cmd-agent-allowed-write",
        sourceId: specSourceId,
        relPath: designPath,
        content: `${latestDesign.content}\n### Rotation\nRotate every 24h.\n`,
        expectedDigest: latestDesign.digest,
      }),
    });
    const allowedReceipt = (await allowedWrite.json()) as { status: string };
    expect(allowedReceipt.status).toBe("accepted");

    // Agent CANNOT write outside change prefix (e.g. specs/auth/spec.md)
    const outsideWrite = await fetch(`${baseUrl}/api/commands`, {
      method: "POST",
      headers: {
        Authorization: `Ramulus-Agent ${agentToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        type: "spec.doc.save",
        commandId: "cmd-agent-escape-write",
        sourceId: specSourceId,
        relPath: "specs/auth/spec.md",
        content: "# Unauthorized main spec edit\n",
      }),
    });
    expect(outsideWrite.status).toBe(403);

    // Agent CANNOT approve or archive (human-only boundary!)
    const agentApprove = await fetch(`${baseUrl}/api/commands`, {
      method: "POST",
      headers: {
        Authorization: `Ramulus-Agent ${agentToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        type: "spec.change.updateStatus",
        commandId: "cmd-agent-approve",
        changeId,
        status: "approved",
      }),
    });
    expect(agentApprove.status).toBe(403);

    const agentArchive = await fetch(`${baseUrl}/api/commands`, {
      method: "POST",
      headers: {
        Authorization: `Ramulus-Agent ${agentToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        type: "spec.change.archive",
        commandId: "cmd-agent-archive",
        changeId,
      }),
    });
    expect(agentArchive.status).toBe(403);
    reviewerSession.emit({ type: "turn.done", status: "completed", message: "Updated design.md" });

    // Resolve comment & approve as human
    await send({ type: "spec.comment.resolve", commandId: "cmd-resolve", threadId, resolved: true });
    await send({ type: "spec.change.updateStatus", commandId: "cmd-approve", changeId, status: "approved" });

    // Task toggle updates tasks.md
    const tasksPath = ch.files.find((f) => f.relPath.endsWith("tasks.md"))!.relPath;
    const tasksDoc = host.knowledge.getSpecDocument(specSourceId, tasksPath);
    await send({
      type: "spec.doc.save",
      commandId: "cmd-tasks-seed",
      sourceId: specSourceId,
      relPath: tasksPath,
      content: "# Tasks\n\n- [ ] 1.1 Enforce token scopes\n- [ ] 1.2 Add tests\n",
      expectedDigest: tasksDoc.digest,
    });
    const seededTasksDoc = host.knowledge.getSpecDocument(specSourceId, tasksPath);
    const firstTaskKey = seededTasksDoc.tasks[0]!.key;
    const toggleRes = await send({
      type: "spec.task.toggle",
      commandId: "cmd-toggle-task",
      changeId,
      taskKey: firstTaskKey,
      checked: true,
    });
    expect(toggleRes.status).toBe("accepted");
    expect(host.knowledge.getSpecDocument(specSourceId, tasksPath).content).toContain("- [x] 1.1 Enforce token scopes");

    const secondTaskKey = seededTasksDoc.tasks[1]!.key;

    // Task dispatch: draft + single_agent + worktree_agent + suite_dag
    const draftDisp = await send({
      type: "spec.task.dispatch",
      commandId: "cmd-disp-draft",
      changeId,
      taskKeys: [secondTaskKey],
      mode: "draft",
      executor: "codex",
    });
    expect(draftDisp.status).toBe("accepted");
    expect(draftDisp.result?.draftPrompt).toContain("Token Scope Enforcement");

    const singleDisp = await send({
      type: "spec.task.dispatch",
      commandId: "cmd-disp-single",
      changeId,
      taskKeys: [secondTaskKey],
      mode: "single_agent",
      executor: "codex",
    });
    expect(singleDisp.status).toBe("accepted");
    expect(singleDisp.result?.agentId).toBeTruthy();
    const singlePrincipal = host.agentAccess.principalForAgent(singleDisp.result!.agentId!)!;
    expect(host.agentAccess.canMutateWorkspace(singlePrincipal)).toBe(true);
    expect(host.repo.libraryAdoption(singleDisp.result!.agentId!)?.guidanceScenario).toBe("orchestration");

    const wtDisp = await send({
      type: "spec.task.dispatch",
      commandId: "cmd-disp-wt",
      changeId,
      taskKeys: [secondTaskKey],
      mode: "worktree_agent",
      executor: "codex",
    });
    expect(wtDisp.status).toBe("accepted");
    expect(wtDisp.result?.workspaceId).toBeTruthy();
    expect(wtDisp.result?.agentId).toBeTruthy();

    // Verify worktree working copy switching: modify design.md in worktree workspace only
    const wtWsId = wtDisp.result!.workspaceId!;
    const wtWs = host.repo.workspace(wtWsId)!;
    const wtDesignAbs = join(wtWs.path, "ramulspec", designPath);
    mkdirSync(join(wtDesignAbs, ".."), { recursive: true });
    writeFileSync(wtDesignAbs, "# Worktree-only Design Draft\n", "utf8");
    const wtRead = host.knowledge.getSpecDocument(specSourceId, designPath, { workingCopyWorkspaceId: wtWsId });
    expect(wtRead.content).toContain("Worktree-only Design Draft");
    const mainRead = host.knowledge.getSpecDocument(specSourceId, designPath);
    expect(mainRead.content).not.toContain("Worktree-only Design Draft");

    const suiteDisp = await send({
      type: "spec.task.dispatch",
      commandId: "cmd-disp-suite",
      changeId,
      taskKeys: [firstTaskKey, secondTaskKey],
      mode: "suite_dag",
      suiteName: "parallel-fanout",
      executor: "codex",
    });
    expect(suiteDisp.status).toBe("accepted");
    expect(suiteDisp.result?.coordinationId).toBeTruthy();
    if (suiteDisp.result?.agentId) {
      const suitePrincipal = host.agentAccess.principalForAgent(suiteDisp.result.agentId)!;
      expect(host.agentAccess.canMutateWorkspace(suitePrincipal)).toBe(true);
      expect(host.repo.libraryAdoption(suiteDisp.result.agentId)?.guidanceScenario).toBe("orchestration");
    }

    // Default suite_dag dispatch omits suiteName -> defaults to built-in "spec-driven" Suite with Spec-aware L0 guidance
    const defaultSpecSuiteDisp = await send({
      type: "spec.task.dispatch",
      commandId: "cmd-disp-spec-driven-default",
      changeId,
      taskKeys: [firstTaskKey],
      mode: "suite_dag",
      executor: "codex",
    });
    expect(defaultSpecSuiteDisp.status).toBe("accepted");
    if (defaultSpecSuiteDisp.result?.agentId) {
      const specAgent = host.repo.agent(defaultSpecSuiteDisp.result.agentId);
      expect(specAgent?.suite).toBe("spec-driven");
      expect(specAgent?.scopeFence).toMatchObject({ kind: "spec", allowCodeWrite: true, changeId });
      const specAdoption = host.repo.libraryAdoption(defaultSpecSuiteDisp.result.agentId);
      expect(specAdoption?.suite?.name).toBe("spec-driven");
      expect(specAdoption?.l0Bootstrap).toContain("Spec-driven orchestration");
      expect(specAdoption?.instructions).toContain("SPEC APPROVED FOR IMPLEMENTATION");
    }

    // Write a Delta spec and test archive-preview + archive
    const deltaRelPath = `changes/${ch.slug}/specs/auth/spec.md`;
    await send({
      type: "spec.doc.save",
      commandId: "cmd-delta-write",
      sourceId: specSourceId,
      relPath: deltaRelPath,
      content: [
        "## ADDED Requirements",
        "",
        "### Requirement: Explicit Token Scopes",
        "Tokens MUST specify explicit scopes in `src/auth.ts`.",
        "",
      ].join("\n"),
    });
    const archPreview = host.knowledge.previewArchiveChange(changeId);
    expect(archPreview.deltaMerges.length).toBeGreaterThanOrEqual(1);
    expect(archPreview.deltaMerges.some((m) => m.path === "specs/auth/spec.md")).toBe(true);

    const archiveRes = await send({
      type: "spec.change.archive",
      commandId: "cmd-archive",
      changeId,
      mergeDeltas: true,
    });
    expect(archiveRes.status).toBe("accepted");
    expect(existsSync(join(repoDir, "ramulspec", "specs", "auth", "spec.md"))).toBe(true);
    expect(readFileSync(join(repoDir, "ramulspec", "specs", "auth", "spec.md"), "utf8")).toContain(
      "Explicit Token Scopes",
    );
    expect(host.knowledge.getSpecChange(changeId).status).toBe("archived");

    // Client SDK + Store verification over HTTP
    const client = createHostClient({ baseUrl, token: operatorToken });
    const store = createHostStore(client);
    cleanups.push(() => store.stop());
    const snap = await client.snapshot();
    expect((snap.knowledgeSources ?? []).some((s) => s.id === specSourceId)).toBe(true);
    const sdkTree = await client.knowledge!.specTree(specSourceId);
    expect(sdkTree.changes.some((c) => c.id === changeId)).toBe(true);

    // Real CLI binary E2E: H3 help, spec commands, and Pinned Agent Mode operatorOnly enforcement
    const opEnv = { RAMULUS_HOST_URL: baseUrl, RAMULUS_HOME: home, HOME: home };

    const helpSpec = await runCliBinary(["help", "spec"], opEnv);
    expect(helpSpec.exitCode).toBe(0);
    expect(helpSpec.stdout.toLowerCase()).toContain("spec");

    const sourcesCli = await runCliBinary(["spec", "sources", "--json"], opEnv);
    expect(sourcesCli.exitCode, `${sourcesCli.stdout}\n${sourcesCli.stderr}`).toBe(0);
    const sourcesJson = JSON.parse(sourcesCli.stdout) as { ok: boolean; data: { id: string }[] };
    expect(sourcesJson.ok).toBe(true);
    expect(sourcesJson.data.some((s) => s.id === specSourceId)).toBe(true);

    // Pinned Agent Mode: operator-only commands exit with code 3
    const pinnedEnv = {
      RAMULUS_HOST_URL: baseUrl,
      RAMULUS_AGENT_TOKEN: "x".repeat(48),
      RAMULUS_AGENT_ID: "agent-pinned-1",
      HOME: home,
    };
    const pinnedPromote = await runCliBinary(
      ["spec", "promote", specSourceId, "--workspace", workspaceId, "--subpath", "specs", "--json"],
      pinnedEnv,
    );
    expect(pinnedPromote.exitCode).toBe(3);

    const pinnedArchive = await runCliBinary(["spec", "archive", changeId, "--json"], pinnedEnv);
    expect(pinnedArchive.exitCode).toBe(3);
  }, 30_000);
});
