import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COMPANION_ALERT_EVENTS, COMPANION_ALERT_FIELDS, COMPANION_EVENT_PRESETS } from "@ramulus/companion";
import { Command, CompanionPublicMessage, NotificationRecord, type WorktreeOperation } from "@ramulus/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createHost } from "../../host.ts";
import { createControlledAdapter } from "../../testing/controlled-adapter.ts";
import { executeCommand } from "../commands.ts";

const at = (hour: number, minute = 0) => Date.UTC(2026, 11, 29, hour, minute);
let now: number;
let home: string;
let host: ReturnType<typeof createHost>;
let adapter: ReturnType<typeof createControlledAdapter>;
let companionId: string;
const fetchMock = vi.fn<typeof fetch>();
async function boot() {
  adapter = createControlledAdapter("claude");
  host = createHost(
    {
      home,
      dataDir: join(home, "host"),
      personalDir: join(home, "personal"),
      companionsDir: join(home, "companions"),
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "Trigger recovery",
    },
    { adapters: [adapter], probeOnStart: false, runtime: { now: () => now }, pushFetch: fetchMock },
  );
  await host.executors.refresh();
  companionId = host.snapshot().primaryCompanionId!;
}
async function close() {
  await host.remoteAccess.getStatus().catch(() => {});
  await host.close();
}
async function restart() {
  await close();
  await boot();
}
async function command(type: Command["type"], payload: Record<string, unknown>): Promise<Record<string, string>> {
  const receipt = await executeCommand(host, Command.parse({ type, commandId: randomUUID(), ...payload }));
  expect(receipt.status, JSON.stringify(receipt.error)).toBe("accepted");
  return receipt.result ?? {};
}
async function upsert(title: string, hour: number, values: Record<string, unknown> = {}) {
  const { triggerId } = await command("companion.trigger.upsert", {
    companionId,
    trigger: {
      title,
      source: {
        type: "schedule",
        scheduleId: null,
        cadence: { kind: "daily", hour, minute: 0 },
        timeZone: "UTC",
        missedPolicy: "catchup",
      },
      debounceMs: 0,
      fields: ["scheduledAt"],
      ...values,
    },
  });
  return host.repo.companionTrigger(triggerId!)!;
}
function plan(triggerId: string) {
  const trigger = host.repo.companionTrigger(triggerId)!;
  if (trigger.source.type !== "schedule" || !trigger.source.scheduleId) throw new Error("Missing plan");
  return host.scheduler.schedule(trigger.source.scheduleId)!;
}
const runs = () => host.repo.companionTriggerRuns(companionId);
const turns = () => host.repo.companionTurns(companionId);
const quiet = (value: boolean) =>
  command("companion.configure", { companionId, patch: { quiet: value, quietHoursOverride: "off" } });
async function finishTurn() {
  const session = await adapter.waitForSend(1);
  session.emit({ type: "turn.done", status: "completed", message: null });
  await vi.waitFor(() => expect(turns()[0]?.status).toBe("completed"));
}

beforeEach(async () => {
  now = at(8, 50);
  home = mkdtempSync(join(tmpdir(), "companion-schedule-"));
  fetchMock.mockReset().mockImplementation(async () => new Response("ok"));
  await boot();
  await quiet(false);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await close();
  rmSync(home, { recursive: true, force: true });
});

it("retains Plans decisions and the due cursor across restart, catching up exactly once", async () => {
  const catchup = await upsert("Catch up", 9);
  const paused = await upsert("Paused", 10);
  const revoked = await upsert("Revoked", 10);
  const removed = await upsert("Removed", 10);
  await command("schedule.enable", { scheduleId: plan(paused.triggerId).id, revision: 1, enabled: false });
  await command("schedule.setExecution", { scheduleId: plan(revoked.triggerId).id, revision: 1, allowed: false });
  await command("schedule.remove", { scheduleId: plan(removed.triggerId).id, revision: 1 });
  const decisions = () => [paused, revoked, removed].map(({ triggerId }) => plan(triggerId));
  const before = decisions();
  now = at(9, 10);
  await restart();
  host.scheduler.tick();
  await finishTurn();
  now = at(10);
  host.scheduler.tick();
  expect(decisions()).toEqual(before);
  expect(runs()).toMatchObject([
    { outcome: "accepted", triggerId: catchup.triggerId, extractedPayload: { scheduledAt: at(9) } },
  ]);
  expect(adapter.sessions[0]?.sent).toHaveLength(1);
  expect(host.scheduler.recentRuns()).toMatchObject([{ status: "completed", scheduledAt: at(9) }]);
  await restart();
  host.scheduler.tick();
  expect(runs()).toHaveLength(1);
  expect(adapter.sessions).toHaveLength(0);
});

