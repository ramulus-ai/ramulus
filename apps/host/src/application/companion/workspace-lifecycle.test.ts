import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command, CompanionRoutes } from "@ramulus/core";
import { expect, it, onTestFinished, vi } from "vitest";
import { createHost } from "../../host.ts";
import { createApp } from "../../server.ts";
import { createControlledAdapter } from "../../testing/controlled-adapter.ts";
import { executeCommand } from "../commands.ts";
import * as workspaceSync from "./workspace-sync.ts";

function setup(prepare?: (home: string) => void) {
  const home = mkdtempSync(join(tmpdir(), "companion-lifecycle-"));
  prepare?.(home);
  const dataDir = join(home, "host");
  const adapter = createControlledAdapter("claude");
  const start = () =>
    createHost(
      {
        home,
        dataDir,
        personalDir: join(home, "personal"),
        companionsDir: join(home, "companions"),
        host: "127.0.0.1",
        port: 0,
        webDist: null,
        hostName: "Test",
      },
      { adapters: [adapter], probeOnStart: false },
    );
  let host = start();
  onTestFinished(async () => {
    await host.close();
    rmSync(home, { recursive: true, force: true });
  });
  let seq = 0;
  const command = (type: Command["type"], input: Record<string, unknown>) =>
    executeCommand(host, Command.parse({ type, commandId: `cmd-lifecycle-${++seq}`, ...input }));
  const accepted = async (type: Command["type"], input: Record<string, unknown>) => {
    const receipt = await command(type, input);
    expect(receipt.status, receipt.error?.message).toBe("accepted");
    return receipt.result!;
  };
  return {
    home,
    dataDir,
    adapter,
    command,
    accepted,
    get host() {
      return host;
    },
    async restart() {
      await host.close();
      host = start();
    },
  };
}

it.each([true, false])(
  "rejects old snapshots after rebinding, with a same-name target present = %s",
  async (existing) => {
    const t = setup();
    const { companionId, workspacePath } = t.host.repo.primaryCompanion()!;
    const { runId } = await t.accepted("companion.memory.write", { companionId, topic: "topic", content: "First" });
    const path = join(t.home, "other");
    mkdirSync(join(path, "memory"), { recursive: true });
    const target = join(path, "memory/topic.md");
    if (existing) writeFileSync(target, "Independent");
    await t.accepted("companion.bindDirectory", { companionId, path });
    await t.restart();
    const memory = t.host.companion.memory;
    expect(memory.listRuns(companionId)).toEqual([]);
    expect(memory.overview(companionId).recentRuns).toEqual([]);
    const rollback = () => t.command("companion.memory.rollback", { companionId, runId });
    expect((await rollback()).error?.code).toBe("invalid_state");
    expect(existsSync(target)).toBe(existing);
    if (existing) expect(readFileSync(target, "utf8")).toBe("Independent");
    expect((await t.accepted("companion.unbindDirectory", { companionId })).workspacePath).toBe(workspacePath);
    expect((await rollback()).error?.code).toBe("invalid_state");
    expect(readFileSync(join(workspacePath, "memory/topic.md"), "utf8")).toContain("First");
  },
);

it("backups cover files deleted by rollback and can restore the exact pre-rollback state after restart", async () => {
  const t = setup();
  const { companionId, workspacePath } = t.host.repo.primaryCompanion()!;
  const { runId } = await t.accepted("companion.memory.write", {
    companionId,
    topic: "topic",
    content: "First",
    indexSummary: "Index",
  });
  const file = join(workspacePath, "memory/topic.md");
  const index = join(workspacePath, "MEMORY.md");
  writeFileSync(file, "Updated externally");
  const before = readFileSync(index, "utf8");
  const { rollbackRunId, snapshotId } = await t.accepted("companion.memory.rollback", { companionId, runId });
  expect(existsSync(file)).toBe(false);
  await t.restart();
  expect(snapshotId).toBeTruthy();
  expect(t.host.companion.memory.listRuns(companionId)).toContainEqual(
    expect.objectContaining({ runId: rollbackRunId, snapshotId }),
  );
  await t.accepted("companion.memory.rollback", { companionId, runId: rollbackRunId });
  expect(readFileSync(file, "utf8")).toBe("Updated externally");
  expect(readFileSync(index, "utf8")).toBe(before);
});

it("leaves an actionable backup for a partial restore without claiming completion", async () => {
  const t = setup();
  const { companionId, workspacePath } = t.host.repo.primaryCompanion()!;
  const { runId } = await t.accepted("companion.memory.write", {
    companionId,
    topic: "topic",
    content: "Before",
    indexSummary: "Index",
  });
  const write = workspaceSync.atomicWriteText;
  const fault = vi.spyOn(workspaceSync, "atomicWriteText").mockImplementation((path, text, mode) => {
    if (path === join(workspacePath, "MEMORY.md")) throw new Error("Simulated write failure");
    write(path, text, mode);
  });
  const receipt = await t
    .command("companion.memory.rollback", { companionId, runId })
    .finally(() => fault.mockRestore());
  expect(receipt.error?.code).toBe("invalid_state");
  expect(t.host.repo.companionMemoryRun(runId!)?.status).toBe("applied");
  const rollbackRunId = receipt.result!.rollbackRunId!;
  expect(t.host.repo.companionMemoryRun(rollbackRunId)?.changedFiles).toEqual(["memory/topic.md"]);
  expect(existsSync(join(workspacePath, "memory/topic.md"))).toBe(false);
  await t.accepted("companion.memory.rollback", { companionId, runId: rollbackRunId });
  expect(readFileSync(join(workspacePath, "memory/topic.md"), "utf8")).toContain("Before");
});

