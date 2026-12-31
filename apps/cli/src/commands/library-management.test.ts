import { beforeEach, expect, it, vi } from "vitest";
import { runCli } from "../cli.ts";

const client = vi.hoisted(() => ({
  snapshot: vi.fn(),
  getReceipt: vi.fn(),
  command: vi.fn(),
  libraryResolution: vi.fn(),
}));
vi.mock("../framework/client.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../framework/client.ts")>()),
  resolveSingleTarget: async () => ({ client, local: true, close: () => {} }),
}));

const skill = {
  id: "lib-a",
  revision: 3,
  resource: { kind: "skill", name: "shared" },
  targets: [{ workspaceId: null, executor: "codex", pinnedRevision: 1 }],
};
const instruction = { ...skill, id: "lib-b", resource: { kind: "instruction", name: "shared" } };
const cmd = "reviewed-2026";
const accepted = { commandId: cmd, status: "accepted", error: null, at: 1, result: { updatedCount: "1" } };
const target = { executor: "codex", workspaceId: "w", enabled: true };
const entries = [{ entryId: skill.id, revision: 3 }];
const invoke = async (...args: string[]) => JSON.parse((await runCli(["library", ...args, "--json"], {})).stdout);
const input = (obj: unknown) => ["--input", JSON.stringify(obj)];
const snapshot = (...library: unknown[]) =>
  client.snapshot.mockResolvedValue({ library, executors: [{ id: "codex" }] });

beforeEach(() => {
  vi.resetAllMocks();
  snapshot(skill, instruction);
  client.command.mockResolvedValue(accepted);
});

it("refuses ambiguous deletion in either order and prefers exact IDs before names", async () => {
  for (const pair of [
    [skill, instruction],
    [instruction, skill],
  ]) {
    snapshot(...pair);
    expect((await invoke("remove", "shared")).error).toMatchObject({
      code: "ambiguous_entry",
      detail: { candidates: pair.map((e) => ({ entryId: e.id, revision: e.revision, kind: e.resource.kind })) },
    });
  }
  snapshot({ ...instruction, resource: { ...instruction.resource, name: skill.id } }, skill);
  expect((await invoke("remove", skill.id, "--dry-run")).data).toMatchObject({
    entryId: skill.id,
    revision: 3,
    kind: "skill",
  });
  expect((await invoke("remove", skill.id, "--if-revision", "2")).error.code).toBe("library_changed");
  expect((await invoke("remove", "missing")).error.code).toBe("not_found");
  expect(client.command).not.toHaveBeenCalled();
  expect((await invoke("remove", skill.id, "--if-revision", "3")).ok).toBe(true);
  expect(client.command).toHaveBeenCalledWith("library.remove", { entryId: skill.id, revision: 3 }, undefined);
});

it("rejects conflicting scopes, actions and malformed revisions before sending", async () => {
  for (const args of [
    ["target", skill.id, "--executor", "codex", "--global", "--inherit"],
    ["target", skill.id, "--executor", "codex", "--workspace", "w", "--disable", "--pin", "0"],
    ["target", skill.id, "--executor", "codex", "--workspace", "w", "--pin", "1oops"],
    ["remove", skill.id, "--if-revision", "3oops"],
    ["pause", skill.id, "--if-revision", "0"],
    [
      "assign",
      skill.id,
      "--global",
      "--if-revision",
      "3",
      ...input([{ executor: "codex", enabled: true, inherit: true }]),
    ],
    ["target-batch", ...input({ ...target, workspaceId: null, inherit: true, entries })],
  ])
    expect((await invoke(...args)).ok).toBe(false);
  expect(client.command).not.toHaveBeenCalled();
});

it("previews effective pins and pause status without promising native adoption", async () => {
  snapshot({ ...skill, disabled: true });
  const preview = await invoke("target-batch", ...input({ ...target, entries }), "--dry-run");
  expect(preview.data).toMatchObject({
    changedCount: 0,
    effects: [{ changed: false, assignment: "paused", after: { enabled: true, source: "global", pinnedRevision: 1 } }],
  });
  const latest = await invoke("target", skill.id, "--executor", "codex", "--workspace", "w", "--pin", "0", "--dry-run");
  expect(latest.data).toMatchObject({
    changed: true,
    before: { pinnedRevision: 1 },
    after: { source: "workspace", pinnedRevision: 0 },
  });
  snapshot({ ...skill, resource: { kind: "suite", name: "launch" } });
  expect((await invoke("target-batch", ...input({ ...target, entries }))).error.code).toBe("launch_only");
  expect(client.command).not.toHaveBeenCalled();
});