it("allocates independent implicit slugs and edits only the explicit target", async () => {
  const first = await upsert("晨间简报", 9);
  const second = await upsert("下班提醒", 18);
  expect(first.triggerId).not.toBe(second.triggerId);
  expect(first.slug).not.toBe(second.slug);
  const firstPlan = plan(first.triggerId);
  const secondPlan = plan(second.triggerId);
  expect(firstPlan.id).not.toBe(secondPlan.id);
  const dir = host.repo.companion(companionId)!.workspacePath;
  for (const trigger of [first, second]) {
    expect(readFileSync(join(dir, trigger.yamlRelPath), "utf8")).toContain(trigger.title);
  }
  const renamed = await upsert("晚间提醒", 19, { triggerId: second.triggerId });
  expect(renamed.slug).toBe(second.slug);
  expect(plan(second.triggerId)).toMatchObject({ id: secondPlan.id, nextAt: at(19) });
  await command("schedule.setExecution", { scheduleId: firstPlan.id, revision: 1, allowed: false });
  const edited = await upsert("早间提醒", 11, { slug: first.slug });
  expect(edited.triggerId).toBe(first.triggerId);
  expect(plan(first.triggerId)).toMatchObject({ id: firstPlan.id, executionAuthorized: false, nextAt: null });
  expect(host.scheduler.schedules()).toHaveLength(2);
  await upsert("Projects", 9, {
    triggerId: first.triggerId,
    source: { type: "ramulus_event", eventTypes: ["project.upserted"] },
  });
  expect(host.scheduler.schedule(firstPlan.id)?.deletedAt).toBe(now);
  now = at(19);
  host.scheduler.tick();
  await finishTurn();
  expect(runs()).toMatchObject([{ triggerId: second.triggerId, extractedPayload: { scheduledAt: at(19) } }]);
  const prefix = "a".repeat(63);
  const long = await upsert(`${prefix}-one`, 9, { enabled: false });
  const other = await upsert(`${prefix}-two`, 9, { enabled: false });
  expect(long.slug).not.toBe(other.slug);
  expect(readFileSync(join(dir, long.yamlRelPath), "utf8")).toContain(long.title);
});

it("suspends and resumes only allowed clocks without deleting triggers or YAML", async () => {
  const keep = await upsert("Keep", 9);
  const disabled = await upsert("Disabled", 9, { enabled: false });
  const revoked = await upsert("Revoked", 9);
  await command("schedule.setExecution", { scheduleId: plan(revoked.triggerId).id, revision: 1, allowed: false });
  const original = plan(keep.triggerId);
  const yaml = join(host.repo.companion(companionId)!.workspacePath, keep.yamlRelPath);
  const contents = readFileSync(yaml, "utf8");
  host.companion.triggers.suspendCompanionTriggers(companionId);
  expect(plan(keep.triggerId)).toEqual({ ...original, nextAt: null });
  expect(host.repo.companionTriggers(companionId)).toHaveLength(3);
  now = at(9, 10);
  host.scheduler.tick();
  host.companion.triggers.resumeCompanionTriggers(companionId);
  expect(plan(keep.triggerId)).toEqual({ ...original, nextAt: at(9) + 86_400_000 });
  expect(plan(revoked.triggerId).nextAt).toBeNull();
  expect(host.repo.companionTrigger(disabled.triggerId)?.enabled).toBe(false);
  expect(readFileSync(yaml, "utf8")).toBe(contents);
  expect(runs()).toHaveLength(0);
  host.companion.triggers.cleanupCompanionTriggers(companionId, false);
  expect(existsSync(yaml)).toBe(true);
  expect(host.repo.companionTriggers(companionId)).toHaveLength(0);
  expect(host.scheduler.schedules()).toHaveLength(0);
});

