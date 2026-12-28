import { expect, it } from "vitest";
import { z } from "zod";
import {
  acceptsPluginValue,
  compatiblePlugin,
  decodePluginJson,
  LibraryPluginEntry,
  type PluginAdmission,
  PluginAutomationRequest,
  PluginContract,
  PluginDraft,
  PluginDraftIndex,
  PluginDraftProgress,
  PluginFrame,
  PluginInput,
  PluginManifest,
  PluginPath,
  PluginProgress,
  type PluginRun,
  PluginSelectionRequest,
  PluginSupport,
  PluginTurnHookRequest,
  PluginValueSchema,
  pluginRuntimePolicy,
  pluginSampleChanges,
  rankChanges,
  resolvePluginInput,
  selectPluginEntry,
  stagedTestPaths,
  storePluginCommand,
  storePluginSupport,
  storeRanking,
  storeRankingRun,
  validTestTarget,
} from "../index.ts";

it("rejects automatic delivery outside a separately approved local subscription", () => {
  const target = {
    scheduleId: "s-review",
    installationId: "builtin-changes-ranking",
    actionId: "count",
    input: { staged: true },
    hours: 1,
    maxRuns: 1,
  };
  expect(PluginAutomationRequest.parse(target)).toEqual(target);
  for (const overrides of [
    { hours: 0 },
    { maxRuns: 25 },
    { input: { endpoint: "https://example.invalid" } },
    { trigger: "manual" },
    { authority: "local-operator" },
  ])
    expect(PluginAutomationRequest.safeParse({ ...target, ...overrides }).success).toBe(false);
  const hook = {
    agentId: "a-source",
    installationId: target.installationId,
    actionId: target.actionId,
    input: {},
    hours: 2,
    maxRuns: 3,
  };
  expect(PluginTurnHookRequest.parse(hook)).toEqual(hook);
  expect(PluginTurnHookRequest.parse({ ...hook, hookId: "lib-one" }).hookId).toBe("lib-one");
  for (const extra of [
    { command: "echo" },
    { scheduleId: "s-one" },
    { input: { prompt: "free text" } },
    { maxRuns: 25 },
  ])
    expect(PluginTurnHookRequest.safeParse({ ...hook, ...extra }).success).toBe(false);
  for (const type of [
    "plugin.automation.approve",
    "plugin.automation.revoke",
    "plugin.hook.approve",
    "plugin.hook.revoke",
  ])
    expect(storePluginCommand(type, {})).toBe(false);
  expect(
    storePluginSupport({
      protocol: 1,
      hostApi: 1,
      sdkMajor: 1,
      sdkMinor: 2,
      views: [1],
      entries: ["builtin"],
      capabilities: ["workspace.changes.read"],
      features: ["schedule-success-v1", "turn-end-v1"],
    }).features,
  ).toEqual([]);
});

const contract = PluginContract.parse({
  sdkMajor: 1,
  minSdkMinor: 1,
  hostApi: 1,
  viewMajor: 1,
  stateVersion: 1,
  features: ["toggle"],
});
const host = PluginSupport.parse({
  protocol: 1,
  sdkMajor: 1,
  sdkMinor: 1,
  hostApi: 1,
  views: [1],
  features: ["toggle"],
  entries: ["builtin", "script"],
  capabilities: ["workspace.changes.read"],
});
const empty = { kind: "object", properties: {} };
const action = {
  id: "open",
  input: empty,
  output: empty,
  uses: host.capabilities,
  optionalUses: [],
  effects: ["read"],
  slots: ["workspace.panel"],
  entries: [
    {
      id: "custom",
      kind: "script",
      path: "src.js",
      export: "default",
      requires: host.capabilities,
    },
  ],
  examples: [{ input: {}, output: {} }],
};
const manifest = PluginManifest.parse({
  publisherId: "author",
  pluginId: "ranking",
  version: "1.0.0",
  title: "Ranking",
  format: 1,
  license: "MIT",
  contract,
  actions: [action],
  uses: host.capabilities,
  files: ["src.js", "plan.json"].map((path) => ({
    path,
    bytes: 10,
    sha256: "1".repeat(64),
    mediaType: path.endsWith(".js") ? "text/javascript" : "application/json",
  })),
  fixtures: [],
  locales: [],
});
const policy: PluginAdmission = {
  distribution: "desktop",
  revoked: false,
  denied: new Set(),
  approved: new Set(["custom"]),
  granted: new Set(host.capabilities),
};

