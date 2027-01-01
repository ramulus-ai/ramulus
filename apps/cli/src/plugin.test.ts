import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandOutcomeUnknownError } from "@ramulus/client/errors";
import { PLUGIN_HOME, pluginDirectorySource, pluginRepository, pluginSingleSource } from "@ramulus/core";
import { expect, it, vi } from "vitest";
import { runCli } from "./cli.ts";
import * as connection from "./framework/client.ts";

it("discovers the workspace entry points without disturbing the legacy plugin family", async () => {
  const result = await runCli(["commands", "--json"], {});
  const names = JSON.parse(result.stdout).data.map((row: { fullCommand: string }) => row.fullCommand);
  expect(names).toEqual(
    expect.arrayContaining([
      "plugin list",
      "plugin capabilities",
      "plugin tools",
      "plugin draft history",
      "plugin draft checkpoint",
      "plugin draft watch",
      "plugin draft import",
      "plugin draft export",
      "plugin draft cancel",
      "plugin draft retry",
      "plugin draft fork",
      "plugin propose",
      "plugin keep",
      "plugin install",
      "plugin invoke",
      "plugin operation run",
      "plugin service start",
      "plugin service stop",
      "plugin service reconcile",
      "plugin host trust",
      "library plugin list",
    ]),
  );
}, 20000);

it("opens the Host catalog and creates drafts without requiring a project but never infers an execution target", async () => {
  const list = vi.fn().mockResolvedValue({ items: [] });
  const command = vi.fn().mockResolvedValue({ status: "accepted", commandId: "c-one", result: { draftId: "pd-one" } });
  const target = vi.spyOn(connection, "resolveSingleTarget").mockResolvedValue({
    label: "test",
    local: true,
    agentMode: false,
    client: { plugins: { list }, command } as unknown as connection.TargetConnection["client"],
    close: vi.fn(),
  });
  try {
    const result = await runCli(["plugin", "list", "--json"], {});
    expect(result.exitCode).toBe(0);
    expect(list).toHaveBeenCalledWith(PLUGIN_HOME, undefined);
    expect(JSON.parse(result.stdout).data.next).not.toContain(PLUGIN_HOME);
    expect((await runCli(["plugin", "draft", "create", "--title", "Example", "--json"], {})).exitCode).toBe(0);
    expect(command.mock.calls[0]?.[1]).toMatchObject({ workspaceId: PLUGIN_HOME, title: "Example" });
    expect((await runCli(["plugin", "invoke", "pd-one", "open", "--generation", "1", "--json"], {})).exitCode).not.toBe(
      0,
    );
    expect(command).toHaveBeenCalledOnce();
  } finally {
    target.mockRestore();
  }
});

it("uses a sole authorized Companion workspace for discovery and requires an explicit ID for writes", async () => {
  const env = {
    RAMULUS_AGENT_TOKEN: "t".repeat(48),
    RAMULUS_COMPANION_ID: "companion_primary",
    RAMULUS_COMPANION_ROLE: "main",
    RAMULUS_WORKSPACE_ID: "w-private",
  };
  const excluded = [
    { id: "w-private", role: "companion" },
    { id: "w-offline", unavailable: "missing" },
    { id: "w-archived", archived: true },
    { id: PLUGIN_HOME },
    { id: "companionfs_primary" },
    { id: "hostfs_root" },
    { id: "specfs_plan" },
  ];
  const snapshot = vi
    .fn()
    .mockResolvedValueOnce({ workspaces: [...excluded, { id: "w-one" }] })
    .mockResolvedValueOnce({ workspaces: [...excluded, { id: "w-one" }, { id: "w-two" }] })
    .mockResolvedValueOnce({ workspaces: excluded });
  const tools = vi.fn().mockResolvedValue({ actions: [] });
  const ready = {
    status: "ready",
    revision: 2,
    previewRevision: 2,
    previewDigest: "a".repeat(64),
    sourceDigest: "b".repeat(64),
  };
  const draft = vi.fn().mockResolvedValue(ready);
  const command = vi.fn().mockResolvedValue({ status: "accepted", commandId: "c-one", result: { draftId: "pd-one" } });
  const target = vi.spyOn(connection, "resolveSingleTarget").mockResolvedValue({
    label: "agent-pinned",
    local: true,
    agentMode: true,
    client: { snapshot, command, plugins: { tools, draft } } as unknown as connection.TargetConnection["client"],
    close: vi.fn(),
  });
  try {
    const plugin = async (...args: string[]) => JSON.parse((await runCli(["plugin", ...args, "--json"], env)).stdout);
    await plugin("tools");
    expect(tools).toHaveBeenCalledWith("w-one");
    expect((await plugin("tools", "--workspace", "current")).error).toMatchObject({
      code: "ambiguous_workspace",
      detail: { candidates: ["w-one", "w-two"] },
      hint: "ramulus workspace list --json",
    });
    expect((await plugin("tools")).error.code).toBe("missing_workspace");
    expect((await plugin("tools", "--workspace", "companionfs_primary")).error.code).toBe("missing_workspace");
    expect(tools).toHaveBeenCalledOnce();
    const create = ["draft", "create", "--title", "Example"];
    expect((await plugin(...create)).error.code).toBe("missing_workspace");
    expect(command).not.toHaveBeenCalled();
    await plugin(...create, "--workspace", "w-two");
    expect(command.mock.calls[0]?.[1]).toMatchObject({ workspaceId: "w-two", title: "Example" });
    const propose = ["propose", "pd-one", "--workspace", "w-two", "--revision", "2", "--action", "count"];
    await plugin(...propose);
    expect(draft).toHaveBeenCalledWith("w-two", "pd-one");
    expect(command.mock.calls[1]?.[1]).toMatchObject({
      digest: ready.previewDigest,
      revision: 2,
      requestedActions: ["count"],
    });
    draft.mockResolvedValueOnce({ ...ready, previewRevision: 1 });
    expect((await plugin(...propose)).error.code).toBe("draft_conflict");
    expect(command).toHaveBeenCalledTimes(2);
    await plugin(...propose, "--digest", ready.sourceDigest);
    expect(command.mock.calls[2]?.[1]).toMatchObject({ digest: ready.sourceDigest });
    expect(draft).toHaveBeenCalledTimes(2);
    env.RAMULUS_COMPANION_ROLE = "worker";
    expect((await plugin("tools")).error.hint).toContain("worker status");
    await plugin("tools", "--workspace", "w-assigned");
    expect(tools).toHaveBeenLastCalledWith("w-assigned");
    expect(snapshot).toHaveBeenCalledTimes(3);
  } finally {
    target.mockRestore();
  }
});

it("copies the installed draft revision from the Host catalog and never guesses from a newer head", async () => {
  const digest = "a".repeat(64);
  const sourceDigest = "b".repeat(64);
  const installation = { workspaceId: PLUGIN_HOME, installationId: "pd-one", generation: 8, digest };
  const details = vi.fn().mockResolvedValue({
    installation,
    authoring: { draftId: "pd-one", latestRevision: 7, installed: { revision: 2, sourceDigest } },
  });
  const command = vi.fn().mockResolvedValue({ status: "accepted", commandId: "c-one", result: { draftId: "pd-copy" } });
  const target = vi.spyOn(connection, "resolveSingleTarget").mockResolvedValue({
    label: "test",
    local: true,
    agentMode: false,
    client: { plugins: { details }, command } as unknown as connection.TargetConnection["client"],
    close: vi.fn(),
  });
  try {
    const args = ["plugin", "draft", "fork", "pd-one", "--installed", "--title", "Copy", "--json"];
    expect((await runCli(args, { RAMULUS_AGENT_TOKEN: "t".repeat(48), RAMULUS_WORKSPACE_ID: "w-demo" })).exitCode).toBe(
      3,
    );
    expect(target).not.toHaveBeenCalled();
    expect((await runCli([...args, "--revision", "2"], {})).exitCode).not.toBe(0);
    expect(details).not.toHaveBeenCalled();
    expect((await runCli(args, {})).exitCode).toBe(0);
    expect(details).toHaveBeenCalledWith(PLUGIN_HOME, "pd-one");
    expect(command).toHaveBeenCalledWith(
      "plugin.draft.fork",
      {
        workspaceId: PLUGIN_HOME,
        draftId: "pd-one",
        revision: 2,
        title: "Copy",
        installed: { expectedGeneration: 8, digest, sourceDigest },
      },
      undefined,
    );
    details.mockResolvedValue({ installation });
    expect((await runCli(args, {})).exitCode).not.toBe(0);
    expect(command).toHaveBeenCalledOnce();
    expect((await runCli([...args.filter((x) => x !== "--installed"), "--revision", "4"], {})).exitCode).toBe(0);
    expect(command.mock.calls[1]?.[1]).toEqual({
      workspaceId: PLUGIN_HOME,
      draftId: "pd-one",
      revision: 4,
      title: "Copy",
    });
  } finally {
    target.mockRestore();
  }
});

