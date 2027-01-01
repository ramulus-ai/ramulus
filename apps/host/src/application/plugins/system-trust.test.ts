import type { PluginProposal } from "@ramulus/core";
import { expect, it, vi } from "vitest";
import { digestOf } from "./build.ts";
import { PluginCatalogService, type PluginPackage } from "./catalog.ts";
import { type PluginActor, PluginContext } from "./context.ts";
import { acceptTrustedUpdate, checkSystemTrust, type StagedGroup, systemAccess, updateReview } from "./system-trust.ts";

const hostAction = {
  id: "revision",
  input: { kind: "string" },
  output: { kind: "string" },
  effects: ["native"],
  uses: ["host.full"],
  optionalUses: [],
  slots: ["agent.action"],
  entries: [{ kind: "host", id: "revision", path: "plugin.ts", requires: ["host.full"] }],
  examples: [{ input: "sample", output: "sample" }],
} as const;

function packageFor(id: string, status: "active" | "removed" = "active"): PluginPackage {
  return {
    installation: {
      installationId: id,
      workspaceId: "w",
      generation: 1,
      digest: `${id}-digest`,
      origin: "private",
      title: id,
      status,
      actions: ["revision"],
    },
    script: {
      runtime: "quickjs-wasm-v1",
      programDigest: `${id}-program`,
      actions: [hostAction as never],
      view: false,
    },
    subjects: ["local-operator"],
  };
}

function repairCatalog() {
  const actor: PluginActor = { id: "local-operator", kind: "operator", readOnly: false, session: "s" };
  const ctx = new PluginContext({
    repo: {
      plugins: { stateLocked: () => false, record: () => null },
    } as unknown as import("../ports.ts").CommandStore,
    hostId: "host",
    dataEpoch: "epoch",
    resolve: () => actor,
    watchAgent: () => () => {},
    readChanges: async () => [],
    build: async () => {
      throw Error("unexpected build");
    },
    scripts: { runtime: "quickjs-wasm-v1", execute: vi.fn() },
    pluginBunRepair: "desktop",
  });
  const pkg = packageFor("current");
  pkg.installation.entry = "script";
  return { actor, pkg, ctx, catalog: new PluginCatalogService(ctx) };
}

it("pages live installations and retained data past empty removal records", () => {
  const { actor, ctx, catalog } = repairCatalog();
  const row = (id: string, removed = false) => ({ id, data: packageFor(id, removed ? "removed" : "active") });
  const records = [
    ...Array.from({ length: 500 }, (_, index) => row(`a-${index}`, true)),
    ...Array.from({ length: 48 }, (_, index) => row(`plugin-${index}`)),
    row("saved", true),
    row("tail", true),
  ];
  Object.assign(ctx.repo.plugins, {
    records: () => records,
    changes: () => ({ events: [], reset: false, seq: 1 }),
    totalDataBytes: (id: string) => (id === "saved" ? 16 : 0),
  });
  const first = catalog.list(actor, "w");
  expect(first.items).toHaveLength(49); // Includes the builtin.
  expect(first.retained).toMatchObject([{ installationId: "saved", storedBytes: 16 }]);
  expect(first.cursor).toBeNull();
  records.push(row("visible"));
  const { cursor } = catalog.list(actor, "w");
  expect(cursor).toBe("saved");
  const next = catalog.list(actor, "w", cursor!);
  expect(next.items.map((item) => item.installationId)).toEqual(["visible"]);
  expect(next.retained).toBeUndefined();
  expect(next.cursor).toBeNull();
});

