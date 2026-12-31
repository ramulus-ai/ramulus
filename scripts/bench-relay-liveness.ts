/** Real default keepalive and passive expiry test. No external endpoints or credentials. */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { createRelayServer } from "../apps/relay/src/service.ts";
import {
  closeRelayFetch,
  createRelayFetch,
  generateRelayKey,
  getRelayFetchTelemetry,
  probeRelayFetch,
  startRelayHost,
} from "../packages/relay-transport/src/index.ts";

const fast = process.argv.includes("--fast");
const interval = fast ? 100 : 15_000;
const duration = fast ? 4_500 : 421_000;
const hostId = "liveness";
const tokens = {
  registrationToken: randomBytes(32).toString("base64url"),
  accessToken: randomBytes(32).toString("base64url"),
};
const relay = createRelayServer({ routes: new Map([[hostId, tokens]]), ...(fast ? { idleTimeoutMs: 2000 } : {}) });
relay.server.listen(0, "127.0.0.1");
await once(relay.server, "listening");
const addr = relay.server.address();
assert(addr && typeof addr === "object");
const relayUrl = `ws://127.0.0.1:${addr.port}`;
const key = await generateRelayKey();
const timing = fast ? { pingIntervalMs: 300 } : {};
const data = new TextEncoder().encode(": heartbeat\n\n");
const clients: (typeof fetch)[] = [];
const timers = new Set<ReturnType<typeof setInterval>>();
const host = startRelayHost({
  hostId,
  relayUrl,
  registrationToken: tokens.registrationToken,
  privateKey: key.privateKey,
  ...timing,
  fetch(request) {
    const path = new URL(request.url).pathname;
    let timer: ReturnType<typeof setInterval> | undefined;
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(data);
          if (path === "/api/quiet") return;
          timer = setInterval(
            () => controller.enqueue(data),
            path === "/api/ordinary" ? (fast ? 1100 : 110_000) : interval,
          );
          timers.add(timer);
        },
        cancel() {
          clearInterval(timer);
          if (timer) timers.delete(timer);
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  },
});
const stop = new AbortController();
const modes = ["receive", "quiet", "probe", "ordinary"];
const counts = Object.fromEntries(modes.map((mode) => [mode, 0]));
const readers: Promise<unknown>[] = [];
const deadline = AbortSignal.timeout(duration + 20_000);
try {
  while (!host.connected) await sleep(20, undefined, { signal: deadline });
  await Promise.all(
    modes.map(async (mode) => {
      const send = createRelayFetch({
        hostId,
        relayUrl,
        accessToken: tokens.accessToken,
        hostPublicKey: key.publicKey,
        ...timing,
      });
      clients.push(send);
      const response = await send(`https://ramulus.invalid/api/${mode}`, {
        signal: AbortSignal.any([stop.signal, deadline]),
      });
      assert(response.body);
      if (mode === "probe")
        timers.add(setInterval(() => void probeRelayFetch(send, 2000).catch(() => {}), fast ? 500 : 60_000));
      const reader = response.body.getReader();
      const run = async () => {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) throw new Error(`unexpected EOF for ${mode}`);
          assert.deepEqual(value, data);
          counts[mode] = (counts[mode] ?? 0) + 1;
        }
      };
      const task = run();
      readers.push(task);
      void task.catch(() => {});
    }),
  );
  const started = performance.now();
  const end = await Promise.race([sleep(duration, "end", { signal: stop.signal }), ...readers]);
  assert.equal(end, "end");
  assert(clients.every((send) => getRelayFetchTelemetry(send)?.connected));
  assert(host.connected);
  assert(
    (counts.receive ?? 0) >= Math.floor(duration / interval) * 0.9 &&
      (counts.probe ?? 0) >= Math.floor(duration / interval) * 0.9,
  );
  assert.equal(counts.quiet, 1);
  assert((counts.ordinary ?? 0) >= 4);
  console.log(JSON.stringify({ durationMs: performance.now() - started, fast, counts, ...relay.sessionTraffic() }));
} finally {
  stop.abort();
  for (const timer of timers) clearInterval(timer);
  for (const send of clients) closeRelayFetch(send);
  await Promise.allSettled(readers);
  await host.close();
  await relay.close();
}