it("keeps Agent calls on the pinned Host and stops operator commands before target resolution", async () => {
  const env = { RAMULUS_AGENT_TOKEN: "t".repeat(48), RAMULUS_WORKSPACE_ID: "w-demo" };
  for (const flags of [["--host", "peer"], ["--hosts", "local,peer"], ["--all-hosts"]]) {
    const response = await runCli(["plugin", "invoke", "demo", "open", "--generation", "1", ...flags, "--json"], env);
    expect(response.exitCode).toBe(3);
    expect(JSON.parse(response.stdout).error.code).toBe("agent_mode_pinned");
  }
  const digest = "a".repeat(64);
  const restricted: Record<string, string[]> = {
    "community list": [],
    "community updates": [],
    "community compare": ["pd-local"],
    "community apply": ["ps-demo", "--draft", "pd-local", "--digest", digest, "--binding", digest, "--confirm"],
    "community review": ["review"],
    "community import": ["ps-demo", "--digest", digest, "--confirm"],
    "sync status": [],
    "sync repos": [],
    "sync bind": ["me/example", "--confirm"],
    "sync create": ["me", "--confirm"],
    "sync review": ["pd-one"],
    "sync history": [],
    "sync restore": ["sample", "a".repeat(40)],
    "sync apply": ["psy-demo", "--binding", "psr-demo", "--confirm"],
    "sync stop": ["pd-one", "--binding", "psr-demo", "--confirm"],
    "sync disconnect": ["--binding", "psr-demo", "--confirm"],
    "automation review": ["s-demo", "builtin-changes-ranking", "open", "--runs", "3", "--hours", "6"],
    "automation list": [],
    "hook list": [],
    "hook review": ["a-demo", "builtin-changes-ranking", "count", "--runs", "1", "--hours", "1"],
    "hook approve": ["phook-abc", "--digest", digest, "--confirm"],
    "hook revoke": ["pauto-abc"],
    "automation approve": ["pplan-abc", "--digest", digest, "--confirm"],
    "automation revoke": ["pauto-abc"],
    "draft import": ["--file", "sample.json", "--digest", digest, "--confirm"],
    "draft export": ["pd-demo", "--revision", "1", "--file", "sample.json", "--confirm"],
    "operation run": ["pd-demo", "health", "--generation", "2", "--digest", digest, "--handle", "pop-one", "--confirm"],
    "service start": ["pd-demo", "serve", "--generation", "2", "--seconds", "300", "--confirm"],
    "service stop": ["pd-demo", "serve", "--generation", "2", "--run", "prun-active", "--confirm"],
    "service reconcile": ["pd-demo", "serve", "--generation", "2", "--run", "prun-unknown", "--confirm"],
    "host trust": ["pd-demo", "revision", "--binding", digest, "--confirm"],
    keep: [
      "pd-demo",
      "--revision",
      "1",
      "--digest",
      "a".repeat(64),
      "--action",
      "dedupe",
      "--run",
      "prun-demo",
      "--confirm",
    ],
    install: ["pd-demo", "--revision", "1", "--digest", "a".repeat(64), "--action", "dedupe", "--confirm"],
  };
  const catalog = JSON.parse((await runCli(["commands", "--json"], {})).stdout).data as {
    fullCommand: string;
    operatorOnly: boolean;
  }[];
  expect(
    catalog
      .filter((c) => c.fullCommand.startsWith("plugin ") && c.operatorOnly)
      .map((c) => c.fullCommand)
      .sort(),
  ).toEqual(
    Object.keys(restricted)
      .map((name) => `plugin ${name}`)
      .sort(),
  );
  const target = vi.spyOn(connection, "resolveSingleTarget").mockRejectedValue(Error("unexpected lookup"));
  try {
    for (const [name, args] of Object.entries(restricted)) {
      const response = await runCli(["plugin", ...name.split(" "), ...args, "--json"], env);
      expect(response.exitCode, name).toBe(3);
      expect(JSON.parse(response.stdout).error.code).toBe("operator_required");
      if (args.includes("--confirm")) {
        const rest = args.filter((arg) => arg !== "--confirm");
        for (const decision of [["--confirm=no"], ["--confirm="], ["--confirm=false", "--confirm"]]) {
          const rejected = await runCli(["plugin", ...name.split(" "), ...rest, ...decision, "--host", "local"], {});
          expect(rejected.exitCode, name).toBe(2);
        }
      }
    }
    expect(target).not.toHaveBeenCalled();
  } finally {
    target.mockRestore();
  }
});

it("explains inaccessible actions without exposing a hidden installation or changing receipt recovery", async () => {
  const receipt = {
    status: "rejected",
    commandId: "c-sample",
    result: null,
    error: { code: "not_found", message: "private-name" },
    at: 1,
  };
  const command = vi.fn().mockResolvedValue(receipt);
  const target = vi.spyOn(connection, "resolveSingleTarget").mockResolvedValue({
    label: "test",
    local: true,
    agentMode: true,
    client: { plugins: {}, command } as unknown as connection.TargetConnection["client"],
    close: vi.fn(),
  });
  try {
    const args = ["plugin", "invoke", "pd-sample", "open", "--generation", "1", "--workspace", "w-demo"];
    const machine = await runCli([...args, "--json"], { RAMULUS_LOCALE: "zh-CN" });
    expect(machine.exitCode).toBe(4);
    expect(JSON.parse(machine.stdout).error).toMatchObject({
      code: "not_found",
      commandId: "c-sample",
      message: expect.stringContaining("unavailable to this session"),
    });
    const human = await runCli(args, { RAMULUS_LOCALE: "zh-CN" });
    expect(human.stderr).toContain("当前会话无法使用此项");
    expect(machine.stdout + human.stderr).not.toContain("private-name");
    expect(receipt.error.message).toBe("private-name");
    command.mockResolvedValueOnce({ ...receipt, error: { code: "outcome_unknown", message: "pending" } });
    const pending = await runCli([...args, "--json"], {});
    expect(pending.exitCode).toBe(6);
    expect(JSON.parse(pending.stdout).error.hint).toContain("receipt get c-sample");
    expect(command).toHaveBeenCalledTimes(3);
  } finally {
    target.mockRestore();
  }
});

it("gives the Agent the next command, waits for one accepted run and keeps its receipt on disconnect", async () => {
  const workspaceId = "w-demo",
    runId = "prun-a";
  const receipt = { status: "accepted", commandId: "c-one", result: { runId }, error: null, at: 1 };
  const command = vi.fn().mockResolvedValue(receipt);
  const item = { installationId: "pd-a", actions: ["read"], status: "active", generation: 2 };
  const run = vi
    .fn()
    .mockResolvedValueOnce({ workspaceId, runId, status: "running" })
    .mockResolvedValueOnce({ workspaceId, runId, status: "succeeded", result: 42 })
    .mockRejectedValueOnce(Error("offline"));
  const plugins = {
    list: async () => ({ items: [item] }),
    describe: async () => ({ installation: item, action: { id: "read", entries: [] } }),
    run,
  };
  const target = vi.spyOn(connection, "resolveSingleTarget").mockResolvedValue({
    label: "test",
    local: true,
    agentMode: true,
    client: { plugins, command } as unknown as connection.TargetConnection["client"],
    close: vi.fn(),
  });
  try {
    const read = async (...args: string[]) =>
      JSON.parse((await runCli(["plugin", ...args, "--workspace", workspaceId, "--json"], {})).stdout);
    expect((await read("list")).data.next.slice(0, 4)).toEqual(["plugin", "describe", "<installation>", "<action>"]);
    expect((await read("describe", "pd-a", "read")).data.next).toContain("--wait");
    const invoke = (...flags: string[]) => read("invoke", "pd-a", "read", "--generation", "2", ...flags);
    expect(await invoke("--wait")).toMatchObject({
      ok: true,
      receipt,
      data: { runId, run: { status: "succeeded", result: 42 } },
    });
    expect(command).toHaveBeenCalledTimes(1);
    const pending = {
      ok: true,
      receipt,
      data: { runId, next: ["plugin", "inspect", runId, "--workspace", workspaceId, "--json"] },
    };
    expect(await invoke("--wait")).toMatchObject(pending);
    expect(await invoke()).toMatchObject(pending);
    expect(command).toHaveBeenCalledTimes(3);
    expect(run).toHaveBeenCalledTimes(3);
  } finally {
    target.mockRestore();
  }
});

