import "./companion-dest-styles.ts";
import { newCommandId } from "@ramulus/client";
import { memoryPreferenceSection, normalizeMemoryPath, renderDefaultMemoryMd } from "@ramulus/companion";
import type {
  AttachmentRef,
  CompanionMemoryFileContent,
  CompanionMemoryRun,
  CompanionMemoryTopicFile,
  CompanionRef,
  CompanionSummary,
} from "@ramulus/core";
import { formatDate, formatDateTime, formatList } from "@ramulus/i18n/runtime";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { formatUserError } from "../errors.ts";
import { useConnectionOverview } from "../host/use-connection-state.ts";
import { useLocale, useT } from "../i18n.tsx";
import { Icon, InlineFileIcon } from "../icons.tsx";
import { useShell, useTabHidden } from "../shell/context.ts";
import { newId } from "../state/ui-store.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import type { MenuItem } from "../ui/overlays.tsx";
import { SurfacePending } from "../ui/SurfacePending.tsx";
import { WizardFooter, WizardSection, WizardToggleList, WizardToggleRow } from "../ui/Wizard.tsx";
import { CompanionOfflineBanner } from "./CompanionCreateWizard.tsx";
import { sameCompanionRef, useCompanionActions, useCompanionMemory, useCompanionsDirectory } from "./use-companion.ts";
import { type MemoryEntry, useMemoryEntries } from "./use-memory-entries.ts";

type Memory = ReturnType<typeof useCompanionMemory>;

function WriteMemoryDialog({
  file,
  loaded,
  memory,
  core,
  onClose,
  onSaved,
}: {
  file: CompanionMemoryTopicFile | undefined;
  loaded: CompanionMemoryFileContent | null;
  memory: Memory;
  core: boolean;
  onClose: () => void;
  onSaved: () => void;
}) {
  const t = useT();
  const [title, setTitle] = useState(loaded?.frontmatter.title ?? file?.title ?? "");
  const preferences = core ? memoryPreferenceSection(loaded?.content ?? renderDefaultMemoryMd()) : null;
  const [content, setContent] = useState(preferences?.content ?? (core ? loaded?.content : loaded?.body) ?? "");
  const [pinned, setPinned] = useState(loaded?.frontmatter.pinned ?? false);
  const [expires, setExpires] = useState(loaded?.frontmatter.expires ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const alertRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (error) alertRef.current?.scrollIntoView({ block: "nearest" });
  }, [error]);

  const canSave = Boolean((core || title.trim()) && (content.trim() || preferences?.content));
  const save = async () => {
    if (!canSave || busy) return;
    const name = title.trim();
    // Keep the existing path on rename. Never use a new note to replace a namesake.
    const relPath = file?.relPath ?? (core ? "MEMORY.md" : (normalizeMemoryPath(name) ?? `memory/${newId("note")}.md`));
    if (
      !file &&
      memory.overview?.files.some(
        (f) => f.relPath.toLowerCase() === relPath.toLowerCase() || (!core && f.tier === "warm" && f.title === name),
      )
    ) {
      setError(t("companion.memory.duplicateName"));
      return;
    }
    setBusy(true);
    setError(null);
    const failure = await memory.writeMemory({
      tier: core ? "hot" : "warm",
      relPath,
      mode: "replace",
      content: preferences ? preferences.replace(content) : content.trim(),
      ...(!core ? { title: name, indexSummary: name, pinned, expires: expires || null } : {}),
    });
    if (failure) {
      setError(failure);
      setBusy(false);
      return;
    }
    onSaved();
    onClose();
  };

  return (
    <form
      className="wiz-form"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <div className="wiz-body">
        {!core ? (
          <WizardSection title={t("common.name")}>
            <input
              className="input"
              aria-label={t("common.name")}
              placeholder={t("companion.memory.namePlaceholder")}
              value={title}
              maxLength={160}
              disabled={busy}
              onChange={(event) => setTitle(event.target.value)}
            />
          </WizardSection>
        ) : null}
        <WizardSection title={t("companion.memory.content")}>
          <textarea
            className="input"
            aria-label={t("companion.memory.content")}
            rows={8}
            value={content}
            disabled={busy}
            placeholder={t("companion.memory.contentPlaceholder")}
            onChange={(event) => setContent(event.target.value)}
          />
        </WizardSection>
        {!core ? (
          <Disclosure variant="section" summary={t("companion.memory.options")} bodyClassName="companion-memory-list">
            <WizardToggleList>
              <WizardToggleRow
                icon="pin"
                title={t("companion.memory.pin")}
                checked={pinned}
                disabled={busy}
                onChange={setPinned}
              />
            </WizardToggleList>
            <WizardSection title={t("companion.memory.expiresOn")}>
              <input
                className="input"
                type="date"
                value={expires}
                aria-label={t("companion.memory.expiresOn")}
                disabled={busy}
                onChange={(event) => setExpires(event.target.value)}
              />
            </WizardSection>
          </Disclosure>
        ) : null}
        {error ? (
          <div ref={alertRef} className="notice err" role="alert">
            {error}
          </div>
        ) : null}
      </div>
      <WizardFooter
        onCancel={onClose}
        cancelDisabled={busy}
        primaryLabel={t("common.save")}
        primaryDisabled={!canSave}
        primaryBusy={busy}
      />
    </form>
  );
}

