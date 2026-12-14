import "./companion-dest-styles.ts";
import type {
  CompanionCompactionProposal,
  CompanionMemoryConfidence,
  CompanionMemoryEntry,
  CompanionMemoryImportance,
  CompanionMemoryTier,
  CompanionRef,
} from "@ramulus/core";
import { useMemo, useRef, useState } from "react";
import { useConnectionOverview } from "../host/use-connection-state.ts";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useShell } from "../shell/context.ts";
import { WizardFooter, WizardSection } from "../ui/Wizard.tsx";
import { CompanionOfflineBanner } from "./CompanionCreateWizard.tsx";
import {
  rawCompanionId,
  resolveCompanionFromList,
  useCompanionActions,
  useCompanionMemory,
  useCompanionSummary,
  useCompanionsDirectory,
} from "./use-companion.ts";

const MEMORY_TIERS: readonly CompanionMemoryTier[] = ["hot", "warm", "archive"];
const MEMORY_IMPORTANCE: readonly CompanionMemoryImportance[] = ["critical", "high", "normal", "ephemeral"];
const MEMORY_CONFIDENCE: readonly CompanionMemoryConfidence[] = ["user_confirmed", "observed", "inferred"];

function UpsertMemoryDialog({
  initialTier,
  existing,
  onSave,
  onClose,
}: {
  initialTier: CompanionMemoryTier;
  existing?: CompanionMemoryEntry | undefined;
  onSave: (input: {
    tier: CompanionMemoryTier;
    topic: string;
    text: string;
    importance: CompanionMemoryImportance;
    confidence: CompanionMemoryConfidence;
    supersedes?: string;
  }) => Promise<boolean>;
  onClose: () => void;
}) {
  const t = useT();
  const [memTier, setMemTier] = useState<CompanionMemoryTier>(existing?.tier ?? initialTier);
  const [topic, setTopic] = useState(existing?.topic ?? "");
  const [text, setText] = useState(existing?.text ?? "");
  const [importance, setImportance] = useState<CompanionMemoryImportance>(existing?.importance ?? "normal");
  const [confidence, setConfidence] = useState<CompanionMemoryConfidence>(existing?.confidence ?? "user_confirmed");
  const [busy, setBusy] = useState(false);

  return (
    <div className="wiz-body">
      <WizardSection title={t("companion.memory")}>
        <fieldset className="seg" aria-label={t("companion.memory")}>
          {MEMORY_TIERS.map((tierOpt) => (
            <button key={tierOpt} type="button" aria-pressed={memTier === tierOpt} onClick={() => setMemTier(tierOpt)}>
              {t(`companion.memory.tier.${tierOpt}`)}
            </button>
          ))}
        </fieldset>
      </WizardSection>

      <WizardSection title={t("companion.memory.namePlaceholder")}>
        <input className="input" value={topic} onChange={(e) => setTopic(e.target.value)} />
      </WizardSection>

      <WizardSection title={t("companion.memory.contentPlaceholder")}>
        <textarea className="input" rows={4} value={text} onChange={(e) => setText(e.target.value)} />
      </WizardSection>

      <WizardSection title={t("companion.memory.imp.normal")}>
        <fieldset className="seg" aria-label={t("companion.memory.imp.normal")}>
          {MEMORY_IMPORTANCE.map((imp) => (
            <button key={imp} type="button" aria-pressed={importance === imp} onClick={() => setImportance(imp)}>
              {t(`companion.memory.imp.${imp}`)}
            </button>
          ))}
        </fieldset>
      </WizardSection>

      <WizardSection title={t("companion.memory.conf.user_confirmed")}>
        <fieldset className="seg" aria-label={t("companion.memory.conf.user_confirmed")}>
          {MEMORY_CONFIDENCE.map((conf) => (
            <button key={conf} type="button" aria-pressed={confidence === conf} onClick={() => setConfidence(conf)}>
              {t(`companion.memory.conf.${conf}`)}
            </button>
          ))}
        </fieldset>
      </WizardSection>

      <WizardFooter
        onCancel={onClose}
        primaryType="button"
        primaryLabel={t("common.save")}
        primaryDisabled={!topic.trim() || !text.trim() || busy}
        onPrimary={() => {
          if (!topic.trim() || !text.trim()) return;
          setBusy(true);
          void onSave({
            tier: memTier,
            topic: topic.trim(),
            text: text.trim(),
            importance,
            confidence,
            ...(existing?.id ? { supersedes: existing.id } : {}),
          })
            .then((ok) => {
              if (ok) onClose();
            })
            .finally(() => setBusy(false));
        }}
      />
    </div>
  );
}