it("offers Bun repair for exactly the installed host tools without disabling the ordinary view", () => {
  const { actor, pkg, ctx, catalog } = repairCatalog();
  const show = () => catalog.present(pkg, { restoreStatus: true }, actor);
  expect(show()).toMatchObject({
    unavailable: "isolation_unavailable",
    bunRepair: { distribution: "desktop", actions: ["revision"] },
  });
  expect(pkg.installation.bunRepair).toBeUndefined();
  expect(catalog.present(pkg, {}, actor).bunRepair).toBeUndefined();
  expect(catalog.support().entries).not.toContain("host");
  ctx.options.pluginBunRepair = "self-managed";
  pkg.installation.view = "open";
  pkg.installation.actions = ["open", "revision"];
  pkg.script!.view = true;
  pkg.script!.actions.push(
    { ...pkg.script!.actions[0]!, id: "uninstalled" },
    {
      id: "open",
      input: { kind: "object", properties: {} },
      output: { kind: "string" },
      effects: ["read"],
      uses: [],
      optionalUses: [],
      slots: ["workspace.panel"],
      entries: [{ kind: "script", id: "view", export: "open", path: "plugin.ts", requires: [] }],
      examples: [],
    },
  );
  expect(show()).toEqual({
    ...pkg.installation,
    unavailableActions: ["revision"],
    bunRepair: { distribution: "self-managed", actions: ["revision"] },
  });
  pkg.installation.actions = ["open"];
  expect(show()).toEqual(pkg.installation);
  expect(ctx.options.scripts?.execute).not.toHaveBeenCalled();
});

it("keeps Bun repair local to an eligible direct operator and discards stale hints", () => {
  const { actor, pkg, ctx, catalog } = repairCatalog();
  pkg.installation.bunRepair = { distribution: "self-managed", actions: ["obsolete"] };
  const show = (user?: PluginActor) => catalog.present(pkg, { restoreStatus: true }, user).bunRepair;
  expect(show()).toBeUndefined();
  const denied: Partial<PluginActor>[] = [
    { kind: "agent", id: "agent:one", channel: "cli" },
    { kind: "device", id: "device" },
    { deviceGrant: "grant" },
    { browserSession: "remote" },
    { id: "browser:remote", channel: "web" },
    { channel: "web" },
    { session: "" },
    { readOnly: true },
    { upstream: ["local-operator"] },
    { delegation: "scope" },
    { delegated: ["host.full"] },
    { capabilities: ["workspace.changes.read"] },
  ];
  pkg.subjects.push("agent:one", "device", "browser:remote");
  for (const override of denied) expect(show({ ...actor, ...override })).toBeUndefined();
  expect(show(actor)).toEqual({ distribution: "desktop", actions: ["revision"] });
  delete ctx.options.pluginBunRepair;
  expect(show(actor)).toBeUndefined();
  ctx.options.pluginBunRepair = "desktop";
  delete ctx.options.scripts;
  expect(show(actor)).toBeUndefined();
});

it("ignores damaged, revoked and incomplete peer trust records while building a trust dialog", () => {
  const records = new Map<string, unknown>();
  const current = packageFor("current");
  current.installation.actions.push("status");
  current.script!.actions.push({ ...current.script!.actions[0]!, id: "status" });
  const runtime = {
    identity: { version: "1.4.2", digest: "bun-digest", principal: "bun-principal", bytes: 1 },
    retire() {},
    close() {},
  };
  const authorityBinding = digestOf(
    JSON.stringify([
      "host",
      "epoch",
      "local-operator",
      runtime.identity,
      "w",
      "/workspace",
      "current",
      1,
      current.installation.digest,
      current.installation.actions,
      0,
    ]),
  );
  records.set("hostTrust/current", {
    owner: "local-operator",
    data: { binding: authorityBinding, trusted: true, agents: ["legacy"], change: "first" },
  });
  records.set("hostTrust/damaged", { owner: "local-operator", data: { trusted: true } });
  records.set("hostTrust/revoked", {
    owner: "local-operator",
    data: { binding: authorityBinding, trusted: true, agents: [], change: "old" },
  });
  records.set("hostTrust/missing", { owner: "local-operator", data: { trusted: true } });
  const peers = new Map<string, PluginPackage>([
    ["current", current],
    ["damaged", packageFor("damaged")],
    ["revoked", packageFor("revoked", "removed")],
  ]);
  const repo = {
    plugins: {
      record(_workspace: string, kind: string, id: string) {
        if (kind === "safety") return { data: { enabled: false, revision: 0 } };
        if (kind === "installation") return { data: peers.get(id) };
        return records.get(`${kind}/${id}`) ?? null;
      },
      records(kind: string, _workspace: string) {
        if (kind !== "hostTrust") return [];
        return [
          { id: "damaged", owner: "local-operator", data: { trusted: true } },
          { id: "revoked", owner: "local-operator", data: { trusted: true } },
          { id: "missing", owner: "local-operator", data: { trusted: true } },
        ];
      },
    },
    agent(id: string) {
      return { id, workspaceId: "w", permissionMode: "ask" };
    },
    agentsByWorkspace() {
      return [];
    },
  } as unknown as import("../ports.ts").CommandStore;
  const ctx = new PluginContext({
    repo,
    hostId: "host",
    dataEpoch: "epoch",
    resolve: () => ({ id: "local-operator", kind: "operator", readOnly: false, session: "s" }),
    watchAgent: () => () => {},
    readChanges: async () => [],
    build: (() => {}) as never,
    trusted: runtime as never,
    workspaceRoot: () => "/workspace",
  });
  const result = systemAccess(
    ctx,
    { id: "local-operator", kind: "operator", readOnly: false, session: "s" },
    current,
    "revision",
  );
  expect(result.trusted).toBe(true);
  expect(result.agents).toEqual([]);
  expect(result.members).toEqual([]);
  const caller: PluginActor = { id: "agent:legacy", channel: "cli", kind: "agent", readOnly: false, session: "s" };
  expect(() => checkSystemTrust(ctx, caller, current, "revision")).toThrow();
  records.set("hostTrust/current", {
    owner: "local-operator",
    data: {
      binding: authorityBinding,
      trusted: true,
      grants: [{ action: "revision", agent: "legacy" }],
      change: "named",
    },
  });
  expect(checkSystemTrust(ctx, caller, current, "revision").change).toBe("named");
  expect(() => checkSystemTrust(ctx, caller, current, "status")).toThrow();
  expect(() => checkSystemTrust(ctx, caller, current)).toThrow();
});

