import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandOf, CompanionDelegation } from "@ramulus/core";
import { afterEach, expect, it, vi } from "vitest";
import { openDb } from "../../storage/db.ts";
import { Repo } from "../../storage/repo.ts";
import { CommandError } from "../command-error.ts";
import { CompanionDelegationService, type CompanionDelegationServiceDeps } from "./delegation.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanups.splice(0)) close();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function fixture(ids = ["peer"]) {
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  const root = mkdtempSync(join(tmpdir(), "delegation-flow-"));
  writeFileSync(join(root, "a.txt"), "test");
  const scopes = new Map(ids.map((id) => [id, {}]));
  const defaults = { allowCrossHostDelegation: true };
  const companion = {
    companionId: "agent",
    name: "Agent",
    slug: "agent",
    status: "active",
    isPrimary: true,
    workspacePath: root,
  };
  const peerHosts = ids.map((hostId) => ({
    hostId,
    dataEpoch: "e",
    name: hostId,
    enabled: true,
    connection: hostId === "offline" ? "reconnecting" : "live",
  }));
  let row!: CompanionDelegation;
  const catalog = (name: string) => ({ defaults, companions: [{ ...companion, name }] });
  const peers = {
    hasCompanionCapability: (id: string) => scopes.has(id),
    companionCatalogScope: (id: string) => scopes.get(id) ?? null,
    listPeerCompanions: vi.fn(async (id: string, _signal: AbortSignal) => catalog(id)),
    checkCompanionDelivery: vi.fn(async (hostId: string) => scopes.get(hostId)),
    getPeerDelegationStatus: vi
      .fn<(host: string, id: string, signal: AbortSignal) => Promise<CompanionDelegation>>()
      .mockRejectedValue(new CommandError("not_found", "Missing")),
    relayCompanionDelegation: vi.fn<(...args: unknown[]) => Promise<CompanionDelegation>>(),
    downloadPeerDelegationArtifact:
      vi.fn<(host: string, id: string, name: string, signal: AbortSignal) => Promise<{ bytes: Uint8Array }>>(),
    cancelPeerDelegation: vi.fn(async () => {}),
  };
  const wake = vi.fn();
  const kv = new Map<string, unknown>();
  const deps = {
    repo: {
      getKv: (key: string) => kv.get(key) ?? null,
      setKv: (key: string, value: unknown) => kv.set(key, value),
      companionSummaries: () => [companion],
      peerHosts: () => peerHosts,
      companionDelegation: () => row,
      companionDelegations: () => (row ? [row] : []),
      saveCompanionDelegation: (value: CompanionDelegation) => {
        row = value;
      },
      write: (fn: () => void) => fn(),
      afterCommit: (fn: () => void) => fn(),
    },
    hostId: "local",
    dataEpoch: "e",
    hostName: "Local",
    dataDir: root,
    peers,
    getDefaults: () => defaults,
    registry: { getCompanion: () => companion, checkAvailability: () => companion },
    dispatcher: { enqueueMainTurn: wake },
  } as unknown as CompanionDelegationServiceDeps;
  const service = new CompanionDelegationService(deps);
  const load = vi.spyOn(
    service as unknown as { loadRelayAttachmentPayloads: () => unknown },
    "loadRelayAttachmentPayloads",
  );
  const start = () =>
    service.start({
      commandId: "start-test",
      type: "companion.delegate.start",
      fromCompanionId: "agent",
      toCompanion: { companionId: "agent", dataEpoch: "e", hostId: "peer" },
      title: "task",
      brief: "check",
      attachments: [{ name: "a.txt", mime: "text/plain", path: "a.txt" }],
    } as CommandOf<"companion.delegate.start">);
  const cancel = () =>
    service.cancel({
      commandId: "cancel-test",
      type: "companion.delegate.cancel",
      companionId: "agent",
      delegationId: row.delegationId,
    });
  cleanups.push(() => {
    service.close();
    rmSync(root, { force: true, recursive: true });
  });
  return {
    deps,
    wake,
    peers,
    service,
    load,
    scopes,
    catalog,
    start,
    cancel,
    row: () => row,
    receipt: (): CompanionDelegation => ({ ...row, status: "running", version: 2 }),
  };
}

