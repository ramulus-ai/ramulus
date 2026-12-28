import {
  Command,
  CompanionDelegation,
  parseHttpCommand,
  RELAY_CHUNK_BYTES,
  RELAY_UPLOAD_BYTES,
  type RelayTransferRequest,
} from "@ramulus/core";
import { expect, it, vi } from "vitest";
import {
  deliverRelay,
  deliverRelayCancellation,
  RELAY_COMMAND_LIMIT,
  relayCancelKey,
  relayCommandBytes,
} from "./companion-relay.ts";
import { CommandOutcomeUnknownError, createHostClient, type HostClient, HostRequestError } from "./host-client.ts";

const MiB = 1024 * 1024;
const file = { name: 'notes "📁".txt', mime: "text/plain", sizeBytes: 768 * 1024, sha256: "f".repeat(64) };
const delegation = CompanionDelegation.parse({
  delegationId: "d1",
  coordinationId: null,
  fromCompanion: { hostId: "A", dataEpoch: "a", companionId: "p1" },
  toCompanion: { hostId: "B", dataEpoch: "b", companionId: "p2" },
  transportMode: "client_relay",
  title: "title",
  brief: "analyse",
  matterId: null,
  status: "pending_delivery",
  attachments: [file],
  createdAt: 1,
  updatedAt: 2,
  endedAt: null,
});
const options = { current: () => true, signal: new AbortController().signal };

it("fails closed if the receiver downgrades before publication and keeps nonempty inline commands compatible", async () => {
  const upload = "00000000-0000-4000-8000-000000000000";
  const empty = { ...file, name: "empty.txt", sizeBytes: 0, contentBase64: "" };
  const inline = { ...file, sizeBytes: 1, contentBase64: "eA==" };
  const requests: unknown[] = [];
  const client = createHostClient({
    baseUrl: "http://host",
    fetch: async (_url, init) => {
      const envelope = JSON.parse(String(init?.body));
      requests.push(envelope);
      // The old route applies the command discriminated union directly.
      if (!Command.safeParse(envelope).success)
        return Response.json({ error: { code: "invalid_command", message: "Unsupported command" } }, { status: 400 });
      return Response.json({ commandId: envelope.commandId, status: "accepted", result: null, error: null, at: 1 });
    },
  });
  const result = { delegationId: "d1", version: 3, status: "completed" as const };
  for (const body of [
    { ...result, resultArtifacts: [file], relayUploadId: upload },
    { ...result, resultArtifacts: [empty] },
    { ...result, resultArtifacts: [inline, empty] },
  ]) {
    await expect(client.command("companion.delegate.relayDeliverResult", body, "test-command")).rejects.toMatchObject({
      status: 400,
    });
    expect(parseHttpCommand(requests.at(-1))).toMatchObject({
      success: true,
      data: { type: "companion.delegate.relayDeliverResult", commandId: "test-command", ...body },
    });
  }
  await expect(
    client.command("companion.delegate.relayAccept", { delegation, relayUploadId: upload }, "test-accept"),
  ).rejects.toMatchObject({ status: 400 });
  expect(parseHttpCommand(requests.at(-1))).toMatchObject({
    success: true,
    data: { type: "companion.delegate.relayAccept", relayUploadId: upload },
  });
  await expect(
    client.command("companion.delegate.relayDeliverResult", { ...result, resultArtifacts: [inline] }, "test-inline"),
  ).resolves.toMatchObject({ status: "accepted" });
  expect(requests).toHaveLength(5);
});