it("reflects Plan pause and authorization without changing either when toggling the reminder", async () => {
  const { triggerId } = await upsert("Clock", 9);
  const current = () => plan(triggerId);
  const rule = () => host.companion.triggers.listTriggers(companionId).find((r) => r.triggerId === triggerId);
  const setEnabled = (enabled: boolean) =>
    command("schedule.enable", { scheduleId: current().id, revision: current().revision, enabled });
  const setGrant = (allowed: boolean) =>
    command("schedule.setExecution", { scheduleId: current().id, revision: current().revision, allowed });
  const toggle = (enabled: boolean) => command("companion.trigger.enable", { companionId, triggerId, enabled });
  expect(rule()).toMatchObject({ health: "ready", nextRunAt: at(9) });
  await setEnabled(false);
  await toggle(false);
  expect(await toggle(true)).toMatchObject({ enabled: "true", health: "disabled" });
  expect(host.companion.triggers.previewTrigger(companionId, triggerId, {}).wouldOutcome).toBe("filtered");
  const blocked = await executeCommand(
    host,
    Command.parse({ type: "companion.trigger.test", commandId: randomUUID(), companionId, triggerId }),
  );
  expect(blocked.status).toBe("rejected");
  expect(turns()).toHaveLength(0);
  expect(current()).toMatchObject({ enabled: false, nextAt: null });
  expect(rule()).toMatchObject({ enabled: true, health: "disabled", nextRunAt: null });
  await setEnabled(true);
  expect(rule()).toMatchObject({ health: "ready", nextRunAt: at(9) });
  await setGrant(false);
  await toggle(false);
  expect(await toggle(true)).toMatchObject({ enabled: "true", health: "needs_setup" });
  expect(current()).toMatchObject({ executionAuthorized: false, nextAt: null });
  expect(rule()).toMatchObject({ health: "needs_setup", nextRunAt: null });
  await setGrant(true);
  expect(rule()).toMatchObject({ health: "ready", nextRunAt: at(9) });
});

it("records silence without a digest and queues only deferred events after quiet hours", async () => {
  await quiet(true);
  const silent = await upsert("Silent", 9, { quietHoursPolicy: "silence" });
  const digest = await upsert("Digest", 9);
  const preview = (id: string) => host.companion.triggers.previewTrigger(companionId, id, {}).wouldOutcome;
  expect(preview(silent.triggerId)).toBe("filtered");
  expect(preview(digest.triggerId)).toBe("quiet_deferred");
  now = at(9);
  host.scheduler.tick();
  await vi.waitFor(() => expect(host.scheduler.recentRuns().filter((r) => r.status === "skipped")).toHaveLength(2));
  for (const [trigger, action] of [
    [silent, "silence"],
    [digest, "defer_digest"],
  ] as const) {
    expect(host.scheduler.recentRuns().find((r) => r.triggerId === trigger.triggerId)?.companionQuietAction).toBe(
      action,
    );
    expect(runs().find((r) => r.triggerId === trigger.triggerId)).toMatchObject({
      quietAction: action,
      outcome: preview(trigger.triggerId),
      turnId: null,
    });
  }
  expect(turns()).toHaveLength(0);
  const pending = runs().find((r) => r.triggerId === digest.triggerId)!;
  now++;
  await quiet(false);
  await vi.waitFor(() => expect(turns()).toHaveLength(1));
  expect(turns()[0]?.triggerId).toBe(digest.triggerId);
  expect(runs().find((r) => r.outcome === "accepted")).toMatchObject({
    digestOf: [pending.runId],
    turnId: turns()[0]?.turnId,
  });
  await finishTurn();
});