it("binds a staged project test to explicit same-directory JS and TS modules", () => {
  expect(stagedTestPaths("src/a.js")).toEqual(["src/a.test.js", "src/a.spec.js", "src/a.test.ts", "src/a.spec.ts"]);
  for (const name of ["../work.ts", "src/one.d.ts", "a.spec.js", "a.test.ts", "a.tsx"])
    expect(stagedTestPaths(name)).toEqual([]);
  const target = { test: "src/a.spec.ts", helpers: ["src/b.js", "src/c.ts"] };
  expect(validTestTarget("src/a.js", target)).toBe(true);
  for (const helpers of [
    ["src/a.js"],
    ["src/b.ts", "src/B.ts"],
    ["src/a.spec.ts"],
    ["b.ts"],
    ["src/other/b.ts"],
    ["src/.env.ts"],
    ["src/1.ts", "src/2.ts", "src/3.ts", "src/4.ts", "src/5.ts"],
  ])
    expect(validTestTarget("src/a.js", { ...target, helpers })).toBe(false);
  expect(validTestTarget("src/a.js", { ...target, test: "src/b.spec.ts" })).toBe(false);
});

it("keeps a multi-file selection anchored to its primary path", () => {
  const base = {
    installationId: "install-one",
    actionId: "review",
    generation: 1,
    input: {},
    path: "src/main.ts",
  };
  expect(PluginSelectionRequest.parse({ ...base, paths: ["src/main.ts", "src/helper.ts"] }).paths).toEqual([
    "src/main.ts",
    "src/helper.ts",
  ]);
  expect(PluginSelectionRequest.safeParse({ ...base, paths: ["src/helper.ts"] }).success).toBe(false);
  expect(PluginSelectionRequest.safeParse({ ...base, paths: ["src/main.ts", "src/main.ts"] }).success).toBe(false);
});

it("decodes legacy bundles independently and negotiates optional support", () => {
  const record = {
    name: "old",
    title: "Old",
    format: "claude",
    description: "",
    version: null,
    source: "old",
    installedAt: 1,
    updatedAt: 1,
    dirPath: "bundle",
    entryIds: [],
    counts: { skills: 0, mcp: 0, hooks: 0, profiles: 0, instructions: 0 },
  };
  expect(LibraryPluginEntry.parse(record)).toMatchObject(record);
  expect(compatiblePlugin(contract, null, host)).toBe(false);
  expect(compatiblePlugin(contract, host, null)).toBe(false);
  expect(compatiblePlugin(contract, host, host)).toBe(true);
  expect(compatiblePlugin({ ...contract, stateVersion: 2 }, host, host)).toBe(false);
  for (const overrides of [{ sdkMinor: 0 }, { sdkMajor: 2 }, { features: [] }, { views: [2] }, { hostApi: 2 }]) {
    expect(compatiblePlugin(contract, { ...host, ...overrides }, host)).toBe(false);
    expect(compatiblePlugin(contract, host, { ...host, ...overrides })).toBe(false);
  }
});

it("rejects unknown fields, unlisted files, undeclared effects, ambiguous names and multiple entries", () => {
  const invalid = [
    { ...manifest, extra: true },
    { ...manifest, uses: [] },
    { ...manifest, files: [] },
    ...["MANIFEST.JSON", "manifest.json/file", "SRC.JS/extra"].map((path) => ({
      ...manifest,
      files: [...manifest.files, { ...manifest.files[0], path }],
    })),
    { ...manifest, version: "01.0.0" },
    { ...manifest, files: [...manifest.files, { ...manifest.files[0], path: "SRC.js" }] },
    ...[
      { effects: [] },
      { uses: ["unknown"] },
      { examples: [{ input: { extra: "bad" }, output: {} }] },
      { entries: [action.entries[0], { ...action.entries[0], id: "other" }] },
      { entries: [{ ...action.entries[0], fallback: "missing" }] },
      { entries: [{ kind: "builtin", id: "changes-ranking", requires: host.capabilities }] },
    ].map((change) => ({ ...manifest, actions: [{ ...action, ...change }] })),
  ];
  for (const data of invalid) expect(PluginManifest.safeParse(data).success).toBe(false);
  expect(decodePluginJson(JSON.stringify(manifest), PluginManifest)).toEqual(manifest);
  for (const path of ["../x", "/absolute", "a\\b", "C:/a", "a//b", "a/./b", "a."])
    expect(PluginPath.safeParse(path).success).toBe(false);
  for (const source of ['{"a":1,"\\u0061":2}', '{"nested":{"prototype":true}}', '{"__proto__":1}', "[1e999]"]) {
    expect(() => decodePluginJson(source, z.unknown())).toThrow();
  }
});