it("refuses an unscoped legacy manifest and a different physical directory at the same path", async () => {
  const t = setup();
  const { companionId, workspacePath } = t.host.repo.primaryCompanion()!;
  const { runId, snapshotId } = await t.accepted("companion.memory.write", {
    companionId,
    topic: "topic",
    content: "First",
  });
  const manifest = join(workspaceSync.companionMemorySnapshotDir(t.dataDir, companionId, snapshotId!), "manifest.json");
  const raw = readFileSync(manifest, "utf8");
  const legacy = JSON.parse(raw);
  delete legacy.workspaceScope;
  writeFileSync(manifest, JSON.stringify(legacy));
  const rollback = () => t.command("companion.memory.rollback", { companionId, runId });
  expect((await rollback()).error?.code).toBe("invalid_state");
  writeFileSync(manifest, raw);
  renameSync(workspacePath, `${workspacePath}.original`);
  mkdirSync(join(workspacePath, "memory"), { recursive: true });
  const file = join(workspacePath, "memory/topic.md");
  writeFileSync(file, "Independent");
  expect((await rollback()).error?.code).toBe("invalid_state");
  expect(readFileSync(file, "utf8")).toBe("Independent");
  await t.restart();
  expect((await t.accepted("companion.delete", { companionId, deleteFiles: true })).deletedFiles).toBe("false");
  expect(readFileSync(file, "utf8")).toBe("Independent");
});

it("keeps orphaned and retained managed directories private through bootstrap, recreation, unbind and launch", async () => {
  const t = setup((home) => {
    const orphan = join(home, "companions", "ramulus");
    mkdirSync(orphan, { recursive: true });
    writeFileSync(join(orphan, "MEMORY.md"), "Orphaned");
  });
  const orphan = join(t.home, "companions", "ramulus");
  expect(t.host.repo.primaryCompanion()?.workspacePath).not.toBe(orphan);
  expect(readFileSync(join(orphan, "MEMORY.md"), "utf8")).toBe("Orphaned");
  const atlas = { name: "Atlas", slug: "atlas" };
  const first = await t.accepted("companion.create", { ...atlas, persona: { greeting: "Old greeting" } });
  const marker = "First instance only";
  await t.accepted("companion.memory.write", { companionId: first.companionId, tier: "hot", content: marker });
  await t.accepted("companion.delete", { companionId: first.companionId, deleteFiles: false });
  const { companionId, workspacePath } = await t.accepted("companion.create", {
    ...atlas,
    persona: { greeting: "New greeting" },
  });
  expect(workspacePath).not.toBe(first.workspacePath);
  expect((await t.command("companion.bindDirectory", { companionId, path: first.workspacePath })).error?.code).toBe(
    "path_collision",
  );
  await t.accepted("companion.bindDirectory", { companionId, path: join(t.home, "custom") });
  await t.restart();
  expect((await t.accepted("companion.unbindDirectory", { companionId })).workspacePath).toBe(workspacePath);
  expect(readFileSync(join(first.workspacePath!, "MEMORY.md"), "utf8")).toContain(marker);
  expect(readFileSync(join(workspacePath!, "SOUL.md"), "utf8")).toContain("New greeting");
  expect(t.host.companion.memory.overview(companionId!).hotContent).not.toContain(marker);
  await t.host.executors.refresh();
  const { turnId } = await t.accepted("companion.send", { companionId, text: "Hello" });
  const session = await t.adapter.waitForSend(1);
  expect(session.options.library!.instructions).not.toContain(marker);
  expect(session.options.library!.l0Bootstrap).not.toContain(marker);
  session.emit({ type: "turn.done", status: "completed", message: null });
  await vi.waitFor(() => expect(t.host.repo.companionTurn(turnId!)?.status).toBe("completed"));
});

it("restores the user's pause after unmount, failed resume and restart, until a successful resume", async () => {
  const t = setup();
  const { companionId, workspacePath } = t.host.repo.primaryCompanion()!;
  const read = async () => {
    const response = await createApp(t.host).request(CompanionRoutes.companion(companionId), {
      headers: { authorization: `Bearer ${t.host.token}` },
    });
    expect(response.status).toBe(200);
    return response.json();
  };
  await t.accepted("companion.pause", { companionId });
  renameSync(workspacePath, `${workspacePath}.away`);
  expect(await read()).toMatchObject({ status: "workspace_unavailable" });
  expect((await t.command("companion.resume", { companionId })).error?.code).toBe("workspace_unavailable");
  await t.restart();
  renameSync(`${workspacePath}.away`, workspacePath);
  expect(await read()).toMatchObject({ status: "paused", workspaceUnavailableReason: null });
  expect(await read()).toMatchObject({ status: "paused" });
  await t.accepted("companion.resume", { companionId });
  expect(await read()).toMatchObject({ status: "active" });
});

