/** Loopback cancellation and reconnect soak with a bounded, reproducible offered load.
 * pnpm exec node scripts/bench-relay-soak.ts --seconds=1800 --idle=300 --mode=adaptive */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { createRelayServer } from "../apps/relay/src/service.ts";
import {
  closeRelayFetch,
  createRelayFetch,
  egressMode,
  generateRelayKey,
  startRelayHost,
} from "../packages/relay-transport/src/index.ts";

const arg = (name: string, initial: string) =>
  process.argv.find((x) => x.startsWith(`--${name}=`))?.split("=")[1] ?? initial;
const mode = egressMode(arg("mode", "adaptive"));
const seconds = Number(arg("seconds", "1800"));
const idle = Number(arg("idle", "300"));
assert(Number.isInteger(seconds) && seconds >= 1 && seconds <= 3600);
assert(Number.isInteger(idle) && idle >= 1 && idle <= 600);
const hostId = "relay-soak";
const tokens = {
  registrationToken: randomBytes(32).toString("base64url"),
  accessToken: randomBytes(32).toString("base64url"),
};
const relay = createRelayServer({ routes: new Map([[hostId, tokens]]) });
const key = await generateRelayKey();
relay.server.listen(0, "127.0.0.1");
await once(relay.server, "listening");
const address = relay.server.address();
assert(address && typeof address === "object");
const relayUrl = `ws://127.0.0.1:${address.port}`;
const chunk = randomBytes(32768);
let sources = 0;
const host = startRelayHost({
  relayUrl,
  hostId,
  privateKey: key.privateKey,
  registrationToken: tokens.registrationToken,
  egressMode: mode,
  fetch(req) {
    if (!new URL(req.url).pathname.endsWith("file-preview")) return new Response("ok");
    sources++;
    let left = 32;
    let closed = false;
    const stop = () => {
      if (!closed) {
        closed = true;
        sources--;
      }
    };
    return new Response(
      new ReadableStream({
        async pull(c) {
          await sleep(36);
          if (closed) return;
          c.enqueue(chunk);
          if (!--left) {
            c.close();
            stop();
          }
        },
        cancel: stop,
      }),
      {
        headers: {
          "content-type": "application/octet-stream",
          "content-length": String(chunk.length * 32),
          "x-ramulus-relay-metered": "0",
        },
      },
    );
  },
});
const loop = monitorEventLoopDelay({ resolution: 20 });
const began = performance.now();
const cpu = process.cpuUsage();
const sends = new Set<typeof fetch>();
let cancelled = 0,
  finished = 0,
  reconnects = 0,
  delivered = 0;