it("restricts entries by channel, explicit refusal, declared features and live grants", () => {
  const select = (extra: Partial<PluginAdmission>) =>
    selectPluginEntry(manifest, "open", host, host, { ...policy, ...extra });
  for (const distribution of ["desktop", "cli", "web"] as const)
    expect(select({ distribution })).toMatchObject({ status: "ready", entry: { kind: "script" } });
  for (const distribution of ["app-store", "testflight", "play", "apk", "microsoft-store"] as const)
    expect(select({ distribution }).status).toBe("unsupported_channel");
  expect(select({ distribution: "unknown" }).status).toBe("unsupported_channel");
  expect(select({ distribution: "mac-store" }).status).toBe("unsupported_channel");
  expect(select({ distribution: "play", approved: new Set(["custom"]) }).status).toBe("unsupported_channel");
  expect(select({ granted: new Set() }).status).toBe("awaitingConsent");
  expect(select({ denied: new Set(host.capabilities) }).status).toBe("permission_denied");
  expect(select({ revoked: true }).status).toBe("revoked");
});

it("rejects a grant change without substituting an entry", () => {
  expect(selectPluginEntry(manifest, "open", host, { ...host, entries: ["builtin"] }, policy).status).toBe(
    "unsupported_channel",
  );
  expect(selectPluginEntry(manifest, "open", { ...host, entries: ["builtin"] }, host, policy).status).toBe(
    "isolation_unavailable",
  );
  expect(selectPluginEntry(manifest, "open", host, host, { ...policy, approved: new Set() }).status).toBe(
    "unsupported_channel",
  );
});

it("keeps deployed channels within independently compiled feature and effect lists", () => {
  for (const channel of [
    "unknown",
    "app-store",
    "play",
    "apk",
    "testflight",
    "mac-store",
    "microsoft-store",
  ] as const) {
    const policy = pluginRuntimePolicy(channel);
    expect(policy).toEqual({
      distributionId: channel,
      policyVersion: 1,
      compiledFeatures: ["builtin"],
      capabilities: ["workspace.changes.read"],
    });
    expect(Object.isFrozen(policy.compiledFeatures)).toBe(true);
  }
  for (const channel of ["web", "cli", "desktop"] as const) {
    const policy = pluginRuntimePolicy(channel);
    expect(policy.compiledFeatures).toContain("private-script");
    expect(policy.capabilities).toContain("model.request");
    expect(policy.capabilities).toContain("agent.delegate");
    for (const cap of ["tool.invoke", "connector.call"] as const)
      expect(policy.capabilities.includes(cap)).toBe(channel !== "web");
    expect(policy.capabilities).not.toContain("network.request");
    expect(policy.capabilities).not.toContain("computer.window");
  }
});

it("enforces bounded input and output schemas", () => {
  const schema = PluginValueSchema.parse({
    kind: "object",
    properties: {
      n: { kind: "integer", min: 0, max: 5 },
      tag: { kind: "optional", inner: { kind: "string", maxBytes: 2 } },
      list: { kind: "array", maxItems: 2, items: { kind: "nullable", inner: { kind: "boolean" } } },
    },
  });
  const value = { n: 2, list: [null, false] };
  expect(acceptsPluginValue(schema, value)).toBe(true);
  for (const item of [
    { n: -1 },
    { n: 0.4 },
    { list: [1] },
    { list: [true, false, true] },
    { tag: "🌱" },
    { other: true },
  ]) {
    expect(acceptsPluginValue(schema, { ...value, ...item })).toBe(false);
  }
  const nested = Array.from({ length: 9 }).reduce<unknown>((inner) => ({ kind: "array", items: inner }), empty);
  expect(PluginValueSchema.safeParse(nested).success).toBe(false);
});