it("keeps global notification settings intact and applies the current Companion override after reload", async () => {
  const message = CompanionPublicMessage.parse({
    messageId: "mid",
    seq: 1,
    companionId,
    hostId: "host",
    turnId: null,
    role: "companion",
    intent: null,
    text: "Private message",
    sourceKind: "trigger",
    sourceLabel: null,
    matterId: null,
    createdAt: now,
  });
  const notify = () => host.companion.triggers.shouldNotifyMessage(message);
  const update = (owner: string | null, mode: string) =>
    command("companion.notify.rule.update", { companionId: owner, mode });
  expect(notify()).toBe(true);
  await update(companionId, "silent_inbox");
  expect(notify()).toBe(false);
  await update(companionId, "inherit");
  expect(notify()).toBe(true);
  await update(null, "always");
  const global = host.repo.companionNotificationRuleForCompanion(null);
  await update(companionId, "silent_inbox");
  await restart();
  expect(host.companion.triggers.listNotificationRules(companionId)).toMatchObject([
    global,
    { companionId, mode: "silent_inbox" },
  ]);
  expect(notify()).toBe(false);
  await update(companionId, "inherit");
  expect(notify()).toBe(true);
  expect(host.repo.companionNotificationRuleForCompanion(null)).toEqual(global);
  await update(null, "silent_inbox");
  expect(notify()).toBe(false);
});

it("reports the actual outcome of a schedule dispatch and links the trigger receipt", async () => {
  const trigger = await upsert("Manual", 9);
  const { id: scheduleId, revision } = plan(trigger.triggerId);
  const run = async () => {
    now++;
    const { runId } = await command("schedule.run", { scheduleId, revision });
    await vi.waitFor(() => expect(host.scheduler.getRun(runId!)?.status).not.toBe("starting"));
    return host.scheduler.getRun(runId!)!;
  };
  await command("companion.pause", { companionId });
  expect(await run()).toMatchObject({ status: "skipped", reason: expect.stringContaining("paused") });
  expect(runs()[0]?.outcome).toBe("filtered");
  await command("companion.resume", { companionId });
  vi.spyOn(host.companion.dispatcher, "enqueueMainTurn").mockImplementationOnce(() => {
    throw new Error("Queue unavailable");
  });
  expect(await run()).toMatchObject({ status: "failed", reason: "Queue unavailable" });
  expect(turns()).toHaveLength(0);
  const success = await run();
  expect(success.status).toBe("completed");
  expect(success.reason).toContain(runs()[0]!.runId);
  await finishTurn();
});

it("rechecks a grant revoked during debounce", async () => {
  const trigger = await upsert("Debounced", 9, { debounceMs: 100 });
  const { id: scheduleId, revision } = plan(trigger.triggerId);
  const { runId } = await command("schedule.run", { scheduleId, revision });
  expect(host.scheduler.getRun(runId!)?.status).toBe("starting");
  await command("schedule.setExecution", { scheduleId, revision, allowed: false });
  await vi.waitFor(() => expect(host.scheduler.getRun(runId!)?.status).toBe("skipped"));
  expect(turns()).toHaveLength(0);
});

it("withdraws a queued schedule on revocation while leaving the active chat alone", async () => {
  const trigger = await upsert("Queued", 9);
  const { id: scheduleId, revision } = plan(trigger.triggerId);
  const { turnId } = await command("companion.send", { companionId, text: "Chat" });
  const session = await adapter.waitForSend(1);
  host.companion.dispatcher.enqueueMainTurn({
    companionId,
    sourceKind: "internal_wake",
    priority: "P2",
    promptText: "Earlier background work",
  });
  const background = await adapter.waitForSend(2);
  await command("schedule.run", { scheduleId, revision });
  const queued = turns().find((turn) => turn.triggerId === trigger.triggerId)!;
  expect(queued.status).toBe("queued");
  await command("schedule.setExecution", { scheduleId, revision, allowed: false });
  expect(host.repo.companionTurn(queued.turnId)?.status).toBe("cancelled");
  expect(background.cancels).toBe(0);
  background.emit({ type: "turn.done", status: "completed", message: null });
  session.emit({ type: "turn.done", status: "completed", message: null });
  await vi.waitFor(() => expect(host.repo.companionTurn(turnId!)?.status).toBe("completed"));
  expect(session.sent).toHaveLength(1);
});

