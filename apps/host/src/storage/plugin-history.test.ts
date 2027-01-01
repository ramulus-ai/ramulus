import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PLUGIN_HOME } from "@ramulus/core";
import { afterEach, expect, it, vi } from "vitest";
import { digestOf } from "../application/plugins/build.ts";
import { storeProgram } from "../application/plugins/scripts.ts";
import { openDb } from "./db.ts";
import { Repo } from "./repo.ts";

const week = 7 * 86_400_000;
const dayZero = 30 * 86_400_000;
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanup.splice(0)) close();
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "plugin-history-"));
  const db = openDb(join(dir, "host.db"));
  cleanup.push(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const repo = new Repo(db, () => {
    throw Error("No workspace read expected");
  });
  const store = repo.plugins;
  const workspace = "w-history",
    id = "pd_with_underscores",
    owner = "local-operator";
  const hash = (n: number) => digestOf(`program ${n}`);
  function program(n: number, ws = workspace, installation = id) {
    store.saveRecord({ workspace: ws, owner, kind: "program", id: `${installation}.${hash(n)}`, data: `program ${n}` });
  }
  const has = (n: number, ws = workspace, installation = id) =>
    !!store.record(ws, "program", `${installation}.${hash(n)}`);
  function activate(generation: number, n = generation, status = "active", at: number | null = dayZero + generation) {
    program(n);
    const data = {
      installation: {
        installationId: id,
        workspaceId: workspace,
        origin: "private",
        generation,
        status,
        digest: digestOf(`plan ${n}`),
      },
      ...(at === null ? {} : { activatedAt: at }),
      draftRevision: n,
      script: { programDigest: hash(n) },
    };
    store.saveRecord({ workspace, owner: "*", kind: "activation", id: `${id}.${generation}`, data }, true);
    store.saveRecord({ workspace, owner: "*", kind: "installation", id, data });
  }
  const collect = (now: number) => store.collectPrograms(workspace, id, now);
  const history = () => [...store.recoveryGenerations(workspace, id)];
  return { id, repo, store, workspace, owner, program, activate, has, hash, collect, history, dir };
}

it("invalidates a staged trust group on authority changes, rollbacks and external commits only", () => {
  const { repo, store, dir, id, workspace, owner } = fixture();
  const row = { workspace, owner, id, data: { installation: { workspaceId: workspace } } };
  const revision = () => store.trustRevision();
  const before = revision();
  repo.write(() => store.saveRecord({ ...row, kind: "operation" }));
  expect(revision()).toBe(before);
  for (const kind of ["installation", "hostTrust", "safety"] as const) {
    const prior = revision();
    repo.write(() => store.saveRecord({ ...row, kind }));
    const saved = revision();
    expect(saved).not.toBe(prior);
    repo.write(() => store.eraseRecord(workspace, kind, id));
    expect(revision()).not.toBe(saved);
  }
  let temporary = "";
  expect(() =>
    repo.write(() => {
      store.saveRecord({ ...row, kind: "hostTrust" });
      temporary = revision();
      throw Error("rollback");
    }),
  ).toThrow("rollback");
  expect(revision()).not.toBe(temporary);
  const external = openDb(join(dir, "host.db"));
  try {
    const prior = revision();
    external
      .prepare("INSERT INTO plugin_records(workspace,kind,id,owner,data) VALUES (?,?,?,?,?)")
      .run(workspace, "hostTrust", id, owner, "{}");
    expect(revision()).not.toBe(prior);
  } finally {
    external.close();
  }
});