it("ranks current changes and caps results with an exact count of omitted files", () => {
  expect(rankChanges(pluginSampleChanges).rows.map((row) => row.lines)).toEqual([29, 14]);
  expect(rankChanges(pluginSampleChanges, true).rows.map((row) => row.lines)).toEqual([36, 29, 14, 7]);
  expect(rankChanges(Array(102).fill(pluginSampleChanges[0]))).toMatchObject({ truncated: 2 });
  const file = pluginSampleChanges[0]!;
  const changed = rankChanges([file, { ...file, area: "unstaged" }, { ...file, additions: null }]);
  expect(changed).toMatchObject({ rows: [{ area: "staged" }, { area: "unstaged" }], missing: 1 });
  expect(rankChanges([])).toMatchObject({ rows: [] });
  expect(() => rankChanges(Array(1001).fill(file))).toThrow("quota_exceeded");
});

it("checks frame size, event identity, input shape and real progress counts", () => {
  const identity = { instance: "one", generation: 4, revision: 6 };
  const toggle = { kind: "toggle", key: "test", event: "e1", label: "Test", checked: false };
  const root = { kind: "panel", title: "Review", key: "parent", children: [toggle] };
  const frame = PluginFrame.parse({ ...identity, protocol: 1, root });
  const input = PluginInput.parse({ ...identity, commandId: "c-4", event: "e1", value: true });
  expect(resolvePluginInput(frame, input)).toEqual(toggle);
  for (const other of [{ revision: 5 }, { generation: 3 }, { instance: "two" }, { event: "e2" }, { value: "true" }]) {
    expect(resolvePluginInput(frame, { ...input, ...other })).toBeNull();
  }
  for (const children of [
    [toggle, toggle],
    [{ ...toggle, href: "bad" }],
    [{ ...toggle, kind: "unknown" }],
    Array.from({ length: 512 }, (_, i) => ({ kind: "text", text: "abc", key: String(i) })),
  ]) {
    expect(PluginFrame.safeParse({ ...frame, root: { ...root, children } }).success).toBe(false);
  }
  const progress = { type: "plugin.progress", runId: "r", ordinal: 2, phase: "building" };
  expect(PluginProgress.safeParse(progress).success).toBe(true);
  expect(PluginProgress.safeParse({ ...progress, completed: 5, total: 3 }).success).toBe(false);
  expect(PluginDraftProgress.parse({ phase: "building", ordinal: 4, completed: 2, total: 3 })).toEqual({
    phase: "building",
    ordinal: 4,
    completed: 2,
    total: 3,
  });
  const draft = {
    draftId: "draft",
    workspaceId: "workspace",
    title: "Progress",
    revision: 1,
    status: "sampling" as const,
    progress: { phase: "sampling" as const, ordinal: 3, completed: 3, total: 3 },
    files: [],
  };
  expect(PluginDraft.parse(draft).progress).toEqual(draft.progress);
  expect(PluginDraftProgress.safeParse({ ...draft.progress, completed: 0 }).success).toBe(false);
  expect(
    PluginDraftIndex.parse({
      seq: 1,
      items: [{ draftId: "d", title: "Progress", revision: 1, status: "building", progress: draft.progress }],
    }).items[0]?.progress,
  ).toEqual(draft.progress);
});