function completionFor(row: CompanionDelegation, names = ["result.txt"]): CompanionDelegation {
  return {
    ...row,
    version: 3,
    status: "completed",
    resultSummary: "Done",
    endedAt: Date.now(),
    resultArtifacts: names.map((name) => ({
      name,
      mime: "text/plain",
      immutableRelPath: `remote/${name}`,
      sizeBytes: 4,
      sha256: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
    })),
  };
}

it("coalesces directory reads in stable order, bounds parallelism and expires slow peers independently", async () => {
  const { peers, service, scopes, catalog } = fixture(["slow", "three", "two", "one", "offline"]);
  let active = 0,
    peak = 0;
  const timedOut: string[] = [];
  peers.listPeerCompanions.mockImplementation(async (id, signal) => {
    peak = Math.max(++active, peak);
    try {
      if (id === "slow" || id === "offline")
        return await new Promise<never>((_, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              timedOut.push(id);
              reject(signal.reason);
            },
            { once: true },
          );
        });
      await new Promise<void>((resolve) => setTimeout(resolve, id === "one" ? 10 : 30));
      return catalog(id);
    } finally {
      active--;
    }
  });
  const first = service.listTargets();
  const other = service.listTargets();
  await vi.advanceTimersByTimeAsync(350);
  const rows = await first;
  expect(rows.map((target) => target.hostId)).toEqual(["local", "three", "two", "one"]);
  expect(await other).toEqual(rows);
  expect(peak).toBe(4);
  expect(peers.listPeerCompanions).toHaveBeenCalledTimes(5);
  expect(timedOut).toEqual([]);
  await vi.advanceTimersByTimeAsync(1650);
  expect(timedOut).toEqual(["slow"]);
  await vi.advanceTimersByTimeAsync(30);
  expect(timedOut).toEqual(["slow", "offline"]);
  expect(active).toBe(0);
  scopes.delete("two");
  peers.listPeerCompanions.mockRejectedValue(new Error("offline"));
  await vi.advanceTimersByTimeAsync(5000);
  const stale = await service.listTargets();
  expect(stale.map((target) => target.hostId)).toEqual(["local", "three", "one"]);
  expect(stale[1]).toMatchObject({ eligible: false, catalogStale: true, catalogUpdatedAt: rows[1]?.catalogUpdatedAt });
  scopes.set("one", {});
  expect((await service.listTargets()).map((t) => t.hostId)).toEqual(["local", "three"]);
  service.close();
  expect(vi.getTimerCount()).toBe(0);
});

it("rechecks peer policy when the defaults event supersedes a read inside the picker deadline", async () => {
  const { service, peers, scopes, catalog } = fixture();
  await service.listTargets();
  const blocked = { ...catalog("peer"), defaults: { allowCrossHostDelegation: false } };
  peers.listPeerCompanions.mockImplementationOnce(async () => catalog("old"));
  peers.listPeerCompanions.mockImplementationOnce(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    return blocked;
  });
  const pending = service.listTargets();
  scopes.set("peer", {});
  service.refreshRemoteCatalog("peer");
  await vi.advanceTimersByTimeAsync(20);
  expect((await pending)[1]).toMatchObject({ eligible: false, name: "peer", catalogStale: false });
  service.close();
  expect(vi.getTimerCount()).toBe(0);
});

