import { SurfacePending } from "../ui/SurfacePending.tsx";
import "./companion-dest-styles.ts";
import type { Agent, CompanionDelegation, CompanionRef, CompanionWorkerSession } from "@ramulus/core";
import { useEffect, useMemo, useRef, useState } from "react";
import { useConnectionOverview } from "../host/use-connection-state.ts";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { Markdown } from "../markdown.tsx";
import { useFormTier, useShell, useTabHidden } from "../shell/context.ts";
import { useUi } from "../state/ui-store.ts";
import { EmptyState } from "../ui/EmptyState.tsx";
import { agentKey, graphKey } from "../workbench/keys.ts";
import { CompanionOfflineBanner } from "./CompanionCreateWizard.tsx";
import { CompanionDelegationCard } from "./CompanionDelegationCard.tsx";
import { openCompanionDelegationWizard } from "./CompanionDelegationWizard.tsx";
import { openCompanionMatterDialog } from "./CompanionMatterDialog.tsx";
import { CompanionWorkAvatar } from "./CompanionWorkAvatar.tsx";
import { WorkerActionsButton } from "./CompanionWorkerCard.tsx";
import { useWorkerWorkspaces, WorkerWorkspaceLink } from "./CompanionWorkerWorkspace.tsx";
import { workerDisplayStatus } from "./display-status.ts";
import { useMatterStatus } from "./matter-status.ts";
import {
  companionWorkError,
  rawCompanionId,
  resolveCompanionFromList,
  useCompanionActions,
  useCompanionDelegations,
  useCompanionFiles,
  useCompanionMatters,
  useCompanionSummary,
  useCompanionsDirectory,
  useCompanionWorkers,
  useCompanionWorkFeedback,
} from "./use-companion.ts";

/** Only remove the single Host-owned header. Anything else is user text. */
export function matterBody(raw: string): string {
  const match = raw.match(/^---\r?\nid: [^\r\n]*\r?\nslug: [\s\S]*?\r?\n---(?:\r?\n|$)/);
  return match ? raw.slice(match[0].length).replace(/^\r?\n/, "") : raw;
}

function parseNoteDraft(raw?: string): { version: string; text: string } | null {
  if (!raw) return null;
  try {
    const d = JSON.parse(raw);
    return typeof d?.version === "string" && typeof d.text === "string" ? d : null;
  } catch {
    return null;
  }
}

export interface CompanionMattersViewProps {
  companionRef?: CompanionRef | null;
}

