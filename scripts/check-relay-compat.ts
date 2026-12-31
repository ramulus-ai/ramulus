/**
 * Run with a trusted, dependency-ready checkout of the comparison release:
 * pnpm exec node scripts/check-relay-compat.ts --release-dir=/path/to/release
 * Add --cut=before|commit|body to close the registration around an active
 * command. A mid-file cut uses --cut=file and requires a fresh full read.
 * --cut=event interrupts a decoded update before it reaches the projection.
 * --cut=effect drops a controlled Agent acknowledgement and checks that
 * reconnecting never sends the same correction twice.
 * --check-scope adds a rejected cursor and changes the data epoch of the
 * disposable database while the test Host is closed.
 * --check-handshakes runs authenticated XX and cached-IK dials on
 * separate adapters, with an end-to-end mux ping but no business payload.
 * --check-terminal verifies duplex PTY input and output on a POSIX Host
 * both before shutdown and after reconnecting with egress disabled.
 * All identities, files and SQLite state belong to one disposable row.
 */
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { PersistentIpcClient } from "../apps/host/src/computer/ipc-client.ts";
import type { HostClient } from "../packages/client/src/host-client.ts";

/** Exercise the same SDK and invitation as the file and receipt checks.
 * A fixed POSIX command disables local echo before it announces readiness.
 * Never include terminal data or the disposable identity in the report. */
async function checkTerminal(client: HostClient, workspaceId: string, parent: AbortSignal) {
  const stop = new AbortController();
  const signal = AbortSignal.any([stop.signal, parent, AbortSignal.timeout(10_000)]);
  const terminal = await client.createTerminal(
    workspaceId,
    { lifecycle: "task", cols: 80, rows: 24, command: "stty -echo && printf 'relay-%s\\n' ready && exec cat" },
    signal,
  );
  let channel: ReturnType<NonNullable<HostClient["connectTerminal"]>> | undefined;
  const chunks = new EventEmitter();
  let output = "";
  const fail = () => stop.abort(new Error("Unexpected terminal output, fallback or close"));
  try {
    channel = client.connectTerminal?.(
      terminal.id,
      {
        onOpen: (mode) => {
          if (mode !== "duplex") fail();
        },
        onData(data) {
          channel?.ack(data.length);
          output += data.replaceAll("\r", "");
          if (output.length > 8192) fail();
          chunks.emit("data");
        },
        onExit: fail,
        onClose: fail,
      },
      { signal },
    );
    assert(channel, "Missing terminal transport");
    const ready = "relay-ready\n";
    while (!output.includes(ready)) await once(chunks, "data", { signal });
    output = output.slice(output.indexOf(ready) + ready.length);
    const echoes: number[] = [];
    for (const line of ["relay-first", "relay-second"]) {
      signal.throwIfAborted();
      assert.equal(channel.mode, "duplex");
      const started = performance.now();
      await channel.sendInput(`${line}\r`);
      while (!output.includes("\n")) await once(chunks, "data", { signal });
      signal.throwIfAborted();
      assert(output === `${line}\n`, "Missing, repeated or reordered terminal echo");
      echoes.push(performance.now() - started);
      output = "";
    }
    return { mode: channel.mode, echoMs: echoes };
  } finally {
    stop.abort();
    channel?.close();
    await client.closeTerminal(terminal.id);
  }
}

