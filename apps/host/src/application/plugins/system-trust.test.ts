import { expect, it } from "vitest";
import { digestOf } from "./build.ts";
import type { PluginPackage } from "./catalog.ts";
import { PluginContext } from "./context.ts";
import { systemAccess } from "./system-trust.ts";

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

it("ignores damaged, revoked and incomplete peer trust records while building a trust dialog", () => {
  const records = new Map<string, unknown>();
  const current = packageFor("current");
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
    data: { binding: authorityBinding, trusted: true, agents: [], change: "first" },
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
    agent() {
      return null;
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
  const result = systemAccess(ctx, { id: "local-operator", kind: "operator", readOnly: false, session: "s" }, current);
  expect(result.trusted).toBe(true);
  expect(result.members).toEqual([]);
});
