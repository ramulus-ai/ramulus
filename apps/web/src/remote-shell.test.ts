// @vitest-environment happy-dom
import {
  createHostClient,
  createHostDirectoryStore,
  encodeHostInvitation,
  encodeHostInvitationWebLink,
  type HostDirectory,
  parseHostInviteInput,
} from "@ramulus/client";
import type { CachedHostTree, HostBindingsDocument, HostInvitation, RemoteHostBinding } from "@ramulus/core";
import { preloadSavedConversation } from "@ramulus/workbench-ui";
import { describe, expect, it, vi } from "vitest";
import {
  createWebBindingsStorage,
  createWebRemoteHosts,
  detectBrowserNetworkType,
  resumePairedApp,
  watchLocalPairing,
} from "./remote-shell.ts";
import { detectWebRemoteMode } from "./web-launch.ts";

function sampleInvitation(): HostInvitation {
  return {
    id: "inv-web-1",
    code: "A".repeat(43),
    hostId: "host-mac-1",
    dataEpoch: "epoch-1",
    publicKey: "MCowBQYDK2VwAyEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    routes: [
      {
        kind: "relay",
        origin: "wss://relay.example.com",
        hostPublicKey: "K".repeat(43),
        accessToken: "T".repeat(43),
      },
    ],
    expiresAt: Date.now() + 600_000,
  };
}