it("runs the registered operation with the original review and never renews a rejected ticket", async () => {
  const workspaceId = "w-demo";
  const digest = "d".repeat(64);
  const installationId = "pd-demo";
  const actionId = "health";
  const handle = "poperation-one";
  const runId = "prun-one";
  const receipt = { status: "accepted", commandId: "c-operation", result: { runId }, error: null, at: 1 };
  const command = vi.fn().mockResolvedValue(receipt);
  const details = {
    installation: { workspaceId, installationId, generation: 2, digest, status: "active" },
    action: { id: actionId, entries: [{ kind: "toolRef" }] },
    operation: { handle, expiresAt: Date.now() + 120000, directory: "/project", target: { kind: "program" } },
  };
  const describe = vi.fn().mockResolvedValue(details);
  const run = vi.fn().mockRejectedValueOnce(Error("offline"));
  const target = vi.spyOn(connection, "resolveSingleTarget").mockResolvedValue({
    label: "test",
    local: true,
    agentMode: false,
    client: { plugins: { describe, run }, command } as unknown as connection.TargetConnection["client"],
    close: vi.fn(),
  });
  try {
    const args = ["plugin", "describe", installationId, actionId, "--workspace", workspaceId, "--json"];
    const { data } = JSON.parse((await runCli(args, {})).stdout);
    expect(data.operation).toEqual(details.operation);
    expect(data.next.slice(0, 5)).toEqual(["plugin", "operation", "run", installationId, actionId]);
    expect(command).not.toHaveBeenCalled();
    describe.mockRejectedValue(Error("must not replace the reviewed target"));
    const response = await runCli([...data.next, "--command-id", receipt.commandId], {});
    expect(response.exitCode, response.stderr).toBe(0);
    expect(command).toHaveBeenCalledWith(
      "plugin.operation.run",
      { workspaceId, installationId, actionId, handle, expectedGeneration: 2, digest },
      receipt.commandId,
    );
    expect(run).toHaveBeenCalledOnce();
    expect(JSON.parse(response.stdout)).toMatchObject({
      receipt,
      data: { runId, next: ["plugin", "inspect", runId, "--workspace", workspaceId, "--json"] },
    });
    expect(command).toHaveBeenCalledOnce();
    command.mockResolvedValueOnce({
      status: "rejected",
      commandId: "c-expired",
      result: null,
      error: { code: "consent_expired", message: "expired" },
      at: 2,
    });
    const denied = await runCli(data.next, {});
    expect(denied.exitCode).not.toBe(0);
    expect(JSON.parse(denied.stdout).error).toMatchObject({ code: "consent_expired", commandId: "c-expired" });
    expect(describe).toHaveBeenCalledOnce();
    expect(command).toHaveBeenCalledTimes(2);
    expect(run).toHaveBeenCalledOnce();
  } finally {
    target.mockRestore();
  }
});

it("restricts registered operation confirmation to a local operator with an explicit complete review", async () => {
  const digest = "a".repeat(64);
  const scope = ["pd-demo", "health", "--workspace", "w-demo", "--json"];
  const args = ["plugin", "operation", "run", ...scope, "--generation", "2", "--digest", digest];
  const ticket = ["--handle", "poperation-one"];
  const approved = [...args, ...ticket, "--confirm"];
  const describe = vi.fn().mockResolvedValue({
    installation: { workspaceId: "w-demo", installationId: "pd-demo", generation: 2, digest, status: "active" },
    action: { id: "health", entries: [{ kind: "toolRef" }] },
    operation: { handle: "poperation-one" },
  });
  const command = vi.fn().mockResolvedValue({
    status: "rejected",
    commandId: "c-denied",
    result: null,
    error: { code: "permission_denied", message: "denied" },
    at: 1,
  });
  const peer = {
    label: "test",
    local: true,
    agentMode: false,
    client: { plugins: { describe }, command } as unknown as connection.TargetConnection["client"],
    close: vi.fn(),
  };
  const target = vi.spyOn(connection, "resolveSingleTarget").mockResolvedValue(peer);
  try {
    for (const remote of [
      { ...peer, local: false },
      { ...peer, agentMode: true },
    ]) {
      target.mockResolvedValueOnce(remote).mockResolvedValueOnce(remote);
      const details = await runCli(["plugin", "describe", ...scope], {});
      expect(JSON.parse(details.stdout).data.next).toBeUndefined();
      expect((await runCli(approved, {})).exitCode).toBe(3);
    }
    for (const input of [
      [...args, ...ticket],
      [...args, "--confirm"],
      [...args, ...ticket, "--confirm=no"],
      [...approved, ...ticket],
      approved.map((value) => (value === digest ? "unknown" : value)),
      approved.map((value) => (value === "2" ? "0" : value)),
    ])
      expect((await runCli(input, {})).exitCode).not.toBe(0);
    expect(command).not.toHaveBeenCalled();
    const ordinary = await runCli(["plugin", "invoke", ...scope, "--generation", "2"], {});
    expect(ordinary.exitCode).not.toBe(0);
    expect(command).toHaveBeenCalledOnce();
    expect(command.mock.calls[0]?.[0]).toBe("plugin.invoke");
    expect(describe).toHaveBeenCalledTimes(2);
  } finally {
    target.mockRestore();
  }
});

it("starts a bounded trusted service and stops only the reviewed run", async () => {
  const runId = "prun-service";
  const command = vi
    .fn()
    .mockResolvedValue({ status: "accepted", commandId: "c-svc", result: { runId }, error: null, at: 1 });
  const binding = "b".repeat(64);
  const digest = "a".repeat(64);
  const access = { binding, trusted: true };
  const details = {
    installation: { installationId: "pd-service", generation: 2, digest },
    action: { id: "serve", entries: [{ kind: "host", service: true }] },
    systemAccess: access,
  };
  const describe = vi.fn().mockResolvedValue(details);
  const target = vi.spyOn(connection, "resolveSingleTarget").mockResolvedValue({
    label: "test",
    local: true,
    agentMode: false,
    client: { plugins: { describe }, command } as unknown as connection.TargetConnection["client"],
    close: vi.fn(),
  });
  const service = (verb: string, ...options: string[]) =>
    runCli(
      [
        "plugin",
        "service",
        verb,
        "pd-service",
        "serve",
        "--generation",
        "2",
        "--workspace",
        "w-demo",
        "--json",
        ...options,
      ],
      {},
    );
  const scope = { workspaceId: "w-demo", installationId: "pd-service", expectedGeneration: 2, serviceId: "serve" };
  try {
    const start = () => service("start", "--seconds", "60", "--confirm");
    expect((await service("start", "--seconds", "60")).exitCode).not.toBe(0);
    for (const seconds of ["59", "3601"])
      expect((await service("start", "--seconds", seconds, "--confirm")).exitCode).not.toBe(0);
    describe.mockResolvedValueOnce({ ...details, systemAccess: { binding, trusted: false } });
    expect((await start()).exitCode).not.toBe(0);
    describe.mockResolvedValueOnce({ ...details, systemAccess: { ...access, serviceIssue: "outcome_unknown" } });
    expect((await start()).exitCode).not.toBe(0);
    expect(command).not.toHaveBeenCalled();
    const started = await start();
    expect(started.exitCode, started.stderr).toBe(0);
    expect(command).toHaveBeenCalledWith("plugin.service.start", { ...scope, binding, digest, seconds: 60 }, undefined);
    describe.mockResolvedValue({ ...details, systemAccess: { ...access, service: { runId } } });
    expect((await start()).exitCode).not.toBe(0);
    expect((await service("stop", "--run", "prun-previous", "--confirm")).exitCode).not.toBe(0);
    const stopped = await service("stop", "--run", runId, "--confirm");
    expect(stopped.exitCode, stopped.stderr).toBe(0);
    expect(command).toHaveBeenLastCalledWith("plugin.service.stop", { ...scope, runId }, undefined);
    expect(command).toHaveBeenCalledTimes(2);
  } finally {
    target.mockRestore();
  }
});

