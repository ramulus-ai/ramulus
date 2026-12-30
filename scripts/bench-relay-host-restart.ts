/**
 * Isolated two-Host restart checks. Run with pnpm exec node scripts/bench-relay-host-restart.ts.
 * Only the disposable target child exits uncleanly. The source's peer connection
 * and the Relay survive, with no new invitation or credentials after the exit.
 */
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { executeCommand } from "../apps/host/src/application/commands.ts";
import { startConfiguredRelay } from "../apps/host/src/connections/relay-runtime.ts";
import { createHost } from "../apps/host/src/host.ts";
import { createApp } from "../apps/host/src/server.ts";
import { createControlledAdapter, fullCaps } from "../apps/host/src/testing/controlled-adapter.ts";
import { createRelayServer, type RelayRoute } from "../apps/relay/src/service.ts";
import { encodeHostInvitation } from "../packages/client/src/remote-host.ts";
import { applyEvent, createHostStore } from "../packages/client/src/store.ts";

const cuts = ["before", "commit", "event", "file", "effect"] as const;
type Cut = (typeof cuts)[number];
type Setup = { url: string; route: RelayRoute; cut: Cut | "reopen" };
type Ready = { invitation: string; workspaceId: string; projectId: string; agentId?: string };
const ip = "127.0.0.1";
const commandId = "relay-restart-operation";
const file = "transfer.png";
const fileSize = 2 ** 20 + 217;

function open(home: string) {
  const env = { HOME: home, PATH: process.env.PATH, RAMULUS_HOME: home, RAMULUS_SPACES_DIR: join(home, "spaces") };
  const executor = createControlledAdapter("codex", fullCaps);
  const host = createHost(
    {
      home,
      dataDir: join(home, "host"),
      personalDir: join(home, "personal"),
      host: ip,
      port: 0,
      webDist: null,
      hostName: "Restart",
    },
    { adapters: [executor], probeOnStart: false, nativeSyncHome: home, env },
  );
  return { host, executor, env };
}

async function target() {
  assert(process.send && process.connected);
  const lostParent = () => process.exit(1);
  process.once("disconnect", lostParent);
  const home = process.cwd();
  const { host, executor, env } = open(home);
  const signal = AbortSignal.timeout(60000);
  const init = once(process, "message", { signal });
  process.send(host.hostId);
  const [setup] = (await init) as [Setup];
  const { cut, route, url } = setup;
  const reopened = cut === "reopen";
  const app = createApp(host, { relay: true });
  // Once parked, no further work in the handler can reach the client.
  const park = async (): Promise<never> => {
    process.send?.({ boundary: cut });
    await sleep(60000, undefined, { signal });
    throw new Error("Target was not stopped");
  };
  const registration = await startConfiguredRelay(
    host,
    {
      ...env,
      RAMULUS_RELAY_URL: url,
      RAMULUS_RELAY_EGRESS: reopened ? "off" : "adaptive",
      RAMULUS_RUST_RELAY_MUX: "0",
      RAMULUS_RELAY_REGISTRATION_TOKEN: route.registrationToken,
      RAMULUS_RELAY_ACCESS_TOKEN: route.accessToken,
    },
    async (request, relayPeer) => {
      const write = new URL(request.url).pathname === "/api/commands";
      if (write && cut === "before") return park();
      const response = await app.fetch(request, { relayPeer });
      if (write && cut === "commit") {
        assert(response.ok && host.repo.receipt(commandId)?.status === "accepted");
        return park();
      }
      return response;
    },
  );
  assert(registration);
  while (!registration.connected) await sleep(10, undefined, { signal });
  if (reopened) {
    assert(!registration.egressStats?.());
    const revoke = once(process, "message", { signal });
    process.send({ reopened: true });
    const [id] = await revoke;
    assert(typeof id === "string" && host.devices.revoke(id));
    process.send({ revoked: true, steers: executor.sessions.reduce((n, s) => n + s.steered.length, 0) });
    await once(process, "message", { signal });
    await registration.close();
    await host.close();
    process.off("disconnect", lostParent);
    process.disconnect?.();
    return;
  }
  const projectId = (await executeCommand(host, { type: "project.create", name: "First", commandId: "create-project" }))
    .result?.projectId;
  assert(projectId);
  const workspaceId = (
    await executeCommand(host, {
      type: "workspace.add",
      projectId,
      commandId: "add-folder",
      name: "Fixture",
      path: join(home, "files"),
    })
  ).result?.workspaceId;
  assert(workspaceId);
  let agentId: string | undefined;
  if (cut === "effect") {
    await host.executors.refresh();
    agentId = (
      await executeCommand(host, {
        type: "agent.create",
        commandId: "start-controlled",
        workspaceId,
        executor: "codex",
        model: null,
        effort: null,
        permissionMode: "ask",
        parentId: null,
        text: "Initial",
        mentions: [],
      })
    ).result?.agentId;
    assert(agentId);
    const session = await executor.waitForSend(1);
    const steer = session.steer?.bind(session);
    assert(steer);
    session.steer = async (input) => {
      await steer(input);
      appendFileSync(join(home, "actions"), "applied\n", { flush: true });
      return park();
    };
  }
  const invite = host.devices.issue({
    scope: "full",
    workspaceIds: [],
    capabilities: ["read", "operate"],
    relay: true,
  });
  assert(invite);
  invite.routes = invite.routes.filter((r) => r.kind === "relay");
  assert.equal(invite.routes.length, 1);
  process.send({
    invitation: encodeHostInvitation(invite),
    projectId,
    workspaceId,
    ...(agentId ? { agentId } : {}),
  } satisfies Ready);
}