it("projects one Host installation and its history without sharing workspace grants or effects", () => {
  const { activate, repo, store, workspace, id, owner } = fixture();
  const peer = "w-peer";
  repo.write(() => {
    activate(1);
    for (const kind of ["hostTrust", "toolAccess", "activity", "effect", "run", "agentSource"] as const)
      store.saveRecord({ workspace, kind, owner, id, data: {} });
    store.saveRecord({ workspace, kind: "safety", owner, id: "workspace", data: { enabled: true } });
  });
  expect(store.activePrivateInstallations()).toEqual([{ workspace: PLUGIN_HOME, id }]);
  expect(store.records("installation")).toMatchObject([
    { workspace: PLUGIN_HOME, data: { installation: { workspaceId: PLUGIN_HOME, generation: 1 } } },
  ]);
  for (const target of [workspace, peer, PLUGIN_HOME]) {
    expect(store.record(target, "installation", id)).toMatchObject({
      workspace: target,
      data: { installation: { workspaceId: target, generation: 1 } },
    });
    expect(store.records("activation", target)).toMatchObject([
      { workspace: target, data: { installation: { workspaceId: target } } },
    ]);
    expect([...store.recoveryGenerations(target, id)]).toEqual([1]);
    expect(store.record(target, "safety", "workspace")?.data).toEqual({ enabled: true });
  }
  for (const kind of ["hostTrust", "toolAccess", "activity", "effect", "run", "agentSource"] as const)
    expect(store.record(peer, kind, id)).toBeNull();
  repo.write(() => {
    repo.db
      .stmt("UPDATE plugin_records SET data=json_set(data,'$.installation.workspaceId',?) WHERE kind='activation'")
      .run(peer);
  });
  expect(() => store.record(peer, "activation", `${id}.1`)).toThrow("scope");
  expect([...store.recoveryGenerations(peer, id)]).toEqual([]);
});

it("keeps draft authorship, quotas and build recovery global while isolating the originating sample", () => {
  const { repo, store, workspace, owner, id } = fixture();
  const peer = "w-peer";
  const data = {
    workspaceId: workspace,
    draftId: id,
    title: "Draft",
    status: "building",
    revision: 1,
    runId: "sample",
  };
  repo.write(() => {
    store.saveRecord({ workspace, owner, kind: "draft", id, data });
    store.saveRecord({ workspace, owner, kind: "draftScope", id, data: "delegation" });
    store.saveRecord({ workspace, owner, kind: "revision", id: `${id}.1`, data });
    store.saveRecord({ workspace, owner, kind: "source", id: `${id}.blob`, data: "code" });
    store.saveRecord({ workspace, owner, kind: "proposal", id: "p", data: { draftId: id, revision: 1, expiresAt: 5 } });
    store.deleteInputSources(workspace);
  });
  expect(store.countDrafts(peer, owner)).toBe(1);
  expect(store.draftSummaries(peer, owner)).toMatchObject([{ draftId: id, status: "building" }]);
  expect(store.draftSummaries(peer, "agent:other")).toEqual([]);
  expect(store.usage(peer, "source", owner)).toEqual({ count: 1, bytes: 6 });
  expect(store.record(peer, "draftScope", id)?.data).toBe("delegation");
  expect(store.record(peer, "draft", id)?.data).toMatchObject({ workspaceId: peer });
  expect(store.record(peer, "draft", id)?.data).not.toHaveProperty("runId");
  expect(store.records("revision", peer)[0]?.data).toMatchObject({ workspaceId: peer });
  expect(store.pending("draft")).toEqual([{ workspace, kind: "draft", owner, id, data }]);
  expect(repo.write(() => store.collectDraft(peer, owner, id, 2, [], 1))).toEqual([1]);
  expect(store.record(peer, "proposal", "p")).toBeNull();
  repo.write(() => store.deleteDraft(peer, owner, id, 2));
  expect(store.countDrafts(workspace, owner)).toBe(0);
  expect(store.record(workspace, "proposal", "p")).toBeNull();
  expect(store.record(workspace, "source", `${id}.blob`)).toBeNull();
});

it("retains only the originating run when the global draft points to its sample", () => {
  const { workspace, repo, store, id, owner } = fixture();
  repo.write(() => {
    const runId = "sample";
    store.saveRecord({ workspace, kind: "draft", owner, id, data: { workspaceId: workspace, draftId: id, runId } });
    for (const target of [workspace, "w-peer"]) {
      const data = { status: "succeeded", installationId: id };
      store.saveRun({ workspace: target, kind: "run", id: runId, data, owner }, 1);
    }
    store.collectRuns(10, 5, new Set());
    expect(store.record(workspace, "run", runId)).toBeTruthy();
    expect(store.record("w-peer", "run", runId)).toBeNull();
  });
});