it("reconciles only the described unknown trusted service from the operator CLI", async () => {
  const command = vi.fn().mockResolvedValue({
    status: "accepted",
    commandId: "c-reconcile",
    result: { runId: "prun-unknown" },
    error: null,
    at: 1,
  });
  const describe = vi.fn().mockResolvedValue({
    installation: { installationId: "pd-service", generation: 2, digest: "d".repeat(64) },
    action: { id: "serve", entries: [{ kind: "host", service: true }] },
    systemAccess: {
      serviceIssue: "outcome_unknown",
      serviceIssueRunId: "prun-unknown",
      binding: "b".repeat(64),
    },
  });
  const target = vi.spyOn(connection, "resolveSingleTarget").mockResolvedValue({
    label: "test",
    local: true,
    agentMode: false,
    client: { plugins: { describe }, command } as unknown as connection.TargetConnection["client"],
    close: vi.fn(),
  });
  try {
    const response = await runCli(
      [
        "plugin",
        "service",
        "reconcile",
        "pd-service",
        "serve",
        "--generation",
        "2",
        "--run",
        "prun-unknown",
        "--confirm",
        "--workspace",
        "w-demo",
        "--json",
      ],
      {},
    );
    expect(response.exitCode, response.stderr).toBe(0);
    expect(command).toHaveBeenCalledWith(
      "plugin.service.reconcile",
      {
        workspaceId: "w-demo",
        installationId: "pd-service",
        expectedGeneration: 2,
        serviceId: "serve",
        runId: "prun-unknown",
        digest: "d".repeat(64),
        binding: "b".repeat(64),
      },
      undefined,
    );
  } finally {
    target.mockRestore();
  }
});

it("trusts and revokes only the Host plugin version and permissions the operator saw", async () => {
  const command = vi.fn().mockResolvedValue({
    status: "accepted",
    commandId: "c-trust",
    result: { installationId: "pd-host", generation: "2" },
    error: null,
    at: 1,
  });
  const describe = vi.fn().mockResolvedValue({
    installation: { installationId: "pd-host", generation: 2, digest: "d".repeat(64), status: "active" },
    action: { id: "revision", entries: [{ kind: "host", service: false }] },
    systemAccess: {
      binding: "b".repeat(64),
      eligible: ["a-agent"],
      agents: [],
      members: [],
      principal: "501",
      version: "1.4.2",
      digest: "r".repeat(64),
      bytes: 1,
      trusted: false,
    },
  });
  const target = vi.spyOn(connection, "resolveSingleTarget").mockResolvedValue({
    label: "test",
    local: true,
    agentMode: false,
    client: { plugins: { describe }, command } as unknown as connection.TargetConnection["client"],
    close: vi.fn(),
  });
  try {
    const grant = ["plugin", "host", "trust", "pd-host", "revision", "--workspace", "w-demo", "--confirm"];
    const reviewed = ["--binding", "b".repeat(64)];
    expect((await runCli(grant, {})).exitCode).toBe(2);
    expect((await runCli([...grant, ...reviewed, "--revoke=no"], {})).exitCode).toBe(2);
    for (const flags of [[], ["--revoke"]]) {
      const stale = await runCli([...grant, "--binding", "a".repeat(64), ...flags, "--json"], {});
      expect(stale.exitCode).toBe(5);
      expect(JSON.parse(stale.stdout).error.code).toBe("scope_changed");
    }
    expect(command).not.toHaveBeenCalled();
    const trusted = await runCli(
      [
        "plugin",
        "host",
        "trust",
        "pd-host",
        "revision",
        ...reviewed,
        "--agent",
        "a-agent",
        "--confirm",
        "--workspace",
        "w-demo",
        "--json",
      ],
      {},
    );
    expect(trusted.exitCode, trusted.stderr).toBe(0);
    expect(JSON.parse(trusted.stdout).data).toMatchObject({ trusted: true, actionId: "revision", agents: ["a-agent"] });
    expect(command).toHaveBeenCalledWith(
      "plugin.host.trust",
      {
        workspaceId: "w-demo",
        actionId: "revision",
        installationId: "pd-host",
        expectedGeneration: 2,
        digest: "d".repeat(64),
        binding: "b".repeat(64),
        trusted: true,
        agents: ["a-agent"],
      },
      undefined,
    );
    const mismatched = await runCli(
      [
        "plugin",
        "host",
        "trust",
        "pd-host",
        "another",
        ...reviewed,
        "--agent",
        "a-agent",
        "--confirm",
        "--workspace",
        "w-demo",
        "--json",
      ],
      {},
    );
    expect(mismatched.exitCode).not.toBe(0);
    expect(command).toHaveBeenCalledTimes(1);
    const revoked = await runCli([...grant, ...reviewed, "--revoke", "--json"], {});
    expect(revoked.exitCode, revoked.stderr).toBe(0);
    expect(JSON.parse(revoked.stdout).data).toMatchObject({ trusted: false, agents: [] });
    expect(command).toHaveBeenLastCalledWith(
      "plugin.host.trust",
      expect.objectContaining({ actionId: "revision", trusted: false, agents: [] }),
      undefined,
    );
  } finally {
    target.mockRestore();
  }
});

it("shows the host module fix at the factory in plugin check and keeps JSON locale-independent", async () => {
  const data = {
    draftId: "pd-test",
    revision: 2,
    previewRevision: 1,
    status: "failed",
    diagnostic: {
      code: "incompatible_contract",
      hint: "split_host",
      file: "plugin.ts",
      line: 4,
      column: 3,
      retry: "edit",
    },
  };
  const target = vi.spyOn(connection, "resolveSingleTarget").mockResolvedValue({
    label: "test",
    local: true,
    agentMode: false,
    client: { plugins: { draft: async () => data } } as unknown as connection.TargetConnection["client"],
    close: vi.fn(),
  });
  try {
    const check = (locale: string, ...extra: string[]) =>
      runCli(["plugin", "check", "pd-test", "--workspace", "w-demo", ...extra], { RAMULUS_LOCALE: locale });
    const en = await check("en");
    expect(en.exitCode, en.stderr).toBe(0);
    expect(en.stdout).toContain("plugin.ts:4:3");
    expect(en.stdout).toContain('() => import("./host")');
    expect(en.stdout).toContain("r1");
    expect((await check("zh-CN")).stdout).toContain("系统工具");
    expect(JSON.parse((await check("zh-CN", "--json")).stdout).data).toEqual(data);
  } finally {
    target.mockRestore();
  }
});