it("reuses the reviewed peer list only within a stable preflight and sees a revocation before dispatch", () => {
  const current = packageFor("current");
  const peer = packageFor("other");
  const actor = { id: "local-operator", kind: "operator", readOnly: false, session: "s" } as const;
  const trust = new Map<string, { id: string; owner: string; data: { trusted: boolean } }>();
  const records = vi.fn(() => [...trust.values()]);
  let revision = 0;
  const ctx = new PluginContext({
    repo: {
      plugins: {
        records,
        record(_workspace: string, kind: string, id: string) {
          if (kind === "hostTrust") return trust.get(id);
          if (kind === "installation" && id === "other") return { data: peer };
          return null;
        },
        saveRecord(row: { id: string; owner: string; data: { trusted: boolean } }) {
          trust.set(row.id, row);
          revision++;
        },
        trustRevision: () => String(revision),
      },
    } as unknown as import("../ports.ts").CommandStore,
    hostId: "host",
    dataEpoch: "epoch",
    resolve: () => actor,
    watchAgent: () => () => {},
    readChanges: async () => [],
    build: (() => {}) as never,
    trusted: { identity: { version: "1.4.2", digest: "bun", principal: "user" } } as never,
    workspaceRoot: () => "/workspace",
  });
  const proposal = {
    capabilities: ["host.full"],
    expectedGeneration: 1,
    requestedActions: ["revision"],
    proposalId: "proposal",
    revision: 2,
    digest: "next",
  } as PluginProposal;
  const stage: StagedGroup = {};
  const check = () => updateReview(ctx, actor, current, proposal, [], stage);
  acceptTrustedUpdate(ctx, actor, current, "first");
  acceptTrustedUpdate(ctx, actor, peer, "second");
  const initial = check();
  expect(initial?.members.map((member) => member.installationId)).toEqual(["other"]);
  for (let i = 0; i < 50; i++) expect(check()?.binding).toBe(initial?.binding);
  expect(records).toHaveBeenCalledTimes(1);
  trust.get("other")!.data.trusted = false;
  revision++;
  const changed = check();
  expect(changed?.binding).not.toBe(initial?.binding);
  expect(changed?.members).toEqual([]);
  expect(records).toHaveBeenCalledTimes(2);
  expect(() => updateReview(ctx, { ...actor, readOnly: true }, current, proposal, [], stage)).toThrow();
  trust.get("current")!.data.trusted = false;
  revision++;
  expect(check()).toBeUndefined();
});
