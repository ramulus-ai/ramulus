import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
      "plugin service reconcile",
      "plugin host trust",
      "library plugin list",
    ]),
  );
}, 20000);

it("keeps Agent calls on the pinned Host and stops operator commands before target resolution", async () => {
  const env = { RAMULUS_AGENT_TOKEN: "t".repeat(48), RAMULUS_WORKSPACE_ID: "w-demo" };
  for (const flags of [["--host", "peer"], ["--hosts", "local,peer"], ["--all-hosts"]]) {
    const response = await runCli(["plugin", "invoke", "demo", "open", "--generation", "1", ...flags, "--json"], env);
    expect(response.exitCode).toBe(3);
    expect(JSON.parse(response.stdout).error.code).toBe("agent_mode_pinned");
  }
  const digest = "a".repeat(64);
  const restricted = {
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
    "service reconcile": ["pd-demo", "serve", "--generation", "2", "--confirm"],
    "host trust": ["pd-demo", "revision", "--confirm"],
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

it("trusts and revokes a native Host plugin from the operator CLI using the current binding", async () => {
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
    const trusted = await runCli(
      [
        "plugin",
        "host",
        "trust",
        "pd-host",
        "revision",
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
    expect(JSON.parse(trusted.stdout).data).toMatchObject({ trusted: true, agents: ["a-agent"] });
    expect(command).toHaveBeenCalledWith(
      "plugin.host.trust",
      {
        workspaceId: "w-demo",
        installationId: "pd-host",
        expectedGeneration: 2,
        digest: "d".repeat(64),
        binding: "b".repeat(64),
        trusted: true,
        agents: ["a-agent"],
      },
      undefined,
    );
    const revoked = await runCli(
      ["plugin", "host", "trust", "pd-host", "revision", "--revoke", "--confirm", "--workspace", "w-demo", "--json"],
      {},
    );
    expect(revoked.exitCode, revoked.stderr).toBe(0);
    expect(JSON.parse(revoked.stdout).data).toMatchObject({ trusted: false, agents: [] });
    expect(command).toHaveBeenLastCalledWith(
      "plugin.host.trust",
      expect.objectContaining({ trusted: false, agents: [] }),
      undefined,
    );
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
it("requires confirmation for bundle transfer and never overwrites an export or uploads a changed revision", async () => {
  const root = mkdtempSync(join(tmpdir(), "plugin-cli-"));
  const file = join(root, "source.json");
  const sha = (value: string) => createHash("sha256").update(value).digest("hex");
  const source = "export const value=123";
  const files = [{ path: "plugin.ts", blobId: sha(source), source }];
  const digest = sha(JSON.stringify([["plugin.ts", sha(source)]]));
  const bundle = { format: "ramulus.plugin.source.v1", title: "Test", sourceDigest: digest, files };
  const exportSource = vi.fn().mockResolvedValue(bundle);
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
    client: { plugins: { exportSource, prepareSource }, command } as unknown as connection.TargetConnection["client"],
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
  } finally {
    target.mockRestore();
  }
});
