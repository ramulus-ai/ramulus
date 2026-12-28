import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Command,
  CompanionDelegation,
  CompanionRoutes,
  CompanionTokenPrincipal,
  createDefaultCompanionInstanceConfig,
  createDefaultHostCompanionDefaults,
  type DeviceGrant,
  RelayUploadManifest,
} from "@ramulus/core";
import { Hono } from "hono";
import { afterEach, expect, it, vi } from "vitest";
import { CompanionTraceReader } from "../../storage/companion-traces.ts";
import { openDb } from "../../storage/db.ts";
import { Repo } from "../../storage/repo.ts";
import { CommandError } from "../command-error.ts";
import { executeCommand } from "../commands.ts";
import { createCompanionHostModule, registerCompanionRoutes } from "./index.ts";
import { RelayTransferStore } from "./relay-transfer.ts";
import { companionDelegationDir } from "./workspace-sync.ts";

const hostId = "target";
const dataEpoch = "epoch";
const companionId = "inbox";
const owner = "device-one";
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of cleanups.splice(0)) await close();
  vi.restoreAllMocks();
});

function incoming(delegationId: string) {
  return CompanionDelegation.parse({
    delegationId,
    coordinationId: null,
    matterId: null,
    fromCompanion: { hostId: "source", dataEpoch: "source-epoch", companionId: "outbox" },
    toCompanion: { hostId, dataEpoch, companionId },
    transportMode: "client_relay",
    title: "Relay",
    brief: "Read the attachment",
    status: "pending_delivery",
    createdAt: 10,
    updatedAt: 10,
    endedAt: null,
  });
}

function fixture(peers?: {
  replyPeerDelegation: () => Promise<void>;
  cancelPeerDelegation: () => Promise<void>;
  companionCatalogScope: () => object | null;
}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "relay-recovery-")));
  function open(epoch: string) {
    const db = openDb(join(root, "host.db"));
    const repo = new Repo(db, () => ({ unavailable: null, git: null, branch: null, primary: true, worktree: false }));
    if (!repo.companion(companionId))
      repo.write(() => {
        repo.saveCompanionDefaults({ ...createDefaultHostCompanionDefaults(hostId), allowCrossHostDelegation: true });
        repo.saveCompanion(
          createDefaultCompanionInstanceConfig({ hostId, dataEpoch: epoch, companionId, workspacePath: root }),
          { emit: false },
        );
      });
    const service = createCompanionHostModule({
      repo,
      traceReader: new CompanionTraceReader(),
      peers,
      dataDir: root,
      companionsDir: root,
      hostId,
      dataEpoch: epoch,
      executors: { list: () => [], info: () => null },
    } as unknown as Parameters<typeof createCompanionHostModule>[0]);
    vi.spyOn(service.sync, "syncWorkspace").mockReturnValue({
      runtimeRevision: "runtime",
      memoryRevision: "memory",
    } as ReturnType<typeof service.sync.syncWorkspace>);
    // Keep the real queue, but never launch an executor. Observe the transaction boundary at publication.
    const dispatcher = service.dispatcher as unknown as {
      pumpQueue(): void;
      enqueueTurn(input: {
        turnId: string;
        promptText: string;
        delegationAttachments: Array<{ path: string }>;
        onTurnDone: (status: "completed" | "failed", error: string | null) => void;
      }): void;
    };
    const publications: boolean[] = [];
    vi.spyOn(dispatcher, "pumpQueue").mockImplementation(() => {
      publications.push(db.inTransaction);
    });
    const queued = vi.spyOn(dispatcher, "enqueueTurn");
    const app = new Hono<{ Variables: Record<string, unknown> }>();
    registerCompanionRoutes(app, service, {
      transferOwner: () => owner,
      grantOf: (c) => (c.req.header("read-only") ? ({ capabilities: ["read"] } as DeviceGrant) : null),
      agentPrincipalOf: () => null,
      companionPrincipalOf: () => null,
      canDeliverTrace: async () => false,
      fail: (c, status, code) => c.json({ code }, status),
    });
    const cancel = (id: string, actor = owner, target = companionId, commandId = `relay-cancel-${id}`) => {
      const ctx = { authorityId: actor, receiptOwner: actor, now: 100 };
      return service.handleCommand(
        { type: "companion.delegate.cancel", commandId, companionId: target, delegationId: id },
        ctx,
      );
    };
    const accept = (delegation: CompanionDelegation, actor = owner, relayUploadId?: string) => {
      const cmd = {
        type: "companion.delegate.relayAccept" as const,
        commandId: `accept-${delegation.delegationId}`,
        delegation,
        ...(relayUploadId ? { relayUploadId } : {}),
      };
      return service.delegation.relayAccept(cmd, actor);
    };
    return { db, repo, service, app, queued, publications, cancel, accept };
  }
  let current = open(dataEpoch);
  const close = async () => {
    await current.service.close();
    current.db.close();
  };
  cleanups.push(async () => {
    await close();
    rmSync(root, { recursive: true, force: true });
  });
  const restart = async (epoch = dataEpoch) => {
    await close();
    current = open(epoch);
    current.service.recover();
    return current;
  };
  return { root, restart, ...current };
}