function launch(home: string, signal: AbortSignal) {
  const child = fork(import.meta.filename, ["--disposable-target"], {
    cwd: home,
    execArgv: [],
    env: { HOME: home, TMPDIR: home, PATH: process.env.PATH, LANG: "en_US.UTF-8", RAMULUS_HOME: home },
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const exited = once(child, "exit");
  const terminate = () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  };
  signal.addEventListener("abort", terminate, { once: true });
  void exited.then(
    () => signal.removeEventListener("abort", terminate),
    () => {},
  );
  const receive = async () => {
    const [message] = await Promise.race([
      once(child, "message", { signal }),
      exited.then(() => {
        throw new Error("Target stopped before acknowledgement");
      }),
    ]);
    return message;
  };
  return {
    identity: receive(),
    receive,
    async ask(value: Setup | string) {
      const reply = receive();
      child.send(value);
      return reply;
    },
    async stop(crash: boolean) {
      if (crash) assert(child.kill("SIGKILL"));
      else child.send("close");
      const [code, cause] = await exited;
      if (!crash) assert.equal(code, 0);
      else if (process.platform === "win32") assert(cause === "SIGKILL" || code !== 0);
      else assert.equal(cause, "SIGKILL");
    },
    async cleanup() {
      terminate();
      await exited;
    },
  };
}

async function run(cut: Cut) {
  const root = mkdtempSync(join(tmpdir(), "relay-host-exit-"));
  const home = join(root, "target");
  const sourceHome = join(root, "source");
  mkdirSync(sourceHome);
  mkdirSync(join(home, "files"), { recursive: true });
  const path = join(home, "files", file);
  writeFileSync(path, Buffer.alloc(fileSize, 1));
  const signal = AbortSignal.timeout(60000);
  const source = open(sourceHome).host;
  let relay: ReturnType<typeof createRelayServer> | undefined;
  let child = launch(home, signal);
  let store: ReturnType<typeof createHostStore> | undefined;
  let unblock: () => void = () => {};
  try {
    const hostId = await child.identity;
    assert(typeof hostId === "string" && hostId !== source.hostId);
    const route = {
      accessToken: randomBytes(32).toString("base64url"),
      registrationToken: randomBytes(32).toString("base64url"),
    };
    relay = createRelayServer({ routes: new Map([[hostId, route]]) });
    relay.server.listen(0, ip);
    await once(relay.server, "listening", { signal });
    const address = relay.server.address();
    assert(address && typeof address === "object");
    const url = `ws://${ip}:${address.port}`;
    const { invitation, workspaceId, projectId, agentId }: Ready = await child.ask({ url, route, cut });
    await source.remoteAccess.update({ allowNatTraversal: false });
    const peer = await source.peers.addPeer({ invitation });
    const sdk = source.peers.clientForPeer(peer.hostId);
    assert(sdk && peer.hostId === hostId);
    const grant = await sdk.deviceGrant?.();
    assert(grant && (await sdk.snapshot()).host.id === hostId);
    const name = "After";
    const rename = { name, projectId };
    const steer = { agentId: agentId ?? "", text: "Once", mode: "steer" as const, mentions: [] };
    const invoke = () =>
      cut === "effect" ? sdk.command("agent.send", steer, commandId) : sdk.command("project.rename", rename, commandId);
    let lost: Promise<void> | undefined;
    let received = 0;
    let readTail: (() => Promise<Uint8Array>) | undefined;
    if (cut === "event") {
      const held = new Promise<void>((resolve) => {
        unblock = resolve;
      });
      store = createHostStore({
        ...sdk,
        async *observe(...args: Parameters<typeof sdk.observe>) {
          for await (const event of sdk.observe(...args)) {
            if (event.type === "project.upserted" && event.project.id === projectId && event.project.name === name) {
              received = event.seq;
              await held;
              return;
            }
            yield event;
          }
        },
      });
      store.start();
      while (store.getState().connection !== "live") await sleep(5, undefined, { signal });
      assert.equal((await invoke()).status, "accepted");
      while (!received) await sleep(5, undefined, { signal });
      assert(store.getState().seq < received);
      store.dispose?.();
      unblock();
    } else if (cut === "file") {
      assert.equal((await invoke()).status, "accepted");
      const transfer = await sdk.openFileDownload?.(workspaceId, file, signal);
      assert(transfer?.size === fileSize && transfer.readChunk);
      const read = transfer.readChunk;
      const prefix = await read(0, signal);
      assert(Buffer.from(prefix).equals(Buffer.alloc(2 ** 20, 1)));
      readTail = () => read(prefix.length, signal).finally(() => transfer.body.cancel());
    } else {
      const reached = child.receive();
      lost = assert.rejects(invoke());
      void lost.catch(() => {});
      assert.deepEqual(await reached, { boundary: cut });
    }
    const began = performance.now();
    await child.stop(true);
    const exitMs = performance.now() - began;
    await lost;
    if (cut === "file") writeFileSync(path, Buffer.alloc(fileSize, 2));
    child = launch(home, signal);
    assert.equal(await child.identity, hostId);
    assert.deepEqual(await child.ask({ url, route, cut: "reopen" }), { reopened: true });
    const readyMs = performance.now() - began;
    // Target readiness and the source's route cooldown are independent.
    // Poll only the original receipt. Never treat a 503 as an absent receipt.
    assert(sdk.getReceipt);
    const backoff = [100, 200, 400, 800, 1000, 1200];
    const unavailableMs: number[] = [];
    let receipt: Awaited<ReturnType<typeof sdk.getReceipt>>;
    for (;;) {
      try {
        receipt = await sdk.getReceipt(commandId, signal);
        break;
      } catch (error) {
        const delay = backoff[unavailableMs.length];
        if (
          delay === undefined ||
          !(
            error instanceof Error &&
            "status" in error &&
            error.status === 503 &&
            "code" in error &&
            error.code === "unavailable"
          )
        )
          throw error;
        unavailableMs.push(performance.now() - began);
        await sleep(delay, undefined, { signal });
      }
    }
    const receiptMs = performance.now() - began;
    if (cut === "before") assert.equal(receipt, null);
    else if (cut === "effect") assert(receipt?.status === "rejected" && receipt.error?.code === "outcome_unknown");
    else assert.equal(receipt?.status, "accepted");
    assert.equal((await sdk.deviceGrant?.())?.id, grant.id);
    if (cut === "event") {
      assert(store);
      const prior = store.getState();
      assert(prior.seq < received && prior.projects.some((p) => p.id === projectId && p.name === "First"));
      let applied = 0;
      for await (const event of sdk.observe(prior.seq, signal)) {
        if (!("seq" in event)) continue;
        assert.equal(event.seq, received);
        const after = applyEvent(prior, event);
        assert(after.projects.some((p) => p.id === projectId && p.name === name));
        assert.equal(applyEvent(after, event), after);
        applied = after.seq;
        break;
      }
      assert.equal(applied, received);
    }
    if (cut === "file") {
      assert(readTail);
      await assert.rejects(readTail(), (e) => e instanceof Error && "status" in e && e.status === 409);
      const full = await sdk.readFilePreview(workspaceId, file, signal);
      assert(Buffer.from(await full.arrayBuffer()).equals(Buffer.alloc(fileSize, 2)));
    }
    const recoveredMs = performance.now() - began;
    const before = (await sdk.snapshot()).seq;
    const first = await invoke();
    if (cut === "effect") assert.deepEqual(first, receipt);
    else assert.equal(first.status, "accepted");
    const after = (await sdk.snapshot()).seq;
    if (cut === "before") assert(after > before);
    else assert.equal(after, before);
    assert.deepEqual(await invoke(), first);
    assert.equal((await sdk.snapshot()).seq, after);
    const conflict = await (cut === "effect"
      ? sdk.command("agent.send", { ...steer, text: "Other" }, commandId)
      : sdk.command("project.rename", { ...rename, name: "Other" }, commandId)
    ).then(
      (r) => r.status === "rejected" && r.error?.code !== "outcome_unknown",
      (err) => err.status === 409,
    );
    assert(conflict);
    if (cut === "effect") assert.equal(readFileSync(join(home, "actions"), "utf8"), "applied\n");
    else assert((await sdk.snapshot()).projects.some((p) => p.id === projectId && p.name === name));
    assert.deepEqual(await child.ask(grant.id), { revoked: true, steers: 0 });
    await assert.rejects(sdk.snapshot(), (e) => e instanceof Error && "status" in e && e.status === 401);
    await child.stop(false);
    return {
      cut,
      exitMs,
      readyMs,
      unavailableMs,
      receiptMs,
      recoveredMs,
      receipt: receipt?.error?.code ?? receipt?.status ?? "absent",
      replayed: !!received,
      changedFileRejected: !!readTail,
      effects: cut === "effect" ? 1 : 0,
      conflict,
      revoked: true,
    };
  } finally {
    unblock();
    store?.dispose?.();
    await child.cleanup();
    await source.close();
    await relay?.close();
    rmSync(root, { recursive: true, force: true });
  }
}

if (process.argv.includes("--disposable-target")) await target();
else {
  const selected = process.argv.find((a) => a.startsWith("--cut="))?.slice(6);
  assert(!selected || cuts.some((cut) => cut === selected));
  for (const cut of cuts) if (!selected || cut === selected) console.log(JSON.stringify(await run(cut)));
}
