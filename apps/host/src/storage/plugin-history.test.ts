import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
      installation: { installationId: id, workspaceId: workspace, generation, status, digest: digestOf(`plan ${n}`) },
      ...(at === null ? {} : { activatedAt: at }),
      script: { programDigest: hash(n) },
    };
    store.saveRecord({ workspace, owner: "*", kind: "activation", id: `${id}.${generation}`, data }, true);
    store.saveRecord({ workspace, owner: "*", kind: "installation", id, data });
  }
  const collect = (now: number) => store.collectPrograms(workspace, id, now);
  const history = () => [...store.recoveryGenerations(workspace, id)];
  return { id, repo, store, workspace, owner, program, activate, has, hash, collect, history };
}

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
  expect(has(88, "w-peer")).toBe(true);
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
      .run(workspace, `${id}.2`);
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
    expect(has(33, "w-peer")).toBe(true);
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