it("rechecks peer policy if a completed read is superseded while waiting for a second host", async () => {
  const { service, peers, scopes, catalog } = fixture(["peer", "other"]);
  let calls = 0;
  peers.listPeerCompanions.mockImplementation(async (id) => {
    const replacement = id === "peer" && ++calls > 1;
    if (id === "other" || replacement) await new Promise<void>((resolve) => setTimeout(resolve, replacement ? 70 : 30));
    return { ...catalog(id), defaults: { allowCrossHostDelegation: !replacement } };
  });
  const targets = service.listTargets();
  await vi.advanceTimersByTimeAsync(10);
  scopes.set("peer", {});
  service.refreshRemoteCatalog("peer");
  await vi.advanceTimersByTimeAsync(70);
  expect((await targets).map((t) => [t.hostId, t.eligible])).toEqual([
    ["local", true],
    ["peer", false],
    ["other", true],
  ]);
  service.close();
  expect(vi.getTimerCount()).toBe(0);
});

it("rechecks peer policy after a timeout, joining the original read without blocking offline relay", async () => {
  const { service, peers, catalog } = fixture(["peer", "offline"]);
  await service.listTargets();
  peers.listPeerCompanions.mockImplementation(async (id) => {
    if (id === "offline") throw new Error("unreachable");
    await new Promise<void>((resolve) => setTimeout(resolve, 710));
    return catalog(id);
  });
  const quick = service.listTargets();
  await vi.advanceTimersByTimeAsync(350);
  const rows = await quick;
  expect(rows[1]).toMatchObject({ eligible: false, catalogStale: true, transportMode: "peer_direct" });
  expect(rows[2]).toMatchObject({ eligible: true, catalogStale: true, transportMode: "client_relay" });
  const retry = service.listTargets(true);
  await vi.advanceTimersByTimeAsync(360);
  expect((await retry)[1]).toMatchObject({ eligible: true, catalogStale: false });
  expect(peers.listPeerCompanions.mock.calls.filter(([id]) => id === "peer")).toHaveLength(2);
  service.close();
  expect(vi.getTimerCount()).toBe(0);
});

it("rechecks peer policy once for concurrent pickers without extending the member cache lifetime", async () => {
  const { service, peers, catalog } = fixture();
  await service.listTargets();
  const disabled = catalog("peer");
  disabled.defaults = { allowCrossHostDelegation: false };
  peers.listPeerCompanions.mockResolvedValue(disabled);
  await vi.advanceTimersByTimeAsync(4000);
  const [a, b] = await Promise.all([service.listTargets(), service.listTargets()]);
  expect(a[1]?.eligible).toBe(false);
  expect(b).toEqual(a);
  expect(peers.listPeerCompanions).toHaveBeenCalledTimes(2);
  expect(peers.listPeerCompanions).toHaveBeenLastCalledWith("peer", expect.any(AbortSignal), disabled.companions);
  await vi.advanceTimersByTimeAsync(1001);
  await service.listTargets();
  expect(peers.listPeerCompanions).toHaveBeenLastCalledWith("peer", expect.any(AbortSignal), undefined);
});

it("keeps a slow delivery single-flight across 20 renames, a retry deadline and reconnects", async () => {
  const { peers, service, start, receipt, load, row } = fixture();
  let accept!: (value: CompanionDelegation) => void;
  peers.relayCompanionDelegation.mockRejectedValueOnce(new Error("lost")).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        accept = resolve;
      }),
  );
  await start();
  expect(load).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(100);
  service.resyncPendingDeliveries("peer");
  await vi.advanceTimersByTimeAsync(0);
  for (let i = 0; i < 20; i++) {
    service.refreshRemoteCatalog("peer");
    service.resyncPendingDeliveries("peer");
    await vi.advanceTimersByTimeAsync(50);
  }
  expect(peers.relayCompanionDelegation).toHaveBeenCalledTimes(2);
  expect(load).toHaveBeenCalledTimes(2);
  expect(peers.getPeerDelegationStatus).toHaveBeenCalledOnce();
  accept(receipt());
  await vi.advanceTimersByTimeAsync(60000);
  expect(row().status).toBe("running");
  expect(load).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
});

