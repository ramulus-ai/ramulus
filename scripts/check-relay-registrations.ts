/**
 * Independent loopback Relay processes under one administrative domain.
 * pnpm exec node scripts/check-relay-registrations.ts --hold-ms=61000
 */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { executeCommand } from "../apps/host/src/application/commands.ts";
import { createMemoizedPeerRouteFetch } from "../apps/host/src/connections/peers.ts";
import { relayBudgetSignal } from "../apps/host/src/connections/relay-regions.ts";
import { startConfiguredRelay } from "../apps/host/src/connections/relay-runtime.ts";
import { createHost } from "../apps/host/src/host.ts";
import { createApp } from "../apps/host/src/server.ts";
import { createControlledAdapter, fullCaps } from "../apps/host/src/testing/controlled-adapter.ts";
import {
  createRemoteHostConnection,
  inspectHostInvitation,
  prepareDeviceRedemption,
  type RouteFetch,
  redeemHostInvitation,
} from "../packages/client/src/remote-host.ts";
import {
  closeRelayFetch,
  createRelayFetch,
  generateRelayKey,
  getRelayFetchTelemetry,
  relaySessionLifetime,
} from "../packages/relay-transport/src/index.ts";

import { createRelayProcess } from "./relay-process-controller.ts";

const hold = Number(process.argv.find((x) => x.startsWith("--hold-ms="))?.slice(10) ?? 61000);
assert(Number.isInteger(hold) && hold >= 0 && hold <= 120000);
const signal = AbortSignal.timeout(hold + 80000);
const home = mkdtempSync(join(tmpdir(), "registration-"));
const env: NodeJS.ProcessEnv = {
  HOME: home,
  RAMULUS_HOME: home,
  RAMULUS_SPACES_DIR: join(home, "spaces"),
  PATH: process.env.PATH,
};
const host = createHost(
  {
    home,
    dataDir: join(home, "host"),
    personalDir: join(home, "personal"),
    host: "127.0.0.1",
    port: 0,
    webDist: null,
    hostName: "Regional trial",
  },
  {
    adapters: [createControlledAdapter("codex", fullCaps)],
    probeOnStart: false,
    nativeSyncHome: home,
    env,
  },
);
const route = {
  registrationToken: randomBytes(32).toString("base64url"),
  accessToken: randomBytes(32).toString("base64url"),
};
const a = createRelayProcess(home, signal, { id: host.hostId, route, region: "a", metered: false });
const b = createRelayProcess(home, signal, { id: host.hostId, route, region: "b", metered: true });
const app = createApp(host, { relay: true });
let connector: Awaited<ReturnType<typeof startConfiguredRelay>> = null;
async function check(stage: string, primary: boolean, backup: boolean) {
  assert(connector);
  const started = performance.now();
  let status = host.remoteAccess.getRelayStatus();
  const matches = (n: number, up: boolean, label: string) => {
    const item = status.regions?.[n];
    return (
      !!item &&
      (up
        ? item.state === "connected" && item.edgeRegion === label
        : item.state !== "connected" && !item.edgeRegion && !item.tier)
    );
  };
  while (!matches(0, primary, "a") || !matches(1, backup, "b")) {
    if (performance.now() - started > 20000) throw new Error(`Registration timeout in ${stage}`);
    await sleep(20, undefined, { signal });
    status = host.remoteAccess.getRelayStatus();
  }
  assert.equal(connector.connected, status.connected);
  assert.equal(connector.state, status.state);
  assert.equal(status.connected, primary || backup);
  assert.equal(connector.lastError, status.error);
  const winner = primary ? "a" : backup ? "b" : null;
  assert.equal(status.edgeRegion, winner);
  assert.equal(status.tier, primary ? "self_hosted" : backup ? "free" : null);
  if (winner) assert.equal(status.error, null);
  if (!primary) assert.equal(status.webAppUrl, null);
  if (primary) assert(status.webAppUrl?.includes("a.example.invalid"));
  console.log(
    JSON.stringify({
      stage,
      winner,
      online: status.connected,
      tier: status.tier,
      epochs: status.regions?.map((r) => r.generation),
      waitMs: performance.now() - started,
    }),
  );
}
try {
  await a.up();
  await b.up();
  Object.assign(env, {
    RAMULUS_RELAY_URL: a.url,
    RAMULUS_RELAY_ADDITIONAL_URLS: [`${a.url}/`, b.url, `${b.url}/`].join(","),
    RAMULUS_RELAY_EGRESS: "observe",
    RAMULUS_RELAY_REGISTRATION_TOKEN: route.registrationToken,
    RAMULUS_RELAY_ACCESS_TOKEN: route.accessToken,
  });
  const budgets: AbortSignal[] = [];
  connector = await startConfiguredRelay(host, env, (request, relayPeer) => {
    const policy = relayBudgetSignal(request);
    if (policy && process.argv.includes("--policy-switch") && !policy.aborted && !budgets.includes(policy))
      budgets.push(policy);
    return app.fetch(request, { relayPeer });
  });
  await check("both", true, true);
  const invite = host.devices.issue({
    scope: "full",
    workspaceIds: [],
    capabilities: ["read", "operate"],
    relay: true,
  });
  assert(invite);
  invite.routes = invite.routes.filter((r) => r.kind === "relay");
  assert.equal(invite.routes.length, 2);
  const adapter = createMemoizedPeerRouteFetch(join(home, "client"));
  const inspected = await inspectHostInvitation(invite, adapter);
  const binding = await redeemHostInvitation(invite, await prepareDeviceRedemption(inspected, "Region test"), adapter);
  const read = async (index: number, revoked = false) => {
    const target = invite.routes[index];
    assert(target);
    const send = adapter(target, host.hostId);
    const response = await send("https://ramulus.invalid/api/host/device-session/grant", {
      headers: {
        authorization: `Ramulus-Device ${binding.token}`,
        "x-ramulus-host": binding.hostId,
        "x-ramulus-epoch": binding.dataEpoch,
        "x-ramulus-relay-metered": String(1 - index),
      },
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    });
    assert.equal(response.status, revoked ? 401 : 200);
    if (revoked) {
      await response.body?.cancel();
      return;
    }
    assert.equal(response.headers.get("x-ramulus-relay-metered"), String(index));
    const grant = await response.json();
    assert.equal(grant.id ?? grant.grant?.id, binding.grant.id);
  };
  await Promise.all([read(0), read(1)]);
  if (process.argv.includes("--policy-switch")) {
    const projectId = (
      await executeCommand(host, { type: "project.create", name: "Trial", commandId: "regional-project" })
    ).result?.projectId;
    assert(projectId);
    const folder = join(home, "files");
    mkdirSync(folder);
    const workspaceId = (
      await executeCommand(host, {
        type: "workspace.add",
        projectId,
        commandId: "regional-workspace",
        path: folder,
        name: "Trial",
      })
    ).result?.workspaceId;
    assert(workspaceId);
    const clients: ReturnType<typeof createRemoteHostConnection>[] = [];
    const transports: (typeof fetch)[] = [];
    const key = await generateRelayKey();
    const meters: string[][] = [];
    try {
      for (const target of invite.routes) {
        assert(target.kind === "relay");
        const send = createRelayFetch({
          relayUrl: target.origin,
          hostId: host.hostId,
          hostPublicKey: target.hostPublicKey,
          accessToken: target.accessToken,
          privateKey: key.privateKey,
          measureUpload: true,
        });
        transports.push(send);
        const headers: string[] = [];
        meters.push(headers);
        const pinned: RouteFetch = (route, id) => {
          assert(route.kind === "relay" && route.origin === target.origin && id === host.hostId);
          return async (input, init) => {
            const response = await send(input, init);
            const url = new URL(input instanceof Request ? input.url : String(input));
            if (url.pathname.includes("/attachments"))
              headers.push(response.headers.get("x-ramulus-relay-metered") ?? "");
            return response;
          };
        };
        const client = createRemoteHostConnection({ ...binding, routes: [target] }, pinned);
        clients.push(client);
        client.setNatTraversal(false);
        client.start();
        assert.equal((await client.client.snapshot()).host.id, host.hostId);
      }
      const lives = transports.map(relaySessionLifetime);
      const transfer = async (round: number) => {
        const grants = await Promise.all(
          clients.map(async ({ client }, i) => {
            const send = transports[i],
              headers = meters[i];
            assert(headers && send && lives[i] && !lives[i].aborted);
            const expected = (round + i) % 2;
            if (!expected) {
              // The previously metered registration did not advertise small
              // batches. Recheck identity on this same encrypted session.
              const identity = await send(
                `https://ramulus.invalid/api/host/identity?nonce=${randomBytes(32).toString("base64url")}`,
                {
                  headers: {
                    authorization: `Ramulus-Device ${binding.token}`,
                    "x-ramulus-host": binding.hostId,
                    "x-ramulus-epoch": binding.dataEpoch,
                  },
                  signal,
                },
              );
              assert(identity.ok && identity.headers.get("x-ramulus-relay-metered") === "0");
              assert((await identity.json()).sessionOk === true);
            }
            const before = getRelayFetchTelemetry(send)?.upload?.grants;
            assert(before !== undefined);
            headers.length = 0;
            const data = randomBytes(1024 * 1024);
            const ref = await client.uploadAttachment?.(
              workspaceId,
              { kind: "file", mime: "application/octet-stream", name: "trial.bin", data },
              signal,
            );
            assert(ref && ref.sha256 === createHash("sha256").update(data).digest("hex"));
            const blob = await client.readAttachment?.(ref.id, { signal });
            assert(blob && Buffer.from(await blob.arrayBuffer()).equals(data));
            assert(headers.length >= 2 && headers.every((h) => h === String(expected)), "Wrong source tier");
            assert(relaySessionLifetime(send) === lives[i]);
            const count = (getRelayFetchTelemetry(send)?.upload?.grants ?? 0) - before;
            assert(count > 0 && (expected ? count <= 8 : count > 8), "Wrong credit batch");
            return count;
          }),
        );
        console.log(JSON.stringify({ round, grants, verifiedBytesPerRegion: 1048576, sameSessions: true }));
      };
      const swap = async (primaryFree: boolean) => {
        a.setMetered(primaryFree);
        b.setMetered(!primaryFree);
        const start = performance.now();
        for (;;) {
          const states = host.remoteAccess.getRelayStatus().regions;
          if (
            states?.[0]?.tier === (primaryFree ? "free" : "self_hosted") &&
            states?.[1]?.tier === (primaryFree ? "self_hosted" : "free")
          )
            break;
          assert(performance.now() - start < 4000, "Regional tier change timed out");
          await sleep(10, undefined, { signal });
        }
      };
      await transfer(0);
      const original = budgets.at(-1);
      assert(original && !original.aborted);
      await swap(true);
      assert(original.aborted);
      await transfer(1);
      const secondary = budgets.at(-1);
      assert(secondary && secondary !== original && !secondary.aborted);
      await swap(false);
      assert(secondary.aborted && original.aborted);
      await transfer(2);
    } finally {
      for (const client of clients) client.stop();
      for (const send of transports) closeRelayFetch(send);
    }
  }
  await a.stop();
  await check("lost-primary", false, true);
  await read(1);
  await sleep(hold, undefined, { signal });
  await check("held-primary", false, true);
  await read(1);
  await b.stop();
  await check("offline", false, false);
  await b.up();
  await check("secondary-first", false, true);
  await read(1);
  await a.up();
  await check("primary-returned", true, true);
  await b.stop();
  await check("lost-secondary", true, false);
  await read(0);
  await a.stop();
  await check("offline-two", false, false);
  await a.up();
  await check("primary-first", true, false);
  await b.up();
  await check("both-returned", true, true);
  await Promise.all([read(0), read(1)]);
  assert(host.devices.revoke(binding.grant.id));
  await Promise.all([read(0, true), read(1, true)]);
  assert(connector?.withdrawSecondary && connector.regionEgressStats);
  assert.deepEqual(
    connector.regionEgressStats().map((s) => s?.mode),
    ["observe", "observe"],
  );
  for (const index of [-1, 0, 1.5, 2]) assert.equal(await connector.withdrawSecondary(index), false);
  assert.equal(await connector.withdrawSecondary(1), true);
  assert.equal(await connector.withdrawSecondary(1), false);
  await check("secondary-withdrawn", true, false);
  assert.equal(host.remoteAccess.getRelayStatus().regions?.[1]?.state, "closed");
  assert.equal(connector.regionEgressStats()[1], null);
  assert(await connector.probeNow(3000));
  const fresh = host.devices.issue({ scope: "full", workspaceIds: [], capabilities: ["read"], relay: true });
  assert.deepEqual(
    fresh?.routes.filter((entry) => entry.kind === "relay").map((entry) => entry.origin),
    [a.url],
  );
  await read(0, true);
  await b.stop();
  await b.up();
  await sleep(3000, undefined, { signal });
  await check("withdrawn-restart", true, false);
  assert(await connector.probeNow(3000));
  await read(0, true);
  assert.equal(host.remoteAccess.getRelayStatus().regions?.[1]?.state, "closed");
  console.log(
    JSON.stringify({ hold, revoked: true, withdrawn: true, independentProcesses: true, sharedOperator: true }),
  );
} finally {
  await connector?.close();
  await Promise.all([a.stop(), b.stop()]);
  await host.close();
  rmSync(home, { recursive: true, force: true });
}