async function stage(f: ReturnType<typeof fixture>, id: string, actor = owner) {
  const delegation = incoming(id);
  const bytes = Buffer.from("relay payload");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const file = { name: "data.txt", mime: "text/plain", sizeBytes: bytes.length, sha256 };
  delegation.attachments = [file];
  const manifest = RelayUploadManifest.parse({ ...delegation, direction: "accept", files: [file] });
  const session = await f.service.delegation.relayTransfer(actor, { op: "begin", manifest });
  if (session.op !== "begin") throw new Error("Expected upload session");
  const append = {
    op: "append" as const,
    uploadId: session.uploadId,
    index: 0,
    offset: 0,
    sha256,
    contentBase64: bytes.toString("base64"),
  };
  await f.service.delegation.relayTransfer(actor, append);
  const path = join(companionDelegationDir(f.root, companionId, id), "attachments", file.name);
  return { delegation, uploadId: session.uploadId, path, bytes, append, manifest };
}

function runRelay(
  f: Pick<ReturnType<typeof fixture>, "service" | "repo">,
  command: Command,
  assertRelayAccess?: () => void,
) {
  return executeCommand(
    { repo: f.repo, companion: f.service, hostId, assertRelayAccess } as unknown as Parameters<
      typeof executeCommand
    >[0],
    command,
  );
}

it("rechecks the operator after asynchronous verification and before any link or enqueue", async () => {
  const f = fixture();
  const { delegation, uploadId, path } = await stage(f, "revoked-at-commit", "local-operator");
  const staging = join(f.root, "state", "relay-uploads", uploadId);
  let verified = false;
  const receipt = await runRelay(
    f,
    { type: "companion.delegate.relayAccept", commandId: "late-revoke", delegation, relayUploadId: uploadId },
    () => {
      if (!existsSync(join(staging, "publication.json"))) return;
      verified = true;
      expect(existsSync(path)).toBe(false);
      throw new CommandError("forbidden", "Operator was revoked");
    },
  );
  expect(verified).toBe(true);
  expect(receipt.error?.code).toBe("forbidden");
  expect(f.repo.companionDelegation(delegation.delegationId)).toBeNull();
  expect(f.repo.runningCompanionTurns()).toHaveLength(0);
  expect(f.publications).toHaveLength(0);
  expect(existsSync(path)).toBe(false);
  expect(existsSync(staging)).toBe(false);
});

it("recovers staged uploads only after the Host has attached its final delegation service", async () => {
  const recover = vi.spyOn(RelayTransferStore.prototype, "recover");
  const f = fixture();
  const staged = await stage(f, "service-handoff");
  f.service.attachStage23Services({});
  expect(recover).not.toHaveBeenCalled();

  f.service.recover();
  expect(recover).toHaveBeenCalledTimes(1);
  await recover.mock.results[0]?.value;
  await expect(f.accept(staged.delegation, owner, staged.uploadId)).resolves.toMatchObject({ status: "running" });
  expect(readFileSync(staged.path)).toEqual(staged.bytes);
  expect(f.queued).toHaveBeenCalledTimes(1);
});

it("distinguishes missing and unreadable delegation state when deciding whether to reclaim an upload", () => {
  const f = fixture();
  const row = incoming("unreadable-delegation");
  const lookup = () => f.repo.companionDelegation(row.delegationId, { requireReadable: true });
  expect(lookup()).toBeNull();
  f.repo.write(() => f.repo.saveCompanionDelegation(row));
  expect(lookup()).toEqual(row);
  for (const data of ["{", "{}", JSON.stringify({ ...row, delegationId: "another" })]) {
    f.db.prepare("UPDATE companion_delegations SET data = ? WHERE delegation_id = ?").run(data, row.delegationId);
    expect(lookup).toThrow("Cannot verify persisted delegation");
  }
});