const HOT_MEMORY_BUDGET_BYTES = 4096;

function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

export interface CompanionWorkspaceMemoryViewProps {
  companionRef?: CompanionRef | null;
}

export function CompanionWorkspaceMemoryView({ companionRef }: CompanionWorkspaceMemoryViewProps) {
  const api = useShell();
  const t = useT();
  const conn = useConnectionOverview();

  const { allCompanions, primaryCompanion } = useCompanionsDirectory();
  const summaryState = useCompanionSummary(companionRef);
  const companion = summaryState.companion ?? resolveCompanionFromList(allCompanions, companionRef, primaryCompanion?.companionId) ?? null;
  const companionId = companion?.companionId ?? (companionRef ? rawCompanionId(companionRef.companionId) : null);
  const { exec, openFile, openPanel } = useCompanionActions();

  const [tier, setTier] = useState<CompanionMemoryTier | "all">("all");
  const [search, setSearch] = useState("");
  const [draggingInbox, setDraggingInbox] = useState(false);
  const [secretError, setSecretError] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [busyCompaction, setBusyCompaction] = useState(false);
  const [conflictChoices, setConflictChoices] = useState<
    Record<string, Record<string, "keep_existing" | "accept_incoming" | "keep_both">>
  >({});

  const inboxInputRef = useRef<HTMLInputElement>(null);

  const {
    entries,
    hotMemory,
    compactions,
    loading: memLoading,
    error: memError,
    refresh: refreshMem,
    upsertMemory,
    pinMemory,
    forgetMemory,
    compactRun,
    compactApply,
    compactRollback,
  } = useCompanionMemory(companionId, {
    ...(tier !== "all" ? { tier } : {}),
    ...(search.trim() ? { q: search.trim() } : {}),
  });

  const hotUsedBytes = useMemo(() => {
    if (hotMemory?.markdown) return utf8Bytes(hotMemory.markdown);
    return entries.filter((e) => e.tier === "hot").reduce((sum, e) => sum + utf8Bytes(`${e.topic}\n${e.text}`), 0);
  }, [entries, hotMemory?.markdown]);

  const hotRatio = Math.min(1, hotUsedBytes / HOT_MEMORY_BUDGET_BYTES);
  const hotPct = Math.min(100, Math.round(hotRatio * 100));

  const openUpsertMemoryDialog = (existing?: CompanionMemoryEntry) => {
    api.overlays.dialog(
      (close) => (
        <UpsertMemoryDialog
          initialTier={tier === "all" ? "warm" : tier}
          existing={existing}
          onClose={close}
          onSave={async (input) => {
            setSecretError(null);
            setErrorMsg(null);
            const res = await upsertMemory(input);
            if (res.error) {
              if (res.error.toLowerCase().includes("secret")) {
                setSecretError(t("companion.memory.secretBlocked"));
              } else {
                setErrorMsg(res.error);
              }
              return false;
            }
            return true;
          }}
        />
      ),
      { title: existing ? t("common.edit") : t("companion.memory.upsert"), cls: "wiz" },
    );
  };

  const handleRunCompaction = async (dryRun: boolean) => {
    setBusyCompaction(true);
    setErrorMsg(null);
    try {
      const res = await compactRun(dryRun);
      if (res.error) setErrorMsg(res.error);
    } finally {
      setBusyCompaction(false);
    }
  };

  const handleUploadInbox = async (files: FileList | null) => {
    if (!files || files.length === 0 || !companionId) return;
    setErrorMsg(null);
    const companionUploadFn = api.host.client.companion?.uploadAttachment;
    const targetWs = (api.host.getState().workspaces ?? [])[0]?.id ?? "";
    const wsUploadFn = api.host.client.uploadAttachment;
    if (!companionUploadFn && (!wsUploadFn || !targetWs)) {
      setErrorMsg(t("companion.actionRequiresHost"));
      return;
    }
    try {
      const uploaded = [];
      for (const file of Array.from(files)) {
        const isImg = file.type.startsWith("image/");
        const payload = {
          data: file,
          name: file.name || "file",
          mime: file.type || "application/octet-stream",
          kind: isImg ? ("image" as const) : ("file" as const),
        };
        const ref = companionUploadFn
          ? await companionUploadFn(companionId, payload)
          : wsUploadFn
            ? await wsUploadFn(targetWs, payload)
            : undefined;
        if (ref) uploaded.push(ref);
      }
      if (uploaded.length > 0) {
        const res = await exec("companion.send", {
          companionId,
          text: uploaded.map((a) => a.name).join(", "),
          attachments: uploaded,
          mode: "queue",
        });
        if (res.error) setErrorMsg(res.error);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : t("companion.err.uploadFailed"));
    } finally {
      if (inboxInputRef.current) inboxInputRef.current.value = "";
    }
  };

  if (!companion) return null;

  return (
    <div className="companion-doc-scroll">
      <div className="companion-doc">
        {!conn.online ? (
          <CompanionOfflineBanner message={conn.tipText || conn.statusText || t("companion.hostOfflineBanner")} />
        ) : null}

        <header className="companion-page-head">
          <div>
            <div className="eyebrow">
              <Icon name="folder" cls="xs" />
              <span>{t("companion.view.workspace")}</span>
            </div>
            <h1>{t("companion.workspace")}</h1>
            <p className="lead">{t("companion.memory.lead")}</p>
          </div>
          <div className="companion-page-head-acts">
            <button
              type="button"
              className="btn sm"
              onClick={() => {
                void refreshMem();
              }}
            >
              <Icon name="reload" cls="xs" />
              <span>{t("companion.action.refresh")}</span>
            </button>
            <button type="button" className="btn primary sm" onClick={() => openUpsertMemoryDialog()}>
              <Icon name="plus" cls="xs" />
              <span>{t("companion.memory.upsert")}</span>
            </button>
          </div>
        </header>

        {secretError ? (
          <div className="companion-secret-alert" role="alert">
            <Icon name="shield" cls="xs" />
            <span style={{ flex: 1 }}>{secretError}</span>
            <button type="button" className="btn xs ghost" onClick={() => setSecretError(null)}>
              {t("common.close")}
            </button>
          </div>
        ) : null}

        {errorMsg || memError ? (
          <div className="notice err" role="alert">
            <span>{errorMsg ?? memError}</span>
            {errorMsg ? (
              <button type="button" className="btn xs ghost" onClick={() => setErrorMsg(null)}>
                {t("common.close")}
              </button>
            ) : null}
          </div>
        ) : null}

        {/* 1. Hot Memory Health Card & Compaction */}
        <section className="companion-memory-health">
          <div className="companion-memory-health-top">
            <div>
              <h2>{t("companion.memory.hotBudget", { used: hotUsedBytes, limit: HOT_MEMORY_BUDGET_BYTES })}</h2>
              <span className="muted" style={{ fontSize: "var(--text-caption)" }}>
                MEMORY.md ({formatBytes(hotUsedBytes)} / 4.0 KiB)
              </span>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <span className={`tag num${hotRatio >= 1 ? " err" : hotRatio >= 0.8 ? " att" : " ok"}`}>
                {formatBytes(hotUsedBytes)} / 4.0 KiB ({hotPct}%)
              </span>
              <button
                type="button"
                className="btn sm"
                disabled={busyCompaction}
                onClick={() => void handleRunCompaction(true)}
              >
                {t("companion.memory.compact.dryRun")}
              </button>
              <button
                type="button"
                className="btn sm primary"
                disabled={busyCompaction}
                onClick={() => void handleRunCompaction(false)}
              >
                <Icon name="spark" cls="xs" />
                <span>{t("companion.memory.compact.run")}</span>
              </button>
            </div>
          </div>

          <div className="companion-budget-track">
            <div
              className="companion-budget-fill"
              data-status={hotRatio >= 1 ? "over_100" : hotRatio >= 0.8 ? "warn_80" : "ok"}
              style={{ width: `${hotPct}%` }}
            />
          </div>
        </section>

        {/* 2. Semantic Compaction Proposals & Diff Review */}
        {compactions.length > 0 ? (
          <section className="companion-card">
            <div className="companion-section-head">
              <h2>{t("companion.memory.compact.title")}</h2>
              <span className="tag num">{compactions.length}</span>
            </div>
            {compactions.map((prop: CompanionCompactionProposal) => {
              const resolutions = conflictChoices[prop.proposalId] ?? {};
              return (
                <div key={prop.proposalId} className="companion-card is-subtle" style={{ padding: 12 }}>
                  <div className="companion-section-head">
                    <div>
                      <b>{t("companion.memory.compact.mergedCount", { n: prop.mergedCount })}</b>
                      <div className="muted" style={{ fontSize: "var(--text-caption)" }}>
                        {t(`companion.memory.compact.status.${prop.status}`)} ·{" "}
                        {t("companion.memory.compact.archivedCount", { n: prop.deterministicArchivedIds.length })}
                      </div>
                    </div>
                    <div style={{ display: "flex", gap: 6 }}>
                      {prop.status === "pending" ? (
                        <button
                          type="button"
                          className="btn sm primary"
                          onClick={() => void compactApply(prop.proposalId, resolutions)}
                        >
                          {t("companion.memory.compact.apply")}
                        </button>
                      ) : null}
                      {prop.status === "applied" ? (
                        <button type="button" className="btn sm" onClick={() => void compactRollback(prop.proposalId)}>
                          <Icon name="undo" cls="xs" />
                          <span>{t("companion.memory.compact.rollback")}</span>
                        </button>
                      ) : null}
                    </div>
                  </div>

                  {prop.conflicts.length > 0 ? (
                    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                      <span className="muted" style={{ fontSize: "var(--text-caption)" }}>
                        {t("companion.memory.compact.conflicts", { n: prop.conflicts.length })}
                      </span>
                      {prop.conflicts.map((conflict) => {
                        const chosen = resolutions[conflict.conflictId] ?? "keep_existing";
                        return (
                          <div key={conflict.conflictId} className="companion-memory-entry">
                            <div className="companion-memory-entry-top">
                              <b>{conflict.existing.topic}</b>
                              <div className="seg">
                                <button
                                  type="button"
                                  aria-pressed={chosen === "keep_existing"}
                                  onClick={() =>
                                    setConflictChoices((prev) => ({
                                      ...prev,
                                      [prop.proposalId]: {
                                        ...(prev[prop.proposalId] ?? {}),
                                        [conflict.conflictId]: "keep_existing",
                                      },
                                    }))
                                  }
                                >
                                  {t("companion.memory.compact.keepExisting")}
                                </button>
                                <button
                                  type="button"
                                  aria-pressed={chosen === "accept_incoming"}
                                  onClick={() =>
                                    setConflictChoices((prev) => ({
                                      ...prev,
                                      [prop.proposalId]: {
                                        ...(prev[prop.proposalId] ?? {}),
                                        [conflict.conflictId]: "accept_incoming",
                                      },
                                    }))
                                  }
                                >
                                  {t("companion.memory.compact.acceptIncoming")}
                                </button>
                                <button
                                  type="button"
                                  aria-pressed={chosen === "keep_both"}
                                  onClick={() =>
                                    setConflictChoices((prev) => ({
                                      ...prev,
                                      [prop.proposalId]: {
                                        ...(prev[prop.proposalId] ?? {}),
                                        [conflict.conflictId]: "keep_both",
                                      },
                                    }))
                                  }
                                >
                                  {t("companion.memory.compact.keepBoth")}
                                </button>
                              </div>
                            </div>
                            <span className="muted" style={{ fontSize: "var(--text-caption)" }}>
                              {conflict.reason}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  ) : null}

                  {prop.fileDiffs.length > 0 ? (
                    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                      {prop.fileDiffs.map((diff) => (
                        <div key={diff.filePath}>
                          <div className="muted mono" style={{ fontSize: "var(--text-caption)", marginBottom: 4 }}>
                            {diff.filePath}
                          </div>
                          <div className="companion-compaction-diff">
                            <pre className="companion-compaction-pane is-old">{diff.oldText}</pre>
                            <pre className="companion-compaction-pane is-new">{diff.newText}</pre>
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </section>
        ) : null}

        {/* 3. Three-Tier Memory Browser */}
        <section className="companion-card">
          <div className="companion-section-head">
            <h2>{t("companion.memory")}</h2>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
              <div className="seg">
                {(["all", "hot", "warm", "archive"] as const).map((tierVal) => (
                  <button key={tierVal} type="button" aria-pressed={tier === tierVal} onClick={() => setTier(tierVal)}>
                    {tierVal === "all" ? t("companion.studio.cat.all") : t(`companion.memory.tier.${tierVal}`)}
                  </button>
                ))}
              </div>
              <input
                className="input"
                style={{ width: 200, height: 32 }}
                value={search}
                placeholder={t("companion.memory.search")}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
          </div>

          {memLoading && entries.length === 0 ? (
            <div className="empty-note">{t("conv.loading")}</div>
          ) : entries.length === 0 ? (
            <div className="empty-note">{t("companion.memory.emptyBody")}</div>
          ) : (
            <div className="companion-memory-list">
              {entries.map((entry) => (
                <article key={entry.id} className={`companion-memory-entry${entry.pinned ? " is-pinned" : ""}`}>
                  <div className="companion-memory-entry-top">
                    <div className="companion-memory-badges">
                      <b>{entry.topic}</b>
                      <span className="tag">{t(`companion.memory.tier.${entry.tier}`)}</span>
                      {entry.pinned ? <span className="tag ok">{t("companion.memory.pinned")}</span> : null}
                      <span className="tag">{t(`companion.memory.imp.${entry.importance}`)}</span>
                    </div>
                    <div style={{ display: "flex", gap: 6 }}>
                      <button
                        type="button"
                        className="btn xs ghost"
                        onClick={() => void pinMemory(entry.id, !entry.pinned)}
                      >
                        <Icon name="pin" cls="xs" />
                        <span>{entry.pinned ? t("companion.memory.unpin") : t("companion.memory.pin")}</span>
                      </button>
                      <button type="button" className="btn xs ghost" onClick={() => openUpsertMemoryDialog(entry)}>
                        <Icon name="edit" cls="xs" />
                      </button>
                      <button type="button" className="btn xs danger ghost" onClick={() => void forgetMemory(entry.id)}>
                        <Icon name="trash" cls="xs" />
                      </button>
                    </div>
                  </div>
                  <p style={{ fontSize: "var(--text-nav)", lineHeight: 1.5, whiteSpace: "pre-wrap" }}>{entry.text}</p>
                </article>
              ))}
            </div>
          )}
        </section>

        {/* 4. Companion Directory Shortcuts & inbox/ Dropzone (reuses Workbench FilesPanel + FileView) */}
        <section className="companion-card">
          <div className="companion-section-head">
            <div>
              <h2>{t("companion.inspector.fileTree")}</h2>
              <span className="muted mono" style={{ fontSize: "var(--text-caption)" }}>
                {companion.workspacePath}
              </span>
            </div>
            <div className="companion-page-head-acts">
              <button
                type="button"
                className="btn xs ghost"
                onClick={() => openFile("MEMORY.md", { companionId: companion.companionId })}
              >
                <Icon name="file" cls="xs" />
                <span>MEMORY.md</span>
              </button>
              <button type="button" className="btn xs ghost" onClick={() => openFile("SOUL.md", { companionId: companion.companionId })}>
                <Icon name="file" cls="xs" />
                <span>SOUL.md</span>
              </button>
              <button
                type="button"
                className="btn xs ghost"
                onClick={() => openFile("AGENTS.md", { companionId: companion.companionId })}
              >
                <Icon name="file" cls="xs" />
                <span>AGENTS.md</span>
              </button>
              <button
                type="button"
                className="btn sm"
                onClick={() => {
                  openPanel("files");
                  api.setRight(true);
                }}
              >
                <Icon name="folderOpen" cls="xs" />
                <span>{t("companion.panel.files")}</span>
              </button>
            </div>
          </div>

          <label
            className={`companion-dropzone${draggingInbox ? " is-drag" : ""}`}
            onDragOver={(e) => {
              e.preventDefault();
              setDraggingInbox(true);
            }}
            onDragLeave={() => setDraggingInbox(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDraggingInbox(false);
              void handleUploadInbox(e.dataTransfer.files);
            }}
          >
            <div>
              <b>inbox/</b>
              <div className="muted" style={{ fontSize: "var(--text-caption)" }}>
                {t("comp.attachFiles")}
              </div>
            </div>
            <div>
              <input
                ref={inboxInputRef}
                type="file"
                multiple
                hidden
                onChange={(e) => void handleUploadInbox(e.target.files)}
              />
              <span className="btn sm">
                <Icon name="importData" cls="xs" />
                <span>{t("comp.attachFiles")}</span>
              </span>
            </div>
          </label>
        </section>
      </div>
    </div>
  );
}