it("counts final escaped UTF-8 and base64 padding on both sides of the command limit", () => {
  const header = { commandId: "d1", name: file.name, contentBase64: "", brief: "" };
  for (const n of [-1, 0, 1]) {
    const size = MiB + n;
    const command = { ...header, brief: "a".repeat(size - relayCommandBytes(header, [1, 2, 3, 4])) };
    expect(relayCommandBytes(command, [1, 2, 3, 4])).toBe(size);
    expect(new TextEncoder().encode(JSON.stringify({ ...command, contentBase64: "YQ==YWI=YWJjYWJjZA==" })).length).toBe(
      size,
    );
    expect(relayCommandBytes(command, [1, 2, 3, 4]) > RELAY_COMMAND_LIMIT).toBe(n > 0);
  }
});
it("does not read or post oversized legacy attachments or aggregates", async () => {
  const command = vi.fn();
  const delegationAttachment = vi.fn();
  const sender = { companion: { delegationAttachment } } as unknown as HostClient;
  const receiver = { command } as unknown as HostClient;
  for (const attachments of [
    [file],
    [
      { ...file, sizeBytes: 390 * 1024 },
      { ...file, name: "second", sizeBytes: 390 * 1024 },
    ],
  ]) {
    await expect(
      deliverRelay({ ...options, sender, receiver, delegation: { ...delegation, attachments }, direction: "accept" }),
    ).rejects.toMatchObject({ issue: "oversize" });
  }
  expect(delegationAttachment).not.toHaveBeenCalled();
  expect(command).not.toHaveBeenCalled();
});
it.each(["accept", "result"] as const)(
  "resumes %s without resending committed commands when the final response is lost",
  async (direction) => {
    const op = { op: "capabilities", protocol: 1, chunkBytes: RELAY_CHUNK_BYTES, maxBytes: RELAY_UPLOAD_BYTES };
    const uploadId = "00000000-0000-4000-8000-000000000001";
    const reads: number[] = [];
    const relayTransfer = vi.fn(async (req: RelayTransferRequest) => {
      if (req.op === "capabilities") return op;
      if (req.op === "begin")
        return { op: "begin", uploadId, offsets: [RELAY_CHUNK_BYTES], expiresAt: Date.now() + 10000 };
      if (req.op === "read") {
        reads.push(req.offset);
        return { op: req.op, index: 0, offset: req.offset, sha256: file.sha256, contentBase64: "YQ==" };
      }
      if (req.op === "append") return { op: req.op, offset: req.offset + RELAY_CHUNK_BYTES };
      throw new Error("Unexpected frame");
    });
    const command = vi.fn(async (_type: string, input: Record<string, unknown>) => {
      expect(input.relayUploadId).toBe(uploadId);
      expect(JSON.stringify(input)).not.toContain("contentBase64");
      throw new Error("dropped response");
    });
    const getReceipt = vi.fn(async () => (command.mock.calls.length ? { status: "accepted" } : null));
    const sender = { companion: { relayTransfer } } as unknown as HostClient;
    const receiver = { command, getReceipt, companion: { relayTransfer } } as unknown as HostClient;
    const d =
      direction === "accept"
        ? delegation
        : {
            ...delegation,
            status: "completed" as const,
            version: 2,
            resultArtifacts: [{ ...file, immutableRelPath: "reports/1" }],
          };
    for (let i = 0; i < 2; i++) await deliverRelay({ ...options, sender, receiver, direction, delegation: d });
    expect(command).toHaveBeenCalledOnce();
    expect(getReceipt).toHaveBeenCalledTimes(4);
    expect(reads).toEqual([RELAY_CHUNK_BYTES, 2 * RELAY_CHUNK_BYTES]);
  },
);
it("keeps a small attachment inline on a legacy Host", async () => {
  const command = vi.fn(async () => ({ status: "accepted" }));
  const sender = { companion: { delegationAttachment: async () => new Blob(["abc"]) } } as unknown as HostClient;
  await deliverRelay({
    ...options,
    sender,
    receiver: { command } as unknown as HostClient,
    direction: "accept",
    delegation: { ...delegation, attachments: [{ ...file, sizeBytes: 3 }] },
  });
  expect(command).toHaveBeenCalledWith(
    "companion.delegate.relayAccept",
    expect.objectContaining({ attachments: [expect.objectContaining({ contentBase64: "YWJj" })] }),
    "relay-accept-d1",
  );
});

it("does not reissue an accepted inline command under a new upload ID", async () => {
  const command = vi.fn();
  const relayTransfer = vi.fn();
  const legacy = `relay-accept-${delegation.delegationId}`;
  const getReceipt = vi.fn(async (id: string) => (id === legacy ? { status: "accepted" } : null));
  const receiver = { command, getReceipt, companion: { relayTransfer } } as unknown as HostClient;
  await deliverRelay({ ...options, sender: receiver, receiver, delegation, direction: "accept" });
  expect(getReceipt).toHaveBeenLastCalledWith(legacy, options.signal);
  expect(relayTransfer).not.toHaveBeenCalled();
  expect(command).not.toHaveBeenCalled();
});

