import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { request as httpRequest } from "node:http";
import {
  createRelayFetch,
  encodeRelayControlMessage,
  generateRelayKey,
  importRelayKey,
  isRelayPublicHookId,
  parseRelayControlMessage,
  RELAY_CHALLENGE_PREFIX,
  RELAY_CTRL_PREFIX,
  RELAY_PATH,
  RELAY_PROTOCOL,
  RELAY_READY,
  RELAY_TOKEN_PROTOCOL,
  RELAY_WEBHOOK_MAX_BODY_BYTES,
  type RelayHostConnector,
  type RelayPublicWebhookDelivery,
  signRelayHostChallenge,
  startRelayHost,
} from "@ramulus/relay-transport";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket as WsClient } from "ws";
import { createRelayServer, type RelayRoute, type RelayServerOptions } from "./service.ts";

const randomToken = () => randomBytes(32).toString("base64url");
const makeHookId = (prefix = "hook_") => `${prefix}${randomBytes(24).toString("base64url")}`;
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((dispose) => dispose()));
});

async function startTestRelay(
  routes: ReadonlyMap<string, RelayRoute>,
  serverOptions?: Omit<RelayServerOptions, "routes">,
) {
  const relay = createRelayServer({ routes, ...serverOptions });
  cleanups.push(() => relay.close());
  relay.server.listen(0, "127.0.0.1");
  await once(relay.server, "listening");
  const address = relay.server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address");
  return {
    relay,
    httpOrigin: `http://127.0.0.1:${address.port}`,
    wsOrigin: `ws://127.0.0.1:${address.port}`,
  };
}

async function openRawHostControlWs(
  wsOrigin: string,
  hostId: string,
  registrationToken: string,
  privateKey: string,
): Promise<WsClient> {
  const ws = new WsClient(`${wsOrigin}${RELAY_PATH}?host=${hostId}&role=host`, [
    RELAY_PROTOCOL,
    `${RELAY_TOKEN_PROTOCOL}${registrationToken}`,
  ]);
  cleanups.push(async () => ws.terminate());
  const key = importRelayKey(privateKey);
  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => reject(err);
    const onClose = (code: number, reason: Buffer) => reject(new Error(`closed:${code}:${reason.toString()}`));
    const onMessage = (raw: Buffer | string) => {
      const text = typeof raw === "string" ? raw : raw.toString("utf8");
      if (text.startsWith(RELAY_CHALLENGE_PREFIX)) {
        const nonce = text.slice(RELAY_CHALLENGE_PREFIX.length);
        void signRelayHostChallenge(key, hostId, nonce).then((reply) => ws.send(reply));
        return;
      }
      if (text === RELAY_READY) {
        ws.off("error", onError);
        ws.off("close", onClose);
        ws.off("message", onMessage);
        resolve();
        return;
      }
      reject(new Error(`unexpected:${text}`));
    };
    ws.on("error", onError);
    ws.on("close", onClose);
    ws.on("message", onMessage);
  });
  return ws;
}

function sendChunkedPost(
  origin: string,
  path: string,
  chunks: Buffer[],
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  const url = new URL(path, origin);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: url.hostname,
        port: Number(url.port),
        path: url.pathname + url.search,
        method: "POST",
        headers: {
          "content-type": "application/octet-stream",
          "transfer-encoding": "chunked",
        },
      },
      (res) => {
        const parts: Buffer[] = [];
        res.on("data", (chunk: Buffer) => parts.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(parts).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    for (const chunk of chunks) req.write(chunk);
    req.end();
  });
}

