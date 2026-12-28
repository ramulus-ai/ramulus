import {
  type CommandInput,
  type CompanionDelegation,
  httpCommandEnvelope,
  RELAY_CHUNK_BYTES,
  type Receipt,
  type RelayTransferRequest,
  type RelayTransferResponse,
  RelayUploadManifest,
} from "@ramulus/core";
import { CommandOutcomeUnknownError, type HostClient, HostRequestError } from "./host-client.ts";

export const RELAY_COMMAND_LIMIT = 1024 * 1024;
type Direction = "accept" | "result";
export type RelayIssue = "oversize" | "rejected" | "unknown" | "interrupted";
export class RelayDeliveryError extends Error {
  readonly issue: RelayIssue;
  readonly cancellation?: { scope: string; id: string };
  constructor(issue: RelayIssue, cancellation?: { scope: string; id: string }) {
    super(issue);
    this.issue = issue;
    if (cancellation) this.cancellation = cancellation;
  }

  static rethrowRequest(err: unknown): never {
    if (permanent(err))
      throw new RelayDeliveryError(err instanceof HostRequestError && err.status === 413 ? "oversize" : "rejected");
    throw err;
  }
}

function base64(bytes: Uint8Array) {
  let value = "";
  for (let i = 0; i < bytes.length; i += 0x8000) value += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(value);
}

export function relayCommandBytes(command: unknown, sizes: readonly number[] = []) {
  let bytes = new TextEncoder().encode(JSON.stringify(command)).byteLength;
  for (const size of sizes) {
    if (!Number.isSafeInteger(size) || size < 0) return Infinity;
    bytes += 4 * Math.ceil(size / 3);
  }
  return bytes;
}

function commandInput(d: CompanionDelegation, direction: Direction, contents: string[], uploadId?: string) {
  const common = uploadId ? { relayUploadId: uploadId } : {};
  if (direction === "accept") {
    const attachments =
      d.cancelRequested || uploadId
        ? []
        : d.attachments.map(({ name, mime, sizeBytes, sha256 }, index) => ({
            name,
            mime,
            sizeBytes,
            sha256,
            contentBase64: contents[index] ?? "",
          }));
    return {
      type: "companion.delegate.relayAccept" as const,
      input: {
        delegation: d,
        ...common,
        ...(attachments.length ? { attachments } : {}),
      } satisfies CommandInput<"companion.delegate.relayAccept">,
    };
  }
  const resultArtifacts = d.resultArtifacts.map(({ name, mime, sizeBytes, sha256, immutableRelPath }, index) => ({
    name,
    mime,
    sizeBytes,
    sha256,
    immutableRelPath,
    ...(!uploadId ? { contentBase64: contents[index] ?? "" } : {}),
  }));
  return {
    type: "companion.delegate.relayDeliverResult" as const,
    input: {
      delegationId: d.delegationId,
      version: d.version,
      status: d.status as "completed" | "failed" | "needs_input" | "cancelled",
      resultSummary: d.resultSummary,
      needsInputPrompt: d.needsInputPrompt,
      ...common,
      ...(resultArtifacts.length ? { resultArtifacts } : {}),
    } satisfies CommandInput<"companion.delegate.relayDeliverResult">,
  };
}

async function relaySupport(client: HostClient, signal?: AbortSignal) {
  if (!client.companion?.relayTransfer) return "legacy";
  try {
    const reply = await client.companion.relayTransfer({ op: "capabilities" }, signal);
    if (reply.op !== "capabilities") throw new RelayDeliveryError("rejected");
    return reply.scopedCancellation ? "scoped" : "enabled";
  } catch (err) {
    // A draining Host still serves authorized reads and existing sessions.
    if (err instanceof HostRequestError && err.status === 404 && err.code === "not_found") return "draining";
    if (err instanceof HostRequestError && [404, 405, 501].includes(err.status)) return "legacy";
    throw err;
  }
}