it("keeps registered legacy directories, but rejects adoption of orphaned managed files", async () => {
  const t = setup();
  const { companionId, workspacePath } = t.host.repo.primaryCompanion()!;
  await t.accepted("companion.pause", { companionId });
  t.host.repo.write(() => {
    t.host.repo.deleteKv(`companion.directory.${workspaceSync.companionDirectoryId(workspacePath)}`);
    t.host.repo.deleteKv(`companion.binding.${companionId}`);
    t.host.repo.deleteKv(`companion.paused.${companionId}`);
  });
  await t.restart();
  const other = join(t.home, "legacy");
  mkdirSync(other);
  const original = readFileSync(join(workspacePath, "AGENTS.md"), "utf8");
  writeFileSync(join(other, "AGENTS.md"), original);
  expect((await t.command("companion.create", { name: "Other", workspacePath: other })).error?.code).toBe(
    "path_collision",
  );
  expect(readFileSync(join(other, "AGENTS.md"), "utf8")).toBe(original);
  const custom = join(t.home, "custom");
  mkdirSync(custom);
  writeFileSync(join(custom, "AGENTS.md"), "User notes");
  writeFileSync(join(custom, "SOUL.md"), "User voice");
  await t.accepted("companion.bindDirectory", { companionId, path: custom });
  expect(readFileSync(join(custom, "AGENTS.md"), "utf8")).toContain("User notes");
  expect(readFileSync(join(custom, "SOUL.md"), "utf8")).toBe("User voice");
  expect((await t.accepted("companion.unbindDirectory", { companionId })).workspacePath).toBe(workspacePath);
  expect(t.host.repo.primaryCompanion()?.status).toBe("paused");
});

it("suspends watches on archive, resumes once and only requests file deletion for managed workspaces", async () => {
  const t = setup();
  const { companionId } = t.host.repo.primaryCompanion()!;
  const watches = t.host.companion.triggers;
  vi.spyOn(watches, "suspendCompanionTriggers");
  vi.spyOn(watches, "resumeCompanionTriggers");
  vi.spyOn(watches, "cleanupCompanionTriggers");
  await t.accepted("companion.pause", { companionId });
  for (const archived of [true, true, false, false]) await t.accepted("companion.archive", { companionId, archived });
  expect(t.host.repo.companion(companionId)?.status).toBe("paused");
  expect(watches.suspendCompanionTriggers).toHaveBeenCalledExactlyOnceWith(companionId);
  expect(watches.resumeCompanionTriggers).toHaveBeenCalledExactlyOnceWith(companionId);
  expect(watches.cleanupCompanionTriggers).not.toHaveBeenCalled();
  const keep = await t.accepted("companion.create", { name: "Keep" });
  const custom = await t.accepted("companion.create", { name: "Custom", workspacePath: join(t.home, "custom") });
  for (const item of [keep, custom]) {
    await t.accepted("companion.delete", { companionId: item.companionId, deleteFiles: item === custom });
    expect(watches.cleanupCompanionTriggers).toHaveBeenCalledWith(item.companionId, false);
    expect(existsSync(item.workspacePath!)).toBe(true);
  }
  await t.accepted("companion.delete", { companionId, deleteFiles: true });
  expect(watches.cleanupCompanionTriggers).toHaveBeenCalledWith(companionId, true);
});

it("admits only one of two competing restores for the last slot and leaves the other archived", async () => {
  const t = setup();
  const resume = vi.fn();
  Object.assign(t.host.companion.triggers, { suspendCompanionTriggers: vi.fn(), resumeCompanionTriggers: resume });
  await t.accepted("companion.defaults.update", { patch: { maxHostCompanionSlots: 2, reservedForegroundSlots: 1 } });
  const ids: string[] = [];
  for (const name of ["One", "Two"]) {
    const { companionId } = await t.accepted("companion.create", { name });
    ids.push(companionId!);
    await t.accepted("companion.archive", { companionId, archived: true });
  }
  const results = await Promise.all(
    ids.map((companionId) => t.command("companion.archive", { companionId, archived: false })),
  );
  expect(results.filter((r) => r.status === "accepted")).toHaveLength(1);
  expect(results.find((r) => r.status === "rejected")?.error?.code).toBe("slot_limit");
  expect(resume).toHaveBeenCalledTimes(1);
  expect((await t.command("companion.create", { name: "Extra" })).error?.code).toBe("slot_limit");
  await t.restart();
  expect(t.host.repo.companions().filter((c) => c.status !== "archived")).toHaveLength(2);
  expect(t.host.repo.companions().filter((c) => c.status === "archived")).toHaveLength(1);
});
