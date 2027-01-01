import {
  type PluginDraft,
  pluginSourceChanges,
  pluginSourceEntry,
  pluginSourceLimits,
  verifyPluginBundle,
} from "@ramulus/core";
import { formatList } from "@ramulus/i18n/runtime";
import { type ComponentType, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { resolveShortcutEvent } from "../state/shortcuts.ts";
import { useShortcutChord, useUi } from "../state/ui-store.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { useOverlays } from "../ui/overlays.tsx";
import type { EditorInput } from "./CodeEditor.tsx";
import { hashSource } from "./community-files.ts";
import { type PluginTarget, sendPlugin, usePluginMutation } from "./connection.ts";
import { DraftFiles } from "./DraftFiles.tsx";
import { cacheKey, forgetEditor, hasUnsavedSource, localEdits } from "./draft-edits.ts";
import { PackageUpdate } from "./PackageUpdate.tsx";
import { PluginDiff } from "./PluginDiff.tsx";
import { PluginProblem } from "./PluginView.tsx";
import { SourceProvenance } from "./SourceProvenance.tsx";
import { compareSources, type Review, ReviewChanges } from "./SourceReview.tsx";
import { ComparePluginFile, ExportSource } from "./SourceTransfer.tsx";
import { type SourceEditor as Editor, editorText, fileText, sourcePosition } from "./source-editor.ts";
import {
  changedFile,
  forkProject,
  included,
  prepareProject,
  type SourceFile,
  type SourceProject,
  savedProject,
  selectSource,
  sourceProject,
} from "./source-project.ts";

function SourceExcerpt({ text, problem, onLocated }: { text: string } & Pick<EditorInput, "problem" | "onLocated">) {
  const mark = useRef<HTMLSpanElement>(null);
  const range = problem && sourcePosition(text, problem);
  useLayoutEffect(() => {
    if (onLocated && mark.current) {
      mark.current.focus({ preventScroll: true });
      mark.current.scrollIntoView({ block: "center", inline: "nearest" });
      onLocated();
    }
  });
  return (
    <pre className="plugin-source" dir="ltr">
      {range ? (
        <>
          {text.slice(0, range.from)}
          <span className="plugin-warning" tabIndex={-1} ref={mark}>
            {text.slice(range.from, range.to) || " "}
          </span>
          {text.slice(range.to)}
        </>
      ) : (
        text
      )}
    </pre>
  );
}

function DraftEditor({ path, value, disabled, problem, change, onLocated }: Omit<EditorInput, "fallback">) {
  const t = useT();
  const [plain, setPlain] = useState(false);
  const [Editor, setComponent] = useState<ComponentType<EditorInput> | null>(null);
  const code = /\.(tsx?|js)$/i.test(path) && value.length <= 350000;
  useEffect(() => {
    if (plain || !code || Editor) return;
    let active = true;
    void import("./CodeEditor.tsx")
      .then((module) => {
        if (active) setComponent(() => module.CodeEditor);
      })
      .catch(() => {
        if (active) setPlain(true);
      });
    return () => {
      active = false;
    };
  }, [code, plain, Editor]);
  const textarea = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = textarea.current;
    if (!el || disabled || !onLocated || !problem || (code && !plain)) return;
    const { anchor } = sourcePosition(el.value, problem);
    el.focus();
    el.setSelectionRange(anchor, anchor);
    el.scrollTop = (problem.line - 0.5) * Number.parseFloat(getComputedStyle(el).lineHeight) - el.clientHeight / 2;
    onLocated();
  });
  if (code && !plain && Editor)
    return (
      <Editor
        path={path}
        value={value}
        change={change}
        disabled={disabled}
        problem={problem}
        onLocated={onLocated}
        fallback={() => setPlain(true)}
      />
    );
  return (
    <>
      <textarea
        ref={textarea}
        className="input plugin-editor"
        aria-label={path}
        value={value}
        spellCheck={false}
        dir="ltr"
        disabled={disabled}
        onFocus={() => {
          if (code && !Editor) setPlain(true);
        }}
        onChange={(e) => change(e.currentTarget.value)}
      />
      {code && plain ? (
        <button type="button" className="btn xs ghost" disabled={disabled} onClick={() => setPlain(false)}>
          {t("plugins.codeEditor")}
        </button>
      ) : null}
    </>
  );
}