it("merges global events with the selected execution stream while preserving audience and cursor", () => {
  const { repo, store, workspace, owner, id } = fixture();
  const peer = "w-peer";
  const target = { resourceId: id, revision: 1, workspaceId: workspace };
  repo.write(() => {
    store.notify(owner, { ...target, type: "plugin.draft.changed", status: "editing" });
    store.notify(owner, { ...target, type: "plugin.run.changed", status: "running" });
    store.notify(owner, { ...target, type: "plugin.installation.changed", status: "active" });
    store.notify(owner, { ...target, type: "plugin.access.changed", status: "revoked" });
    store.notify("*", { ...target, type: "plugin.access.changed", status: "revoked" }, true);
    store.notify(owner, { ...target, workspaceId: PLUGIN_HOME, type: "plugin.run.changed", status: "queued" });
  });
  expect(store.changes(peer, owner, 0).events.map((e) => [e.seq, e.workspaceId])).toEqual([
    [1, peer],
    [3, peer],
    [5, peer],
  ]);
  expect(store.changes(peer, "agent:other", 0).events.map((e) => e.seq)).toEqual([5]);
  expect(store.changes(workspace, owner, 1).events.map((e) => e.seq)).toEqual([2, 3, 4, 5]);
  expect(store.changes(PLUGIN_HOME, owner, 3).events.map((e) => e.seq)).toEqual([5, 6]);
  expect(store.changes(peer, owner, 5)).toEqual({ seq: 6, events: [], reset: false });
});

it("chooses one live proposal by draft, owner and generation, breaking clock ties by insertion", () => {
  const { workspace, owner, store, id, repo } = fixture();
  const latest = () => store.latestProposal(workspace, owner, id, 2, dayZero)?.proposalId;
  function propose(
    proposalId: string,
    expiresAt: number,
    draftId = id,
    expectedGeneration = 2,
    author = owner,
    ws = workspace,
  ) {
    store.saveRecord({
      workspace: ws,
      owner: author,
      id: proposalId,
      kind: "proposal",
      data: { draftId, proposalId, expiresAt, expectedGeneration },
    });
  }
  repo.write(() => {
    propose("expired", dayZero);
    expect(latest()).toBeUndefined();
    propose("z-first", dayZero + 10);
    propose("a-second", dayZero + 10);
    propose("too-old", dayZero + 9);
    propose("other-draft", dayZero + 11, `${id}2`);
    propose("other-generation", dayZero + 12, id, 1);
    propose("other-owner", dayZero + 13, id, 2, "agent:b");
    propose("other-workspace", dayZero + 14, id, 2, owner, "elsewhere");
  });
  expect(latest()).toBe("a-second");
  expect(store.latestProposal(workspace, owner, id, 2, dayZero + 10)).toBeNull();
});

it("reads registry draft heads with their access scope in one query and leaves credit-only copies out", () => {
  const { repo, store, workspace, owner, id, hash } = fixture();
  const sourceOrigin = {
    kind: "registry",
    path: "alpha",
    repository: "ramulus-ai/community-plugins",
    ownerId: 4,
    repositoryId: 23,
    commit: "a".repeat(40),
    revision: 1,
    sourceDigest: hash(1),
  };
  const head = { title: "Adapted", revision: 2, sourceDigest: hash(2) };
  const scope = { operator: owner, original: { workspaceId: workspace } };
  repo.write(() => {
    const save = (draftId: string, fields: object) =>
      store.saveRecord({
        workspace,
        owner,
        id: draftId,
        kind: "draft",
        data: { ...head, workspaceId: workspace, draftId, files: [{ path: "private.ts" }], ...fields },
      });
    save(id, { sourceOrigin, registryRevision: 8 });
    store.saveRecord({ workspace, owner, id, kind: "draftScope", data: scope });
    save("pd-local", {});
    save("pd-fork", { provenance: sourceOrigin });
    save("pd-directory", { sourceOrigin: { ...sourceOrigin, kind: "directory" } });
    save("pd-wrong-key", { sourceOrigin, draftId: id });
  });
  expect(store.registryDrafts(owner)).toEqual([
    { ...head, draftId: id, sourceOrigin, registryRevision: 8, scope: { owner, data: scope } },
  ]);
  expect(store.registryDrafts("browser:another")).toEqual([]);
  repo.write(() => store.eraseRecord(workspace, "draft", id));
  expect(store.registryDrafts(owner)).toEqual([]);
});

