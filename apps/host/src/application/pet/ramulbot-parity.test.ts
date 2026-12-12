import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command, PetRoutes } from "@ramulus/core";
import { afterEach, describe, expect, it } from "vitest";
import { createHost } from "../../host.ts";
import { createApp } from "../../server.ts";
import { createControlledAdapter } from "../../testing/controlled-adapter.ts";
import { executeCommand } from "../commands.ts";

async function waitFor(pred: () => boolean, timeoutMs = 4000, label = "predicate"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

describe("Pet Mode Ramulbot parity & experience overhaul (Host E2E)", () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()?.();
  });

  async function setup(label: string) {
    const dir = mkdtempSync(join(tmpdir(), `ramulus-pet-parity-${label}-`));
    const adapter = createControlledAdapter("claude");
    const host = createHost(
      {
        home: dir,
        dataDir: join(dir, "host"),
        personalDir: join(dir, "personal"),
        petsDir: join(dir, "pets"),
        host: "127.0.0.1",
        port: 0,
        webDist: null,
        hostName: `Parity ${label}`,
      },
      {
        adapters: [adapter],
        probeOnStart: false,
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
      await host.remoteAccess.getStatus().catch(() => {});
      await host.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const cmd = (type: Parameters<typeof executeCommand>[1]["type"], payload: Record<string, unknown>) =>
      executeCommand(
        host,
        Command.parse({
          commandId: `cmd-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          type,
          ...payload,
        }),
      );

    return { dir, adapter, host, app, agentApp, operatorHeaders, cmd };
  }

  it("uploads Pet-scoped attachments, persists user artifacts, streams Range 206, and tracks real SQLite unreadCount + pet.markRead", async () => {
    const { adapter, host, app, agentApp, operatorHeaders, cmd } = await setup("attachments-unread");

    const created = await cmd("pet.create", { name: "Mochi", isPrimary: true, pinned: true });
    const petId = String(created.result?.petId ?? "");
    expect(petId).toBeTruthy();
    expect(host.repo.pet(petId)?.pinned).toBe(true);

    // 1. Upload attachment directly via Pet-scoped endpoint (no Workbench workspace needed)
    const contentText = "0123456789abcdefghij";
    const uploadRes = await app.request(PetRoutes.petAttachments(petId), {
      method: "POST",
      headers: operatorHeaders,
      body: JSON.stringify({
        kind: "file",
        name: "notes.txt",
        mime: "text/plain",
        dataBase64: Buffer.from(contentText, "utf8").toString("base64"),
      }),
    });
    expect(uploadRes.status).toBe(201);
    const uploadedRef = (await uploadRes.json()) as { id: string; name: string; mime: string };
    expect(uploadedRef.name).toBe("notes.txt");

    // 2. Send user message with uploaded attachment
    const sendReceipt = await cmd("pet.send", {
      petId,
      text: "Check this attachment please",
      attachments: [uploadedRef],
    });
    const userMsgId = String(sendReceipt.result?.messageId ?? "");
    const storedMsg = host.repo.petMessages(petId, { limit: 10 }).messages.find((m) => m.messageId === userMsgId);
    expect(storedMsg?.artifacts).toHaveLength(1);
    const artId = storedMsg!.artifacts[0]!.artifactId;
    expect(storedMsg!.artifacts[0]!.name).toBe("notes.txt");

    // 3. List Pet artifacts & verify HTTP Range 206 partial content streaming
    const listRes = await app.request(PetRoutes.petArtifacts(petId), { headers: operatorHeaders });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as Array<{ artifactId: string }>;
    expect(listBody.some((a) => a.artifactId === artId)).toBe(true);

    const rangeRes = await app.request(PetRoutes.petArtifact(petId, artId), {
      headers: { authorization: `Bearer ${host.token}`, range: "bytes=0-4" },
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get("accept-ranges")).toBe("bytes");
    expect(rangeRes.headers.get("content-range")).toBe(`bytes 0-4/${contentText.length}`);
    expect(await rangeRes.text()).toBe("01234");

    // 4. Publish via authenticated Pet turn token -> real SQLite unreadCount becomes 1
    const turn1Id = String(sendReceipt.result?.turnId ?? "");
    const s1 = await adapter.waitForSend(1, 1);
    const petTok1 = s1.options.env?.RAMULUS_AGENT_TOKEN ?? "";
    expect(petTok1).toBeTruthy();
    const pub1 = await agentApp.request("/api/commands", {
      method: "POST",
      headers: { authorization: `Ramulus-Agent ${petTok1}`, "content-type": "application/json" },
      body: JSON.stringify({
        commandId: "cmd-pub-0001",
        type: "pet.publish",
        petId,
        turnId: turn1Id,
        opId: "op-publish-001",
        intent: "answer",
        text: "Got your notes!",
      }),
    });
    expect(pub1.status).toBe(200);
    s1.emit({ type: "turn.done", status: "completed", message: null });
    await waitFor(() => (host.repo.petSummary(petId)?.unreadCount ?? 0) === 1, 3000, "unreadCount === 1");

    // 5. Mark read with seq=0 (clamps to latestSeq) -> unreadCount becomes 0
    await cmd("pet.markRead", { petId, lastReadSeq: 0 });
    expect(host.repo.petSummary(petId)?.unreadCount).toBe(0);

    // 6. Send a second turn -> new Pet reply still increments unreadCount back to 1 (never broken by clamping!)
    const send2Receipt = await cmd("pet.send", { petId, text: "Second message" });
    const turn2Id = String(send2Receipt.result?.turnId ?? "");
    await adapter.waitForSend(1, 2);
    const pub2 = await agentApp.request("/api/commands", {
      method: "POST",
      headers: {
        authorization: `Ramulus-Agent ${adapter.sessions.at(-1)?.options.env?.RAMULUS_AGENT_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        commandId: "cmd-pub-0002",
        type: "pet.publish",
        petId,
        turnId: turn2Id,
        opId: "op-publish-002",
        intent: "answer",
        text: "Second reply!",
      }),
    });
    expect(pub2.status).toBe(200);
    s1.emit({ type: "turn.done", status: "completed", message: null });
    await waitFor(() => (host.repo.petSummary(petId)?.unreadCount ?? 0) === 1, 3000, "second unreadCount === 1");
  });

  it("handles native permission.requested -> human pet.permission.answer (rejecting Pet tokens) and non-deadlocking question.requested", async () => {
    const { adapter, host, app, agentApp, operatorHeaders, cmd } = await setup("permissions");
    const created = await cmd("pet.create", { name: "Kuro", isPrimary: true });
    const petId = String(created.result?.petId ?? "");
    await cmd("pet.configure", { petId, patch: { permissionMode: "ask" } });

    const sent = await cmd("pet.send", { petId, text: "Run a shell check" });
    const turnId = String(sent.result?.turnId ?? "");
    const s1 = await adapter.waitForSend(1, 1);

    // Native question.requested should be auto-answered immediately without blocking
    s1.emit({
      type: "question.requested",
      requestId: "q-native-1",
      questions: [
        {
          id: "q1",
          header: null,
          multiSelect: false,
          allowOther: false,
          prompt: "Pick one?",
          options: ["A", "B"].map((label) => ({ label, description: null })),
        },
      ],
    });
    await waitFor(() => s1.answers.some((a) => a.requestId === "q-native-1"), 2000, "question auto-answered");

    // Native permission.requested should pause and expose pending permission via HTTP & snapshot
    s1.emit({
      type: "permission.requested",
      requestId: "perm-1",
      toolCallId: null,
      title: "Run shell command",
      detail: "echo hello",
      options: [
        { id: "allow-once", kind: "allow_once", label: "Allow once" },
        { id: "allow-always", kind: "allow_always", label: "Always allow" },
        { id: "reject", kind: "reject_once", label: "Deny" },
      ],
    });
    const getPerms = async () => {
      const res = await app.request(PetRoutes.petPermissions(petId), { headers: operatorHeaders });
      return (await res.json()) as Array<{ requestId: string }>;
    };
    let perms: Array<{ requestId: string }> = [];
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      perms = await getPerms();
      if (perms.length === 1) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(perms).toHaveLength(1);
    expect(perms[0]!.requestId).toBe("perm-1");

    // Pet-scoped token MUST be rejected when trying to self-approve pet.permission.answer
    const petToken = s1.options.env?.RAMULUS_AGENT_TOKEN;
    expect(petToken).toBeTruthy();
    {
      const rejectRes = await agentApp.request("/api/commands", {
        method: "POST",
        headers: { authorization: `Ramulus-Agent ${petToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          commandId: "cmd-pet-self-approve",
          type: "pet.permission.answer",
          petId,
          turnId,
          requestId: "perm-1",
          decision: "allow",
        }),
      });
      expect(rejectRes.status).toBe(403);
    }

    // Human operator answers permission -> relays to native session & clears pending list
    await cmd("pet.permission.answer", { petId, turnId, requestId: "perm-1", decision: "allow" });
    await waitFor(() => s1.answers.some((a) => a.requestId === "perm-1"), 2000, "permission relayed");
    expect(await getPerms()).toHaveLength(0);

    s1.emit({ type: "text.delta", key: "answer", delta: "Done!" });
    s1.emit({ type: "turn.done", status: "completed", message: null });
    await waitFor(() => host.repo.petTurn(turnId)?.status === "completed", 3000, "turn completed");
  });

  it("resumes persisted nativeRef across idle/crash, supports pet.session.reset, and wires MCP library ONLY on standard Main sessions", async () => {
    const { adapter, host, cmd } = await setup("resume-mcp");

    // Register an MCP server in Host Library
    const libEntry = await cmd("library.add", {
      resource: {
        kind: "mcp",
        name: "github",
        server: {
          transport: "stdio",
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-github"],
          env: [],
        },
      },
    });
    const entryId = String(libEntry.result?.entryId ?? libEntry.result?.id ?? "");
    expect(entryId).toBeTruthy();

    const created = await cmd("pet.create", { name: "Neko", isPrimary: true });
    const petId = String(created.result?.petId ?? "");
    await cmd("pet.configure", {
      petId,
      patch: { libraryBindings: [{ entryId, mode: "enable" }] },
    });

    // Turn 1: starts fresh session with MCP library wired
    await cmd("pet.send", { petId, text: "First turn" });
    const s1 = await adapter.waitForSend(1, 1);
    expect(s1.resumedFrom).toBeNull();
    const mcpNames = (s1.options.library?.servers ?? []).map((s) => s.name);
    expect(mcpNames.some((n) => n.includes("github"))).toBe(true);
    s1.emit({ type: "text.delta", key: "answer", delta: "Hello 1" });
    s1.emit({ type: "turn.done", status: "completed", message: null });
    await waitFor(() => host.repo.pet(petId)?.nativeRef !== null, 3000, "nativeRef persisted");
    const savedRef = host.repo.pet(petId)!.nativeRef!;

    // Close warm session (simulates idle-close / restart) -> Turn 2 should resume(savedRef)
    host.pet.dispatcher.invalidatePetSession(petId, "idle_close");
    await new Promise((r) => setTimeout(r, 20));
    expect(host.repo.pet(petId)?.nativeRef).toEqual(savedRef);

    const send2 = await cmd("pet.send", { petId, text: "Second turn after idle close" });
    const turn2Id = String(send2.result?.turnId ?? "");
    const s2 = await adapter.waitForSend(2, 1);
    expect(s2.resumedFrom).toEqual(savedRef);
    s2.emit({ type: "text.delta", key: "answer", delta: "Hello 2" });
    s2.emit({ type: "turn.done", status: "completed", message: null });
    await waitFor(() => host.repo.petTurn(turn2Id)?.status === "completed", 3000, "turn 2 completed");
    expect(host.repo.petTurn(turn2Id)?.sessionContinuity).toBe("resumed");

    // Reset session explicitly -> Turn 3 starts fresh without resumedFrom
    await cmd("pet.session.reset", { petId, reason: "user_reset" });
    expect(host.repo.pet(petId)?.nativeRef).toBeNull();

    await cmd("pet.send", { petId, text: "Third turn fresh" });
    const s3 = await adapter.waitForSend(3, 1);
    expect(s3.resumedFrom).toBeNull();
    s3.emit({ type: "text.delta", key: "answer", delta: "Hello 3" });
    s3.emit({ type: "turn.done", status: "completed", message: null });
  });

  it("supports queued message withdrawal and retrying failed turns with structured failureCode", async () => {
    const { adapter, host, cmd } = await setup("withdraw-retry");
    const created = await cmd("pet.create", { name: "Sora", isPrimary: true });
    const petId = String(created.result?.petId ?? "");

    // Start turn 1 and hold it running
    const r1 = await cmd("pet.send", { petId, text: "Long task 1" });
    const turn1Id = String(r1.result?.turnId ?? "");
    const s1 = await adapter.waitForSend(1, 1);

    // Queue turn 2 while turn 1 is running
    const r2 = await cmd("pet.send", { petId, text: "Queued message to withdraw", mode: "queue" });
    const turn2Id = String(r2.result?.turnId ?? "");
    const msg2Id = String(r2.result?.messageId ?? "");

    // Cancel queued turn 2 with withdrawMessage=true -> removes public message!
    await cmd("pet.turn.cancel", { petId, turnId: turn2Id, withdrawMessage: true });
    const msgsAfterWithdraw = host.repo.petMessages(petId, { limit: 20 }).messages;
    expect(msgsAfterWithdraw.some((m) => m.messageId === msg2Id)).toBe(false);

    // Fail turn 1 with rate limit error -> structured failureCode stored
    s1.emit({
      type: "error",
      code: "rate_limited",
      retryable: true,
      message: "429 rate_limit exceeded. Retry-After: 5",
    });
    await waitFor(() => host.repo.petTurn(turn1Id)?.status === "failed", 3000, "turn 1 failed");
    expect(host.repo.petTurn(turn1Id)?.failureCode).toBe("provider_rate_limit");

    // Retry turn 1 -> enqueues new turn with same input and completes
    const retryRes = await cmd("pet.turn.retry", { petId, turnId: turn1Id });
    const retriedTurnId = String(retryRes.result?.turnId ?? "");
    const sRetry = await waitFor(
      () => adapter.sessions.some((sess) => sess.sent.length >= 2) || adapter.sessions.length >= 2,
      3000,
      "retry dispatched",
    ).then(() => adapter.sessions.at(-1)!);
    sRetry.emit({ type: "text.delta", key: "answer", delta: "Recovered cleanly!" });
    sRetry.emit({ type: "turn.done", status: "completed", message: null });
    await waitFor(() => host.repo.petTurn(retriedTurnId)?.status === "completed", 3000, "retried turn done");
  });

  it("wires ramulus-env built-in skills + L0 guidance, full Ramulus domain auth/SSE, and Computer/Browser pet_turn safety enforcement", async () => {
    const { adapter, host, agentApp, cmd } = await setup("ramulus-wiring");
    const ws = host.snapshot().workspaces[0]!;
    const created = await cmd("pet.create", { name: "Shiba", isPrimary: true });
    const petId = String(created.result?.petId ?? "");

    // Grant writable access on workspace + scoped Computer access
    await cmd("pet.grant.workspace", { petId, scopeKind: "workspace", scopeId: ws.id, access: "workspace" });
    await cmd("pet.configure", {
      petId,
      patch: {
        computerScope: {
          isolationMode: "virtual_display",
          allowedApps: ["Notes"],
          allowedAppsRestricted: true,
          blockedApps: ["1Password"],
          blockPasswordFields: true,
          maxActionsPerMinute: 10,
          virtualDisplayOnly: true,
        },
      },
    });

    // 1. Standard Main turn receives `ramulus-env` built-ins + role-disjoint `ramulus-pet-main` + compact L0
    const sendRes = await cmd("pet.send", { petId, text: "Inspect Ramulus capabilities" });
    const turnId = String(sendRes.result?.turnId ?? "");
    const s1 = await adapter.waitForSend(1, 1);
    const lib = s1.options.library;
    expect(lib).toBeDefined();
    expect(lib?.guidanceScenario).toBe("pet");
    expect(lib?.l0Bootstrap).toContain("ramulus-env");
    expect(lib?.l0Bootstrap).toContain("ramulus-pet-main");
    const skillNames = (lib?.skills ?? []).map((s) => s.name);
    expect(skillNames).toContain("ramulus-pet-main");
    expect(skillNames).toContain("ramulus-browser");
    expect(skillNames).toContain("ramulus-computer");
    expect(skillNames).toContain("ramulus-orchestration");
    expect(skillNames).toContain("ramulus-worktree");
    expect(skillNames).toContain("ramulus-plans");
    expect(skillNames).toContain("ramulus-spec");
    expect(skillNames).toContain("ramulus-history");
    expect(skillNames).toContain("ramulus-genui");
    expect(skillNames).not.toContain("ramulus-pet-worker");
    expect(skillNames).not.toContain("ramulus-pet-delegate");

    const petToken = s1.options.env?.RAMULUS_AGENT_TOKEN ?? "";
    expect(petToken).toBeTruthy();
    const petHeaders = { authorization: `Ramulus-Agent ${petToken}`, "content-type": "application/json" };

    // 2. GET /api/context reflects Pet scope accurately (no unscoped leak)
    const ctxRes = await agentApp.request("/api/context", { headers: petHeaders });
    expect(ctxRes.status).toBe(200);
    const ctxJson = (await ctxRes.json()) as { scope: { allowedWorkspaceIds: string[] | null; readOnly?: boolean } };
    expect(ctxJson.scope.allowedWorkspaceIds).toContain(ws.id);
    expect(ctxJson.scope.readOnly).toBe(false);

    // 3. Agent lifecycle (create + send + stop + reports + SSE visibility) while keeping human-only agent.answer 403
    const createAg = await agentApp.request("/api/commands", {
      method: "POST",
      headers: petHeaders,
      body: JSON.stringify({
        commandId: "cmd-pet-ag-create",
        type: "agent.create",
        workspaceId: ws.id,
        executor: "claude",
        model: null,
        effort: null,
        permissionMode: "ask",
        parentId: null,
        text: "Check repo",
        mentions: [],
      }),
    });
    expect(createAg.status).toBe(200);
    const createdAgBody = (await createAg.json()) as { result?: { agentId?: string } };
    const childAgentId = createdAgBody.result?.agentId ?? "";
    expect(childAgentId).toBeTruthy();

    const getAg = await agentApp.request(`/api/agents/${childAgentId}`, { headers: petHeaders });
    expect(getAg.status).toBe(200);

    const stopAg = await agentApp.request("/api/commands", {
      method: "POST",
      headers: petHeaders,
      body: JSON.stringify({ commandId: "cmd-pet-ag-stop", type: "agent.stop", agentId: childAgentId }),
    });
    expect(stopAg.status).toBe(200);

    const answerBlocked = await agentApp.request("/api/commands", {
      method: "POST",
      headers: petHeaders,
      body: JSON.stringify({
        commandId: "cmd-pet-ag-answer-block",
        type: "agent.answer",
        agentId: childAgentId,
        requestId: "req-x",
        answer: { kind: "permission", optionId: "allow" },
      }),
    });
    expect(answerBlocked.status).toBe(403);

    const reportsRes = await agentApp.request("/api/orchestration/reports", { headers: petHeaders });
    expect(reportsRes.status).toBe(200);

    // 4. History & Spec/Knowledge: scoped reads succeed; host-internal/human-only routes are 403
    expect((await agentApp.request("/api/history/sessions", { headers: petHeaders })).status).toBe(200);
    expect((await agentApp.request("/api/history/status", { headers: petHeaders })).status).toBe(403);
    expect((await agentApp.request("/api/history/native/codex/fake-id", { headers: petHeaders })).status).toBe(403);
    expect((await agentApp.request("/api/knowledge/sources", { headers: petHeaders })).status).toBe(200);
    expect(
      (
        await agentApp.request("/api/knowledge/sources/src-1/promote-preview?targetWorkspaceId=w1&targetSubPath=docs", {
          headers: petHeaders,
        })
      ).status,
    ).toBe(403);

    // 5. Browser wiring: list/open/close allowed, sync & handoff/resume human-only 403
    expect((await agentApp.request("/api/browser/sessions", { headers: petHeaders })).status).toBe(200);
    const openBr = await agentApp.request("/api/browser/sessions", {
      method: "POST",
      headers: petHeaders,
      body: JSON.stringify({ workspaceId: ws.id, lazy: true }),
    });
    expect(openBr.status).toBe(201);
    const brSess = (await openBr.json()) as { id: string; agentId: string | null };
    expect(brSess.agentId).toBe(`pet:${petId}`);

    const listBr = (await (await agentApp.request("/api/browser/sessions", { headers: petHeaders })).json()) as Array<{
      id: string;
    }>;
    expect(listBr.some((b) => b.id === brSess.id)).toBe(true);

    expect(
      (
        await agentApp.request(`/api/browser/sessions/${brSess.id}/sync`, {
          method: "POST",
          headers: petHeaders,
          body: JSON.stringify({ title: "Spoof" }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await agentApp.request(`/api/browser/sessions/${brSess.id}/handoff/resume`, {
          method: "POST",
          headers: petHeaders,
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(403);
    expect(
      (await agentApp.request(`/api/browser/sessions/${brSess.id}`, { method: "DELETE", headers: petHeaders })).status,
    ).toBe(204);

    // 6. Computer pet_turn wiring + computerScope & human-only guardrails
    const compListRes = await agentApp.request("/api/computer/sessions", { headers: petHeaders });
    expect(compListRes.status).toBe(200);
    expect(
      (
        await agentApp.request("/api/computer/settings", {
          method: "PUT",
          headers: petHeaders,
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await agentApp.request("/api/computer/emergency-stop", {
          method: "POST",
          headers: petHeaders,
          body: JSON.stringify({ reason: "pet try" }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await agentApp.request("/api/commands", {
          method: "POST",
          headers: petHeaders,
          body: JSON.stringify({
            commandId: "cmd-pet-comp-fg",
            type: "computer.session.open",
            targetId: "screen:0",
            workspaceId: ws.id,
            isolationMode: "allow_foreground",
          }),
        })
      ).status,
    ).toBe(403);

    // 7. Trace preserves cacheReadTokens and scope on usage events
    s1.emit({
      type: "usage",
      scope: "turn",
      inputTokens: 12000,
      outputTokens: 320,
      cacheReadTokens: 9800,
      contextWindow: 200000,
    });
    s1.emit({ type: "turn.done", status: "completed", message: null });
    await waitFor(() => host.repo.petTurn(turnId)?.status === "completed", 3000, "wiring turn completed");

    const tracePage = host.pet.dispatcher.readTurnTrace(petId, turnId, { offset: 0, limit: 100 });
    const usageEntry = tracePage.entries.find(
      (e): e is Record<string, unknown> =>
        typeof e === "object" && e !== null && (e as { type?: unknown }).type === "usage",
    );
    expect(usageEntry).toMatchObject({
      type: "usage",
      scope: "turn",
      inputTokens: 12000,
      outputTokens: 320,
      cacheReadTokens: 9800,
      contextWindow: 200000,
    });
  });

  it("normalizes legacy SQLite pets and pet_defaults rows missing nativeRef and other newer fields without crashing turns", async () => {
    const { adapter, host, cmd } = await setup("legacy-pet-normalization");

    const created = await cmd("pet.create", { name: "Shiba", isPrimary: true });
    const petId = String(created.result?.petId ?? "");
    expect(petId).toBeTruthy();

    // Sync workspace first so workspaceRevision is already up to date (reproduces the exact
    // condition where executeTurn skips workspaceRevisionChanged reset and hits canResumeNative).
    const before = host.repo.pet(petId)!;
    const synced = host.pet.sync.syncWorkspace(before, host.pet.defaults.get());
    host.repo.write(() => {
      host.repo.savePet({ ...before, workspaceRevision: synced.workspaceRevision });
    });

    // Simulate pre-nativeRef SQLite JSON persisted before commit 1f8a0a6 (missing newer keys).
    const rawPetRow = host.repo.db
      .stmt<[string], { data: string }>("SELECT data FROM pets WHERE pet_id = ?")
      .get(petId);
    expect(rawPetRow).toBeTruthy();
    const legacyPet = JSON.parse(rawPetRow!.data) as Record<string, unknown>;
    delete legacyPet.nativeRef;
    delete legacyPet.nativeSessionConfigHash;
    delete legacyPet.pinned;
    delete legacyPet.lastReadSeq;
    delete legacyPet.libraryBindings;
    delete legacyPet.workspaceGrants;
    host.repo.db
      .stmt<[string, string]>("UPDATE pets SET data = ? WHERE pet_id = ?")
      .run(JSON.stringify(legacyPet), petId);

    // Simulate legacy pet_defaults row missing libraryBindings, voice, and quietHours.
    host.pet.defaults.ensureInitialized();
    const rawDefaultsRow = host.repo.db
      .stmt<[], { data: string }>("SELECT data FROM pet_defaults WHERE slot = 1")
      .get();
    expect(rawDefaultsRow).toBeTruthy();
    const legacyDefaults = JSON.parse(rawDefaultsRow!.data) as Record<string, unknown>;
    delete legacyDefaults.libraryBindings;
    delete legacyDefaults.voice;
    delete legacyDefaults.quietHours;
    host.repo.db.stmt<[string]>("UPDATE pet_defaults SET data = ? WHERE slot = 1").run(JSON.stringify(legacyDefaults));

    // All read paths must backfill safe defaults immediately.
    const normalizedDefaults = host.repo.petDefaults()!;
    expect(normalizedDefaults.libraryBindings).toEqual([]);
    expect(normalizedDefaults.quietHours).toEqual({
      enabled: true,
      start: "23:00",
      end: "08:00",
      timeZone: "UTC",
    });
    expect(normalizedDefaults.voice).toEqual({
      sttEnabled: true,
      ttsEnabled: false,
      autoReadReplies: false,
      defaultVoiceId: null,
    });

    for (const loaded of [
      host.repo.pet(petId),
      host.repo.pets().find((p) => p.petId === petId) ?? null,
      host.repo.petBySlug(before.slug),
      host.repo.petByWorkspacePath(before.workspacePath),
      host.repo.primaryPet(),
    ]) {
      expect(loaded).not.toBeNull();
      expect(loaded!.nativeRef).toBeNull();
      expect(loaded!.nativeSessionConfigHash).toBeNull();
      expect(loaded!.pinned).toBe(false);
      expect(loaded!.lastReadSeq).toBe(0);
      expect(loaded!.libraryBindings).toEqual([]);
      expect(loaded!.workspaceGrants).toEqual([]);
    }

    // Sending a chat turn must start a fresh session cleanly instead of throwing
    // `Cannot read properties of undefined (reading 'executor')`.
    const sendRes = await cmd("pet.send", { petId, text: "hello 你可以看见mcp吗" });
    const turnId = String(sendRes.result?.turnId ?? "");
    const s1 = await adapter.waitForSend(1, 1);
    expect(s1.resumedFrom).toBeNull();
    s1.emit({ type: "text.delta", key: "answer", delta: "可以看见！" });
    s1.emit({ type: "turn.done", status: "completed", message: null });
    await waitFor(() => host.repo.petTurn(turnId)?.status === "completed", 3000, "legacy pet turn completed");
    expect(host.repo.petTurn(turnId)?.error).toBeNull();
    expect(host.repo.petTurn(turnId)?.sessionContinuity).toBe("fresh");

    // Stored SQLite row self-heals with normalized fields after write.
    const healedRaw = host.repo.db
      .stmt<[string], { data: string }>("SELECT data FROM pets WHERE pet_id = ?")
      .get(petId);
    const healedParsed = JSON.parse(healedRaw!.data) as Record<string, unknown>;
    expect(healedParsed.pinned).toBe(false);
    expect(healedParsed.libraryBindings).toEqual([]);
    expect(healedParsed.nativeRef).toMatchObject({ executor: "claude" });

    // Malformed nativeRef object in SQLite also normalizes to null and recovers cleanly on next turn.
    host.pet.dispatcher.invalidatePetSession(petId, "idle_close");
    await new Promise((r) => setTimeout(r, 20));
    const corruptedPet = { ...healedParsed, nativeRef: {} };
    host.repo.db
      .stmt<[string, string]>("UPDATE pets SET data = ? WHERE pet_id = ?")
      .run(JSON.stringify(corruptedPet), petId);
    expect(host.repo.pet(petId)?.nativeRef).toBeNull();

    const sendRes2 = await cmd("pet.send", { petId, text: "second turn after malformed nativeRef" });
    const turnId2 = String(sendRes2.result?.turnId ?? "");
    const s2 = await adapter.waitForSend(2, 1);
    expect(s2.resumedFrom).toBeNull();
    s2.emit({ type: "text.delta", key: "answer", delta: "ok" });
    s2.emit({ type: "turn.done", status: "completed", message: null });
    await waitFor(() => host.repo.petTurn(turnId2)?.status === "completed", 3000, "corrupted ref turn completed");
    expect(host.repo.petTurn(turnId2)?.error).toBeNull();
  });

  it("resets nativeSessionState from starting back to dormant on startup failure, classifies runtime crashes as unknown, and isolates worker native state", async () => {
    const { adapter, host, cmd } = await setup("startup-fail-and-worker-isolation");

    const created = await cmd("pet.create", { name: "Shiba", isPrimary: true });
    const petId = String(created.result?.petId ?? "");
    expect(host.repo.pet(petId)?.nativeSessionState).toBe("dormant");

    // 1. Force adapter.start() to throw an unexpected runtime error before warm session is established.
    const origStart = adapter.start.bind(adapter);
    let shouldFailStart = true;
    adapter.start = async (opts) => {
      if (shouldFailStart) {
        shouldFailStart = false;
        throw new TypeError("Simulated adapter boot crash");
      }
      return origStart(opts);
    };

    const failedSend = await cmd("pet.send", { petId, text: "hello crash" });
    const failedTurnId = String(failedSend.result?.turnId ?? "");
    await waitFor(() => host.repo.petTurn(failedTurnId)?.status === "failed", 3000, "failed turn finalized");

    const failedTurn = host.repo.petTurn(failedTurnId)!;
    expect(failedTurn.error).toContain("Simulated adapter boot crash");
    expect(failedTurn.failureCode).toBe("unknown");
    // Main Pet must NOT remain stuck in `starting` after startup throws.
    expect(host.repo.pet(petId)?.nativeSessionState).toBe("dormant");

    // 2. Starting a background Pet Worker must NOT clobber the main Pet's dormant nativeSessionState.
    const workerStart = await cmd("pet.worker.start", {
      petId,
      title: "Background check",
      brief: "Inspect logs quietly",
    });
    const workerId = String(workerStart.result?.workerId ?? "");
    expect(workerId).toBeTruthy();

    const workerSession = await adapter.waitForSend(1, 1);
    expect(host.repo.pet(petId)?.nativeSessionState).toBe("dormant");
    workerSession.emit({ type: "turn.done", status: "completed", message: null });
    await waitFor(() => host.repo.petWorker(workerId)?.status === "idle", 3000, "worker completed to idle");
    expect(host.repo.pet(petId)?.nativeSessionState).toBe("dormant");
  });

  it("recovers stale Pet nativeSessionState, orphaned turns, and orphaned workers on Host restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-pet-parity-restart-recover-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const adapter1 = createControlledAdapter("claude");
    const host1 = createHost(
      {
        home: dir,
        dataDir: join(dir, "host"),
        personalDir: join(dir, "personal"),
        petsDir: join(dir, "pets"),
        host: "127.0.0.1",
        port: 0,
        webDist: null,
        hostName: "Restart Recover 1",
      },
      { adapters: [adapter1], probeOnStart: false },
    );
    await host1.executors.refresh();

    const created = await executeCommand(
      host1,
      Command.parse({ commandId: "cmd-create-recover", type: "pet.create", name: "Shiba", isPrimary: true }),
    );
    const petId = String(created.result?.petId ?? "");

    // Simulate a sudden Host crash while a Pet had `starting` state, a persisted nativeRef,
    // an in-flight running turn, and an in-flight running worker.
    const existing = host1.repo.pet(petId)!;
    const savedRef = { executor: "claude", nativeId: "native-persisted-1" };
    host1.repo.write(() => {
      host1.repo.savePet(
        {
          ...existing,
          nativeSessionState: "starting",
          nativeRef: savedRef,
          nativeSessionConfigHash: "cfg-hash-1",
        },
        { emit: false },
      );
      host1.repo.savePetTurn(
        {
          turnId: "pturn-orphaned-1",
          petId,
          priority: "P0",
          sourceKind: "chat",
          triggerId: null,
          triggerRunId: null,
          untrustedSource: false,
          grantCap: "standard",
          status: "running",
          publicDelivery: null,
          silenceReason: null,
          executor: "claude",
          model: null,
          nativeSessionId: null,
          sessionResetReason: null,
          sessionContinuity: null,
          workspaceRevision: existing.workspaceRevision,
          inputPreview: "orphaned turn",
          originMessageId: null,
          traceRelPath: "traces/pturn-orphaned-1.jsonl",
          toolCount: 0,
          activeTool: "shell",
          plan: [],
          thoughtDurationMs: null,
          lastEventAt: Date.now(),
          error: null,
          failureCode: null,
          retryAt: null,
          queuedAt: Date.now(),
          startedAt: Date.now(),
          endedAt: null,
        },
        { emit: false },
      );
      host1.repo.savePetWorker(
        {
          workerId: "pwrk-orphaned-1",
          petId,
          taskId: "task-orphaned-1",
          title: "Interrupted worker",
          brief: "Collect status",
          matterId: null,
          coordinationId: null,
          scratchRelDir: "scratch/task-orphaned-1/pwrk-orphaned-1",
          executor: "claude",
          model: null,
          status: "running",
          reportSummary: null,
          reportArtifacts: [],
          latestProgress: null,
          createdAt: Date.now(),
          updatedAt: Date.now(),
          endedAt: null,
        },
        { emit: false },
      );
    });

    await host1.remoteAccess.getStatus().catch(() => {});
    await host1.close();

    // Reopen Host on the same SQLite DB: startup `pet.recover()` must heal all stale state.
    const adapter2 = createControlledAdapter("claude");
    const host2 = createHost(
      {
        home: dir,
        dataDir: join(dir, "host"),
        personalDir: join(dir, "personal"),
        petsDir: join(dir, "pets"),
        host: "127.0.0.1",
        port: 0,
        webDist: null,
        hostName: "Restart Recover 2",
      },
      { adapters: [adapter2], probeOnStart: false },
    );
    cleanups.push(async () => {
      await host2.remoteAccess.getStatus().catch(() => {});
      await host2.close();
    });
    await host2.executors.refresh();

    const recoveredPet = host2.repo.pet(petId)!;
    expect(recoveredPet.nativeSessionState).toBe("dormant");
    // Persisted nativeRef & config hash stay intact for cross-restart resume.
    expect(recoveredPet.nativeRef).toEqual(savedRef);
    expect(recoveredPet.nativeSessionConfigHash).toBe("cfg-hash-1");

    const recoveredTurn = host2.repo.petTurn("pturn-orphaned-1")!;
    expect(recoveredTurn.status).toBe("unknown");
    expect(recoveredTurn.activeTool).toBeNull();
    expect(recoveredTurn.endedAt).not.toBeNull();

    const recoveredWorker = host2.repo.petWorker("pwrk-orphaned-1")!;
    expect(recoveredWorker.status).toBe("failed");
    expect(recoveredWorker.endedAt).not.toBeNull();
    expect(host2.repo.petSummary(petId)?.activeWorkerCount).toBe(0);

    // Unknown turn can be explicitly reconciled via pet.turn.check.
    const checked = await executeCommand(
      host2,
      Command.parse({
        commandId: "cmd-check-orphaned",
        type: "pet.turn.check",
        petId,
        turnId: "pturn-orphaned-1",
      }),
    );
    expect(checked.result?.status).toBe("failed");
    expect(host2.repo.petTurn("pturn-orphaned-1")?.status).toBe("failed");
  });
});
