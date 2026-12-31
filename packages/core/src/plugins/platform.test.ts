import { expect, it } from "vitest";
import { z } from "zod";
import {
  acceptsPluginValue,
  compatiblePlugin,
  decodePluginJson,
  LibraryPluginEntry,
  PluginAction,
  type PluginAdmission,
  PluginAgentTool,
  PluginAutomationRequest,
  PluginContract,
  PluginDiagnostic,
  PluginDraft,
  PluginDraftIndex,
  PluginDraftProgress,
  PluginFrame,
  PluginInput,
  PluginManifest,
  PluginPath,
  PluginProgress,
  PluginPushRequest,
  PluginPushReview,
  type PluginRun,
  PluginSelectionRequest,
  PluginSupport,
  PluginTurnHookRequest,
  PluginValueSchema,
  pluginRuntimePolicy,
  pluginSampleChanges,
  pluginSourceCredit,
  presentPluginFrame,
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

it("requires a bounded retry time only for a paused host runtime", () => {
  const pause = { code: "host_cooldown", retry: "none", retryAt: 300000 };
  expect(PluginDiagnostic.parse(pause)).toEqual(pause);
  expect(PluginDiagnostic.safeParse({ ...pause, retry: "refresh" }).success).toBe(false);
  for (const retryAt of [undefined, -1, 0, 1.5, Number.MAX_SAFE_INTEGER])
    expect(PluginDiagnostic.safeParse({ ...pause, retryAt }).success).toBe(false);
  for (const code of ["outcome_unknown", "isolation_unavailable"])
    expect(PluginDiagnostic.safeParse({ ...pause, code }).success).toBe(false);
});

it("restricts native measurements to isolated, one-dimensional operator actions", () => {
  for (const capability of ["browser.session", "computer.window"]) {
    const entry = { kind: "toolRef", id: "registered", opRef: "width", requires: [capability] };
    const action = {
      id: "size",
      uses: [capability],
      optionalUses: [],
      effects: ["native"],
      slots: ["workspace.panel"],
      entries: [entry],
      input: { kind: "object", properties: {} },
      output: { kind: "number" },
      examples: [{ input: {}, output: 390 }],
    };
    expect(PluginAction.parse(action)).toMatchObject(action);
    for (const changed of [
      { entries: [{ ...entry, opRef: "title" }] },
      { entries: [{ kind: "script", id: "source", path: "plugin.ts", export: "size", requires: [capability] }] },
      { slots: ["cli"] },
      { slots: [] },
      { output: { kind: "string" }, examples: [] },
      { examples: [{ input: {}, output: 0 }] },
      { uses: [capability, "workspace.files.read"], effects: ["read", "native"] },
    ])
      expect(PluginAction.safeParse({ ...action, ...changed }).success).toBe(false);
  }
});

it("only accepts a single new commit on the selected base for an operator push", () => {
  const headSha = "a".repeat(40);
  const baseSha = "b".repeat(40);
  const target = { repo: "example/code", head: "feat/docs", base: "main", headSha };
  const query = { ...target, runId: "job", accountId: "account", revision: "1".repeat(64) };
  expect(PluginPushRequest.safeParse(query).success).toBe(true);
  for (const extra of [
    { head: "main" },
    { force: true },
    { remote: "origin" },
    { title: "pr" },
    { head: "+refs/heads/a" },
  ])
    expect(PluginPushRequest.safeParse({ ...query, ...extra }).success).toBe(false);
  const review = {
    ...target,
    status: "review",
    baseSha,
    mergeBase: baseSha,
    commits: [headSha],
    visibility: "private",
    repositoryId: 1,
    userId: 2,
    login: "operator",
    diff: "+docs",
    commitText: "message\n",
    packDigest: "2".repeat(64),
    handle: "approval",
    requestDigest: "3".repeat(64),
    expiresAt: 1,
  };
  expect(PluginPushReview.safeParse(review).success).toBe(true);
  for (const invalid of [
    { commits: [baseSha, headSha] },
    { commits: [baseSha] },
    { mergeBase: headSha },
    { commitText: "\u202Ehidden" },
  ])
    expect(PluginPushReview.safeParse({ ...review, ...invalid }).success).toBe(false);
});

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
it("bounds static tool documentation and checks examples against the action input", () => {
  const tool = {
    id: "plugin-files",
    title: "Files",
    description: "Find a path.",
    workspaceId: "w",
    installationId: "files",
    actionId: "find",
    generation: 1,
    digest: "1".repeat(64),
    entry: "script",
    input: { kind: "string" },
    output: { kind: "boolean" },
    effects: ["read"],
    uses: [],
    optionalUses: [],
    command: { type: "plugin.invoke", installationId: "files", actionId: "find", generation: 1 },
  };
  expect(PluginAgentTool.parse(tool)).toEqual(tool);
  const documented = {
    ...tool,
    pluginDescription: "Workspace files.",
    examples: [{ input: "README.md", description: "Find the readme." }],
    guide: true,
  };
  expect(PluginAgentTool.parse(documented)).toEqual(documented);
  for (const values of [
    { pluginDescription: "  " },
    { pluginDescription: "a".repeat(513) },
    { pluginDescription: "a\u202eb" },
    { guide: "instructions" },
    { examples: Array(5).fill({ input: "ok" }) },
    { examples: [{ input: "ok", description: "line\nbreak" }] },
    { examples: [{ input: "ok", output: true }] },
    { examples: [{ input: "测".repeat(342) }] },
    { examples: [{ input: false }] },
  ])
    expect(PluginAgentTool.safeParse({ ...documented, ...values }).success).toBe(false);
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
    for (const cap of [
      "tool.invoke",
      "connector.call",
      "network.request",
      "git.push",
      "browser.session",
      "computer.window",
    ] as const)
      expect(policy.capabilities.includes(cap)).toBe(channel !== "web");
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

it("validates bounded drawing instructions and keeps their description on smaller clients", () => {
  const circle = { kind: "circle", cx: 10, cy: 10, r: 3, fill: "success" };
  const line = { kind: "line", x1: 0, y1: 5, x2: 10, y2: 10, strokeWidth: 1.5 };
  const rect = { kind: "rect", x: 2, y: 4, width: 3, height: 5, rx: 1 };
  const svg = {
    kind: "svg",
    key: "plot",
    width: 32,
    height: 24,
    "aria-label": "Coverage 60%, 84%",
    shapes: [circle, line, rect],
  };
  const section = { kind: "panel", key: "card", title: "Client", children: [svg] };
  const page = { kind: "webView", key: "report", title: "Coverage", layout: "grid", sections: [section] };
  const sample = (...children: unknown[]) => ({
    protocol: 1,
    instance: "one",
    generation: 1,
    revision: 1,
    offlinePage: true,
    root: { kind: "panel", key: "root", title: "Report", children },
  });
  const frame = PluginFrame.parse(sample(svg, page));
  const plain = presentPluginFrame(frame, new Set(["panel", "stack", "text"]));
  expect(plain?.root).toMatchObject({ children: [{ kind: "text", text: svg["aria-label"] }, { kind: "stack" }] });
  expect(JSON.stringify(plain)).not.toContain("shapes");
  const smaller = presentPluginFrame(frame, new Set(["panel", "text", "webView"]));
  expect(smaller?.root).toMatchObject({
    children: [
      { kind: "text" },
      { layout: "grid", sections: [{ children: [{ kind: "text", text: svg["aria-label"] }] }] },
    ],
  });
  expect(presentPluginFrame(frame, new Set(["panel", "webView", "svg"]))).toEqual(frame);
  for (const change of [
    { shapes: [] },
    { shapes: Array(129).fill(circle) },
    { "aria-label": "  " },
    { width: 0 },
    { height: 4097 },
    { style: {} },
    { event: "no" },
    ...[
      { kind: "path" },
      { ...circle, r: 0 },
      { ...line, strokeWidth: 33 },
      { ...line, x1: Infinity },
      { ...rect, fill: "red" },
      { ...rect, href: "file" },
    ].map((shape) => ({ shapes: [shape] })),
  ]) {
    expect(PluginFrame.safeParse(sample({ ...svg, ...change })).success).toBe(false);
    expect(
      PluginFrame.safeParse(sample({ ...page, sections: [{ ...section, children: [{ ...svg, ...change }] }] })).success,
    ).toBe(false);
  }
  expect(PluginFrame.safeParse(sample({ ...page, layout: "free" })).success).toBe(false);
  const plots = (n: number) =>
    Array.from({ length: 4 }, (_, i) => ({ ...svg, key: String(i), shapes: Array(n).fill(circle) }));
  expect(PluginFrame.safeParse(sample(...plots(126))).success).toBe(true);
  expect(PluginFrame.safeParse(sample(...plots(127))).success).toBe(false);
  expect(PluginFrame.safeParse(sample({ ...page, sections: [{ ...section, children: plots(126) }] })).success).toBe(
    false,
  );
});

it("preserves TSX sections inline and rejects interactive or mixed offline content", () => {
  const first = { kind: "text", key: "heading", text: "<b>Only text</b>" };
  const part = {
    kind: "panel",
    key: "section",
    title: "Sync",
    children: [first, { kind: "meter", key: "hits", label: "Passed", value: 8, max: 10 }],
  };
  const page = { kind: "webView", key: "page", title: "Quality", sections: [part], actionId: "format" };
  const shape = (change: object = {}) => ({
    protocol: 1,
    instance: "one",
    generation: 1,
    revision: 1,
    root: { kind: "panel", key: "p", title: "Report", children: [{ ...page, ...change }] },
  });
  const parsed = PluginFrame.parse(shape());
  const minimal = presentPluginFrame(parsed, new Set(["panel", "stack", "text"]));
  expect(minimal?.root).toMatchObject({
    children: [
      {
        children: [
          { kind: "text", text: "Quality · format" },
          { children: [{ children: [{ text: "Sync" }, { text: first.text }, { text: "Passed · 8 / 10" }] }] },
        ],
      },
    ],
  });
  expect(presentPluginFrame(parsed, new Set(["panel", "webView"]))).toEqual(parsed);
  const sections = (total: number, size: number) =>
    Array.from({ length: total }, (_, i) => ({
      ...part,
      key: String(i),
      children: Array.from({ length: size }, (_, j) => ({ ...first, key: String(j) })),
    }));
  expect(PluginFrame.safeParse(shape({ sections: sections(16, 1) })).success).toBe(true);
  for (const change of [
    { sections: [] },
    { sections: [part, part] },
    { sections: sections(1, 0) },
    { sections: sections(17, 1) },
    { sections: sections(1, 33) },
    { sections: sections(16, 32) },
    { rows: [], columns: ["mixed"] },
    { html: "<div>" },
    { sections: [{ ...part, children: [first, first] }] },
    { sections: [{ ...part, src: "outside" }] },
    ...[
      page,
      { ...first, event: "read" },
      { kind: "button", key: "tap", label: "Run", event: "run" },
      { kind: "actionLink", key: "link", label: "Send", actionId: "send" },
    ].map((item) => ({ sections: [{ ...part, children: [item] }] })),
  ])
    expect(PluginFrame.safeParse(shape(change)).success).toBe(false);
});

it("keeps notes and action links outside the guest event channel", () => {
  const link = { kind: "actionLink", key: "a", label: "Review", actionId: "review" };
  const note = { kind: "annotation", key: "n", label: "File", line: 3, excerpt: "value", actionId: "format" };
  const shape = (children: unknown[]) => ({
    protocol: 1,
    instance: "one",
    generation: 1,
    revision: 1,
    root: { kind: "panel", key: "root", title: "Panel", children },
  });
  const page = {
    kind: "webView",
    key: "report",
    title: "Lines",
    columns: ["File", "Count"],
    rows: [["a.ts", 5]],
    chartColumn: 1,
    actionId: "format",
  };
  const report = PluginFrame.parse(shape([page]));
  const badge = { kind: "badge", key: "row", label: "Ready", tone: "success" };
  const detail = [badge, { kind: "meter", key: "rate", label: "Coverage", value: 90, max: 100 }];
  const detailed = PluginFrame.parse(shape([{ ...page, details: [detail] }]));
  const compact = presentPluginFrame(detailed, new Set(["panel", "stack", "text", "table"]));
  expect(compact?.root).toMatchObject({
    children: [
      {
        children: [
          { kind: "text", text: "Lines · format" },
          {
            kind: "stack",
            children: [
              { kind: "table", rows: [["a.ts", "5"]] },
              { kind: "stack", children: [{ text: "#1 · a.ts" }, { text: "Ready" }, { text: "Coverage · 90 / 100" }] },
            ],
          },
        ],
      },
    ],
  });
  const items = Array.from({ length: 8 }, (_, i) => ({ ...badge, key: String(i) }));
  expect(PluginFrame.safeParse(shape([{ ...page, details: [items] }])).success).toBe(true);
  const inline = presentPluginFrame(report, new Set(["stack", "text", "panel", "table", "actionLink"]));
  expect(inline?.root).toMatchObject({
    children: [
      {
        kind: "stack",
        children: [
          { kind: "actionLink", actionId: "format", label: "Lines" },
          { kind: "table", rows: [["a.ts", "5"]] },
        ],
      },
    ],
  });
  for (const invalid of [
    { html: "<b>" },
    { src: "https://example.org" },
    { chartColumn: 0 },
    { chartColumn: 2 },
    { rows: [["a.ts"]] },
    { rows: [["a.ts", -1]] },
    { actionId: "open" },
    { event: "fake" },
    { details: [] },
    { details: [[badge, badge]] },
    { details: [[...items, badge]] },
    { details: [[{ ...badge, event: "hidden" }]] },
    { details: [[{ kind: "button", key: "b", label: "Run", event: "hidden" }]] },
    { details: [[link]] },
    { details: [[page]] },
    { rows: Array(65).fill(page.rows[0]), details: Array(65).fill(items) },
  ])
    expect(PluginFrame.safeParse(shape([{ ...page, ...invalid }])).success).toBe(false);
  expect(PluginFrame.safeParse(shape(Array.from({ length: 5 }, (_, i) => ({ ...page, key: String(i) })))).success).toBe(
    false,
  );
  const frame = PluginFrame.parse(shape([link, note]));
  expect(
    resolvePluginInput(frame, { commandId: "cmd", instance: "one", generation: 1, revision: 1, event: "review" }),
  ).toBeNull();
  for (const invalid of [
    { ...link, actionId: "open" },
    { ...link, actionId: "../other" },
    { ...link, input: "hidden" },
    { ...note, event: "x" },
    { ...note, line: 0 },
    { ...note, excerpt: " " },
    { ...note, value: "hidden" },
  ])
    expect(PluginFrame.safeParse(shape([invalid])).success).toBe(false);
  expect(presentPluginFrame(frame, new Set(["panel", "text", "stack"]))?.root).toMatchObject({
    children: [
      { kind: "text", text: "Review · review" },
      { kind: "stack", children: [{ text: "File" }, { text: "value" }] },
    ],
  });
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

it("keeps private locations and control characters out of short source labels", () => {
  const sourceDigest = "a".repeat(64);
  expect(pluginSourceCredit({ kind: "directory", id: "team", name: "private", sourceDigest }, false)).toBeUndefined();
  expect(pluginSourceCredit({ kind: "sync", sourceDigest }, true)).toBeUndefined();
  const author = {
    kind: "author" as const,
    repository: "sample/demo",
    path: "demo.ts",
    commit: "2".repeat(40),
    sourceDigest,
  };
  expect(pluginSourceCredit(author, true)).toEqual({ kind: "author", repository: author.repository, adapted: true });
  expect(pluginSourceCredit({ ...author, repository: "user/\u202Edemo" }, false)).toBeUndefined();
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
  expect(
    storeRanking({ ...item, sourceCredit: { kind: "registry", attribution: "Community", adapted: false } }, "one"),
  ).toBe(false);
  expect(storeRanking({ ...item, textActions: [{ actionId: "open", maxBytes: 2 }] }, "one")).toBe(false);
  expect(storeRanking({ ...item, selectionActions: ["open"] }, "one")).toBe(false);
  expect(storeRanking({ ...item, dataLocked: true }, "one")).toBe(false);
  expect(storeRanking({ ...item, bunRepair: { distribution: "desktop", actions: ["open"] } }, "one")).toBe(false);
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
  for (const field of [
    { frame: { ...run.frame!, offlinePage: true as const } },
    { diagnostic: { code: "type_error" as const, file: "secret.ts", retry: "edit" as const } },
    { diagnostic: { code: "type_error" as const, hint: "split_host" as const, retry: "edit" as const } },
    { workspacePlan: [{ type: "delete" as const, path: "work.ts" }] },
    { systemCall: "loading" as const },
    { serviceExpiresAt: 1000 },
    { serviceRecovery: { at: 1 } },
    { push: { status: "available" as const } },
  ])
    expect(storeRankingRun({ ...run, ...field }, "one", "id")).toBe(false);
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
    "plugin.model.process",
    "plugin.model.send",
    "plugin.pull.create",
    "plugin.git.push",
    "plugin.task.start",
    "plugin.patch.apply",
    "plugin.git.stage",
    "plugin.activate",
    "plugin.draft.create",
    "plugin.draft.applyCopy",
    "plugin.disable",
  ])
    expect(storePluginCommand(type, { workspaceId: "one" })).toBe(false);
  expect(storePluginCommand("agent.create", { workspaceId: "one" })).toBe(true);
  expect(storePluginCommand("agent.create", { workspaceId: "one", pluginDraft: null })).toBe(false);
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