it("projects bounded draft progress in the list without exposing source data", () => {
  const { repo, store, workspace, owner } = fixture();
  repo.write(() =>
    store.saveRecord({
      workspace,
      owner,
      kind: "draft",
      id: "pd-progress",
      data: {
        draftId: "pd-progress",
        workspaceId: workspace,
        title: "Progress",
        revision: 1,
        status: "building",
        progress: { phase: "building", ordinal: 2, completed: 2, total: 3 },
        files: [{ path: "plugin.ts", blobId: "hidden" }],
      },
    }),
  );
  expect(store.draftSummaries(workspace, owner)).toEqual([
    {
      draftId: "pd-progress",
      title: "Progress",
      revision: 1,
      status: "building",
      progress: { phase: "building", ordinal: 2, completed: 2, total: 3 },
    },
  ]);
  repo.write(() =>
    store.saveRecord({
      workspace,
      owner,
      kind: "draft",
      id: "pd-stale-progress",
      data: {
        draftId: "pd-stale-progress",
        workspaceId: workspace,
        title: "Stale",
        revision: 1,
        status: "ready",
        progress: { phase: "building", ordinal: 2, completed: 2, total: 3 },
        files: [],
      },
    }),
  );
  expect(store.draftSummaries(workspace, owner).find((item) => item.draftId === "pd-stale-progress")).toEqual({
    draftId: "pd-stale-progress",
    title: "Stale",
    revision: 1,
    status: "ready",
  });
});

it("collects expired approvals in bounded transactions without removing audit or outstanding work", () => {
  const { repo, store, workspace, owner } = fixture();
  const sweep = () => store.collectApprovals(workspace, dayZero * 2);
  const count = () => store.records("operation", workspace).length + store.records("proposal", workspace).length;
  repo.write(() => {
    for (let n = 0; n < 130; n++)
      store.saveRecord({
        workspace,
        owner,
        id: `old${n}`,
        kind: n % 2 ? "operation" : "proposal",
        data: { expiresAt: dayZero },
      });
    store.saveRecord({ workspace, owner, id: "recent", kind: "proposal", data: { expiresAt: dayZero + 1 } });
    store.saveRecord({ workspace, owner, id: "active", kind: "operation", data: { expiresAt: dayZero * 2 + 1 } });
    store.saveRecord({ workspace, owner, id: "retained", kind: "effect", data: { expiresAt: dayZero } });
    store.saveRecord({ workspace: "elsewhere", owner, id: "peer", kind: "operation", data: { expiresAt: dayZero } });
  });
  expect(() =>
    repo.write(() => {
      sweep();
      throw Error("rollback");
    }),
  ).toThrow("rollback");
  expect(count()).toBe(132);
  repo.write(sweep);
  expect(count()).toBe(4);
  repo.write(sweep);
  expect(count()).toBe(2);
  expect(store.record(workspace, "proposal", "recent")).toBeTruthy();
  expect(store.record(workspace, "operation", "active")).toBeTruthy();
  expect(store.record("elsewhere", "operation", "peer")).toBeTruthy();
  expect(store.record(workspace, "effect", "retained")).toBeTruthy();
});

it("retains source revisions for the same eleven healthy versions across workspaces until uninstall", () => {
  const { id, repo, store, workspace, owner, activate, hash } = fixture();
  const now = dayZero + week * 2;
  const collect = (live: number[]) => store.collectDraft("w-peer", owner, id, 20, live, now);
  repo.write(() => {
    for (let revision = 1; revision <= 20; revision++) {
      const blobId = digestOf(`source ${revision}`);
      const key = `${id}.${revision}`;
      const data = { workspaceId: workspace, draftId: id, revision, files: [{ path: "plugin.ts", blobId }] };
      store.saveRecord({ workspace, owner, kind: "revision", id: key, data });
      store.saveRecord({ workspace, owner, kind: "source", id: `${id}.${blobId}`, data: `source ${revision}` });
      const build = { script: { programDigest: hash(revision) } };
      store.saveRecord({ workspace, owner, kind: "build", id: key, data: build });
      if (revision <= 16) activate(revision + 10, revision);
    }
    activate(27, 16);
    activate(28, 17, "disabled");
    store.eraseRecord(workspace, "program", `${id}.${hash(10)}`);
    store.saveRecord({
      workspace,
      owner: "*",
      kind: "health",
      id: `failed/${id}/${digestOf("plan 12")}`,
      data: { generation: 22 },
    });
    expect(collect([17])).toEqual([4, 5, 6, 7, 8, 9, 11, 13, 14, 15, 16, 17, 20]);
    expect(store.record(workspace, "source", `${id}.${digestOf("source 4")}`)?.data).toBe("source 4");
    expect(store.record(workspace, "build", `${id}.4`)).toBeTruthy();
    expect(store.record(workspace, "source", `${id}.${digestOf("source 3")}`)).toBeNull();
    activate(29, 17, "removed");
    expect(collect([])).toEqual([20]);
    expect(store.record(workspace, "source", `${id}.${digestOf("source 4")}`)).toBeNull();
    expect(store.record(workspace, "build", `${id}.4`)).toBeNull();
  });
});