/** Selection stays local. Once submitted the chat outbox owns the entire
 * message, including retries and receipt checks after an interrupted connection. */
function SendFiles({ companion, online }: { companion: CompanionSummary; online: boolean }) {
  const api = useShell();
  const t = useT();
  const { setView } = useCompanionActions();
  const [pending, setPending] = useState<{ id: string; file: File }[]>([]);
  const [dragging, setDragging] = useState(false);
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const locked = useRef(false);
  const { companionId, name, status } = companion;
  const available =
    online &&
    status === "active" &&
    Boolean(api.host.client.companion?.uploadAttachment && api.host.sendCompanionOutbox);
  const tooMany = pending.length > 16;
  const stage = (selected: FileList | null) => {
    if (locked.current || !selected?.length) return;
    const added = Array.from(selected, (file) => ({ id: newId("pending"), file }));
    setPending((items) => [...items, ...added]);
    setResult(null);
  };
  const send = async () => {
    const client = api.host.client.companion;
    if (locked.current || !pending.length || tooMany || !available || !client || !api.host.sendCompanionOutbox) return;
    locked.current = true;
    setSending(true);
    const files = pending.map((item) => item.file);
    const commandId = newCommandId();
    const uploaded: AttachmentRef[] = [];
    try {
      const item = await api.host.sendCompanionOutbox(
        companionId,
        { text: files.map((file) => file.name).join(", "), mode: "steer" },
        commandId,
        {
          files,
          async prepare() {
            for (const file of files.slice(uploaded.length)) {
              const ref = await client.uploadAttachment(companionId, {
                data: file,
                name: file.name || "file",
                mime: file.type || "application/octet-stream",
                kind: file.type.startsWith("image/") ? "image" : "file",
              });
              uploaded.push(ref);
            }
            return uploaded;
          },
        },
      );
      setPending([]);
      setResult(
        item.status === "accepted"
          ? t("companion.memory.sentFiles", { name })
          : item.errorCode === "attachment_upload"
            ? t("companion.err.uploadFailed")
            : t(`companion.outbox.${item.status}`),
      );
    } catch (err) {
      // Preserve the selection if the outbox never took ownership. Otherwise
      // keep recovery in the chat so a second send cannot duplicate it.
      const queued = api.host.getState().companionOutbox?.[companionId]?.some((item) => item.commandId === commandId);
      if (queued) setPending([]);
      setResult(formatUserError(err, t));
    } finally {
      setSending(false);
      locked.current = false;
    }
  };
  return (
    <section aria-label={t("companion.memory.sendFiles")} className="companion-memory-list" aria-busy={sending}>
      <input
        ref={input}
        type="file"
        multiple
        hidden
        disabled={sending}
        onChange={(event) => {
          stage(event.target.files);
          event.target.value = "";
        }}
      />
      <button
        type="button"
        aria-label={t("comp.attachFiles")}
        disabled={sending}
        onClick={() => input.current?.click()}
        className={`companion-dropzone${dragging ? " is-drag" : ""}`}
        onDragOver={(event) => {
          event.preventDefault();
          event.stopPropagation();
          if (!sending) setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(event) => {
          event.preventDefault();
          event.stopPropagation();
          setDragging(false);
          stage(event.dataTransfer.files);
        }}
      >
        <span className="companion-dropzone-copy" style={{ textAlign: "start", overflowWrap: "anywhere" }}>
          <b>{t("companion.memory.sendFiles")}</b>
          <span className="muted">{t("companion.memory.recipient", { name })}</span>
        </span>
        <span className="btn sm">
          <Icon name="importData" cls="xs" />
          {t("comp.attachFiles")}
        </span>
      </button>
      {pending.length ? (
        <div className="companion-memory-entry">
          {pending.map(({ id, file }) => (
            <div key={id} className="companion-memory-entry-top">
              <span>{file.name}</span>
              <button
                type="button"
                className="ibtn sm"
                disabled={sending}
                aria-label={`${t("composer.materialRemove")} · ${file.name}`}
                onClick={() => setPending((items) => items.filter((item) => item.id !== id))}
              >
                <Icon name="x" cls="xs" />
              </button>
            </div>
          ))}
          {tooMany || !available ? (
            <span role="alert">
              {tooMany
                ? t("companion.memory.fileLimit")
                : status !== "active"
                  ? t(`companion.status.${status}`)
                  : t("companion.actionRequiresHost")}
            </span>
          ) : null}
          <div className="companion-page-head-acts">
            <button
              type="button"
              className="btn sm ghost"
              disabled={sending}
              onClick={() => {
                setPending([]);
                setResult(null);
              }}
            >
              {t("common.cancel")}
            </button>
            <button
              type="button"
              className="btn sm primary"
              disabled={!available || sending || tooMany}
              onClick={() => void send()}
            >
              {t(sending ? "companion.outbox.sending" : "common.send")}
            </button>
          </div>
        </div>
      ) : null}
      {result ? (
        <div role="status" className="companion-memory-entry-top">
          <span>{result}</span>
          <button type="button" className="btn sm" onClick={() => setView("talk", { companionId })}>
            {t("companion.panel.openInTalk")}
          </button>
        </div>
      ) : null}
    </section>
  );
}

export interface CompanionWorkspaceMemoryViewProps {
  companionRef?: CompanionRef | null;
}

export function CompanionWorkspaceMemoryView({ companionRef }: CompanionWorkspaceMemoryViewProps) {
  const { allCompanions, primaryCompanion } = useCompanionsDirectory();
  const companion = companionRef
    ? allCompanions.find((item) => sameCompanionRef(companionRef, item))
    : primaryCompanion;
  return companion ? (
    <MemoryPage
      key={JSON.stringify([companion.hostId, companion.dataEpoch, companion.companionId])}
      companion={companion}
    />
  ) : null;
}

function MemoryPage({ companion }: { companion: CompanionSummary }) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const conn = useConnectionOverview();
  const { companionId } = companion;
  const { openFile, openPanel } = useCompanionActions();
  const memory = useCompanionMemory(companion);
  const { overview, files, snapshots, loading, error, refresh } = memory;
  const [archived, setArchived] = useState(false);
  const [filterText, setFilterText] = useState("");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const hidden = useTabHidden();
  const editorRead = useRef<AbortController | null>(null);

  useLayoutEffect(() => {
    if (hidden) return;
    return () => editorRead.current?.abort();
  }, [hidden]);

  const q = filterText.trim().toLowerCase();
  const { entries, reading, incomplete } = useMemoryEntries(memory, archived, q);
  const monthLabel = (file: CompanionMemoryTopicFile) =>
    formatDate(new Date(`${file.topic}-01T00:00:00`), locale, { year: "numeric", month: "long" }) || file.topic;
  const disabled = !conn.online || busy || !overview || loading || Boolean(error);

  const openEditor = async (file?: CompanionMemoryTopicFile, core = file?.tier === "hot") => {
    setErrorMsg(null);
    let loaded: CompanionMemoryFileContent | null = null;
    if (file) {
      const request = new AbortController();
      editorRead.current = request;
      setBusy(true);
      try {
        loaded = await memory.readMemoryFile(file.relPath, request.signal);
        if (request.signal.aborted) return;
        if (!loaded) {
          setErrorMsg(t("companion.actionRequiresHost"));
          return;
        }
      } catch (err) {
        if (!request.signal.aborted) setErrorMsg(formatUserError(err, t));
        return;
      } finally {
        editorRead.current = null;
        setBusy(false);
      }
    }
    api.overlays.dialog(
      (close) => (
        <WriteMemoryDialog
          file={file}
          loaded={loaded}
          memory={memory}
          core={core}
          onClose={close}
          onSaved={() => {
            setArchived(false);
            setFilterText("");
            api.overlays.toast(t("companion.memory.saved"), { kind: "ok" });
          }}
        />
      ),
      { title: core ? t("companion.memory.tier.hot") : file ? file.title : t("companion.memory.new"), cls: "wiz" },
    );
  };

  const run = async (action: () => Promise<string | null>) => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const failure = await action();
      if (failure) api.overlays.toast(failure, { kind: "err" });
    } finally {
      setBusy(false);
    }
  };

  const forget = async ({ file, target, title, summary, monthCount }: MemoryEntry) => {
    if (!target || disabled) return;
    const ok = await api.overlays.confirm({
      title: t("companion.memory.deleteConfirm", { title }),
      body: monthCount ? (
        <div className="companion-memory-list" style={{ overflowWrap: "anywhere" }}>
          {summary && <span>{summary}</span>}
          <span>{t("companion.memory.forgetEntry", { month: monthLabel(file), count: monthCount })}</span>
        </div>
      ) : (
        t("companion.memory.deleteBody")
      ),
      ok: t("companion.memory.forget"),
      danger: true,
      focusCancel: true,
    });
    if (!ok) return;
    await run(async () => {
      let deletedRunId: string | undefined;
      const failure = await memory.deleteMemory(target, (id) => {
        deletedRunId = id;
      });
      if (failure) {
        if (monthCount) void refresh();
        return failure;
      }
      const runId = deletedRunId;
      const state = api.host.getState();
      const snapshot =
        state.companionMemoryRuns?.[companionId]?.find((item) => item.runId === runId) ??
        state.companionHotMemory?.[companionId]?.overview?.recentRuns.find((item) => item.runId === runId) ??
        (monthCount && runId ? { runId, changedFiles: [file.relPath] } : null);
      api.overlays.toast(t("companion.memory.deleted"), {
        kind: "ok",
        ...(snapshot
          ? { action: { label: t("common.undo"), run: () => void restore(snapshot, monthCount ? title : undefined) } }
          : {}),
      });
      return null;
    });
  };

  const showActions = (anchor: HTMLElement, { file, line }: MemoryEntry) => {
    const items: MenuItem[] = [
      {
        label: t("context.drawer.openFile"),
        icon: "file",
        sub: file.relPath,
        run: () => openFile(file.relPath, { companionId, ...(line ? { line } : {}) }),
      },
    ];
    if (file.tier === "warm") {
      items.push(
        {
          label: file.pinned ? t("companion.memory.unpin") : t("companion.memory.pin"),
          icon: "pin",
          disabled,
          run: () => void run(() => memory.pinMemory(file.relPath, !file.pinned)),
        },
        {
          label: t("companion.matters.archive"),
          icon: "archive",
          disabled,
          run: () => void run(() => memory.archiveMemory(file.relPath)),
        },
      );
    }
    api.overlays.menu(anchor, items, { align: "end" });
  };

  const restore = async (
    snapshot: Pick<CompanionMemoryRun, "runId" | "changedFiles" | "restoreScope">,
    entryTitle?: string,
  ) => {
    const files = formatList(snapshot.changedFiles, locale);
    if (
      await api.overlays.confirm({
        title: t("companion.memory.restoreConfirm"),
        body: entryTitle
          ? t("companion.memory.restoreEntry", { title: entryTitle, files })
          : snapshot.restoreScope === "archive_entry"
            ? t("companion.memory.restoreSingle", { files })
            : t("companion.memory.restoreBody", { files }),
        ok: t("companion.memory.compact.rollback"),
        danger: !entryTitle && snapshot.restoreScope !== "archive_entry",
        focusCancel: true,
      })
    ) {
      await run(() => memory.rollbackMemoryRun(snapshot.runId));
    }
  };

  return (
    <div className="companion-doc-scroll">
      <div className="companion-doc">
        {!conn.online ? (
          <CompanionOfflineBanner message={conn.tipText || conn.statusText || t("companion.hostOfflineBanner")} />
        ) : null}
        <header className="companion-page-head">
          <div>
            <div className="eyebrow">
              <Icon name="lock" cls="xs" />
              <span>{t("companion.panel.memoryPrivateBadge")}</span>
            </div>
            <h1>{t("companion.memory")}</h1>
            <p className="lead">{t("companion.memory.lead")}</p>
          </div>
          <div className="companion-page-head-acts">
            <button
              type="button"
              className="ibtn"
              aria-label={t("companion.action.refresh")}
              data-tip={t("companion.action.refresh")}
              disabled={loading || busy}
              onClick={() => void refresh()}
            >
              <Icon name="reload" cls="sm" />
            </button>
            <button type="button" className="btn primary sm" disabled={disabled} onClick={() => void openEditor()}>
              <Icon name="plus" cls="xs" />
              <span>{t("companion.memory.new")}</span>
            </button>
          </div>
        </header>
        {errorMsg || error ? (
          <div className="notice err" role="alert">
            <span>{errorMsg ?? error}</span>
            <button
              type="button"
              className="btn xs ghost"
              disabled={loading}
              onClick={() => {
                setErrorMsg(null);
                void refresh();
              }}
            >
              {t("common.retry")}
            </button>
          </div>
        ) : null}

        <section className="companion-card" aria-label={t("companion.memory")} aria-busy={busy || loading}>
          <div className="companion-section-head">
            {q ? (
              <b>{t("companion.memory.searchAll")}</b>
            ) : (
              <fieldset className="seg" aria-label={t("companion.memory")}>
                <button type="button" aria-pressed={!archived} onClick={() => setArchived(false)}>
                  {t("companion.memory.current")}
                </button>
                <button type="button" aria-pressed={archived} onClick={() => setArchived(true)}>
                  {t("companion.memory.tier.archive")}
                </button>
              </fieldset>
            )}
            <input
              type="search"
              className="input companion-memory-search"
              aria-label={t("companion.memory.search")}
              value={filterText}
              placeholder={t("companion.memory.search")}
              onChange={(e) => setFilterText(e.target.value)}
            />
          </div>
          {incomplete ? (
            <div className="notice err" role="alert">
              <span>{t("companion.memory.partial")}</span>
              <button type="button" className="btn xs ghost" disabled={loading} onClick={() => void refresh()}>
                {t("common.retry")}
              </button>
            </div>
          ) : null}
          {reading || (loading && !overview) ? <SurfacePending variant="lines" labelKey="file.loading" /> : null}
          {!entries.length ? (
            overview && !reading && !incomplete ? (
              <div className="empty-note">
                {t(
                  q
                    ? "companion.memory.noResults"
                    : archived
                      ? "companion.memory.noArchive"
                      : "companion.memory.emptyBody",
                )}
              </div>
            ) : null
          ) : (
            <div className="companion-memory-list">
              {entries.map((entry) => {
                const { file, title, summary, target, line } = entry;
                return (
                  <article
                    key={target ?? file.relPath + (line ?? "")}
                    aria-label={title}
                    className={`companion-memory-entry${file.pinned ? " is-pinned" : ""}`}
                  >
                    <div className="companion-memory-entry-top">
                      <div className="companion-memory-badges">
                        {file.secretWarning ? <Icon name="shield" cls="xs" /> : null}
                        <b>{title}</b>
                        {file.tier === "archive" && entry.monthCount ? (
                          <span className="tag">
                            {t("companion.memory.archivedMonth", { month: monthLabel(file) })}
                          </span>
                        ) : null}
                        {file.pinned ? <span className="tag">{t("companion.memory.pinned")}</span> : null}
                        {file.expires ? (
                          <span className="tag">
                            {t("companion.memory.expires", {
                              date: formatDate(new Date(`${file.expires}T00:00:00`), locale),
                            })}
                          </span>
                        ) : null}
                      </div>
                      <div className="companion-page-head-acts">
                        {file.tier !== "archive" ? (
                          <button
                            type="button"
                            className="btn xs ghost"
                            disabled={disabled}
                            onClick={() => void openEditor(file)}
                          >
                            {t("common.edit")}
                          </button>
                        ) : null}
                        {target ? (
                          <button
                            type="button"
                            className="btn xs ghost"
                            disabled={disabled}
                            onClick={() => void forget(entry)}
                          >
                            {t("companion.memory.forget")}
                          </button>
                        ) : null}
                        {file.tier === "warm" ? (
                          <button
                            type="button"
                            className="ibtn sm"
                            aria-label={t("common.more")}
                            data-tip={t("common.more")}
                            onClick={(event) => showActions(event.currentTarget, entry)}
                          >
                            <Icon name="more" cls="xs" />
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="ibtn sm"
                            aria-label={t("context.drawer.openFile")}
                            data-tip={t("context.drawer.openFile")}
                            onClick={() => openFile(file.relPath, { companionId, ...(line ? { line } : {}) })}
                          >
                            <Icon name="file" cls="xs" />
                          </button>
                        )}
                      </div>
                    </div>
                    {summary ? <p>{summary}</p> : null}
                    {file.tier === "archive" && !target && !reading && !file.secretWarning ? (
                      <span className="muted">{t("companion.memory.archiveReadOnly")}</span>
                    ) : null}
                  </article>
                );
              })}
            </div>
          )}
        </section>

        {snapshots.length > 0 ? (
          <Disclosure variant="card" summary={t("companion.memory.history")} bodyClassName="companion-memory-list">
            {snapshots.map((snapshot) => (
              <div key={snapshot.runId} className="companion-memory-entry-top">
                <div className="companion-memory-version">
                  <b>{formatDateTime(snapshot.createdAt, locale)}</b>
                  <span className="muted">
                    {snapshot.restoreScope === "archive_entry"
                      ? t("companion.memory.singleNote")
                      : formatList(snapshot.changedFiles, locale)}
                  </span>
                </div>
                <button type="button" className="btn xs" disabled={disabled} onClick={() => void restore(snapshot)}>
                  <Icon name="undo" cls="xs" />
                  <span>{t("companion.memory.compact.rollback")}</span>
                </button>
              </div>
            ))}
          </Disclosure>
        ) : null}

        <Disclosure variant="card" summary={t("common.more")} bodyClassName="companion-memory-list">
          <div className="companion-page-head-acts">
            {!files.some((file) => file.tier === "hot") ? (
              <button
                type="button"
                className="btn sm"
                disabled={disabled}
                onClick={() =>
                  void openEditor(
                    overview?.files.find((file) => file.tier === "hot"),
                    true,
                  )
                }
              >
                {t("companion.memory.tier.hot")}
              </button>
            ) : null}
            <button
              type="button"
              className="btn sm"
              disabled={disabled}
              onClick={() => void run(() => memory.organizeMemory("sweep"))}
            >
              {t("companion.memory.sweep")}
            </button>
            <button
              type="button"
              className="btn sm"
              disabled={disabled}
              onClick={() => void run(() => memory.organizeMemory("extract"))}
            >
              <Icon name="spark" cls="xs" />
              <span>{t("companion.memory.compact.run")}</span>
            </button>
          </div>
          <div className="companion-section-head">
            <div>
              <h2>{t("companion.inspector.fileTree")}</h2>
              <span className="muted mono" style={{ fontSize: "var(--text-caption)", overflowWrap: "anywhere" }}>
                {companion.workspacePath}
              </span>
            </div>
            <div className="companion-page-head-acts">
              <button
                type="button"
                className="btn xs ghost"
                onClick={() => openFile("MEMORY.md", { companionId: companion.companionId })}
              >
                <InlineFileIcon path="MEMORY.md" />
                <span>MEMORY.md</span>
              </button>
              <button
                type="button"
                className="btn xs ghost"
                onClick={() => openFile("SOUL.md", { companionId: companion.companionId })}
              >
                <InlineFileIcon path="SOUL.md" />
                <span>SOUL.md</span>
              </button>
              <button
                type="button"
                className="btn xs ghost"
                onClick={() => openFile("AGENTS.md", { companionId: companion.companionId })}
              >
                <InlineFileIcon path="AGENTS.md" />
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

          <SendFiles companion={companion} online={conn.online} />
        </Disclosure>
      </div>
    </div>
  );
}