it("suspends a legacy duplicate plan and refuses to run another plan's trigger", async () => {
  const current = await upsert("Current", 18);
  const orphan = host.scheduler.upsertCompanionTriggerSchedule({
    companionId,
    triggerId: current.triggerId,
    title: "Legacy",
    cadence: { kind: "daily", hour: 9, minute: 0 },
    timeZone: "UTC",
    missedPolicy: "catchup",
    enabled: true,
  });
  now = at(9, 10);
  await restart();
  expect(host.scheduler.schedule(orphan.id)?.nextAt).toBeNull();
  expect(plan(current.triggerId).nextAt).toBe(at(18));
  const { runId } = await command("schedule.run", { scheduleId: orphan.id, revision: orphan.revision });
  expect(host.scheduler.getRun(runId!)?.status).toBe("skipped");
  expect(runs()).toHaveLength(0);
  expect(turns()).toHaveLength(0);
});

it("routes all persisted wizard presets and suppresses repeated state updates", async () => {
  await quiet(true);
  const saved = await upsert("Watch", 9, {
    source: { type: "ramulus_event", eventTypes: [...COMPANION_EVENT_PRESETS] },
    fields: ["eventType"],
  });
  const invalid = await upsert("Unknown", 9, { source: { type: "ramulus_event", eventTypes: ["event.unknown"] } });
  expect(invalid.health).toBe("needs_setup");
  host.repo.write(() => host.repo.saveCompanionTrigger({ ...invalid, health: "ready", healthReason: null }));
  const missed = await upsert("Missed", 9, {
    source: {
      type: "schedule",
      scheduleId: null,
      cadence: { kind: "daily", hour: 9, minute: 0 },
      timeZone: "UTC",
      missedPolicy: "skip",
    },
  });
  await restart();
  expect(host.repo.companionTrigger(invalid.triggerId)?.health).toBe("needs_setup");
  expect(host.companion.triggers.previewTrigger(companionId, invalid.triggerId, {}).wouldOutcome).toBe("filtered");
  const events = () =>
    runs()
      .filter((r) => r.triggerId === saved.triggerId)
      .map((r) => r.extractedPayload?.eventType);
  const { projectId } = await command("project.create", { name: "Test" });
  const path = join(home, "project");
  mkdirSync(path);
  const { workspaceId } = await command("workspace.add", { projectId, path, name: null });
  const { agentId } = await command("agent.create", {
    workspaceId,
    executor: "claude",
    model: null,
    effort: null,
    permissionMode: "ask",
    parentId: null,
    text: "Test",
    mentions: [],
  });
  const session = await adapter.waitForSend(1);
  session.emit({
    type: "permission.requested",
    requestId: "request",
    toolCallId: null,
    title: "Review",
    detail: null,
    options: [{ id: "allow", label: "Allow", kind: "allow_once" }],
  });
  await vi.waitFor(() =>
    expect(events()).toEqual(expect.arrayContaining(["agent.needs_approval", "approval.requested"])),
  );
  const item = host.runtime.items(agentId!).find((i) => i.kind === "permission_request")!;
  host.repo.write(() => host.repo.saveItem(item));
  await command("agent.answer", { agentId, requestId: "request", answer: { kind: "permission", optionId: "allow" } });
  session.emit({ type: "turn.done", status: "completed", message: null });
  await vi.waitFor(() => expect(events()).toContain("agent.completed"));
  await command("agent.send", { agentId, text: "Another turn", mentions: [], mode: "queue" });
  await adapter.waitForSend(1, 2);
  session.emit({ type: "turn.done", status: "failed", message: "Test failure" });
  await vi.waitFor(() => expect(events()).toContain("agent.failed"));
  const notification = host.notifications.list().notifications.find((n) => n.kind === "agent.failed")!;
  host.repo.write(() => host.repo.saveNotification({ ...notification, updatedAt: now + 1 }));
  host.notifications.markAllRead({ agentId: agentId! });
  now = at(9, 10);
  host.scheduler.tick();
  const skipped = host.scheduler.recentRuns().find((r) => r.triggerId === missed.triggerId)!;
  host.repo.write(() => host.repo.schedulingChanged({ type: "run.upserted", run: skipped }));
  const operation: WorktreeOperation = {
    id: "op",
    commandId: "sync",
    kind: "sync",
    repoKey: null,
    gitCommonDir: null,
    sourceWorkspaceId: null,
    targetPath: path,
    branch: "test",
    status: "failed",
    workspaceId: workspaceId!,
    projectId: projectId!,
    error: "Sync conflict: test",
    createdAt: now,
    updatedAt: now,
  };
  host.repo.write(() => {
    host.repo.saveWorktreeOp({ ...operation, error: "Worktree has uncommitted changes" });
    host.repo.saveWorktreeOp(operation);
    host.repo.saveWorktreeOp({ ...operation, updatedAt: now + 1 });
  });
  expect(events().sort()).toEqual([...COMPANION_EVENT_PRESETS].sort());
  expect(turns()).toHaveLength(0);
});