it("keeps staging available when the cancellation transaction rolls back", async () => {
  const f = fixture();
  const { delegation, uploadId } = await stage(f, "rollback-cancel");
  f.repo.write(() => f.repo.saveCompanionDelegation(delegation));
  const discard = vi.spyOn(RelayTransferStore.prototype, "cancelDelegation");
  await expect(
    f.service.delegation.cancel(
      {
        type: "companion.delegate.cancel",
        commandId: "abort-cancel",
        companionId,
        delegationId: delegation.delegationId,
      },
      () => {
        throw new Error("abort cancellation");
      },
    ),
  ).rejects.toThrow("abort cancellation");
  expect(discard).not.toHaveBeenCalled();
  expect(f.repo.companionDelegation(delegation.delegationId)).toEqual(delegation);
  expect(existsSync(join(f.root, "state", "relay-uploads", uploadId, "0"))).toBe(true);
});

it("rolls the publication and the accepted receipt back together when a write fails", async () => {
  const f = fixture();
  const { delegation, uploadId, path } = await stage(f, "rollback", "local-operator");
  const cmd = {
    type: "companion.delegate.relayAccept" as const,
    commandId: "rollback-upload",
    delegation,
    relayUploadId: uploadId,
  };
  const write = f.repo.finishReceipt.bind(f.repo);
  vi.spyOn(f.repo, "finishReceipt").mockImplementationOnce((receipt) => {
    write(receipt);
    throw new Error("transaction aborted");
  });
  await expect(runRelay(f, cmd)).rejects.toThrow("transaction aborted");
  expect(f.repo.companionDelegation(delegation.delegationId)).toBeNull();
  expect(f.repo.runningCompanionTurns()).toHaveLength(0);
  expect(f.publications).toHaveLength(0);
  expect(existsSync(path)).toBe(false);
  const recovered = await f.restart();
  expect((await runRelay(recovered, cmd)).error?.code).toBe("outcome_unknown");
  expect(recovered.repo.runningCompanionTurns()).toHaveLength(0);
});

it.each(["inline", "staged"])(
  "preserves a previous same-name result across a failed %s follow-up and retry",
  async (mode) => {
    const f = fixture();
    const row = incoming("follow-up");
    [row.fromCompanion, row.toCompanion] = [row.toCompanion, row.fromCompanion];
    row.status = "running";
    row.version = 2;
    f.repo.write(() => f.repo.saveCompanionDelegation(row));
    const { delegationId } = row;
    const file = (text: string) => ({
      name: "summary.txt",
      mime: "text/plain",
      sizeBytes: Buffer.byteLength(text),
      sha256: createHash("sha256").update(text).digest("hex"),
    });
    const deliver = f.service.delegation.relayDeliverResult.bind(f.service.delegation);
    const first = await deliver({
      type: "companion.delegate.relayDeliverResult",
      commandId: "first",
      version: 3,
      delegationId,
      status: "needs_input",
      resultArtifacts: [{ ...file("before"), contentBase64: Buffer.from("before").toString("base64") }],
    });
    const prior = first.resultArtifacts[0]!;
    const original = join(f.root, prior.immutableRelPath);
    const running = { ...first, status: "running" as const, version: 4 };
    f.repo.write(() => f.repo.saveCompanionDelegation(running));
    const next = file("after");
    const contentBase64 = Buffer.from("after").toString("base64");
    let uploadId: string | undefined;
    if (mode === "staged") {
      const manifest = RelayUploadManifest.parse({ ...running, direction: "result", files: [next], version: 5 });
      const session = await f.service.delegation.relayTransfer(owner, { op: "begin", manifest });
      if (session.op !== "begin") throw new Error("Missing upload");
      uploadId = session.uploadId;
      await f.service.delegation.relayTransfer(owner, {
        op: "append",
        uploadId,
        index: 0,
        offset: 0,
        sha256: next.sha256,
        contentBase64,
      });
    }
    const update = () =>
      deliver(
        {
          type: "companion.delegate.relayDeliverResult",
          commandId: "follow",
          version: 5,
          delegationId,
          status: "completed",
          ...(uploadId
            ? { relayUploadId: uploadId, resultArtifacts: [next] }
            : { resultArtifacts: [{ ...next, contentBase64 }] }),
        },
        owner,
      );
    vi.spyOn(f.repo, "saveCompanionDelegation").mockImplementationOnce(() => {
      throw new Error("rollback result");
    });
    await expect(update()).rejects.toThrow("rollback result");
    expect(f.repo.companionDelegation(delegationId)?.resultArtifacts).toEqual([prior]);
    expect(readFileSync(original, "utf8")).toBe("before");
    const second = await update();
    const path = second.resultArtifacts[0]!.immutableRelPath;
    expect(path).not.toBe(prior.immutableRelPath);
    expect(readFileSync(join(f.root, path), "utf8")).toBe("after");
    const retained = await deliver({
      type: "companion.delegate.relayDeliverResult",
      commandId: "retained",
      version: 6,
      delegationId,
      status: "completed",
      resultArtifacts: second.resultArtifacts,
    });
    expect(retained.resultArtifacts).toEqual(second.resultArtifacts);
    expect(readFileSync(original, "utf8")).toBe("before");
  },
);