export { forgetEditor, hasUnsavedSource } from "./draft-edits.ts";

type Props = {
  target: PluginTarget;
  draft: PluginDraft;
  askAgent?: ((draft: PluginDraft) => void) | undefined;
  offline: boolean;
  refresh: () => void;
  openCopy?: ((id: string) => void) | undefined;
  /** An Agent source is read-only. Editing begins on the new identity. */
  copyToLibrary?: ((id: string) => void) | undefined;
};

/** A starter is one revision. Never build a table before its companion page is available. */
export async function saveStarter(target: PluginTarget, draftId: string, sources: { path: string; text: string }[]) {
  const { workspaceId, session, api } = target;
  session.throwIfAborted();
  const encoder = new TextEncoder();
  if (sources.some(({ text }) => encoder.encode(text).length > pluginSourceLimits.fileBytes))
    throw new Error("quota_exceeded");
  const files = await Promise.all(
    sources.map(async ({ path, text }) => {
      const { blobId } = await api.upload(workspaceId, draftId, text, session);
      return { path, blobId };
    }),
  );
  session.throwIfAborted();
  return sendPlugin(target, "plugin.draft.checkpoint", {
    workspaceId,
    draftId,
    baseRevision: 0,
    files,
    deletes: [],
  });
}

function CompareDraft({
  target,
  draft,
  offline,
  editor,
  revisionLabel,
}: Pick<Props, "target" | "draft" | "offline"> & { editor: Editor; revisionLabel: string }) {
  const t = useT();
  const { api, workspaceId, session } = target;
  const { revision, draftId, files } = draft;
  const path = editor.file.path;
  const exists = files.some((file) => file.path === path);
  const [open, setOpen] = useState(false);
  const [current, setCurrent] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!open || !exists || offline || failed) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, session]);
    void api.revision(workspaceId, draftId, revision, path, signal).then(
      (snapshot) => {
        if (signal.aborted) return;
        if (snapshot.revision !== revision || snapshot.source === undefined) setFailed(true);
        else setCurrent(snapshot.source);
      },
      () => {
        if (!signal.aborted) setFailed(true);
      },
    );
    return () => controller.abort();
  }, [open, exists, offline, failed, api, session, workspaceId, draftId, revision, path]);
  const latest = exists ? current : "";
  return (
    <Disclosure
      summary={t("wt.compareFileWith", { branch: revisionLabel })}
      open={open}
      onToggle={(value) => {
        setOpen(value);
        if (!value) {
          setCurrent(null);
          setFailed(false);
        }
      }}
    >
      {!open ? null : offline ? (
        <span role="status">{t("term.offline")}</span>
      ) : failed ? (
        <PluginProblem reason="unavailable" refresh={() => setFailed(false)} />
      ) : latest === null ? (
        <span role="status">{t("common.loading")}</span>
      ) : latest === editor.text ? (
        <span role="status">{t("genui.kit.noChanges")}</span>
      ) : (
        <PluginDiff before={latest} after={editor.text} />
      )}
    </Disclosure>
  );
}