export function CompanionMattersView({ companionRef }: CompanionMattersViewProps) {
  const api = useShell();
  const t = useT();
  const conn = useConnectionOverview();

  const { allCompanions, primaryCompanion } = useCompanionsDirectory();
  const summaryState = useCompanionSummary(companionRef);
  const companion =
    summaryState.companion ??
    resolveCompanionFromList(allCompanions, companionRef, primaryCompanion?.companionId) ??
    null;
  const companionId = companion?.companionId ?? (companionRef ? rawCompanionId(companionRef.companionId) : null);

  const {
    matters,
    hasData: loaded,
    error: loadFailed,
    createMatter,
    updateMatter,
    resolveMatter,
    archiveMatter,
    refresh,
  } = useCompanionMatters(companionId, { visible: true });
  const { workers, startWorker, sendWorker, stopWorker, archiveWorker } = useCompanionWorkers(companionId);
  const { delegations, targets, replyDelegation, cancelDelegation } = useCompanionDelegations(companionId);
  const { openMatter, setView, openFile } = useCompanionActions();
  const workerWorkspaces = useWorkerWorkspaces(companion);
  const matterStatus = useMatterStatus(companionId, workers, delegations);

  const selection = useUi((s) => (companionId ? s.matterPreview[companionId] : null));
  type Filter = "all" | "active" | "archived";
  const [preferredFilter, setPreferredFilter] = useState<Filter>("active");
  const requested = matters.find((m) => m.matterId === selection || m.slug === selection);
  // Deep links remain addressable even when the last filter would hide the target.
  const filterStatus =
    preferredFilter === "all" || !requested
      ? preferredFilter
      : requested.status === "archived" || requested.status === "resolved"
        ? "archived"
        : "active";
  const setFilterStatus = (next: Filter) => {
    if (filterStatus === next) return;
    setPreferredFilter(next);
    if (companionId && next !== "all")
      api.ui.getState().set((s) => ({ matterPreview: { ...s.matterPreview, [companionId]: null } }));
  };
  const [saving, setSaving] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const reportFailure = useCompanionWorkFeedback();

  const visibleMatters = useMemo(() => {
    if (filterStatus === "all") return matters;
    if (filterStatus === "archived") return matters.filter((m) => m.status === "archived" || m.status === "resolved");
    return matters.filter((m) => m.status === "active" || m.status === "blocked");
  }, [filterStatus, matters]);

  const activeMatter =
    visibleMatters.find((m) => m.matterId === selection || m.slug === selection) ?? visibleMatters[0] ?? null;
  const matterFile = useCompanionFiles(companionId, activeMatter?.fileRelPath ?? "");
  const file = matterFile.result?.kind === "file" ? matterFile.result.file : null;
  const readable = !!file && file.text !== null && !file.truncated;
  const body = readable ? matterBody(file.text ?? "") : "";
  const description = activeMatter && body.trim() !== `# ${activeMatter.title}` ? body : "";
  const noteKey =
    "companion-note:" +
    JSON.stringify([
      companion?.hostId,
      companion?.dataEpoch,
      companionId,
      activeMatter?.matterId,
      activeMatter?.fileRelPath,
    ]);
  const rawDraft = useUi((s) => s.drafts[noteKey]);
  const edit = parseNoteDraft(rawDraft);
  const conflict = !!edit && !!file && file.version !== edit.version;
  const setNote = (next: typeof edit) => {
    api.ui.getState().set((s) => {
      // A late acknowledgement must not erase newer edits in another view.
      if (s.drafts[noteKey] !== rawDraft) return {};
      const drafts = { ...s.drafts };
      if (next) drafts[noteKey] = JSON.stringify(next);
      else delete drafts[noteKey];
      return { drafts };
    });
  };
  const cancelEdit = async () => {
    if (
      edit &&
      edit.text !== body &&
      !(await api.overlays.confirm({
        title: t("file.reloadDiscardTitle"),
        body: t("file.reloadDiscardBody"),
        ok: t("file.reloadDiscardOk"),
        danger: true,
      }))
    )
      return;
    setNote(null);
  };
  const saveEdit = async () => {
    if (!activeMatter || saving || !edit || conflict || !readable) return;
    if (edit.text === body) {
      setNote(null);
      return;
    }
    setSaving(noteKey);
    setErrorMsg(null);
    try {
      const res = await updateMatter(activeMatter.matterId, { notes: edit.text, expectedVersion: edit.version });
      if (!res.error) setNote(null);
      else if (res.receipt?.error?.code !== "conflict") setErrorMsg(companionWorkError(t, res));
      await matterFile.refresh();
    } finally {
      setSaving(null);
    }
  };

  const linkedWorkers = useMemo<CompanionWorkerSession[]>(() => {
    if (!activeMatter) return [];
    return workers.filter((w) => w.matterId === activeMatter.matterId && w.status !== "archived");
  }, [activeMatter, workers]);

  const hidden = useTabHidden();
  const phone = useFormTier() === "mobile";
  const target = useUi((s) => s.companionWorkerTarget);
  const targetId =
    target?.matterId && target.companionId === companionId && target.matterId === activeMatter?.matterId
      ? target.workerId
      : null;
  const targetCard = useRef<HTMLDivElement>(null);
  // A long note loads above the cards. Wait for its layout before revealing
  // the requested task and never steal focus from a different tab.
  const noteReady = Boolean(matterFile.result || matterFile.error || !activeMatter?.fileRelPath);
  const hasTarget = targetId && linkedWorkers.some((w) => w.workerId === targetId);
  useEffect(() => {
    if (hidden || !hasTarget || !noteReady) return;
    const frame = requestAnimationFrame(() => {
      const card = targetCard.current;
      if (!card || api.ui.getState().companionWorkerTarget !== target) return;
      // Leave the page header in place when the linked Worker already fits.
      card.scrollIntoView({ block: phone ? "start" : "nearest" });
      card.focus({ preventScroll: true });
      api.ui.getState().set(() => ({ companionWorkerTarget: null }));
    });
    return () => cancelAnimationFrame(frame);
  }, [api.ui, hidden, hasTarget, noteReady, phone, target]);

  const linkedDelegations = useMemo<CompanionDelegation[]>(() => {
    if (!activeMatter) return [];
    return delegations.filter((d) => d.matterId === activeMatter.matterId);
  }, [activeMatter, delegations]);

  const linkedAgents = useMemo<Agent[]>(() => {
    if (!activeMatter) return [];
    const coordIds = new Set<string>();
    if (activeMatter.coordinationId) coordIds.add(activeMatter.coordinationId);
    for (const w of linkedWorkers) if (w.coordinationId) coordIds.add(w.coordinationId);
    for (const d of linkedDelegations) if (d.coordinationId) coordIds.add(d.coordinationId);
    const linkedIds = new Set(activeMatter.linkedAgentRefs.map((r) => r.agentId));
    const allAgents = Object.values(api.host.getState().agents ?? {}) as Agent[];
    return allAgents.filter((a) => linkedIds.has(a.id) || (a.coordinationId && coordIds.has(a.coordinationId)));
  }, [activeMatter, api.host, linkedDelegations, linkedWorkers]);

  const openTaskDialog = (existing?: { matterId: string; title: string; notes: string }) => {
    if (!companionId || !companion) return;
    setErrorMsg(null);
    openCompanionMatterDialog(api, {
      companion,
      ...(existing ? { existing } : {}),
      createMatter,
      startWorker,
      onCreated: (matterId) => {
        api.ui.getState().set((s) => ({ matterPreview: { ...s.matterPreview, [companionId]: matterId } }));
        if (!api.host.getState().companionMatters?.[companionId]?.some((m) => m.matterId === matterId)) {
          void refresh();
        }
      },
    });
  };

  const openStartDelegationDialog = () => {
    if (!activeMatter || !companionId) return;
    openCompanionDelegationWizard(api, {
      companionId,
      matterId: activeMatter.matterId,
      initialTitle: activeMatter.title,
    });
  };

  if (!companion) return null;

  return (
    <div className="companion-doc-scroll">
      <div className="companion-doc companion-matters">
        {!conn.online ? (
          <CompanionOfflineBanner message={conn.tipText || conn.statusText || t("companion.hostOfflineBanner")} />
        ) : null}

        <header className="companion-page-head">
          <h1 className="sr-only">{t("companion.matters")}</h1>
          <div className="companion-page-head-acts">
            <div className="seg">
              <button type="button" aria-pressed={filterStatus === "active"} onClick={() => setFilterStatus("active")}>
                {t("companion.matter.status.active")}
              </button>
              <button
                type="button"
                aria-pressed={filterStatus === "archived"}
                onClick={() => setFilterStatus("archived")}
              >
                {t("companion.matters.archived")}
              </button>
              <button type="button" aria-pressed={filterStatus === "all"} onClick={() => setFilterStatus("all")}>
                {t("companion.studio.cat.all")}
              </button>
            </div>
            <button
              type="button"
              className="btn primary sm"
              aria-label={t("companion.matters.new")}
              onClick={() => openTaskDialog()}
            >
              <Icon name="plus" cls="xs" />
              <span>{t("companion.matters.new")}</span>
            </button>
          </div>
        </header>

        {errorMsg ? (
          <div className="notice err">
            <span>{errorMsg}</span>
            <button type="button" className="btn xs ghost" onClick={() => setErrorMsg(null)}>
              {t("common.close")}
            </button>
          </div>
        ) : null}

        {loadFailed ? (
          <div className="notice err" role="alert">
            {t("companion.matters.loadFailed")}
            <button type="button" className="btn xs" onClick={() => void refresh()}>
              {t("common.retry")}
            </button>
          </div>
        ) : null}
        {!loaded ? (
          loadFailed ? null : (
            <SurfacePending variant="lines" labelKey="common.loading" />
          )
        ) : visibleMatters.length === 0 ? (
          <EmptyState
            surface="stage"
            scene="companion"
            title={t("companion.noMatters")}
            body={t("companion.matters.emptyLead")}
            actions={
              <button type="button" className="btn sm primary" onClick={() => openTaskDialog()}>
                <Icon name="plus" cls="xs" />
                <span>{t("companion.matters.new")}</span>
              </button>
            }
          />
        ) : (
          <div className="companion-matters-layout">
            <nav className="companion-matter-list" aria-label={t("companion.matters")}>
              {visibleMatters.map((matter) => (
                <button
                  key={matter.matterId}
                  type="button"
                  className="companion-matter-item"
                  title={matter.fileRelPath}
                  aria-current={activeMatter?.matterId === matter.matterId ? "true" : undefined}
                  onClick={() => {
                    api.ui.getState().set((s) => ({
                      matterPreview: { ...s.matterPreview, [companion.companionId]: matter.matterId },
                    }));
                  }}
                >
                  <div className="companion-matter-item-head">
                    <CompanionWorkAvatar companion={companion} status={matter.status} />
                    <b>{matter.title}</b>
                    <span className={`tag${matter.status === "blocked" ? " att" : ""}`}>{t(matterStatus(matter))}</span>
                  </div>
                </button>
              ))}
            </nav>

            {activeMatter ? (
              <div className="companion-matter-detail">
                <section className="companion-card">
                  <div className="companion-section-head">
                    <div>
                      <h2 title={`/${activeMatter.slug}`}>{activeMatter.title}</h2>
                    </div>
                    <div className="companion-matter-actions companion-page-head-acts">
                      <button
                        type="button"
                        className="btn sm primary"
                        onClick={() => {
                          openMatter(activeMatter.slug, companion.companionId);
                          setView("talk");
                        }}
                      >
                        <Icon name="comment" cls="xs" />
                        <span>{t(phone ? "companion.view.talk" : "companion.talk")}</span>
                      </button>
                      {activeMatter.coordinationId ? (
                        <button
                          type="button"
                          className="btn sm"
                          aria-label={t("companion.matter.openGraph")}
                          onClick={() => {
                            if (activeMatter.coordinationId) {
                              api.openTab(graphKey(activeMatter.coordinationId), { dest: "companion", beside: true });
                            }
                          }}
                        >
                          <Icon name="tree" cls="xs" />
                          <span>{t(phone ? "companion.ref.graph" : "companion.matter.openGraph")}</span>
                        </button>
                      ) : null}
                      {activeMatter.status === "active" || activeMatter.status === "blocked" ? (
                        <button
                          type="button"
                          className="btn sm"
                          onClick={() => void resolveMatter(activeMatter.matterId).then(reportFailure)}
                        >
                          <Icon name="check" cls="xs" />
                          <span>{t("companion.matter.resolve")}</span>
                        </button>
                      ) : null}
                      {activeMatter.status !== "archived" ? (
                        <button
                          type="button"
                          className="btn sm ghost"
                          onClick={() => void archiveMatter(activeMatter.matterId).then(reportFailure)}
                        >
                          <Icon name="archive" cls="xs" />
                          <span>{t("companion.matters.archive")}</span>
                        </button>
                      ) : null}
                    </div>
                  </div>

                  <div className="companion-section-head">
                    <h3>{t("companion.matters.newPrompt")}</h3>
                    <div className="companion-page-head-acts">
                      {activeMatter.fileRelPath ? (
                        <button
                          type="button"
                          className="btn xs ghost"
                          title={activeMatter.fileRelPath}
                          onClick={() => openFile(activeMatter.fileRelPath, { companionId: companion.companionId })}
                        >
                          <Icon name="file" cls="xs" />
                          <span>{t("genui.kit.open")}</span>
                        </button>
                      ) : null}
                      {!edit && readable ? (
                        <button
                          type="button"
                          className="btn xs ghost"
                          onClick={() => setNote({ version: file.version, text: body })}
                        >
                          <Icon name="edit" cls="xs" />
                          <span>{t("common.edit")}</span>
                        </button>
                      ) : null}
                    </div>
                  </div>
                  {matterFile.error || (matterFile.result && !readable) ? (
                    <div className="notice err">
                      {matterFile.error || t("file.error")}{" "}
                      <button type="button" className="btn xs" onClick={() => void matterFile.refresh()}>
                        {t("common.retry")}
                      </button>
                    </div>
                  ) : null}
                  {edit ? (
                    <div className="companion-note-editor">
                      {conflict ? (
                        <div className="notice err" role="alert">
                          <span>{t("matter.editConflict")}</span>
                          {readable ? (
                            <button
                              className="btn xs"
                              type="button"
                              onClick={() => setNote({ version: file.version, text: edit.text })}
                            >
                              {t("matter.keepEditing")}
                            </button>
                          ) : null}
                        </div>
                      ) : null}
                      <textarea
                        aria-label={activeMatter.title}
                        className="input mono"
                        rows={8}
                        maxLength={64000}
                        value={edit.text}
                        disabled={saving === noteKey}
                        onChange={(e) => setNote({ ...edit, text: e.target.value })}
                      />
                      <div className="companion-page-head-acts">
                        <button
                          type="button"
                          className="btn sm"
                          disabled={saving === noteKey}
                          onClick={() => void cancelEdit()}
                        >
                          {t("common.cancel")}
                        </button>
                        <button
                          type="button"
                          className="btn sm primary"
                          disabled={!!saving || conflict || !readable || !conn.online}
                          onClick={() => void saveEdit()}
                        >
                          {t("common.save")}
                        </button>
                      </div>
                    </div>
                  ) : null}
                  {readable && description && (!edit || conflict) ? (
                    <div className="companion-matter-md-box prose-a">
                      <Markdown text={description} />
                    </div>
                  ) : !edit && !matterFile.error && !matterFile.result ? (
                    <SurfacePending variant="lines" labelKey="file.loading" />
                  ) : null}
                </section>

                <section className="companion-card">
                  <div className="companion-section-head">
                    <h3>{t("companion.inspector.workers")}</h3>
                    <button
                      type="button"
                      className="btn sm"
                      aria-label={t(linkedWorkers.length === 0 ? "companion.matters.assign" : "companion.worker.start")}
                      disabled={linkedWorkers.length === 0 && !matterFile.result && !matterFile.error}
                      onClick={() =>
                        openTaskDialog({
                          matterId: activeMatter.matterId,
                          title: activeMatter.title,
                          notes: linkedWorkers.length === 0 ? body.trim() : "",
                        })
                      }
                    >
                      <Icon name="plus" cls="xs" />
                      <span>{t(linkedWorkers.length === 0 ? "companion.matters.assign" : "companion.ws.newTask")}</span>
                    </button>
                  </div>
                  {linkedWorkers.length === 0 ? (
                    <div className="empty-note">{t("companion.panel.bentoEmpty")}</div>
                  ) : (
                    <div className="companion-linked-grid">
                      {linkedWorkers.map((w) => (
                        <div
                          key={w.workerId}
                          ref={targetId === w.workerId ? targetCard : undefined}
                          tabIndex={-1}
                          className="companion-linked-card companion-linked-worker"
                        >
                          <div className="companion-matter-item-head">
                            <CompanionWorkAvatar
                              companion={companion}
                              status={workerDisplayStatus(w)}
                              showMark={false}
                            />
                            <span className="companion-worker-identity">
                              <b>{w.title}</b>
                              <span title={w.scratchRelDir}>{w.executor}</span>
                            </span>
                            <span
                              className={`tag${w.status === "running" ? " run" : w.status === "failed" ? " err" : ""}`}
                            >
                              {t(`companion.worker.status.${workerDisplayStatus(w)}`)}
                            </span>
                          </div>
                          {w.workspaceRef ? (
                            <WorkerWorkspaceLink
                              companionId={companion.companionId}
                              reference={w.workspaceRef}
                              workspaces={workerWorkspaces}
                            />
                          ) : null}
                          {w.reportSummary || w.latestProgress ? (
                            <span style={{ fontSize: "var(--text-caption)" }}>
                              {w.reportSummary ?? w.latestProgress}
                            </span>
                          ) : null}
                          <div className="companion-action-grid companion-linked-actions">
                            {w.coordinationId ? (
                              <button
                                type="button"
                                className="btn sm"
                                aria-label={t("companion.matter.openGraph")}
                                data-tip={t("companion.matter.openGraph")}
                                onClick={() => {
                                  if (w.coordinationId) {
                                    api.openTab(graphKey(w.coordinationId), { dest: "companion", beside: true });
                                  }
                                }}
                              >
                                <Icon name="tree" cls="sm" />
                                <span>{t("companion.ref.graph")}</span>
                              </button>
                            ) : null}
                            <WorkerActionsButton
                              variant="matter"
                              companion={companion}
                              worker={w}
                              onSend={sendWorker}
                              onStop={stopWorker}
                            />
                            {w.status === "running" || w.status === "queued" ? (
                              <button
                                type="button"
                                className="btn sm danger"
                                aria-label={t("companion.worker.stop")}
                                onClick={() => void stopWorker(w.workerId).then(reportFailure)}
                              >
                                <Icon name="stop" cls="sm" />
                                <span>{t("companion.turn.stop")}</span>
                              </button>
                            ) : (
                              <button
                                type="button"
                                className="btn sm"
                                aria-label={t("companion.worker.archive")}
                                onClick={() => void archiveWorker(w.workerId).then(reportFailure)}
                              >
                                <Icon name="archive" cls="sm" />
                                <span>{t("companion.matters.archive")}</span>
                              </button>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </section>

                <section className="companion-card">
                  <div className="companion-section-head">
                    <h3>{t("companion.inspector.delegations")}</h3>
                    <button type="button" className="btn sm" onClick={openStartDelegationDialog}>
                      <Icon name="plus" cls="xs" />
                      <span>{t("companion.delegate.start")}</span>
                    </button>
                  </div>
                  {linkedDelegations.length === 0 ? (
                    <div className="empty-note">{t("companion.panel.bentoEmpty")}</div>
                  ) : (
                    <div className="companion-del-stack">
                      {linkedDelegations.map((del) => (
                        <CompanionDelegationCard
                          key={del.delegationId}
                          delegation={del}
                          currentCompanionId={companion.companionId}
                          currentHostId={companion.hostId}
                          targets={targets}
                          variant="stream"
                          onReply={replyDelegation}
                          onCancel={cancelDelegation}
                          onOpenArtifact={(relPath) => openFile(relPath, { companionId: companion.companionId })}
                        />
                      ))}
                    </div>
                  )}
                </section>

                {linkedAgents.length > 0 ? (
                  <section className="companion-card">
                    <div className="companion-section-head">
                      <h3>{t("companion.cfg.src.agents")}</h3>
                    </div>
                    <div className="companion-linked-grid">
                      {linkedAgents.map((agent) => (
                        <button
                          key={agent.id}
                          type="button"
                          className="companion-linked-card"
                          style={{ textAlign: "left" }}
                          onClick={() => api.openTab(agentKey(agent.id), { dest: "companion", beside: true })}
                        >
                          <div className="companion-matter-item-head">
                            <b>{agent.title}</b>
                            <span className="tag">{agent.state}</span>
                          </div>
                          <span className="muted mono" style={{ fontSize: "var(--text-caption)" }}>
                            {agent.executor}
                          </span>
                        </button>
                      ))}
                    </div>
                  </section>
                ) : null}
              </div>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
}