const capabilities = { op: "capabilities", protocol: 1, chunkBytes: RELAY_CHUNK_BYTES, maxBytes: RELAY_UPLOAD_BYTES };
const resumedId = "00000000-0000-4000-8000-000000000002";
const disabled = () => new HostRequestError(404, "not_found", "Delegation transfer unavailable or inconsistent");

it.each([
  ["accept", "sender"],
  ["result", "sender"],
  ["accept", "receiver"],
  ["result", "receiver"],
  ["accept", "both"],
  ["result", "both"],
] as const)(
  "resumes %s from the confirmed offset after losing an acknowledgement and disabling uploads on %s",
  async (direction, draining) => {
    const d =
      direction === "accept"
        ? delegation
        : {
            ...delegation,
            status: "completed" as const,
            version: 3,
            resultArtifacts: [{ ...file, immutableRelPath: "reports/2" }],
          };
    let enabled = true;
    let offset = 0;
    const reads: number[] = [];
    const begins: RelayTransferRequest[] = [];
    const source = vi.fn(async (req: RelayTransferRequest) => {
      if (req.op === "capabilities") {
        if (!enabled && draining !== "receiver") throw disabled();
        return capabilities;
      }
      if (req.op !== "read") throw new Error("Unexpected source operation");
      reads.push(req.offset);
      return { ...req, sha256: file.sha256, contentBase64: "YQ==" };
    });
    const target = vi.fn(async (req: RelayTransferRequest) => {
      if (req.op === "capabilities") {
        if (!enabled && draining !== "sender") throw disabled();
        return capabilities;
      }
      if (req.op === "begin" || req.op === "resume") {
        begins.push(req);
        if (req.op === "resume" && !offset) throw disabled();
        return { op: req.op, uploadId: resumedId, offsets: [offset], expiresAt: 10000 };
      }
      if (req.op !== "append") throw new Error("Unexpected target operation");
      expect(req.uploadId).toBe(resumedId);
      expect(req.offset).toBe(offset);
      offset += RELAY_CHUNK_BYTES;
      if (enabled) throw new Error("lost acknowledgement");
      return { op: "append", offset };
    });
    const command = vi.fn(async () => ({ status: "accepted" }));
    const sender = { companion: { relayTransfer: source } } as unknown as HostClient;
    const receiver = { companion: { relayTransfer: target }, command } as unknown as HostClient;
    const run = () => deliverRelay({ ...options, sender, receiver, direction, delegation: d });
    await expect(run()).rejects.toThrow("lost acknowledgement");
    expect(command).not.toHaveBeenCalled();
    enabled = false;
    await run();
    expect(begins).toHaveLength(2);
    expect(begins[1]).toEqual({ ...begins[0], op: "resume" });
    expect(reads).toEqual([0, RELAY_CHUNK_BYTES, 2 * RELAY_CHUNK_BYTES]);
    expect(target.mock.calls.map(([req]) => req.op)).toEqual([
      "capabilities",
      "begin",
      "append",
      "capabilities",
      "resume",
      "append",
      "append",
    ]);
    expect(command).toHaveBeenCalledOnce();
    expect(command).toHaveBeenCalledWith(
      direction === "accept" ? "companion.delegate.relayAccept" : "companion.delegate.relayDeliverResult",
      expect.objectContaining({ relayUploadId: resumedId }),
      expect.stringContaining("-upload-v1-"),
    );
  },
);

it.each([
  ["disabled", disabled(), "oversize", ["capabilities", "resume"]],
  ["legacy", new HostRequestError(404, "http_error", "Unknown route"), "oversize", ["capabilities"]],
  ["unsupported", new HostRequestError(501, "not_implemented", "Unsupported"), "oversize", ["capabilities"]],
  ["revoked", new HostRequestError(403, "forbidden", "Revoked"), "rejected", ["capabilities"]],
] as const)("stops on a %s receiver without sending file bytes or a command", async (_, error, issue, expected) => {
  const source = vi.fn(async () => capabilities);
  const target = vi.fn(async (_req: RelayTransferRequest) => {
    throw error;
  });
  const command = vi.fn();
  const sender = { companion: { relayTransfer: source } } as unknown as HostClient;
  const receiver = { companion: { relayTransfer: target }, command } as unknown as HostClient;
  await expect(deliverRelay({ ...options, sender, receiver, direction: "accept", delegation })).rejects.toMatchObject({
    issue,
  });
  expect(source).toHaveBeenCalledOnce();
  expect(source).toHaveBeenCalledWith({ op: "capabilities" }, options.signal);
  expect(target.mock.calls.map(([req]) => req.op)).toEqual(expected);
  expect(command).not.toHaveBeenCalled();
});