describe("Relay public webhook ingress & ctrl: wire protocol", () => {
  it("validates publicHookId format, HTTP method, unknown hooks, and ctrl: helper parsing", async () => {
    expect(isRelayPublicHookId("short")).toBe(false);
    expect(isRelayPublicHookId("a".repeat(31))).toBe(false);
    expect(isRelayPublicHookId("a".repeat(32))).toBe(true);
    expect(isRelayPublicHookId("a".repeat(64))).toBe(true);
    expect(isRelayPublicHookId("a".repeat(65))).toBe(false);
    expect(isRelayPublicHookId(`${"a".repeat(31)}!`)).toBe(false);

    const encoded = encodeRelayControlMessage({
      type: "hook.sync",
      hooks: [{ publicHookId: "a".repeat(32), offlinePolicy: "reject_503" }],
    });
    expect(encoded.startsWith(RELAY_CTRL_PREFIX)).toBe(true);
    expect(parseRelayControlMessage(encoded)).toEqual({
      type: "hook.sync",
      hooks: [{ publicHookId: "a".repeat(32), offlinePolicy: "reject_503" }],
    });
    expect(parseRelayControlMessage("not-ctrl")).toBeNull();
    expect(parseRelayControlMessage(`${RELAY_CTRL_PREFIX}{bad-json`)).toBeNull();

    const hostId = "host-val";
    const route = { registrationToken: randomToken(), accessToken: randomToken() };
    const { httpOrigin } = await startTestRelay(new Map([[hostId, route]]));

    const badShort = await fetch(`${httpOrigin}/hooks/too-short`, { method: "POST", body: "{}" });
    expect(badShort.status).toBe(400);

    const badChar = await fetch(`${httpOrigin}/hooks/${"a".repeat(31)}!`, { method: "POST", body: "{}" });
    expect(badChar.status).toBe(400);

    const validUnknown = makeHookId();
    const wrongMethod = await fetch(`${httpOrigin}/hooks/${validUnknown}`, { method: "GET" });
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get("allow")).toBe("POST");

    const notFound = await fetch(`${httpOrigin}/hooks/${validUnknown}`, { method: "POST", body: "{}" });
    expect(notFound.status).toBe(404);
  });

  it("enforces token-bucket rate limit (429) with Retry-After and refills over time", async () => {
    let nowMs = 1_000_000;
    const hostId = "host-rate";
    const route = { registrationToken: randomToken(), accessToken: randomToken() };
    const { httpOrigin, wsOrigin } = await startTestRelay(new Map([[hostId, route]]), {
      webhookIngress: {
        rateLimitCapacity: 3,
        rateLimitRefillPerSec: 1,
        now: () => nowMs,
      },
    });
    const hostKey = await generateRelayKey();
    const hookId = makeHookId();
    const connector = startRelayHost({
      relayUrl: wsOrigin,
      hostId,
      registrationToken: route.registrationToken,
      privateKey: hostKey.privateKey,
      fetch: () => Response.json({ ok: true }),
      publicHooks: [{ publicHookId: hookId, offlinePolicy: "reject_503" }],
      onPublicWebhook: async () => ({ status: 200, body: { ok: true } }),
    });
    cleanups.push(() => connector.close());
    await vi.waitFor(() => expect(connector.connected).toBe(true));

    for (let i = 0; i < 3; i++) {
      const res = await fetch(`${httpOrigin}/hooks/${hookId}`, { method: "POST", body: `{"n":${i}}` });
      expect(res.status).toBe(200);
    }

    const limited = await fetch(`${httpOrigin}/hooks/${hookId}`, { method: "POST", body: '{"n":3}' });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);

    // Advance clock by 1.2s -> 1 token refilled
    nowMs += 1_200;
    const refilled = await fetch(`${httpOrigin}/hooks/${hookId}`, { method: "POST", body: '{"n":4}' });
    expect(refilled.status).toBe(200);
  });

  it("enforces strict raw body limit <= 32_768 bytes (413) for both content-length and chunked bodies", async () => {
    const hostId = "host-size";
    const route = { registrationToken: randomToken(), accessToken: randomToken() };
    const { httpOrigin, wsOrigin } = await startTestRelay(new Map([[hostId, route]]));
    const hostKey = await generateRelayKey();
    const hookId = makeHookId();
    const deliveries: RelayPublicWebhookDelivery[] = [];

    const connector = startRelayHost({
      relayUrl: wsOrigin,
      hostId,
      registrationToken: route.registrationToken,
      privateKey: hostKey.privateKey,
      fetch: () => Response.json({ ok: true }),
      publicHooks: [{ publicHookId: hookId, offlinePolicy: "reject_503" }],
      onPublicWebhook: async (payload) => {
        deliveries.push(payload);
        return { status: 202, body: { received: Buffer.from(payload.bodyBase64, "base64").byteLength } };
      },
    });
    cleanups.push(() => connector.close());
    await vi.waitFor(() => expect(connector.connected).toBe(true));

    const exact = randomBytes(RELAY_WEBHOOK_MAX_BODY_BYTES);
    const okRes = await fetch(`${httpOrigin}/hooks/${hookId}`, {
      method: "POST",
      body: exact,
      headers: { "content-type": "application/octet-stream" },
    });
    expect(okRes.status).toBe(202);
    expect(await okRes.json()).toEqual({ received: RELAY_WEBHOOK_MAX_BODY_BYTES });
    expect(deliveries).toHaveLength(1);

    const tooBig = randomBytes(RELAY_WEBHOOK_MAX_BODY_BYTES + 1);
    const clRes = await fetch(`${httpOrigin}/hooks/${hookId}`, {
      method: "POST",
      body: tooBig,
      headers: { "content-type": "application/octet-stream" },
    });
    expect(clRes.status).toBe(413);

    const chunkedTooBig = await sendChunkedPost(httpOrigin, `/hooks/${hookId}`, [
      randomBytes(20_000),
      randomBytes(12_769),
    ]);
    expect(chunkedTooBig.status).toBe(413);
    expect(deliveries).toHaveLength(1);
  });

  it("forwards opaque headers/bodyBase64/method/receivedAt without secrets and coexists with Noise fetch", async () => {
    const hostId = "host-forward";
    const route = { registrationToken: randomToken(), accessToken: randomToken() };
    const { httpOrigin, wsOrigin } = await startTestRelay(new Map([[hostId, route]]));
    const hostKey = await generateRelayKey();
    const hookId = makeHookId();
    const seen: RelayPublicWebhookDelivery[] = [];

    const connector = startRelayHost({
      relayUrl: wsOrigin,
      hostId,
      registrationToken: route.registrationToken,
      privateKey: hostKey.privateKey,
      fetch: (req) => Response.json({ path: new URL(req.url).pathname }),
      onPublicWebhook: async (payload) => {
        seen.push(payload);
        return { status: 200, body: { accepted: true, delayed: payload.delayedDelivery } };
      },
    });
    cleanups.push(() => connector.close());
    await vi.waitFor(() => expect(connector.connected).toBe(true));

    connector.syncPublicHooks([{ publicHookId: hookId, offlinePolicy: "reject_503" }]);

    const rawBody = JSON.stringify({ event: "push", ref: "refs/heads/main" });
    const webhookRes = await fetch(`${httpOrigin}/hooks/${hookId}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": "sha256=deadbeefcafe",
        authorization: "Bearer raw-business-secret-forwarded-to-host",
      },
      body: rawBody,
    });
    expect(webhookRes.status).toBe(200);
    expect(await webhookRes.json()).toEqual({ accepted: true, delayed: false });
    expect(seen).toHaveLength(1);
    const delivered = seen[0];
    if (!delivered) throw new Error("Expected delivered payload");
    expect(delivered.publicHookId).toBe(hookId);
    expect(delivered.method).toBe("POST");
    expect(delivered.delayedDelivery).toBe(false);
    expect(delivered.headers["x-hub-signature-256"]).toBe("sha256=deadbeefcafe");
    expect(delivered.headers.authorization).toBe("Bearer raw-business-secret-forwarded-to-host");
    expect(Buffer.from(delivered.bodyBase64, "base64").toString("utf8")).toBe(rawBody);
    expect(typeof delivered.receivedAt).toBe("number");

    // Verify normal Noise HTTP fetch still works concurrently over the same control WebSocket.
    const relayFetch = createRelayFetch({
      relayUrl: wsOrigin,
      hostId,
      hostPublicKey: hostKey.publicKey,
      accessToken: route.accessToken,
    });
    const apiRes = await relayFetch("https://ramulus.invalid/api/health");
    expect(apiRes.status).toBe(200);
    expect(await apiRes.json()).toEqual({ path: "/api/health" });
  });

  it("prevents publicHookId ownership collision across Hosts and supports hook removal", async () => {
    const hostA = "host-a";
    const hostB = "host-b";
    const routeA = { registrationToken: randomToken(), accessToken: randomToken() };
    const routeB = { registrationToken: randomToken(), accessToken: randomToken() };
    const { relay, httpOrigin, wsOrigin } = await startTestRelay(
      new Map([
        [hostA, routeA],
        [hostB, routeB],
      ]),
    );
    const keyA = await generateRelayKey();
    const keyB = await generateRelayKey();
    const sharedHookId = makeHookId("shared_");
    const hookBOnly = makeHookId("onlyb_");

    const receivedA: string[] = [];
    const receivedB: string[] = [];

    const connA = startRelayHost({
      relayUrl: wsOrigin,
      hostId: hostA,
      registrationToken: routeA.registrationToken,
      privateKey: keyA.privateKey,
      fetch: () => Response.json({ ok: true }),
      publicHooks: [{ publicHookId: sharedHookId, offlinePolicy: "reject_503" }],
      onPublicWebhook: async (payload) => {
        receivedA.push(payload.publicHookId);
        return { status: 200, body: { owner: hostA } };
      },
    });
    cleanups.push(() => connA.close());
    await vi.waitFor(() => expect(relay.webhookIngress.getHookOwner(sharedHookId)).toBe(hostA));

    // Host B attempts to claim sharedHookId alongside its own hookBOnly.
    const connB = startRelayHost({
      relayUrl: wsOrigin,
      hostId: hostB,
      registrationToken: routeB.registrationToken,
      privateKey: keyB.privateKey,
      fetch: () => Response.json({ ok: true }),
      publicHooks: [
        { publicHookId: sharedHookId, offlinePolicy: "reject_503" },
        { publicHookId: hookBOnly, offlinePolicy: "reject_503" },
      ],
      onPublicWebhook: async (payload) => {
        receivedB.push(payload.publicHookId);
        return { status: 200, body: { owner: hostB } };
      },
    });
    cleanups.push(() => connB.close());
    await vi.waitFor(() => expect(relay.webhookIngress.getHookOwner(hookBOnly)).toBe(hostB));

    expect(relay.webhookIngress.getHookOwner(sharedHookId)).toBe(hostA);

    const resShared = await fetch(`${httpOrigin}/hooks/${sharedHookId}`, { method: "POST", body: "{}" });
    expect(resShared.status).toBe(200);
    expect(await resShared.json()).toEqual({ owner: hostA });
    expect(receivedA).toEqual([sharedHookId]);
    expect(receivedB).toEqual([]);

    const resB = await fetch(`${httpOrigin}/hooks/${hookBOnly}`, { method: "POST", body: "{}" });
    expect(resB.status).toBe(200);
    expect(await resB.json()).toEqual({ owner: hostB });
    expect(receivedB).toEqual([hookBOnly]);

    // Host A removes sharedHookId via syncPublicHooks([]) -> 404.
    connA.syncPublicHooks([]);
    await vi.waitFor(() => expect(relay.webhookIngress.getHookOwner(sharedHookId)).toBeNull());
    const afterRemove = await fetch(`${httpOrigin}/hooks/${sharedHookId}`, { method: "POST", body: "{}" });
    expect(afterRemove.status).toBe(404);
  });

  it("returns 504 on Host delivery timeout and 500 when Host handler throws", async () => {
    const hostId = "host-timeout";
    const route = { registrationToken: randomToken(), accessToken: randomToken() };
    const { httpOrigin, wsOrigin } = await startTestRelay(new Map([[hostId, route]]), {
      webhookIngress: { deliveryTimeoutMs: 120 },
    });
    const hostKey = await generateRelayKey();
    const hookId = makeHookId();
    let mode: "hang" | "throw" = "hang";

    const connector = startRelayHost({
      relayUrl: wsOrigin,
      hostId,
      registrationToken: route.registrationToken,
      privateKey: hostKey.privateKey,
      fetch: () => Response.json({ ok: true }),
      publicHooks: [{ publicHookId: hookId, offlinePolicy: "reject_503" }],
      onPublicWebhook: async () => {
        if (mode === "throw") throw new Error("boom");
        await new Promise((r) => setTimeout(r, 500));
        return { status: 200, body: { late: true } };
      },
    });
    cleanups.push(() => connector.close());
    await vi.waitFor(() => expect(connector.connected).toBe(true));

    const timedOut = await fetch(`${httpOrigin}/hooks/${hookId}`, { method: "POST", body: "{}" });
    expect(timedOut.status).toBe(504);

    mode = "throw";
    const failed = await fetch(`${httpOrigin}/hooks/${hookId}`, { method: "POST", body: "{}" });
    expect(failed.status).toBe(500);
  });

  it("returns 503 with Retry-After: 30 when Host is offline and offlinePolicy is reject_503", async () => {
    const hostId = "host-503";
    const route = { registrationToken: randomToken(), accessToken: randomToken() };
    const { relay, httpOrigin, wsOrigin } = await startTestRelay(new Map([[hostId, route]]));
    const hostKey = await generateRelayKey();
    const hookId = makeHookId();

    const connector = startRelayHost({
      relayUrl: wsOrigin,
      hostId,
      registrationToken: route.registrationToken,
      privateKey: hostKey.privateKey,
      fetch: () => Response.json({ ok: true }),
      publicHooks: [{ publicHookId: hookId, offlinePolicy: "reject_503" }],
      onPublicWebhook: async () => ({ status: 200 }),
    });
    await vi.waitFor(() => expect(relay.webhookIngress.getHookOwner(hookId)).toBe(hostId));
    await connector.close();

    const offlineRes = await fetch(`${httpOrigin}/hooks/${hookId}`, { method: "POST", body: '{"msg":"offline"}' });
    expect(offlineRes.status).toBe(503);
    expect(offlineRes.headers.get("retry-after")).toBe("30");
  });

  it("buffers when offline under relay_buffer (202 buffered: true) and drains in-order with delayedDelivery: true on reconnect", async () => {
    const hostId = "host-buffer";
    const route = { registrationToken: randomToken(), accessToken: randomToken() };
    const { relay, httpOrigin, wsOrigin } = await startTestRelay(new Map([[hostId, route]]));
    const hostKey = await generateRelayKey();
    const hookId = makeHookId();

    const firstConn = startRelayHost({
      relayUrl: wsOrigin,
      hostId,
      registrationToken: route.registrationToken,
      privateKey: hostKey.privateKey,
      fetch: () => Response.json({ ok: true }),
      publicHooks: [{ publicHookId: hookId, offlinePolicy: "relay_buffer" }],
      onPublicWebhook: async () => ({ status: 200 }),
    });
    await vi.waitFor(() => expect(relay.webhookIngress.getHookOwner(hookId)).toBe(hostId));
    await firstConn.close();

    const expectedPayloads = ["first", "second", "third"];
    for (const item of expectedPayloads) {
      const res = await fetch(`${httpOrigin}/hooks/${hookId}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-seq": item },
        body: JSON.stringify({ seq: item }),
      });
      expect(res.status).toBe(202);
      expect(await res.json()).toMatchObject({ accepted: true, buffered: true });
    }
    expect(relay.webhookIngress.getBufferedCount(hookId)).toBe(3);

    const drained: RelayPublicWebhookDelivery[] = [];
    const secondConn: RelayHostConnector = startRelayHost({
      relayUrl: wsOrigin,
      hostId,
      registrationToken: route.registrationToken,
      privateKey: hostKey.privateKey,
      fetch: () => Response.json({ ok: true }),
      publicHooks: [{ publicHookId: hookId, offlinePolicy: "relay_buffer" }],
      onPublicWebhook: async (payload) => {
        drained.push(payload);
        return { status: 200, body: { ok: true } };
      },
    });
    cleanups.push(() => secondConn.close());

    await vi.waitFor(() => expect(drained).toHaveLength(3));
    expect(drained.map((d) => JSON.parse(Buffer.from(d.bodyBase64, "base64").toString("utf8")).seq)).toEqual(
      expectedPayloads,
    );
    expect(drained.every((d) => d.delayedDelivery === true)).toBe(true);
    expect(relay.webhookIngress.getBufferedCount(hookId)).toBe(0);
  });

  it("enforces bounded relay_buffer limits: max 64 items, max 1 MiB, and 15m TTL expiry", async () => {
    let nowMs = 10_000_000;
    const hostId = "host-bounds";
    const route = { registrationToken: randomToken(), accessToken: randomToken() };
    const { relay, httpOrigin, wsOrigin } = await startTestRelay(new Map([[hostId, route]]), {
      webhookIngress: {
        rateLimitCapacity: 200,
        now: () => nowMs,
      },
    });
    const hostKey = await generateRelayKey();
    const hookCap64 = makeHookId("cap64_");
    const hookCap1M = makeHookId("cap1m_");
    const hookTtl = makeHookId("ttl15_");

    const ws = await openRawHostControlWs(wsOrigin, hostId, route.registrationToken, hostKey.privateKey);
    ws.send(
      encodeRelayControlMessage({
        type: "hook.sync",
        hooks: [
          { publicHookId: hookCap64, offlinePolicy: "relay_buffer" },
          { publicHookId: hookCap1M, offlinePolicy: "relay_buffer" },
          { publicHookId: hookTtl, offlinePolicy: "relay_buffer" },
        ],
      }),
    );
    await vi.waitFor(() => expect(relay.webhookIngress.getHookOwner(hookTtl)).toBe(hostId));
    ws.close();
    await once(ws, "close");

    // 1. TTL 15m bound: expired items are dropped before draining and free space.
    const ttlRes1 = await fetch(`${httpOrigin}/hooks/${hookTtl}`, { method: "POST", body: "stale" });
    expect(ttlRes1.status).toBe(202);
    nowMs += 15 * 60 * 1000 + 1;
    const ttlRes2 = await fetch(`${httpOrigin}/hooks/${hookTtl}`, { method: "POST", body: "fresh" });
    expect(ttlRes2.status).toBe(202);

    // 2. Max 64 items bound: 64 accepted, 65th rejected with 503 Retry-After: 30.
    for (let i = 0; i < 64; i++) {
      const res = await fetch(`${httpOrigin}/hooks/${hookCap64}`, { method: "POST", body: String(i) });
      expect(res.status).toBe(202);
    }
    const item65 = await fetch(`${httpOrigin}/hooks/${hookCap64}`, { method: "POST", body: "64" });
    expect(item65.status).toBe(503);
    expect(item65.headers.get("retry-after")).toBe("30");
    expect(relay.webhookIngress.getBufferedCount(hookCap64)).toBe(64);

    // 3. Max 1 MiB bound: 32 KiB payloads fill up before 64 items.
    const chunk32k = randomBytes(RELAY_WEBHOOK_MAX_BODY_BYTES);
    let accepted1M = 0;
    let rejected1M = false;
    for (let i = 0; i < 40; i++) {
      const res = await fetch(`${httpOrigin}/hooks/${hookCap1M}`, { method: "POST", body: chunk32k });
      if (res.status === 202) {
        accepted1M++;
      } else {
        expect(res.status).toBe(503);
        expect(res.headers.get("retry-after")).toBe("30");
        rejected1M = true;
        break;
      }
    }
    expect(accepted1M).toBeGreaterThanOrEqual(30);
    expect(accepted1M).toBeLessThanOrEqual(32);
    expect(rejected1M).toBe(true);

    // Reconnect and drain: hookTtl delivers only "fresh"; hookCap64 drains all 64 in FIFO order.
    const seenTtl: string[] = [];
    const seenCap64: string[] = [];
    const seenCap1M: number[] = [];
    const reconnect = startRelayHost({
      relayUrl: wsOrigin,
      hostId,
      registrationToken: route.registrationToken,
      privateKey: hostKey.privateKey,
      fetch: () => Response.json({ ok: true }),
      publicHooks: [
        { publicHookId: hookCap64, offlinePolicy: "relay_buffer" },
        { publicHookId: hookCap1M, offlinePolicy: "relay_buffer" },
        { publicHookId: hookTtl, offlinePolicy: "relay_buffer" },
      ],
      onPublicWebhook: async (payload) => {
        const buf = Buffer.from(payload.bodyBase64, "base64");
        if (payload.publicHookId === hookTtl) seenTtl.push(buf.toString("utf8"));
        if (payload.publicHookId === hookCap64) seenCap64.push(buf.toString("utf8"));
        if (payload.publicHookId === hookCap1M) seenCap1M.push(buf.byteLength);
        return { status: 200, body: { ok: true } };
      },
    });
    cleanups.push(() => reconnect.close());

    await vi.waitFor(() => expect(seenTtl).toEqual(["fresh"]));
    await vi.waitFor(() => expect(seenCap64).toHaveLength(64));
    await vi.waitFor(() => expect(seenCap1M).toHaveLength(accepted1M));
    expect(seenCap64[0]).toBe("0");
    expect(seenCap64[63]).toBe("63");
    expect(seenCap1M.every((len) => len === RELAY_WEBHOOK_MAX_BODY_BYTES)).toBe(true);
  });
});