it("prints only recorded stages to the author and distinguishes no builds from an older Host", async () => {
  const buildHistory = [
    {
      revision: 3,
      steps: [
        { status: "queued", at: 5 },
        { status: "failed", at: 6 },
      ],
    },
  ];
  const draftActivity = vi
    .fn()
    .mockResolvedValueOnce({
      buildHistory,
      run: { result: "private" },
      proposal: { ticket: "private" },
      draft: { title: "private" },
    })
    .mockResolvedValueOnce({ buildHistory: [] })
    .mockResolvedValueOnce({});
  const target = vi.spyOn(connection, "resolveSingleTarget").mockResolvedValue({
    label: "test",
    local: true,
    agentMode: true,
    client: { plugins: { draftActivity } } as unknown as connection.TargetConnection["client"],
    close: vi.fn(),
  });
  try {
    const call = (...extra: string[]) =>
      runCli(["plugin", "draft", "history", "pd-test", ...extra, "--workspace", "w-demo", "--json"], {});
    const shown = await call();
    expect(shown.exitCode, shown.stderr).toBe(0);
    expect(draftActivity).toHaveBeenCalledWith("w-demo", "pd-test");
    expect(JSON.parse(shown.stdout).data).toEqual({ buildHistory });
    expect(shown.stdout).not.toContain("private");
    expect(JSON.parse((await call()).stdout).data).toEqual({ buildHistory: [] });
    expect((await call()).exitCode).not.toBe(0);
    expect((await call("pd-other")).exitCode).not.toBe(0);
    expect(draftActivity).toHaveBeenCalledTimes(3);
  } finally {
    target.mockRestore();
  }
});
it("exports the reviewed source tree as a reproducible ZIP and imports it only after confirmation", async () => {
  const root = mkdtempSync(join(tmpdir(), "plugin-cli-"));
  const files = [
    { path: "plugin.ts", source: 'export { value } from "./lib/value.ts";\r\n' },
    { path: "lib/value.ts", source: "\uFEFFexport const value = '你好';" },
  ];
  const bundle = await pluginDirectorySource("example", files, async (text) =>
    createHash("sha256").update(text).digest("hex"),
  );
  const exportSource = vi.fn().mockResolvedValue(bundle);
  const prepareSource = vi.fn().mockResolvedValue({ sourceDigest: bundle.sourceDigest, handle: "ps-zip" });
  const command = vi
    .fn()
    .mockResolvedValue({ status: "accepted", commandId: "cli-zip", result: { draftId: "pd-copy" } });
  const target = vi.spyOn(connection, "resolveSingleTarget").mockResolvedValue({
    label: "test",
    local: true,
    agentMode: false,
    client: { plugins: { exportSource, prepareSource }, command } as unknown as connection.TargetConnection["client"],
    close: vi.fn(),
  });
  try {
    const save = (path: string, ...flags: string[]) =>
      runCli(
        [
          "plugin",
          "draft",
          "export",
          "pd-demo",
          "--revision",
          "3",
          "--workspace",
          "w-demo",
          "--file",
          path,
          ...flags,
          "--json",
        ],
        {},
      );
    const file = join(root, "example.zip");
    const copy = join(root, "copy.ZIP");
    expect((await save(file)).exitCode).not.toBe(0);
    expect(exportSource).not.toHaveBeenCalled();
    const result = await save(file, "--confirm");
    expect(result.exitCode, result.stderr).toBe(0);
    expect(exportSource).toHaveBeenCalledWith("w-demo", "pd-demo", 3);
    expect(JSON.parse(result.stdout).data).toEqual({ sourceDigest: bundle.sourceDigest, files: files.length });
    const bytes = readFileSync(file);
    const { unzipSync } = await import("fflate");
    const archive = unzipSync(bytes);
    expect(Object.keys(archive).sort()).toEqual(["lib/value.ts", "plugin.ts"]);
    for (const item of files) expect(archive[item.path]).toEqual(new TextEncoder().encode(item.source));
    expect((await save(file, "--confirm")).exitCode).not.toBe(0);
    exportSource.mockResolvedValueOnce({ ...bundle, sourceDigest: "0".repeat(64) });
    expect((await save(copy, "--confirm")).exitCode).not.toBe(0);
    expect(existsSync(copy)).toBe(false);
    expect((await save(copy, "--confirm")).exitCode).toBe(0);
    expect(readFileSync(copy)).toEqual(bytes);
    const load = (path: string, digest: string, ...flags: string[]) =>
      runCli(
        [
          "plugin",
          "draft",
          "import",
          "--file",
          path,
          "--digest",
          digest,
          "--command-id",
          "cli-zip",
          ...flags,
          "--json",
        ],
        {},
      );
    expect((await load(file, bundle.sourceDigest)).exitCode).not.toBe(0);
    expect((await load(file, "0".repeat(64), "--confirm")).exitCode).not.toBe(0);
    writeFileSync(file, bytes.subarray(0, -1));
    expect((await load(file, bundle.sourceDigest, "--confirm")).exitCode).not.toBe(0);
    expect(prepareSource).not.toHaveBeenCalled();
    expect(command).not.toHaveBeenCalled();
    const loaded = await load(copy, bundle.sourceDigest, "--confirm");
    expect(loaded.exitCode, loaded.stderr).toBe(0);
    expect(prepareSource).toHaveBeenCalledTimes(1);
    expect(prepareSource).toHaveBeenCalledWith(PLUGIN_HOME, expect.any(String));
    expect(JSON.parse(prepareSource.mock.calls[0]![1])).toEqual({ ...bundle, title: "Copy" });
    expect(command).toHaveBeenCalledWith(
      "plugin.draft.import",
      { workspaceId: PLUGIN_HOME, handle: "ps-zip", sourceDigest: bundle.sourceDigest },
      "cli-zip",
    );
    expect(existsSync(join(root, "plugin.ts"))).toBe(false);
  } finally {
    target.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
});

it("requires confirmation for bundle transfer and never overwrites an export or uploads a changed revision", async () => {
  const root = mkdtempSync(join(tmpdir(), "plugin-cli-"));
  const file = join(root, "source.json");
  const sha = (value: string) => createHash("sha256").update(value).digest("hex");
  const source = "export const value=123";
  const files = [{ path: "plugin.ts", blobId: sha(source), source }];
  const digest = sha(JSON.stringify([["plugin.ts", sha(source)]]));
  const bundle = { format: "ramulus.plugin.source.v1", title: "Test", sourceDigest: digest, files };
  const exportSource = vi.fn().mockResolvedValue(bundle);
  const current = {
    title: "Test",
    revision: 1,
    status: "ready",
    previewRevision: 1,
    previewDigest: sha("build"),
    sourceDigest: digest,
    files,
  };
  const draft = vi.fn().mockResolvedValue(current);
  const prepareSource = vi.fn().mockResolvedValue({ sourceDigest: digest, handle: "ps-import" });
  const command = vi.fn().mockResolvedValue({
    status: "accepted",
    commandId: "cli-import-1",
    result: { draftId: "pd-copy" },
    error: null,
    at: 1,
  });
  const target = vi.spyOn(connection, "resolveSingleTarget").mockResolvedValue({
    label: "test",
    local: true,
    agentMode: false,
    client: {
      plugins: { exportSource, prepareSource, draft },
      command,
    } as unknown as connection.TargetConnection["client"],
    close: vi.fn(),
  });
  try {
    const call = (...flags: string[]) =>
      runCli(["plugin", "draft", ...flags, "--file", file, "--workspace", "w-demo", "--json"], {});
    const save = ["export", "pd-demo", "--revision", "1"];
    expect((await call(...save)).exitCode).not.toBe(0);
    expect(exportSource).not.toHaveBeenCalled();
    const result = await call(...save, "--confirm");
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).not.toContain(source);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(bundle);
    expect((await call(...save, "--confirm")).exitCode).not.toBe(0);

    let output = join(root, "my-example.zip");
    const offer = (...flags: string[]) =>
      runCli(
        [
          "plugin",
          "draft",
          ...save,
          "--file",
          output,
          "--workspace",
          "w-demo",
          "--community",
          "my-example",
          "--summary",
          "Example",
          "--attribution",
          "Team",
          "--confirm",
          ...flags,
        ],
        {},
      );
    expect((await offer()).exitCode).not.toBe(0);
    draft.mockResolvedValueOnce({ ...current, revision: 2 });
    expect((await offer("--license", "MIT")).exitCode).not.toBe(0);
    const prepared = await offer("--license", "MIT");
    expect(prepared.exitCode, prepared.stderr).toBe(0);
    const { unzipSync } = await import("fflate");
    const bytes = unzipSync(readFileSync(output));
    expect(Object.keys(bytes).sort()).toEqual(["catalog.entry.json", "plugins/my-example.ts"]);
    expect(new TextDecoder().decode(bytes["plugins/my-example.ts"])).toBe(source);
    expect(JSON.parse(new TextDecoder().decode(bytes["catalog.entry.json"]))).toEqual({
      "my-example": { summary: "Example", attribution: "Team", license: "MIT" },
    });
    expect((await offer("--license", "0BSD")).exitCode).not.toBe(0);
    const local = join(root, "catalog.json");
    output = join(root, "with-catalog.zip");
    const prepare = (...flags: string[]) => offer("--license", "MIT", "--catalog", local, ...flags);
    const previous = { summary: "Unrelated", license: "ISC", attribution: "Others" };
    writeFileSync(local, JSON.stringify({ "my-example": previous }));
    expect((await prepare()).exitCode).not.toBe(0);
    const original = JSON.stringify({ previous });
    writeFileSync(local, original);
    const merged = await prepare();
    expect(merged.exitCode, merged.stderr).toBe(0);
    expect(readFileSync(local, "utf8")).toBe(original);
    const archive = unzipSync(readFileSync(output));
    expect(Object.keys(archive).sort()).toEqual(["catalog.json", "plugins/my-example.ts"]);
    expect(JSON.parse(new TextDecoder().decode(archive["catalog.json"]))).toEqual({
      previous,
      "my-example": { summary: "Example", license: "MIT", attribution: "Team" },
    });
    const plugins = join(root, "plugins");
    output = join(root, "add.patch");
    expect((await offer("--license", "MIT")).exitCode).not.toBe(0);
    writeFileSync(local, JSON.stringify({ "my-example": previous }));
    expect((await prepare()).exitCode).not.toBe(0);
    writeFileSync(local, original);
    expect(existsSync(output)).toBe(false);
    const hostDraft = {
      ...current,
      actionPermissions: [
        { id: "tool", uses: ["host.full"] },
        { id: "read", uses: [] },
      ],
    };
    draft.mockResolvedValueOnce(hostDraft);
    const created = await prepare("--json");
    expect(created.exitCode, created.stderr).toBe(0);
    expect(JSON.parse(created.stdout).data).toMatchObject({
      systemAccess: { capability: "host.full", requiresTrust: true, actions: ["tool"] },
      contribution: { slug: "my-example", summary: "Example", license: "MIT", attribution: "Team" },
      changes: [
        { path: "catalog.json", kind: "modified" },
        { path: "plugins/my-example.ts", kind: "added" },
      ],
    });
    expect(created.stdout).not.toContain(source);
    expect(created.stdout).not.toContain(previous.attribution);
    expect(readFileSync(output, "utf8")).toContain(`+${source}\n`);
    expect(readFileSync(local, "utf8")).toBe(original);
    expect(existsSync(plugins)).toBe(false);
    expect((await prepare()).exitCode).not.toBe(0);
    output = join(root, "second.patch");
    draft.mockResolvedValueOnce(hostDraft);
    expect((await prepare()).stderr).toContain("host.full");
    const prior = join(plugins, "my-example");
    mkdirSync(prior, { recursive: true });
    output = join(root, "collision.patch");
    expect((await prepare()).exitCode).not.toBe(0);
    expect(existsSync(output)).toBe(false);
    const base = join(prior, "plugin.tsx");
    const module = join(prior, "旧 文件.ts");
    const next = join(plugins, "my-example.ts");
    writeFileSync(base, "export default 1;\r\n");
    writeFileSync(module, "\uFEFFexport const note = '你好';");
    writeFileSync(local, JSON.stringify({ "my-example": previous }));
    const patch = join(root, "edit.patch");
    const update = (...extras: string[]) =>
      runCli(
        [
          "plugin",
          "draft",
          ...save,
          "--confirm",
          "--community",
          "my-example",
          "--update",
          "--file",
          patch,
          "--catalog",
          local,
          "--json",
          ...extras,
        ],
        {},
      );
    expect((await update("--license", "MIT")).exitCode).not.toBe(0);
    writeFileSync(next, source);
    expect((await update()).exitCode).not.toBe(0);
    rmSync(next);
    expect(existsSync(patch)).toBe(false);
    const updated = await update();
    expect(updated.exitCode, updated.stderr).toBe(0);
    expect(updated.stdout).not.toContain(source);
    expect(JSON.parse(updated.stdout).data.contribution).toEqual({ slug: "my-example", ...previous });
    expect((await update()).exitCode).not.toBe(0);
    // Never inherit a caller's repository, index or clean filters.
    const config = join(root, "empty.gitconfig");
    writeFileSync(config, "");
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: root,
        stdio: "pipe",
        env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: "1" },
      });
    git("init", "-q");
    git("add", "plugins", "catalog.json");
    writeFileSync(base, "local edits");
    expect(() => git("apply", "--check", patch)).toThrow();
    writeFileSync(base, "export default 1;\r\n");
    git("apply", "--check", patch);
    git("apply", patch);
    expect(readFileSync(next, "utf8")).toBe(source);
    expect(existsSync(base)).toBe(false);
    expect(existsSync(module)).toBe(false);
    rmSync(patch);
    expect((await update()).exitCode).not.toBe(0);
    expect(existsSync(patch)).toBe(false);
    expect(command).not.toHaveBeenCalled();
    const take = ["import", "--confirm", "--command-id", "cli-import-1", "--digest", digest];
    const loaded = await call(...take);
    expect(loaded.exitCode, loaded.stderr).toBe(0);
    expect(command).toHaveBeenCalledWith(
      "plugin.draft.import",
      { workspaceId: "w-demo", handle: "ps-import", sourceDigest: digest },
      "cli-import-1",
    );
    writeFileSync(file, JSON.stringify(bundle).replace("value=123", "value=456"));
    expect((await call(...take)).exitCode).not.toBe(0);
    expect(prepareSource).toHaveBeenCalledTimes(1);
    expect(command).toHaveBeenCalledTimes(1);
  } finally {
    target.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
});