it("scopes early cancellations by authority only when the receiver advertises support", async () => {
  const d = { ...delegation, cancelRequested: true };
  const key = await relayCancelKey(d, "device-a");
  const legacy = `relay-cancel-${d.delegationId}`;
  const command = vi.fn(async (_type: string, _input: unknown, id: string) =>
    id === legacy ? { status: "rejected", error: { code: "command_conflict" } } : { status: "accepted" },
  );
  let other = false;
  const receiver = {
    getReceipt: async (id: string) => (other && id === legacy ? { status: "accepted" } : null),
    companion: { relayTransfer: async () => ({ ...capabilities, scopedCancellation: true }) },
    command,
  } as unknown as HostClient;
  const send = () =>
    deliverRelayCancellation({
      receiver,
      delegation: d,
      commandId: key,
      current: options.current,
      localOperator: true,
    });
  expect(await send()).toBe("accepted");
  other = true;
  expect(await send()).toBe("accepted");
  expect(command.mock.calls.map(([type, , id]) => [type, id])).toEqual([
    ["companion.delegate.cancel", key],
    ["companion.delegate.cancel", legacy],
    ["companion.delegate.cancel", key],
  ]);
});

it("recovers a conflicting legacy cancel only for a matching active target and a stable authorization", async () => {
  const d = { ...delegation, cancelRequested: true, status: "cancelled" as const };
  const legacy = `relay-cancel-${d.delegationId}`;
  const key = await relayCancelKey(d, "browser:session-one");
  expect(key).toBe(await relayCancelKey({ ...d, updatedAt: 10 }, "browser:session-one"));
  expect(key).not.toContain("session-one");
  expect(key).not.toBe(await relayCancelKey(d, "browser:session-two"));
  expect(key).not.toBe(
    await relayCancelKey({ ...d, toCompanion: { ...d.toCompanion, dataEpoch: "new" } }, "browser:session-one"),
  );
  const active = { ...delegation, status: "needs_input" as const };
  const command = vi.fn(async (_type: string, _input: unknown, id: string) =>
    id === legacy ? { status: "rejected", error: { code: "command_conflict" } } : { status: "accepted" },
  );
  const delegations = vi.fn(async () => [active]);
  const receiver = {
    companion: {
      delegations,
      relayTransfer: async () => {
        throw disabled();
      },
    },
    getReceipt: async () => null,
    command,
  } as unknown as HostClient;
  const run = () => deliverRelayCancellation({ receiver, delegation: d, commandId: key, current: options.current });
  delegations
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([{ ...active, toCompanion: { ...d.toCompanion, dataEpoch: "old" } }]);
  expect(await run()).toBe("waiting");
  await expect(run()).rejects.toMatchObject({ issue: "rejected" });
  expect(await run()).toBe("accepted");
  expect(command.mock.calls.map(([type, , id]) => [type, id])).toEqual([
    ["companion.delegate.cancel", legacy],
    ["companion.delegate.cancel", legacy],
    ["companion.delegate.cancel", legacy],
    ["companion.delegate.relayAccept", key],
  ]);
});

it.each(["accepted", "outcome_unknown", "forbidden"] as const)(
  "honors a prior %s cancellation receipt without submitting a second command",
  async (outcome) => {
    const d = { ...delegation, cancelRequested: true };
    const active = { ...delegation, status: "running" as const };
    const key = await relayCancelKey(d, "grant");
    const command = vi.fn();
    for (const receiptId of [key, `relay-cancel-${d.delegationId}`]) {
      const receipt =
        outcome === "accepted" ? { status: "accepted" } : { status: "rejected", error: { code: outcome } };
      const receiver = {
        getReceipt: async (id: string) => {
          if (id === receiptId) return { ...receipt, commandId: id };
          throw new HostRequestError(404, "http_error", "Missing route");
        },
        companion: { relayTransfer: async () => capabilities },
        command,
      } as unknown as HostClient;
      const result = deliverRelayCancellation({
        ...options,
        receiver,
        delegation: d,
        observed: active,
        commandId: key,
      });
      if (outcome === "accepted") await expect(result).resolves.toBe("accepted");
      else await expect(result).rejects.toMatchObject({ issue: outcome === "forbidden" ? "rejected" : "unknown" });
    }
    expect(command).not.toHaveBeenCalled();
  },
);

