/**
 * One physical Host outlet and independent Noise clients. The shaper preserves
 * TCP order and models serialization and propagation, never TCP loss.
 * Example: pnpm exec node scripts/bench-relay-shared.ts --runs=5 --modes=off,adaptive
 * For a disposable test daemon add --modes=off,rust --test-rust-socket=PATH
 * --layouts=split --devices=9 --shared-sessions=8 for eight sessions vs one.
 * --layouts=fanout --devices=2 --files=9 for eight streams vs one.
 * Use --workspace-host to run a disposable Host with actual pairing, disk
 * downloads and authorized grant probes on each of the shaped connections.
 * Use --probe-offset-ms to shift the fixed probe schedule from the file start.
 * Add --trace-delivery to measure the shaper’s largest due batch and timer lag.
 * For either eight-to-one layout add --hold-ms=7000 --late-ms=2000 to
 * leave the first key unread and start the other key after all heads arrive.
 * Add --trace-files to retain per-file bytes by second for independent
 * checks of the common interval and per-key fairness.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import { connect, createServer, type Server, type Socket } from "node:net";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import type { DaemonMediaRelayStatusNotify } from "../apps/host/src/computer/ipc-client.ts";
import { createRelayServer } from "../apps/relay/src/service.ts";
import {
  closeRelayFetch,
  createRelayFetch,
  egressMode,
  generateRelayKey,
  getRelayFetchTelemetry,
  RELAY_INFO_PATH,
  RELAY_PATH,
  type RelayHostConnector,
  startRelayHost,
} from "../packages/relay-transport/src/index.ts";
import {
  isolatedOutlet,
  type WorkspaceOutlet,
  type WorkspaceReady,
  withWorkspaceOutlet,
} from "./relay-outlet-fixture.ts";

const arg = (key: string, fallback: string) =>
  process.argv.find((a) => a.startsWith(`--${key}=`))?.slice(key.length + 3) ?? fallback;
function option(key: string, initial: number, min = 0, max = 1e6) {
  const value = Number(arg(key, String(initial)));
  assert(Number.isFinite(value) && value >= min && value <= max, key);
  return value;
}
const upload = process.argv.includes("--upload");
const workspaceHost = process.argv.includes("--workspace-host");
const hostProcess = workspaceHost || process.argv.includes("--host-process");
const devices = option("devices", 3, 1, 31);
const runs = option("runs", 1, 1, 100);
const probes = option("probes", 60, 1, 1000);
const probeIntervalMs = 100;
const probeOffsetMs = option("probe-offset-ms", 0, 0, 300_000);
assert(Number.isSafeInteger(probeOffsetMs));
const payloadWindows = process.argv.includes("--payload-windows");
const count = option("files", devices, 0, 32);
const bytes = Math.floor(option("mib", upload ? 4 : 2, 0.001, 64) * 1024 * 1024);
if (payloadWindows) assert(count && !upload, "Shared payload windows require downloads");
const mbps = option("mbps", 8, 0.1);
const delay = option("delay", 40);
const deviceDelay = option("device-delay", 0);
const deviceMbps = option("device-mbps", 0);
const up = option("up-mbps", mbps),
  down = option("down-mbps", mbps);
const dip = option("dip-mbps", 0);
const from = option("dip-from", 1000),
  until = option("dip-until", 4000);
const dipLeg = arg("dip-leg", "both");
const dipLocation = arg("dip-location", "host");
assert(["host", "device", "both"].includes(dipLocation) && ["both", "up", "down"].includes(dipLeg));
assert(from < until);
const jitter = option("jitter", 0);
const negotiate = workspaceHost || upload || process.argv.includes("--negotiate");
const pauseMs = option("pause-ms", 0);
const holdMs = option("hold-ms", 0, 0, 60000);
const lateMs = option("late-ms", 0, 0, 60000);
assert(Number.isInteger(holdMs) && Number.isInteger(lateMs));
assert(holdMs ? lateMs < holdMs && !pauseMs && !upload : !lateMs);
const idleMs = option("idle-ms", 0, 0, 120000);
assert(Number.isInteger(idleMs));
const pauseAfter = option("pause-after", 1_048_576, 1, 64 * 1024 * 1024);
const pauseIndex = option("pause-index", 0);
function finishAt(at: number, length: number, rate: number, begin: number, end: number) {
  if (!dip || at >= end) return at + (rate ? length / (rate * 125) : 0);
  if (at < begin) {
    if (!rate) return at;
    const first = Math.min(length, (begin - at) * rate * 125);
    length -= first;
    at += first / (rate * 125);
  }
  const limited = Math.min(length, (end - at) * dip * 125);
  return at + limited / (dip * 125) + (rate ? (length - limited) / (rate * 125) : 0);
}
const seed = option("seed", 17);
const metered = process.argv.includes("--metered");
const fairIngress = process.argv.includes("--fair-ingress");
const ingressMbps = option("ingress-mbps", 0);
assert(!ingressMbps || fairIngress);
const sameKey = process.argv.includes("--same-key");
const rustSocket = arg("test-rust-socket", "");
const sharedSessions = option("shared-sessions", sameKey ? devices : 0, 0, devices);
assert(Number.isInteger(sharedSessions) && (!sameKey || sharedSessions === devices));
const layouts = arg("layouts", "same,other,split").split(",");
const modes = arg("modes", "off").split(",");
if (hostProcess)
  assert(!upload && !modes.includes("rust") && !modes.includes("known"), "Isolated Host requires Node downloads");
// These scripted GETs have no interactive large-download confirmation.
if (workspaceHost && metered && count) {
  const { RELAY_FREE_AUTO_PREVIEW_MAX_BYTES } = await import("../packages/core/src/index.ts");
  if (bytes > RELAY_FREE_AUTO_PREVIEW_MAX_BYTES) {
    const limit = RELAY_FREE_AUTO_PREVIEW_MAX_BYTES / (1024 * 1024);
    throw new RangeError(
      `--workspace-host --metered requires --mib <= ${limit}. Larger files require confirmation (relay_large_media).`,
    );
  }
}
const known = option("known-mbps", mbps * 0.95);
for (const n of [devices, count, probes, runs, seed]) assert(Number.isInteger(n));
const now = () => performance.now();
// Both endpoints, the Relay, the test traffic shaper and the verifier
// share this Node process. This excludes work in the native daemon.
function nodeUsage() {
  const at = now();
  const cpu = process.cpuUsage();
  const loop = performance.eventLoopUtilization();
  const context = process.resourceUsage();
  return () => {
    const ms = now() - at;
    const { user, system } = process.cpuUsage(cpu);
    const { active, idle } = performance.eventLoopUtilization(loop);
    const end = process.resourceUsage();
    const { rss, heapUsed, external } = process.memoryUsage();
    return {
      ms,
      cpuMs: (user + system) / 1000,
      active,
      idle,
      voluntarySwitches: end.voluntaryContextSwitches - context.voluntaryContextSwitches,
      involuntarySwitches: end.involuntaryContextSwitches - context.involuntaryContextSwitches,
      rss,
      heapUsed,
      external,
    };
  };
}
const ip = "127.0.0.1";
const origin = (port: number) => `ws://${ip}:${port}`;
async function listen(server: Server) {
  server.listen(0, ip);
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  return address.port;
}
function quantile(values: number[], p: number) {
  return values.toSorted((a, b) => a - b)[Math.ceil(p * values.length) - 1];
}
const hostId = "shared-lab",
  key = await generateRelayKey();
const route = {
  accessToken: randomBytes(32).toString("base64url"),
  registrationToken: randomBytes(32).toString("base64url"),
};
const payload = randomBytes(bytes);

// Synthetic HTTP origin for a task-owned daemon. The compatibility fixture
// separately exercises the production Host authorization bridge and storage.
type Outlet = Pick<RelayHostConnector, "connected" | "close" | "egressStats"> & {
  workspace?: WorkspaceReady | null;
  diagnostics?(): Promise<DaemonMediaRelayStatusNotify["egress"]>;
  sample?: Awaited<ReturnType<typeof isolatedOutlet>>["sample"];
};

async function nativeOutlet(relayUrl: string): Promise<Outlet> {
  assert(rustSocket && !upload && !negotiate && !metered, "The native fixture requires unmetered download traffic");
  const { PersistentIpcClient } = await import("../apps/host/src/computer/ipc-client.ts");
  const ipc = new PersistentIpcClient({ socketPath: rustSocket });
  const bridgeToken = randomBytes(32).toString("base64url");
  const origin = createHttpServer((req, res) => {
    if (
      req.headers["x-ramulus-relay-bridge"] !== bridgeToken ||
      !req.headers["x-ramulus-relay-peer-key"] ||
      req.method !== "GET"
    ) {
      res.writeHead(403).end();
      return;
    }
    if (req.url?.startsWith("/api/workspaces/lab/file-preview?")) {
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-length": bytes,
        "x-ramulus-relay-metered": "0",
      });
      res.end(payload);
      return;
    }
    if (req.url === "/api/test") {
      res.writeHead(200, { "content-length": 2 }).end("ok");
      return;
    }
    res.writeHead(404).end();
  });
  const config = {
    enabled: true,
    hostId,
    privateKey: key.privateKey,
    relayUrl,
    registrationToken: route.registrationToken,
    localHttpOrigin: `http://${ip}:${await listen(origin)}`,
    bridgeToken,
  };
  let owned = false;
  const close = async () => {
    origin.closeAllConnections();
    origin.close();
    try {
      if (owned) {
        const stopped = await ipc.mediaRelayConfigure({ ...config, enabled: false }, AbortSignal.timeout(5000));
        assert(!stopped.enabled && !stopped.connected);
      }
    } finally {
      await ipc.close();
    }
  };
  try {
    assert(await ipc.connect());
    assert(ipc.helloInfo()?.capabilities?.media?.relayMuxBridgeAuth);
    const status = () => ipc.mediaRelayStatus(AbortSignal.timeout(3000));
    assert(!(await status()).enabled, "Expected an idle disposable test daemon");
    owned = true;
    await ipc.mediaRelayConfigure(config, AbortSignal.timeout(5000));
    const deadline = now() + 15000;
    while (!(await status()).connected) {
      assert(now() < deadline, "Native registration timed out");
      await sleep(20);
    }
    return {
      connected: true,
      async diagnostics() {
        const state = await status();
        assert(state.connected && state.egress && state.activeSessions === devices + 1);
        const stats = state.egress;
        assert.equal(stats.sessions, devices + 1);
        assert.equal(stats.devices, devices + 1 - Math.max(0, sharedSessions - 1));
        assert.equal(
          stats.activeStreams +
            stats.activeReaders +
            stats.queuedFrames +
            stats.queuedBytes +
            stats.reservedBulkBytes +
            stats.bulkInFlight,
          0,
        );
        assert.equal(stats.overflowedSessions, 0);
        assert(stats.muxBytesByTier[3] >= count * bytes);
        return stats;
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

async function trial(mode: string, layout: string, run: number, workspace?: WorkspaceOutlet) {
  assert(
    mode === "rust" ||
      mode === "off" ||
      mode === "known" ||
      mode === "observe" ||
      mode === "fair" ||
      mode === "pace" ||
      mode === "adaptive",
  );
  assert(layout === "same" || layout === "other" || layout === "split" || layout === "fanout");
  if (layout === "fanout")
    assert(
      devices === 2 && count >= 3 && !sharedSessions,
      "Fanout requires two separate keys and at least three files",
    );
  if (holdMs)
    assert(
      layout === "fanout" ||
        (layout === "split" && count === devices && devices >= 2 && sharedSessions === devices - 1),
      "A paused group must share one key and leave the last file on its own key",
    );
  const fileClient = (index: number) => {
    if (layout === "same") return 0;
    if (layout === "other") return 1;
    if (layout === "fanout") return index === count - 1 ? 2 : 1;
    return 1 + (index % devices);
  };
  const sockets = new Set<Socket>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const started = now();
  let start = Infinity,
    random = (seed + run) >>> 0;
  let hostConnections = 0,
    deviceConnections = 0;
  const peak = { hostDown: 0, hostUp: 0, deviceDown: 0, deviceUp: 0 };
  // Record actual flush batches without changing the network schedule.
  // A delayed timer can release bytes for many nominal slots together.
  const counters = () => ({ maxBatchBytes: 0, maxWrites: 0, maxLateMs: 0, batchLateMs: 0 });
  const delivery = process.argv.includes("--trace-delivery")
    ? { hostDown: counters(), hostUp: counters(), deviceDown: counters(), deviceUp: counters() }
    : undefined;
  const registrationId = workspace?.hostId ?? hostId;
  const relay = createRelayServer({ routes: new Map([[registrationId, route]]), metered, fairIngress, ingressMbps });
  // The configured Host may also GET /v1/info for Web discovery. Verify
  // each upgrade at the Relay and reconcile every accepted TCP connection.
  let hostSockets = 0,
    deviceSockets = 0,
    discoverySockets = 0;
  const discovery = new WeakSet<Socket>();
  relay.server.on("request", (req) => {
    if (req.method !== "GET" || req.url !== RELAY_INFO_PATH || discovery.has(req.socket)) return;
    discovery.add(req.socket);
    discoverySockets++;
  });
  relay.server.on("upgrade", (req) => {
    const url = new URL(req.url ?? "", "http://relay.invalid");
    if (url.pathname !== RELAY_PATH || url.searchParams.get("host") !== registrationId) return;
    if (url.searchParams.get("role") === "host") hostConnections++;
    if (url.searchParams.get("role") === "device") deviceConnections++;
  });
  const port = await listen(relay.server);
  function shaper(device: boolean) {
    return createServer((socket) => {
      if (device) deviceSockets++;
      else hostSockets++;
      const remote = connect(port, ip);
      for (const [a, b] of [
        [socket, remote],
        [remote, socket],
      ] as const) {
        const sendingUp = (a === socket) === device;
        const label = device ? (sendingUp ? "deviceUp" : "deviceDown") : sendingUp ? "hostUp" : "hostDown";
        a.setNoDelay(true);
        sockets.add(a);
        a.on("error", () => a.destroy());
        a.on("close", () => {
          sockets.delete(a);
          b.destroy();
        });
        const pending: { due: number; data: Buffer }[] = [];
        let next = 0,
          prev = 0;
        const pump = () => {
          const time = now();
          const stats = delivery?.[label];
          const late = stats && pending[0] ? Math.max(0, time - pending[0].due) : 0;
          let bytes = 0,
            writes = 0;
          while (pending[0] && pending[0].due <= time) {
            const item = pending.shift();
            if (item && !b.destroyed) {
              b.write(item.data);
              if (stats) {
                bytes += item.data.length;
                writes++;
              }
            }
          }
          if (stats && writes) {
            stats.maxLateMs = Math.max(stats.maxLateMs, late);
            stats.maxWrites = Math.max(stats.maxWrites, writes);
            if (bytes > stats.maxBatchBytes) {
              stats.maxBatchBytes = bytes;
              stats.batchLateMs = late;
            }
          }
          if (!pending[0]) return;
          const timer = setTimeout(
            () => {
              timers.delete(timer);
              pump();
            },
            Math.max(1, Math.ceil(pending[0].due - time)),
          );
          timers.add(timer);
        };
        a.on("data", (data: Buffer) => {
          const t = now();
          const affected =
            (dipLocation === "both" || dipLocation === (device ? "device" : "host")) &&
            (dipLeg === "both" || dipLeg === (sendingUp ? "up" : "down"));
          const rate = device ? deviceMbps : sendingUp ? up : down;
          next = finishAt(Math.max(t, next), data.length, rate, start + from, affected ? start + until : -Infinity);
          peak[label] = Math.max(peak[label], next - t);
          random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
          prev = Math.max(prev, next + (device ? deviceDelay : delay) + (jitter * random) / 2 ** 32);
          pending.push({ due: prev, data });
          if (pending.length === 1) pump();
        });
      }
    });
  }
  const hostProxy = shaper(false),
    deviceProxy = shaper(true);
  const relayUrl = origin(await listen(deviceProxy));
  const clients: (typeof fetch)[] = [];
  let virtual = 0;
  const volume = Array.from({ length: count }, () => 0);
  const seconds: number[] = [];
  const recovery = payloadWindows ? [0] : undefined;
  const totals = Array.from({ length: count }, () => [] as number[]);
  const firstAt = Array.from({ length: count }, () => Infinity);
  function record(index: number, length: number) {
    const elapsed = now() - start;
    const bin = Math.floor(elapsed / 1000);
    if (recovery) {
      const offset = elapsed - (dip ? until : 0);
      const index = offset < 0 ? 0 : 1 + Math.floor(offset / 1000);
      recovery[index] = (recovery[index] ?? 0) + length;
    }
    const row = totals[index];
    assert(row);
    row[bin] = (row[bin] ?? 0) + length;
    firstAt[index] = Math.min(firstAt[index] ?? Infinity, elapsed);
    seconds[bin] = (seconds[bin] ?? 0) + length;
    volume[index] = (volume[index] ?? 0) + length;
  }
  const source = () => {
    let offset = 0;
    return new ReadableStream<Uint8Array>({
      async pull(c) {
        if (offset >= bytes) {
          c.close();
          return;
        }
        const chunk = Uint8Array.from(payload.subarray(offset, offset + 65536));
        if (mode === "known") {
          const at = Math.max(now(), virtual);
          virtual = at + chunk.length / (known * 125);
          if (at > now()) await sleep(Math.ceil(at - now()));
        }
        offset += chunk.length;
        c.enqueue(chunk);
      },
    });
  };
  let allPaused: (() => void) | undefined;
  const allReadersPaused = holdMs
    ? new Promise<void>((resolve) => {
        allPaused = resolve;
      })
    : undefined;
  const paused = holdMs ? { count: 0, allAt: 0, requestedAt: 0, resumedAt: Infinity } : undefined;
  async function check(body: ReadableStream<Uint8Array> | null, index: number) {
    assert(body);
    if (paused && index !== count - 1) {
      if (++paused.count === count - 1) {
        paused.allAt = now() - start;
        allPaused?.();
      }
      await sleep(holdMs);
      paused.resumedAt = Math.min(paused.resumedAt, now() - start);
    }
    const reader = body.getReader();
    let offset = 0;
    for (;;) {
      const result = await reader.read();
      if (result.done) break;
      const part = result.value;
      assert(payload.subarray(offset, offset + part.length).equals(part));
      if (index === pauseIndex && pauseMs && offset < pauseAfter && offset + part.length >= pauseAfter)
        await sleep(pauseMs);
      record(index, part.length);
      offset += part.length;
    }
    assert.equal(offset, bytes);
  }
  let host: Outlet | undefined;
  let stage = "setup";
  let attemptedProbes = 0;
  let reported = false;
  // Capture the first error immediately. By the end of the probe loop
  // the failing socket may already have disappeared or reconnected.
  function reportFailure(error: unknown) {
    if (reported) return;
    reported = true;
    const name = error instanceof Error ? error.name : "";
    const kind = ["StreamResetError", "AbortError", "TimeoutError", "AssertionError"].includes(name) ? name : "other";
    console.error(
      JSON.stringify({
        failed: true,
        stage,
        kind,
        run,
        mode,
        layout,
        upload,
        elapsedMs: now() - (Number.isFinite(start) ? start : started),
        attemptedProbes,
        delivery,
        expectedBytes: bytes * count,
        verifiedBytes: volume.reduce((a, b) => a + b, 0),
        hostConnections,
        deviceConnections,
        hostSockets,
        deviceSockets,
        discoverySockets,
        connectedDevices: clients.filter((send) => getRelayFetchTelemetry(send)?.connected).length,
        traffic: relay.sessionTraffic(),
        writers: relay.deviceWriterStats(),
        sessionEnds: relay.sessionEndStats(),
      }),
    );
  }
  const startOutlet = async () =>
    workspace
      ? workspace.connect({
          mode,
          hostId: registrationId,
          clients: devices + 1,
          relayUrl: origin(await listen(hostProxy)),
          registrationToken: route.registrationToken,
          accessToken: route.accessToken,
          bytes,
        })
      : hostProcess
        ? isolatedOutlet({
            mode,
            hostId,
            privateKey: key.privateKey,
            relayUrl: origin(await listen(hostProxy)),
            registrationToken: route.registrationToken,
            metered,
            payload,
          })
        : mode === "rust"
          ? nativeOutlet(origin(await listen(hostProxy)))
          : startRelayHost({
              hostId,
              privateKey: key.privateKey,
              relayUrl: origin(await listen(hostProxy)),
              registrationToken: route.registrationToken,
              egressMode: egressMode(mode),
              allowSmallUploadCredits: () => !metered,
              async fetch(request) {
                const url = new URL(request.url),
                  index = Number(url.searchParams.get("i"));
                if (url.pathname.endsWith("/file-preview")) {
                  return new Response(source(), {
                    headers: {
                      "content-type": "application/octet-stream",
                      "content-length": String(bytes),
                      "x-ramulus-relay-metered": metered ? "1" : "0",
                    },
                  });
                }
                if (url.pathname.endsWith("/attachments")) await check(request.body, index);
                return new Response("ok");
              },
            });
  type Access = { grantId: string; headers: Record<string, string> };
  const grants = new Map<typeof fetch, Access>();
  const pair = async (ready: WorkspaceReady) => {
    const { inspectHostInvitation, prepareDeviceRedemption, redeemHostInvitation } = await import(
      "../packages/client/src/remote-host.ts"
    );
    const signal = AbortSignal.timeout(30000);
    await Promise.all(
      ready.invitations.map(async (invitation, index) => {
        const send = clients[index];
        assert(send && invitation.hostId === registrationId);
        const pinned = (target: (typeof invitation.routes)[number], id: string) => {
          assert(id === registrationId && target.kind === "relay" && target.origin === invitation.routes[0]?.origin);
          return send;
        };
        const inspected = await inspectHostInvitation(invitation, pinned, signal);
        const pending = await prepareDeviceRedemption(inspected, `Device ${index}`);
        const binding = await redeemHostInvitation(invitation, pending, pinned, signal);
        assert(
          binding.grant.scope === "selected_workspaces" &&
            binding.grant.workspaceIds.length === 1 &&
            binding.grant.workspaceIds[0] === ready.workspaceId,
        );
        grants.set(send, {
          grantId: binding.grant.id,
          headers: {
            authorization: `Ramulus-Device ${binding.token}`,
            "x-ramulus-host": binding.hostId,
            "x-ramulus-epoch": binding.dataEpoch,
          },
        });
      }),
    );
    assert(
      grants.size === clients.length && new Set([...grants.values()].map((g) => g.grantId)).size === clients.length,
    );
  };
  const small = async (send: typeof fetch) => {
    const t = now();
    const signal = AbortSignal.timeout(15000);
    if (workspace) {
      const grant = grants.get(send);
      assert(grant);
      const res = await send("https://ramulus.invalid/api/host/device-session/grant", {
        headers: grant.headers,
        signal,
      });
      assert(res.ok && res.headers.get("x-ramulus-relay-metered") === String(Number(metered)));
      assert((await res.json()).id === grant.grantId);
    } else {
      const res = await send("https://ramulus.invalid/api/test", { signal });
      assert.equal(await res.text(), "ok");
    }
    return now() - t;
  };
  try {
    host = await startOutlet();
    while (!host.connected) {
      assert(now() - started < 15000);
      await sleep(10);
    }
    const deviceKey = (await generateRelayKey()).privateKey;
    const ready = host.workspace;
    assert(Boolean(ready) === workspaceHost);
    for (let i = 0; i <= devices; i++) {
      const target = ready?.invitations[i]?.routes[0];
      assert(!ready || (target?.kind === "relay" && target.accessToken === route.accessToken));
      clients.push(
        createRelayFetch({
          hostId: registrationId,
          relayUrl,
          accessToken: route.accessToken,
          hostPublicKey: target?.kind === "relay" ? target.hostPublicKey : key.publicKey,
          responsiveDuplex: mode === "adaptive" || mode === "pace",
          ...(i && i <= sharedSessions ? { privateKey: deviceKey } : {}),
        }),
      );
    }
    if (ready) await pair(ready);
    else if (negotiate)
      await Promise.all(
        clients.map(async (send) => {
          const res = await send("https://ramulus.invalid/api/host/identity", { signal: AbortSignal.timeout(15000) });
          assert.equal(await res.text(), "ok");
        }),
      );
    await Promise.all(clients.map(small));
    const interactive = clients[0];
    assert(interactive);
    const baseline = await small(interactive);
    const trace: number[][] = [];
    const reads: Promise<number>[] = [],
      slip: number[] = [],
      times: number[] = [];
    for (const name of Object.keys(peak) as (keyof typeof peak)[]) peak[name] = 0;
    if (delivery) for (const stats of Object.values(delivery)) Object.assign(stats, counters());
    // Sample only at interval boundaries. A periodic IPC poll would
    // introduce the very wakeups that the idle comparison looks for.
    stage = "transfer";
    await host.sample?.("begin");
    const usage = nodeUsage();
    start = now();
    const all = Promise.all(
      volume.map(async (_, i) => {
        const send = clients[fileClient(i)];
        assert(send);
        if (paused && i === count - 1) {
          await allReadersPaused;
          await sleep(lateMs);
          paused.requestedAt = now() - start;
        }
        const signal = AbortSignal.timeout(300_000);
        const url = `https://ramulus.invalid/api/workspaces/lab/${upload ? "attachments" : "file-preview"}?i=${i}`;
        if (upload) {
          const res = await send(url, {
            signal,
            method: "POST",
            body: source(),
            duplex: "half",
            headers: { "content-type": "application/octet-stream" },
          } as RequestInit);
          assert.equal(await res.text(), "ok");
        } else if (ready) {
          const grant = grants.get(send);
          assert(grant);
          const response = await send(
            `https://ramulus.invalid/api/workspaces/${ready.workspaceId}/file-preview?path=shared.bin&download=1`,
            { signal, headers: grant.headers },
          );
          assert.equal(response.status, 200, "Unexpected workspace download status");
          assert.equal(Number(response.headers.get("content-length")), bytes, "Unexpected workspace file size");
          assert(response.headers.get("x-ramulus-relay-metered") === String(Number(metered)));
          await check(response.body, i);
        } else await check((await send(url, { signal })).body, i);
        times[i] = now() - start;
      }),
    );
    void all.catch(reportFailure);
    for (let i = 1; i <= probes; i++) {
      const target = start + probeOffsetMs + i * probeIntervalMs;
      await sleep(Math.max(1, target - now()));
      const stats = host.egressStats?.();
      if (stats)
        trace.push([
          Math.round(stats.rate),
          stats.inFlight,
          stats.payloadBytes,
          stats.deliveredBytes,
          Math.round(peak.hostDown),
          stats.rtt,
        ]);
      attemptedProbes++;
      slip.push(now() - target);
      const task = small(interactive);
      void task.catch(reportFailure);
      reads.push(task);
    }
    await all;
    const samples = await Promise.all(reads);
    stage = "verify";
    assert(volume.every((n) => n === bytes));
    if (paused)
      assert(
        paused.count === count - 1 && paused.allAt <= paused.requestedAt && paused.requestedAt < paused.resumedAt,
        "Missed the pause window",
      );
    function verifyConnections() {
      assert.equal(hostConnections, 1);
      assert.equal(deviceConnections, devices + 1);
      assert.equal(deviceSockets, deviceConnections);
      assert.equal(hostSockets, hostConnections + discoverySockets);
      assert(discoverySockets <= (workspaceHost ? 1 : 0));
    }
    verifyConnections();
    assert(clients.every((send) => getRelayFetchTelemetry(send)?.connected));
    const activeUsage = usage();
    const traffic = relay.sessionTraffic();
    const hostUsage = await host.sample?.("active");
    if (hostUsage) {
      assert.equal(hostUsage.queries, probes + count);
      assert.equal(hostUsage.bodyBytes, count * bytes);
      if (ready) {
        assert.equal(hostUsage.grantResponses, probes);
        assert.equal(hostUsage.fileResponses, count);
      }
    }
    const egress = hostUsage?.egress ?? host.egressStats?.();
    if (mode === "observe") {
      assert(
        egress && !egress.timer && !egress.timerFires && !egress.grants && !egress.paceWaitMs && !egress.readyWaitMs,
      );
    }
    const idleUsage = async () => {
      const idle = nodeUsage();
      await sleep(idleMs);
      const usage = idle();
      const idleHost = await host?.sample?.("idle");
      if (idleHost) assert(!idleHost.queries && !idleHost.bodyBytes && !idleHost.pulls);
      const stats = idleHost?.egress ?? host?.egressStats?.();
      return {
        usage,
        hostUsage: idleHost,
        traffic: relay.sessionTraffic(),
        schedulerPending: stats?.pending,
        schedulerTimer: stats?.timer,
        schedulerWakes: stats && egress ? stats.timerFires - egress.timerFires : undefined,
      };
    };
    const completion = count ? Math.max(...times) : null;
    const commonStart = Math.ceil(Math.max(...firstAt) / 1000);
    const commonEnd = Math.floor(Math.min(...times) / 1000);
    const commonSeconds = count ? Math.max(0, commonEnd - commonStart) : 0;
    // Group simultaneous traffic by the same authenticated key used by
    // the scheduler. Opening extra sessions must not buy another share.
    const fileBuckets = volume.map((_, i) => Math.max(0, fileClient(i) - Math.max(1, sharedSessions)));
    const buckets = Array.from({ length: count ? 1 + Math.max(...fileBuckets) : 0 }, () => 0);
    for (const [i, row] of totals.entries()) {
      const bucket = fileBuckets[i] ?? 0;
      buckets[bucket] = (buckets[bucket] ?? 0) + row.slice(commonStart, commonEnd).reduce((sum, n) => sum + n, 0);
    }
    const sum = buckets.reduce((a, b) => a + b, 0);
    const jain = sum > 0 ? sum ** 2 / (buckets.length * buckets.reduce((a, b) => a + b * b, 0)) : null;
    stage = "idle";
    const idleWindow = idleMs ? await idleUsage() : undefined;
    verifyConnections();
    const nativeEgress = await host.diagnostics?.();
    const sessionEnds = relay.sessionEndStats();
    assert(
      Object.values(sessionEnds.counts).every((n) => n === 0),
      "Session ended before teardown",
    );
    console.log(
      JSON.stringify({
        run,
        mode,
        layout,
        upload,
        metered,
        ...(ready
          ? { workspaceHost: true, pairedDevices: grants.size, hostSockets, deviceSockets, discoverySockets }
          : {}),
        sameKey,
        sharedSessions,
        negotiate,
        pauseMs,
        pauseAfter,
        pauseIndex,
        ...(paused ? { holdMs, lateMs, paused } : {}),
        dipLocation,
        commonSeconds,
        buckets,
        jain,
        firstAt,
        hostConnections,
        deviceConnections,
        bytes,
        files: count,
        delay,
        deviceDelay,
        deviceMbps,
        down,
        up,
        dip,
        from,
        until,
        dipLeg,
        jitter,
        seed,
        known: mode === "known" ? known : undefined,
        baseline,
        peak,
        delivery,
        times,
        completion,
        goodputMbps: completion === null ? null : (bytes * count * 8) / (1000 * completion),
        seconds,
        ...(recovery ? { payloadBins: { down: Array.from(recovery, (n) => n ?? 0) } } : {}),
        fileSeconds: process.argv.includes("--trace-files")
          ? totals.map((row) => Array.from(row, (bytes) => bytes ?? 0))
          : undefined,
        p50: quantile(samples, 0.5),
        p95: quantile(samples, 0.95),
        max: Math.max(...samples),
        probeIntervalMs,
        ...(probeOffsetMs ? { probeOffsetMs } : {}),
        slip,
        samples,
        trace,
        traffic,
        nodeUsage: activeUsage,
        hostUsage,
        idleMs,
        idleWindow,
        sessionEnds,
        fairIngress,
        ingressMbps,
        ingress: relay.ingressStats(),
        egress,
        nativeEgress,
      }),
    );
  } catch (error) {
    reportFailure(error);
    throw error;
  } finally {
    for (const send of clients) closeRelayFetch(send);
    for (const socket of sockets) socket.destroy();
    for (const timer of timers) clearTimeout(timer);
    deviceProxy.close();
    hostProxy.close();
    try {
      await host?.close();
    } finally {
      await relay.close();
    }
  }
}
for (let run = 1; run <= runs; run++)
  for (const layout of layouts)
    for (const mode of run % 2 ? modes : [...modes].reverse()) {
      if (workspaceHost) await withWorkspaceOutlet(payload, (workspace) => trial(mode, layout, run, workspace));
      else await trial(mode, layout, run);
    }
