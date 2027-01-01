import { parentPort } from "node:worker_threads";
import type { Item } from "@ramulus/core";
import { projectReadItem } from "@ramulus/core/diff-compact";
import Database from "better-sqlite3";
import { projectAccountTurn, turnWithoutAccounts } from "./application/agents/turn-projection.ts";
import type {
  CompactConversationWorkerRequest,
  CompactConversationWorkerResult,
  CompactReaderClose,
} from "./conversation-page.ts";
import {
  compactConversationPageFromSources,
  conversationPageAnchor,
  type SerializedConversationItem,
  serializeCompactConversationBody,
  serializedItem,
} from "./conversation-page-core.ts";
import { safeParseStoredJson } from "./storage/safe-json.ts";
import { readTurnsWindow } from "./storage/turns-window.ts";

const MAX_ENTRIES = 2_048;
const MAX_BYTES = 8 * 1024 * 1024;
const IDLE_MS = 30_000;

interface ItemRow {
  id: string;
  data: string | null;
}

function openReader(path: string) {
  const db = new Database(path, { readonly: true, fileMustExist: true, timeout: 1_000 });
  const tools = new Map<string, SerializedConversationItem>();
  let bytes = 0;
  let version: unknown;
  let agent: string | undefined;
  const stmt = { stmt: db.prepare.bind(db) };
  // This expression must match items_turn_order exactly for SQLite to stop at the byte budget.
  // Older databases without the expression index can contain malformed JSON.
  const indexed = db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='items_turn_order'").get();
  const order = indexed
    ? "json_extract(data, '$.order')"
    : "CASE WHEN json_valid(data) THEN json_extract(data, '$.order') END";
  const seq = db.prepare<[string], { last_seq: number }>("SELECT last_seq FROM agents WHERE id = ?");
  const byId = db.prepare<[string, string], { data: string }>("SELECT data FROM items WHERE agent_id = ? AND id = ?");

  function remember(id: string, item: SerializedConversationItem) {
    if (item.bytes > MAX_BYTES) return;
    tools.set(id, item);
    bytes += item.bytes;
    while (tools.size > MAX_ENTRIES || bytes > MAX_BYTES) {
      const oldest = tools.entries().next().value;
      if (!oldest) break;
      tools.delete(oldest[0]);
      bytes -= oldest[1].bytes;
    }
  }

  const read = db.transaction((request: CompactConversationWorkerRequest): CompactConversationWorkerResult => {
    const { agentId, agentSeq, scopedAgent, window, maxBytes } = request;
    if (seq.get(agentId)?.last_seq !== agentSeq) return { stale: true };
    // Silent checkpoints can replace a tool with the same byte length and Agent sequence.
    // A change on any writer invalidates this connection's cache, even in that case.
    const dataVersion = db.pragma("data_version", { simple: true });
    if (version !== dataVersion || agent !== agentId) {
      tools.clear();
      bytes = 0;
      version = dataVersion;
      agent = agentId;
    }
    const live = new Map(request.liveItems.map((item) => [item.id, item]));
    const page = readTurnsWindow(stmt, agentId, window ?? undefined);
    page.turns = page.turns.map(scopedAgent ? turnWithoutAccounts : projectAccountTurn);
    // On repeat reads, leave cached tool payloads in SQLite. On a cold read avoid an extra
    // primary-key lookup per tool. Parse untrusted rows before reusing their original JSON.
    const columns = tools.size ? "id, CASE WHEN kind = 'tool_call' THEN NULL ELSE data END AS data" : "id, data";
    function* project(rows: Iterable<ItemRow>) {
      for (const row of rows) {
        const overlay = live.get(row.id);
        if (overlay) {
          yield serializedItem(projectReadItem(overlay, { compact: true }));
          continue;
        }
        const cached = tools.get(row.id);
        if (cached) {
          tools.delete(row.id);
          tools.set(row.id, cached);
          yield cached;
          continue;
        }
        const data = row.data ?? byId.get(agentId, row.id)?.data;
        if (!data) continue;
        const item = safeParseStoredJson<Item>(data, "items");
        if (!item) continue;
        const projected = projectReadItem(item, { compact: true });
        const result = serializedItem(projected, projected === item ? data : JSON.stringify(projected));
        if (item.kind === "tool_call" && projected !== item) remember(row.id, result);
        yield result;
      }
    }

    function selectPage() {
      if (!window) {
        const rows = db.prepare<[string], ItemRow>(`SELECT ${columns} FROM items WHERE agent_id = ?`);
        const itemJson: string[] = [];
        for (const item of project(rows.iterate(agentId))) itemJson.push(item.json);
        return { ...page, turnJson: page.turns.map((turn) => JSON.stringify(turn)), itemJson };
      }
      const turnItems = db.prepare<[string, string], ItemRow>(
        `SELECT ${columns} FROM items WHERE agent_id = ? AND turn_id = ? ORDER BY ${order}`,
      );
      return compactConversationPageFromSources(
        page,
        conversationPageAnchor(page.turns, window),
        maxBytes,
        window.beforeTurn === undefined && !page.hasNewer,
        {
          itemsForTurn: (turnId) => project(turnItems.iterate(agentId, turnId)),
          pendingItems() {
            const rows = db.prepare<[string], ItemRow>(
              `SELECT ${columns} FROM items WHERE agent_id = ? AND kind = 'follow_up' AND status = 'pending'
               ORDER BY CASE WHEN json_valid(data) THEN json_extract(data, '$.position') END, rowid`,
            );
            return project(rows.iterate(agentId));
          },
        },
      );
    }
    const json = serializeCompactConversationBody(agentId, selectPage(), request.agentJson, request.currentSeq);
    return { stale: false, body: new TextEncoder().encode(json) };
  });
  return { db, read };
}

let reader: ReturnType<typeof openReader> | undefined;
let closeTimer: ReturnType<typeof setTimeout> | undefined;
const port = parentPort;
if (!port) throw new Error("Conversation compact worker requires parentPort");

function closeReader() {
  clearTimeout(closeTimer);
  reader?.db.close();
  reader = undefined;
}

port.on("message", (request: CompactConversationWorkerRequest | CompactReaderClose) => {
  try {
    if ("close" in request) {
      // A different Host may already own the cached reader and its idle timer.
      if (reader?.db.name === request.dbPath) closeReader();
      port.postMessage({ id: request.id, result: null });
      return;
    }
    clearTimeout(closeTimer);
    if (reader?.db.name !== request.dbPath) {
      closeReader();
      reader = openReader(request.dbPath);
    }
    const result = reader.read(request);
    port.postMessage({ id: request.id, result }, result.stale ? [] : [result.body.buffer]);
  } catch (error) {
    port.postMessage({ id: request.id, error: error instanceof Error ? error.message : String(error) });
  } finally {
    if (!("close" in request)) {
      closeTimer = setTimeout(closeReader, IDLE_MS);
      closeTimer.unref();
    }
  }
});