export async function relayCancelKey(d: CompanionDelegation, authorityId: string) {
  const { fromCompanion: from, toCompanion: to } = d;
  const scope = JSON.stringify([
    from.hostId,
    from.dataEpoch,
    from.companionId,
    to.hostId,
    to.dataEpoch,
    to.companionId,
    d.delegationId,
    authorityId,
  ]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(scope));
  return `relay-cancel-v2-${Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

export async function deliverRelayCancellation({
  receiver,
  delegation: d,
  observed,
  commandId,
  signal,
  current,
  localOperator,
  recovery,
  onDispatch,
}: Pick<Delivery, "receiver" | "delegation" | "current"> & {
  signal?: AbortSignal;
  observed?: CompanionDelegation | undefined;
  commandId: string;
  localOperator?: boolean;
  recovery?: { scope: string; id: string } | undefined;
  onDispatch?: (target: { scope: string; id: string }) => void;
}): Promise<"accepted" | "waiting"> {
  function check() {
    signal?.throwIfAborted();
    if (!current()) throw new DOMException("Delivery scope changed", "AbortError");
  }
  function confirmed(receipt: Receipt) {
    if (receipt.error?.code === "outcome_unknown") throw unknown(receipt.commandId);
    if (receipt.status !== "accepted") throw new RelayDeliveryError("rejected");
    return "accepted" as const;
  }
  check();
  const { delegationId, toCompanion, fromCompanion } = d;
  const matches = (row: CompanionDelegation) =>
    row.delegationId === delegationId &&
    row.transportMode === "client_relay" &&
    row.fromCompanion.hostId === fromCompanion.hostId &&
    row.fromCompanion.dataEpoch === fromCompanion.dataEpoch &&
    row.fromCompanion.companionId === fromCompanion.companionId &&
    row.toCompanion.hostId === toCompanion.hostId &&
    row.toCompanion.dataEpoch === toCompanion.dataEpoch &&
    row.toCompanion.companionId === toCompanion.companionId;
  const active = (row: CompanionDelegation) => row.status === "running" || row.status === "needs_input";
  if (!d.cancelRequested || (observed && !matches(observed))) throw new RelayDeliveryError("rejected");
  const legacy = `relay-cancel-${delegationId}`;
  function unknown(id: string) {
    return new RelayDeliveryError("unknown", localOperator && id === legacy ? undefined : { scope: commandId, id });
  }
  // A lost write is never permission to write again. Even for a legacy
  // command, verify both Companions, both data epochs and the original grant.
  if (recovery) {
    if (recovery.scope !== commandId || (recovery.id !== commandId && (recovery.id !== legacy || localOperator)))
      throw new RelayDeliveryError("unknown", recovery);
    const receipt = await receiver.getReceipt?.(recovery.id, signal).catch(() => null);
    check();
    if (!receipt || receipt.commandId !== recovery.id) throw new RelayDeliveryError("unknown", recovery);
    return confirmed(receipt);
  }
  const known = observed && active(observed);
  const lookup = async (id: string) => {
    const receipt = await receiver.getReceipt?.(id, signal).catch((err) => {
      if (err instanceof HostRequestError && err.status === 404) return null;
      throw err;
    });
    if (receipt?.commandId && receipt.commandId !== id) throw unknown(id);
    return receipt;
  };
  // An unsupported route or a failed capability probe cannot invalidate a known receipt.
  const [existing, previous, support] = await Promise.allSettled([
    lookup(commandId),
    lookup(legacy),
    relaySupport(receiver, signal),
  ]);
  check();
  if (existing.status === "rejected") return RelayDeliveryError.rethrowRequest(existing.reason);
  if (existing.value) return confirmed(existing.value);
  // Local operators can inspect other grants' receipts. Let the Host match the original
  // payload and authority before treating such a receipt as this operator's outcome.
  if (previous.status === "rejected") return RelayDeliveryError.rethrowRequest(previous.reason);
  if (previous.value && !localOperator) return confirmed(previous.value);
  if (support.status === "rejected") return RelayDeliveryError.rethrowRequest(support.reason);

  async function send<T extends "companion.delegate.cancel" | "companion.delegate.relayAccept">(
    type: T,
    input: CommandInput<T>,
    id: string,
  ) {
    check();
    if (relayCommandBytes(httpCommandEnvelope(type, input, id)) > RELAY_COMMAND_LIMIT)
      throw new RelayDeliveryError("oversize");
    // A disconnect can happen before the write or its first receipt probe
    // settles. Record the exact destination before calling the transport.
    onDispatch?.({ scope: commandId, id });
    try {
      const receipt = await receiver.command(type, input, id);
      if (receipt.error?.code !== "outcome_unknown") return receipt;
    } catch (err) {
      if (err instanceof HostRequestError && (permanent(err) || err.status === 429))
        RelayDeliveryError.rethrowRequest(err);
    }
    // The write may have reached the Host. Reconcile this exact ID without
    // replaying it or mistaking another grant's legacy receipt for ours.
    check();
    if (localOperator && id === legacy) throw new RelayDeliveryError("unknown");
    const receipt = await receiver.getReceipt?.(id, signal).catch(() => null);
    check();
    if (!receipt || receipt.commandId !== id) throw unknown(id);
    return receipt;
  }

  // Only use a scoped cancel after the receiver advertises owner checks.
  // Older receivers route arbitrary IDs to ordinary local cancellation.
  const cancel = (id: string) =>
    send("companion.delegate.cancel", { companionId: toCompanion.companionId, delegationId }, id);
  if (support.value === "scoped" && !previous.value) return confirmed(await cancel(commandId));
  if (!known || previous.value || support.value === "legacy") {
    const prior = await cancel(legacy);
    if (prior.error?.code !== "command_conflict" || support.value === "legacy") return confirmed(prior);
    if (support.value === "scoped") return confirmed(await cancel(commandId));
    if (!known) {
      check();
      const list = await receiver.companion
        ?.delegations(toCompanion.companionId, signal)
        .catch(RelayDeliveryError.rethrowRequest);
      check();
      const target = list?.find((row) => row.delegationId === delegationId);
      if (!target) return "waiting";
      if (!matches(target) || !active(target)) throw new RelayDeliveryError("rejected");
    }
  }

  // relayAccept with cancelRequested rechecks both Companion identities and the original
  // receipt owner before stopping an active turn. No attachment bytes are needed.
  return confirmed(await send("companion.delegate.relayAccept", { delegation: d }, commandId));
}

interface Delivery {
  sender: HostClient;
  receiver: HostClient;
  delegation: CompanionDelegation;
  direction: Direction;
  current: () => boolean;
  signal: AbortSignal;
}

function permanent(e: unknown) {
  return e instanceof HostRequestError && [400, 401, 403, 404, 409, 413, 422, 501].includes(e.status);
}

function validOffset(offset: number | undefined, size: number, minimum: number): offset is number {
  return (
    offset !== undefined &&
    Number.isSafeInteger(offset) &&
    offset >= minimum &&
    offset <= size &&
    (offset === size || offset % RELAY_CHUNK_BYTES === 0)
  );
}

function confirmedOffsets(manifest: RelayUploadManifest, offsets: number[], previous?: number[]) {
  if (
    offsets.length !== manifest.files.length ||
    manifest.files.some((file, i) => !validOffset(offsets[i], file.sizeBytes, previous?.[i] ?? 0))
  )
    throw new RelayDeliveryError("rejected");
  return offsets.slice();
}

export async function deliverRelay({ sender, receiver, delegation: d, direction, current, signal }: Delivery) {
  const files = direction === "result" ? d.resultArtifacts : d.cancelRequested ? [] : d.attachments;
  const legacy =
    direction === "accept" ? `relay-accept-${d.delegationId}` : `relay-result-${d.delegationId}-${d.version}`;
  const initial = commandInput(d, direction, []);
  const estimated = relayCommandBytes(
    httpCommandEnvelope(initial.type, initial.input, legacy),
    files.map((f) => f.sizeBytes),
  );
  const staged = estimated > RELAY_COMMAND_LIMIT;
  const commandId = staged ? `${legacy}-upload-v1-${d.version}` : legacy;
  let uploadId: string | undefined;
  let attempted = false;
  let sharedProgress = false;
  function check() {
    signal.throwIfAborted();
    if (!current()) throw new DOMException("Delivery scope changed", "AbortError");
  }
  async function send(client: HostClient, frame: RelayTransferRequest): Promise<RelayTransferResponse> {
    check();
    if (!client.companion?.relayTransfer) throw new RelayDeliveryError("oversize");
    const reply = await client.companion.relayTransfer(frame, signal);
    if (reply.op !== frame.op) throw new RelayDeliveryError("rejected");
    return reply;
  }
  async function begin(manifest: RelayUploadManifest) {
    check();
    const support = await Promise.all([relaySupport(sender, signal), relaySupport(receiver, signal)]);
    if (support.includes("legacy")) throw new RelayDeliveryError("oversize");
    const op = support.includes("draining") ? "resume" : "begin";
    try {
      return await send(receiver, { op, manifest });
    } catch (err) {
      if (op === "resume" && err instanceof HostRequestError && err.status === 400 && err.code === "invalid_input")
        throw new RelayDeliveryError("oversize");
      if (err instanceof HostRequestError && [404, 405, 501].includes(err.status))
        throw new RelayDeliveryError("oversize");
      throw err;
    }
  }
  try {
    check();
    const contents: string[] = [];
    if (staged) {
      const parsed = RelayUploadManifest.safeParse({ ...d, direction, files });
      const sample = commandInput(d, direction, [], "00000000-0000-4000-8000-000000000000");
      if (
        !parsed.success ||
        relayCommandBytes(httpCommandEnvelope(sample.type, sample.input, commandId)) > RELAY_COMMAND_LIMIT
      )
        throw new RelayDeliveryError("oversize");
      const existing = await receiver.getReceipt?.(commandId, signal);
      if (existing?.status === "accepted") return;
      if (existing?.error?.code === "outcome_unknown") throw new RelayDeliveryError("unknown");
      if (existing) throw new RelayDeliveryError("rejected");
      // An older client may already have sent the inline command and lost its response.
      // Do not submit a second envelope after an acknowledged business effect.
      const inline = await receiver.getReceipt?.(legacy, signal);
      if (inline?.status === "accepted") return;
      if (inline?.error?.code === "outcome_unknown") throw new RelayDeliveryError("unknown");
      const manifest = parsed.data;
      const session = await begin(manifest);
      if (session.op !== "begin" && session.op !== "resume") throw new RelayDeliveryError("rejected");
      let offsets = confirmedOffsets(manifest, session.offsets);
      uploadId = session.uploadId;
      for (const [index, file] of manifest.files.entries()) {
        for (;;) {
          const offset = offsets[index];
          if (offset === undefined) throw new RelayDeliveryError("rejected");
          if (offset === file.sizeBytes) break;
          const chunk = await send(sender, { op: "read", manifest, index, offset });
          if (chunk.op !== "read" || chunk.index !== index || chunk.offset !== offset)
            throw new RelayDeliveryError("rejected");
          const ack = await send(receiver, { ...chunk, op: "append", uploadId });
          const next = Math.min(file.sizeBytes, offset + RELAY_CHUNK_BYTES);
          if (ack.op !== "append" || !validOffset(ack.offset, file.sizeBytes, next))
            throw new RelayDeliveryError("rejected");
          offsets[index] = ack.offset;
          if (ack.offset > next) {
            sharedProgress = true;
            // A duplicate block acknowledges all durable bytes, including other windows' writes.
            // Confirm the jump against the same manifest and session before skipping any bytes.
            const resumed = await send(receiver, { op: "resume", manifest });
            if (resumed.op !== "resume" || resumed.uploadId !== uploadId) throw new RelayDeliveryError("rejected");
            offsets = confirmedOffsets(manifest, resumed.offsets, offsets);
          }
        }
      }
    } else {
      for (const file of files) {
        check();
        const api = sender.companion;
        if (!api) throw new RelayDeliveryError("rejected");
        const blob =
          direction === "accept"
            ? await api.delegationAttachment(d.fromCompanion.companionId, d.delegationId, file.name, signal)
            : await api.relayDelegationArtifact(d.delegationId, file.name, signal);
        if (blob.size !== file.sizeBytes) throw new RelayDeliveryError("rejected");
        contents.push(base64(new Uint8Array(await blob.arrayBuffer())));
      }
    }
    check();
    const cmd = commandInput(d, direction, contents, uploadId);
    if (relayCommandBytes(httpCommandEnvelope(cmd.type, cmd.input, commandId)) > RELAY_COMMAND_LIMIT)
      throw new RelayDeliveryError("oversize");
    attempted = true;
    const receipt = await receiver.command(cmd.type, cmd.input, commandId);
    if (receipt.error?.code === "outcome_unknown") throw new RelayDeliveryError("unknown");
    if (receipt.status !== "accepted") throw new RelayDeliveryError("rejected");
  } catch (cause) {
    let err = cause;
    if (err instanceof RelayDeliveryError && err.issue === "unknown") throw err;
    if (
      err instanceof CommandOutcomeUnknownError ||
      (attempted && !(err instanceof HostRequestError || err instanceof RelayDeliveryError))
    ) {
      check();
      const receipt = await receiver.getReceipt?.(commandId, signal).catch(() => null);
      if (receipt?.status === "accepted") return;
      if (!receipt || receipt.error?.code === "outcome_unknown") throw new RelayDeliveryError("unknown");
      err = new RelayDeliveryError("rejected");
    }
    // Another window can commit and retire the upload between our read and append or resume.
    if (uploadId && !attempted && err instanceof HostRequestError && (err.status === 404 || err.status === 409)) {
      check();
      const receipt = await receiver.getReceipt?.(commandId, signal);
      if (receipt?.status === "accepted") return;
      if (receipt?.error?.code === "outcome_unknown") throw new RelayDeliveryError("unknown");
      throw new RelayDeliveryError("rejected");
    }
    // A malformed progress reply cannot authorize destroying a possibly shared upload.
    if (
      uploadId &&
      (attempted || !sharedProgress) &&
      ((attempted && err instanceof RelayDeliveryError) || permanent(err) || (!signal.aborted && !current()))
    ) {
      await receiver.companion?.relayTransfer?.({ op: "cancel", uploadId }, AbortSignal.timeout(5000)).catch(() => {});
    }
    RelayDeliveryError.rethrowRequest(err);
  }
}