it.each(["accept", "result"])(
  "publishes the original %s receipt with its delegation and reuses it after restart",
  async (direction) => {
    const f = fixture();
    const actor = "local-operator";
    const bytes = Buffer.from("uploaded data");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const file = { name: "payload.txt", mime: "text/plain", sizeBytes: bytes.length, sha256 };
    const delegation = incoming("uploaded");
    const { delegationId } = delegation;
    if (direction === "accept") delegation.attachments = [file];
    else {
      [delegation.fromCompanion, delegation.toCompanion] = [delegation.toCompanion, delegation.fromCompanion];
      delegation.status = "running";
      delegation.version = 2;
      f.repo.write(() => f.repo.saveCompanionDelegation(delegation));
    }
    const manifest = RelayUploadManifest.parse({
      ...delegation,
      direction,
      version: direction === "accept" ? delegation.version : 3,
      files: [file],
    });
    const session = await f.service.delegation.relayTransfer(actor, { op: "begin", manifest });
    if (session.op !== "begin") throw new Error("Missing session");
    const { uploadId } = session;
    await f.service.delegation.relayTransfer(actor, {
      op: "append",
      uploadId,
      index: 0,
      offset: 0,
      sha256,
      contentBase64: bytes.toString("base64"),
    });
    const path = join(
      companionDelegationDir(f.root, companionId, delegationId),
      direction === "accept" ? "attachments" : "artifacts",
      file.name,
    );
    const commandId = "publish-upload";
    const run = (g: Pick<typeof f, "service" | "repo">, relayUploadId = uploadId) =>
      runRelay(
        g,
        direction === "accept"
          ? { type: "companion.delegate.relayAccept", commandId, delegation, relayUploadId }
          : {
              type: "companion.delegate.relayDeliverResult",
              commandId,
              delegationId,
              status: "completed",
              version: 3,
              resultArtifacts: [file],
              relayUploadId,
            },
      );
    const save = f.repo.saveCompanionDelegation.bind(f.repo);
    let atCommit: ReturnType<typeof f.repo.receipt> = null;
    vi.spyOn(f.repo, "saveCompanionDelegation").mockImplementation((...args) => {
      const result = save(...args);
      f.repo.afterCommit(() => {
        atCommit = f.repo.receipt(commandId);
      });
      return result;
    });
    const receipt = await run(f);
    expect(receipt.status).toBe("accepted");
    expect(atCommit).toEqual(receipt);
    expect(readFileSync(path)).toEqual(bytes);
    const restarted = await f.restart();
    expect(await run(restarted)).toEqual(receipt);
    expect((await run(restarted, "00000000-0000-4000-8000-000000000000")).error?.code).toBe("command_conflict");
    expect(restarted.repo.runningCompanionTurns()).toHaveLength(direction === "accept" ? 1 : 0);
    expect(restarted.repo.companionDelegation(delegationId)?.status).toBe(
      direction === "accept" ? "running" : "completed",
    );
  },
);

