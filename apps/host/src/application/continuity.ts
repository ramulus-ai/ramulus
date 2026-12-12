// Cross-device continuity persistence: unsent drafts (Agent, New Agent, Pet), read anchors, and recent open tabs.
import {
  AttachmentRef,
  type ContinuityDraftStreamEvent,
  type ReadAnchor,
  RecentTabEntry,
  type SyncedDraft,
  SyncedDraftCapture,
  type SyncedDraftDeleteReason,
  SyncedDraftPlatform,
  SyncedDraftScope,
  SyncedDraftSnippet,
  SyncedDraftUpdate,
} from "@ramulus/core";
import { z } from "zod";
import type { Db } from "../storage/db.ts";

const MAX_RECENT_TABS = 64;

const AttachmentList = z.array(AttachmentRef);
const SnippetList = z.array(SyncedDraftSnippet);
const CaptureList = z.array(SyncedDraftCapture);

interface DraftRow {
  scope: string;
  target_id: string;
  workspace_id: string | null;
  text: string;
  attachments_json: string;
  snippets_json: string;
  captures_json: string;
  matter_id: string | null;
  revision: number;
  device_id: string | null;
  device_name: string | null;
  device_platform: string | null;
  updated_at: number;
}

interface ReadAnchorRow {
  agent_id: string;
  last_read_turn_id: string | null;
  updated_at: number;
}

interface RecentTabRow {
  tab_key: string;
  kind: string;
  title: string;
  workspace_id: string | null;
  device_name: string | null;
  updated_at: number;
}

export type SaveDraftResult =
  | { ok: true; draft: SyncedDraft }
  | { ok: false; reason: "conflict"; current: SyncedDraft };

export interface ContinuityServiceOptions {
  now?: () => number;
  emitEvent?: (event: ContinuityDraftStreamEvent) => void;
}

function parseJsonArray<T>(raw: string, schema: z.ZodType<T[]>): T[] {
  if (!raw || raw === "[]") return [];
  try {
    const parsed = schema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : [];
  } catch {
    return [];
  }
}

function rowToDraft(row: DraftRow): SyncedDraft | null {
  const scope = SyncedDraftScope.safeParse(row.scope);
  if (!scope.success) return null;
  const platform = row.device_platform ? SyncedDraftPlatform.safeParse(row.device_platform) : null;
  return {
    scope: scope.data,
    targetId: row.target_id,
    workspaceId: row.workspace_id,
    text: row.text,
    attachments: parseJsonArray(row.attachments_json, AttachmentList),
    snippets: parseJsonArray(row.snippets_json, SnippetList),
    captures: parseJsonArray(row.captures_json, CaptureList),
    matterId: row.matter_id,
    revision: Math.max(1, Math.trunc(row.revision)),
    updatedAt: Math.trunc(row.updated_at),
    deviceId: row.device_id,
    deviceName: row.device_name,
    devicePlatform: platform?.success ? platform.data : null,
  };
}

export class ContinuityService {
  private readonly db: Db;
  private readonly now: () => number;
  private readonly emitEvent?: (event: ContinuityDraftStreamEvent) => void;

  constructor(db: Db, options: ContinuityServiceOptions | (() => number) = {}) {
    this.db = db;
    if (typeof options === "function") {
      this.now = options;
    } else {
      this.now = options.now ?? Date.now;
      if (options.emitEvent) this.emitEvent = options.emitEvent;
    }
  }

  listDrafts(filter?: { scope?: SyncedDraftScope; allow?: (draft: SyncedDraft) => boolean }): SyncedDraft[] {
    const rows = filter?.scope
      ? this.db
          .stmt<[string], DraftRow>(
            `SELECT scope, target_id, workspace_id, text, attachments_json, snippets_json, captures_json,
                    matter_id, revision, device_id, device_name, device_platform, updated_at
             FROM synced_drafts
             WHERE scope = ?
             ORDER BY updated_at DESC`,
          )
          .all(filter.scope)
      : this.db
          .stmt<[], DraftRow>(
            `SELECT scope, target_id, workspace_id, text, attachments_json, snippets_json, captures_json,
                    matter_id, revision, device_id, device_name, device_platform, updated_at
             FROM synced_drafts
             ORDER BY updated_at DESC`,
          )
          .all();
    const out: SyncedDraft[] = [];
    for (const row of rows) {
      const draft = rowToDraft(row);
      if (!draft) continue;
      if (filter?.allow && !filter.allow(draft)) continue;
      out.push(draft);
    }
    return out;
  }