it("keeps seven days from replacement, ten prior versions and an independent build", () => {
  const t = fixture();
  const { repo, store, workspace, id, owner, hash, has, activate, collect } = t;
  repo.write(() => {
    activate(1, 1, "active", dayZero - week * 4);
    for (let i = 2; i <= 15; i++) activate(i);
    for (let i = 16; i <= 118; i++) activate(i, 15);
    store.saveRecord({ workspace, owner, id: `${id}.3`, kind: "build", data: { script: { programDigest: hash(3) } } });
    t.program(88, "w-peer");
    t.program(89, workspace, "pdXwithXunderscores");
    t.program(90, workspace, `${id}1`);
    collect(dayZero + week + 2);
  });
  expect(t.history()).toEqual([118, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1]);
  expect(has(1)).toBe(true);
  expect(() =>
    repo.write(() => {
      collect(dayZero + week + 119);
      throw Error("rollback");
    }),
  ).toThrow("rollback");
  expect(has(1)).toBe(true);
  repo.write(() => collect(dayZero + week + 119));
  expect(t.history()).toEqual([118, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 3]);
  expect([1, 2, 3, 4, 5, 6, 14, 15].map((n) => has(n))).toEqual([false, false, true, false, true, true, true, true]);
  expect(has(88, "w-peer")).toBe(false);
  expect(has(89, workspace, "pdXwithXunderscores")).toBe(true);
  expect(has(90, workspace, `${id}1`)).toBe(true);
  repo.write(() => store.deleteDraft(workspace, owner, id, dayZero + week + 119));
  expect(has(3)).toBe(false);
  expect(has(15)).toBe(true);
});

it("keeps an inactive pointer, overlooks failed versions and stops at uninstall", () => {
  const { id, workspace, store, owner, repo, activate, history, collect, has, hash } = fixture();
  repo.write(() => {
    for (let i = 1; i <= 13; i++) activate(i);
    activate(14, 14, "disabled");
    store.saveRecord({
      workspace,
      owner: "*",
      id: `failed/${id}/${digestOf("plan 13")}`,
      kind: "health",
      data: { generation: 13 },
    });
    store.saveRecord({
      workspace,
      owner,
      id: `${id}.12`,
      kind: "build",
      data: { script: { programDigest: hash(12) } },
    });
    collect(dayZero + week * 2);
  });
  expect(history()).toEqual([12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2]);
  expect(has(13)).toBe(false);
  expect(has(14)).toBe(true);
  repo.write(() => {
    activate(15, 14, "removed");
    collect(dayZero + week * 2);
  });
  expect(history()).toEqual([]);
  expect(has(14)).toBe(false);
  expect(has(12)).toBe(true);
  repo.write(() => activate(16));
  expect(history()).toEqual([16]);
});

it("hides a missing program without displacing an older recoverable release", () => {
  const { repo, id, store, workspace, activate, collect, hash, history, has } = fixture();
  repo.write(() => {
    for (let n = 1; n <= 13; n++) activate(n);
    store.eraseRecord(workspace, "program", `${id}.${hash(8)}`);
    collect(dayZero + week * 2);
  });
  expect(history()).toEqual([13, 12, 11, 10, 9, 7, 6, 5, 4, 3, 2]);
  expect(has(2)).toBe(true);
  expect(has(1)).toBe(false);
});