it.each(["running", "needs_input"] as const)(
  "commits cancellation of a %s staged delegation before stopping its dispatcher",
  async (status) => {
    const f = fixture();
    const { delegation, uploadId } = await stage(f, "cancel-accepted", "local-operator");
    const initial = {
      type: "companion.delegate.relayAccept" as const,
      commandId: "receive-upload",
      delegation,
      relayUploadId: uploadId,
    };
    expect((await runRelay(f, initial)).status).toBe("accepted");
    const active = f.repo.companionDelegation(delegation.delegationId);
    if (!active) throw new Error("Expected accepted delegation");
    if (status === "needs_input") f.repo.write(() => f.repo.saveCompanionDelegation({ ...active, status }));
    const cancel = {
      ...initial,
      commandId: "cancel-upload",
      delegation: { ...delegation, cancelRequested: true },
    };
    let atStop: ReturnType<typeof f.repo.receipt> = null;
    const stop = vi.spyOn(f.service.dispatcher, "cancelDelegateTurns").mockImplementation(async () => {
      expect(f.db.inTransaction).toBe(false);
      atStop = f.repo.receipt(cancel.commandId);
    });
    const receipt = await runRelay(f, cancel);
    expect(stop).toHaveBeenCalledOnce();
    expect(receipt.status).toBe("accepted");
    expect(atStop).toEqual(receipt);
    const restarted = await f.restart();
    expect(await runRelay(restarted, cancel)).toEqual(receipt);
    expect(restarted.repo.companionDelegation(delegation.delegationId)?.status).toBe("cancelled");
    expect(restarted.queued).not.toHaveBeenCalled();
  },
);

it("persists an early operator cancel through restart and repeated late acceptance, including legacy peer HTTP", async () => {
  const f = fixture();
  await expect(f.cancel("ordinary", owner, companionId, "user-cancel")).rejects.toMatchObject({ code: "not_found" });
  await expect(f.cancel("unknown-target", owner, "missing")).rejects.toMatchObject({ code: "not_found" });
  await expect(f.cancel("early")).resolves.toMatchObject({ status: "cancelled" });
  const route = CompanionRoutes.companionRelayDelegationCancel("legacy");
  expect((await f.app.request(route, { method: "POST", headers: { "read-only": "1" } })).status).toBe(403);
  expect((await f.app.request(route, { method: "POST" })).status).toBe(200);
  const b = await f.restart();
  const d = incoming("early");
  const first = await b.accept(d);
  expect(first).toMatchObject({ status: "cancelled", cancelRequested: true });
  expect(await b.accept(d)).toEqual(first);
  await expect(b.accept(d, "other")).rejects.toMatchObject({ code: "forbidden" });
  const response = await b.app.request(CompanionRoutes.companionRelayDelegations, {
    method: "POST",
    body: JSON.stringify({ delegation: { ...incoming("legacy"), transportMode: "peer_direct" } }),
  });
  expect(response.status).toBe(200);
  expect(b.repo.companionDelegation("legacy")?.status).toBe("cancelled");
  expect(b.repo.runningCompanionTurns()).toEqual([]);
  expect(b.queued).not.toHaveBeenCalled();
});

it.each(["live", "restart", "accept"] as const)("discards only the cancelled operator's upload (%s)", async (mode) => {
  const f = fixture();
  const id = "partial";
  const own = await stage(f, id);
  const other = await stage(f, id, "device-two");
  const staged = (uploadId: string) => join(f.root, "state", "relay-uploads", uploadId);
  expect(existsSync(staged(own.uploadId))).toBe(true);
  const active = mode === "restart" ? await f.restart() : f;
  const cancellation =
    mode === "accept" ? active.accept({ ...own.delegation, cancelRequested: true }) : active.cancel(id);
  await expect(cancellation).resolves.toMatchObject({ status: "cancelled" });
  expect(existsSync(staged(own.uploadId))).toBe(false);
  expect(existsSync(staged(other.uploadId))).toBe(true);
  expect(active.repo.runningCompanionTurns()).toHaveLength(0);
  expect(active.queued).not.toHaveBeenCalled();
});

it("isolates cancellation by receipt owner, target and data epoch", async () => {
  const f = fixture();
  await f.cancel("scoped");
  await f.cancel("epoch-test");
  const other = "device-two";
  const d = incoming("scoped");
  expect((await f.accept(d, other)).status).toBe("running");
  await expect(f.cancel(d.delegationId)).rejects.toMatchObject({ code: "forbidden" });
  await expect(f.cancel(d.delegationId, other, "wrong-target")).rejects.toMatchObject({ code: "forbidden" });
  await expect(f.accept(d)).rejects.toMatchObject({ code: "forbidden" });
  const b = await f.restart("new-epoch");
  const next = incoming("epoch-test");
  await expect(b.accept(next)).rejects.toMatchObject({ code: "forbidden" });
  next.toCompanion.dataEpoch = "new-epoch";
  expect((await b.accept(next)).status).toBe("running");
});