it("hands only the alert preset's event and object IDs to the Companion and respects workspace access", async () => {
  await quiet(true);
  const { projectId } = await command("project.create", { name: "Alerts" });
  const path = join(home, "private-project");
  mkdirSync(path);
  const { workspaceId } = await command("workspace.add", { projectId, path, name: null });
  const alert = await upsert("Workbench alerts", 9, {
    source: { type: "ramulus_event", eventTypes: [...COMPANION_ALERT_EVENTS] },
    fields: [...COMPANION_ALERT_FIELDS],
    grantCap: "readonly_triage",
    untrustedSource: false,
    debounceMs: 1000,
    coalesceWindowSec: 5,
    cooldownSec: 15,
    overlap: "merge",
    quietHoursPolicy: "urgent_breakthrough",
  });
  const enqueue = vi.spyOn(host.companion.dispatcher, "enqueueMainTurn");
  function notify(id: string, kind: "agent.failed" | "agent.approval") {
    host.repo.write(() =>
      host.repo.saveNotification(
        NotificationRecord.parse({
          id,
          kind,
          agentId: "task",
          workspaceId,
          hostId: "host",
          priority: "normal",
          createdAt: now,
          updatedAt: now,
          title: "Private task",
          body: "Private approval request",
        }),
      ),
    );
  }
  const events = [
    {
      send: () => notify("failure", "agent.failed"),
      payload: { eventType: "agent.failed", "notification.id": "failure", "notification.agentId": "task" },
    },
    {
      send: () => notify("approval", "agent.approval"),
      payload: { eventType: "agent.needs_approval", "notification.id": "approval", "notification.agentId": "task" },
    },
    {
      send: () =>
        host.repo.write(() =>
          host.repo.saveWorktreeOp({
            id: "op",
            commandId: "sync",
            kind: "sync",
            repoKey: null,
            gitCommonDir: null,
            sourceWorkspaceId: null,
            targetPath: path,
            branch: "private-branch",
            status: "failed",
            workspaceId: workspaceId!,
            projectId: projectId!,
            error: "Sync conflict: private-error",
            createdAt: now,
            updatedAt: now,
          }),
        ),
      payload: { eventType: "worktree.conflict", "operation.id": "op", "operation.workspaceId": workspaceId },
    },
  ];
  for (const [i, event] of events.entries()) {
    now += 20_000;
    event.send();
    await vi.waitFor(() => expect(adapter.sessions.flatMap((s) => s.sent)).toHaveLength(i + 1), { timeout: 4000 });
    const input = enqueue.mock.calls[i]![0];
    expect(input).toMatchObject({ companionId, triggerId: alert.triggerId, grantCap: "readonly_triage" });
    expect(input.triggerPayload).toEqual(event.payload);
    expect(input.promptText).toContain(JSON.stringify(event.payload));
    expect(input.promptText).not.toMatch(/private|notification\.upserted|worktreeOp\.upserted/i);
    adapter.sessions.at(-1)!.emit({ type: "turn.done", status: "completed", message: null });
    await vi.waitFor(() => expect(turns().filter((t) => t.status === "completed")).toHaveLength(i + 1));
  }
  await command("companion.defaults.update", { patch: { defaultWorkspacePolicy: "deny_all" } });
  notify("blocked", "agent.failed");
  // A later event must not find a pending debounce carrying an inaccessible payload.
  await command("companion.trigger.enable", { companionId, triggerId: alert.triggerId, enabled: false });
  expect(runs().filter((r) => r.triggerId === alert.triggerId)).toHaveLength(3);
  expect(enqueue).toHaveBeenCalledTimes(3);
}, 20_000);

