// Library entry revision history, inline diff vs current, raw content toggle, restore, and per-workspace revision pinning.

import { newCommandId } from "@ramulus/client";
import { changeLibraryTarget, type LibraryEntry, type LibraryResource, type LibraryRevisionItem } from "@ramulus/core";
import { useMemo, useState } from "react";
import { useHostStore } from "../../host.tsx";
import { useLocale, useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { useShell } from "../../shell/context.ts";
import { SurfacePending } from "../../ui/SurfacePending.tsx";
import { computeLineDiff, type DiffLine, LibraryTextDiff } from "./LibraryTextDiff.tsx";
import { SkillRevisionExport } from "./SkillRevisionExport.tsx";
import { LibrarySegmentedTabs } from "./shared.tsx";
import { useLibraryRevisions } from "./use-library-revisions.ts";

function resourceToText(res: LibraryResource): string {
  switch (res.kind) {
    case "instruction":
    case "skill":
    case "profile":
    case "suite":
      return res.text;
    case "mcp":
      return JSON.stringify(res.server, null, 2);
    case "hook":
      return JSON.stringify(
        {
          event: res.event,
          matcher: res.matcher,
          command: res.command,
          timeout: res.timeout,
        },
        null,
        2,
      );
  }
}

function revisionTimestamp(item: LibraryRevisionItem, entry: LibraryEntry): number | null {
  const maybeRecord = item as LibraryRevisionItem & { updatedAt?: unknown; createdAt?: unknown };
  if (typeof maybeRecord.updatedAt === "number" && Number.isFinite(maybeRecord.updatedAt)) {
    return maybeRecord.updatedAt;
  }
  if (typeof maybeRecord.createdAt === "number" && Number.isFinite(maybeRecord.createdAt)) {
    return maybeRecord.createdAt;
  }
  if (item.revision === entry.revision) {
    return entry.updatedAt ?? entry.createdAt ?? null;
  }
  if (item.revision === 1) {
    return entry.createdAt ?? null;
  }
  return null;
}

function formatRevisionTime(ts: number | null, locale: string): string | null {
  if (ts == null) return null;
  try {
    return new Intl.DateTimeFormat(locale, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(ts));
  } catch {
    return new Date(ts).toLocaleString(locale);
  }
}

export function RevisionHistoryModal({
  entry: original,
  scopeWorkspaceId,
  close,
}: {
  entry: LibraryEntry;
  scopeWorkspaceId: string | null;
  close: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const api = useShell();
  const host = useHostStore();
  const [entry, review] = useState(original);
  const [busy, setBusy] = useState(false);
  const { history, loading, replacement, error, retry } = useLibraryRevisions(entry, busy);
  const canPin = !!scopeWorkspaceId && entry.resource.kind !== "hook" && entry.resource.kind !== "suite";
  const canReview = !!replacement && !busy && replacement.resource.name === original.resource.name;
  const revisions = useMemo<LibraryRevisionItem[]>(
    () =>
      history ??
      (!host.client.libraryRevisions && !error ? [{ revision: entry.revision, resource: entry.resource }] : []),
    [entry.revision, entry.resource, history, host.client.libraryRevisions, error],
  );
  const [selectedRev, setSelectedRev] = useState<number>();
  const [viewMode, setViewMode] = useState<"diff" | "raw">("diff");

  const selected = revisions.find((r) => r.revision === selectedRev) ?? revisions[1] ?? revisions[0] ?? null;
  const currentText = useMemo(() => resourceToText(entry.resource), [entry.resource]);
  const selectedText = useMemo(() => (selected ? resourceToText(selected.resource) : ""), [selected]);

  const diffByRevision = useMemo(() => {
    const map = new Map<number, { lines: DiffLine[]; added: number; removed: number }>();
    for (const item of revisions) {
      if (item.revision === entry.revision) continue;
      const lines = computeLineDiff(resourceToText(item.resource), currentText);
      let added = 0;
      let removed = 0;
      for (const line of lines) {
        if (line.kind === "add") added += 1;
        else if (line.kind === "del") removed += 1;
      }
      map.set(item.revision, { lines, added, removed });
    }
    return map;
  }, [currentText, entry.revision, revisions]);

  const selectedDiff = selected ? (diffByRevision.get(selected.revision) ?? null) : null;

  // Check if any target in the current workspace is pinned to a specific revision.
  const currentPinnedRev = useMemo(() => {
    if (!scopeWorkspaceId) return null;
    const pinned = entry.targets.find((tg) => tg.workspaceId === scopeWorkspaceId && (tg.pinnedRevision ?? 0) > 0);
    return pinned?.pinnedRevision ?? null;
  }, [entry.targets, scopeWorkspaceId]);

  const activeExecutorsForScope = useMemo(() => {
    if (!scopeWorkspaceId) return [];
    const disabledInWs = new Set(
      entry.targets
        .filter((tg) => tg.workspaceId === scopeWorkspaceId && tg.mode === "disable")
        .map((tg) => tg.executor),
    );
    const enabled = entry.targets
      .filter(
        (tg) => (tg.workspaceId === scopeWorkspaceId || tg.workspaceId === null) && (tg.mode ?? "enable") !== "disable",
      )
      .map((tg) => tg.executor)
      .filter((ex) => !disabledInWs.has(ex));
    return [...new Set(enabled)];
  }, [entry.targets, scopeWorkspaceId]);

  const restoreRevision = async (rev: LibraryRevisionItem) => {
    if (busy) return;
    const ok = await api.overlays.confirm({
      title: t("library.revisions.restore"),
      body: t("library.revisions.restoreConfirm", { name: entry.resource.name, rev: rev.revision }),
      ok: t("library.revisions.restore"),
    });
    if (!ok) return;
    setBusy(true);
    try {
      const receipt = await host.command(
        "library.update",
        {
          entryId: entry.id,
          revision: entry.revision,
          resource: rev.resource,
          ...(rev.resource.kind === "skill" ? { restoreRevision: rev.revision } : {}),
        },
        newCommandId(),
      );
      if (receipt.status !== "accepted") {
        throw new Error(receipt.error?.message ?? t("library.revisions.restoreFailed"));
      }
      api.overlays.toast(t("library.revisions.restored", { rev: rev.revision }), { kind: "ok" });
      close();
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
      setBusy(false);
    }
  };

  const pinRevision = async (pinnedRevision: number | null) => {
    if (!scopeWorkspaceId || !canPin || busy || replacement) return;
    const targetList =
      pinnedRevision === null
        ? [
            ...new Set(
              entry.targets
                .filter((tg) => tg.workspaceId === scopeWorkspaceId && (tg.pinnedRevision ?? 0) > 0)
                .map((tg) => tg.executor),
            ),
          ]
        : activeExecutorsForScope;

    if (targetList.length === 0) {
      api.overlays.toast(t(`library.start.${entry.resource.kind}`), { kind: "info" });
      return;
    }

    setBusy(true);
    try {
      let revision = entry.revision;
      for (const executor of targetList) {
        const target = { workspaceId: scopeWorkspaceId, executor, pinnedRevision: pinnedRevision ?? 0 };
        if (changeLibraryTarget(entry.targets, target, true) === entry.targets) continue;
        const receipt = await host.command(
          "library.target",
          { entryId: entry.id, revision, target, enabled: true },
          newCommandId(),
        );
        if (receipt.status !== "accepted") {
          if (receipt.error?.code === "library_changed") throw new Error(t("library.bulk.reviewAgain"));
          throw new Error(receipt.error?.message ?? t("library.revisions.restoreFailed"));
        }
        // Older Hosts omit updatedCount. Each changed target advances the entry once.
        if (receipt.result?.updatedCount !== "0") revision++;
      }
      api.overlays.toast(
        pinnedRevision !== null ? t("library.revisions.pinned", { rev: pinnedRevision }) : t("library.revisions.unpin"),
        { kind: "ok" },
      );
      close();
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
      setBusy(false);
    }
  };

  return (
    <div className="library-editor">
      <div className="library-editor-body lib-rev-body">
        {replacement && !busy ? (
          <div className="lib-rev-modal" role="alert">
            {t("library.bulk.reviewAgain")}
          </div>
        ) : loading ? (
          <div className="lib-rev-loading">
            <SurfacePending variant="lines" labelKey="library.loading" />
          </div>
        ) : error ? (
          <div className="notice" role="alert">
            {t("library.reader.unavailable")}
            <button type="button" className="btn sm" onClick={retry}>
              {t("common.retry")}
            </button>
          </div>
        ) : (
          <div className="lib-rev-modal">
            <div className="lib-rev-layout">
              <div className="lib-rev-list" role="listbox" aria-label={t("library.revisions.btn")}>
                {revisions.map((item) => {
                  const isCurrent = item.revision === entry.revision;
                  const isPinned = currentPinnedRev === item.revision;
                  const stats = diffByRevision.get(item.revision);
                  const timeLabel = formatRevisionTime(revisionTimestamp(item, entry), locale);
                  return (
                    <button
                      key={item.revision}
                      type="button"
                      role="option"
                      aria-selected={item.revision === selected?.revision}
                      className={`lib-rev-item${item.revision === selected?.revision ? " is-active" : ""}`}
                      onClick={() => setSelectedRev(item.revision)}
                    >
                      <span className="lib-rev-item-top">
                        <span className="lib-rev-num mono">v{item.revision}</span>
                        <span className="lib-rev-badges">
                          {isCurrent ? <span className="orch-pill is-ok">{t("library.revisions.current")}</span> : null}
                          {isPinned ? (
                            <span className="orch-pill is-warn">
                              {t("library.revisions.pinned", { rev: item.revision })}
                            </span>
                          ) : null}
                        </span>
                      </span>
                      {timeLabel || stats ? (
                        <span className="lib-rev-item-meta">
                          {timeLabel ? <span className="lib-rev-time">{timeLabel}</span> : null}
                          {stats ? (
                            <span className="lib-rev-stats mono num">
                              {t("library.revisions.stats", { added: stats.added, removed: stats.removed })}
                            </span>
                          ) : null}
                        </span>
                      ) : null}
                    </button>
                  );
                })}
              </div>

              <div className="lib-rev-preview">
                {selected ? (
                  <>
                    <div className="lib-rev-preview-head">
                      <div className="lib-rev-preview-title">
                        <strong>{t("library.revisions.rev", { rev: selected.revision })}</strong>
                        <SkillRevisionExport entryId={entry.id} item={selected} />
                        {selected.revision !== entry.revision ? (
                          <span className="set-sub lib-rev-direction">
                            {t("library.revisions.direction", { from: selected.revision, to: entry.revision })}
                          </span>
                        ) : null}
                      </div>
                      <div className="lib-rev-actions">
                        {selected.revision !== entry.revision ? (
                          <LibrarySegmentedTabs
                            ariaLabel={t("library.revisions.diffTitle")}
                            value={viewMode}
                            onChange={setViewMode}
                            options={[
                              { value: "diff", label: t("library.revisions.viewDiff") },
                              { value: "raw", label: t("library.revisions.viewRaw") },
                            ]}
                          />
                        ) : null}
                        {canPin ? (
                          currentPinnedRev === selected.revision ? (
                            <button
                              type="button"
                              className="btn xs"
                              disabled={busy}
                              onClick={() => void pinRevision(null)}
                            >
                              {t("library.revisions.unpin")}
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="btn xs"
                              disabled={busy || (selected.resource.kind === "skill" && !selected.skillFiles?.available)}
                              title={
                                activeExecutorsForScope.length === 0
                                  ? t(`library.start.${entry.resource.kind}`)
                                  : undefined
                              }
                              onClick={() => void pinRevision(selected.revision)}
                            >
                              <Icon name="pin" cls="xs" />
                              <span>{t("library.revisions.pin")}</span>
                            </button>
                          )
                        ) : null}
                        {selected.revision !== entry.revision ? (
                          <button
                            type="button"
                            className="btn xs primary"
                            disabled={busy || (selected.resource.kind === "skill" && !selected.skillFiles?.available)}
                            onClick={() => void restoreRevision(selected)}
                          >
                            <Icon name="reset" cls="xs" />
                            <span>{t("library.revisions.restore")}</span>
                          </button>
                        ) : null}
                      </div>
                    </div>

                    {selected.resource.kind === "skill" ? (
                      <p className="dim">
                        {selected.skillFiles?.available
                          ? t("library.history.files", { count: selected.skillFiles.count })
                          : t("library.history.missing")}
                      </p>
                    ) : null}
                    {selectedDiff && viewMode === "diff" ? (
                      <LibraryTextDiff lines={selectedDiff.lines} />
                    ) : (
                      <pre className="lib-rev-code mono">{selectedText}</pre>
                    )}
                  </>
                ) : (
                  <p className="set-sub">{t("library.revisions.empty")}</p>
                )}
              </div>
            </div>

            {revisions.length <= 1 ? (
              <p className="set-sub lib-rev-empty-note">{t("library.revisions.empty")}</p>
            ) : null}
          </div>
        )}
      </div>

      <div className="dlg-f">
        <span className="sp" />
        <button type="button" className={canReview ? "btn ghost" : "btn primary"} onClick={close}>
          {t("wizard.done")}
        </button>
        {canReview ? (
          <button
            type="button"
            className="btn primary"
            onClick={() => {
              review(replacement);
              setSelectedRev(entry.revision);
              setViewMode("diff");
            }}
          >
            {t("library.bulk.preview")}
          </button>
        ) : null}
      </div>
    </div>
  );
}