const peak = { rss: 0, heapUsed: 0, external: 0 };
let idleWakes: number | undefined;
function sample(phase: string) {
  const memory = process.memoryUsage();
  for (const k of ["rss", "heapUsed", "external"] as const) peak[k] = Math.max(peak[k], memory[k]);
  const scheduler = host.egressStats?.();
  const writers = relay.deviceWriterStats();
  const sessionEnds = relay.sessionEndStats();
  const { writer_age, writer_bytes, writer_frames, writer_timeout } = sessionEnds.counts;
  assert.equal(writer_age + writer_bytes + writer_frames + writer_timeout, 0, "Device writer reached a hard limit");
  const { writerSocketCauses, counts } = sessionEnds;
  assert.equal(
    Object.values(writerSocketCauses).reduce((total, n) => total + n, 0),
    counts.writer_socket,
    "Writer socket categories do not reconcile",
  );
  const quiet = phase === "idle" || phase === "done";
  if (quiet) {
    assert(
      Object.values(writers).every((n) => n === 0),
      "Device writer remained active",
    );
    assert.equal(sources, 0);
    assert.equal(
      Object.values(counts).reduce((sum, n) => sum + n, 0),
      reconnects,
      "Session end count mismatch",
    );
  }
  if (scheduler) {
    assert(scheduler.peakReaders <= 8 && scheduler.peakHeldBytes <= 8 * 65536);
    if (quiet) {
      idleWakes ??= scheduler.timerFires;
      assert.equal(scheduler.timerFires, idleWakes);
      for (const n of [
        scheduler.activeDevices,
        scheduler.producingDevices,
        scheduler.queuedDevices,
        scheduler.activeSessions,
        scheduler.activeStreams,
        scheduler.heldBytes,
        scheduler.readers,
        scheduler.waitingReaders,
        scheduler.pending,
        scheduler.queuedBytes,
        scheduler.inFlight,
      ])
        assert.equal(n, 0);
      assert(!scheduler.timer);
    }
  }
  console.log(
    JSON.stringify({
      mode,
      phase,
      elapsed: Math.round(performance.now() - began),
      memory,
      peak,
      cpu: process.cpuUsage(cpu),
      loopP95: loop.percentile(95) / 1e6,
      loopMax: loop.max / 1e6,
      traffic: relay.sessionTraffic(),
      writers,
      sessionEnds,
      sources,
      cancelled,
      finished,
      reconnects,
      delivered,
      scheduler,
    }),
  );
  assert.equal(writerSocketCauses.pump_exception + writerSocketCauses.send_callback, 0, "Device writer failed");
  loop.reset();
}
const controller = new AbortController();
const signal = AbortSignal.any([controller.signal, AbortSignal.timeout((seconds + idle + 50) * 1000)]);
async function worker(id: number) {
  const identity = await generateRelayKey();
  let send: typeof fetch | undefined;
  try {
    for (let i = 0; performance.now() - began < seconds * 1000; i++) {
      if (!send) {
        send = createRelayFetch({
          relayUrl,
          hostId,
          accessToken: tokens.accessToken,
          hostPublicKey: key.publicKey,
          privateKey: identity.privateKey,
        });
        sends.add(send);
        const warm = await send("https://ramulus.invalid/api/host/identity", { signal });
        assert.equal(await warm.text(), "ok");
        reconnects++;
      }
      const res = await send("https://ramulus.invalid/api/workspaces/lab/file-preview", { signal });
      assert(res.ok && res.body);
      const reader = res.body.getReader();
      let n = 0;
      while (true) {
        const item = await reader.read();
        if (item.done) {
          assert.equal(n, 32 * chunk.length);
          finished++;
          break;
        }
        const part = Buffer.from(item.value);
        for (let offset = 0; offset < part.length; ) {
          const start = n % chunk.length;
          const length = Math.min(chunk.length - start, part.length - offset);
          assert(chunk.subarray(start, start + length).equals(part.subarray(offset, offset + length)));
          n += length;
          delivered += length;
          offset += length;
        }
        if (id !== 0 && n >= chunk.length * (2 + (i % 8))) {
          await reader.cancel();
          cancelled++;
          break;
        }
        if (id === 0) await sleep(90, undefined, { signal });
      }
      if ((i + id) % 5 === 0) {
        sends.delete(send);
        closeRelayFetch(send);
        send = undefined;
      }
      await sleep(100, undefined, { signal });
    }
  } finally {
    if (send) {
      sends.delete(send);
      closeRelayFetch(send);
    }
  }
}
let phase = "active";
loop.enable();
const sampler = setInterval(() => sample(phase), 15000);
try {
  while (!host.connected) {
    assert(performance.now() - began < 10000);
    await sleep(20);
  }
  await Promise.all([0, 1, 2].map(worker));
  const until = performance.now() + 10000;
  while (sources || host.egressStats?.()?.activeSessions || relay.deviceWriterStats().devices) {
    assert(performance.now() < until, "session or reader remained live");
    await sleep(50);
  }
  phase = "idle";
  sample(phase);
  await sleep(idle * 1000, undefined, { signal });
  sample("done");
} finally {
  controller.abort();
  clearInterval(sampler);
  loop.disable();
  for (const send of sends) closeRelayFetch(send);
  await host.close();
  await relay.close();
}
