import { Worker } from "node:worker_threads";
import { type Item, projectReadItem } from "@ramulus/core";
import { compactConversationPageFromSources, serializedItem } from "./conversation-page-core.ts";
import type { HostInstance } from "./host.ts";
import type { TurnsWindowOptions, TurnsWindowResult } from "./storage/turns-window.ts";

/** Preserve the live overlay and byte budget if a separate reader is unavailable. */
export function compactConversationPage(
  host: HostInstance,
  agentId: string,
  page: TurnsWindowResult,
  anchor: number,
  maxBytes: number,
  includePending: boolean,
) {
  const live = new Map(host.runtimeLiveItems(agentId).map((item) => [item.id, item]));
  return compactConversationPageFromSources(page, anchor, maxBytes, includePending, {
    *itemsForTurn(turnId) {
      for (const item of host.repo.iterateTurnItems(agentId, turnId)) {
        yield serializedItem(projectReadItem(live.get(item.id) ?? item, { compact: true }));
      }
    },
    *pendingItems() {
      for (const item of host.runtimeItemsForTurns(agentId, [], true)) yield serializedItem(item);
    },
  });
}

export interface CompactConversationWorkerPlan {
  agentId: string;
  scopedAgent: boolean;
  agentJson: string | null;
  agentSeq: number;
  currentSeq: number;
  window: TurnsWindowOptions | null;
  maxBytes: number | undefined;
}

export interface CompactConversationWorkerRequest extends CompactConversationWorkerPlan {
  id: number;
  dbPath: string;
  liveItems: Item[];
}

// Transfer the encoded bytes so the Host does not have to clone and encode a large string.
export type CompactConversationWorkerResult = { stale: true } | { stale: false; body: Uint8Array<ArrayBuffer> };

export interface CompactReaderClose {
  close: true;
  dbPath: string;
  id: number;
}

type ReaderDb = Pick<HostInstance["repo"]["db"], "name">;
const readerState = new WeakMap<ReaderDb, "active" | "closed">();

interface PendingRead {
  resolve: (result: CompactConversationWorkerResult | null) => void;
  reject: (error: unknown) => void;
}

let reader: Worker | null = null;
let requestId = 0;
const pending = new Map<number, PendingRead>();
const flights = new Map<string, Promise<CompactConversationWorkerResult>>();

function ensureCompactWorker(): Worker {
  if (reader) return reader;
  const url = new URL(
    import.meta.url.endsWith(".mjs") ? "./conversation-page-worker.mjs" : "./conversation-page-worker.ts",
    import.meta.url,
  );
  const worker = new Worker(url, { name: "host-conversation-compact" });
  const fail = (error: unknown) => {
    if (reader !== worker) return;
    reader = null;
    for (const read of pending.values()) read.reject(error);
    pending.clear();
  };
  worker.on("message", (message: { id: number; result?: CompactConversationWorkerResult | null; error?: string }) => {
    const read = pending.get(message.id);
    if (!read) return;
    pending.delete(message.id);
    if (pending.size === 0) worker.unref();
    if (message.result !== undefined) read.resolve(message.result);
    else read.reject(new Error(message.error ?? "Conversation compact worker failed"));
  });
  worker.on("error", fail);
  worker.on("exit", (code) => fail(new Error(`Conversation compact worker exited (${code})`)));
  // Installing a message listener refs the port, so unref after registration.
  worker.unref();
  reader = worker;
  return worker;
}

function post(worker: Worker, request: Omit<CompactConversationWorkerRequest, "id"> | Omit<CompactReaderClose, "id">) {
  const id = ++requestId;
  return new Promise<CompactConversationWorkerResult | null>((resolve, reject) => {
    pending.set(id, { resolve, reject });
    worker.ref();
    try {
      worker.postMessage({ ...request, id } satisfies CompactConversationWorkerRequest | CompactReaderClose);
    } catch (error) {
      pending.delete(id);
      if (pending.size === 0) worker.unref();
      reject(error);
    }
  });
}

async function requestRead(request: Omit<CompactConversationWorkerRequest, "id">) {
  const result = await post(ensureCompactWorker(), request);
  if (!result) throw new Error("Unexpected conversation reader close");
  return result;
}

// The shared worker processes messages in order. Drain reads for this Host and
// release its WAL handle before closing the writer, even on a quick restart.
export async function closeCompactConversationReader(db: ReaderDb): Promise<void> {
  const active = readerState.get(db) === "active";
  readerState.set(db, "closed");
  if (!reader || !active) return;
  await post(reader, { close: true, dbPath: db.name });
}

export async function compactConversationPageInWorker(
  host: HostInstance,
  plan: CompactConversationWorkerPlan,
): Promise<CompactConversationWorkerResult> {
  const dbPath = host.repo.db.name;
  if (!dbPath || host.repo.db.memory) throw new Error("Conversation worker needs a file-backed database");
  if (readerState.get(host.repo.db) === "closed") throw new Error("Conversation reader closed");
  readerState.set(host.repo.db, "active");
  const liveItems = host.runtimeLiveItems(plan.agentId);
  const request = { ...plan, dbPath, liveItems };
  // Streaming text may change without advancing the durable cursor. Never share those snapshots.
  if (liveItems.length) return requestRead(request);
  const key = JSON.stringify(request);
  const existing = flights.get(key);
  if (existing) return existing;
  const flight = requestRead(request);
  flights.set(key, flight);
  try {
    return await flight;
  } finally {
    flights.delete(key);
  }
}

export function warmCompactConversationWorker(): void {
  try {
    ensureCompactWorker();
  } catch {
    // The request path retains the synchronous fallback when a worker cannot start.
  }
}