  getDraft(scope: SyncedDraftScope, targetId: string): SyncedDraft | null {
    const row = this.db
      .stmt<[string, string], DraftRow>(
        `SELECT scope, target_id, workspace_id, text, attachments_json, snippets_json, captures_json,
                matter_id, revision, device_id, device_name, device_platform, updated_at
         FROM synced_drafts
         WHERE scope = ? AND target_id = ?`,
      )
      .get(scope, targetId);
    return row ? rowToDraft(row) : null;
  }

  saveDraft(
    scope: SyncedDraftScope,
    targetId: string,
    workspaceId: string | null,
    update: SyncedDraftUpdate,
  ): SaveDraftResult {
    const parsed = SyncedDraftUpdate.parse(update);
    const updatedAt = Math.trunc(this.now());
    const attachments = parsed.attachments ?? [];
    const snippets = parsed.snippets ?? [];
    const captures = parsed.captures ?? [];
    const matterId = parsed.matterId ?? null;
    const deviceId = parsed.deviceId ?? null;
    const deviceName = parsed.deviceName?.trim() || null;
    const devicePlatform = parsed.devicePlatform ?? null;

    const result = this.db
      .transaction((): SaveDraftResult => {
        const existingRow = this.db
          .stmt<[string, string], DraftRow>(
            `SELECT scope, target_id, workspace_id, text, attachments_json, snippets_json, captures_json,
                    matter_id, revision, device_id, device_name, device_platform, updated_at
             FROM synced_drafts
             WHERE scope = ? AND target_id = ?`,
          )
          .get(scope, targetId);
        const existing = existingRow ? rowToDraft(existingRow) : null;
        if (parsed.baseRevision !== undefined && existing && existing.revision > parsed.baseRevision) {
          return { ok: false, reason: "conflict", current: existing };
        }
        const seqRow = this.db
          .stmt<[string], { value: string }>("SELECT value FROM host_kv WHERE key = ?")
          .get("continuity_draft_seq");
        const prevSeq = seqRow ? Number.parseInt(seqRow.value, 10) : 0;
        const nextRevision = Math.max(Number.isFinite(prevSeq) ? prevSeq : 0, existing?.revision ?? 0) + 1;
        this.db
          .stmt<[string, string, number]>(
            `INSERT INTO host_kv (key, value, updated_at)
             VALUES (?, ?, ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
          )
          .run("continuity_draft_seq", String(nextRevision), updatedAt);
        this.db
          .stmt<
            [
              string,
              string,
              string | null,
              string,
              string,
              string,
              string,
              string | null,
              number,
              string | null,
              string | null,
              string | null,
              number,
            ]
          >(
            `INSERT INTO synced_drafts (
               scope, target_id, workspace_id, text, attachments_json, snippets_json, captures_json,
               matter_id, revision, device_id, device_name, device_platform, updated_at
             )
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(scope, target_id) DO UPDATE SET
               workspace_id = excluded.workspace_id,
               text = excluded.text,
               attachments_json = excluded.attachments_json,
               snippets_json = excluded.snippets_json,
               captures_json = excluded.captures_json,
               matter_id = excluded.matter_id,
               revision = excluded.revision,
               device_id = excluded.device_id,
               device_name = excluded.device_name,
               device_platform = excluded.device_platform,
               updated_at = excluded.updated_at`,
          )
          .run(
            scope,
            targetId,
            workspaceId,
            parsed.text,
            JSON.stringify(attachments),
            JSON.stringify(snippets),
            JSON.stringify(captures),
            matterId,
            nextRevision,
            deviceId,
            deviceName,
            devicePlatform,
            updatedAt,
          );
        const saved: SyncedDraft = {
          scope,
          targetId,
          workspaceId,
          text: parsed.text,
          attachments,
          snippets,
          captures,
          matterId,
          revision: nextRevision,
          updatedAt,
          deviceId,
          deviceName,
          devicePlatform,
        };
        return { ok: true, draft: saved };
      })
      .immediate();

    if (result.ok) {
      this.emitEvent?.({
        type: "continuity.draft.updated",
        scope,
        targetId,
        workspaceId,
        draft: result.draft,
        revision: result.draft.revision,
        reason: "saved",
        at: updatedAt,
      });
    }
    return result;
  }

  deleteDraft(
    scope: SyncedDraftScope,
    targetId: string,
    reason: SyncedDraftDeleteReason,
    revision: number | null,
    afterCommit?: (publish: () => void) => void,
  ): boolean {
    // Only archiving a target invalidates every version of its draft.
    if (reason !== "archived" && revision == null) return false;
    const removed = this.db
      .stmt<[string, string, number | null, number | null], { workspace_id: string | null; revision: number }>(
        `DELETE FROM synced_drafts WHERE scope = ? AND target_id = ? AND (? IS NULL OR revision = ?)
         RETURNING workspace_id, revision`,
      )
      .get(scope, targetId, revision, revision);
    if (!removed) return false;
    const publish = () =>
      this.emitEvent?.({
        type: "continuity.draft.updated",
        scope,
        targetId,
        workspaceId: removed.workspace_id,
        draft: null,
        revision: removed.revision,
        reason,
        at: Math.trunc(this.now()),
      });
    if (afterCommit) afterCommit(publish);
    else publish();
    return true;
  }

  getReadAnchor(agentId: string): ReadAnchor | null {
    const row = this.db
      .stmt<[string], ReadAnchorRow>(
        "SELECT agent_id, last_read_turn_id, updated_at FROM agent_read_anchors WHERE agent_id = ?",
      )
      .get(agentId);
    if (!row) return null;
    return {
      agentId: row.agent_id,
      lastReadTurnId: row.last_read_turn_id,
      updatedAt: row.updated_at,
    };
  }

  saveReadAnchor(agentId: string, lastReadTurnId: string | null): ReadAnchor {
    const updatedAt = Math.trunc(this.now());
    this.db
      .stmt<[string, string | null, number]>(
        `INSERT INTO agent_read_anchors (agent_id, last_read_turn_id, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(agent_id) DO UPDATE SET
           last_read_turn_id = excluded.last_read_turn_id,
           updated_at = excluded.updated_at`,
      )
      .run(agentId, lastReadTurnId, updatedAt);
    return {
      agentId,
      lastReadTurnId,
      updatedAt,
    };
  }

  listRecentTabs(isWorkspaceVisible?: (workspaceId: string) => boolean): RecentTabEntry[] {
    const rows = this.db
      .stmt<[number], RecentTabRow>(
        `SELECT tab_key, kind, title, workspace_id, device_name, updated_at
         FROM recent_tabs
         ORDER BY updated_at DESC, tab_key ASC
         LIMIT ?`,
      )
      .all(MAX_RECENT_TABS);
    const out: RecentTabEntry[] = [];
    for (const row of rows) {
      if (row.workspace_id !== null && isWorkspaceVisible && !isWorkspaceVisible(row.workspace_id)) continue;
      const parsed = RecentTabEntry.safeParse({
        key: row.tab_key,
        kind: row.kind,
        title: row.title,
        workspaceId: row.workspace_id,
        deviceName: row.device_name,
        updatedAt: row.updated_at,
      });
      if (parsed.success) out.push(parsed.data);
    }
    return out;
  }

  saveRecentTabs(
    tabs: readonly RecentTabEntry[],
    isWorkspaceVisible?: (workspaceId: string) => boolean,
  ): RecentTabEntry[] {
    const validated = tabs.slice(0, MAX_RECENT_TABS).map((tab) => RecentTabEntry.parse(tab));
    this.db
      .transaction(() => {
        if (!isWorkspaceVisible) {
          this.db.stmt("DELETE FROM recent_tabs").run();
        } else {
          const existing = this.db
            .stmt<[], { tab_key: string; workspace_id: string | null }>("SELECT tab_key, workspace_id FROM recent_tabs")
            .all();
          const del = this.db.stmt<[string]>("DELETE FROM recent_tabs WHERE tab_key = ?");
          for (const row of existing) {
            if (row.workspace_id === null || isWorkspaceVisible(row.workspace_id)) {
              del.run(row.tab_key);
            }
          }
        }
        const upsert = this.db.stmt<[string, string, string, string | null, string | null, number]>(
          `INSERT INTO recent_tabs (tab_key, kind, title, workspace_id, device_name, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(tab_key) DO UPDATE SET
             kind = excluded.kind,
             title = excluded.title,
             workspace_id = excluded.workspace_id,
             device_name = excluded.device_name,
             updated_at = excluded.updated_at`,
        );
        for (const tab of validated) {
          upsert.run(tab.key, tab.kind, tab.title, tab.workspaceId, tab.deviceName, tab.updatedAt);
        }
        // Keep bounded storage size across all devices.
        this.db
          .stmt<[number]>(
            `DELETE FROM recent_tabs WHERE tab_key NOT IN (
               SELECT tab_key FROM recent_tabs ORDER BY updated_at DESC, tab_key ASC LIMIT ?
             )`,
          )
          .run(MAX_RECENT_TABS * 2);
      })
      .immediate();
    return this.listRecentTabs(isWorkspaceVisible);
  }
}