const release = process.argv.find((a) => a.startsWith("--release-dir="))?.slice(14);
assert(release, "--release-dir is required");
const roots = [resolve(release), resolve(import.meta.dirname, "..")];
assert(roots[0] !== roots[1]);
async function load(root: string) {
  const url = (path: string) => pathToFileURL(join(root, path)).href;
  return {
    transport: (await import(
      url("packages/relay-transport/src/index.ts")
    )) as typeof import("../packages/relay-transport/src/index.ts"),
    keys: (await import(
      url("apps/host/src/connections/relay-key.ts")
    )) as typeof import("../apps/host/src/connections/relay-key.ts"),
    sdk: (await import(
      url("packages/client/src/remote-host.ts")
    )) as typeof import("../packages/client/src/remote-host.ts"),
    cache: (await import(
      url("packages/client/src/local-cache.ts")
    )) as typeof import("../packages/client/src/local-cache.ts"),
    store: (await import(url("packages/client/src/store.ts"))) as typeof import("../packages/client/src/store.ts"),
    peer: (await import(
      url("apps/host/src/connections/peers.ts")
    )) as typeof import("../apps/host/src/connections/peers.ts"),
    host: (await import(url("apps/host/src/host.ts"))) as typeof import("../apps/host/src/host.ts"),
    app: (await import(url("apps/host/src/server.ts"))) as typeof import("../apps/host/src/server.ts"),
    fixtures: (await import(
      url("apps/host/src/testing/controlled-adapter.ts")
    )) as typeof import("../apps/host/src/testing/controlled-adapter.ts"),
    commands: (await import(
      url("apps/host/src/application/commands.ts")
    )) as typeof import("../apps/host/src/application/commands.ts"),
    registration: (await import(
      url("apps/host/src/connections/relay-runtime.ts")
    )) as typeof import("../apps/host/src/connections/relay-runtime.ts"),
    service: (await import(url("apps/relay/src/service.ts"))) as typeof import("../apps/relay/src/service.ts"),
  };
}
// Only a task-owned test daemon may be passed here.
const rustSocket = process.argv.find((a) => a.startsWith("--test-rust-socket="))?.slice("--test-rust-socket=".length);
if (rustSocket) assert(process.argv.includes("--row=7"), "Rust needs the current Host and SDK");
const checkHandshakes = process.argv.includes("--check-handshakes");
const terminals = process.argv.includes("--check-terminal");
const cut = process.argv.find((a) => a.startsWith("--cut="))?.slice(6) ?? "none";
assert(["none", "before", "commit", "body", "file", "event", "effect"].includes(cut));
const builds = await Promise.all(roots.map(load));
const ip = "127.0.0.1";
const file = randomBytes(1024 * 1024 + 217);
async function row(index: number) {
  const client = builds[index & 1],
    server = builds[(index >> 1) & 1],
    edge = builds[(index >> 2) & 1];
  assert(client && server && edge);
  const root = mkdtempSync(join(tmpdir(), "relay-compat-"));
  const env: NodeJS.ProcessEnv = {
    HOME: root,
    PATH: process.env.PATH,
    RAMULUS_HOME: root,
    RAMULUS_SPACES_DIR: join(root, "spaces"),
  };
  const signal = AbortSignal.timeout(45000);
  const config = {
    home: root,
    dataDir: join(root, "host"),
    personalDir: join(root, "personal"),
    host: ip,
    port: rustSocket ? 4317 : 0,
    webDist: null,
    hostName: "Compatibility",
  };
  let nativeRegistration = Boolean(rustSocket);
  let control: Socket | undefined;
  let ipcRecoveryMs: number | undefined;
  let nativeGate: { wait: Promise<void>; entered: number; cancelled: number } | undefined;
  let nativeEgress: Record<string, number | number[]> | undefined;
  const executor = server.fixtures.createControlledAdapter("codex", server.fixtures.fullCaps);
  const open = () =>
    server.host.createHost(config, {
      adapters: [executor],
      probeOnStart: false,
      nativeSyncHome: root,
      ...(rustSocket && nativeRegistration
        ? {
            computerIpc: new PersistentIpcClient({
              socketPath: rustSocket,
              createControlStream(path) {
                control = createConnection(path);
                return control;
              },
            }),
          }
        : {}),
      env,
    });
  let host = open();
  const id = host.hostId;
  const tokens = {
    registrationToken: randomBytes(32).toString("base64url"),
    accessToken: randomBytes(32).toString("base64url"),
  };
  const relay = edge.service.createRelayServer({ routes: new Map([[id, tokens]]) });
  let connector: Awaited<ReturnType<typeof server.registration.startConfiguredRelay>> = null;
  let active: ReturnType<typeof client.sdk.createRemoteHostConnection> | undefined;
  let armed = false,
    injected = false,
    commands = 0,
    fileBytes = 0;
  let projection: ReturnType<typeof client.store.createHostStore> | undefined;
  let pendingEvent: { seq: number; applied: number } | undefined;
  let closing: Promise<void> | undefined;
  const interrupt = () => {
    assert(connector && !injected);
    injected = true;
    closing = connector.close();
    void closing.catch(() => {});
  };
  let releaseBody!: () => void;
  const held = new Promise<void>((resolve) => {
    releaseBody = resolve;
  });
  const terminalPaths = { duplex: 0, fallback: 0 };
  const start = async (mode: string) => {
    if (nativeRegistration) {
      assert(await host.computerIpc.connect());
      assert(host.computerIpc.helloInfo()?.capabilities?.media?.relayMuxBridgeAuth);
      assert(host.computerIpc.helloInfo()?.capabilities?.media?.relayMuxProbe);
      assert(!(await host.computerIpc.mediaRelayStatus(signal)).enabled, "Expected an idle disposable test daemon");
    }
    const app = server.app.createApp(host, { relay: true });
    const address = relay.server.address();
    assert(address && typeof address === "object");
    const opened = await server.registration.startConfiguredRelay(
      host,
      {
        ...env,
        RAMULUS_RELAY_URL: `ws://${ip}:${address.port}`,
        RAMULUS_RELAY_EGRESS: nativeRegistration ? "off" : mode,
        RAMULUS_RUST_RELAY_MUX: nativeRegistration ? "1" : "0",
        RAMULUS_RELAY_REGISTRATION_TOKEN: tokens.registrationToken,
        RAMULUS_RELAY_ACCESS_TOKEN: tokens.accessToken,
      },
      async (request, relayPeer) => {
        const path = new URL(request.url).pathname;
        if (terminals && path.startsWith("/api/terminals/")) {
          if (path.endsWith("/stream-duplex")) terminalPaths.duplex++;
          else if (path.endsWith("/stream") || path.endsWith("/input")) terminalPaths.fallback++;
        }
        const gate = nativeGate;
        if (gate && path.endsWith("/file-preview")) {
          const response = await app.fetch(request, { relayPeer });
          assert(response.ok && response.body);
          let first = true;
          const cancel = () => {
            gate.cancelled++;
          };
          request.signal.addEventListener("abort", cancel, { once: true });
          return new Response(
            response.body.pipeThrough(
              new TransformStream<Uint8Array, Uint8Array>({
                async transform(bytes, c) {
                  if (first) {
                    first = false;
                    gate.entered++;
                    c.enqueue(bytes.subarray(0, 1));
                    await gate.wait;
                    if (!request.signal.aborted) c.enqueue(bytes.subarray(1));
                  } else c.enqueue(bytes);
                },
                flush() {
                  request.signal.removeEventListener("abort", cancel);
                },
              }),
            ),
            { status: response.status, headers: response.headers },
          );
        }
        if (!armed) return app.fetch(request, { relayPeer });
        const write = path === "/api/commands";
        if (write) commands++;
        if (write && cut === "before") {
          interrupt();
          // Old Hosts leave a rejected handler unobserved after synchronous
          // shutdown. Keep that reproducer available separately and use a
          // terminal response on the already closed route for the matrix.
          if (!(index & 2) && !process.argv.includes("--reject-on-close")) return new Response(null, { status: 503 });
          throw new Error("Test disconnect before dispatch");
        }
        const response = await app.fetch(request, { relayPeer });
        if (write && cut === "commit") {
          assert(response.ok);
          interrupt();
        }
        // Hold the tail until the client has actually received headers.
        if (write && cut === "body") {
          assert(response.ok);
          const bytes = new Uint8Array(await response.arrayBuffer());
          assert(bytes.length > 1);
          return new Response(
            new ReadableStream({
              async start(c) {
                c.enqueue(bytes.subarray(0, 1));
                await held;
                if (!request.signal.aborted) {
                  c.enqueue(bytes.subarray(1));
                  c.close();
                }
              },
            }),
            { status: response.status, headers: response.headers },
          );
        }
        if (cut === "file" && path.endsWith("/file-preview") && response.body) {
          return new Response(
            response.body.pipeThrough(
              new TransformStream<Uint8Array, Uint8Array>({
                async transform(data, c) {
                  if (fileBytes >= 256 * 1024 && !injected) {
                    interrupt();
                    return;
                  }
                  fileBytes += data.byteLength;
                  c.enqueue(data);
                },
              }),
            ),
            { status: response.status, headers: response.headers },
          );
        }
        return response;
      },
    );
    assert(opened);
    connector = opened;
    while (!opened.connected) await sleep(15, undefined, { signal });
    if (nativeRegistration) assert((await host.computerIpc.mediaRelayStatus(signal)).connected);
    return opened;
  };
  try {
    relay.server.listen(0, ip);
    await once(relay.server, "listening");
    const initial = await start("adaptive");
    const project = await server.commands.executeCommand(host, {
      type: "project.create",
      name: "First",
      commandId: "make-project",
    });
    const projectId = project.result?.projectId;
    assert(projectId);
    const folder = join(root, "files");
    mkdirSync(folder);
    writeFileSync(join(folder, "payload.png"), file);
    const workspaceId = (
      await server.commands.executeCommand(host, {
        type: "workspace.add",
        projectId,
        commandId: "add-files",
        name: "Trial",
        path: folder,
      })
    ).result?.workspaceId;
    assert(workspaceId);
    const invite = host.devices.issue({
      scope: "full",
      workspaceIds: [],
      capabilities: ["read", "operate"],
      relay: true,
    });
    assert(invite);
    invite.routes = invite.routes.filter((r) => r.kind === "relay");
    assert.equal(invite.routes.length, 1);
    const native = client.peer.createMemoizedPeerRouteFetch(join(root, "peer"), undefined, true);
    const adapter: typeof native = Object.assign(
      (route: Parameters<typeof native>[0], hostId: string): typeof fetch => {
        const fetch = native(route, hostId);
        return async (input, init) => {
          const response = await fetch(input, init);
          if (armed && cut === "body" && new URL(String(input)).pathname === "/api/commands") {
            assert(response.ok);
            interrupt();
            releaseBody();
          }
          return response;
        };
      },
      native,
    );
    const inspected = await client.sdk.inspectHostInvitation(invite, adapter);
    const redemption = await client.sdk.prepareDeviceRedemption(inspected, "Compatibility");
    const binding = await client.sdk.redeemHostInvitation(invite, redemption, adapter);
    active = client.sdk.createRemoteHostConnection(binding, adapter);
    active.start();
    const sdk = active.client;
    assert.equal((await sdk.snapshot()).host.id, id);
    if (nativeRegistration) {
      assert(control && initial.connected);
      const lost = once(host.computerIpc, "disconnected", { signal });
      const began = performance.now();
      control.destroy();
      await lost;
      assert(!initial.connected);
      while (!initial.connected) await sleep(15, undefined, { signal });
      assert(await initial.probeNow());
      assert.equal((await sdk.snapshot()).host.id, id);
      ipcRecoveryMs = performance.now() - began;
    }
    const up = await sdk.uploadAttachment?.(
      workspaceId,
      { kind: "file", mime: "application/octet-stream", name: "uploaded.bin", data: file },
      signal,
    );
    assert(up && up.sha256 === createHash("sha256").update(file).digest("hex"));
    const check = async (blob: Blob | undefined) => {
      assert(blob);
      assert(Buffer.from(await blob.arrayBuffer()).equals(file));
    };
    await Promise.all([
      sdk.readFilePreview(workspaceId, "payload.png", signal).then(check),
      check(await sdk.readAttachment?.(up.id, { signal })),
    ]);
    if (nativeRegistration) {
      const companions: Array<ReturnType<typeof client.sdk.createRemoteHostConnection>> = [];
      const adapters = ["peer", "other-peer"].map((name) => client.peer.createMemoizedPeerRouteFetch(join(root, name)));
      const route = invite.routes[0];
      assert(route?.kind === "relay");
      let unblock!: () => void;
      const promise = new Promise<void>((resolve) => {
        unblock = resolve;
      });
      try {
        for (const extra of adapters) {
          const invitation = host.devices.issue({
            scope: "full",
            workspaceIds: [],
            capabilities: ["read", "operate"],
            relay: true,
          });
          assert(invitation);
          invitation.routes = [route];
          const inspected = await client.sdk.inspectHostInvitation(invitation, extra);
          const proof = await client.sdk.prepareDeviceRedemption(inspected, "Native registration");
          const identity = await client.sdk.redeemHostInvitation(invitation, proof, extra);
          const connection: ReturnType<typeof client.sdk.createRemoteHostConnection> =
            client.sdk.createRemoteHostConnection(identity, extra);
          companions.push(connection);
          connection.start();
          assert.equal((await connection.client.snapshot()).host.id, id);
        }
        const readStats = async () => {
          const snap = await host.computerIpc.mediaRelayStatus(signal);
          assert(snap.connected && snap.egress);
          assert.equal(snap.activeStreams, snap.egress.activeStreams);
          return snap.egress;
        };
        const start = await readStats();
        assert.equal(start.sessions, 3);
        assert.equal(start.devices, 2);
        const abort = new AbortController();
        const gate = { wait: promise, entered: 0, cancelled: 0 };
        nativeGate = gate;
        const bodies = Promise.all(
          [sdk, ...companions.map((c) => c.client)].map((c, i) => {
            const transfer = c.readFilePreview(workspaceId, "payload.png", i === 1 ? abort.signal : signal).then(check);
            return i === 1 ? assert.rejects(transfer) : transfer;
          }),
        );
        void bodies.catch(() => {});
        while (gate.entered < 3) await sleep(5, undefined, { signal });
        const busy = await readStats();
        assert(busy.activeStreams >= start.activeStreams + 3);
        assert.equal((await sdk.snapshot()).host.id, id);
        abort.abort();
        while (!gate.cancelled) await sleep(5, undefined, { signal });
        assert.equal(gate.cancelled, 1);
        unblock();
        await bodies;
        nativeGate = undefined;
        let done = await readStats();
        while (
          done.activeStreams > start.activeStreams ||
          done.bulkInFlight ||
          done.queuedFrames ||
          done.reservedBulkBytes ||
          done.activeReaders
        ) {
          await sleep(10, undefined, { signal });
          done = await readStats();
        }
        assert.equal(done.overflowedSessions, 0);
        assert.equal(done.queuedBytes, 0);
        const bulkBytes = done.muxBytesByTier[3] - start.muxBytesByTier[3];
        assert(bulkBytes >= 2 * file.length);
        nativeEgress = {
          sessions: done.sessions,
          devices: done.devices,
          streams: [start.activeStreams, busy.activeStreams, done.activeStreams],
          bulkBytes,
          peakQueuedBytes: done.peakQueuedBytes,
          cancelled: gate.cancelled,
          queued: done.queuedFrames,
          inFlight: done.bulkInFlight,
          credited: done.deliveredBulkBytes - start.deliveredBulkBytes,
          readers: done.activeReaders,
          reservedBytes: done.reservedBulkBytes,
        };
      } finally {
        nativeGate = undefined;
        unblock();
        for (const c of companions) c.stop();
        for (const extra of adapters) extra.relaySession?.(route, id)?.suspend(1);
      }
    }
    const handshakes: { registration: "rust" | "node"; cached: boolean; dials: number; hostRttMs: number }[] = [];
    const verifyDials = async () => {
      const route = invite.routes[0];
      assert(route?.kind === "relay");
      // Use only the disposable row's signed Node advertisement. It can
      // still be present in a device cache when a Host switches to Rust.
      const owner = server.transport;
      const signed = await owner.signNoiseIkAdvertisement(
        owner.importRelayKey(await server.keys.loadOrCreateRelayKey(config.dataDir)),
        id,
      );
      const transport = client.transport;
      const key = await transport.generateRelayKey();
      for (const cached of [false, true]) {
        const adapter = transport.createRelayFetch({
          relayUrl: route.origin,
          hostId: id,
          hostPublicKey: route.hostPublicKey,
          accessToken: route.accessToken,
          privateKey: key.privateKey,
        });
        let dials = 0;
        const count = () => {
          dials++;
        };
        relay.server.on("upgrade", count);
        try {
          if (cached) assert(await transport.setRelayNoiseIkKey(adapter, signed.noiseIkKey, signed.noiseIkSig));
          if (cached && nativeRegistration) {
            // The native registration supports XX only. The next explicit
            // dial must discard the incompatible hint on this same adapter.
            await assert.rejects(transport.prepareRelayFetch(adapter, signal));
            signal.throwIfAborted();
          }
          await transport.prepareRelayFetch(adapter, signal);
          const hostRttMs = await transport.pingRelayHost(adapter, 3000);
          assert(Number.isFinite(hostRttMs) && hostRttMs >= 0);
          assert.equal(dials, cached && nativeRegistration ? 2 : 1);
          handshakes.push({ registration: nativeRegistration ? "rust" : "node", cached, dials, hostRttMs });
        } finally {
          relay.server.off("upgrade", count);
          transport.closeRelayFetch(adapter);
        }
      }
    };
    if (checkHandshakes) await verifyDials();
    const terminal = terminals ? await checkTerminal(sdk, workspaceId, signal) : undefined;
    if (terminals) assert.deepEqual(terminalPaths, { duplex: 1, fallback: 0 });
    const ctl = new AbortController();
    const cancelled = sdk.readFilePreview(workspaceId, "payload.png", ctl.signal);
    ctl.abort();
    await assert.rejects(cancelled);
    const name = "Committed",
      commandId = "compat-rename";
    const stats = initial.egressStats?.();
    const cutStart = performance.now();
    let effect: { agentId: string; text: string; mentions: never[]; mode: "steer" } | undefined;
    const effectId = "unacknowledged-steer";
    const effects = () => executor.sessions.reduce((count, s) => count + s.steered.length, 0);
    if (cut === "effect") {
      await host.executors.refresh();
      const created = await server.commands.executeCommand(host, {
        type: "agent.create",
        commandId: "controlled-session",
        workspaceId,
        executor: "codex",
        model: null,
        effort: null,
        permissionMode: "ask",
        parentId: null,
        text: "Initial",
        mentions: [],
      });
      const agentId = created.result?.agentId;
      assert(agentId, created.error?.code);
      while (!executor.sessions[0]?.sent.length) await sleep(5, undefined, { signal });
      const session = executor.sessions[0];
      const steer = session.steer?.bind(session);
      assert(steer);
      session.steer = async (input) => {
        await steer(input);
        interrupt();
        throw new Error("Test acknowledgement lost");
      };
      effect = { agentId, text: "Correction", mentions: [], mode: "steer" };
      armed = true;
      await assert.rejects(sdk.command("agent.send", effect, effectId));
      assert.equal(commands, 1);
      assert.equal(effects(), 1);
      assert.equal(host.repo.receipt(effectId)?.error?.code, "outcome_unknown");
    } else if (cut === "event") {
      // Stop between the SDK decoding a durable event and the store
      // receiving it. The saved sequence must still describe the old view.
      let received = 0;
      const view = client.store.createHostStore({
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
      projection = view;
      view.start();
      while (view.getState().connection !== "live") await sleep(5, undefined, { signal });
      assert(view.getState().projects.some((p) => p.id === projectId && p.name === "First"));
      const receipt = await sdk.command("project.rename", { projectId, name }, commandId);
      assert.equal(receipt.status, "accepted");
      while (!received) await sleep(5, undefined, { signal });
      const applied = view.getState().seq;
      assert(received > applied);
      pendingEvent = { seq: received, applied };
      interrupt();
      view.dispose?.();
      releaseBody();
    } else if (cut === "file" || cut === "none") {
      const receipt = await sdk.command("project.rename", { projectId, name }, commandId);
      assert.equal(receipt.status, "accepted");
      if (cut === "file") {
        armed = true;
        await assert.rejects(
          sdk.readFilePreview(workspaceId, "payload.png", signal).then((blob) => blob.arrayBuffer()),
        );
        assert(fileBytes >= 256 * 1024 && fileBytes < file.length);
      }
    } else {
      armed = true;
      await assert.rejects(sdk.command("project.rename", { projectId, name }, commandId));
      assert.equal(commands, 1);
    }
    armed = false;
    assert.equal(injected, cut !== "none");
    await closing;
    if (index & 2 && !nativeRegistration) assert(stats && stats.payloadBytes >= 2 * file.length);
    active.stop();
    await initial.close();
    await host.close();
    nativeRegistration = false;
    host = open();
    assert.equal(host.hostId, id);
    const resumed = await start("off");
    if (checkHandshakes && rustSocket) await verifyDials();
    active = client.sdk.createRemoteHostConnection(
      binding,
      client.peer.createMemoizedPeerRouteFetch(join(root, "peer")),
    );
    active.start();
    const next = active.client;
    const saved = await next.getReceipt?.(commandId, signal);
    if (cut === "before" || effect) assert.equal(saved, null);
    else assert(saved && saved.commandId === commandId && saved.status === "accepted");
    let replayed: { from: number; received: number; applied: number } | undefined;
    if (effect) {
      const lost = await next.getReceipt?.(effectId, signal);
      assert(lost?.status === "rejected" && lost.error?.code === "outcome_unknown");
      const duplicate = await next.command("agent.send", effect, effectId);
      assert.deepEqual(duplicate, lost);
      assert.equal(effects(), 1);
      const rejected = await next.command("agent.send", { ...effect, text: "Changed" }, effectId).then(
        (r) => r.status === "rejected" && r.error?.code !== "outcome_unknown",
        (err) => err.status === 409,
      );
      assert(rejected);
      assert.equal(effects(), 1);
    }
    if (pendingEvent) {
      assert(projection);
      const prior = projection.getState();
      assert.equal(prior.seq, pendingEvent.applied);
      assert(prior.projects.some((p) => p.id === projectId && p.name === "First"));
      const ctl = new AbortController();
      try {
        for await (const event of next.observe(prior.seq, AbortSignal.any([signal, ctl.signal]))) {
          if (!("seq" in event)) continue;
          assert.equal(event.seq, pendingEvent.seq);
          assert(event.type === "project.upserted" && event.project.id === projectId);
          const applied = client.store.applyEvent(prior, event);
          assert(applied.projects.some((p) => p.id === projectId && p.name === name));
          assert.equal(applied.seq, event.seq);
          assert.equal(client.store.applyEvent(applied, event), applied);
          replayed = { from: prior.seq, received: pendingEvent.seq, applied: applied.seq };
          break;
        }
      } finally {
        ctl.abort();
      }
      assert(replayed);
    }
    const recoveredMs = performance.now() - cutStart;
    const before = (await next.snapshot()).seq;
    const repeat = await next.command("project.rename", { projectId, name }, commandId);
    assert.equal(repeat.status, "accepted");
    const after = (await next.snapshot()).seq;
    if (cut === "before" || effect) assert(after > before);
    else assert.equal(after, before);
    assert.equal((await next.command("project.rename", { projectId, name }, commandId)).status, "accepted");
    assert.equal((await next.snapshot()).seq, after);
    const conflict = await next.command("project.rename", { projectId, name: "Wrong" }, commandId).then(
      (result) => result.status === "rejected",
      (error) => error.status === 409,
    );
    assert(conflict, "different payload must conflict");
    assert((await next.snapshot()).projects.some((p) => p.id === projectId && p.name === name));
    assert(!resumed.egressStats?.());
    await check(await next.readFilePreview(workspaceId, "payload.png", signal));
    let revoked = binding;
    let scope: { invalidCursor: number; staleBinding: number; isolated: boolean } | undefined;
    if (process.argv.includes("--check-scope")) {
      let invalidCursor = 0;
      const expired = next.observe(after + 1000, signal, undefined, {
        onCursorExpired(error) {
          invalidCursor = error.status;
        },
      });
      await assert.rejects(expired.next(), { status: 410 });
      assert.equal(invalidCursor, 410);
      assert.equal((await next.snapshot()).seq, after);
      const previous = { hostId: id, dataEpoch: binding.dataEpoch, grantId: binding.grant.id };
      const cache = client.cache.createClientCacheStorage({ disableIdb: true });
      try {
        const key = "preview";
        await cache.putMedia(previous, key, await next.readFilePreview(workspaceId, "payload.png", signal));
        await check((await cache.getMedia(previous, key)) ?? undefined);
        active.stop();
        await resumed.close();
        await host.close();
        // Only the newly allocated row's own database is touched. The
        // identity key and device authorization remain unchanged.
        const epoch = randomUUID();
        const db = new DatabaseSync(join(config.dataDir, "host.db"));
        try {
          assert.equal(
            db
              .prepare("UPDATE host_identity SET data_epoch=? WHERE slot=1 AND data_epoch=?")
              .run(epoch, binding.dataEpoch).changes,
            1,
          );
        } finally {
          db.close();
        }
        host = open();
        assert.equal(host.hostId, id);
        await start("off");
        const peer = client.peer.createMemoizedPeerRouteFetch(join(root, "peer"));
        active = client.sdk.createRemoteHostConnection(binding, peer);
        active.start();
        await assert.rejects(active.client.snapshot(), { status: 409, code: "host_identity_changed" });
        active.stop();
        const current = host.devices.issue({
          scope: "full",
          workspaceIds: [],
          capabilities: ["read", "operate"],
          relay: true,
        });
        assert(current);
        current.routes = current.routes.filter((r) => r.kind === "relay");
        const descriptor = await client.sdk.inspectHostInvitation(current, peer);
        const proof = await client.sdk.prepareDeviceRedemption(descriptor, "Rebound");
        revoked = await client.sdk.redeemHostInvitation(current, proof, peer);
        assert.equal(revoked.dataEpoch, epoch);
        assert.notEqual(revoked.grant.id, binding.grant.id);
        active = client.sdk.createRemoteHostConnection(revoked, peer);
        active.start();
        assert.equal((await active.client.snapshot()).host.dataEpoch, epoch);
        const fresh = { hostId: id, dataEpoch: epoch, grantId: revoked.grant.id };
        for (const other of [fresh, { ...previous, dataEpoch: epoch }, { ...previous, grantId: fresh.grantId }])
          assert.equal(await cache.getMedia(other, key), null);
        await cache.putMedia(fresh, key, await active.client.readFilePreview(workspaceId, "payload.png", signal));
        await cache.purgeScope(previous);
        assert.equal(await cache.getMedia(previous, key), null);
        await check((await cache.getMedia(fresh, key)) ?? undefined);
        assert(host.devices.revoke(binding.grant.id));
        scope = { invalidCursor, staleBinding: 409, isolated: true };
      } finally {
        cache.close();
      }
    }
    const reopenedTerminal = terminals ? await checkTerminal(active.client, workspaceId, signal) : undefined;
    if (terminals) assert.deepEqual(terminalPaths, { duplex: 2, fallback: 0 });
    assert(host.devices.revoke(revoked.grant.id));
    await assert.rejects(
      active.client.snapshot(),
      (error: unknown) => error instanceof Error && "status" in error && error.status === 401,
    );
    console.log(
      JSON.stringify({
        index,
        sdk: index & 1,
        host: (index >> 1) & 1,
        relay: (index >> 2) & 1,
        bytes: file.length,
        rustToNode: !!rustSocket,
        ...(checkHandshakes ? { handshakes } : {}),
        ...(terminals ? { terminal, reopenedTerminal, terminalPaths } : {}),
        ipcRecoveryMs,
        nativeEgress,
        closedHandler:
          cut === "before" ? (index & 2 || process.argv.includes("--reject-on-close") ? "reject" : "503") : null,
        receipt: effect ? "outcome_unknown" : (saved?.status ?? "absent"),
        cut,
        injected,
        commands,
        fileBytes,
        replayed,
        scope,
        unknownEffectCount: effect ? effects() : undefined,
        recoveredMs,
        conflict,
        reopened: true,
        revoked: true,
        observedPayload: stats?.payloadBytes ?? null,
        traffic: relay.sessionTraffic(),
      }),
    );
  } finally {
    releaseBody();
    projection?.dispose?.();
    active?.stop();
    await (connector as Awaited<ReturnType<typeof start>> | null)?.close();
    await host.close();
    await relay.close();
    rmSync(root, { recursive: true, force: true });
  }
}
for (let i = 0; i < 8; i++) {
  if (process.argv.some((arg) => arg.startsWith("--row=")) && !process.argv.includes(`--row=${i}`)) continue;
  await row(i);
}