it.each(["scoped", "legacy", "active"] as const)(
  "recovers a lost %s cancellation response using only the original command ID",
  async (route) => {
    const d = { ...delegation, cancelRequested: true };
    const key = await relayCancelKey(d, "grant");
    const legacy = `relay-cancel-${d.delegationId}`;
    const id = route === "legacy" ? legacy : key;
    const command = vi.fn(async (_type: string, _input: unknown, commandId: string) => {
      throw new CommandOutcomeUnknownError(commandId, null);
    });
    const getReceipt = vi.fn(async (commandId: string) =>
      command.mock.calls.length && commandId === id ? { commandId, status: "accepted" } : null,
    );
    const receiver = {
      command,
      getReceipt,
      companion: { relayTransfer: async () => ({ ...capabilities, scopedCancellation: route === "scoped" }) },
    } as unknown as HostClient;
    const observed = route === "active" ? { ...delegation, status: "running" as const } : undefined;
    await expect(
      deliverRelayCancellation({ ...options, receiver, delegation: d, observed, commandId: key }),
    ).resolves.toBe("accepted");
    expect(command).toHaveBeenCalledOnce();
    expect(command.mock.calls[0]?.[2]).toBe(id);
    expect(getReceipt.mock.calls.map(([read]) => read)).toEqual([key, legacy, id]);
    expect(getReceipt).toHaveBeenLastCalledWith(id, options.signal);
  },
);

it("keeps a lost cancellation unknown on a changed grant, missing receipt or wrong receipt ID without writing", async () => {
  const d = { ...delegation, cancelRequested: true };
  const key = await relayCancelKey(d, "grant");
  const command = vi.fn();
  const getReceipt = vi
    .fn()
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ commandId: "other", status: "accepted" });
  const receiver = { getReceipt, command } as unknown as HostClient;
  const recovery = { scope: key, id: key };
  for (const commandId of [await relayCancelKey(d, "another"), key, key]) {
    await expect(
      deliverRelayCancellation({ ...options, delegation: d, receiver, commandId, recovery }),
    ).rejects.toMatchObject({ issue: "unknown", cancellation: recovery });
  }
  expect(getReceipt.mock.calls.map(([id]) => id)).toEqual([key, key]);
  expect(command).not.toHaveBeenCalled();
});

it("rejects an oversized active cancellation before sending its relay envelope", async () => {
  const d = { ...delegation, cancelRequested: true, resultSummary: "x".repeat(MiB) };
  const observed = { ...delegation, status: "running" as const };
  const command = vi.fn();
  const receiver = { command, companion: { relayTransfer: async () => capabilities } } as unknown as HostClient;
  const commandId = await relayCancelKey(d, "grant");
  const result = deliverRelayCancellation({ ...options, receiver, delegation: d, observed, commandId });
  await expect(result).rejects.toMatchObject({ issue: "oversize" });
  expect(command).not.toHaveBeenCalled();
});

it("keeps a lost operator cancellation unknown when the legacy receipt could belong to another grant", async () => {
  const d = { ...delegation, cancelRequested: true };
  const commandId = await relayCancelKey(d, "local-operator");
  const command = vi.fn(async () => {
    throw new CommandOutcomeUnknownError("relay-cancel-d1", null);
  });
  const getReceipt = async (id: string) => (id === "relay-cancel-d1" ? { status: "accepted" } : null);
  const receiver = { command, getReceipt } as unknown as HostClient;
  const result = deliverRelayCancellation({ ...options, receiver, delegation: d, commandId, localOperator: true });
  await expect(result).rejects.toMatchObject({ issue: "unknown" });
  expect(command).toHaveBeenCalledOnce();
});