it("cancels an upload while acceptance is awaiting verification without publishing bytes or a turn", async () => {
  const f = fixture();
  const staged = await stage(f, "in-flight");
  const pending = expect(f.accept(staged.delegation, owner, staged.uploadId)).rejects.toMatchObject({
    code: "invalid_state",
  });
  await f.cancel("in-flight");
  await pending;
  expect(existsSync(staged.path)).toBe(false);
  expect(f.queued).not.toHaveBeenCalled();
  const b = await f.restart();
  await expect(
    b.service.delegation.relayTransfer(owner, { op: "begin", manifest: staged.manifest }),
  ).rejects.toMatchObject({ code: "invalid_state" });
  expect((await b.accept(staged.delegation, owner, staged.uploadId)).status).toBe("cancelled");
});

it("accepts independent cancellation receipts before either sender publishes a delegation", async () => {
  const f = fixture();
  const id = "two-operators";
  const a = `relay-cancel-v2-${"a".repeat(64)}`;
  const b = `relay-cancel-v2-${"b".repeat(64)}`;
  await expect(f.service.delegation.relayTransfer(owner, { op: "capabilities" })).resolves.toMatchObject({
    scopedCancellation: true,
  });
  await expect(f.cancel(id, owner, companionId, a.slice(1))).rejects.toMatchObject({ code: "not_found" });
  await expect(f.cancel(id, owner, companionId, a)).resolves.toMatchObject({ status: "cancelled" });
  await expect(f.cancel(id, "other", companionId, b)).resolves.toMatchObject({ status: "cancelled" });
  const restored = await f.restart();
  expect((await restored.accept(incoming(id), "other")).status).toBe("cancelled");
  expect(restored.queued).not.toHaveBeenCalled();
  await expect(restored.cancel(id, owner, companionId, a)).rejects.toMatchObject({ code: "forbidden" });
});

it("rejects a resumed append for the cancelled owner without cancelling another owner's session", async () => {
  const f = fixture();
  const a = await stage(f, "shared-id");
  const other = await stage(f, "shared-id", "other");
  await f.cancel("shared-id");
  const b = await f.restart();
  // The previous upload no longer exists, even after reloading the store.
  await expect(b.service.delegation.relayTransfer(owner, a.append)).rejects.toMatchObject({ code: "not_found" });
  await expect(b.service.delegation.relayTransfer(owner, { op: "begin", manifest: a.manifest })).rejects.toMatchObject({
    code: "invalid_state",
  });
  expect((await b.accept(other.delegation, "other", other.uploadId)).status).toBe("running");
  expect(readFileSync(other.path)).toEqual(other.bytes);
});

it("rolls back published links, acceptance and the dispatch record when the queued turn write fails", async () => {
  const f = fixture();
  const staged = await stage(f, "rollback");
  vi.spyOn(f.repo, "saveCompanionTurn").mockImplementationOnce(() => {
    throw new Error("turn write failed");
  });
  await expect(f.accept(staged.delegation, owner, staged.uploadId)).rejects.toThrow("turn write failed");
  expect(f.repo.companionDelegation("rollback")).toBeNull();
  expect(f.repo.runningCompanionTurns()).toEqual([]);
  expect(existsSync(staged.path)).toBe(false);
  expect(f.queued).not.toHaveBeenCalled();
  const b = await f.restart();
  expect((await b.accept(staged.delegation, owner, staged.uploadId)).status).toBe("running");
  expect(b.publications).toEqual([false]);
});

it("recovers an accepted staged turn after commit before enqueue, preserving its id, prompt and file", async () => {
  const f = fixture();
  const staged = await stage(f, "dispatch");
  vi.spyOn(f.repo, "afterCommit").mockImplementationOnce(() => {});
  const accepted = await f.accept(staged.delegation, owner, staged.uploadId);
  const [turn] = f.repo.runningCompanionTurns();
  expect(turn?.status).toBe("queued");
  expect(f.queued).not.toHaveBeenCalled();
  const b = await f.restart();
  b.service.recover();
  expect(await b.accept(staged.delegation, owner, staged.uploadId)).toEqual(accepted);
  expect(b.queued).toHaveBeenCalledTimes(1);
  expect(b.publications).toEqual([false]);
  expect(b.queued.mock.calls[0]?.[0]).toMatchObject({
    turnId: turn!.turnId,
    promptText: expect.stringContaining(staged.delegation.brief),
    delegationAttachments: [{ path: staged.path }],
  });
  expect(readFileSync(staged.path)).toEqual(staged.bytes);
  expect(b.repo.runningCompanionTurns()).toEqual([turn]);
  await expect(
    b.accept({ ...staged.delegation, fromCompanion: { ...staged.delegation.fromCompanion, companionId: "other" } }),
  ).rejects.toMatchObject({ code: "conflict" });
});

