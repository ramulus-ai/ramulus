import type { Turn } from "@ramulus/core";
import type { Db } from "./db.ts";
import { type CorruptRowReporter, safeParseStoredRows } from "./safe-json.ts";

export interface TurnsWindowOptions {
  aroundTurn?: number;
  afterTurn?: number;
  beforeTurn?: number;
  limit?: number;
}
export interface TurnsWindowResult {
  turns: Turn[];
  hasMore: boolean;
  oldestTurnIndex: number | null;
  hasNewer: boolean;
  newestTurnIndex: number | null;
}

type DataRow = { data: string };

/** Keep cursor selection identical on the writer and the read-only conversation connection. */
export function readTurnsWindow(
  db: Pick<Db, "stmt">,
  agentId: string,
  opts?: TurnsWindowOptions,
  report?: CorruptRowReporter,
): TurnsWindowResult {
  const parseTurns = (rows: DataRow[]) => safeParseStoredRows<Turn>(rows, "turns", report);
  const aroundTurn =
    opts?.aroundTurn !== undefined && Number.isFinite(opts.aroundTurn) ? Math.trunc(opts.aroundTurn) : null;
  const afterTurn =
    opts?.afterTurn !== undefined && Number.isFinite(opts.afterTurn) ? Math.trunc(opts.afterTurn) : null;
  const beforeTurn =
    opts?.beforeTurn !== undefined && Number.isFinite(opts.beforeTurn) ? Math.trunc(opts.beforeTurn) : null;
  const rawLimit = opts?.limit !== undefined && Number.isFinite(opts.limit) && opts.limit > 0 ? opts.limit : null;

  if (aroundTurn === null && afterTurn === null && beforeTurn === null && rawLimit === null) {
    const all = parseTurns(
      db.stmt<[string], DataRow>("SELECT data FROM turns WHERE agent_id = ? ORDER BY idx").all(agentId),
    );
    return {
      turns: all,
      hasMore: false,
      oldestTurnIndex: all[0]?.index ?? null,
      hasNewer: false,
      newestTurnIndex: all.at(-1)?.index ?? null,
    };
  }

  const limit = rawLimit !== null ? Math.min(200, Math.max(1, Math.trunc(rawLimit))) : 40;
  const existsOlder = (idx: number) =>
    Boolean(
      db
        .stmt<[string, number], { ok: number }>("SELECT 1 AS ok FROM turns WHERE agent_id = ? AND idx < ? LIMIT 1")
        .get(agentId, idx),
    );
  const existsNewer = (idx: number) =>
    Boolean(
      db
        .stmt<[string, number], { ok: number }>("SELECT 1 AS ok FROM turns WHERE agent_id = ? AND idx > ? LIMIT 1")
        .get(agentId, idx),
    );

  if (aroundTurn !== null) {
    const center = aroundTurn;
    const leftAsc = parseTurns(
      db
        .stmt<[string, number, number], DataRow>(
          "SELECT data FROM turns WHERE agent_id = ? AND idx <= ? ORDER BY idx DESC LIMIT ?",
        )
        .all(agentId, center, limit + 1),
    ).reverse();
    const rightAsc = parseTurns(
      db
        .stmt<[string, number, number], DataRow>(
          "SELECT data FROM turns WHERE agent_id = ? AND idx > ? ORDER BY idx ASC LIMIT ?",
        )
        .all(agentId, center, limit + 1),
    );

    let wantLeft = Math.min(leftAsc.length, Math.ceil(limit / 2));
    let wantRight = Math.min(rightAsc.length, limit - wantLeft);
    if (wantLeft + wantRight < limit) {
      wantLeft = Math.min(leftAsc.length, limit - wantRight);
    }
    if (wantLeft + wantRight < limit) {
      wantRight = Math.min(rightAsc.length, limit - wantLeft);
    }

    const turns = [...leftAsc.slice(leftAsc.length - wantLeft), ...rightAsc.slice(0, wantRight)];
    const oldestTurnIndex = turns[0]?.index ?? null;
    const newestTurnIndex = turns.at(-1)?.index ?? null;
    return {
      turns,
      hasMore: oldestTurnIndex !== null ? existsOlder(oldestTurnIndex) : false,
      oldestTurnIndex,
      hasNewer: newestTurnIndex !== null ? existsNewer(newestTurnIndex) : false,
      newestTurnIndex,
    };
  }

  if (afterTurn !== null) {
    const cutoff = afterTurn;
    const rows = db
      .stmt<[string, number, number], DataRow>(
        "SELECT data FROM turns WHERE agent_id = ? AND idx > ? ORDER BY idx ASC LIMIT ?",
      )
      .all(agentId, cutoff, limit + 1);
    const hasNewer = rows.length > limit;
    const pageRows = hasNewer ? rows.slice(0, limit) : rows;
    const turns = parseTurns(pageRows);
    const oldestTurnIndex = turns[0]?.index ?? null;
    const newestTurnIndex = turns.at(-1)?.index ?? null;
    return {
      turns,
      hasMore:
        oldestTurnIndex !== null
          ? existsOlder(oldestTurnIndex)
          : Boolean(
              db
                .stmt<[string, number], { ok: number }>(
                  "SELECT 1 AS ok FROM turns WHERE agent_id = ? AND idx <= ? LIMIT 1",
                )
                .get(agentId, cutoff),
            ),
      oldestTurnIndex,
      hasNewer,
      newestTurnIndex,
    };
  }

  const rows =
    beforeTurn !== null
      ? db
          .stmt<[string, number, number], DataRow>(
            "SELECT data FROM turns WHERE agent_id = ? AND idx < ? ORDER BY idx DESC LIMIT ?",
          )
          .all(agentId, beforeTurn, limit + 1)
      : db
          .stmt<[string, number], DataRow>("SELECT data FROM turns WHERE agent_id = ? ORDER BY idx DESC LIMIT ?")
          .all(agentId, limit + 1);
  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const turns = parseTurns(pageRows).reverse();
  const oldestTurnIndex = turns[0]?.index ?? null;
  const newestTurnIndex = turns.at(-1)?.index ?? null;
  const hasNewer =
    beforeTurn !== null
      ? newestTurnIndex !== null
        ? existsNewer(newestTurnIndex)
        : Boolean(
            db
              .stmt<[string, number], { ok: number }>(
                "SELECT 1 AS ok FROM turns WHERE agent_id = ? AND idx >= ? LIMIT 1",
              )
              .get(agentId, beforeTurn),
          )
      : false;
  return { turns, hasMore, oldestTurnIndex, hasNewer, newestTurnIndex };
}