it("does not compensate a legacy cancellation after authorization is revoked during lookup", async () => {
  const d = { ...delegation, cancelRequested: true };
  const command = vi.fn(async () => ({ status: "rejected", error: { code: "command_conflict" } }));
  const controller = new AbortController();
  const delegations = vi.fn(async () => {
    controller.abort();
    return [{ ...delegation, status: "running" }];
  });
  const companion = { relayTransfer: async () => capabilities, delegations };
  const receiver = { command, companion } as unknown as HostClient;
  const commandId = await relayCancelKey(d, "grant");
  const signal = controller.signal;
  const result = deliverRelayCancellation({ ...options, receiver, delegation: d, commandId, signal });
  await expect(result).rejects.toMatchObject({ name: "AbortError" });
  expect(delegations).toHaveBeenCalledWith(d.toCompanion.companionId, signal);
  expect(command).toHaveBeenCalledOnce();
});

it.each(["accept", "result"] as const)(
  "resumes a shared %s upload at a verified later offset and recovers the other window's commit",
  async (direction) => {
    const sizeBytes = file.sizeBytes + 7;
    const shared = { ...file, sizeBytes };
    const d =
      direction === "accept"
        ? { ...delegation, attachments: [shared] }
        : {
            ...delegation,
            status: "completed" as const,
            version: 3,
            resultArtifacts: [{ ...shared, immutableRelPath: "reports/shared" }],
          };
    let offset = 0;
    let committed: string | undefined;
    const command = vi.fn(async (_type: string, _input: unknown, id: string) => {
      if (offset !== sizeBytes) throw new Error("Incomplete upload");
      committed = id;
      return { status: "accepted" };
    });
    const getReceipt = vi.fn(async (id: string) => (id === committed ? { status: "accepted" } : null));
    const target = vi.fn(async (frame: RelayTransferRequest) => {
      if (frame.op === "capabilities") return capabilities;
      if (committed) throw disabled();
      if (frame.op === "begin" || frame.op === "resume")
        return { op: frame.op, uploadId: resumedId, offsets: [offset], expiresAt: 10000 };
      if (frame.op !== "append" || frame.uploadId !== resumedId) throw new Error("Unexpected frame");
      offset = Math.max(offset, Math.min(frame.offset + RELAY_CHUNK_BYTES, sizeBytes));
      return { op: "append", offset };
    });
    const receiver = { command, getReceipt, companion: { relayTransfer: target } } as unknown as HostClient;
    const slowReads: number[] = [];
    let resumeSlow!: () => void;
    const twoBlocks = new Promise<void>((resolve) => {
      resumeSlow = resolve;
    });
    const run = (slowWindow: boolean): Promise<void> => {
      const source = async (frame: RelayTransferRequest) => {
        if (frame.op === "capabilities") return capabilities;
        if (frame.op !== "read") throw new Error("Unexpected frame");
        if (slowWindow) {
          slowReads.push(frame.offset);
          if (frame.offset === 0) await twoBlocks;
        } else if (frame.offset === 2 * RELAY_CHUNK_BYTES) {
          resumeSlow();
          await slow;
        }
        return { op: "read", index: 0, offset: frame.offset, sha256: file.sha256, contentBase64: "YQ==" };
      };
      const sender = { companion: { relayTransfer: source } } as unknown as HostClient;
      return deliverRelay({ ...options, sender, receiver, direction, delegation: d });
    };
    const slow = run(true);
    await Promise.all([slow, run(false)]);
    await run(false);
    expect(slowReads).toEqual([0, 2 * RELAY_CHUNK_BYTES, 3 * RELAY_CHUNK_BYTES]);
    expect(target.mock.calls.filter(([req]) => req.op === "resume")).toHaveLength(1);
    expect(target.mock.calls.some(([req]) => req.op === "cancel")).toBe(false);
    expect(command).toHaveBeenCalledOnce();
  },
);