it("prepares published community patches without sending private data, importing or keeping source tickets", async () => {
  const root = mkdtempSync(join(tmpdir(), "plugin-published-"));
  const hash = async (value: string) => createHash("sha256").update(value).digest("hex");
  const bundle = await pluginSingleSource("private.ts", "export const local = 5;", hash);
  const prior = await pluginSingleSource("listed.tsx", "export const published = 4;", hash);
  const credit = { summary: "Public tool", attribution: "Original team", license: "MIT" };
  const entry = {
    ...credit,
    id: "listed",
    path: "listed.tsx",
    title: prior.title,
    files: 1,
    sourceDigest: prior.sourceDigest,
    bundleDigest: await hash(JSON.stringify(prior)),
  };
  const commit = "a".repeat(40);
  const page = {
    status: "current",
    catalog: JSON.stringify({ listed: credit }),
    registry: { revision: 8, commit, repositoryId: 1, ownerId: 2, entries: [entry] },
  };
  const ticket = { title: prior.title, files: 1, sourceDigest: prior.sourceDigest, handle: "ps-public" };
  const origin = {
    kind: "registry",
    path: entry.id,
    repository: pluginRepository,
    repositoryId: 1,
    ownerId: 2,
    commit,
    sourceDigest: prior.sourceDigest,
  };
  const session = new AbortController().signal;
  const capabilities = vi.fn().mockResolvedValue({ features: ["registry-contribution"] });
  const registry = vi.fn().mockResolvedValue(page);
  const prepareRegistry = vi.fn().mockResolvedValue({ bundle: prior, ticket, origin });
  const releaseSource = vi.fn().mockResolvedValue(true);
  const command = vi.fn();
  const plugins = {
    session,
    capabilities,
    registry,
    prepareRegistry,
    releaseSource,
    exportSource: vi.fn().mockResolvedValue(bundle),
    draft: vi.fn().mockResolvedValue({
      title: bundle.title,
      revision: 1,
      status: "ready",
      previewRevision: 1,
      previewDigest: await hash("preview"),
      sourceDigest: bundle.sourceDigest,
      files: bundle.files,
    }),
  };
  const target = vi.spyOn(connection, "resolveSingleTarget").mockResolvedValue({
    label: "test",
    local: true,
    agentMode: false,
    client: { plugins, command } as unknown as connection.TargetConnection["client"],
    close: vi.fn(),
  });
  try {
    const save = (name: string, ...args: string[]) =>
      runCli(
        [
          "plugin",
          "draft",
          "export",
          "pd-secret",
          "--revision",
          "1",
          "--published",
          "--file",
          join(root, name),
          "--confirm",
          "--json",
          ...args,
        ],
        {},
      );
    const add = [
      "--community",
      "unlisted",
      "--summary",
      "Unpublished",
      "--attribution",
      "New author",
      "--license",
      "MIT",
    ];
    const update = ["--community", "listed", "--update"];
    expect((await save("bad.patch")).exitCode).not.toBe(0);
    expect((await save("bad.zip", ...add)).exitCode).not.toBe(0);
    expect((await save("bad.patch", ...update, "--catalog", "catalog.json")).exitCode).not.toBe(0);
    expect(plugins.exportSource).not.toHaveBeenCalled();
    capabilities.mockResolvedValueOnce({ features: [] });
    expect((await save("bad.patch", ...add)).stdout).toContain("--catalog");
    expect(registry).not.toHaveBeenCalled();
    registry.mockResolvedValueOnce({ ...page, status: "cached" });
    expect((await save("bad.patch", ...update)).stdout).toContain("--catalog");
    expect((await save("bad.patch", "--community", "unknown", "--update")).exitCode).not.toBe(0);
    const added = await save("new.patch", ...add);
    expect(added.exitCode, added.stdout).toBe(0);
    expect(JSON.parse(added.stdout).data.baseCommit).toBe(commit);
    expect(readFileSync(join(root, "new.patch"), "utf8")).toContain("plugins/unlisted.ts");
    const current = await plugins.draft();
    plugins.draft.mockResolvedValueOnce(current).mockResolvedValueOnce({ ...current, revision: 2 });
    expect((await save("stale.patch", ...add)).exitCode).not.toBe(0);
    expect(existsSync(join(root, "stale.patch"))).toBe(false);
    expect(prepareRegistry).not.toHaveBeenCalled();
    prepareRegistry.mockResolvedValueOnce({ bundle: prior, ticket, origin: { ...origin, commit: "b".repeat(40) } });
    expect((await save("bad.patch", ...update)).stdout).toContain("--catalog");
    expect(existsSync(join(root, "bad.patch"))).toBe(false);
    expect(releaseSource).toHaveBeenCalledWith(PLUGIN_HOME, ticket, session);
    const edited = await save("edit.patch", ...update);
    expect(edited.exitCode, edited.stdout).toBe(0);
    expect(JSON.parse(edited.stdout).data).toMatchObject({
      baseCommit: commit,
      contribution: { slug: "listed", ...credit },
    });
    expect(readFileSync(join(root, "edit.patch"), "utf8")).not.toContain("catalog.json");
    expect(releaseSource).toHaveBeenCalledTimes(2);
    for (const call of registry.mock.calls) expect(call).toEqual([PLUGIN_HOME, "contribution"]);
    for (const call of prepareRegistry.mock.calls)
      expect(call).toEqual([PLUGIN_HOME, { revision: 8, id: "listed", bundleDigest: entry.bundleDigest }, session]);
    expect(command).not.toHaveBeenCalled();
  } finally {
    target.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
});

it("uploads source by scoped digest and binds the requested revision and original command ID", async () => {
  const root = mkdtempSync(join(tmpdir(), "plugin-cli-"));
  const file = join(root, "ranking.ts");
  writeFileSync(file, "export const portable = 1");
  const blobId = "2".repeat(64);
  const upload = vi.fn().mockResolvedValue({ blobId });
  const command = vi.fn().mockResolvedValue({
    status: "accepted",
    commandId: "cli-draft-01",
    result: { revision: "4" },
    error: null,
    at: 1,
  });
  const close = vi.fn();
  const editingBase = vi.fn().mockResolvedValue({ revision: 4, files: [] });
  const target = vi.spyOn(connection, "resolveSingleTarget").mockResolvedValue({
    label: "test",
    local: true,
    agentMode: false,
    client: { plugins: { upload, editingBase }, command } as unknown as connection.TargetConnection["client"],
    close,
  });
  try {
    const result = await runCli(
      [
        "plugin",
        "draft",
        "checkpoint",
        "pd-demo",
        "--workspace",
        "w-demo",
        "--base-revision",
        "3",
        "--file",
        file,
        "--command-id",
        "cli-draft-01",
        "--json",
      ],
      {},
    );
    expect(result.exitCode, result.stderr).toBe(0);
    expect(upload).toHaveBeenCalledWith("w-demo", "pd-demo", "export const portable = 1");
    expect(command).toHaveBeenCalledWith(
      "plugin.draft.checkpoint",
      {
        workspaceId: "w-demo",
        draftId: "pd-demo",
        baseRevision: 3,
        files: [{ path: "ranking.ts", blobId }],
        deletes: [],
      },
      "cli-draft-01",
    );
    expect(close).toHaveBeenCalledOnce();
    const changeEntry = (entry: string) =>
      runCli(
        [
          "plugin",
          "draft",
          "checkpoint",
          "pd-demo",
          "--workspace",
          "w-demo",
          "--base-revision",
          "4",
          "--entry",
          entry,
          "--json",
        ],
        {},
      );
    expect((await changeEntry("script")).exitCode).not.toBe(0);
    expect(command).toHaveBeenCalledTimes(1);
    expect(upload).toHaveBeenCalledOnce();
    const missing = await runCli(
      [
        "plugin",
        "draft",
        "checkpoint",
        "pd-demo",
        "--workspace",
        "w-demo",
        "--base-revision",
        "4",
        "--file",
        join(root, "missing.ts"),
        "--json",
      ],
      {},
    );
    expect(JSON.parse(missing.stdout).error.code).toBe("invalid_source");
    expect(upload).toHaveBeenCalledOnce();
    const nested = await runCli(
      [
        "plugin",
        "draft",
        "checkpoint",
        "pd-demo",
        "--workspace",
        "w-demo",
        "--base-revision",
        "4",
        "--file",
        file,
        "--path",
        "src/ranking.ts",
        "--json",
      ],
      {},
    );
    expect(nested.exitCode).toBe(0);
    expect(command.mock.calls.at(-1)?.[1].files).toEqual([{ path: "src/ranking.ts", blobId }]);
  } finally {
    target.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
});

it("requires local turn hook support, exact review, bounded inputs and a separate confirmation", async () => {
  const digest = "a".repeat(64);
  const command = vi.fn().mockResolvedValue({
    status: "accepted",
    commandId: "hook-approval",
    result: { authorizationId: "pauto-hook" },
    error: null,
    at: 1,
  });
  const request = {
    agentId: "a-one",
    hookId: "lib-one",
    actionId: "count",
    installationId: "pd-one",
    input: { staged: true },
    maxRuns: 2,
    hours: 1,
  };
  const plugins = {
    capabilities: vi.fn().mockResolvedValue({ features: ["turn-end-v1"] }),
    turnHooks: vi.fn().mockResolvedValue([]),
    reviewTurnHook: vi.fn().mockResolvedValue({
      ...request,
      handle: "phook-one",
      requestDigest: digest,
      digest: "b".repeat(64),
      executor: "pi",
      hookRevision: 1,
      entryRevision: 2,
      title: "Review",
      entry: "builtin",
      origin: "private",
      generation: 1,
      expiresAt: 3600000,
      confirmBefore: 120000,
      workspaceId: "w-one",
    }),
  };
  const target = vi.spyOn(connection, "resolveSingleTarget").mockResolvedValue({
    local: true,
    agentMode: false,
    label: "test",
    close: vi.fn(),
    client: { plugins, command } as unknown as connection.TargetConnection["client"],
  });
  try {
    const call = (...args: string[]) =>
      runCli(["plugin", "hook", ...args, "--workspace", "w-one"], { RAMULUS_LOCALE: "zh-CN" });
    expect((await call("list")).stdout).toContain("暂无");
    const args = [
      "review",
      "a-one",
      "pd-one",
      "count",
      "--input",
      '{"staged":true}',
      "--hook",
      "lib-one",
      "--hours",
      "1",
    ];
    expect((await call(...args, "--runs", "25")).exitCode).toBe(2);
    const text = (await call(...args, "--runs", "2")).stdout;
    expect(text).toContain("本机交互回合");
    expect(text).toContain("lib-one");
    expect(text).toContain(`plugin hook approve phook-one --digest ${digest}`);
    expect(plugins.reviewTurnHook).toHaveBeenCalledExactlyOnceWith("w-one", request);
    expect((await call("approve", "phook-one", "--digest", digest)).exitCode).toBe(2);
    expect(command).not.toHaveBeenCalled();
    expect((await call("approve", "phook-one", "--digest", digest, "--confirm")).exitCode).toBe(0);
    expect(command).toHaveBeenCalledWith(
      "plugin.hook.approve",
      { workspaceId: "w-one", handle: "phook-one", requestDigest: digest },
      undefined,
    );
    expect((await call("revoke", "pauto-hook")).exitCode).toBe(0);
    expect(command).toHaveBeenCalledWith(
      "plugin.hook.revoke",
      { workspaceId: "w-one", authorizationId: "pauto-hook" },
      undefined,
    );
    plugins.capabilities.mockResolvedValue({ features: ["schedule-success-v1"] });
    expect((await call("list")).exitCode).not.toBe(0);
    expect(plugins.turnHooks).toHaveBeenCalledTimes(1);
    expect(
      (await runCli(["plugin", "hook", "review", "--help", "--full"], { RAMULUS_LOCALE: "zh-CN" })).stdout,
    ).toContain("只读动作");
  } finally {
    target.mockRestore();
  }
});

it("keeps scheduled action reviews separate from confirmation and revocation", async () => {
  const digest = "c".repeat(64);
  const command = vi.fn().mockResolvedValue({
    status: "accepted",
    commandId: "plan-approval",
    result: { authorizationId: "pauto-test" },
    error: null,
    at: 1,
  });
  const review = {
    handle: "pplan-test",
    requestDigest: digest,
    scheduleTitle: "Report",
    scheduleId: "s-demo",
    scheduleRevision: 2,
    timeZone: "UTC",
    cadence: { kind: "hourly", minute: 3 },
    missedPolicy: "skip",
    installationId: "builtin-changes-ranking",
    generation: 3,
    actionId: "count",
    input: { staged: true },
    title: "Counter",
    entry: "builtin",
    origin: "builtin",
    workspaceId: "w-demo",
    digest: "b".repeat(64),
    maxRuns: 3,
    expiresAt: 18000000,
    confirmBefore: 120000,
  };
  const plugins = {
    capabilities: vi.fn().mockResolvedValue({ features: ["schedule-success-v1"] }),
    reviewAutomation: vi.fn().mockResolvedValue(review),
    automations: vi.fn().mockResolvedValue([]),
  };
  const target = vi.spyOn(connection, "resolveSingleTarget").mockResolvedValue({
    label: "test",
    local: true,
    agentMode: false,
    client: { command, plugins } as unknown as connection.TargetConnection["client"],
    close: vi.fn(),
  });
  try {
    const call = (...args: string[]) =>
      runCli(["plugin", "automation", ...args, "--workspace", "w-demo"], { RAMULUS_LOCALE: "zh-CN" });
    expect((await call("list")).stdout).toContain("暂无");
    const args = ["review", "s-demo", "builtin-changes-ranking", "count", "--input", '{"staged":true}', "--hours", "4"];
    expect((await call(...args, "--runs", "25")).exitCode).toBe(2);
    expect(plugins.reviewAutomation).not.toHaveBeenCalled();
    const text = (await call(...args, "--runs", "3")).stdout;
    expect(text).toContain("Host 重启后暂停");
    expect(text).toContain(`approve pplan-test --digest ${digest}`);
    expect((await call("approve", "pplan-test", "--digest", digest)).exitCode).toBe(2);
    expect(command).not.toHaveBeenCalled();
    expect((await call("approve", "pplan-test", "--digest", digest, "--confirm")).exitCode).toBe(0);
    expect(command).toHaveBeenCalledWith(
      "plugin.automation.approve",
      { workspaceId: "w-demo", handle: "pplan-test", requestDigest: digest },
      undefined,
    );
    expect((await call("revoke", "pauto-test")).exitCode).toBe(0);
    expect(command).toHaveBeenCalledWith(
      "plugin.automation.revoke",
      { workspaceId: "w-demo", authorizationId: "pauto-test" },
      undefined,
    );
    plugins.capabilities.mockResolvedValue({ features: [] });
    expect((await call("list")).exitCode).not.toBe(0);
    expect(plugins.automations).toHaveBeenCalledTimes(1);
    expect(
      (await runCli(["plugin", "automation", "review", "--help", "--full"], { RAMULUS_LOCALE: "zh-CN" })).stdout,
    ).toContain("只读动作");
  } finally {
    target.mockRestore();
  }
});

it("discovers Host entries and selects one synthetic action with validated JSON", async () => {
  const command = vi.fn().mockResolvedValue({
    status: "accepted",
    commandId: "plugin-cli-sample",
    result: { runId: "r" },
    at: 1,
    error: null,
  });
  const capabilities = vi.fn().mockResolvedValue({ entries: ["builtin"] });
  const target = vi.spyOn(connection, "resolveSingleTarget").mockResolvedValue({
    label: "test",
    local: true,
    agentMode: true,
    client: { plugins: { capabilities }, command } as unknown as connection.TargetConnection["client"],
    close: vi.fn(),
  });
  try {
    const support = await runCli(["plugin", "capabilities", "--json"], {});
    expect(support.exitCode).toBe(0);
    expect(JSON.parse(support.stdout).data).toEqual({ entries: ["builtin"] });
    const args = [
      "plugin",
      "preview",
      "pd-test",
      "--revision",
      "2",
      "--sample",
      "--workspace",
      "w-test",
      "--action",
      "count",
      "--json",
    ];
    const sample = await runCli([...args, "--input", '{"staged":true}'], {});
    expect(sample.exitCode, sample.stderr).toBe(0);
    expect(command).toHaveBeenCalledWith(
      "plugin.preview.start",
      {
        workspaceId: "w-test",
        draftId: "pd-test",
        mode: "sample",
        revision: 2,
        actionId: "count",
        input: { staged: true },
      },
      undefined,
    );
    expect((await runCli([...args, "--action", "open"], {})).exitCode).not.toBe(0);
    expect((await runCli([...args, "--input", '{"staged":true,"staged":false}'], {})).exitCode).not.toBe(0);
    expect(command).toHaveBeenCalledTimes(1);
  } finally {
    target.mockRestore();
  }
});

it("keeps a successful text preview with one operator command", async () => {
  const command = vi.fn().mockResolvedValue({
    status: "accepted",
    commandId: "keep-command",
    result: { installationId: "pd-demo", generation: "1" },
    error: null,
    at: 1,
  });
  const target = vi.spyOn(connection, "resolveSingleTarget").mockResolvedValue({
    label: "test",
    local: true,
    agentMode: false,
    client: { plugins: {}, command } as unknown as connection.TargetConnection["client"],
    close: vi.fn(),
  });
  try {
    const result = await runCli(
      [
        "plugin",
        "keep",
        "pd-demo",
        "--revision",
        "1",
        "--digest",
        "a".repeat(64),
        "--action",
        "dedupe",
        "--run",
        "prun-demo",
        "--confirm",
        "--workspace",
        "w-demo",
        "--json",
      ],
      {},
    );
    expect(result.exitCode, result.stderr).toBe(0);
    expect(command).toHaveBeenCalledWith(
      "plugin.keep",
      {
        workspaceId: "w-demo",
        draftId: "pd-demo",
        revision: 1,
        digest: "a".repeat(64),
        actionId: "dedupe",
        runId: "prun-demo",
      },
      undefined,
    );
    expect(JSON.parse(result.stdout).data).toEqual({ installationId: "pd-demo", generation: "1" });
  } finally {
    target.mockRestore();
  }
});

it("installs a reviewed draft through proposal, prepare and activate without leaking source", async () => {
  const digest = "b".repeat(64);
  const command = vi.fn().mockImplementation(async (type: string) => {
    if (type === "plugin.propose")
      return {
        status: "accepted",
        commandId: "proposal-command",
        result: { proposalId: "pp-demo" },
        error: null,
        at: 1,
      };
    if (type === "plugin.prepare")
      return {
        status: "accepted",
        commandId: "prepare-command",
        result: { operationId: "pop-demo" },
        error: null,
        at: 2,
      };
    return {
      status: "accepted",
      commandId: "activate-command",
      result: { installationId: "pd-demo", generation: "1" },
      error: null,
      at: 3,
    };
  });
  const proposal = vi.fn().mockResolvedValue({
    workspaceId: "w-demo",
    draftId: "pd-demo",
    revision: 2,
    digest,
    requestedActions: ["dedupe"],
    expectedGeneration: 0,
  });
  const target = vi.spyOn(connection, "resolveSingleTarget").mockResolvedValue({
    label: "test",
    local: true,
    agentMode: false,
    client: { plugins: { proposal }, command } as unknown as connection.TargetConnection["client"],
    close: vi.fn(),
  });
  try {
    const result = await runCli(
      [
        "plugin",
        "install",
        "pd-demo",
        "--revision",
        "2",
        "--digest",
        digest,
        "--action",
        "dedupe",
        "--retained-data",
        "discard",
        "--confirm",
        "--workspace",
        "w-demo",
        "--json",
      ],
      {},
    );
    expect(result.exitCode, result.stderr).toBe(0);
    expect(proposal).toHaveBeenCalledWith("w-demo", "pp-demo");
    expect(command.mock.calls.map(([type]) => type)).toEqual(["plugin.propose", "plugin.prepare", "plugin.activate"]);
    expect(command.mock.calls[1]?.[1]).toMatchObject({
      workspaceId: "w-demo",
      proposalId: "pp-demo",
      expectedGeneration: 0,
      digest,
      retainedData: "discard",
    });
    expect(JSON.parse(result.stdout).data).toMatchObject({
      installationId: "pd-demo",
      generation: "1",
      proposalId: "pp-demo",
      operationId: "pop-demo",
    });
    expect(result.stdout).not.toContain("source");
    const install = [
      "plugin",
      "install",
      "pd-demo",
      "--revision",
      "2",
      "--digest",
      digest,
      "--action",
      "dedupe",
      "--confirm",
      "--workspace",
      "w-demo",
      "--host",
      "local",
    ];
    const reviewed = await proposal();
    for (const extra of [{ systemReview: {} }, { stateChange: {} }, { stateKeys: {} }, { stateConflict: true }]) {
      command.mockClear();
      proposal.mockResolvedValueOnce({ ...reviewed, ...extra });
      const blocked = await runCli(install, { RAMULUS_LOCALE: "zh-CN" });
      expect(blocked.exitCode).toBe(5);
      expect(blocked.stderr).toContain("工作台");
      expect(command.mock.calls.map(([type]) => type)).toEqual(["plugin.propose"]);
    }
    command.mockClear();
    command.mockResolvedValueOnce({ status: "accepted", commandId: "c-propose", result: { proposalId: "pp-demo" } });
    command.mockResolvedValueOnce({ status: "accepted", commandId: "c-prepare", result: { operationId: "pop-demo" } });
    command.mockRejectedValueOnce(new CommandOutcomeUnknownError("c-activate", Error("offline")));
    const lost = await runCli([...install, "--json"], { RAMULUS_STANDALONE_CLI: "1", RAMULUS_HOST_PORT: "15321" });
    expect(lost.exitCode).toBe(6);
    expect(JSON.parse(lost.stdout).error.hint).toBe(
      "node start.mjs --port 15321 cli --host local receipt get c-activate --json",
    );
  } finally {
    target.mockRestore();
  }
});