it("replays the reviewed payload through Host binding checks after revision changes and removal", async () => {
  const retry = ["--command-id", cmd];
  snapshot({ ...skill, revision: 4 });
  client.getReceipt.mockResolvedValue(accepted);
  const args = [
    "target",
    skill.id,
    "--workspace",
    "w",
    "--executor",
    "codex",
    "--pin",
    "1",
    "--if-revision",
    "3",
    ...retry,
  ];
  expect((await invoke(...args, "--dry-run")).error.code).toBe("library_changed");
  expect(client.getReceipt).not.toHaveBeenCalled();
  expect((await invoke(...args)).receipt).toEqual(accepted);
  expect(client.command).toHaveBeenLastCalledWith(
    "library.target",
    {
      entryId: skill.id,
      revision: 3,
      enabled: true,
      target: { workspaceId: "w", executor: "codex", pinnedRevision: 1 },
    },
    cmd,
  );
  client.command.mockResolvedValueOnce({
    ...accepted,
    status: "rejected",
    error: { code: "command_conflict", message: "changed" },
  });
  expect((await invoke(...args)).error.code).toBe("command_conflict");
  const changes = [{ executor: "codex", enabled: true }];
  await invoke("assign", skill.id, "--workspace", "w", "--if-revision", "3", ...input(changes), ...retry);
  expect(client.command).toHaveBeenLastCalledWith(
    "library.assign",
    { entryId: skill.id, revision: 3, workspaceId: "w", changes },
    cmd,
  );
  await invoke("target-batch", ...input({ ...target, entries }), ...retry);
  expect(client.command).toHaveBeenLastCalledWith(
    "library.targetBatch",
    { ...target, entryIds: [skill.id], revisions: { [skill.id]: 3 } },
    cmd,
  );
  snapshot();
  await invoke("remove", skill.id, "--if-revision", "3", ...retry);
  expect(client.command).toHaveBeenLastCalledWith("library.remove", { entryId: skill.id, revision: 3 }, cmd);
  await invoke("remove-batch", ...input({ entries }), ...retry);
  expect(client.command).toHaveBeenLastCalledWith("library.removeBatch", { entries }, cmd);
  client.getReceipt.mockResolvedValue(null);
  client.command.mockClear();
  expect((await invoke("remove-batch", ...input({ entries }), ...retry)).error.code).toBe("not_found");
  expect(client.command).not.toHaveBeenCalled();
});

it("binds current session comparison to the local Agent and workspace", async () => {
  const env = { RAMULUS_AGENT_TOKEN: "test", RAMULUS_AGENT_ID: "a-123", RAMULUS_WORKSPACE_ID: "w" };
  const args = ["library", "effective", "--executor", "codex", "--compare-agent", "current", "--json"];
  client.libraryResolution.mockResolvedValue({ entries: [], adopted: null });
  expect((await runCli([...args, "--workspace", "current"], env)).exitCode).toBe(0);
  expect(client.libraryResolution).toHaveBeenCalledWith("w", "codex", "a-123");
  expect((await runCli([...args, "--workspace", "other"], env)).exitCode).toBe(2);
  expect((await runCli([...args, "--workspace", "w"], {})).exitCode).toBe(2);
  expect(client.libraryResolution).toHaveBeenCalledTimes(1);
});

it("provides discoverable batch examples and a schema hint on shape errors", async () => {
  for (const action of ["assign", "target-batch", "remove-batch"]) {
    const help = await runCli(["library", action, "--help", "--full"], {});
    expect(help.stdout).toContain(`schema library ${action} --json`);
    expect(help.stdout).toContain(action === "assign" ? "executor" : "revision");
    const bad = await invoke(action, ...(action === "assign" ? [skill.id, "--workspace", "w"] : []), ...input({}));
    expect(bad.error.hint).toContain(`schema library ${action} --json`);
  }
});