describe("Web/H5 zero-install Remote Relay shell", () => {
  it("distinguishes a connectivity change from a new bandwidth estimate", () => {
    const connection = { effectiveType: "3g", type: "" };
    vi.stubGlobal("navigator", { onLine: true, connection });
    try {
      expect(detectBrowserNetworkType()).toBe("unknown");
      connection.effectiveType = "4g";
      expect(detectBrowserNetworkType()).toBe("unknown");
      connection.type = "cellular";
      expect(detectBrowserNetworkType()).toBe("cellular");
      connection.type = "wifi";
      expect(detectBrowserNetworkType()).toBe("wifi");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  function sampleBinding(source: HostInvitation) {
    return {
      ...source,
      name: "This computer",
      routes: [{ kind: "lan" as const, origin: "http://127.0.0.1:15417" }],
      mode: "auto" as const,
      token: "T".repeat(43),
      grant: {
        id: "grant-1",
        devicePublicKey: "D".repeat(43),
        name: "Test browser",
        expiresAt: source.expiresAt,
        scope: "all_workspaces" as const,
        capabilities: ["read" as const],
        paths: ["lan" as const],
        workspaceIds: [],
        revokedAt: null,
      },
    };
  }

  function fallback(binding: ReturnType<typeof sampleBinding>): CachedHostTree {
    return {
      observedAt: Date.now(),
      grantId: binding.grant.id,
      tree: {
        host: {
          id: binding.hostId,
          dataEpoch: binding.dataEpoch,
          name: "Paired",
          version: "1",
          kind: "remote",
          status: "online",
        },
        executors: [],
        agents: [],
        projects: [],
        workspaces: [],
      },
    };
  }

  it.each([1, 8, 32])(
    "avoids synchronous tree reads and writes after SDK commits for %i paired Hosts",
    async (count) => {
      const hosts = Array.from({ length: count }, (_, index) => ({
        binding: { ...sampleBinding(sampleInvitation()), hostId: `h-${index}` },
        enabled: true,
      }));
      const storage = { load: vi.fn(() => ({ hosts, pending: null })), save: vi.fn(), clear: vi.fn() };
      const manager = createWebRemoteHosts({} as HostDirectory, storage, { initialBindings: { hosts, pending: null } });
      for (let revision = 0; revision < 4; revision++) {
        for (const { binding } of hosts) manager.saveTree(binding, undefined, Date.now());
        manager.flushTrees();
        await Promise.resolve();
      }
      expect(storage.load).not.toHaveBeenCalled();
      expect(storage.save).not.toHaveBeenCalled();
      await manager.saveBindings(hosts);
      expect(storage.save).toHaveBeenCalledOnce();
      expect(storage.save).toHaveBeenCalledWith({ hosts, pending: null });
    },
  );

  it.each(["commit", "write", "alias", "alias-commit", "alias-write", "retry-commit"])(
    "preserves an unseen same-millisecond fallback across a stale %s",
    async (operation) => {
      const key = "ramulus.test.web.fallback.equal";
      const binding = sampleBinding(sampleInvitation());
      const row = { binding, enabled: true };
      const previous = fallback(binding);
      const newer = fallback(binding);
      newer.observedAt = previous.observedAt;
      newer.tree.host.name = "Updated";
      const storage = createWebBindingsStorage(key);
      storage.save({ hosts: [{ ...row, cached: previous }], pending: null });
      const tab = () =>
        createWebRemoteHosts({} as HostDirectory, createWebBindingsStorage(key), {
          initialBindings: storage.load(),
        });
      const a = tab();
      const b = tab();
      try {
        if (operation === "write") a.saveTree(binding, previous);
        b.saveTree(binding, newer);
        b.flushTrees();
        await vi.waitFor(() => expect(storage.load().hosts[0]?.cached).toEqual(newer));

        if (operation === "commit" || operation === "retry-commit") a.saveTree(binding, undefined, previous.observedAt);
        a.flushTrees();
        // The edit waits for this tab's queued work and must merge the durable winner.
        await a.saveBindings([{ ...row, binding: { ...binding, alias: "Desk" } }]);
        if (operation === "alias-commit" || operation === "retry-commit") {
          a.saveTree(binding, undefined, previous.observedAt);
        }
        if (operation === "alias-write") a.saveTree(binding, previous);
        a.flushTrees();
        // A second alias edit is a barrier behind the stale callback.
        await a.saveBindings([{ ...row, binding: { ...binding, alias: "Desk" } }]);
        expect(storage.load().hosts[0]).toMatchObject({ cached: newer, binding: { alias: "Desk" } });
        a.saveTree(binding, undefined, newer.observedAt + 1);
        await vi.waitFor(() => expect(storage.load().hosts[0]?.cached).toBeUndefined());
      } finally {
        storage.clear();
      }
    },
  );

  it("keeps queued and in-flight fallbacks on an ambiguous commit and ignores invalid callbacks", async () => {
    const storage = createWebBindingsStorage("ramulus.test.web.fallback.inflight");
    const binding = sampleBinding(sampleInvitation());
    const row = { binding, enabled: true };
    storage.save({ hosts: [row], pending: null });
    const manager = createWebRemoteHosts({} as HostDirectory, storage, { initialBindings: storage.load() });
    const cached = fallback(binding);
    try {
      manager.saveTree(binding, cached);
      manager.saveTree(binding, undefined, cached.observedAt);
      manager.flushTrees();
      manager.saveTree(binding, undefined, cached.observedAt);
      manager.saveTree({ ...binding, token: "B".repeat(43) }, { ...cached, observedAt: cached.observedAt + 1 });
      manager.saveTree(binding, { ...cached, grantId: "other", observedAt: cached.observedAt + 1 });
      manager.flushTrees();
      await manager.saveBindings([row]);
      expect(storage.load().hosts[0]?.cached).toEqual(cached);
    } finally {
      storage.clear();
    }
  });

  it.each(["commit", "invalidate", "revoke", "remove", "expire"])(
    "rejects stale writes after %s and accepts a fresh authorized fallback",
    async (operation) => {
      const storage = createWebBindingsStorage("ramulus.test.web.fallback.rebuild");
      const binding = sampleBinding(sampleInvitation());
      const row = { binding, enabled: true };
      const cached = fallback(binding);
      storage.save({ hosts: [{ ...row, cached }], pending: null });
      const tab = () => createWebRemoteHosts({} as HostDirectory, storage, { initialBindings: storage.load() });
      const a = tab();
      const b = tab();
      try {
        a.saveTree(binding, cached);
        if (operation === "commit") b.saveTree(binding, undefined, cached.observedAt);
        if (operation === "invalidate") b.saveTree(binding, undefined);
        if (operation === "remove") await b.saveBindings([]);
        if (operation === "revoke" || operation === "expire") {
          const change = operation === "expire" ? { expiresAt: Date.now() - 1 } : { revokedAt: Date.now() };
          await b.saveBindings([{ ...row, binding: { ...binding, grant: { ...binding.grant, ...change } } }]);
        }
        await b.saveBindings([row]);
        expect(storage.load().hosts[0]?.cached).toBeUndefined();
        a.flushTrees();
        if (operation !== "commit") {
          await expect(a.saveBindings([row])).rejects.toMatchObject({ code: "host_connections_changed" });
        } else {
          await a.saveBindings([row]);
        }
        expect(storage.load().hosts[0]?.cached).toBeUndefined();
        const fresh = { ...cached, observedAt: cached.observedAt + 1 };
        b.saveTree(binding, fresh);
        b.flushTrees();
        await b.saveBindings([row]);
        expect(storage.load().hosts[0]?.cached).toEqual(fresh);
        if (operation !== "commit") {
          a.saveTree(binding, undefined);
          await expect(a.saveBindings([row])).rejects.toMatchObject({ code: "host_connections_changed" });
          expect(storage.load().hosts[0]?.cached).toEqual(fresh);
        }
      } finally {
        storage.clear();
      }
    },
  );

  it("fences delayed callbacks within one tab before and after rebuilding the same grant", async () => {
    const storage = createWebBindingsStorage("ramulus.test.web.fallback.same-tab");
    const binding = sampleBinding(sampleInvitation());
    const row = { binding, enabled: true };
    const cached = fallback(binding);
    const initialBindings = { hosts: [row], pending: null };
    storage.save(initialBindings);
    const manager = createWebRemoteHosts({} as HostDirectory, storage, { initialBindings });
    try {
      manager.saveTree(binding, undefined, cached.observedAt + 1);
      manager.saveTree(binding, cached);
      manager.flushTrees();
      await manager.saveBindings([row]);
      expect(storage.load().hosts[0]?.cached).toBeUndefined();

      manager.saveTree(binding, undefined);
      await vi.waitFor(() => expect(storage.load().hosts[0]?.offlineGeneration).toBeDefined());
      manager.saveTree(binding, cached);
      manager.flushTrees();
      await manager.saveBindings([row]);
      expect(storage.load().hosts[0]?.cached).toBeUndefined();

      await manager.saveBindings([]);
      const renewed = { ...binding };
      const next = { ...row, binding: renewed };
      await manager.saveBindings([next]);
      manager.saveTree(renewed, cached);
      manager.flushTrees();
      await manager.saveBindings([next]);
      manager.saveTree(binding, undefined);
      await manager.saveBindings([next]);
      expect(storage.load().hosts[0]?.cached).toEqual(cached);
    } finally {
      storage.clear();
    }
  });

  it("ignores an old expiry callback after renewal and rejects a stale edit after logout", async () => {
    const storage = createWebBindingsStorage("ramulus.test.web.fallback.renew");
    const binding = sampleBinding(sampleInvitation());
    const row = { binding, enabled: true };
    const cached = fallback(binding);
    storage.save({ hosts: [{ ...row, cached }], pending: null });
    const tab = () => createWebRemoteHosts({} as HostDirectory, storage, { initialBindings: storage.load() });
    const a = tab();
    const b = tab();
    try {
      const renewed = { ...binding, grant: { ...binding.grant, expiresAt: binding.grant.expiresAt + 10_000 } };
      await b.saveBindings([{ ...row, binding: renewed }]);
      a.saveTree(binding, undefined);
      await expect(a.saveBindings([row])).rejects.toMatchObject({ code: "host_connections_changed" });
      expect(storage.load().hosts[0]?.cached).toEqual(cached);
      await b.saveBindings([]);
      await expect(a.saveBindings([row])).rejects.toMatchObject({ code: "host_connections_changed" });
      expect(storage.load().hosts).toEqual([]);
    } finally {
      storage.clear();
    }
  });

  it("preserves another tab's newer fallback across a late commit and an alias edit", async () => {
    const binding = sampleBinding(sampleInvitation());
    const newer = fallback(binding);
    newer.tree.host.name = "New offline tree";
    const initial = { ...fallback(binding), observedAt: newer.observedAt - 2 };
    const storage = createWebBindingsStorage("ramulus.test.web.fallback.tabs");
    storage.save({ hosts: [{ binding, enabled: true, cached: initial }], pending: null });
    const tab = () => createWebRemoteHosts({} as HostDirectory, storage, { initialBindings: storage.load() });
    const a = tab();
    const b = tab();
    try {
      b.saveTree(binding, newer);
      b.flushTrees();
      await vi.waitFor(() => expect(storage.load().hosts[0]?.cached).toEqual(newer));

      const save = vi.spyOn(storage, "save");
      a.saveTree(binding, undefined, newer.observedAt - 1);
      const renamed = { ...binding, alias: "Desk" };
      // The alias save runs behind the commit in this tab's queue.
      await a.saveBindings([{ binding: renamed, enabled: true }]);
      expect(save).toHaveBeenCalledOnce();
      expect(storage.load().hosts[0]).toMatchObject({ binding: { alias: "Desk" }, cached: newer });

      a.saveTree(renamed, undefined, newer.observedAt);
      await vi.waitFor(() => expect(storage.load().hosts[0]?.cached).toBeUndefined());
    } finally {
      storage.clear();
    }
  });

  it("keeps a queued fallback ahead of older writes and commits until authorization is lost", async () => {
    const binding = sampleBinding(sampleInvitation());
    const newer = fallback(binding);
    const older = { ...newer, observedAt: newer.observedAt - 1 };
    const row = { binding, enabled: true };
    const storage = createWebBindingsStorage("ramulus.test.web.fallback.queue");
    storage.save({ hosts: [row], pending: null });
    const manager = createWebRemoteHosts({} as HostDirectory, storage, { initialBindings: storage.load() });
    try {
      manager.saveTree(binding, newer);
      manager.saveTree(binding, older);
      manager.saveTree(binding, undefined, older.observedAt);
      manager.flushTrees();
      await vi.waitFor(() => expect(storage.load().hosts[0]?.cached).toEqual(newer));
      manager.saveTree(binding, { ...newer, observedAt: newer.observedAt + 1 });
      manager.saveTree(binding, undefined);
      manager.flushTrees();
      await vi.waitFor(() => expect(storage.load().hosts[0]?.cached).toBeUndefined());
    } finally {
      storage.clear();
    }
  });

  it("purges an unseen fallback on authorization loss only for the same owner", async () => {
    const binding = sampleBinding(sampleInvitation());
    const row = { binding, enabled: true };
    const cached = fallback(binding);
    const storage = createWebBindingsStorage("ramulus.test.web.fallback.purge");
    const manager = createWebRemoteHosts({} as HostDirectory, storage, {
      initialBindings: { hosts: [row], pending: null },
    });
    try {
      storage.save({ hosts: [{ ...row, cached }], pending: null });
      manager.saveTree({ ...binding, token: "B".repeat(43) }, undefined);
      await Promise.resolve();
      expect(storage.load().hosts[0]?.cached).toEqual(cached);
      manager.saveTree(binding, undefined);
      await vi.waitFor(() => expect(storage.load().hosts[0]?.cached).toBeUndefined());
    } finally {
      storage.clear();
    }
  });

  it("retains legacy trees offline until a commit, falls back on IDB failure and rejects delayed writes after logout", async () => {
    const binding = sampleBinding(sampleInvitation());
    const row = { binding, enabled: true };
    const cached = fallback(binding);
    const storage = createWebBindingsStorage("ramulus.test.web.fallback");
    storage.save({ hosts: [{ ...row, cached }], pending: null });
    const manager = createWebRemoteHosts({} as HostDirectory, storage, { initialBindings: storage.load() });
    try {
      expect(storage.load().hosts[0]?.cached).toEqual(cached);
      manager.saveTree(binding, undefined, cached.observedAt);
      await vi.waitFor(() => expect(storage.load().hosts[0]?.cached).toBeUndefined());
      manager.saveTree(binding, cached);
      manager.flushTrees();
      await vi.waitFor(() => expect(storage.load().hosts[0]?.cached).toEqual(cached));
      for (const changed of [
        { ...binding, token: "B".repeat(43) },
        { ...binding, dataEpoch: "new" },
        { ...binding, grant: { ...binding.grant, id: "other" } },
        { ...binding, grant: { ...binding.grant, paths: ["relay" as const] } },
        { ...binding, grant: { ...binding.grant, agentDispatchWorkspaceIds: ["new"] } },
        { ...binding, grant: { ...binding.grant, revokedAt: Date.now() } },
        { ...binding, grant: { ...binding.grant, expiresAt: Date.now() - 1 } },
      ]) {
        manager.saveTree(binding, cached);
        await manager.saveBindings([{ binding: changed, enabled: true }]);
        manager.flushTrees();
        await manager.saveBindings([{ binding: changed, enabled: true }]);
        expect(storage.load().hosts[0]?.cached).toBeUndefined();
        await manager.saveBindings([row]);
      }
      manager.saveTree(binding, cached);
      manager.saveTree({ ...binding, token: "B".repeat(43) }, undefined);
      manager.flushTrees();
      await vi.waitFor(() => expect(storage.load().hosts[0]?.cached).toEqual(cached));
      manager.saveTree(binding, cached);
      storage.clear();
      manager.flushTrees();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(storage.load().hosts).toEqual([]);
    } finally {
      storage.clear();
    }
  });

  it("commits the offline cache generation with a scope change before any cache cleanup", async () => {
    const binding = sampleBinding(sampleInvitation());
    const storage = createWebBindingsStorage("ramulus.test.web.binding.generation");
    const boot = () => createWebRemoteHosts({} as HostDirectory, storage, { initialBindings: storage.load() });
    storage.clear();
    try {
      const manager = boot();
      const save = (next: RemoteHostBinding) => manager.saveBindings([{ binding: next, enabled: true }]);
      await save(binding);
      const first = manager.treeGeneration(binding);
      expect(first).toBeTruthy();
      await save({ ...binding, alias: "Renamed" });
      expect(boot().treeGeneration(binding)).toBe(first);
      const narrow = { ...binding, grant: { ...binding.grant, agentDispatchWorkspaceIds: ["allowed"] } };
      await save(narrow);
      const restarted = boot();
      expect(restarted.treeGeneration(narrow)).toBeTruthy();
      expect(restarted.treeGeneration(narrow)).not.toBe(first);
      expect(restarted.treeGeneration(binding)).toBeUndefined();
    } finally {
      storage.clear();
    }
  });

  it("restores an offline tree across alias changes and drops it when the dispatch scope changes", async () => {
    const binding = sampleBinding(sampleInvitation());
    const cached = fallback(binding);
    cached.tree.projects.push({ id: "one", name: "Private", personal: false, createdAt: 1 });
    const network = vi.fn(async () => {
      throw Error("Unexpected network request");
    });
    const store = createHostDirectoryStore(
      createHostClient({ baseUrl: "https://example.invalid", fetch: network }),
      () => network,
      { remoteOnly: true, initialHosts: [{ binding, cached, enabled: false }] },
    );
    try {
      // Simulate a binding document that still carries the previous offline tree.
      const replace = (next: typeof binding) =>
        store.directory.replaceBindings?.([{ binding: next, enabled: false, cached }]);
      expect(store.getState().projects).toHaveLength(1);
      await replace({ ...binding, name: "Alias" });
      expect(store.getState().projects).toHaveLength(1);
      const grant = { ...binding.grant, agentDispatchWorkspaceIds: ["changed"] };
      await replace({ ...binding, grant });
      expect(store.getState().projects).toHaveLength(0);
      expect(network).not.toHaveBeenCalled();
    } finally {
      store.dispose?.();
    }
  });

  it.each(["add", "replaceBindings"] as const)("honors offline grant lifetimes through %s", async (method) => {
    vi.useFakeTimers();
    const binding = sampleBinding(sampleInvitation());
    const withExpiry = (ms: number) => ({ ...binding, grant: { ...binding.grant, expiresAt: Date.now() + ms } });
    const network = vi.fn(async () => {
      throw Error("Unexpected network request");
    });
    const store = createHostDirectoryStore(
      createHostClient({ baseUrl: "https://example.invalid", fetch: network }),
      () => network,
      { remoteOnly: true, initialHosts: [{ binding: withExpiry(1000), enabled: false, cached: fallback(binding) }] },
    );
    try {
      const replace = (ms: number) =>
        method === "add"
          ? store.directory.add(withExpiry(ms), false)
          : store.directory.replaceBindings!([{ binding: withExpiry(ms), enabled: false, cached: fallback(binding) }]);
      expect(store.directory.hostState?.(binding.hostId)?.host?.id).toBe(binding.hostId);
      await replace(5000);
      await vi.advanceTimersByTimeAsync(1100);
      expect(store.directory.hostState?.(binding.hostId)?.host?.id).toBe(binding.hostId);
      await replace(100);
      await vi.advanceTimersByTimeAsync(101);
      expect(store.directory.hostState?.(binding.hostId)?.connection).toBe("unauthorized");
      expect(store.directory.hostState?.(binding.hostId)?.host).toBeFalsy();
      // Extending the same token after expiry starts with no trusted offline tree.
      await replace(5000);
      expect(store.directory.hostState?.(binding.hostId)?.connection).not.toBe("unauthorized");
      expect(store.directory.hostState?.(binding.hostId)?.host).toBeFalsy();
      expect(network).not.toHaveBeenCalled();
    } finally {
      store.dispose?.();
      vi.useRealTimers();
    }
  });

  it("retries quota-limited localStorage with the binding and pending state intact", () => {
    const binding = sampleBinding(sampleInvitation());
    const storage = createWebBindingsStorage("ramulus.test.web.quota");
    const backend = globalThis.localStorage;
    const put = vi.fn(backend.setItem.bind(backend)).mockImplementationOnce(() => {
      throw new DOMException("quota", "QuotaExceededError");
    });
    vi.stubGlobal("localStorage", { getItem: backend.getItem.bind(backend), setItem: put });
    try {
      storage.save({ hosts: [{ binding, enabled: true, cached: fallback(binding) }], pending: null });
      expect(put).toHaveBeenCalledTimes(2);
      expect(storage.load().hosts[0]?.binding.hostId).toBe(binding.hostId);
      expect(storage.load().hosts[0]?.cached).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
      storage.clear();
    }
  });

  it("opens the installed app at a paired workspace without suppressing browser or recovery flows", () => {
    const binding = sampleBinding(sampleInvitation());
    const doc: HostBindingsDocument = { hosts: [{ binding, enabled: true }], pending: null };
    expect(resumePairedApp(doc, "installed")).toBe(true);
    expect(resumePairedApp(doc, "ready")).toBe(false);
    expect(resumePairedApp(doc, "manual")).toBe(false);
    expect(resumePairedApp(doc, undefined)).toBe(false);
    expect(resumePairedApp({ ...doc, hosts: [] }, "installed")).toBe(false);
    expect(resumePairedApp({ ...doc, hosts: [{ binding, enabled: false }] }, "installed")).toBe(false);
    expect(
      resumePairedApp(
        { ...doc, pendingRotation: { hostId: binding.hostId, grantId: binding.grant.id, token: "U".repeat(43) } },
        "installed",
      ),
    ).toBe(false);
    for (const change of [{ expiresAt: Date.now() - 1 }, { revokedAt: Date.now() }]) {
      const invalid = { ...binding, grant: { ...binding.grant, ...change } };
      expect(resumePairedApp({ ...doc, hosts: [{ binding: invalid, enabled: true }] }, "installed")).toBe(false);
    }
  });

  it("resumes only once for a committed, active local grant and stops watching on cleanup", () => {
    const source = sampleInvitation();
    const binding = sampleBinding(source);
    const row = { binding, enabled: true };
    const storage = createWebBindingsStorage("ramulus.test.handoff");
    const resume = vi.fn();
    const stop = watchLocalPairing(storage, resume);
    const signal = (hosts: HostBindingsDocument["hosts"], key = "ramulus.web.remoteBindings.v1") => {
      storage.save({ hosts, pending: null });
      window.dispatchEvent(new StorageEvent("storage", { key }));
    };
    try {
      signal([]);
      signal([row], "other-key");
      signal([{ ...row, enabled: false }]);
      signal([{ ...row, binding: { ...binding, routes: source.routes } }]);
      storage.save({
        hosts: [row],
        pending: {
          invitation: source,
          name: binding.name,
          input: {
            id: source.id,
            code: source.code,
            name: binding.name,
            devicePublicKey: binding.grant.devicePublicKey,
            deviceToken: binding.token,
            proof: "P".repeat(43),
          },
        },
      });
      window.dispatchEvent(new Event("pageshow"));
      storage.save({
        hosts: [row],
        pending: null,
        pendingRotation: { hostId: source.hostId, grantId: binding.grant.id, token: "U".repeat(43) },
      });
      window.dispatchEvent(new Event("pageshow"));
      signal([{ ...row, binding: { ...binding, grant: { ...binding.grant, revokedAt: Date.now() } } }]);
      expect(resume).not.toHaveBeenCalled();
      signal([{ ...row, binding: { ...binding, grant: { ...binding.grant, expiresAt: Date.now() - 1 } } }]);
      signal([row, { ...row, binding: { ...binding, hostId: "other" } }]);
      expect(resume).not.toHaveBeenCalled();
      signal([row]);
      signal([row]);
      expect(resume).toHaveBeenCalledOnce();
      expect(resume).toHaveBeenCalledWith(storage.load());
      watchLocalPairing(storage, resume)();
      signal([row]);
      expect(resume).toHaveBeenCalledOnce();
    } finally {
      stop();
      storage.clear();
    }
  });

  it("stops observing after the invitation window and tolerates unreadable browser storage", () => {
    vi.useFakeTimers();
    const load = vi.fn(() => {
      throw new Error("storage unavailable");
    });
    const resume = vi.fn();
    const stop = watchLocalPairing({ load, save: vi.fn(), clear: vi.fn() }, resume);
    try {
      window.dispatchEvent(new Event("pageshow"));
      expect(load).toHaveBeenCalledOnce();
      vi.advanceTimersByTime(10 * 60_000);
      window.dispatchEvent(new Event("pageshow"));
      expect(load).toHaveBeenCalledOnce();
      expect(resume).not.toHaveBeenCalled();
    } finally {
      stop();
      vi.useRealTimers();
    }
  });

  it("encodes and detects universal /invite#<payload> URLs without leaking payloads to server paths", () => {
    const inv = sampleInvitation();
    const webUrl = encodeHostInvitationWebLink(inv, "https://relay.example.com");
    expect(webUrl).toMatch(/^https:\/\/relay\.example\.com\/invite#[A-Za-z0-9_-]+$/);

    // Universal URL parses identically in client SDK (used by both Mobile App and Web Remote shell)
    const parsed = parseHostInviteInput(webUrl);
    expect(parsed.kind).toBe("invitation");
    if (parsed.kind === "invitation") {
      expect(parsed.invitation.hostId).toBe("host-mac-1");
      expect(parsed.invitation.routes[0]?.kind).toBe("relay");
    }

    const url = new URL(webUrl);
    const detected = detectWebRemoteMode(
      { href: url.href, pathname: url.pathname, search: url.search, hash: url.hash },
      { querySelector: () => null },
      undefined,
    );
    expect(detected.remote).toBe(true);
    expect(detected.initialInvite).toBe(encodeHostInvitation(inv));
  });

  it("stays in same-origin mode for normal Host root and /pair#<code> URLs, and activates remote mode on Relay meta tag", () => {
    const localNormal = detectWebRemoteMode(
      { href: "http://192.168.1.42:4317/", pathname: "/", search: "", hash: "" },
      { querySelector: () => null },
      undefined,
    );
    expect(localNormal).toEqual({ remote: false, initialInvite: null });

    const localPair = detectWebRemoteMode(
      {
        href: "http://192.168.1.42:4317/pair#AbCdEf1234567890",
        pathname: "/pair",
        search: "",
        hash: "#AbCdEf1234567890",
      },
      { querySelector: () => null },
      undefined,
    );
    expect(localPair).toEqual({ remote: false, initialInvite: null });

    const relayHosted = detectWebRemoteMode(
      { href: "https://relay.example.com/", pathname: "/", search: "", hash: "" },
      {
        querySelector: (selector: string) =>
          selector.includes("ramulus-web-mode") ? ({ getAttribute: () => "remote" } as unknown as Element) : null,
      },
      undefined,
    );
    expect(relayHosted).toEqual({ remote: true, initialInvite: null });
  });

  it("persists and clears remote Host bindings in localStorage safely", () => {
    const key = `ramulus.test.web.bindings.${Date.now()}`;
    const storage = createWebBindingsStorage(key);
    expect(storage.load()).toEqual({ hosts: [], pending: null });

    storage.save({
      hosts: [],
      pending: null,
    });
    expect(storage.load()).toEqual({ hosts: [], pending: null });
    storage.clear();
    expect(localStorage.getItem(key)).toBeNull();
  });

  it("reads the active saved agent tab ID from Workbench UI state for parallel cold-boot prefetch", () => {
    const key = `ramulus.test.ui.${Date.now()}`;
    const loadConversation = vi.fn(async () => {});
    const loadCompanionMessages = vi.fn(async () => {});
    const preload = () => preloadSavedConversation({ loadConversation, loadCompanionMessages }, key);
    preload();
    expect(loadConversation).not.toHaveBeenCalled();
    // The active workspace can be behind another workspace and a legacy group.
    localStorage.setItem(
      key,
      JSON.stringify({
        state: {
          dest: "workbench",
          ws: "ws-1",
          groups: {
            workbench: { focus: "p1", root: { kind: "pane", id: "p1", tabs: ["agent:old"], act: 0 } },
            "workbench@ws-2": { focus: "p1", root: { kind: "pane", id: "p1", tabs: ["agent:other"], act: 0 } },
            "workbench@ws-1": {
              focus: "p2",
              root: {
                kind: "split",
                id: "s1",
                dir: "row",
                ratio: 0.5,
                a: { kind: "pane", id: "p1", tabs: ["file:ws-1:README.md"], act: 0 },
                b: { kind: "pane", id: "p2", tabs: ["file:ws-1:a.ts", "agent:a-real-persisted"], act: 1 },
              },
            },
          },
        },
        version: 1,
      }),
    );
    preload();
    expect(loadConversation).toHaveBeenLastCalledWith("a-real-persisted", { silent: true });

    localStorage.setItem(
      key,
      JSON.stringify({
        active: "agent:a-prefetched-1",
        tabs: ["agent:a-prefetched-1", "file:ws-1:README.md"],
      }),
    );
    preload();
    expect(loadConversation).toHaveBeenLastCalledWith("a-prefetched-1", { silent: true });

    localStorage.setItem(
      key,
      JSON.stringify({
        groups: {
          activePaneId: "p-2",
          panes: {
            "p-1": { active: "file:ws-1:a.ts" },
            "p-2": { active: "agent:a-from-pane-2" },
          },
        },
      }),
    );
    preload();
    expect(loadConversation).toHaveBeenLastCalledWith("a-from-pane-2", { silent: true });

    // Companion destination active tab unwrapping (`dest: "companion"` + `companion@<id>` scoped group)
    localStorage.setItem(
      key,
      JSON.stringify({
        state: {
          dest: "companion",
          groups: {
            "companion@companion-01": {
              focus: "p-companion",
              root: { kind: "pane", id: "p-companion", tabs: ["companion:companion-01:talk"], act: 0 },
            },
          },
        },
        version: 1,
      }),
    );
    preload();
    expect(loadCompanionMessages).toHaveBeenCalledWith("companion-01", { silent: true });
    localStorage.removeItem(key);
  });

  it("preloads one selected Companion chat and ignores unrelated, empty or malformed saved tabs", () => {
    const key = "ramulus.test.saved-target";
    const store = { loadConversation: vi.fn(async () => {}), loadCompanionMessages: vi.fn(async () => {}) };
    const pane = (tab: string) => ({ focus: "p", root: { kind: "pane", id: "p", tabs: [tab], act: 0 } });
    const groups = {
      "companion@one": pane("companion-talk:one"),
      "companion@two": pane("companion-talk:two"),
      "workbench@w": pane("file:w:notes"),
      workbench: pane("agent:old"),
    };
    const load = (state: object) => {
      localStorage.setItem(key, JSON.stringify({ state, version: 1 }));
      preloadSavedConversation(store, key);
    };
    load({ dest: "companion", groups, selectedCompanionRef: { companionId: "two" } });
    load({ dest: "companion", groups });
    load({ dest: "workbench", ws: "w", groups, active: "agent:unrelated" });
    load({ dest: "workbench", ws: "other", groups });
    load({ dest: "plans", groups });
    load({ groups: { "workbench@-": { focus: "p", root: { kind: "split" } } } });
    localStorage.setItem(key, "{");
    preloadSavedConversation(store, key);
    localStorage.removeItem(key);
    expect(store.loadCompanionMessages).toHaveBeenCalledExactlyOnceWith("two", { silent: true });
    expect(store.loadConversation).not.toHaveBeenCalled();
  });

  it("uses Stale-While-Revalidate navigation in sw.js, injects HTML early preloader, and omits bulky i18n/Onboarding chunks from SW install precache", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const sw = readFileSync(resolve(import.meta.dirname, "../public/sw.js"), "utf8");
    const viteCfg = readFileSync(resolve(import.meta.dirname, "../vite.config.ts"), "utf8");

    expect(sw).toContain('if (request.mode === "navigate")');
    expect(sw).toContain("if (cached)");
    expect(sw).toContain("event.waitUntil(revalidate)");
    expect(sw).toContain("self.registration.update()");
    expect(viteCfg).not.toContain('chunk.name.startsWith("i18n-")');
    expect(viteCfg).not.toContain('endsWith("/onboarding/Onboarding.tsx")');
    expect(viteCfg).toMatch(/setHeader\("authorization",\s*`Ramulus-Host \$\{token\}`\)/);
  });
});