it("preserves bytes and respects the installation boundary when an activation cannot be decoded", () => {
  const { repo, id, store, workspace, activate, collect, has, history } = fixture();
  repo.write(() => {
    activate(1);
    activate(2, 1, "removed");
    for (let n = 3; n <= 16; n++) activate(n);
    repo.db
      .stmt("UPDATE plugin_records SET data='{' WHERE workspace=? AND kind='activation' AND id=?")
      .run(PLUGIN_HOME, `${id}.2`);
    collect(dayZero + week * 2);
  });
  expect(history()).toEqual([]);
  expect([...store.recoveryGenerations(workspace, id, 3)]).toEqual([16, 15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3]);
  expect(has(3)).toBe(true);
});

it("sweeps other idle installations of the same author before rejecting a build", () => {
  const { repo, workspace, store, owner, hash, program, activate, has } = fixture();
  const now = dayZero + week * 2;
  const put = (n: number) =>
    storeProgram(
      store,
      workspace,
      "pd_other",
      owner,
      {
        runtime: "quickjs-wasm-v1",
        programDigest: hash(n),
        view: false,
        actions: [],
      },
      `program ${n}`,
      now,
    );
  const full = { count: 30, bytes: 64 * 1024 * 1024 };
  const usage = vi.spyOn(store, "usage");
  try {
    repo.write(() => {
      for (let i = 1; i <= 14; i++) activate(i);
      program(33, "w-peer");
      store.saveRecord({
        workspace,
        kind: "program",
        id: `pd_peer.${hash(33)}`,
        owner: "agent:another",
        data: "program 33",
      });
      usage.mockReturnValueOnce(full);
      put(55);
    });
    expect(has(1)).toBe(false);
    expect(has(4)).toBe(true);
    expect(has(55, workspace, "pd_other")).toBe(true);
    expect(has(33, "w-peer")).toBe(false);
    expect(has(33, workspace, "pd_peer")).toBe(true);
    usage.mockReturnValue(full);
    expect(() => repo.write(() => put(56))).toThrow(expect.objectContaining({ code: "quota_exceeded" }));
    expect(has(55, workspace, "pd_other")).toBe(true);
    expect(has(56, workspace, "pd_other")).toBe(false);
  } finally {
    usage.mockRestore();
  }
});

it("retains a release when the clock moved backwards at replacement", () => {
  const { repo, activate, collect, has } = fixture();
  repo.write(() => {
    activate(1, 1, "active", dayZero);
    for (let n = 2; n <= 14; n++) activate(n, n, "active", dayZero - week + n);
    collect(dayZero + week * 2);
  });
  expect(has(1)).toBe(true);
  expect(has(2)).toBe(true);
});

it("repairs an altered program only with the same owner, exact bytes and quota inside the transaction", () => {
  const { store, repo, workspace, id, owner, hash } = fixture();
  const script = { runtime: "quickjs-wasm-v1" as const, view: false, actions: [], programDigest: hash(1) };
  const key = `${id}.${hash(1)}`;
  const record = { workspace, kind: "program" as const, id: key, owner, data: "altered" };
  repo.write(() => store.saveRecord(record));
  const put = (who: string, program: string) =>
    repo.write(() => storeProgram(store, workspace, id, who, script, program, dayZero));
  expect(() => put("peer", "program 1")).toThrow();
  expect(() => put(owner, "program 2")).toThrow();
  const usage = vi.spyOn(store, "usage").mockReturnValue({ bytes: 64 * 1024 * 1024, count: 1 });
  try {
    expect(() => put(owner, "program 1")).toThrow(expect.objectContaining({ code: "quota_exceeded" }));
  } finally {
    usage.mockRestore();
  }
  expect(store.record(workspace, "program", key)).toEqual(record);
  put(owner, "program 1");
  expect(store.record(workspace, "program", key)?.data).toBe("program 1");
});

it("cannot infer expiry from a missing replacement time or a backward clock", () => {
  const { repo, activate, collect, has } = fixture();
  repo.write(() => {
    activate(1, 1, "active", null);
    activate(2, 2, "active", null);
    for (let n = 3; n <= 14; n++) activate(n);
    collect(dayZero - week);
  });
  expect(has(1) && has(2)).toBe(true);
  repo.write(() => collect(dayZero + week * 2));
  expect(has(1)).toBe(true);
  expect(has(2)).toBe(false);
});