it("does not fail a new reply when the earlier reporting turn finishes late", async () => {
  const f = fixture();
  const delegationId = "reply-race";
  await f.accept(incoming(delegationId));
  const report = f.queued.mock.calls[0]![0];
  await f.service.delegation.report(
    {
      type: "companion.delegate.report",
      commandId: "ask-reply-race",
      companionId,
      delegationId,
      status: "needs_input",
      summary: "Which run?",
      artifacts: [],
    },
    CompanionTokenPrincipal.parse({
      actorKind: "companion_turn",
      role: "delegate",
      companionId,
      delegationId,
      turnId: report.turnId,
    }),
  );
  const reply = await f.service.delegation.reply({
    type: "companion.delegate.reply",
    commandId: "answer-reply-race",
    companionId,
    delegationId,
    text: "Run two",
  });
  expect(f.queued).toHaveBeenCalledTimes(2);
  await expect(
    f.service.delegation.report(
      {
        type: "companion.delegate.report",
        commandId: "stale-reply-report",
        companionId,
        delegationId,
        status: "completed",
        summary: "Late report",
        artifacts: [],
      },
      CompanionTokenPrincipal.parse({
        actorKind: "companion_turn",
        role: "delegate",
        companionId,
        delegationId,
        turnId: report.turnId,
      }),
    ),
  ).rejects.toMatchObject({ code: "invalid_state" });
  report.onTurnDone("completed", null);
  expect(f.repo.companionDelegation(delegationId)).toEqual(reply);
  f.queued.mock.calls[1]![0].onTurnDone("failed", "second turn failed");
  expect(f.repo.companionDelegation(delegationId)).toMatchObject({
    status: "failed",
    resultSummary: "second turn failed",
    version: reply.version + 1,
  });
});

it("never re-dispatches cancelled, already started, disabled or unlinked legacy turns", async () => {
  const f = fixture();
  const started = incoming("started");
  await f.accept(started);
  const turn = f.repo.runningCompanionTurns()[0]!;
  f.repo.write(() => {
    f.repo.saveCompanionTurn({ ...turn, startedAt: 100, status: "running" }, { emit: false });
    f.repo.saveCompanionTurn({ ...turn, turnId: "cturn-legacy" }, { emit: false });
  });
  await f.accept(incoming("cancelled"));
  await f.cancel("cancelled");
  const b = await f.restart();
  expect(b.queued).not.toHaveBeenCalled();
  expect(b.repo.companionTurn(turn.turnId)?.status).toBe("unknown");
  expect(b.repo.companionTurn("cturn-legacy")?.status).toBe("unknown");
  expect((await b.accept(started)).status).toBe("unknown");
  expect((await b.accept(incoming("cancelled"))).status).toBe("cancelled");
  await b.accept(incoming("disabled"));
  b.service.defaults.update({ allowCrossHostDelegation: false });
  const c = await f.restart();
  expect(c.queued).not.toHaveBeenCalled();
  expect(c.repo.companionDelegation("disabled")?.status).toBe("failed");
  expect(c.repo.runningCompanionTurns()).toEqual([]);
});

