/**
 * Two loopback Relay instances, one actual Host and one paired SDK client.
 * Change propagation delay without dropping either session. Run from repo root.
 * --runs=50 repeats independent slow-read switches. Add --transient
 * to restore the source route before the second paired measurement.
 * --projection --runs=50 pairs cold and memory-cached SDK starts with
 * standby disabled/enabled. Add --cold-backup for an unreachable alternate.
 * --fault=process --runs=100 terminates the serving child and waits for
 * the SDK to apply a new Host event before restarting that Relay.
 * --fault=outage drops both device links, then restores only the alternate.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { executeCommand } from "../apps/host/src/application/commands.ts";
import { createMemoizedPeerRouteFetch, observePeerEvents } from "../apps/host/src/connections/peers.ts";
import { loadOrCreateRelayKey } from "../apps/host/src/connections/relay-key.ts";
import { startConfiguredRelay } from "../apps/host/src/connections/relay-runtime.ts";
import { createHost } from "../apps/host/src/host.ts";
import { createApp } from "../apps/host/src/server.ts";
import { createControlledAdapter, fullCaps } from "../apps/host/src/testing/controlled-adapter.ts";
import { RelayProvisioning } from "../apps/relay/src/provisioning.ts";
import { createRelayServer } from "../apps/relay/src/service.ts";
import { createClientCacheStorage } from "../packages/client/src/local-cache.ts";
import {
  createRemoteHostConnection,
  inspectHostInvitation,
  prepareDeviceRedemption,
  type RouteFetch,
  redeemHostInvitation,
} from "../packages/client/src/remote-host.ts";
import { createHostStore } from "../packages/client/src/store.ts";
import { relayPublicKey } from "../packages/relay-transport/src/index.ts";

import { createRelayProcess } from "./relay-process-controller.ts";

const rollback = process.argv.includes("--withdraw");
const bypass = process.argv.includes("--bypass");
const transient = process.argv.includes("--transient");
const projectionStartup = process.argv.includes("--projection");
const startup = projectionStartup || process.argv.includes("--startup");
const coldBackup = process.argv.includes("--cold-backup");
const fault = process.argv.find((a) => a.startsWith("--fault="))?.split("=")[1];
const rounds = Number(process.argv.find((a) => a.startsWith("--runs="))?.split("=")[1] ?? "1");
assert(Number.isInteger(rounds) && rounds >= 1 && rounds <= 500);
assert(
  [rollback, bypass, startup, transient, fault !== undefined].filter(Boolean).length <= 1,
  "Conflicting regional scenarios",
);
assert(!coldBackup || startup, "--cold-backup requires a startup scenario");
assert(!(rollback || bypass) || rounds === 1, "Use a fresh fixture for each withdrawal or bypass");
const ip = "127.0.0.1";
const root = mkdtempSync(join(tmpdir(), "relay-regions-"));
const labEnv: NodeJS.ProcessEnv = {
  HOME: root,
  PATH: process.env.PATH,
  RAMULUS_HOME: root,
  RAMULUS_SPACES_DIR: join(root, "spaces"),
};
const host = createHost(
  {
    home: root,
    dataDir: join(root, "host"),
    personalDir: join(root, "personal"),
    host: ip,
    port: 0,
    webDist: null,
    hostName: "Regions",
  },
  {
    adapters: [createControlledAdapter("codex", fullCaps)],
    probeOnStart: false,
    nativeSyncHome: root,
    env: labEnv,
  },
);
const secret = randomBytes(32).toString("base64url");
const sockets = new Set<Socket>();
const timers = new Set<ReturnType<typeof setTimeout>>();
const stop = new AbortController();
const origin = (server: Server) => {
  const address = server.address();
  assert(address && typeof address !== "string");
  return `ws://${ip}:${address.port}`;
};
function backend(name: string) {
  if (fault === "process")
    return createRelayProcess(root, stop.signal, { region: name, metered: false, masterSecret: secret });
  const relay = createRelayServer({ provisioning: { masterSecret: secret } });
  return {
    get url() {
      return origin(relay.server);
    },
    get listening() {
      return relay.server.listening;
    },
    async up() {
      relay.server.listen(0, ip);
      await once(relay.server, "listening");
    },
    stop: () => relay.close(),
  };
}
function region(name: string, delay: number) {
  const relay = backend(name);
  const links = new Set<Socket>();
  const client = createServer((socket) => {
    edge.opens++;
    if (!relay.listening || edge.fault === "hard") {
      socket.destroy();
      return;
    }
    links.add(socket);
    socket.once("close", () => links.delete(socket));
    const remote = connect(Number(new URL(relay.url).port), ip);
    for (const [a, b] of [
      [socket, remote],
      [remote, socket],
    ] as const) {
      sockets.add(a);
      a.on("error", () => a.destroy());
      a.on("close", () => {
        sockets.delete(a);
        b.destroy();
      });
      let next = 0;
      a.on("data", (chunk) => {
        if (edge.fault === "both" || edge.fault === (a === socket ? "up" : "down")) return;
        const now = Date.now();
        next = Math.max(next, now + edge.delay);
        const timer = setTimeout(() => {
          timers.delete(timer);
          if (!b.destroyed) b.write(chunk);
        }, next - now);
        timers.add(timer);
      });
    }
  });
  const edge = { relay, client, delay, links, opens: 0, fault: "" };
  return edge;
}
const a = region("a", startup ? 10 : fault === "primary" ? 30 : 2),
  b = region("b", startup ? 20 : fault === "primary" ? 2 : fault ? 8 : 45);
const regions = [a, b];
async function until(check: () => boolean) {
  const end = Date.now() + 12000;
  while (!check()) {
    if (Date.now() > end) throw new Error("Timed out waiting for a regional handoff");
    await sleep(25);
  }
}
let connector: Awaited<ReturnType<typeof startConfiguredRelay>> = null;
let conn: ReturnType<typeof createRemoteHostConnection> | undefined;
let observer: Promise<void> | undefined;
function transferGate() {
  let release = () => {};
  const paused = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { release, paused, held: false };
}
let gate = transferGate();
try {
  for (const { client, relay } of regions) {
    await relay.up();
    client.listen(0, ip);
    await once(client, "listening");
  }
  const publicKey = relayPublicKey(await loadOrCreateRelayKey(host.config.dataDir));
  const tokens = new RelayProvisioning({ masterSecret: secret }).deriveTokens(host.hostId, publicKey);
  const app = createApp(host, { relay: true });
  let commandCommitted = false,
    writes = 0;
  connector = await startConfiguredRelay(
    host,
    Object.assign(labEnv, {
      RAMULUS_RELAY_URL: a.relay.url,
      ...(rollback ? { RAMULUS_RELAY_EGRESS: "adaptive" } : {}),
      RAMULUS_RELAY_ADDITIONAL_URLS: b.relay.url,
      RAMULUS_RELAY_ACCESS_TOKEN: tokens.accessToken,
      RAMULUS_RELAY_REGISTRATION_TOKEN: tokens.registrationToken,
    }),
    async (request, relayPeer) => {
      const transfer = gate;
      const path = new URL(request.url).pathname;
      if (path === "/api/commands") writes++;
      const result = await app.fetch(request, { relayPeer });
      if (rollback && path === "/api/commands") {
        commandCommitted = true;
        await transfer.paused;
      }
      if (!path.endsWith("/file-preview") || !result.body) return result;
      let total = 0;
      return new Response(
        result.body.pipeThrough(
          new TransformStream<Uint8Array, Uint8Array>({
            async transform(part, controller) {
              total += part.length;
              if (total >= 512 * 1024) {
                transfer.held = true;
                await transfer.paused;
              }
              controller.enqueue(part);
            },
          }),
        ),
        { status: result.status, headers: result.headers },
      );
    },
  );
  await until(() => !!connector?.connected);
  const project = await executeCommand(host, { type: "project.create", name: "Original", commandId: "setup-regions" });
  const projectId = project.result?.projectId;
  assert(projectId);
  const folder = join(root, "fixture");
  mkdirSync(folder);
  const bytes = randomBytes(1024 * 1024);
  writeFileSync(join(folder, "image.png"), bytes);
  const workspaceId = (
    await executeCommand(host, {
      type: "workspace.add",
      commandId: "region-fixture",
      path: folder,
      name: "Trial",
      projectId,
    })
  ).result?.workspaceId;
  assert(workspaceId);
  const invitation = host.devices.issue({
    scope: "full",
    workspaceIds: [],
    capabilities: ["read", "operate"],
    relay: true,
  });
  assert(invitation);
  invitation.routes = invitation.routes
    .filter((r) => r.kind === "relay")
    .map((r) => {
      const edge = regions.find((item) => item.relay.url === r.origin);
      assert(edge);
      return { ...r, origin: origin(edge.client) };
    });
  assert.equal(invitation.routes.length, 2);
  const native = createMemoizedPeerRouteFetch(join(root, "client"));
  const paths: string[] = [];
  const pathTimes: number[] = [];
  let responseTimes = new Map<number, number>();
  const adapter: RouteFetch = Object.assign((route: Parameters<RouteFetch>[0], hostId: string): typeof fetch => {
    const send = native(route, hostId);
    return (input, init) => {
      pathTimes.push(performance.now());
      paths.push((route.origin === origin(a.client) ? "A" : "B") + new URL(String(input)).pathname);
      const index = paths.length - 1;
      const response = send(input, init);
      if (
        startup ||
        rollback ||
        bypass ||
        !(paths[index]?.endsWith("/api/host/identity") || paths[index]?.endsWith("/api/events"))
      )
        return response;
      // A late response from a retired connection belongs to its original run.
      const replies = responseTimes;
      return response.then((value) => {
        if (value.ok) replies.set(index, performance.now());
        return value;
      });
    };
  }, native);
  let echoes = 0;
  adapter.relaySession = (route, id) => {
    const session = native.relaySession?.(route, id);
    if (!session?.ping) return session;
    const ping = session.ping;
    return {
      ...session,
      ping: (ms) => {
        echoes++;
        return ping(ms);
      },
    };
  };
  const inspected = await inspectHostInvitation(invitation, adapter);
  const redemption = await prepareDeviceRedemption(inspected, "Regions");
  const binding = await redeemHostInvitation(invitation, redemption, adapter);
  if (startup) {
    if (coldBackup) b.fault = "hard";
    const disconnect = async () => {
      for (const edge of regions) for (const socket of edge.links) socket.destroy();
      await until(() => !a.links.size && !b.links.size);
    };
    await disconnect();
    const measureProjection = async (run: number, enabled: boolean) => {
      // Each arm gets its own cache. Re-open it with a fresh SDK and
      // transport, including the paired scope checks used by the store.
      const cache = createClientCacheStorage({ disableIdb: true });
      const treeCacheKey = `remote:${binding.hostId}|${binding.grant.id}`;
      try {
        for (const cached of [false, true]) {
          const fresh = createMemoizedPeerRouteFetch(join(root, "client"));
          let snapshots = 0,
            identities = 0,
            subscriptions = 0,
            grants = 0,
            calls = 0,
            responses = 0;
          let changed = 0;
          const measured: RouteFetch = Object.assign((route: Parameters<RouteFetch>[0], hostId: string) => {
            const send = fresh(route, hostId);
            return async (input: RequestInfo | URL, init?: RequestInit) => {
              const path = new URL(String(input)).pathname;
              calls++;
              if (path === "/api/events") subscriptions++;
              if (path === "/api/snapshot") snapshots++;
              if (path.endsWith("/identity")) identities++;
              if (path.endsWith("/device-session/grant")) grants++;
              const response = await send(input, init);
              if (path === "/api/snapshot") responses++;
              return response;
            };
          }, fresh);
          const current = createRemoteHostConnection(binding, measured);
          current.setNatTraversal(false);
          current.setRelayStandby(enabled);
          const store = createHostStore(current.client, {
            cache,
            treeCacheKey,
            grantId: binding.grant.id,
            initialScope: { hostId: binding.hostId, dataEpoch: binding.dataEpoch, grantId: binding.grant.id },
            acceptCachedTree: (row) =>
              row.tree.host.id === binding.hostId &&
              row.tree.host.dataEpoch === binding.dataEpoch &&
              row.grantId === binding.grant.id &&
              Date.now() - row.observedAt < 60_000 &&
              !binding.grant.revokedAt &&
              Date.now() < binding.grant.expiresAt,
          });
          let first = Infinity,
            live = Infinity;
          let beforeResponse = false;
          const note = store.subscribe(() => {
            const s = store.getState();
            if (s.host?.id !== binding.hostId || !s.projects.some((p) => p.id === projectId)) return;
            const elapsed = performance.now() - start;
            if (!Number.isFinite(first)) {
              first = elapsed;
              beforeResponse = responses === 0;
            }
            if (s.connection === "live") live = Math.min(live, elapsed);
          });
          const subscription = current.subscribe((handoff) => {
            if (!handoff) return;
            changed++;
            void store.recheck?.({ routeChanged: true });
          });
          const start = performance.now();
          try {
            current.start();
            store.start();
            // A second consumer needs the same route while the projection
            // bootstraps. Verify the grant independently of any local tree.
            const signal = AbortSignal.timeout(12000);
            assert.equal((await current.client.deviceGrant?.(signal))?.id, binding.grant.id);
            const grantMs = performance.now() - start;
            await until(() => Number.isFinite(live));
            assert.equal(beforeResponse, cached);
            assert.equal(current.activeRouteKind(), "relay");
            if (enabled && !coldBackup) await until(() => current.relayStandbyStatus().hot);
            assert.equal(current.relayStandbyStatus().hot, enabled && !coldBackup);
            const boot = { calls, identities, subscriptions, snapshots, grants, responses };
            const opened = a.links.size + b.links.size;
            const verify = async () => {
              const t = performance.now();
              assert.equal((await current.client.deviceGrant?.(signal))?.id, binding.grant.id);
              assert.equal(store.getState().connection, "live");
              return performance.now() - t;
            };
            // Use the independent Host control path to prove that the old
            // subscription still applies events after each preference action.
            let appliedChanges = 0;
            const mark = async (step: string) => {
              const name = `pref-${run}-${Number(enabled)}-${Number(cached)}-${step}`;
              const before = store.getState().seq;
              const receipt = await executeCommand(host, { type: "project.rename", name, projectId, commandId: name });
              assert.equal(receipt.status, "accepted");
              await until(() => store.getState().projects.some((p) => p.id === projectId && p.name === name));
              assert(store.getState().seq > before);
              appliedChanges++;
              return name;
            };
            const failedAt = performance.now();
            await assert.rejects(
              current.setMode("relay", async (validate) => {
                validate();
                throw new Error("Synthetic preference write failure");
              }),
              /Synthetic preference/,
            );
            const failedMs = performance.now() - failedAt;
            const retainedMs = await verify();
            await mark("retained");
            if (enabled && !coldBackup) await until(() => current.relayStandbyStatus().hot);
            const switchAt = performance.now();
            let saves = 0;
            await current.setMode("relay", async (validate) => {
              validate();
              saves++;
            });
            assert.equal(saves, 1);
            const manualMs = performance.now() - switchAt;
            assert.equal(current.relayStandbyStatus().hot, false);
            const manualReadMs = await verify();
            const finalName = await mark("manual");
            if (!cached)
              await until(
                () =>
                  !!cache.peekTree(treeCacheKey)?.tree.projects.some((p) => p.id === projectId && p.name === finalName),
              );
            assert.equal(changed, 0);
            assert.equal(subscriptions, 1);
            assert.equal(snapshots, 1);
            assert.equal(responses, 1);
            assert.equal(grants, 3);
            assert(opened >= 1 && opened <= 2);
            console.log(
              JSON.stringify({
                run,
                enabled,
                cached,
                coldBackup,
                first,
                live,
                beforeResponse,
                grantMs,
                opened,
                boot,
                failedMs,
                retainedMs,
                manualMs,
                manualReadMs,
                saves,
                appliedChanges,
                changed,
                calls,
                identities,
                subscriptions,
                snapshots,
                grants,
              }),
            );
          } finally {
            subscription();
            note();
            store.dispose?.();
            current.stop();
            await disconnect();
          }
        }
      } finally {
        cache.close();
      }
    };
    // Each arm creates a fresh memoization scope, reusing only the paired
    // identity on disk. Neither arm has traversal or preconnected sockets.
    const results = new Map<boolean, { first: number; warm: number; requests: number; opens: number }[]>();
    for (let run = 1; run <= rounds; run++) {
      for (const enabled of run % 2 ? [false, true] : [true, false]) {
        if (projectionStartup) {
          await measureProjection(run, enabled);
          continue;
        }
        const fresh = createMemoizedPeerRouteFetch(join(root, "client"));
        const calls: string[] = [];
        const measured: RouteFetch = Object.assign((route: Parameters<RouteFetch>[0], hostId: string) => {
          const send = fresh(route, hostId);
          return (input: RequestInfo | URL, init?: RequestInit) => {
            calls.push(new URL(String(input)).pathname);
            return send(input, init);
          };
        }, fresh);
        const current = createRemoteHostConnection(binding, measured);
        current.setNatTraversal(false);
        current.setRelayStandby(enabled);
        const signal = AbortSignal.timeout(12000);
        try {
          const start = performance.now();
          current.start();
          const firstRead = await current.client.snapshot(signal);
          const first = performance.now() - start;
          const requests = calls.length;
          assert.equal(firstRead.host.id, binding.hostId);
          assert.equal(current.activeRouteKind(), "relay");
          const reused = performance.now();
          assert.equal((await current.client.snapshot(signal)).seq, firstRead.seq);
          const warm = performance.now() - reused;
          const warmRequests = calls.length - requests;
          if (enabled && !coldBackup) await until(() => current.relayStandbyStatus().hot);
          const ready = current.relayStandbyStatus();
          assert.equal(ready.hot, enabled && !coldBackup);
          const opens = a.links.size + b.links.size;
          const identityRequests = calls.filter((p) => p.endsWith("/identity")).length;
          const subscriptions = calls.filter((p) => p.endsWith("/events")).length;
          assert(opens >= 1 && opens <= 2);
          const samples = results.get(enabled) ?? [];
          samples.push({ first, warm, requests, opens });
          results.set(enabled, samples);
          if (enabled && !coldBackup) {
            await assert.rejects(
              current.setMode("relay", async (validate) => {
                validate();
                throw new Error("Synthetic preference write failure");
              }),
              /Synthetic preference/,
            );
            await until(() => current.relayStandbyStatus().hot);
            await current.setMode("relay");
            assert.equal(current.relayStandbyStatus().hot, false);
            assert.equal((await current.client.deviceGrant?.(signal))?.id, binding.grant.id);
          }
          console.log(
            JSON.stringify({
              run,
              enabled,
              coldBackup,
              first,
              warm,
              requests,
              warmRequests,
              opens,
              hot: ready.hot,
              identityRequests,
              subscriptions,
            }),
          );
        } finally {
          current.stop();
          await disconnect();
        }
      }
    }
    for (const [enabled, group] of results) {
      const p95 = (key: keyof (typeof group)[number]) =>
        group.map((s) => s[key]).sort((a, b) => a - b)[Math.ceil(group.length * 0.95) - 1];
      console.log(
        JSON.stringify({
          enabled,
          coldBackup,
          runs: group.length,
          firstP95: p95("first"),
          warmP95: p95("warm"),
          requestsP95: p95("requests"),
          opensP95: p95("opens"),
        }),
      );
    }
  } else if (rollback || bypass) {
    conn = createRemoteHostConnection(binding, adapter);
    const active = conn;
    active.setRelayStandby(true);
    active.start();
    const snap = await active.client.snapshot();
    await until(() => active.relayStandbyStatus().hot);
    const events: string[] = [];
    if (rollback) {
      observer = (async () => {
        for await (const event of observePeerEvents(active, snap.seq, stop.signal, {
          streamId: "withdraw-watch",
          focus: [],
          profile: "constrained",
        })) {
          if (event.type === "project.upserted" && event.project.id === projectId) events.push(event.project.name);
        }
      })();
      void observer.catch(() => {});
      await until(() => paths.some((p) => p.endsWith("/api/events")));
    }
    const grantPath = "/api/host/device-session/grant";
    const read = async () => {
      const value = await active.client.deviceGrant?.();
      assert.equal(value?.id, binding.grant.id);
      return paths
        .filter((p) => p.endsWith(grantPath))
        .at(-1)
        ?.slice(0, 1);
    };
    const primary = await read();
    const other = primary === "A" ? "B" : "A";
    const file = active.client.readFilePreview(workspaceId, "image.png", AbortSignal.timeout(30000));
    void file.catch(() => {});
    await until(() => gate.held);
    const alternate = await read();
    assert.equal(
      alternate,
      other,
      JSON.stringify({
        paths: paths.map((p) => `${p.slice(0, 1)}:${p.split("/").at(-1)}`),
        ...active.relayStandbyStatus(),
      }),
    );
    const writing = active.client.command("project.rename", { projectId, name: "during-bypass" }, "region-bypass");
    void writing.catch(() => {});
    await until(() => (rollback ? commandCommitted : writes === 1));
    const start = performance.now();
    if (rollback) {
      assert(connector?.withdrawEgress);
      assert.equal(connector.egressStats?.()?.mode, "adaptive");
      connector.withdrawEgress("pacing");
      assert.equal(connector.egressStats?.()?.mode, "fair");
      connector.withdrawEgress("all");
      assert.equal(connector.egressStats?.(), null);
    }
    active.setRelayStandby(false);
    assert.equal(await read(), primary);
    gate.release();
    const receipt = await writing;
    assert.equal(receipt.status, "accepted");
    assert.equal(paths.filter((p) => p.endsWith("/api/commands")).at(-1), `${primary}/api/commands`);
    const result = await file;
    if (rollback) {
      await until(() => events.includes("during-bypass"));
      assert.deepEqual(events, ["during-bypass"]);
      assert.equal((await active.client.getReceipt?.("region-bypass"))?.status, "accepted");
    }
    const recoveredMs = performance.now() - start;
    assert(Buffer.from(await result.arrayBuffer()).equals(bytes));
    assert.equal(writes, 1);
    console.log(
      JSON.stringify({
        primary,
        alternate,
        writes,
        rollback,
        events,
        recoveredMs,
        drainedBytes: result.size,
        ...active.relayStandbyStatus(),
      }),
    );
  } else if (fault) {
    assert(["hard", "process", "outage", "up", "down", "both", "primary"].includes(fault));
    assert(fault !== "primary" || rounds === 1, "A closed in-process primary cannot be reused");
    const abrupt = fault === "hard" || fault === "process";
    const all: number[] = [];
    const hot: number[] = [];
    let eligible = 0,
      warm = 0,
      preEligible = 0,
      preWarm = 0;
    for (let run = 1; run <= rounds; run++) {
      if (fault === "process" || fault === "outage") {
        // Vary the faster route. Inject against the observed SSE owner even
        // when the runtime's choice differs from the expected one.
        a.delay = run % 2 ? 2 : 12;
        b.delay = run % 2 ? 12 : 2;
      }
      const current = createRemoteHostConnection(binding, adapter);
      current.setNatTraversal(false);
      const projection = createHostStore(current.client);
      const monitor = new AbortController();
      let crashed: typeof a | undefined;
      assert(projection.recheck && projection.dispose);
      const recheck = projection.recheck.bind(projection);
      let first = Infinity,
        lost = Infinity,
        handoffMs = Infinity,
        started = Infinity;
      let maxSubmitLagMs = 0;
      let exitMs: number | undefined;
      let restoredMs: number | undefined;
      let offlineCommits: number | undefined;
      const prefix = `applied-${run}-`;
      let submitted = 0;
      let atHandoff = Infinity;
      let lastVisible = 0;
      let firstVisible = Infinity;
      let firstIndex = 0;
      let regressions = 0;
      const unsubscribe = current.subscribe((handoff) => {
        if (handoff) {
          if (Number.isFinite(started) && !Number.isFinite(handoffMs)) {
            handoffMs = performance.now() - started;
            atHandoff = submitted;
          }
          void recheck({ routeChanged: true });
        }
      });
      const applied = projection.subscribe(() => {
        const changed = projection.getState().projects.find((p) => p.id === projectId);
        if (!changed?.name.startsWith(prefix)) return;
        const index = Number(changed.name.slice(prefix.length));
        if (index < lastVisible) regressions++;
        if (index <= lastVisible) return;
        lastVisible = index;
        const delta = performance.now() - started;
        firstVisible = Math.min(firstVisible, delta);
        // With only the uplink cut, old SSE data can still arrive.
        // Re-rendering it after a handoff is not a recovered subscription.
        if (fault === "up" && index <= atHandoff) return;
        if (!firstIndex) {
          firstIndex = index;
          first = delta;
        }
      });
      paths.length = pathTimes.length = 0;
      responseTimes = new Map();
      try {
        current.setRelayStandby(true);
        current.start();
        projection.start();
        await until(() => projection.getState().connection === "live");
        await sleep(1500);
        const before = current.relayStandbyStatus();
        const initial = paths.filter((p) => p.endsWith("/api/events")).at(-1);
        assert(initial);
        const source = initial.startsWith("A") ? a : b;
        const target = source === a ? "B" : "A";
        const route = binding.routes.find((r) => r.origin === origin(source.client));
        assert(route?.kind === "relay");
        const lifetime: AbortSignal | undefined = adapter.relaySession?.(route, binding.hostId)?.lifetime?.();
        assert(lifetime && !lifetime.aborted, "Source Relay session missing before injection");
        lifetime.addEventListener(
          "abort",
          () => {
            lost = performance.now() - started;
          },
          { once: true, signal: monitor.signal },
        );
        const count = paths.length;
        const seq = projection.getState().seq;
        const previous: string | undefined = projection.getState().projects.find((p) => p.id === projectId)?.name;
        assert(previous);
        const attempts = a.opens + b.opens;
        started = performance.now();
        source.fault = fault;
        if (fault === "hard") for (const socket of source.links) socket.destroy();
        if (fault === "outage") {
          for (const edge of regions) {
            edge.fault = "hard";
            for (const socket of edge.links) socket.destroy();
          }
        }
        if (fault === "primary") {
          assert(source === b, "The primary outage requires an event stream on the other region");
          await a.relay.stop();
        }
        if (fault === "process") {
          assert("crash" in source.relay);
          await source.relay.crash();
          exitMs = performance.now() - started;
          crashed = source;
        }
        while (!Number.isFinite(first) && performance.now() - started < (abrupt ? 3500 : 18000)) {
          const planned = started + 50 * (submitted + 1);
          await sleep(Math.max(1, planned - performance.now()));
          maxSubmitLagMs = Math.max(maxSubmitLagMs, performance.now() - planned);
          const name = prefix + ++submitted;
          const receipt = await executeCommand(host, { type: "project.rename", commandId: name, name, projectId });
          assert.equal(receipt.status, "accepted");
          if (fault === "outage" && restoredMs === undefined) {
            assert.equal(projection.getState().projects.find((p) => p.id === projectId)?.name, previous);
            if (performance.now() - started >= 1200) {
              offlineCommits = submitted;
              restoredMs = performance.now() - started;
              (source === a ? b : a).fault = "";
            }
          } else if (!abrupt && submitted === 2) void current.client.deviceGrant?.().catch(() => {});
        }
        await until(() =>
          projection.getState().projects.some((p) => p.id === projectId && p.name === prefix + submitted),
        );
        const caughtUpMs = performance.now() - started;
        if (fault === "primary") {
          await until(() => {
            const status = host.remoteAccess.getRelayStatus();
            return (
              status.connected &&
              status.regions?.[0]?.state !== "connected" &&
              status.regions?.[1]?.state === "connected"
            );
          });
          assert.equal(handoffMs, Infinity);
          assert(!lifetime.aborted);
          assert.equal(projection.getState().connection, "live");
        }
        const end = current.relayStandbyStatus();
        const reopens = paths.slice(count).filter((p) => p === `${target}/api/events`).length;
        const reopened = paths.findIndex((p, i) => i >= count && p === `${target}/api/events` && responseTimes.has(i));
        const lastProof = paths.slice(0, count).lastIndexOf(`${target}/api/host/identity`);
        const detected = Math.min(lost, handoffMs);
        const resubscribeMs = (pathTimes[reopened] ?? NaN) - started;
        const subscribedMs = (responseTimes.get(reopened) ?? NaN) - started;
        console.log(
          JSON.stringify({
            fault,
            run,
            initial: initial[0],
            hot: before.hot,
            eligibleMs: before.eligibleMs,
            hotMs: before.hotMs,
            totalEligibleMs: end.eligibleMs,
            totalHotMs: end.hotMs,
            switches: end.switches - before.switches,
            exitMs,
            restoredMs,
            offlineCommits,
            recoveryMs: restoredMs === undefined ? undefined : first - restoredMs,
            deviceOpens: a.opens + b.opens - attempts,
            requests: paths.length - count,
            identities: paths.slice(count).filter((p) => p.endsWith("/api/host/identity")).length,
            snapshots: paths.slice(count).filter((p) => p.endsWith("/api/snapshot")).length,
            lostMs: lost,
            handoffMs,
            detectedMs: detected,
            verificationStartedMs: (pathTimes[lastProof] ?? NaN) - started,
            verificationHeadersMs: (responseTimes.get(lastProof) ?? NaN) - started,
            resubscribeMs,
            subscribedMs,
            firstVisibleMs: firstVisible,
            firstIndex,
            regressions,
            maxSubmitLagMs,
            caughtUpMs,
            reopens,
            firstAppliedMs: first,
            submitted,
            seqAdvanced: projection.getState().seq > seq,
          }),
        );
        assert(Number.isFinite(first) && projection.getState().seq > seq, "No post-injection event applied");
        assert.equal(lastVisible, submitted);
        assert.equal(regressions, 0);
        if (fault === "primary") assert(!paths.slice(count).some((p) => p.endsWith("/api/events")));
        else assert(reopened >= count);
        if (fault === "outage") {
          assert(restoredMs !== undefined && restoredMs >= 1200 && first >= restoredMs);
          assert(offlineCommits && offlineCommits < submitted);
        }
        if (abrupt && before.hot) {
          assert(Number.isFinite(lost) && Number.isFinite(handoffMs));
          assert.equal(end.switches - before.switches, 1);
          assert.equal(reopens, 1);
          assert(lastProof >= 0 && resubscribeMs >= 0 && subscribedMs >= resubscribeMs && subscribedMs <= first);
        }

        preEligible += before.eligibleMs;
        preWarm += before.hotMs;
        eligible += end.eligibleMs;
        warm += end.hotMs;
        all.push(first);
        if (before.hot) hot.push(first);
      } finally {
        monitor.abort();
        applied();
        unsubscribe();
        current.setRelayStandby(false);
        projection.dispose();
        current.stop();
        for (const edge of regions) {
          edge.fault = "";
          for (const socket of edge.links) socket.destroy();
        }
        await sleep(40);
      }
      if (crashed && run < rounds) {
        await crashed.relay.up();
        // Outside the measured interval, wake registration backoff only
        // after the previous SDK has closed and the replacement is ready.
        // A successful probe can come from either region. Check both.
        await connector?.probeNow();
        await until(() => {
          const regions = host.remoteAccess.getRelayStatus().regions;
          return regions?.length === 2 && regions.every((r) => r.state === "connected");
        });
      }
    }
    const p95 = (samples: number[]) => samples.toSorted((x, y) => x - y)[Math.ceil(samples.length * 0.95) - 1] ?? null;
    console.log(
      JSON.stringify({
        fault,
        runs: all.length,
        hotRuns: hot.length,
        preCoverage: preEligible ? preWarm / preEligible : 0,
        coverage: eligible ? warm / eligible : 0,
        p95: p95(all),
        hotP95: p95(hot),
      }),
    );
  } else {
    for (let run = 1; run <= rounds; run++) {
      a.delay = 2;
      b.delay = 45;
      paths.length = pathTimes.length = 0;
      responseTimes = new Map();
      echoes = writes = 0;
      gate = transferGate();
      const lifetime = new AbortController();
      const active = createRemoteHostConnection(binding, adapter);
      active.setNatTraversal(false);
      let watch: Promise<void> | undefined;
      let handoffs = 0;
      const subscribed = active.subscribe((changed) => {
        if (changed) handoffs++;
      });
      try {
        const boot = performance.now();
        active.start();
        const snap = await active.client.snapshot();
        assert.equal(snap.host.id, host.hostId);
        const firstMs = performance.now() - boot;
        const read = async (edge: string) => {
          const now = performance.now();
          const grant = await active.client.deviceGrant?.(AbortSignal.timeout(10000));
          assert.equal(grant?.id, binding.grant.id);
          assert.equal(
            paths.filter((p) => p.endsWith("/device-session/grant")).at(-1),
            `${edge}/api/host/device-session/grant`,
          );
          return performance.now() - now;
        };
        await read("A");
        const events: string[] = [];
        watch = (async () => {
          for await (const event of observePeerEvents(active, snap.seq, lifetime.signal, {
            streamId: `region-watch-${run}`,
            focus: [],
            profile: "constrained",
          })) {
            if (event.type === "project.upserted" && event.project.id === projectId) events.push(event.project.name);
          }
        })();
        void watch.catch(() => {});
        await until(() => paths.includes("A/api/events"));
        const rename = async (name: string) => {
          const receipt = await active.client.command("project.rename", { projectId, name }, `region-${run}-${name}`);
          assert.equal(receipt.status, "accepted");
          await until(() => events.includes(name));
        };
        await rename("before");
        const downloading = active.client.readFilePreview(workspaceId, "image.png", AbortSignal.timeout(30000));
        void downloading.catch(() => {});
        await until(() => gate.held);
        a.delay = 55;
        b.delay = 3;
        const bootCalls = paths.length;
        const replies = () =>
          [...responseTimes.keys()].filter(
            (index) => index >= bootCalls && paths[index]?.endsWith("/api/host/identity"),
          ).length;
        const initialHandoffs = handoffs;
        // Real reads must wake the comparison. Do not trigger recheck manually.
        const start = performance.now();
        const baseline = [await read("A"), await read("A"), await read("A")];
        const beforeMs = baseline.toSorted((x, y) => x - y)[1];
        assert.equal(handoffs, initialHandoffs);
        await read("A");
        if (transient) {
          // Restore the first path after both identity responses, before
          // the 1.5 s confirmation. A single good comparison cannot win.
          await until(() => replies() >= 2);
          assert.equal(replies(), 2);
          a.delay = 3;
          b.delay = 55;
          await until(() => replies() >= 4);
          await sleep(200);
        } else {
          await until(() => handoffs > initialHandoffs && paths.includes("B/api/events"));
        }
        const observedMs = performance.now() - start;
        const winner = transient ? "A" : "B";
        const after = [await read(winner), await read(winner), await read(winner)];
        const afterMs = after.toSorted((x, y) => x - y)[1];
        await rename("after");
        gate.release();
        const file = await downloading;
        assert(Buffer.from(await file.arrayBuffer()).equals(bytes));
        assert.deepEqual(events, ["before", "after"]);
        assert.equal(writes, 2);
        assert.equal(handoffs - initialHandoffs, transient ? 0 : 1);
        assert.equal(echoes, transient ? 0 : 2);
        const proofs = paths.slice(bootCalls).filter((p) => p.endsWith("/api/host/identity"));
        assert.equal(proofs.filter((p) => p.startsWith("A")).length, 2);
        assert.equal(proofs.filter((p) => p.startsWith("B")).length, 2);
        assert.equal(replies(), 4);
        const subscriptions = paths.filter((p) => p.endsWith("/api/events")).length;
        const snapshots = paths.filter((p) => p.endsWith("/api/snapshot")).length;
        assert.equal(subscriptions, transient ? 1 : 2);
        assert.equal(snapshots, 1);
        console.log(
          JSON.stringify({
            run,
            transient,
            firstMs,
            bootCalls,
            calls: paths.length,
            subscriptions,
            snapshots,
            beforeMs,
            afterMs,
            switchMs: transient ? null : observedMs,
            observedMs,
            handoffs: handoffs - initialHandoffs,
            writes,
            proofs: proofs.length,
            echoes,
            events,
            drainedBytes: file.size,
          }),
        );
      } finally {
        gate.release();
        lifetime.abort();
        subscribed();
        active.stop();
        await watch?.catch(() => {});
        for (const edge of regions) for (const socket of edge.links) socket.destroy();
        await until(() => !a.links.size && !b.links.size);
      }
    }
  }
} finally {
  gate.release();
  stop.abort();
  await observer?.catch(() => {});
  conn?.stop();
  await connector?.close();
  for (const timer of timers) clearTimeout(timer);
  for (const socket of sockets) socket.destroy();
  for (const edge of regions) {
    edge.client.close();
    await edge.relay.stop();
  }
  await host.close();
  rmSync(root, { recursive: true, force: true });
}