it.each([
  ["stale", 0, 0],
  ["partial", 1, 0],
  ["misaligned", RELAY_CHUNK_BYTES + 1, 0],
  ["overshoot", file.sizeBytes + 1, 0],
  ["non-integer", RELAY_CHUNK_BYTES + 0.5, 0],
  ["not a number", Number.NaN, 0],
  ["unconfirmed jump", file.sizeBytes, RELAY_CHUNK_BYTES],
  ["invalid resumed offset", 2 * RELAY_CHUNK_BYTES, file.sizeBytes - 1],
  ["changed upload", file.sizeBytes, file.sizeBytes],
] as const)("rejects %s without publishing or cancelling shared progress", async (reason, ack, resumed) => {
  const transfer = vi.fn(async (frame: RelayTransferRequest) => {
    if (frame.op === "capabilities") return capabilities;
    if (frame.op === "begin") return { op: frame.op, uploadId: resumedId, offsets: [0], expiresAt: 10000 };
    if (frame.op === "read") return { ...frame, sha256: file.sha256, contentBase64: "YQ==" };
    if (frame.op === "append") return { op: frame.op, offset: ack };
    if (frame.op === "resume")
      return {
        op: frame.op,
        uploadId: reason === "changed upload" ? "00000000-0000-4000-8000-000000000003" : resumedId,
        offsets: [resumed],
        expiresAt: 10000,
      };
    throw new Error("Unexpected frame");
  });
  const command = vi.fn();
  const client = { companion: { relayTransfer: transfer }, command } as unknown as HostClient;
  await expect(
    deliverRelay({ ...options, sender: client, receiver: client, delegation, direction: "accept" }),
  ).rejects.toMatchObject({ issue: "rejected" });
  expect(transfer.mock.calls.filter(([f]) => f.op === "read")).toHaveLength(1);
  expect(transfer.mock.calls.some(([f]) => f.op === "cancel")).toBe(false);
  expect(command).not.toHaveBeenCalled();
});

it("cancels a staged relay result when access is revoked while reading the second artifact", async () => {
  const d = {
    ...delegation,
    status: "completed" as const,
    resultArtifacts: ["one", "two"].map((name) => ({ ...file, name, immutableRelPath: `reports/${name}` })),
  };
  const source = vi.fn(async (frame: RelayTransferRequest) => {
    if (frame.op === "capabilities") return capabilities;
    if (frame.op !== "read") throw new Error("Unexpected source operation");
    if (frame.index === 1) throw new HostRequestError(403, "forbidden", "Revoked");
    return { ...frame, sha256: file.sha256, contentBase64: "YQ==" };
  });
  const transfer = vi.fn(async (frame: RelayTransferRequest) => {
    if (frame.op === "capabilities") return capabilities;
    if (frame.op === "begin")
      return { op: "begin", uploadId: resumedId, offsets: [file.sizeBytes - RELAY_CHUNK_BYTES, 0], expiresAt: 10000 };
    if (frame.op === "append") return { op: "append", offset: file.sizeBytes };
    if (frame.op === "cancel") return { op: "cancel" };
    throw new Error("Unexpected transfer");
  });
  const command = vi.fn();
  const sender = { companion: { relayTransfer: source } } as unknown as HostClient;
  const receiver = { command, companion: { relayTransfer: transfer } } as unknown as HostClient;
  const result = deliverRelay({ ...options, sender, receiver, direction: "result", delegation: d });
  await expect(result).rejects.toMatchObject({ issue: "rejected" });
  expect(transfer.mock.calls.map(([req]) => req.op)).toEqual(["capabilities", "begin", "append", "cancel"]);
  expect(transfer.mock.calls.at(-1)?.[0]).toEqual({ op: "cancel", uploadId: resumedId });
  expect(command).not.toHaveBeenCalled();
});

it.each(["rejected", "unknown"] as const)(
  "cancels only confirmed rejected uploads after a lost response (%s)",
  async (issue) => {
    const transfer = vi.fn(async (frame: RelayTransferRequest) => {
      if (frame.op === "capabilities") return capabilities;
      if (frame.op === "begin")
        return { op: "begin", uploadId: resumedId, offsets: [file.sizeBytes], expiresAt: 10000 };
      if (frame.op === "cancel") return { op: "cancel" };
      throw new Error("Unexpected transfer");
    });
    const command = vi.fn(async (_type: string, _input: unknown, id: string) => {
      throw new CommandOutcomeUnknownError(id, null);
    });
    const getReceipt = vi.fn(async () =>
      command.mock.calls.length
        ? { status: "rejected", error: { code: issue === "unknown" ? "outcome_unknown" : "forbidden" } }
        : null,
    );
    const client = { companion: { relayTransfer: transfer }, getReceipt, command } as unknown as HostClient;
    await expect(
      deliverRelay({ ...options, sender: client, receiver: client, direction: "accept", delegation }),
    ).rejects.toMatchObject({ issue });
    expect(command).toHaveBeenCalledOnce();
    expect(getReceipt).toHaveBeenCalledTimes(3);
    expect(transfer.mock.calls.filter(([r]) => r.op === "cancel")).toHaveLength(issue === "unknown" ? 0 : 1);
  },
);