it("recovers a lost acknowledgement by the original delegation before rereading bytes", async () => {
  const { peers, service, start, receipt, load, row } = fixture();
  peers.relayCompanionDelegation.mockRejectedValueOnce(new Error("lost"));
  await start();
  peers.getPeerDelegationStatus.mockResolvedValueOnce(receipt());
  await vi.advanceTimersByTimeAsync(250);
  expect(peers.getPeerDelegationStatus).toHaveBeenCalledWith("peer", row().delegationId, expect.any(AbortSignal));
  expect(row().status).toBe("running");
  expect(load).toHaveBeenCalledOnce();
  service.resyncPendingDeliveries("peer");
  await vi.advanceTimersByTimeAsync(0);
  expect(peers.getPeerDelegationStatus).toHaveBeenCalledTimes(2);
  expect(peers.relayCompanionDelegation).toHaveBeenCalledOnce();
  expect(row().status).toBe("running");
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["success", "rejection", "lookup", "missing"])(
  "ignores an in-flight %s from the previous peer session and reconciles by GET only",
  async (mode) => {
    const { peers, scopes, start, row, load, service, receipt } = fixture();
    const stale = () => {
      scopes.set("peer", {});
      if (mode === "rejection") throw new CommandError("forbidden", "replaced");
      if (mode === "missing") throw new CommandError("not_found", "missing");
      return { ...receipt(), resultSummary: "stale" };
    };
    const lookup = mode === "lookup" || mode === "missing";
    if (lookup) {
      peers.relayCompanionDelegation.mockRejectedValueOnce(new Error("lost"));
      peers.getPeerDelegationStatus.mockImplementationOnce(async () => stale());
    } else peers.relayCompanionDelegation.mockImplementationOnce(async () => stale());
    await start();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(row().status).toBe("unknown");
    expect(row().resultSummary).not.toBe("stale");
    peers.getPeerDelegationStatus.mockResolvedValueOnce({ ...receipt(), resultSummary: "live" });
    service.resyncPendingDeliveries("peer");
    await vi.advanceTimersByTimeAsync(1);
    expect(row().status).toBe("running");
    expect(peers.getPeerDelegationStatus).toHaveBeenCalledTimes(lookup ? 2 : 1);
    expect(peers.relayCompanionDelegation).toHaveBeenCalledOnce();
    expect(load).toHaveBeenCalledOnce();
  },
);

it("ignores an SSE receipt queued before re-pairing to the same Host and data epoch", async () => {
  const { peers, scopes, start, row, service, receipt } = fixture();
  peers.relayCompanionDelegation.mockImplementationOnce(async () => receipt());
  await start();
  const previous = scopes.get("peer");
  if (!previous) throw new Error("Expected original session");
  const event = { ...receipt(), status: "completed" as const, version: 3 };
  const delayed = Promise.resolve().then(() => service.onPeerDelegationUpdate("peer", event, previous));
  const current = {};
  scopes.set("peer", current);
  await delayed;
  expect(row().status).toBe("running");
  await service.onPeerDelegationUpdate("peer", event, current);
  expect(row().status).toBe("completed");
});

it("ignores a receipt with no artifacts after the peer session is removed", async () => {
  const { peers, scopes, start, row, service, receipt } = fixture();
  peers.relayCompanionDelegation.mockImplementationOnce(async () => receipt());
  await start();
  scopes.delete("peer");
  await service.onPeerDelegationUpdate("peer", { ...receipt(), status: "completed", version: 3 });
  expect(row().status).toBe("running");
});

it("keeps a lost response unknown when the original receipt becomes inaccessible", async () => {
  const { peers, start, row, load, service, receipt } = fixture();
  peers.relayCompanionDelegation.mockRejectedValueOnce(new Error("lost"));
  peers.getPeerDelegationStatus.mockRejectedValueOnce(new CommandError("forbidden", "revoked"));
  await start();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(row().status).toBe("unknown");
  expect(load).toHaveBeenCalledOnce();
  expect(peers.getPeerDelegationStatus).toHaveBeenCalledOnce();
  await service.onPeerDelegationUpdate("peer", receipt());
  expect(row().status).toBe("running");
});

it.each(["running", "cancel", "corrupt"])("orders a completion against %s during an artifact read", async (kind) => {
  const { peers, service, start, cancel, receipt, row } = fixture();
  peers.relayCompanionDelegation.mockRejectedValueOnce(new Error("lost"));
  await start();
  let finish!: (value: { bytes: Uint8Array }) => void;
  peers.downloadPeerDelegationArtifact.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const result = completionFor(receipt());
  const completion = service.onPeerDelegationUpdate("peer", result);
  const signal = peers.downloadPeerDelegationArtifact.mock.calls[0]![3];
  if (kind === "corrupt") {
    finish({ bytes: Buffer.from("oops") });
    await expect(completion).rejects.toMatchObject({ code: "integrity_error" });
    expect(row().status).toBe("unknown");
    expect(row().resultArtifacts).toHaveLength(0);
    return;
  }
  service.resyncPendingDeliveries("peer");
  await service.onPeerDelegationUpdate("peer", result);
  expect(peers.getPeerDelegationStatus).not.toHaveBeenCalled();
  expect(peers.downloadPeerDelegationArtifact).toHaveBeenCalledOnce();
  if (kind === "cancel") await cancel();
  else await service.onPeerDelegationUpdate("peer", receipt());
  expect(signal.aborted).toBe(kind === "cancel");
  finish({ bytes: Buffer.from("test") });
  await completion;
  expect(row().status).toBe(kind === "cancel" ? "cancelled" : "completed");
  expect(row().resultArtifacts).toHaveLength(kind === "cancel" ? 0 : 1);
  expect(peers.relayCompanionDelegation).toHaveBeenCalledOnce();
});

it("reopens a failed result download by ID without replaying a lost POST, even after a 404", async () => {
  const { deps, peers, service, wake, start, row } = fixture();
  peers.relayCompanionDelegation.mockRejectedValueOnce(new Error("lost"));
  await start();
  service.close();
  const original = row();
  const result = completionFor(original, ["first.txt", "second.txt"]);
  const open = () => {
    const db = openDb(join(deps.dataDir, "host.db"));
    const repo = new Repo(db, () => ({ unavailable: null, git: null, branch: null, primary: true, worktree: false }));
    const receiver = new CompanionDelegationService({ ...deps, repo });
    return {
      repo,
      receiver,
      read: () => repo.companionDelegation(original.delegationId)!,
      close: () => {
        receiver.close();
        db.close();
      },
    };
  };
  const first = open();
  try {
    first.repo.write(() => first.repo.saveCompanionDelegation(original));
    peers.downloadPeerDelegationArtifact
      .mockResolvedValueOnce({ bytes: Buffer.from("test") })
      .mockRejectedValueOnce(new CommandError("peer_unavailable", "503"));
    await first.receiver.onPeerDelegationUpdate("peer", result);
    await vi.advanceTimersByTimeAsync(100);
    expect(first.read()).toEqual(original);
    expect(wake).not.toHaveBeenCalled();
  } finally {
    first.close();
  }
  const next = open();
  try {
    next.receiver.resyncPendingDeliveries();
    await vi.advanceTimersByTimeAsync(0);
    expect(peers.getPeerDelegationStatus).toHaveBeenCalledWith("peer", original.delegationId, expect.any(AbortSignal));
    expect(peers.relayCompanionDelegation).toHaveBeenCalledOnce();
    expect(next.read()).toEqual(original);
    // Neither an older event nor an incomplete duplicate can bypass the recorded manifest.
    await next.receiver.onPeerDelegationUpdate("peer", { ...original, status: "running", version: 2 });
    await next.receiver.onPeerDelegationUpdate("peer", { ...result, resultArtifacts: [] });
    expect(next.read()).toEqual(original);
    peers.getPeerDelegationStatus.mockResolvedValueOnce(result);
    peers.downloadPeerDelegationArtifact.mockResolvedValue({ bytes: Buffer.from("test") });
    next.receiver.resyncPendingDeliveries("peer");
    next.receiver.resyncPendingDeliveries("peer");
    await vi.waitFor(() => expect(next.read().status).toBe("completed"));
    await vi.advanceTimersByTimeAsync(100);
    expect(peers.getPeerDelegationStatus).toHaveBeenCalledTimes(2);
    expect(peers.downloadPeerDelegationArtifact.mock.calls.map((call) => call[2])).toEqual([
      "first.txt",
      "second.txt",
      "second.txt",
    ]);
    expect(next.read()).toMatchObject({ status: "completed", version: 3, wakeDispatchedVersion: 3 });
    expect(next.read().resultArtifacts).toHaveLength(2);
    for (const file of next.read().resultArtifacts) {
      expect(file.immutableRelPath).toContain(`/delegations/${original.delegationId}/artifacts/`);
      expect(readFileSync(join(deps.dataDir, file.immutableRelPath), "utf8")).toBe("test");
    }
    await next.receiver.onPeerDelegationUpdate("peer", result);
    next.receiver.resyncPendingDeliveries("peer");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(peers.downloadPeerDelegationArtifact).toHaveBeenCalledTimes(3);
    expect(peers.relayCompanionDelegation).toHaveBeenCalledOnce();
    expect(wake).toHaveBeenCalledOnce();
  } finally {
    next.close();
  }
});

it("bounds and coalesces reconnect lookups across running delegations", async () => {
  const { deps, peers, service, start, receipt } = fixture();
  peers.relayCompanionDelegation.mockImplementationOnce(async () => receipt());
  await start();
  const rows = Array.from({ length: 9 }, (_, i) => ({ ...receipt(), delegationId: `active-${i}` }));
  deps.repo.companionDelegations = () => rows;
  deps.repo.companionDelegation = (id) => rows.find((row) => row.delegationId === id) ?? null;
  let active = 0,
    peak = 0;
  peers.getPeerDelegationStatus.mockImplementation(async (_, id) => {
    peak = Math.max(peak, ++active);
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    active--;
    return deps.repo.companionDelegation(id)!;
  });
  service.resyncPendingDeliveries();
  service.resyncPendingDeliveries("peer");
  await vi.advanceTimersByTimeAsync(100);
  expect(peak).toBe(4);
  expect(peers.getPeerDelegationStatus).toHaveBeenCalledTimes(rows.length);
  expect(peers.relayCompanionDelegation).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it("finds an offline completion on reconnect and retries only the result after a transient download failure", async () => {
  const { peers, service, start, receipt, row, load, wake } = fixture();
  peers.relayCompanionDelegation.mockImplementationOnce(async () => receipt());
  await start();
  await vi.advanceTimersByTimeAsync(6 * 60_000);
  const running = row();
  const result = completionFor(running);
  peers.getPeerDelegationStatus.mockResolvedValue(result);
  peers.downloadPeerDelegationArtifact
    .mockRejectedValueOnce(new CommandError("peer_unavailable", "503"))
    .mockResolvedValueOnce({ bytes: Buffer.from("test") });
  service.resyncPendingDeliveries("other");
  for (let i = 0; i < 20; i++) service.refreshRemoteCatalog("peer");
  await vi.advanceTimersByTimeAsync(0);
  expect(peers.getPeerDelegationStatus).not.toHaveBeenCalled();
  service.resyncPendingDeliveries("peer");
  await vi.advanceTimersByTimeAsync(249);
  expect(row()).toEqual(running);
  expect(wake).not.toHaveBeenCalled();
  expect(peers.downloadPeerDelegationArtifact).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(51);
  expect(row()).toMatchObject({ status: "completed", version: 3, wakeDispatchedVersion: 3 });
  expect(peers.getPeerDelegationStatus).toHaveBeenCalledTimes(2);
  expect(peers.downloadPeerDelegationArtifact).toHaveBeenCalledTimes(2);
  expect(peers.relayCompanionDelegation).toHaveBeenCalledOnce();
  expect(load).toHaveBeenCalledOnce();
  expect(wake).toHaveBeenCalledOnce();
});

it.each(["cancel", "duplicate", "newer"] as const)(
  "honors a %s after a failed result GET without letting a delayed retry overwrite it",
  async (event) => {
    const { peers, service, start, receipt, row, cancel, wake } = fixture();
    peers.relayCompanionDelegation.mockImplementationOnce(async () => receipt());
    await start();
    const result = completionFor(row());
    peers.downloadPeerDelegationArtifact.mockRejectedValueOnce(new Error("offline"));
    await service.onPeerDelegationUpdate("peer", result);
    expect(row()).toMatchObject({ status: "running", version: 2, resultArtifacts: [] });
    if (event === "cancel") await cancel();
    if (event === "newer")
      await service.onPeerDelegationUpdate("peer", { ...result, version: 4, status: "failed", resultArtifacts: [] });
    peers.downloadPeerDelegationArtifact.mockResolvedValueOnce({ bytes: Buffer.from("test") });
    await service.onPeerDelegationUpdate("peer", result);
    await service.onPeerDelegationUpdate("peer", result);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(row().status).toBe(event === "cancel" ? "cancelled" : event === "newer" ? "failed" : "completed");
    expect(row().resultArtifacts).toHaveLength(event === "duplicate" ? 1 : 0);
    expect(peers.downloadPeerDelegationArtifact).toHaveBeenCalledTimes(event === "duplicate" ? 2 : 1);
    expect(peers.getPeerDelegationStatus).not.toHaveBeenCalled();
    expect(peers.relayCompanionDelegation).toHaveBeenCalledOnce();
    expect(wake).toHaveBeenCalledTimes(event === "cancel" ? 0 : 1);
    expect(vi.getTimerCount()).toBe(0);
  },
);

it("bounds automatic artifact recovery and still accepts the original receipt later", async () => {
  const { peers, service, start, receipt, row, wake } = fixture();
  peers.relayCompanionDelegation.mockImplementationOnce(async () => receipt());
  await start();
  const result = completionFor(row());
  peers.getPeerDelegationStatus.mockResolvedValue(result);
  peers.downloadPeerDelegationArtifact.mockRejectedValue(new CommandError("peer_unavailable", "503"));
  await service.onPeerDelegationUpdate("peer", result);
  await vi.advanceTimersByTimeAsync(6 * 60_000);
  expect(peers.getPeerDelegationStatus).toHaveBeenCalledTimes(12);
  expect(peers.downloadPeerDelegationArtifact).toHaveBeenCalledTimes(13);
  expect(peers.relayCompanionDelegation).toHaveBeenCalledOnce();
  expect(wake).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
  peers.downloadPeerDelegationArtifact.mockResolvedValueOnce({ bytes: Buffer.from("test") });
  await service.onPeerDelegationUpdate("peer", result);
  await vi.advanceTimersByTimeAsync(100);
  expect(row().status).toBe("completed");
  expect(wake).toHaveBeenCalledOnce();
});

it("discards a download from a superseded grant and rechecks the result on reconnect", async () => {
  const { peers, service, scopes, start, receipt, row, wake } = fixture();
  peers.relayCompanionDelegation.mockImplementationOnce(async () => receipt());
  await start();
  const result = completionFor(row());
  peers.downloadPeerDelegationArtifact.mockResolvedValue({ bytes: Buffer.from("test") });
  const first = service.onPeerDelegationUpdate("peer", result);
  scopes.set("peer", {});
  await first;
  expect(row()).toMatchObject({ status: "running", resultArtifacts: [] });
  expect(wake).not.toHaveBeenCalled();
  peers.getPeerDelegationStatus.mockResolvedValueOnce(result);
  service.resyncPendingDeliveries("peer");
  await vi.advanceTimersByTimeAsync(100);
  expect(row().status).toBe("completed");
  expect(peers.downloadPeerDelegationArtifact).toHaveBeenCalledTimes(2);
  expect(wake).toHaveBeenCalledOnce();
});

it.each(["cancel", "sse"])("a %s wins over late transport failure and clears retries", async (kind) => {
  const { peers, service, start, cancel, receipt, row } = fixture();
  let fail!: (err: Error) => void;
  peers.relayCompanionDelegation.mockImplementationOnce(
    () =>
      new Promise((_, reject) => {
        fail = reject;
      }),
  );
  const task = start();
  await vi.advanceTimersByTimeAsync(0);
  const signal = peers.relayCompanionDelegation.mock.calls[0]![2] as AbortSignal;
  if (kind === "cancel") await cancel();
  else await service.onPeerDelegationUpdate("peer", receipt());
  expect(signal.aborted).toBe(true);
  fail(new CommandError("forbidden", "late error"));
  await task;
  expect(row().status).toBe(kind === "cancel" ? "cancelled" : "running");
  expect(vi.getTimerCount()).toBe(0);
});

it("checks live authorization even with a fresh target and stops permanently denied work before attachment reads", async () => {
  const { peers, service, start, load, row } = fixture();
  expect((await service.listTargets())[1]?.eligible).toBe(true);
  peers.checkCompanionDelivery.mockRejectedValueOnce(new CommandError("forbidden", "revoked"));
  await start();
  expect(row()).toMatchObject({ status: "failed", resultSummary: "revoked" });
  expect(load).not.toHaveBeenCalled();
  expect(peers.relayCompanionDelegation).not.toHaveBeenCalled();
  service.close();
  expect(vi.getTimerCount()).toBe(0);
});

it("bounds retries, keeps an unconfirmed result distinct from failure and accepts only the original peer's receipt", async () => {
  const { service, peers, start, row, receipt } = fixture();
  peers.relayCompanionDelegation.mockRejectedValue(new Error("lost"));
  await start();
  await vi.advanceTimersByTimeAsync(6 * 60_000);
  expect(row().status).toBe("unknown");
  expect(peers.relayCompanionDelegation).toHaveBeenCalledTimes(13);
  expect(peers.getPeerDelegationStatus).toHaveBeenCalledTimes(12);
  service.resyncPendingDeliveries("peer");
  await vi.advanceTimersByTimeAsync(1000);
  expect(peers.relayCompanionDelegation).toHaveBeenCalledTimes(13);
  await service.onPeerDelegationUpdate("peer", {
    ...receipt(),
    toCompanion: { ...row().toCompanion, dataEpoch: "changed" },
  });
  expect(row().status).toBe("unknown");
  await service.onPeerDelegationUpdate("peer", receipt());
  expect(row().status).toBe("running");
  expect(vi.getTimerCount()).toBe(0);
});

it("discards a late directory read after a scope change and stops slow reads when the service closes", async () => {
  const { service, peers, scopes, catalog } = fixture();
  let resolve!: (value: ReturnType<typeof catalog>) => void;
  let aborted = 0;
  peers.listPeerCompanions.mockImplementation(
    (_id, signal) =>
      new Promise((done) => {
        resolve = done;
        signal.addEventListener(
          "abort",
          () => {
            aborted++;
          },
          { once: true },
        );
      }),
  );
  const old = service.listTargets();
  const finishOld = resolve;
  scopes.set("peer", {});
  const fresh = service.listTargets();
  finishOld(catalog("other grant"));
  expect((await old).map((t) => t.hostId)).toEqual(["local"]);
  service.close();
  expect((await fresh).map((t) => t.hostId)).toEqual(["local"]);
  expect(aborted).toBe(2);
  expect(vi.getTimerCount()).toBe(0);
});
