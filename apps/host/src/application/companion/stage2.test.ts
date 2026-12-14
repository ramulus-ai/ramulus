import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command, CompanionRoutes, Routes } from "@ramulus/core";
import { formatMemoryEntryLine } from "@ramulus/companion";
import { afterEach, describe, expect, it } from "vitest";
import { createHost } from "../../host.ts";
import { createApp } from "../../server.ts";
import { type ControlledAdapter, createControlledAdapter } from "../../testing/controlled-adapter.ts";
import { executeCommand } from "../commands.ts";

describe("Stage 2 Companion Subsystems (M2A)", () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()?.();
  });

  async function setup(opts: { adapters?: ControlledAdapter[]; now?: () => number; wakeCoalesceMs?: number } = {}) {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-companion-stage2-"));
    const adapter = opts.adapters?.[0] ?? createControlledAdapter("claude");
    const host = createHost(
      {
        home: dir,
        dataDir: join(dir, "host"),
        personalDir: join(dir, "personal"),
        companionsDir: join(dir, "companions"),
        host: "127.0.0.1",
        port: 0,
        webDist: null,
        hostName: "Stage2 Test Mac",
      },
      {
        adapters: [adapter],
        probeOnStart: false,
        runtime: {
          ...(opts.now ? { now: opts.now } : {}),
        },
      },
    );
    await host.executors.refresh();
    const app = createApp(host);
    const agentApp = createApp(host, { agentSocket: true });
    const operatorHeaders = {
      authorization: `Bearer ${host.token}`,
      "content-type": "application/json",
    };

    cleanups.push(async () => {
      await host.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const cmd = (type: Parameters<typeof executeCommand>[1]["type"], payload: Record<string, unknown>, id?: string) =>
      executeCommand(
        host,
        Command.parse({
          type,
          commandId: id ?? `cmd-${Math.random().toString(36).slice(2)}-${Date.now()}`,
          ...payload,
        }),
      );

    const http = (path: string, init: RequestInit = {}) =>
      app.request(path, {
        ...init,
        headers: {
          ...operatorHeaders,
          ...(init.headers ?? {}),
        },
      });

    return { dir, host, app, agentApp, adapter, cmd, http, operatorHeaders };
  }

  it("enforces secret scanning on memory.upsert & SOUL/MEMORY sync, Jaccard >= 0.72 supersede, L1 4 KiB budget, and symlink containment", async () => {
    const { dir, host, cmd, http } = await setup();
    const primaryId = host.snapshot().primaryCompanionId!;
    const companionDir = join(dir, "companions", "ramulus");

    // 1. Secret scanner blocks API keys/tokens in companion.memory.upsert
    const badMem = await cmd("companion.memory.upsert", {
      companionId: primaryId,
      topic: "auth",
      text: "Production Stripe key is sk-live-1234567890abcdefghijklmnop and token ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      tier: "warm",
    });
    expect(badMem.status).toBe("rejected");
    expect(badMem.error?.code).toBe("secret_rejected");

    // 2. Upsert into warm & hot tiers + search query + pin/forget
    const up1 = await cmd("companion.memory.upsert", {
      companionId: primaryId,
      topic: "deploy",
      text: "Always deploy Ramulus backend releases on Tuesday mornings after running smoke checks",
      tier: "warm",
      importance: "high",
    });
    expect(up1.status).toBe("accepted");
    const mem1Id = up1.result!.memoryId!;
    expect(existsSync(join(companionDir, "memory", "deploy.md"))).toBe(true);

    // Jaccard >= 0.72 supersedes near-duplicate entry in same file
    const up2 = await cmd("companion.memory.upsert", {
      companionId: primaryId,
      topic: "deploy",
      text: "Always deploy Ramulus backend releases on Tuesday mornings after full smoke checks",
      tier: "warm",
      importance: "high",
    });
    expect(up2.status).toBe("accepted");
    expect(up2.result!.supersededId).toBe(mem1Id);

    // Search API filters accurately by query and tier
    const searchRes = await http(`${CompanionRoutes.companionMemory(primaryId)}?q=Tuesday&tier=warm`);
    expect(searchRes.status).toBe(200);
    const entries = (await searchRes.json()) as Array<{ id: string; text: string; pinned: boolean }>;
    expect(entries).toHaveLength(1);
    expect(entries[0]!.id).toBe(up2.result!.memoryId);

    // Pin & unpin + forget
    const pinRes = await cmd("companion.memory.pin", { companionId: primaryId, memoryId: entries[0]!.id, pinned: true });
    expect(pinRes.status).toBe("accepted");
    expect(pinRes.result!.pinned).toBe("true");

    // 3. L1 Hot (MEMORY.md) 4 KiB budget enforcement
    let rejectedBudget = false;
    for (let i = 0; i < 6; i++) {
      const filler = `${"alpha beta gamma delta ".repeat(35)}unique-${i}-${"word".repeat(5)}`;
      const res = await cmd("companion.memory.upsert", {
        companionId: primaryId,
        topic: `hot-${i}`,
        text: filler.slice(0, 950),
        tier: "hot",
      });
      if (res.status === "rejected" && res.error?.code === "hot_budget_exceeded") {
        rejectedBudget = true;
        break;
      }
    }
    expect(rejectedBudget).toBe(true);

    // 4. Symlink escaping Companion workspace boundary inside memory/ is blocked on read/list
    const outsideFile = join(dir, "outside-secret.md");
    writeFileSync(outsideFile, "# Outside\n- [mem_evil] (2026-01-01) Leaked outside note", "utf8");
    symlinkSync(outsideFile, join(companionDir, "memory", "evil.md"));
    const evilListRes = await http(CompanionRoutes.companionMemory(primaryId));
    expect(evilListRes.status).toBe(403);
    rmSync(join(companionDir, "memory", "evil.md"), { force: true });

    // 5. Forget works cleanly
    const forgetRes = await cmd("companion.memory.forget", { companionId: primaryId, memoryId: entries[0]!.id });
    expect(forgetRes.status).toBe("accepted");
    expect(forgetRes.result!.forgotten).toBe("true");

    // 6. Secret scanner runs on SOUL.md / MEMORY.md sync
    writeFileSync(join(companionDir, "SOUL.md"), "# Soul\nToken: ghp_abcdefghijklmnopqrstuvwxyz0123456789\n", "utf8");
    const companionCfg = host.companion.getCompanion(primaryId)!;
    expect(() => host.companion.sync.syncWorkspace(companionCfg, host.companion.getDefaults())).toThrow(/secret/i);
  });

  it("executes two-stage memory compaction (deterministic .archive/ sweep + Worker proposal + apply + rollback + workspaceRevision)", async () => {
    const clockMs = Date.UTC(2026, 11, 4, 12, 0, 0);
    const { dir, host, adapter, cmd, http } = await setup({ now: () => clockMs });
    const primaryId = host.snapshot().primaryCompanionId!;
    const companionDir = join(dir, "companions", "ramulus");

    // Seed warm memory with:
    // - expired ephemeral entry
    // - > 90-day zero-hit normal entry
    // - pinned old entry (must be kept!)
    // - active recent entry (must be kept!)
    const warmPath = join(companionDir, "memory", "ops.md");
    writeFileSync(
      warmPath,
      [
        "# Ops",
        "",
        formatMemoryEntryLine({
          id: "mem_exp1",
          tier: "warm",
          filePath: "memory/ops.md",
          topic: "ops",
          text: "Temporary deploy window on Oct 15",
          importance: "ephemeral",
          confidence: "observed",
          createdDate: "2026-10-01",
          usedDate: "2026-10-01",
          hits: 2,
          expiresDate: "2026-10-15",
          pinned: false,
        }),
        formatMemoryEntryLine({
          id: "mem_stale1",
          tier: "warm",
          filePath: "memory/ops.md",
          topic: "ops",
          text: "Old unused staging host 10.0.0.4",
          importance: "normal",
          confidence: "observed",
          createdDate: "2026-06-01",
          usedDate: "2026-06-01",
          hits: 0,
          expiresDate: null,
          pinned: false,
        }),
        formatMemoryEntryLine({
          id: "mem_pin1",
          tier: "warm",
          filePath: "memory/ops.md",
          topic: "ops",
          text: "Always keep audit trail enabled",
          importance: "normal",
          confidence: "user_confirmed",
          createdDate: "2026-05-01",
          usedDate: "2026-05-01",
          hits: 0,
          expiresDate: null,
          pinned: true,
        }),
        formatMemoryEntryLine({
          id: "mem_active1",
          tier: "warm",
          filePath: "memory/ops.md",
          topic: "ops",
          text: "Primary cluster runs in us-west-2",
          importance: "high",
          confidence: "user_confirmed",
          createdDate: "2026-12-01",
          usedDate: "2026-12-02",
          hits: 5,
          expiresDate: null,
          pinned: false,
        }),
        "",
      ].join("\n"),
      "utf8",
    );

    const revBefore = host.companion.sync.syncWorkspace(
      host.companion.getCompanion(primaryId)!,
      host.companion.getDefaults(),
    ).workspaceRevision;

    // Run Stage 1 + Stage 2 compaction (spawns low-priv Worker in scratch/compact-<id>/)
    const runRes = await cmd("companion.memory.compact.run", { companionId: primaryId, dryRun: false });
    expect(runRes.status).toBe("accepted");
    const proposalId = runRes.result!.proposalId!;
    // Wait for compaction Worker session to start in scratch/compact-<proposalId>/
    const workerSession = await adapter.waitForSend(1);
    const compactWorkers = host.repo
      .companionWorkers(primaryId)
      .filter((w) => w.scratchRelDir.includes(`compact-${proposalId}`));
    expect(compactWorkers).toHaveLength(1);
    expect(workerSession.sent[0]!.text).toContain(`compact-${proposalId}`);
    workerSession.emit({ type: "turn.done", status: "completed", message: null });

    // Proposal is persisted and listed with fileDiffs
    const compListRes = await http(CompanionRoutes.companionCompactions(primaryId));
    expect(compListRes.status).toBe(200);
    const proposals = (await compListRes.json()) as Array<{
      proposalId: string;
      status: string;
      deterministicArchivedIds: string[];
      fileDiffs: Array<{ filePath: string; oldText: string; newText: string }>;
    }>;
    const prop = proposals.find((p) => p.proposalId === proposalId)!;
    expect(prop.status).toBe("pending");
    expect(prop.deterministicArchivedIds).toContain("mem_exp1");
    expect(prop.deterministicArchivedIds).toContain("mem_stale1");
    expect(prop.deterministicArchivedIds).not.toContain("mem_pin1");
    expect(prop.deterministicArchivedIds).not.toContain("mem_active1");
    expect(prop.fileDiffs.some((d) => d.filePath === "memory/ops.md")).toBe(true);
    expect(prop.fileDiffs.some((d) => d.filePath.startsWith("memory/.archive/"))).toBe(true);

    // Apply compaction proposal -> updates files, archives cold entries, stores snapshot, updates workspaceRevision
    const applyRes = await cmd("companion.memory.compact.apply", { companionId: primaryId, proposalId });
    expect(applyRes.status).toBe("accepted");
    const snapshotId = applyRes.result!.snapshotId!;
    expect(
      existsSync(join(dir, "host", "state", "companions", primaryId, "compaction-snapshots", snapshotId, "manifest.json")),
    ).toBe(true);

    const opsAfterApply = readFileSync(warmPath, "utf8");
    expect(opsAfterApply).not.toContain("mem_exp1");
    expect(opsAfterApply).not.toContain("mem_stale1");
    expect(opsAfterApply).toContain("mem_pin1");
    expect(opsAfterApply).toContain("mem_active1");
    expect(existsSync(join(companionDir, "memory", ".archive", "2026-12.md"))).toBe(true);
    expect(readFileSync(join(companionDir, "memory", ".archive", "2026-12.md"), "utf8")).toContain("mem_stale1");

    const revAfterApply = host.companion.getCompanion(primaryId)!.workspaceRevision;
    expect(revAfterApply).not.toBe(revBefore);

    // Rollback restores pre-compaction files & workspaceRevision
    const rbRes = await cmd("companion.memory.compact.rollback", { companionId: primaryId, proposalId });
    expect(rbRes.status).toBe("accepted");
    expect(rbRes.result!.status).toBe("rolled_back");
    expect(readFileSync(warmPath, "utf8")).toContain("mem_stale1");
    expect(readFileSync(warmPath, "utf8")).toContain("mem_exp1");
    expect(host.companion.getCompanion(primaryId)!.workspaceRevision).toBe(revBefore);
  });

  it("reports 5-level discoveredSkills (configured, prepared, native_discovered, recently_used, pending_or_conflict)", async () => {
    const { dir, host, adapter, cmd, http } = await setup();
    const primaryId = host.snapshot().primaryCompanionId!;
    const companionDir = join(dir, "companions", "ramulus");

    // Install Library skills: one clean (custom-deploy -> prepared -> recently_used)
    // and one colliding with an unmanaged folder on disk (conflict-skill -> pending_or_conflict)
    const ts = Date.now();
    host.repo.write(() => {
      host.repo.saveLibraryEntry({
        id: "lib_skill_custom_deploy",
        revision: 1,
        createdAt: ts,
        resource: {
          kind: "skill",
          name: "custom-deploy",
          description: "Deploy workflow skill",
          text: "# Custom Deploy\nRun checks before deploying.",
          source: "library",
        },
        targets: [],
      });
      host.repo.saveLibraryEntry({
        id: "lib_skill_conflict",
        revision: 1,
        createdAt: ts,
        resource: {
          kind: "skill",
          name: "conflict-skill",
          description: "Library skill colliding with unmanaged local dir",
          text: "# Library Conflict Skill\nManaged content.",
          source: "library",
        },
        targets: [],
      });
    });

    // Inject unmanaged folder BEFORE binding conflict-skill so skill-ledger detects collision
    const conflictSkillDir = join(companionDir, ".claude", "skills", "conflict-skill");
    mkdirSync(conflictSkillDir, { recursive: true });
    writeFileSync(join(conflictSkillDir, "SKILL.md"), "# User custom override", "utf8");

    const userSkillDir = join(companionDir, ".claude", "skills", "user-extra-skill");
    mkdirSync(userSkillDir, { recursive: true });
    writeFileSync(
      join(userSkillDir, "SKILL.md"),
      "---\nname: user-extra-skill\ndescription: User\n---\n# User\n",
      "utf8",
    );

    await cmd("companion.configure", {
      companionId: primaryId,
      patch: {
        libraryBindings: [
          { entryId: "lib_skill_custom_deploy", mode: "enable", pinnedRevision: null },
          { entryId: "lib_skill_conflict", mode: "enable", pinnedRevision: null },
        ],
      },
    });

    // Initial capabilities check: prepared & pending_or_conflict
    let capRes = await http(CompanionRoutes.companionCapabilities(primaryId));
    expect(capRes.status).toBe(200);
    let caps = (await capRes.json()) as {
      discoveredSkills: Array<{ name: string; source: string; level: string; conflictReason?: string | null }>;
    };
    expect(caps.discoveredSkills.find((s) => s.name === "custom-deploy")?.level).toBe("prepared");
    expect(caps.discoveredSkills.find((s) => s.name === "conflict-skill")?.level).toBe("pending_or_conflict");

    // Trigger a main turn where adapter exposes native_discovered & fires tool.started for custom-deploy -> recently_used
    const sendRes = await cmd("companion.send", { companionId: primaryId, text: "Check skills" });
    expect(sendRes.status).toBe("accepted");
    const session = await adapter.waitForSend(1);
    session.listDiscoveredSkills = async () => [
      {
        name: "custom-deploy",
        nativePath: join(companionDir, ".claude", "skills", "custom-deploy", "SKILL.md"),
        scope: "project",
        enabled: true,
      },
      {
        name: "user-extra-skill",
        nativePath: join(userSkillDir, "SKILL.md"),
        scope: "project",
        enabled: true,
      },
    ];
    session.emit({
      type: "tool.started",
      callId: "call_sk_1",
      toolKind: "execute",
      title: "skill:custom-deploy",
      input: { skill: "custom-deploy" },
      locations: [],
    });
    session.emit({ type: "turn.done", status: "completed", message: null });

    // Poll until turn finishes and post-turn listDiscoveredSkills() settles
    await new Promise((r) => setTimeout(r, 80));

    capRes = await http(CompanionRoutes.companionCapabilities(primaryId));
    caps = (await capRes.json()) as typeof caps;
    expect(caps.discoveredSkills.find((s) => s.name === "custom-deploy")?.level).toBe("recently_used");
    expect(caps.discoveredSkills.find((s) => s.name === "user-extra-skill")?.level).toBe("native_discovered");
  });

  it("runs >= 2 concurrent Workers in isolated scratch/ dirs, coalesces P2 private_wake, and surfaces Companion nodes in coordinationId DAG", async () => {
    const { dir, host, adapter, cmd, http } = await setup();
    const primaryId = host.snapshot().primaryCompanionId!;
    const coordId = "coord_companion_stage2_1";

    // Create Matter linked to coordinationId
    const matterRes = await cmd("companion.matter.create", {
      companionId: primaryId,
      title: "Parallel Code Investigation",
      coordinationId: coordId,
    });
    expect(matterRes.status).toBe("accepted");
    const matterId = matterRes.result!.matterId!;

    // Start 2 concurrent Workers in separate scratch/ dirs sharing coordinationId
    const w1 = await cmd("companion.worker.start", {
      companionId: primaryId,
      matterId,
      coordinationId: coordId,
      title: "Inspect API routes",
      brief: "Audit companion routes",
    });
    const w2 = await cmd("companion.worker.start", {
      companionId: primaryId,
      matterId,
      coordinationId: coordId,
      title: "Inspect storage indices",
      brief: "Audit SQLite tables",
    });
    expect(w1.status).toBe("accepted");
    expect(w2.status).toBe("accepted");

    const s1 = await adapter.waitForSend(1);
    const s2 = await adapter.waitForSend(2);
    expect(w1.result!.scratchRelDir).not.toBe(w2.result!.scratchRelDir);
    expect(existsSync(join(dir, "companions", "ramulus", w1.result!.scratchRelDir!))).toBe(true);
    expect(existsSync(join(dir, "companions", "ramulus", w2.result!.scratchRelDir!))).toBe(true);

    // Check coordinationId orchestration DAG includes CompanionMatter and both CompanionWorkerSession nodes
    const dagRes = await http(Routes.graphDag(coordId));
    expect(dagRes.status).toBe(200);
    const dag = (await dagRes.json()) as {
      nodes: Array<{ id: string; profile: string }>;
      edges: Array<{ from: string; to: string; kind: string }>;
    };
    expect(dag.nodes.some((n) => n.id === matterId && n.profile === "companion-matter")).toBe(true);
    expect(dag.nodes.some((n) => n.id === w1.result!.workerId && n.profile === "companion-worker")).toBe(true);
    expect(dag.nodes.some((n) => n.id === w2.result!.workerId && n.profile === "companion-worker")).toBe(true);

    // Both Workers report within coalesce window -> single coalesced P2 private_wake Main turn
    const w1Token = (s1.options.env as Record<string, string>).RAMULUS_AGENT_TOKEN!;
    const w2Token = (s2.options.env as Record<string, string>).RAMULUS_AGENT_TOKEN!;
    expect(w1Token).toBeTruthy();
    expect(w2Token).toBeTruthy();

    const agentApp = createApp(host, { agentSocket: true });
    const ctx1 = await agentApp.request(CompanionRoutes.companionTurnContext(primaryId), {
      headers: { authorization: `Ramulus-Agent ${w1Token}` },
    });
    const ctx2 = await agentApp.request(CompanionRoutes.companionTurnContext(primaryId), {
      headers: { authorization: `Ramulus-Agent ${w2Token}` },
    });
    expect(ctx1.status).toBe(200);
    expect(ctx2.status).toBe(200);
    expect(((await ctx1.json()) as { scratchRelDir: string }).scratchRelDir).toBe(w1.result!.scratchRelDir);
    expect(((await ctx2.json()) as { scratchRelDir: string }).scratchRelDir).toBe(w2.result!.scratchRelDir);
    const rep1 = await appFetchCmd(host, agentApp, w1Token, "companion.worker.report", {
      companionId: primaryId,
      workerId: w1.result!.workerId,
      opId: `wrep1-${Date.now()}`,
      status: "done",
      summary: "API routes verified cleanly.",
    });
    expect(rep1.status).toBe(200);
    const rep2 = await appFetchCmd(host, agentApp, w2Token, "companion.worker.report", {
      companionId: primaryId,
      workerId: w2.result!.workerId,
      opId: `wrep2-${Date.now()}`,
      status: "done",
      summary: "Storage indices verified cleanly.",
    });
    expect(rep2.status).toBe(200);

    s1.emit({ type: "turn.done", status: "completed", message: null });
    s2.emit({ type: "turn.done", status: "completed", message: null });

    // Wait for Main coalesced P2 private_wake turn (3rd session or first main session)
    const wakeSession = await adapter.waitForSend(3);
    expect(wakeSession.sent[0]!.text).toContain("API routes verified cleanly.");
    expect(wakeSession.sent[0]!.text).toContain("Storage indices verified cleanly.");
    wakeSession.emit({ type: "turn.done", status: "completed", message: null });

    // Confirm exactly ONE P2 internal_wake turn was enqueued for both worker reports
    const turns = host.repo.companionTurns(primaryId).filter((t) => t.priority === "P2" && t.sourceKind === "internal_wake");
    expect(turns).toHaveLength(1);
    void createHash;
  });

  it("logs bounded tool input previews, propagates tool metadata to tool.done, and supports semantic readTurnTrace filters & search", async () => {
    const { host, adapter, cmd, http } = await setup();
    const primaryId = host.snapshot().primaryCompanionId!;

    const sent = await cmd("companion.send", { companionId: primaryId, text: "Check Companion trace filters", mode: "queue" });
    expect(sent.status).toBe("accepted");
    const turnId = sent.result!.turnId!;

    const session = await adapter.waitForSend(1);
    session.emit({ type: "reasoning.delta", key: "r1", delta: "Checking workspace memory files." });
    session.emit({
      type: "tool.started",
      callId: "call-read-1",
      toolKind: "read",
      title: "Read SOUL.md",
      input: { path: "SOUL.md", limit: 200 },
      locations: [],
    });
    session.emit({
      type: "tool.done",
      callId: "call-read-1",
      status: "completed",
      output: "# Ramulus Companion",
      exitCode: null,
      diffs: null,
    });
    session.emit({ type: "text.delta", key: "t1", delta: "All clear on SOUL.md!" });
    session.emit({ type: "error", code: "rate_limited", message: "Minor retryable note", retryable: true });

    await expect.poll(() => host.repo.companionTurn(turnId)?.status, { timeout: 15_000 }).toBe("failed");

    // All entries
    const allRes = await http(CompanionRoutes.companionTurnTrace(primaryId, turnId));
    expect(allRes.status).toBe(200);
    const allBody = (await allRes.json()) as { entries: Array<Record<string, unknown>> };
    const started = allBody.entries.find((e) => e.type === "tool.started");
    const done = allBody.entries.find((e) => e.type === "tool.done");
    expect(started?.input).toEqual({ path: "SOUL.md", limit: 200 });
    expect(done?.title).toBe("Read SOUL.md");
    expect(done?.toolKind).toBe("read");

    // Semantic filters: thinking -> reasoning.*, tools -> tool.*, errors -> error, replies -> text.*
    const thinkingRes = await http(`${CompanionRoutes.companionTurnTrace(primaryId, turnId)}?filter=thinking`);
    const thinkingBody = (await thinkingRes.json()) as { entries: Array<Record<string, unknown>> };
    expect(thinkingBody.entries.length).toBeGreaterThanOrEqual(1);
    expect(thinkingBody.entries.every((e) => String(e.type).startsWith("reasoning."))).toBe(true);

    const toolsRes = await http(`${CompanionRoutes.companionTurnTrace(primaryId, turnId)}?filter=tools`);
    const toolsBody = (await toolsRes.json()) as { entries: Array<Record<string, unknown>> };
    expect(toolsBody.entries.map((e) => e.type)).toEqual(["tool.started", "tool.done"]);

    const errorsRes = await http(`${CompanionRoutes.companionTurnTrace(primaryId, turnId)}?filter=errors`);
    const errorsBody = (await errorsRes.json()) as { entries: Array<Record<string, unknown>> };
    expect(errorsBody.entries).toHaveLength(1);
    expect(errorsBody.entries[0]?.code).toBe("rate_limited");

    const repliesRes = await http(`${CompanionRoutes.companionTurnTrace(primaryId, turnId)}?filter=replies`);
    const repliesBody = (await repliesRes.json()) as { entries: Array<Record<string, unknown>> };
    expect(repliesBody.entries.length).toBeGreaterThanOrEqual(1);
    expect(repliesBody.entries.every((e) => String(e.type).startsWith("text."))).toBe(true);

    // Free-text query matches inside tool input & title
    const searchRes = await http(`${CompanionRoutes.companionTurnTrace(primaryId, turnId)}?filter=SOUL.md`);
    const searchBody = (await searchRes.json()) as { entries: Array<Record<string, unknown>> };
    expect(searchBody.entries.some((e) => e.type === "tool.started")).toBe(true);
    expect(searchBody.entries.some((e) => e.type === "tool.done")).toBe(true);
  });
});

async function appFetchCmd(
  _host: unknown,
  app: ReturnType<typeof createApp>,
  token: string,
  type: string,
  payload: Record<string, unknown>,
) {
  return app.request(Routes.commands, {
    method: "POST",
    headers: {
      authorization: `Ramulus-Agent ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      type,
      commandId: `tok-${Math.random().toString(36).slice(2)}-${Date.now()}`,
      ...payload,
    }),
  });
}