it("recovers a quiet digest after restart and a failed enqueue, consuming it only once", async () => {
  await quiet(true);
  const trigger = await upsert("Quiet", 9, {
    source: { type: "ramulus_event", eventTypes: ["project.upserted"] },
    fields: ["project.name"],
  });
  await command("project.create", { name: "Deferred project" });
  const [pending] = runs();
  expect(pending).toMatchObject({
    outcome: "quiet_deferred",
    extractedPayload: { "project.name": "Deferred project" },
  });
  await restart();
  const duplicate = await host.companion.triggers.dispatchPipeline(trigger, {}, { eventId: pending!.eventId! });
  expect(duplicate.outcome).toBe("coalesced");
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const enqueue = vi.spyOn(host.companion.dispatcher, "enqueueMainTurn").mockImplementationOnce(() => {
    throw new Error("Queue unavailable");
  });
  await quiet(false);
  await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
  expect(log).toHaveBeenCalledWith(expect.stringContaining("quiet-hours flush failed"), expect.any(Error));
  log.mockRestore();
  expect(turns()).toHaveLength(0);
  await restart();
  await vi.waitFor(() => expect(turns()).toHaveLength(1));
  expect(turns()[0]?.inputPreview).toContain("Deferred project");
  const accepted = runs().filter((r) => r.outcome === "accepted");
  expect(accepted).toHaveLength(1);
  expect(accepted[0]?.turnId).toBe(turns()[0]?.turnId);
  expect(accepted[0]?.runId).toBe(turns()[0]?.triggerRunId);
  await finishTurn();
  await restart();
  await quiet(false);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(turns()).toHaveLength(1);
});

it("binds webhook verification to the tested rule revision, owner, URL and credential", async () => {
  const original = "https://old.example.test/hook";
  const changed = "https://new.example.test/hook";
  const update = (mode: string, url: string, credential: string | null = null) =>
    command("companion.notify.rule.update", {
      companionId,
      mode,
      outboundWebhookUrl: url,
      outboundWebhookCredentialId: credential,
    });
  const { ruleId } = await update("custom", original);
  const rule = () => host.repo.companionNotificationRule(ruleId!);
  const test = (patch: Record<string, unknown> = {}) =>
    command("companion.notify.webhook.test", { companionId, ruleId, ...patch });
  const delayed = async (during: () => Promise<unknown>) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    fetchMock.mockClear().mockImplementationOnce(async () => {
      await gate;
      return new Response("ok");
    });
    const request = test();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    try {
      await during();
    } finally {
      release();
    }
    await request;
  };
  await delayed(() => update("silent_inbox", changed));
  expect(rule()).toMatchObject({ mode: "silent_inbox", outboundWebhookUrl: changed, outboundWebhookVerified: false });
  await delayed(async () => {
    await update("custom", original);
    await update("silent_inbox", changed);
  });
  expect(rule()?.outboundWebhookVerified).toBe(false);
  await delayed(() => update("custom", changed, "unused"));
  expect(rule()).toMatchObject({ outboundWebhookCredentialId: "unused", outboundWebhookVerified: false });
  fetchMock.mockClear();
  for (const patch of [{ companionId: null }, { url: original }, { credentialId: null }, { ruleId: "missing" }]) {
    const receipt = await executeCommand(
      host,
      Command.parse({ type: "companion.notify.webhook.test", commandId: randomUUID(), companionId, ruleId, ...patch }),
    );
    expect(receipt.status).toBe("rejected");
  }
  expect(fetchMock).not.toHaveBeenCalled();
  await command("companion.notify.webhook.test", { companionId, url: original });
  expect(rule()?.outboundWebhookVerified).toBe(false);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  await update("custom", changed);
  await test();
  expect(rule()?.outboundWebhookVerified).toBe(true);
  await update("custom", changed, "missing");
  expect(rule()?.outboundWebhookVerified).toBe(false);
  expect((await test()).ok).toBe("false");
  await update("custom", changed);
  await delayed(() => command("companion.delete", { companionId, deleteFiles: false }));
  expect(rule()).toBeNull();
});