it("accepts only the shipped ranking on restricted clients, even with a hostile Host", () => {
  const item = {
    installationId: "builtin-changes-ranking",
    generation: 1,
    origin: "builtin" as const,
    status: "active" as const,
    digest: "a".repeat(64),
    title: "plugins.ranking",
    actions: ["open", "count"],
    workspaceId: "one",
  };
  expect(storeRanking(item, "one")).toBe(true);
  expect(storeRanking({ ...item, selectionActions: ["open"] }, "one")).toBe(false);
  expect(storeRanking({ ...item, dataLocked: true }, "one")).toBe(false);
  expect(storeRanking({ ...item, restoredGeneration: 1 }, "one")).toBe(false);
  expect(storeRanking({ ...item, unavailable: "isolation_unavailable" }, "one")).toBe(false);
  expect(storeRanking({ ...item, origin: "private" }, "one")).toBe(false);
  expect(storeRanking({ ...item, title: "Other" }, "one")).toBe(false);
  expect(storeRanking({ ...item, actions: ["open", "other"] }, "one")).toBe(false);
  const run: PluginRun = {
    runId: "id",
    actionId: "open",
    mode: "read",
    workspaceId: "one",
    status: "succeeded",
    installationId: item.installationId,
    generation: 1,
    result: { rows: [{ path: "a.ts", lines: 4, area: "staged" }], missing: 0, truncated: 0 },
    frame: {
      instance: "id",
      generation: 1,
      revision: 1,
      protocol: 1,
      root: {
        kind: "panel",
        title: item.title,
        key: "root",
        children: [
          { kind: "toggle", key: "includeTests", event: "evt", label: "plugins.includeTests", checked: false },
          { kind: "meter", key: "a", area: "staged", label: "a.ts", value: 4 },
        ],
      },
    },
  };
  expect(storeRankingRun(run, "one", "id")).toBe(true);
  expect(storeRankingRun({ ...run, patchStatus: "applied" }, "one", "id")).toBe(false);
  expect(
    storeRankingRun(
      { ...run, suggestion: { before: "a", after: "b", path: "a.ts", version: "a".repeat(64) } },
      "one",
      "id",
    ),
  ).toBe(false);
  expect(storeRankingRun(run, "one", "other")).toBe(false);
  expect(storeRankingRun(run, "other", "id")).toBe(false);
  expect(storeRankingRun({ ...run, actionId: "fake" }, "one", "id")).toBe(false);
  expect(storeRankingRun({ ...run, result: {} }, "one", "id")).toBe(false);
  for (const row of [
    { path: "a.ts", lines: 4, area: "staged", other: "untrusted" },
    { path: "a.ts", lines: -1, area: "staged" },
  ]) {
    expect(storeRankingRun({ ...run, result: { rows: [row], truncated: 0, missing: 0 } }, "one", "id")).toBe(false);
  }
  expect(storeRankingRun({ ...run, result: { ...(run.result as object), additional: "text" } }, "one", "id")).toBe(
    false,
  );
  if (run.frame?.root.kind !== "panel") throw Error();
  run.frame.root.children.push({ kind: "input", key: "other", label: "Unexpected", event: "evt2", value: "" });
  expect(storeRankingRun(run, "one", "id")).toBe(false);
  for (const type of [
    "plugin.model.send",
    "plugin.pull.create",
    "plugin.task.start",
    "plugin.patch.apply",
    "plugin.activate",
    "plugin.draft.create",
    "plugin.disable",
  ])
    expect(storePluginCommand(type, {})).toBe(false);
  const scope = { workspaceId: "one", installationId: item.installationId, generation: 1, actionId: "open" };
  const invoke = { ...scope, input: { includeTests: true }, resourceRefs: ["ref"] };
  expect(storePluginCommand("plugin.invoke", invoke)).toBe(true);
  expect(storePluginCommand("plugin.invoke", { ...scope, input: {} })).toBe(true);
  expect(storePluginCommand("plugin.selection", { ...scope, paths: ["a.ts"] })).toBe(true);
  expect(storePluginCommand("plugin.selection", { ...scope, paths: [] })).toBe(false);
  for (const change of [
    { installationId: "other" },
    { actionId: "count" },
    { generation: 0 },
    { input: { includeTests: "text" } },
    { input: { other: true } },
    { resourceRefs: ["a", "b"] },
    { target: "other" },
  ]) {
    expect(storePluginCommand("plugin.invoke", { ...invoke, ...change })).toBe(false);
  }
  expect(storeRanking({ ...item, actions: ["open", "open"] }, "one")).toBe(false);
  expect(storePluginCommand("plugin.input", { value: "text" })).toBe(false);
});