it.each(["cancelled", "completed", "reconnected", "rejected"] as const)(
  "rechecks the peer and latest receipt while awaiting a reply (%s)",
  async (status) => {
    let release!: () => void;
    const ack = new Promise<void>((resolve) => {
      release = resolve;
    });
    let scope = {};
    const peers = {
      replyPeerDelegation: vi.fn(async () => {
        await ack;
        if (status === "rejected") throw new Error("previous session");
      }),
      cancelPeerDelegation: vi.fn(async () => {}),
      companionCatalogScope: () => scope,
    };
    const f = fixture(peers);
    const delegationId = `peer-reply-${status}`;
    const source = incoming(delegationId);
    const waiting: CompanionDelegation = {
      ...source,
      fromCompanion: source.toCompanion,
      toCompanion: source.fromCompanion,
      transportMode: "peer_direct",
      status: "needs_input",
      needsInputPrompt: "Choose a run",
      version: 3,
    };
    f.repo.write(() => f.repo.saveCompanionDelegation(waiting));
    const pending = f.service.delegation.reply({
      type: "companion.delegate.reply",
      commandId: "in-flight",
      companionId,
      delegationId,
      text: "Run two",
    });
    expect(peers.replyPeerDelegation).toHaveBeenCalledOnce();
    if (status === "reconnected" || status === "rejected") {
      scope = {};
      release();
      await expect(pending).rejects.toMatchObject({ code: "outcome_unknown" });
      expect(f.repo.companionDelegation(delegationId)).toEqual(waiting);
      return;
    }
    try {
      if (status === "cancelled") {
        await f.service.delegation.cancel({
          type: "companion.delegate.cancel",
          commandId: "cancel-during-reply",
          companionId,
          delegationId,
        });
      } else {
        await f.service.delegation.onPeerDelegationUpdate("source", {
          ...waiting,
          status,
          version: 5,
          resultSummary: "Done",
          needsInputPrompt: null,
          endedAt: 500,
          updatedAt: 500,
        });
      }
    } finally {
      release();
    }
    const receipt = f.repo.companionDelegation(delegationId);
    expect(receipt).toMatchObject({
      status,
      cancelRequested: status === "cancelled",
      version: status === "completed" ? 5 : 4,
    });
    expect(await pending).toEqual(receipt);
    expect(f.repo.companionDelegation(delegationId)).toEqual(receipt);
  },
);

it.each(["queued", "running", "cancelled"] as const)(
  "recovers a %s follow-up without replaying an earlier turn",
  async (phase) => {
    const f = fixture();
    const delegationId = `recover-reply-${phase}`;
    const initial = await f.accept(incoming(delegationId));
    const waiting: CompanionDelegation = {
      ...initial,
      status: "needs_input",
      version: initial.version + 1,
      needsInputPrompt: "Which run?",
    };
    f.repo.write(() => f.repo.saveCompanionDelegation(waiting));
    const answer = {
      type: "companion.delegate.reply" as const,
      commandId: "follow-up",
      companionId,
      delegationId,
      text: `Run two ${"x".repeat(540)}`,
    };
    vi.spyOn(f.repo, "saveCompanionTurn").mockImplementationOnce(() => {
      throw new Error("reply persistence failed");
    });
    await expect(f.service.delegation.reply(answer)).rejects.toThrow("reply persistence failed");
    expect(f.repo.companionDelegation(delegationId)).toEqual(waiting);
    expect(f.queued).toHaveBeenCalledTimes(1);
    vi.spyOn(f.repo, "afterCommit").mockImplementationOnce(() => {});
    const reply = await f.service.delegation.reply(answer);
    expect(f.queued).toHaveBeenCalledTimes(1);
    const turn = f.repo.runningCompanionTurns().find((t) => t.turnId !== f.queued.mock.calls[0]![0].turnId)!;
    expect(turn.status).toBe("queued");
    if (phase === "running")
      f.repo.write(() => f.repo.saveCompanionTurn({ ...turn, status: "running", startedAt: 100 }, { emit: false }));
    if (phase === "cancelled") await f.cancel(delegationId);
    const b = await f.restart();
    b.service.recover();
    if (phase === "queued") {
      expect(b.queued).toHaveBeenCalledTimes(1);
      expect(b.queued.mock.calls[0]![0]).toMatchObject({
        turnId: turn.turnId,
        promptText: expect.stringContaining(answer.text),
        delegationAttachments: [],
      });
      expect(b.publications).toEqual([false]);
      expect(b.repo.companionDelegation(delegationId)).toEqual(reply);
      await expect(
        b.service.delegation.report(
          {
            type: "companion.delegate.report",
            commandId: "follow-up-complete",
            companionId,
            delegationId,
            status: "completed",
            summary: "Done",
            artifacts: [],
          },
          CompanionTokenPrincipal.parse({
            actorKind: "companion_turn",
            role: "delegate",
            companionId,
            delegationId,
            turnId: turn.turnId,
          }),
        ),
      ).resolves.toMatchObject({ status: "completed", version: reply.version + 1 });
    } else {
      expect(b.queued).not.toHaveBeenCalled();
      const status = phase === "running" ? "unknown" : "cancelled";
      expect(b.repo.companionDelegation(delegationId)?.status).toBe(status);
      expect(b.repo.companionTurn(turn.turnId)?.status).toBe(status);
    }
  },
);
