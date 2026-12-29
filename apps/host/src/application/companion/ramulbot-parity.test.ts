import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command, CompanionRoutes, classifyApprovalRisk, companionFsWorkspaceId } from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHost } from "../../host.ts";
import { createApp } from "../../server.ts";
import { createControlledAdapter } from "../../testing/controlled-adapter.ts";
import { executeCommand } from "../commands.ts";

function deferredAck() {
  let resolve!: () => void;
  const promise = new Promise<void>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

async function waitFor(pred: () => boolean, timeoutMs = 4000, label = "predicate"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

describe("Companion Mode Ramulbot parity & experience overhaul (Host E2E)", () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()?.();
  });

  async function setup(label: string) {
    const dir = mkdtempSync(join(tmpdir(), `ramulus-companion-parity-${label}-`));
    const adapter = createControlledAdapter("claude");
    const host = createHost(
      {
        home: dir,
        dataDir: join(dir, "host"),
        personalDir: join(dir, "personal"),
        companionsDir: join(dir, "companions"),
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

  it("uploads Companion-scoped attachments, persists user artifacts, streams Range 206, and tracks real SQLite unreadCount + companion.markRead", async () => {
    const { adapter, host, app, agentApp, operatorHeaders, cmd } = await setup("attachments-unread");

    const created = await cmd("companion.create", { name: "Mochi", isPrimary: true, pinned: true });
    const companionId = String(created.result?.companionId ?? "");
    expect(companionId).toBeTruthy();
    expect(host.repo.companion(companionId)?.pinned).toBe(true);

    // 1. Upload attachment directly via Companion-scoped endpoint (no Workbench workspace needed)
    const contentText = "0123456789abcdefghij";
    const uploadRes = await app.request(CompanionRoutes.companionAttachments(companionId), {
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
    const sendReceipt = await cmd("companion.send", {
      companionId,
      text: "Check this attachment please",
      attachments: [uploadedRef],
    });
    const userMsgId = String(sendReceipt.result?.messageId ?? "");
    const storedMsg = host.repo
      .companionMessages(companionId, { limit: 10 })
      .messages.find((m) => m.messageId === userMsgId);
    expect(storedMsg?.artifacts).toHaveLength(1);
    const artId = storedMsg!.artifacts[0]!.artifactId;
    expect(storedMsg!.artifacts[0]!.name).toBe("notes.txt");

    // 3. List Companion artifacts & verify HTTP Range 206 partial content streaming
    const listRes = await app.request(CompanionRoutes.companionArtifacts(companionId), { headers: operatorHeaders });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as Array<{ artifactId: string }>;
    expect(listBody.some((a) => a.artifactId === artId)).toBe(true);

    const rangeRes = await app.request(CompanionRoutes.companionArtifact(companionId, artId), {
      headers: { authorization: `Bearer ${host.token}`, range: "bytes=0-4" },
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get("accept-ranges")).toBe("bytes");
    expect(rangeRes.headers.get("content-range")).toBe(`bytes 0-4/${contentText.length}`);
    expect(await rangeRes.text()).toBe("01234");

    // 4. Publish via authenticated Companion turn token -> real SQLite unreadCount becomes 1
    const turn1Id = String(sendReceipt.result?.turnId ?? "");
    const s1 = await adapter.waitForSend(1, 1);
    const companionTok1 = s1.options.env?.RAMULUS_AGENT_TOKEN ?? "";
    expect(companionTok1).toBeTruthy();
    const pub1 = await agentApp.request("/api/commands", {
      method: "POST",
      headers: { authorization: `Ramulus-Agent ${companionTok1}`, "content-type": "application/json" },
      body: JSON.stringify({
        commandId: "cmd-pub-0001",
        type: "companion.publish",
        companionId,
        turnId: turn1Id,
        opId: "op-publish-001",
        intent: "answer",
        text: "Got your notes!",
      }),
    });
    expect(pub1.status).toBe(200);
    s1.emit({ type: "turn.done", status: "completed", message: null });
    await waitFor(() => (host.repo.companionSummary(companionId)?.unreadCount ?? 0) === 1, 3000, "unreadCount === 1");

    // 5. Mark read with seq=0 (clamps to latestSeq) -> unreadCount becomes 0
    await cmd("companion.markRead", { companionId, lastReadSeq: 0 });
    expect(host.repo.companionSummary(companionId)?.unreadCount).toBe(0);

    // 6. Send a second turn -> new Companion reply still increments unreadCount back to 1 (never broken by clamping!)
    const send2Receipt = await cmd("companion.send", { companionId, text: "Second message" });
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
        type: "companion.publish",
        companionId,
        turnId: turn2Id,
        opId: "op-publish-002",
        intent: "answer",
        text: "Second reply!",
      }),
    });
    expect(pub2.status).toBe(200);
    s1.emit({ type: "turn.done", status: "completed", message: null });
    await waitFor(
      () => (host.repo.companionSummary(companionId)?.unreadCount ?? 0) === 1,
      3000,
      "second unreadCount === 1",
    );
  });

  it("retries immutable user uploads and publishes only root text into the original matter exactly once", async () => {
    const { adapter, host, cmd } = await setup("artifact-retry");
    const companionId = String((await cmd("companion.create", { name: "Mica" })).result?.companionId);
    const matterId = String((await cmd("companion.matter.create", { companionId, title: "Notes" })).result?.matterId);
    const upload = host.companion.attachments!;
    const file = upload.create(companionFsWorkspaceId(companionId), {
      kind: "file",
      name: "sample.txt",
      mime: "text/plain",
      bytes: Buffer.from("a note"),
    });
    const sent = await cmd("companion.send", { companionId, text: "", matterId, attachments: [file] });
    const turnId = String(sent.result?.turnId);
    const first = await adapter.waitForSend(1);
    first.emit({ type: "error", code: "rate_limited", message: "429", retryable: true });
    await waitFor(() => host.repo.companionTurn(turnId)?.status === "failed");
    const page = () => host.repo.companionMessages(companionId, { matterId, limit: 20 }).messages;
    expect(page().map((message) => message.role)).toEqual(["user", "system"]);
    rmSync(upload.get(file.id)!.filePath);
    const publish = vi.spyOn(host.companion.triggers, "handleMessagePublished").mockResolvedValue(undefined);
    const retry = await cmd("companion.turn.retry", { companionId, turnId });
    const second = await adapter.waitForSend(2);
    const files = second.sent[0]?.attachments;
    expect(files).toMatchObject([{ name: file.name, kind: file.kind, sha256: file.sha256 }]);
    expect(readFileSync(files![0]!.filePath!, "utf8")).toBe("a note");
    second.emit({ type: "text.delta", key: "answer", delta: "Root " });
    second.emit({
      type: "tool.started",
      subagentId: "child",
      callId: "lookup",
      title: "Lookup",
      toolKind: "read",
      input: null,
      locations: [],
    });
    second.emit({ type: "text.delta", key: "answer", subagentId: "child", delta: "child draft" });
    second.emit({ type: "text.done", key: "child", subagentId: "child", text: "private result" });
    second.emit({
      type: "question.requested",
      mode: "message",
      requestId: "child-question",
      subagentId: "child",
      questions: [{ id: "q", header: null, prompt: "Internal?", multiSelect: false, allowOther: true, options: [] }],
    });
    second.emit({ type: "text.delta", key: "answer", delta: "response" });
    second.emit({ type: "turn.done", status: "completed", message: null });
    await waitFor(() => host.repo.companionTurn(String(retry.result?.turnId))?.status === "completed");
    expect(page().at(-1)).toMatchObject({ role: "companion", text: "Root response", matterId });
    expect(publish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ messageId: page().at(-1)?.messageId }));
    writeFileSync(files![0]!.filePath!, "b note");
    expect(await cmd("companion.turn.retry", { companionId, turnId })).toMatchObject({
      status: "rejected",
      error: { code: "invalid_state" },
    });
    rmSync(files![0]!.filePath!);
    expect((await cmd("companion.turn.retry", { companionId, turnId })).status).toBe("rejected");
    expect(second.sent).toHaveLength(1);
  });

  it("keeps an unacknowledged approval pending and relays typed confirmations only after a human decision", async () => {
    const { adapter, host, cmd } = await setup("permission-delivery");
    const companionId = String((await cmd("companion.create", { name: "Iris" })).result?.companionId);
    await cmd("companion.configure", { companionId, patch: { permissionMode: "ask" } });
    const sent = await cmd("companion.send", { companionId, text: "Confirm" });
    const turnId = String(sent.result?.turnId);
    const session = await adapter.waitForSend(1);
    const pending = () => host.companion.dispatcher.listPendingPermissions(companionId);
    const answer = (requestId: string, decision: string) =>
      cmd("companion.permission.answer", { companionId, turnId, requestId, decision });
    const gateway = vi.spyOn(session, "answer").mockRejectedValueOnce(new Error("adapter unavailable"));
    session.emit({
      type: "permission.requested",
      requestId: "write",
      title: "Write",
      detail: null,
      toolCallId: null,
      options: [
        { id: "yes", kind: "allow_once", label: "Allow" },
        { id: "no", kind: "reject_once", label: "Deny" },
      ],
    });
    await waitFor(() => pending().length === 1);
    expect((await answer("write", "deny")).status).toBe("rejected");
    expect(pending()).toHaveLength(1);
    const ack = deferredAck();
    gateway.mockImplementationOnce(() => ack.promise);
    const first = answer("write", "deny");
    await waitFor(() => gateway.mock.calls.length === 2);
    expect(pending()).toHaveLength(1);
    expect((await answer("write", "allow")).status).toBe("rejected");
    ack.resolve();
    expect((await first).status).toBe("accepted");
    expect(pending()).toHaveLength(0);
    expect(gateway).toHaveBeenCalledTimes(2);
    for (const requestId of ["url", "form", "withdraw"]) {
      session.emit({
        type: "question.requested",
        requestId,
        skipPolicy: "request",
        questions: [
          {
            id: "confirm",
            prompt: "Check login",
            header: null,
            fieldKind: requestId === "form" ? "choice" : "url",
            url: requestId === "form" ? null : "https://example.invalid/login",
            required: true,
            options: ["accept", "decline"].map((label) => ({ label, description: null })),
            multiSelect: false,
            allowOther: false,
          },
        ],
      });
      await waitFor(() => pending().length === 1);
      expect(pending()[0]).toMatchObject({ requestId, confirmation: true, allowAlways: false });
      expect(session.answers.some((entry) => entry.requestId === requestId)).toBe(false);
      if (requestId === "withdraw") {
        const delayed = deferredAck();
        gateway.mockImplementationOnce(() => delayed.promise);
        const calls = gateway.mock.calls.length;
        const attempted = answer(requestId, "allow");
        await waitFor(() => gateway.mock.calls.length > calls);
        session.emit({ type: "request.cancelled", requestId });
        await waitFor(() => pending().length === 0);
        expect((await attempted).status).toBe("rejected");
        delayed.resolve();
        expect((await answer(requestId, "allow")).status).toBe("rejected");
        continue;
      }
      expect((await answer(requestId, "allow_always")).status).toBe("rejected");
      const accept = requestId === "url";
      expect((await answer(requestId, accept ? "allow" : "deny")).status).toBe("accepted");
      expect(session.answers.at(-1)).toEqual({
        requestId,
        answer: { kind: "question", answers: { confirm: [accept ? "accept" : "decline"] } },
      });
    }
    session.emit({ type: "turn.done", status: "completed", message: null });
    await waitFor(() => host.repo.companionTurn(turnId)?.status === "completed");
  });

  it("keeps Auto waiting for risk warnings and human input while allowing an ordinary read once", async () => {
    const { adapter, host, cmd } = await setup("auto-risk");
    const companionId = host.snapshot().primaryCompanionId!;
    await cmd("companion.configure", { companionId, patch: { permissionMode: "auto" } });
    const sent = await cmd("companion.send", { companionId, text: "Check the report" });
    const turnId = sent.result!.turnId!;
    const session = await adapter.waitForSend(1);
    const pending = () => host.companion.dispatcher.listPendingPermissions(companionId);
    const read = classifyApprovalRisk({ title: "Read", toolKind: "read", paths: ["report.md"] });
    for (const requestId of ["warning", "fallback", "understated", "manual", "read"]) {
      session.emit({
        type: "permission.requested",
        requestId,
        title: requestId === "fallback" ? "Remove" : "Read",
        detail: requestId === "fallback" || requestId === "understated" ? "rm -rf build" : null,
        toolCallId: null,
        riskView: requestId === "warning" ? { ...read, riskTier: "high_risk" } : requestId === "fallback" ? null : read,
        options: [
          { id: "once", kind: "allow_once", label: "Allow once", requiresUserInput: requestId === "manual" },
          { id: "deny", kind: "reject_once", label: "Deny" },
        ],
      });
    }
    await waitFor(() => session.answers.some((answer) => answer.requestId === "read"));
    expect(session.answers).toEqual([{ requestId: "read", answer: { kind: "permission", optionId: "once" } }]);
    expect(pending()).toMatchObject([
      { requestId: "warning", risk: { riskTier: "high_risk", targetPaths: ["report.md"] }, allowAlways: false },
      { requestId: "fallback", risk: { riskTier: "high_risk" } },
      { requestId: "understated", risk: { riskTier: "high_risk" } },
      { requestId: "manual", confirmation: true },
    ]);
    for (const { requestId } of pending()) {
      const answer = (decision: string) =>
        cmd("companion.permission.answer", { companionId, turnId, requestId, decision });
      expect((await answer("allow_always")).status).toBe("rejected");
      const allow = requestId === "warning";
      expect((await answer(allow ? "allow" : "deny")).status).toBe("accepted");
      expect((await answer("allow")).status).toBe("rejected");
      expect(session.answers.filter((a) => a.requestId === requestId)).toEqual([
        { requestId, answer: { kind: "permission", optionId: allow ? "once" : "deny" } },
      ]);
    }
    expect(host.repo.companion(companionId)?.permissionMode).toBe("auto");
    session.emit({
      type: "permission.requested",
      requestId: "persistent",
      title: "Read",
      detail: null,
      toolCallId: null,
      options: [
        { id: "always", kind: "allow_always", label: "Always allow" },
        { id: "never", kind: "reject_always", label: "Always deny" },
      ],
    });
    await waitFor(() => pending()[0]?.requestId === "persistent");
    for (const decision of ["allow", "deny"]) {
      expect(
        (await cmd("companion.permission.answer", { companionId, turnId, requestId: "persistent", decision })).status,
      ).toBe("rejected");
    }
    expect(session.answers.some((entry) => entry.requestId === "persistent")).toBe(false);
    session.emit({ type: "request.cancelled", requestId: "persistent" });
    session.emit({ type: "turn.done", status: "completed", message: null });
  });

  it("leaves native user confirmations pending even when Full access covers tool requests", async () => {
    const { adapter, app, operatorHeaders, cmd } = await setup("manual-input");
    const created = await cmd("companion.create", { name: "Kuro", isPrimary: true });
    const companionId = String(created.result?.companionId);
    await cmd("companion.configure", { companionId, patch: { permissionMode: "full" } });
    const sent = await cmd("companion.send", { companionId, text: "Check the connection" });
    const session = await adapter.waitForSend(1, 1);
    for (const id of ["login", "tool"]) {
      session.emit({
        type: "permission.requested",
        requestId: id,
        title: id,
        detail: null,
        toolCallId: null,
        options: [
          { id: "accept", kind: "allow_once", label: "Accept", requiresUserInput: id === "login" },
          { id: "deny", kind: "reject_once", label: "Deny" },
        ],
      });
    }
    await waitFor(() => session.answers.some((a) => a.requestId === "tool"));
    expect(session.answers.some((a) => a.requestId === "login")).toBe(false);
    const pending = await app.request(CompanionRoutes.companionPermissions(companionId), { headers: operatorHeaders });
    expect(await pending.json()).toMatchObject([{ requestId: "login" }]);
    await cmd("companion.permission.answer", {
      companionId,
      turnId: sent.result?.turnId,
      requestId: "login",
      decision: "deny",
    });
    session.emit({ type: "turn.done", status: "completed", message: null });
  });

  it("handles native permission.requested -> human companion.permission.answer (rejecting Companion tokens) and non-deadlocking question.requested", async () => {
    const { adapter, host, app, agentApp, operatorHeaders, cmd } = await setup("permissions");
    const created = await cmd("companion.create", { name: "Kuro", isPrimary: true });
    const companionId = String(created.result?.companionId ?? "");
    await cmd("companion.configure", { companionId, patch: { permissionMode: "ask" } });

    const sent = await cmd("companion.send", { companionId, text: "Run a shell check" });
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
    s1.emit({
      type: "question.requested",
      mode: "message",
      requestId: "q-message",
      questions: [
        { id: "q1", header: null, prompt: "Any preferences?", options: [], multiSelect: false, allowOther: true },
      ],
    });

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
      const res = await app.request(CompanionRoutes.companionPermissions(companionId), { headers: operatorHeaders });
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
    expect(s1.answers.some((a) => a.requestId === "q-message")).toBe(false);

    // Companion-scoped token MUST be rejected when trying to self-approve companion.permission.answer
    const companionToken = s1.options.env?.RAMULUS_AGENT_TOKEN;
    expect(companionToken).toBeTruthy();
    {
      const rejectRes = await agentApp.request("/api/commands", {
        method: "POST",
        headers: { authorization: `Ramulus-Agent ${companionToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          commandId: "cmd-companion-self-approve",
          type: "companion.permission.answer",
          companionId,
          turnId,
          requestId: "perm-1",
          decision: "allow",
        }),
      });
      expect(rejectRes.status).toBe(403);
    }

    // Human operator answers permission -> relays to native session & clears pending list
    await cmd("companion.permission.answer", { companionId, turnId, requestId: "perm-1", decision: "allow" });
    await waitFor(() => s1.answers.some((a) => a.requestId === "perm-1"), 2000, "permission relayed");
    expect(await getPerms()).toHaveLength(0);

    s1.emit({ type: "text.delta", key: "answer", delta: "Done!" });
    s1.emit({ type: "turn.done", status: "completed", message: null });
    await waitFor(() => host.repo.companionTurn(turnId)?.status === "completed", 3000, "turn completed");
  });

  it("retires both starting and streaming Main sessions on reset without restoring a late reference", async () => {
    const { adapter, host, cmd } = await setup("reset-race");
    const companionId = String((await cmd("companion.create", { name: "Aster" })).result?.companionId);
    const start = adapter.start.bind(adapter);
    const gate = deferredAck();
    vi.spyOn(adapter, "start").mockImplementationOnce(async (opts) => {
      const session = await start(opts);
      await gate.promise;
      return session;
    });
    const send = async () => String((await cmd("companion.send", { companionId, text: "Next" })).result?.turnId);
    const reset = async (turnId: string) => {
      expect((await cmd("companion.session.reset", { companionId })).status).toBe("accepted");
      await waitFor(() => host.repo.companionTurn(turnId)?.status === "cancelled");
      expect(host.repo.companion(companionId)?.nativeRef).toBeNull();
    };
    const pending = await send();
    await waitFor(() => adapter.sessions.length === 1);
    try {
      await reset(pending);
    } finally {
      gate.resolve();
    }
    await waitFor(() => adapter.sessions[0]?.closed === true);
    expect(adapter.sessions[0]?.sent).toHaveLength(0);
    const running = await send();
    const stream = await adapter.waitForSend(2);
    stream.emit({ type: "session.ref", ref: { executor: "claude", nativeId: "delayed-ref" } });
    await waitFor(() => host.repo.companion(companionId)?.nativeRef?.nativeId === "delayed-ref");
    await reset(running);
    const after = await send();
    const fresh = await adapter.waitForSend(3);
    expect(fresh.resumedFrom).toBeNull();
    fresh.emit({ type: "turn.done", status: "completed", message: null });
    await waitFor(() => host.repo.companionTurn(after)?.status === "completed");
    expect(host.repo.companionTurn(after)?.sessionContinuity).toBe("fresh");
  });

  it("refreshes private guidance after a concurrent edit and only acknowledges Main's own writes", async () => {
    const { adapter, host, cmd, agentApp } = await setup("concurrent-memory");
    const companionId = String((await cmd("companion.create", { name: "Sage" })).result?.companionId);
    const write = (value: string) =>
      cmd("companion.memory.write", { companionId, tier: "hot", content: `# Memory\n\n${value}` });
    const send = async () => String((await cmd("companion.send", { companionId, text: "Continue" })).result?.turnId);
    await write("original marker");
    const first = await send();
    const session = await adapter.waitForSend(1);
    const lib = session.options.library!;
    expect(lib.promptContextRefreshPending).toBe(true);
    expect(lib.instructions).toContain("original marker");
    await write("changed externally");
    const done = async (turnId: string) => {
      session.emit({ type: "turn.done", status: "completed", message: null });
      await waitFor(() => host.repo.companionTurn(turnId)?.status === "completed");
    };
    await done(first);
    const second = await send();
    await adapter.waitForSend(1, 2);
    expect(session.sent.at(-1)?.text).toContain("Memory updated since last turn: MEMORY.md");
    expect(lib.l0Bootstrap).toContain("changed externally");
    expect(lib.l0Bootstrap).not.toContain("original marker");
    const result = await agentApp.request("/api/commands", {
      method: "POST",
      headers: {
        authorization: `Ramulus-Agent ${session.options.env?.RAMULUS_AGENT_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        type: "companion.memory.write",
        commandId: "companion-own-write",
        companionId,
        tier: "hot",
        content: "# Memory\n\nwritten here",
      }),
    });
    expect(await result.json()).toMatchObject({ status: "accepted" });
    await done(second);
    const third = await send();
    await adapter.waitForSend(1, 3);
    expect(session.sent.at(-1)?.text).not.toContain("Memory updated");
    expect(lib.l0Bootstrap).toContain("written here");
    await done(third);
  });

  it("settles a queued Worker when archived so a restored Companion can start work again", async () => {
    const { adapter, host, cmd } = await setup("worker-queue");
    const a = host.repo.companions()[0]!.companionId;
    const b = String((await cmd("companion.create", { name: "Bee" })).result?.companionId);
    await cmd("companion.defaults.update", {
      patch: { maxHostCompanionSlots: 2, reservedForegroundSlots: 1, maxConcurrentWorkersPerCompanion: 1 },
    });
    const start = (companionId: string) =>
      cmd("companion.worker.start", { companionId, title: "Notes", brief: "Review" });
    const first = await start(a);
    await adapter.waitForSend(1);
    const held = await start(b);
    const workerId = String(held.result?.workerId);
    expect(host.repo.companionWorker(workerId)?.status).toBe("queued");
    for (const archived of [true, false])
      expect((await cmd("companion.archive", { companionId: b, archived })).status).toBe("accepted");
    expect(host.repo.companionWorker(workerId)).toMatchObject({ status: "stopped", endedAt: expect.any(Number) });
    expect(host.repo.companionTurns(b)[0]).toMatchObject({
      status: "cancelled",
      endedAt: expect.any(Number),
    });
    await cmd("companion.worker.stop", { companionId: a, workerId: first.result?.workerId });
    const fresh = await start(b);
    expect(fresh.status).toBe("accepted");
    await adapter.waitForSend(2);
    await cmd("companion.worker.stop", { companionId: b, workerId: fresh.result?.workerId });
    await waitFor(() => host.companion.dispatcher.getCapacityCounts().active === 0);
  });

  it("resumes persisted nativeRef across idle/crash, supports companion.session.reset, and wires MCP library ONLY on standard Main sessions", async () => {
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

    const created = await cmd("companion.create", { name: "Neko", isPrimary: true });
    const companionId = String(created.result?.companionId ?? "");
    await cmd("companion.configure", {
      companionId,
      patch: { libraryBindings: [{ entryId, mode: "enable" }] },
    });

    // Turn 1: starts fresh session with MCP library wired
    await cmd("companion.send", { companionId, text: "First turn" });
    const s1 = await adapter.waitForSend(1, 1);
    expect(s1.resumedFrom).toBeNull();
    const mcpNames = (s1.options.library?.servers ?? []).map((s) => s.name);
    expect(mcpNames.some((n) => n.includes("github"))).toBe(true);
    s1.emit({ type: "text.delta", key: "answer", delta: "Hello 1" });
    s1.emit({ type: "turn.done", status: "completed", message: null });
    await waitFor(() => host.repo.companion(companionId)?.nativeRef !== null, 3000, "nativeRef persisted");
    const savedRef = host.repo.companion(companionId)!.nativeRef!;

    // Close warm session (simulates idle-close / restart) -> Turn 2 should resume(savedRef)
    host.companion.dispatcher.invalidateCompanionSession(companionId, "idle_close");
    await new Promise((r) => setTimeout(r, 20));
    expect(host.repo.companion(companionId)?.nativeRef).toEqual(savedRef);

    const send2 = await cmd("companion.send", { companionId, text: "Second turn after idle close" });
    const turn2Id = String(send2.result?.turnId ?? "");
    const s2 = await adapter.waitForSend(2, 1);
    expect(s2.resumedFrom).toEqual(savedRef);
    s2.emit({ type: "text.delta", key: "answer", delta: "Hello 2" });
    s2.emit({ type: "turn.done", status: "completed", message: null });
    await waitFor(() => host.repo.companionTurn(turn2Id)?.status === "completed", 3000, "turn 2 completed");
    expect(host.repo.companionTurn(turn2Id)?.sessionContinuity).toBe("resumed");

    // Reset session explicitly -> Turn 3 starts fresh without resumedFrom
    await cmd("companion.session.reset", { companionId, reason: "user_reset" });
    expect(host.repo.companion(companionId)?.nativeRef).toBeNull();

    await cmd("companion.send", { companionId, text: "Third turn fresh" });
    const s3 = await adapter.waitForSend(3, 1);
    expect(s3.resumedFrom).toBeNull();
    s3.emit({ type: "text.delta", key: "answer", delta: "Hello 3" });
    s3.emit({ type: "turn.done", status: "completed", message: null });
  });

  it("steers only the intended chat or matter and replays the original send receipt on reconnect", async () => {
    const { adapter, host, cmd } = await setup("steer-target");
    const companionId = host.snapshot().primaryCompanionId!;
    const trip = (await cmd("companion.matter.create", { companionId, title: "Travel" })).result!.matterId!;
    const report = (await cmd("companion.matter.create", { companionId, title: "Weekly report" })).result!.matterId!;
    const start = await cmd("companion.send", { companionId, text: "Trip", matterId: trip });
    const session = await adapter.waitForSend(1);
    await new Promise((resolve) => setImmediate(resolve));
    const target = { companionId, expectedTurnId: start.result!.turnId, mode: "steer" };
    const otherOwner = (await cmd("companion.create", { name: "Other owner" })).result!.companionId!;
    const foreign = (await cmd("companion.matter.create", { companionId: otherOwner, title: "Private" })).result!
      .matterId!;
    expect(await cmd("companion.send", { ...target, text: "Wrong owner", matterId: foreign })).toMatchObject({
      status: "rejected",
      error: { code: "not_found" },
    });
    const follow = { ...target, commandId: "trip-follow-up", text: "By train", matterId: trip };
    const same = await cmd("companion.send", follow);
    expect(same.result).toMatchObject({ turnId: target.expectedTurnId, queued: "false" });
    expect(await cmd("companion.send", follow)).toEqual(same);
    const other = { ...target, commandId: "report-follow-up", text: "Report", matterId: report };
    const queued = await cmd("companion.send", other);
    expect(queued.result?.queued).toBe("true");
    expect(queued.result?.turnId).not.toBe(target.expectedTurnId);
    expect(host.repo.companionMessage(queued.result!.messageId!)).toMatchObject({
      matterId: report,
      turnId: queued.result!.turnId,
    });
    const main = await cmd("companion.send", { companionId, text: "Main", mode: "steer" });
    expect(main.result?.queued).toBe("true");
    expect(session.steered.map((s) => s.text)).toEqual(["By train"]);
    session.emit({ type: "turn.done", status: "completed", message: null });
    await adapter.waitForSend(1, 3);
    await new Promise((resolve) => setImmediate(resolve));
    expect(await cmd("companion.send", other)).toEqual(queued);
    const stale = await cmd("companion.send", { ...target, text: "Late", matterId: report });
    expect(stale.result?.queued).toBe("true");
    expect(session.steered).toHaveLength(1);
    session.emit({ type: "turn.done", status: "completed", message: null });
    await adapter.waitForSend(1, 4);
    await new Promise((resolve) => setImmediate(resolve));
    const mainFollow = await cmd("companion.send", { companionId, text: "Also", mode: "steer" });
    expect(mainFollow.result).toMatchObject({ turnId: main.result!.turnId, queued: "false" });
    expect(session.steered.map((s) => s.text)).toEqual(["By train", "Also"]);
    session.emit({ type: "turn.done", status: "completed", message: null });
    await adapter.waitForSend(1, 6);
    expect(session.sent.map((s) => s.text)).toEqual(["Trip", "By train", "Report", "Main", "Also", "Late"]);
    session.emit({ type: "turn.done", status: "completed", message: null });
    await waitFor(() => host.repo.companionTurn(stale.result!.turnId!)?.status === "completed");
  });

  it("never reroutes an acknowledged follow-up if the active turn changed during the native call", async () => {
    const { adapter, host, cmd } = await setup("late-steer");
    const companionId = host.snapshot().primaryCompanionId!;
    const first = await cmd("companion.send", { companionId, text: "First" });
    const session = await adapter.waitForSend(1);
    await new Promise((resolve) => setImmediate(resolve));
    const ack = deferredAck();
    const steer = vi.spyOn(session, "steer").mockImplementationOnce(() => ack.promise);
    const input = {
      commandId: "late-steer-ack",
      companionId,
      text: "Adjust",
      mode: "steer",
      expectedTurnId: first.result!.turnId,
    };
    const pending = cmd("companion.send", input);
    await waitFor(() => steer.mock.calls.length === 1);
    await cmd("companion.send", { companionId, text: "Second" });
    session.emit({ type: "turn.done", status: "completed", message: null });
    await adapter.waitForSend(1, 2);
    ack.resolve();
    expect((await pending).error?.code).toBe("outcome_unknown");
    expect((await cmd("companion.send", input)).error?.code).toBe("outcome_unknown");
    expect(steer).toHaveBeenCalledTimes(1);
    expect(host.repo.companionTurns(companionId)).toHaveLength(2);
    expect(
      host.repo
        .companionMessages(companionId)
        .messages.filter((m) => m.role === "user")
        .map((m) => m.text),
    ).toEqual(["First", "Second"]);
    session.emit({ type: "turn.done", status: "completed", message: null });
  });

  it("rejects withdrawal during native startup while the durable turn still looks queued", async () => {
    const { adapter, host, cmd } = await setup("withdraw-start");
    const companionId = host.snapshot().primaryCompanionId!;
    const ready = deferredAck();
    const start = adapter.start.bind(adapter);
    const opening = vi.spyOn(adapter, "start").mockImplementationOnce(async (opts) => {
      await ready.promise;
      return start(opts);
    });
    const sent = await cmd("companion.send", { companionId, text: "Start" });
    const turnId = sent.result!.turnId!;
    try {
      await waitFor(() => opening.mock.calls.length > 0);
      expect(host.repo.companionTurn(turnId)?.status).toBe("queued");
      expect(await cmd("companion.turn.cancel", { companionId, turnId, withdrawMessage: true })).toMatchObject({
        status: "rejected",
        result: { turnId, status: "running" },
      });
      expect(host.repo.companionMessage(sent.result!.messageId!)?.text).toBe("Start");
    } finally {
      ready.resolve();
    }
    const session = await adapter.waitForSend(1);
    expect(session.cancels).toBe(0);
    session.emit({ type: "turn.done", status: "completed", message: null });
  });

  it("never turns a late withdrawal into a stop or deletes the original message of a queued retry", async () => {
    const { adapter, host, cmd } = await setup("withdraw-late");
    const companionId = host.snapshot().primaryCompanionId!;
    const first = await cmd("companion.send", { companionId, text: "Start" });
    const session = await adapter.waitForSend(1);
    const next = await cmd("companion.send", { companionId, text: "Next" });
    const withdraw = (turnId: string) => cmd("companion.turn.cancel", { companionId, turnId, withdrawMessage: true });
    session.emit({ type: "turn.done", status: "completed", message: null });
    await adapter.waitForSend(1, 2);
    const runningId = next.result!.turnId!;
    expect(await withdraw(runningId)).toMatchObject({ status: "rejected", result: { status: "running" } });
    expect(session.cancels).toBe(0);
    expect(host.repo.companionTurn(runningId)?.status).toBe("running");
    const retry = await cmd("companion.turn.retry", { companionId, turnId: first.result!.turnId });
    expect((await withdraw(retry.result!.turnId!)).status).toBe("rejected");
    expect(host.repo.companionMessage(first.result!.messageId!)?.text).toBe("Start");
    session.emit({ type: "turn.done", status: "completed", message: null });
    await adapter.waitForSend(1, 3);
    expect(await withdraw(runningId)).toMatchObject({ status: "rejected", result: { status: "completed" } });
    expect(host.repo.companionMessage(next.result!.messageId!)?.text).toBe("Next");
    expect(session.cancels).toBe(0);
    await cmd("companion.turn.cancel", { companionId, turnId: retry.result!.turnId });
    expect(session.cancels).toBe(1);
  });

  it("supports queued message withdrawal and retrying failed turns with structured failureCode", async () => {
    const { adapter, host, cmd } = await setup("withdraw-retry");
    const created = await cmd("companion.create", { name: "Sora", isPrimary: true });
    const companionId = String(created.result?.companionId ?? "");

    // Start turn 1 and hold it running
    const r1 = await cmd("companion.send", { companionId, text: "Long task 1" });
    const turn1Id = String(r1.result?.turnId ?? "");
    const s1 = await adapter.waitForSend(1, 1);

    // Queue turn 2 while turn 1 is running
    const r2 = await cmd("companion.send", { companionId, text: "Queued message to withdraw", mode: "queue" });
    const turn2Id = String(r2.result?.turnId ?? "");
    const msg2Id = String(r2.result?.messageId ?? "");

    // Cancel queued turn 2 with withdrawMessage=true -> removes public message!
    expect(await cmd("companion.turn.cancel", { companionId, turnId: turn2Id, withdrawMessage: true })).toMatchObject({
      status: "accepted",
      result: { turnId: turn2Id, withdrawn: "true", status: "cancelled" },
    });
    const msgsAfterWithdraw = host.repo.companionMessages(companionId, { limit: 20 }).messages;
    expect(msgsAfterWithdraw.some((m) => m.messageId === msg2Id)).toBe(false);

    // Fail turn 1 with rate limit error -> structured failureCode stored
    s1.emit({
      type: "error",
      code: "rate_limited",
      retryable: true,
      message: "429 rate_limit exceeded. Retry-After: 5",
    });
    await waitFor(() => host.repo.companionTurn(turn1Id)?.status === "failed", 3000, "turn 1 failed");
    expect(host.repo.companionTurn(turn1Id)?.failureCode).toBe("provider_rate_limit");

    // Retry turn 1 -> enqueues new turn with same input and completes
    const retryRes = await cmd("companion.turn.retry", { companionId, turnId: turn1Id });
    const retriedTurnId = String(retryRes.result?.turnId ?? "");
    const sRetry = await waitFor(
      () => adapter.sessions.some((sess) => sess.sent.length >= 2) || adapter.sessions.length >= 2,
      3000,
      "retry dispatched",
    ).then(() => adapter.sessions.at(-1)!);
    sRetry.emit({ type: "text.delta", key: "answer", delta: "Recovered cleanly!" });
    sRetry.emit({ type: "turn.done", status: "completed", message: null });
    await waitFor(() => host.repo.companionTurn(retriedTurnId)?.status === "completed", 3000, "retried turn done");
  });

  it("wires ramulus-env built-in skills + L0 guidance, full Ramulus domain auth/SSE, and Computer/Browser companion_turn safety enforcement", async () => {
    const { adapter, host, agentApp, cmd } = await setup("ramulus-wiring");
    const ws = host.snapshot().workspaces[0]!;
    const created = await cmd("companion.create", { name: "Shiba", isPrimary: true });
    const companionId = String(created.result?.companionId ?? "");

    // Grant writable access on workspace + scoped Computer access
    await cmd("companion.grant.workspace", {
      companionId,
      scopeKind: "workspace",
      scopeId: ws.id,
      access: "workspace",
    });
    await cmd("companion.configure", {
      companionId,
      patch: {
        computerScope: {
          isolationMode: "background_only",
          allowedApps: ["Notes"],
          allowedAppsRestricted: true,
          blockedApps: ["1Password"],
          blockPasswordFields: true,
          maxActionsPerMinute: 10,
        },
      },
    });

    // 1. Standard Main turn receives `ramulus-env` built-ins + role-disjoint `ramulus-companion-main` + compact L0
    const sendRes = await cmd("companion.send", { companionId, text: "Inspect Ramulus capabilities" });
    const turnId = String(sendRes.result?.turnId ?? "");
    const s1 = await adapter.waitForSend(1, 1);
    const lib = s1.options.library;
    expect(lib).toBeDefined();
    expect(lib?.guidanceScenario).toBe("companion");
    expect(lib?.l0Bootstrap).toContain("ramulus-env");
    expect(lib?.l0Bootstrap).toContain("ramulus-companion-main");
    const skillNames = (lib?.skills ?? []).map((s) => s.name);
    expect(skillNames).toContain("ramulus-companion-main");
    expect(skillNames).toContain("ramulus-browser");
    expect(skillNames).toContain("ramulus-computer");
    expect(skillNames).toContain("ramulus-orchestration");
    expect(skillNames).toContain("ramulus-worktree");
    expect(skillNames).toContain("ramulus-plans");
    expect(skillNames).toContain("ramulus-spec");
    expect(skillNames).toContain("ramulus-history");
    expect(skillNames).toContain("ramulus-genui");
    expect(skillNames).not.toContain("ramulus-companion-worker");
    expect(skillNames).not.toContain("ramulus-companion-delegate");

    const companionToken = s1.options.env?.RAMULUS_AGENT_TOKEN ?? "";
    expect(companionToken).toBeTruthy();
    const companionHeaders = { authorization: `Ramulus-Agent ${companionToken}`, "content-type": "application/json" };

    // 2. GET /api/context reflects Companion scope accurately (no unscoped leak)
    const ctxRes = await agentApp.request("/api/context", { headers: companionHeaders });
    expect(ctxRes.status).toBe(200);
    const ctxJson = (await ctxRes.json()) as { scope: { allowedWorkspaceIds: string[] | null; readOnly?: boolean } };
    expect(ctxJson.scope.allowedWorkspaceIds).toContain(ws.id);
    expect(ctxJson.scope.readOnly).toBe(false);

    // 3. Agent lifecycle (create + send + stop + reports + SSE visibility) while keeping human-only agent.answer 403
    const createAg = await agentApp.request("/api/commands", {
      method: "POST",
      headers: companionHeaders,
      body: JSON.stringify({
        commandId: "cmd-companion-ag-create",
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

    const getAg = await agentApp.request(`/api/agents/${childAgentId}`, { headers: companionHeaders });
    expect(getAg.status).toBe(200);

    const stopAg = await agentApp.request("/api/commands", {
      method: "POST",
      headers: companionHeaders,
      body: JSON.stringify({ commandId: "cmd-companion-ag-stop", type: "agent.stop", agentId: childAgentId }),
    });
    expect(stopAg.status).toBe(200);

    const answerBlocked = await agentApp.request("/api/commands", {
      method: "POST",
      headers: companionHeaders,
      body: JSON.stringify({
        commandId: "cmd-companion-ag-answer-block",
        type: "agent.answer",
        agentId: childAgentId,
        requestId: "req-x",
        answer: { kind: "permission", optionId: "allow" },
      }),
    });
    expect(answerBlocked.status).toBe(403);

    const reportsRes = await agentApp.request("/api/orchestration/reports", { headers: companionHeaders });
    expect(reportsRes.status).toBe(200);

    // 4. History & Spec: scoped reads succeed; host-internal/human-only routes are 403
    expect((await agentApp.request("/api/history/sessions", { headers: companionHeaders })).status).toBe(200);
    expect((await agentApp.request("/api/history/status", { headers: companionHeaders })).status).toBe(403);
    expect((await agentApp.request("/api/history/native/codex/fake-id", { headers: companionHeaders })).status).toBe(
      403,
    );
    expect((await agentApp.request("/api/specs", { headers: companionHeaders })).status).toBe(200);
    expect((await agentApp.request("/api/specs/search?q=spec", { headers: companionHeaders })).status).toBe(200);

    // 5. Browser wiring: list/open/close allowed, sync & handoff/resume human-only 403
    expect((await agentApp.request("/api/browser/sessions", { headers: companionHeaders })).status).toBe(200);
    const openBr = await agentApp.request("/api/browser/sessions", {
      method: "POST",
      headers: companionHeaders,
      body: JSON.stringify({ workspaceId: ws.id, lazy: true }),
    });
    expect(openBr.status).toBe(201);
    const brSess = (await openBr.json()) as { id: string; agentId: string | null };
    expect(brSess.agentId).toBe(`companion:${companionId}`);

    const listBr = (await (
      await agentApp.request("/api/browser/sessions", { headers: companionHeaders })
    ).json()) as Array<{
      id: string;
    }>;
    expect(listBr.some((b) => b.id === brSess.id)).toBe(true);

    expect(
      (
        await agentApp.request(`/api/browser/sessions/${brSess.id}/sync`, {
          method: "POST",
          headers: companionHeaders,
          body: JSON.stringify({ title: "Spoof" }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await agentApp.request(`/api/browser/sessions/${brSess.id}/handoff/resume`, {
          method: "POST",
          headers: companionHeaders,
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(403);
    expect(
      (await agentApp.request(`/api/browser/sessions/${brSess.id}`, { method: "DELETE", headers: companionHeaders }))
        .status,
    ).toBe(204);

    // 6. Computer companion_turn wiring + computerScope & human-only guardrails
    const compListRes = await agentApp.request("/api/computer/sessions", { headers: companionHeaders });
    expect(compListRes.status).toBe(200);
    expect(
      (
        await agentApp.request("/api/computer/settings", {
          method: "PUT",
          headers: companionHeaders,
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await agentApp.request("/api/computer/emergency-stop", {
          method: "POST",
          headers: companionHeaders,
          body: JSON.stringify({ reason: "companion try" }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await agentApp.request("/api/commands", {
          method: "POST",
          headers: companionHeaders,
          body: JSON.stringify({
            commandId: "cmd-companion-comp-fg",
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
    await waitFor(() => host.repo.companionTurn(turnId)?.status === "completed", 3000, "wiring turn completed");

    const tracePage = host.companion.dispatcher.readTurnTrace(companionId, turnId, { offset: 0, limit: 100 });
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

  it("normalizes legacy SQLite companions and companion_defaults rows missing nativeRef and other newer fields without crashing turns", async () => {
    const { adapter, host, cmd } = await setup("legacy-companion-normalization");

    const created = await cmd("companion.create", { name: "Shiba", isPrimary: true });
    const companionId = String(created.result?.companionId ?? "");
    expect(companionId).toBeTruthy();

    // Sync workspace first so runtimeRevision is already up to date (reproduces the exact
    // condition where executeTurn skips runtimeRevisionChanged reset and hits canResumeNative).
    const before = host.repo.companion(companionId)!;
    const synced = host.companion.sync.syncWorkspace(before, host.companion.defaults.get());
    host.repo.write(() => {
      host.repo.saveCompanion({
        ...before,
        runtimeRevision: synced.runtimeRevision,
        memoryRevision: synced.memoryRevision,
      });
    });

    // Simulate pre-nativeRef SQLite JSON persisted before commit 1f8a0a6 (missing newer keys).
    const rawCompanionRow = host.repo.db
      .stmt<[string], { data: string }>("SELECT data FROM companions WHERE companion_id = ?")
      .get(companionId);
    expect(rawCompanionRow).toBeTruthy();
    const legacyCompanion = JSON.parse(rawCompanionRow!.data) as Record<string, unknown>;
    delete legacyCompanion.nativeRef;
    delete legacyCompanion.nativeSessionConfigHash;
    delete legacyCompanion.pinned;
    delete legacyCompanion.lastReadSeq;
    delete legacyCompanion.libraryBindings;
    delete legacyCompanion.workspaceGrants;
    host.repo.db
      .stmt<[string, string]>("UPDATE companions SET data = ? WHERE companion_id = ?")
      .run(JSON.stringify(legacyCompanion), companionId);

    // Simulate legacy companion_defaults row missing libraryBindings, voice, and quietHours.
    host.companion.defaults.ensureInitialized();
    const rawDefaultsRow = host.repo.db
      .stmt<[], { data: string }>("SELECT data FROM companion_defaults WHERE slot = 1")
      .get();
    expect(rawDefaultsRow).toBeTruthy();
    const legacyDefaults = JSON.parse(rawDefaultsRow!.data) as Record<string, unknown>;
    delete legacyDefaults.libraryBindings;
    delete legacyDefaults.voice;
    delete legacyDefaults.quietHours;
    host.repo.db
      .stmt<[string]>("UPDATE companion_defaults SET data = ? WHERE slot = 1")
      .run(JSON.stringify(legacyDefaults));

    // All read paths must backfill safe defaults immediately.
    const normalizedDefaults = host.repo.companionDefaults()!;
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
      host.repo.companion(companionId),
      host.repo.companions().find((p) => p.companionId === companionId) ?? null,
      host.repo.companionBySlug(before.slug),
      host.repo.companionByWorkspacePath(before.workspacePath),
      host.repo.primaryCompanion(),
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
    const sendRes = await cmd("companion.send", { companionId, text: "hello 你可以看见mcp吗" });
    const turnId = String(sendRes.result?.turnId ?? "");
    const s1 = await adapter.waitForSend(1, 1);
    expect(s1.resumedFrom).toBeNull();
    s1.emit({ type: "text.delta", key: "answer", delta: "可以看见！" });
    s1.emit({ type: "turn.done", status: "completed", message: null });
    await waitFor(
      () => host.repo.companionTurn(turnId)?.status === "completed",
      3000,
      "legacy companion turn completed",
    );
    expect(host.repo.companionTurn(turnId)?.error).toBeNull();
    expect(host.repo.companionTurn(turnId)?.sessionContinuity).toBe("fresh");

    // Stored SQLite row self-heals with normalized fields after write.
    const healedRaw = host.repo.db
      .stmt<[string], { data: string }>("SELECT data FROM companions WHERE companion_id = ?")
      .get(companionId);
    const healedParsed = JSON.parse(healedRaw!.data) as Record<string, unknown>;
    expect(healedParsed.pinned).toBe(false);
    expect(healedParsed.libraryBindings).toEqual([]);
    expect(healedParsed.nativeRef).toMatchObject({ executor: "claude" });

    // Malformed nativeRef object in SQLite also normalizes to null and recovers cleanly on next turn.
    host.companion.dispatcher.invalidateCompanionSession(companionId, "idle_close");
    await new Promise((r) => setTimeout(r, 20));
    const corruptedCompanion = { ...healedParsed, nativeRef: {} };
    host.repo.db
      .stmt<[string, string]>("UPDATE companions SET data = ? WHERE companion_id = ?")
      .run(JSON.stringify(corruptedCompanion), companionId);
    expect(host.repo.companion(companionId)?.nativeRef).toBeNull();

    const sendRes2 = await cmd("companion.send", { companionId, text: "second turn after malformed nativeRef" });
    const turnId2 = String(sendRes2.result?.turnId ?? "");
    const s2 = await adapter.waitForSend(2, 1);
    expect(s2.resumedFrom).toBeNull();
    s2.emit({ type: "text.delta", key: "answer", delta: "ok" });
    s2.emit({ type: "turn.done", status: "completed", message: null });
    await waitFor(() => host.repo.companionTurn(turnId2)?.status === "completed", 3000, "corrupted ref turn completed");
    expect(host.repo.companionTurn(turnId2)?.error).toBeNull();
  });

  it("resets nativeSessionState from starting back to dormant on startup failure, classifies runtime crashes as unknown, and isolates worker native state", async () => {
    const { adapter, host, cmd } = await setup("startup-fail-and-worker-isolation");

    const created = await cmd("companion.create", { name: "Shiba", isPrimary: true });
    const companionId = String(created.result?.companionId ?? "");
    expect(host.repo.companion(companionId)?.nativeSessionState).toBe("dormant");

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

    const failedSend = await cmd("companion.send", { companionId, text: "hello crash" });
    const failedTurnId = String(failedSend.result?.turnId ?? "");
    await waitFor(() => host.repo.companionTurn(failedTurnId)?.status === "failed", 3000, "failed turn finalized");

    const failedTurn = host.repo.companionTurn(failedTurnId)!;
    expect(failedTurn.error).toContain("Simulated adapter boot crash");
    expect(failedTurn.failureCode).toBe("unknown");
    // Main Companion must NOT remain stuck in `starting` after startup throws.
    expect(host.repo.companion(companionId)?.nativeSessionState).toBe("dormant");

    // 2. Starting a background Companion Worker must NOT clobber the main Companion's dormant nativeSessionState.
    const workerStart = await cmd("companion.worker.start", {
      companionId,
      title: "Background check",
      brief: "Inspect logs quietly",
    });
    const workerId = String(workerStart.result?.workerId ?? "");
    expect(workerId).toBeTruthy();

    const workerSession = await adapter.waitForSend(1, 1);
    expect(host.repo.companion(companionId)?.nativeSessionState).toBe("dormant");
    workerSession.emit({ type: "turn.done", status: "completed", message: null });
    await waitFor(() => host.repo.companionWorker(workerId)?.status === "idle", 3000, "worker completed to idle");
    expect(host.repo.companion(companionId)?.nativeSessionState).toBe("dormant");
  });

  it("requires the same operator's check before repeating an unknown action and admits only one successor", async () => {
    const { adapter, host, cmd } = await setup("unknown-retry");
    const companionId = host.snapshot().primaryCompanionId!;
    const sent = await cmd("companion.send", { companionId, text: "Send the report" });
    const target = { companionId, turnId: sent.result!.turnId! };
    const session = await adapter.waitForSend(1);
    session.emit({ type: "error", code: "transport_lost", message: "Receipt lost", retryable: true });
    await waitFor(() => host.repo.companionTurn(target.turnId)?.status === "unknown");
    expect((await cmd("companion.turn.retry", target)).status).toBe("rejected");
    const cancelled = await cmd("companion.turn.cancel", target);
    expect(cancelled).toMatchObject({ status: "accepted", result: { turnId: target.turnId, status: "unknown" } });
    expect((await cmd("companion.turn.retry", { ...target, confirmedCheckId: cancelled.commandId })).status).toBe(
      "rejected",
    );
    const checked = await cmd("companion.turn.check", target);
    expect(checked.result).toMatchObject({ status: "unknown", checkedCompanionId: companionId });
    expect(host.repo.companionTurn(target.turnId)?.status).toBe("unknown");
    const confirmed = { ...target, confirmedCheckId: checked.commandId };
    const otherActor = await executeCommand(
      { ...host, authority: { id: "device-b", workspaceIds: [], capabilities: ["operate"] } },
      Command.parse({ type: "companion.turn.retry", commandId: "other-operator", ...confirmed }),
    );
    expect(otherActor.status).toBe("rejected");
    expect((await cmd("companion.turn.retry", { ...target, confirmedCheckId: sent.commandId })).status).toBe(
      "rejected",
    );
    expect(host.repo.companionTurns(companionId)).toHaveLength(1);
    const [first, second] = await Promise.all([
      cmd("companion.turn.retry", confirmed),
      cmd("companion.turn.retry", confirmed),
    ]);
    expect([first.status, second.status].sort()).toEqual(["accepted", "rejected"]);
    const retry = first.status === "accepted" ? first : second;
    expect((await cmd("companion.turn.check", target)).result?.retryTurnId).toBe(retry.result!.turnId);
    const retried = await adapter.waitForSend(2);
    expect(retried.sent.map((input) => input.text)).toEqual(["Send the report"]);
    retried.emit({ type: "turn.done", status: "completed", message: null });
    await waitFor(() => host.repo.companionTurn(retry.result!.turnId!)?.status === "completed");
    expect((await cmd("companion.turn.retry", confirmed)).status).toBe("rejected");
    expect(host.repo.companionTurns(companionId)).toHaveLength(2);
  });

  it("keeps progress inconclusive and rechecks for a late reply before retry", async () => {
    const { adapter, host, cmd } = await setup("late-reply");
    const companionId = host.snapshot().primaryCompanionId!;
    const sent = await cmd("companion.send", { companionId, text: "Report" });
    const turnId = sent.result!.turnId!;
    const session = await adapter.waitForSend(1);
    session.emit({ type: "error", code: "transport_lost", message: "Receipt lost", retryable: true });
    await waitFor(() => host.repo.companionTurn(turnId)?.status === "unknown");
    const msg = host.repo.companionMessage(sent.result!.messageId!)!;
    const publish = (intent: "progress" | "answer") =>
      host.repo.write(() =>
        host.repo.saveCompanionMessage({
          ...msg,
          seq: host.repo.nextCompanionMessageSeq(companionId),
          messageId: `reply-${intent}`,
          role: "companion",
          intent,
          text: intent,
          clientCommandId: null,
        }),
      );
    publish("progress");
    const check = await cmd("companion.turn.check", { companionId, turnId });
    expect(check.result?.status).toBe("unknown");
    publish("answer");
    const late = await cmd("companion.turn.retry", { companionId, turnId, confirmedCheckId: check.commandId });
    expect(late.status).toBe("rejected");
    expect((await cmd("companion.turn.check", { companionId, turnId })).result?.status).toBe("completed");
    expect(host.repo.companionTurn(turnId)).toMatchObject({ status: "completed", error: null, failureCode: null });
    expect(host.repo.companionTurns(companionId)).toHaveLength(1);
  });

  it("recovers stale Companion nativeSessionState, orphaned turns, and orphaned workers on Host restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-companion-parity-restart-recover-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const adapter1 = createControlledAdapter("claude");
    const host1 = createHost(
      {
        home: dir,
        dataDir: join(dir, "host"),
        personalDir: join(dir, "personal"),
        companionsDir: join(dir, "companions"),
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
      Command.parse({ commandId: "cmd-create-recover", type: "companion.create", name: "Shiba", isPrimary: true }),
    );
    const companionId = String(created.result?.companionId ?? "");

    // Simulate a sudden Host crash while a Companion had `starting` state, a persisted nativeRef,
    // an in-flight running turn, and an in-flight running worker.
    const existing = host1.repo.companion(companionId)!;
    const savedRef = { executor: "claude", nativeId: "native-persisted-1" };
    host1.repo.write(() => {
      host1.repo.saveCompanion(
        {
          ...existing,
          nativeSessionState: "starting",
          nativeRef: savedRef,
          nativeSessionConfigHash: "cfg-hash-1",
        },
        { emit: false },
      );
      host1.repo.saveCompanionTurn(
        {
          turnId: "cturn-orphaned-1",
          companionId,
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
          runtimeRevision: existing.runtimeRevision,
          memoryRevision: existing.memoryRevision,
          inputPreview: "orphaned turn",
          originMessageId: null,
          traceRelPath: "traces/cturn-orphaned-1.jsonl",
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
      host1.repo.saveCompanionWorker(
        {
          workerId: "pwrk-orphaned-1",
          companionId,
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

    // Reopen Host on the same SQLite DB: startup `companion.recover()` must heal all stale state.
    const adapter2 = createControlledAdapter("claude");
    const host2 = createHost(
      {
        home: dir,
        dataDir: join(dir, "host"),
        personalDir: join(dir, "personal"),
        companionsDir: join(dir, "companions"),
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

    const recoveredCompanion = host2.repo.companion(companionId)!;
    expect(recoveredCompanion.nativeSessionState).toBe("dormant");
    // Persisted nativeRef & config hash stay intact for cross-restart resume.
    expect(recoveredCompanion.nativeRef).toEqual(savedRef);
    expect(recoveredCompanion.nativeSessionConfigHash).toBe("cfg-hash-1");

    const recoveredTurn = host2.repo.companionTurn("cturn-orphaned-1")!;
    expect(recoveredTurn.status).toBe("unknown");
    expect(recoveredTurn.activeTool).toBeNull();
    expect(recoveredTurn.endedAt).not.toBeNull();

    const recoveredWorker = host2.repo.companionWorker("pwrk-orphaned-1")!;
    expect(recoveredWorker.status).toBe("failed");
    expect(recoveredWorker.endedAt).not.toBeNull();
    expect(host2.repo.companionSummary(companionId)?.activeWorkerCount).toBe(0);

    // Unknown turn can be explicitly reconciled via companion.turn.check.
    const checked = await executeCommand(
      host2,
      Command.parse({
        commandId: "cmd-check-orphaned",
        type: "companion.turn.check",
        companionId,
        turnId: "cturn-orphaned-1",
      }),
    );
    expect(checked.result?.status).toBe("unknown");
    expect(host2.repo.companionTurn("cturn-orphaned-1")?.status).toBe("unknown");
  });
});