export function DraftSource({ target, draft, offline, openCopy, copyToLibrary, askAgent, refresh }: Props) {
  const t = useT(),
    locale = useLocale();
  const { workspaceId, api } = target;
  const { revision, draftId, files } = draft;
  const { perform, busy, failure } = usePluginMutation();
  const overlays = useOverlays();
  // Reads belong to this view. A checkpoint can outlive it, but must never
  // clear a newer buffer or navigate away from a reopened draft.
  const lifetime = useRef<AbortSignal | null>(null);
  useLayoutEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller.signal;
    return () => controller.abort();
  }, []);
  const active = () => !lifetime.current?.aborted && !target.editingSession.aborted && !target.session.aborted;
  const [working, setWorking] = useState<SourceProject | null>(() =>
    openCopy ? (localEdits(target).get(cacheKey(target, draftId)) ?? null) : null,
  );
  const [expanded, setExpanded] = useState(!!working);
  const [jump, setJump] = useState<{ key: string; opening: boolean } | null>(null);
  const [history, setHistory] = useState<number | null>(null);
  const [restore, setRestore] = useState<{ key: string; review: Review }>();
  const retained = draft.retainedRevisions;
  const compared = history && (!retained || retained.includes(history)) ? history : revision - 1;
  const [prior, setPrior] = useState<{ revision: number; files: PluginDraft["files"] } | null>(null);
  const [failed, setFailed] = useState(false);
  const previous = prior?.revision === compared ? prior.files : [];
  const dirty = !!working?.files.some(changedFile);
  const restored =
    !!working &&
    (working.revision > revision ||
      (working.revision === revision && working.digest !== draft.sourceDigest) ||
      (working.revision < revision && !!retained && !retained.includes(working.revision)));
  const [savingInPlace, setSavingInPlace] = useState(false);
  const [uploading, setUploading] = useState<{ done: number; total: number } | null>(null);
  const [acknowledged, setAcknowledged] = useState<number | null>(null);
  // The receipt and the live projection can arrive in either order.
  const catchingUp = acknowledged !== null && acknowledged > revision;
  useEffect(() => {
    if (acknowledged !== null && revision >= acknowledged) setAcknowledged(null);
  }, [acknowledged, revision]);
  const outdated = !!working && !savingInPlace && !catchingUp && (working.revision !== revision || restored);
  const stale = outdated && dirty;
  const project = working && (!outdated || dirty) ? working : sourceProject(draft);
  const ownsSnapshot = () => localEdits(target).get(cacheKey(target, draftId)) === project;
  const selected = project.files.find((f) => f.path === project.active);
  const editor = selected?.editor;
  const [features, setFeatures] = useState<readonly string[]>([]);
  const needSupport = expanded || !!askAgent;
  useEffect(() => {
    if (!needSupport || !target.operator || offline) return;
    const ctrl = new AbortController();
    const signal = AbortSignal.any([target.session, ctrl.signal]);
    void api.capabilities(signal).then(
      (support) => {
        if (!signal.aborted) {
          setFeatures(support.features);
        }
      },
      () => {},
    );
    return () => ctrl.abort();
  }, [needSupport, offline, target.operator, target.session, api]);
  const conditional = features.includes("draft-watch") && !!target.sourceHost;
  const canRestore =
    !!openCopy && target.operator && conditional && !!draft.sourceDigest && features.includes("private-source-bundle");
  const restoreKey = JSON.stringify([target.id, draftId, revision, draft.sourceDigest, compared]);
  const review =
    canRestore && restore?.key === restoreKey && !dirty && !offline && !catchingUp ? restore.review : undefined;
  useEffect(() => {
    if (!expanded || !review) setRestore(undefined);
  }, [expanded, review]);
  const editPath = editor?.file.path;
  const version = (n: number) => t("plugins.revision", { n: n.toLocaleString(locale) });
  useEffect(() => {
    if (!expanded || failed || offline || revision <= 1) return;
    const ctrl = new AbortController();
    void api
      .revision(workspaceId, draftId, compared, undefined, ctrl.signal)
      .then((snapshot) => {
        if (!ctrl.signal.aborted) {
          setPrior(snapshot);
          setFailed(false);
        }
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setFailed(true);
      });
    return () => ctrl.abort();
  }, [expanded, offline, revision, api, workspaceId, draftId, failed, compared]);
  const open = (row: SourceFile) =>
    void perform(async () => {
      if (row.editor) {
        remember(selectSource(project, row));
        return;
      }
      const view = lifetime.current;
      if (!view) return;
      const signal = AbortSignal.any([view, target.session]);
      const read = async (n: number, file: { path: string; blobId: string }) => {
        const snapshot = await api.revision(workspaceId, draftId, n, file.path, signal);
        signal.throwIfAborted();
        if (
          snapshot.revision !== n ||
          snapshot.source === undefined ||
          !snapshot.files.some((f) => f.path === file.path && f.blobId === file.blobId)
        )
          throw Error("scope_changed");
        return snapshot.source;
      };
      const priorFile = previous.find((f) => f.path === row.path);
      const [original, priorText] = await Promise.all([
        row.origin ? read(project.revision, row.origin) : "",
        priorFile ? read(compared, priorFile) : null,
      ]);
      const editor: Editor = {
        file: { revision: project.revision, path: row.path, digest: project.digest },
        original,
        previous: priorText,
        compared,
        deleted: !row.origin,
        text: original,
      };
      remember(selectSource(project, { ...row, editor }));
    });
  const diagnostic = draft.diagnostic;
  const path = diagnostic?.file;
  const problemFile = path && files.find((file) => file.path === path);
  const destination =
    problemFile && diagnostic?.line
      ? JSON.stringify([
          draftId,
          revision,
          draft.sourceDigest,
          problemFile.blobId,
          path,
          diagnostic.line,
          diagnostic.column,
          compared,
        ])
      : null;
  const problem =
    !dirty && !stale && !catchingUp && editor && editor.file.path === path && diagnostic?.line
      ? { line: diagnostic.line, column: diagnostic.column ?? 1 }
      : undefined;
  const onLocated = problem && jump && jump.key === destination ? () => setJump(null) : undefined;
  // Reuse the file picker’s comparison snapshot. Only an explicit click may
  // move the caret. A newer checkpoint or local keystroke cancels the request.
  const reveal = useEffectEvent((path: string) => {
    const row = project.files.find((f) => f.path === path);
    if (row) open(row);
  });
  const comparisonReady = revision <= 1 || prior?.revision === compared;
  useEffect(() => {
    if (!jump) return;
    if (
      !expanded ||
      !path ||
      dirty ||
      catchingUp ||
      jump.key !== destination ||
      (!problem && (offline || failed || (jump.opening && !busy && failure)))
    ) {
      setJump(null);
    } else if (!problem && !busy && !jump.opening && comparisonReady) {
      setJump({ ...jump, opening: true });
      reveal(path);
    }
  }, [jump, expanded, path, dirty, catchingUp, destination, offline, failed, failure, busy, comparisonReady, problem]);
  const shortcuts = useUi((state) => state.prefs.shortcuts);
  const saveKbd = useShortcutChord("file-save");
  const composing = useRef(false);
  const pendingInput = useRef<SourceProject | null>(null);
  const remember = (next: SourceProject) => {
    if (!active()) return;
    if (savingInPlace) pendingInput.current = next;
    if (!next.files.some(changedFile) && !savingInPlace) forgetEditor(target, draftId);
    else localEdits(target).set(cacheKey(target, draftId), next);
    setWorking(next);
  };
  const save = (copy: boolean, stay = false) =>
    void perform(async () => {
      if (!dirty || !openCopy || restored || catchingUp || offline) return;
      const expected =
        target.sourceHost && project.digest ? { ...target.sourceHost, sourceDigest: project.digest } : undefined;
      let id = draftId;
      let base = project.revision;
      if (copy) {
        const fork = await sendPlugin(target, "plugin.draft.fork", {
          workspaceId,
          draftId,
          revision: base,
          title: draft.title,
        });
        if (
          !fork.draftId ||
          fork.draftId === id ||
          fork.revision !== "1" ||
          (expected && fork.sourceDigest !== expected.sourceDigest)
        )
          throw Error("outcome_unknown");
        id = fork.draftId;
        base = 1;
      }
      // Only submitted paths can receive edits while rebasing the receipt.
      const inPlace = stay && !!expected && !copy && !!selected && included(selected);
      if (inPlace) setSavingInPlace(true);
      try {
        const { after, changes } = await prepareProject(
          project,
          (text) => {
            target.session.throwIfAborted();
            return api.upload(workspaceId, id, text, target.session);
          },
          (done, total) => setUploading({ done, total }),
        );
        const receipt = await sendPlugin(target, "plugin.draft.checkpoint", {
          workspaceId,
          draftId: id,
          baseRevision: base,
          ...(expected ? { editingBase: expected } : {}),
          ...changes,
        });
        if (
          receipt.draftId !== id ||
          receipt.revision !== String(base + 1) ||
          (expected && !/^[a-f0-9]{64}$/.test(receipt.sourceDigest ?? ""))
        )
          throw Error("outcome_unknown");
        if (inPlace) {
          // A shortcut saves only the submitted snapshot. Rebase any later
          // typing (even an undo to the original) on the confirmed revision.
          const current = localEdits(target).get(cacheKey(target, id));
          // Rebase our own input even after leaving, never a new editor's buffer.
          if (current && (current === project || current === pendingInput.current)) {
            const next = savedProject(project, current, after, id, receipt);
            if (!next.files.some(changedFile)) forgetEditor(target, id);
            else localEdits(target).set(cacheKey(target, id), next);
            if (active()) setWorking(next);
          }
          if (!active()) return;
          setAcknowledged(base + 1);
          setHistory(null);
          refresh();
          return;
        }
      } catch (error) {
        // A failed checkpoint must not cause a second fork on retry.
        if (!active()) return;
        if (copy && ownsSnapshot()) {
          forgetEditor(target, draftId);
          localEdits(target).set(cacheKey(target, id), forkProject(project, base));
          openCopy(id);
        }
        refresh();
        throw error;
      } finally {
        setUploading(null);
        if (inPlace) {
          pendingInput.current = null;
          setSavingInPlace(false);
        }
      }
      if (ownsSnapshot()) forgetEditor(target, draftId);
      if (!active()) return;
      setWorking(null);
      setHistory(null);
      if (!copy) setAcknowledged(base + 1);
      refresh();
      if (copy) openCopy(id);
    });
  const change = (text: string) => {
    if (!editor || !openCopy || !selected || selected.removed) return;
    remember(selectSource(project, { ...selected, editor: { ...editor, text } }));
  };
  const close = async () => {
    const names = project.files.filter(changedFile).map((file) => file.path);
    if (
      names.length &&
      !(await overlays.confirm({
        title: t("file.unsavedCloseTitle"),
        body:
          names.length === 1
            ? t("file.unsavedCloseOne", { path: names[0] ?? "" })
            : t("file.unsavedCloseMany", { n: names.length, list: formatList(names.slice(0, 4), locale) }),
        ok: t("file.discardAndClose"),
        danger: true,
      }))
    )
      return;
    if (!active() || (dirty && !ownsSnapshot())) return;
    if (dirty) forgetEditor(target, draftId);
    setWorking(null);
  };
  const choose = (n: number) => {
    if (busy || dirty || n < 1 || n >= revision) return;
    setHistory(n === revision - 1 ? null : n);
    setFailed(false);
    setWorking(null);
  };
  const copyRevision = (number: number) =>
    void perform(async () => {
      const show = openCopy ?? copyToLibrary;
      if (!show) return;
      const copy = await sendPlugin(target, "plugin.draft.fork", {
        workspaceId,
        draftId,
        revision: number,
        title: draft.title,
      });
      if (!copy.draftId) throw Error("outcome_unknown");
      if (active()) show(copy.draftId);
    });
  const commitPackage = (save: () => Promise<string | undefined>) => {
    if (!openCopy || busy || dirty || catchingUp || stale || offline) return;
    void perform(async () => {
      const copy = await save();
      if (!active()) return;
      if (copy) {
        refresh();
        openCopy(copy);
        return;
      }
      setWorking(null);
      setHistory(null);
      setAcknowledged(revision + 1);
      refresh();
    });
  };
  const inspectRevision = () =>
    void perform(async () => {
      if (hasUnsavedSource(target, draftId)) throw Error("draft_conflict");
      const result = await compareSources(target, draft, async () => {
        const bundle = await api.exportSource(workspaceId, draftId, compared, target.session);
        await verifyPluginBundle(bundle, hashSource);
        const diff = pluginSourceChanges(previous, bundle.files);
        if (diff.files.length || diff.deletes.length) throw Error("draft_conflict");
        return bundle;
      });
      if (active()) setRestore({ key: restoreKey, review: result });
    });
  const restoreRevision = (snapshot: Review) =>
    commitPackage(async () => {
      if (!target.sourceHost || hasUnsavedSource(target, draftId)) throw Error("draft_conflict");
      // History belongs to this draft. Save one conditional edit using its
      // existing blobs, preserving upstream identity and the running version.
      setRestore(undefined);
      const receipt = await sendPlugin(target, "plugin.draft.checkpoint", {
        workspaceId,
        draftId,
        baseRevision: revision,
        editingBase: { ...target.sourceHost, sourceDigest: snapshot.base.sourceDigest },
        ...pluginSourceChanges(snapshot.base.files, snapshot.next.files),
      });
      if (
        receipt.draftId !== draftId ||
        receipt.revision !== String(revision + 1) ||
        receipt.sourceDigest !== snapshot.next.sourceDigest
      )
        throw Error("outcome_unknown");
      return undefined;
    });
  const currentFiles = project.files.filter(included);
  const count = currentFiles.length;
  const cannotRestore =
    !!selected?.historical &&
    !included(selected) &&
    !pluginSourceEntry([...currentFiles.map((file) => file.path), selected.path]);
  return (
    <div className="plugin-stack">
      {path ? (
        <div className="plugin-line">
          <code className="plugin-grow plugin-warning" dir="ltr">
            {[path, diagnostic?.line, diagnostic?.column].filter(Boolean).join(":")}
          </code>
          {destination && diagnostic?.line ? (
            <button
              type="button"
              className="btn xs"
              disabled={busy || dirty || catchingUp || (!problem && (offline || failed))}
              onClick={() => {
                setExpanded(true);
                setJump({ key: destination, opening: false });
              }}
            >
              {t("editor.jumpToError", { line: diagnostic.line.toLocaleString(locale) })}
            </button>
          ) : null}
        </div>
      ) : null}
      <div className="plugin-line">
        {askAgent && draft.sourceDigest && features.includes("draft-agent-copy") ? (
          <button
            type="button"
            className="btn sm"
            disabled={offline || busy || dirty || stale || catchingUp}
            onClick={() => !hasUnsavedSource(target, draftId) && askAgent(draft)}
          >
            {t("plugins.askAgent")}
          </button>
        ) : null}
        <button type="button" className="btn sm ghost" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {t("plugins.source")} · {count.toLocaleString(locale)}
          {dirty && !expanded ? ` · ${t("file.unsaved")}` : ""}
        </button>
      </div>
      {expanded ? (
        <div className="plugin-stack">
          <SourceProvenance
            provenance={draft.provenance}
            adapted={!!draft.sourceDigest && draft.sourceDigest !== draft.provenance?.sourceDigest}
          />
          {copyToLibrary ? (
            <button type="button" className="btn sm" disabled={busy || offline} onClick={() => copyRevision(revision)}>
              {t("plugins.fork")} · {version(revision)}
            </button>
          ) : null}
          {!review && target.operator && features.includes("private-source-bundle") ? (
            <Disclosure summary={t("file.actions")} bodyClassName="plugin-stack">
              <ExportSource
                target={target}
                draft={draft}
                published={features.includes("registry-contribution")}
                disabled={offline || busy || dirty || stale || catchingUp}
              />
              {openCopy && conditional && revision > 0 ? (
                <PackageUpdate
                  key={JSON.stringify([target.id, draftId, revision, draft.sourceDigest, features])}
                  target={target}
                  draft={draft}
                  features={features}
                  disabled={offline || busy || dirty || stale || catchingUp}
                  commit={commitPackage}
                />
              ) : null}
            </Disclosure>
          ) : null}
          {!offline && (failed || failure) ? (
            <PluginProblem
              reason={failure ?? "unavailable"}
              refresh={() => {
                setFailed(false);
                refresh();
              }}
            />
          ) : null}
          {revision > 1 ? (
            <div className="plugin-line">
              <div className="plugin-grow">
                {t("plugins.history")} · {version(compared)}
                {revision > 2 ? (
                  <input
                    type="range"
                    aria-label={t("plugins.history")}
                    aria-valuetext={version(compared)}
                    min={1}
                    max={retained ? retained.length - 1 : revision - 1}
                    value={retained ? retained.indexOf(compared) + 1 : compared}
                    disabled={dirty || busy || offline}
                    onChange={(e) => {
                      const value = e.currentTarget.valueAsNumber;
                      choose(retained?.[value - 1] ?? value);
                    }}
                  />
                ) : null}
              </div>
              {canRestore && !review ? (
                <button
                  type="button"
                  className="btn xs"
                  disabled={dirty || busy || offline || stale || catchingUp || !comparisonReady}
                  onClick={inspectRevision}
                >
                  {t("plugins.restore")}
                </button>
              ) : null}
              {!review && (openCopy || copyToLibrary) ? (
                <button
                  className="btn xs"
                  type="button"
                  disabled={dirty || busy || offline || prior?.revision !== compared}
                  aria-label={`${t("plugins.fork")} · ${version(compared)}`}
                  onClick={() => copyRevision(compared)}
                >
                  {t("plugins.fork")}
                </button>
              ) : null}
            </div>
          ) : null}
          {review ? (
            <ReviewChanges
              key={restoreKey}
              target={target}
              draft={draft}
              review={review}
              disabled={busy}
              cancel={() => setRestore(undefined)}
              commit={() => restoreRevision(review)}
            />
          ) : (
            <DraftFiles
              key={JSON.stringify([project.revision, project.digest])}
              project={project}
              previous={stale || !comparisonReady ? undefined : previous}
              open={open}
              update={remember}
              manage={!!openCopy && conditional && !stale}
              disabled={busy || catchingUp}
              localOnly={offline || stale || (revision > 1 && prior?.revision !== compared)}
            />
          )}
          {editor && !review ? (
            <div
              className="plugin-stack"
              onCompositionStartCapture={() => {
                composing.current = true;
              }}
              onCompositionEndCapture={() => {
                composing.current = false;
              }}
              onBlurCapture={() => {
                composing.current = false;
              }}
              onKeyDownCapture={(e) => {
                if (
                  !openCopy ||
                  !(e.target instanceof Element) ||
                  !e.target.closest(".plugin-code .cm-content,.plugin-editor")
                )
                  return;
                if (resolveShortcutEvent(e, shortcuts, { scopes: ["editor"] }) !== "file-save") return;
                e.preventDefault();
                e.stopPropagation();
                if (
                  e.repeat ||
                  e.nativeEvent.isComposing ||
                  composing.current ||
                  busy ||
                  catchingUp ||
                  offline ||
                  stale ||
                  !dirty
                )
                  return;
                save(false, true);
              }}
            >
              <strong dir="auto" role="status">
                {[
                  editPath,
                  version(editor.file.revision),
                  uploading || savingInPlace ? t("file.saving") : dirty && t("file.unsaved"),
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </strong>
              {uploading && uploading.total > 1 ? (
                <div className="plugin-build-progress">
                  <progress aria-label={t("file.saving")} max={uploading.total} value={uploading.done} />
                  <span>
                    {uploading.done.toLocaleString(locale)} / {uploading.total.toLocaleString(locale)}
                  </span>
                </div>
              ) : null}
              {openCopy &&
              target.operator &&
              conditional &&
              features.includes("private-source-bundle") &&
              files.length === 1 &&
              files[0]?.path === editor.file.path &&
              !dirty &&
              !busy &&
              !offline &&
              !catchingUp &&
              !stale ? (
                <ComparePluginFile
                  key={editor.file.revision}
                  path={editor.file.path}
                  original={editor.original}
                  edit={change}
                />
              ) : null}
              {editor.file.revision > 1 && editor.compared > 0 && (editor.previous ?? "") !== editor.original ? (
                <Disclosure summary={t("wt.compareFileWith", { branch: version(editor.compared) })}>
                  <PluginDiff before={editor.previous ?? ""} after={editor.original} />
                </Disclosure>
              ) : null}
              {offline && openCopy ? <span role="status">{t("file.offlineDraft")}</span> : null}
              {stale ? (
                <>
                  <span className="plugin-warning" role="status">
                    {t(restored ? "plugins.restoredConflict" : "plugins.conflictingDraft")}
                  </span>
                  <CompareDraft
                    key={JSON.stringify([revision, draft.sourceDigest, editor.file.path])}
                    target={target}
                    draft={draft}
                    editor={editor}
                    offline={offline}
                    revisionLabel={version(revision)}
                  />
                </>
              ) : null}
              <div className="plugin-line">
                {openCopy ? (
                  <button
                    className="btn sm primary"
                    disabled={busy || catchingUp || offline || !dirty || restored}
                    type="button"
                    data-kbd={stale ? undefined : saveKbd}
                    onClick={() => save(stale)}
                  >
                    {t(
                      stale
                        ? "plugins.fork"
                        : project.files.filter(changedFile).length > 1
                          ? "plugins.saveProject"
                          : "plugins.savePreview",
                    )}
                  </button>
                ) : null}
                {openCopy &&
                !selected?.removed &&
                editor.file.revision > 1 &&
                editor.previous !== null &&
                editor.previous !== editor.text ? (
                  <button
                    className="btn sm"
                    type="button"
                    disabled={busy || cannotRestore || (selected && changedFile(selected))}
                    onClick={() => change(editor.previous ?? "")}
                  >
                    {t("plugins.restore")} · {version(editor.compared)}
                  </button>
                ) : null}
                <button type="button" className="btn xs" disabled={busy} onClick={() => void close()}>
                  {t(dirty ? "file.discardChanges" : "common.close")}
                </button>
              </div>
              {openCopy && cannotRestore ? (
                <span role="status" className="plugin-warning">
                  {count >= pluginSourceLimits.files
                    ? t("plugins.packageLimit", { count: count + 1, extra: 1, limit: pluginSourceLimits.files })
                    : t("plugins.sourcePath")}
                </span>
              ) : null}
              {selected?.removed ? (
                <PluginDiff before={editor.original} after="" />
              ) : openCopy ? (
                <DraftEditor
                  key={`${editPath}/${editor.openedAt ?? editor.file.revision}`}
                  path={editPath ?? editor.file.path}
                  value={editorText(editor.text)}
                  disabled={cannotRestore || (busy && !savingInPlace)}
                  change={(next) => change(fileText(editor.text, next, editor.original))}
                  problem={problem}
                  onLocated={onLocated}
                />
              ) : (
                <SourceExcerpt text={editor.original} problem={problem} onLocated={onLocated} />
              )}
              {!selected?.removed && editor.original !== editor.text ? (
                <Disclosure summary={t("plugins.source")}>
                  <PluginDiff before={editor.original} after={editor.text} />
                </Disclosure>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
