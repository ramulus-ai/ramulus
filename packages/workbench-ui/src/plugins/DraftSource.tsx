import { type PluginDraft, type PluginEditingBase, pluginSourceLimits } from "@ramulus/core";
import { type ComponentType, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { resolveShortcutEvent } from "../state/shortcuts.ts";
import { useShortcutChord, useUi } from "../state/ui-store.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import type { EditorInput } from "./CodeEditor.tsx";
import { type PluginTarget, sendPlugin, usePluginMutation } from "./connection.ts";
import { PackageUpdate } from "./PackageUpdate.tsx";
import { PluginDiff } from "./PluginDiff.tsx";
import { PluginProblem } from "./PluginView.tsx";
import { ComparePluginFile, ExportSource } from "./SourceTransfer.tsx";
import {
  type SourceEditor as Editor,
  editorText,
  fileText,
  savedSourceEditor,
  sourcePosition,
} from "./source-editor.ts";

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

type ExpectedSource = Pick<PluginEditingBase, "hostId" | "dataEpoch"> & { sourceDigest: string };
// Keep unsaved private edits only in the current authenticated UI session.
// A reopened editor must still obtain the draft from the Host first.
const edits = new WeakMap<AbortSignal, Map<string, Editor>>();
function localEdits(target: PluginTarget) {
  const { editingSession: session } = target;
  let cache = edits.get(session);
  if (!cache) {
    cache = new Map();
    if (!session.aborted) {
      edits.set(session, cache);
      session.addEventListener("abort", () => edits.delete(session), { once: true });
    }
  }
  return cache;
}
const cacheKey = (target: PluginTarget, id: string) => JSON.stringify([target.id, id]);
export function hasUnsavedSource(target: PluginTarget, id: string) {
  const edit = edits.get(target.editingSession)?.get(cacheKey(target, id));
  return !!edit && edit.text !== edit.original;
}
export function forgetEditor(target: PluginTarget, id: string) {
  edits.get(target.editingSession)?.delete(cacheKey(target, id));
}
type Props = {
  target: PluginTarget;
  draft: PluginDraft;
  offline: boolean;
  refresh: () => void;
  openCopy?: ((id: string) => void) | undefined;
  /** An Agent source is read-only. Editing begins on the new identity. */
  copyToLibrary?: ((id: string) => void) | undefined;
};

export async function saveSource(
  target: PluginTarget,
  draftId: string,
  baseRevision: number,
  path: string,
  text: string,
  base?: ExpectedSource,
) {
  if (new TextEncoder().encode(text).length > pluginSourceLimits.fileBytes) throw new Error("quota_exceeded");
  const { workspaceId, api } = target;
  target.session.throwIfAborted();
  const { blobId } = await api.upload(workspaceId, draftId, text);
  return sendPlugin(target, "plugin.draft.checkpoint", {
    workspaceId,
    draftId,
    baseRevision,
    ...(base ? { editingBase: base } : {}),
    files: [{ path, blobId }],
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

export function DraftSource({ target, draft, offline, openCopy, copyToLibrary, refresh }: Props) {
  const t = useT(),
    locale = useLocale();
  const { workspaceId, api } = target;
  const { revision, draftId, files } = draft;
  const { perform, busy, failure } = usePluginMutation();
  const [editor, setEditor] = useState<Editor | null>(() =>
    openCopy ? (localEdits(target).get(cacheKey(target, draftId)) ?? null) : null,
  );
  const [expanded, setExpanded] = useState(!!editor);
  const [jump, setJump] = useState<{ key: string; opening: boolean } | null>(null);
  const [history, setHistory] = useState<number | null>(null);
  const retained = draft.retainedRevisions;
  const compared = history && (!retained || retained.includes(history)) ? history : revision - 1;
  const [prior, setPrior] = useState<{ revision: number; files: PluginDraft["files"] } | null>(null);
  const [failed, setFailed] = useState(false);
  const previous = prior?.revision === compared ? prior.files : [];
  const dirty = !!editor && editor.text !== editor.original;
  const restored = !!editor && editor.file.revision === revision && editor.file.digest !== draft.sourceDigest;
  const [savingInPlace, setSavingInPlace] = useState(false);
  const [acknowledged, setAcknowledged] = useState<number | null>(null);
  // The receipt and the live projection can arrive in either order.
  const catchingUp = acknowledged !== null && acknowledged > revision;
  useEffect(() => {
    if (acknowledged !== null && revision >= acknowledged) setAcknowledged(null);
  }, [acknowledged, revision]);
  const stale = !!editor && !savingInPlace && !catchingUp && (editor.file.revision !== revision || restored);
  const [features, setFeatures] = useState<readonly string[]>([]);
  useEffect(() => {
    setFeatures([]);
    if (!expanded || !target.operator || offline) return;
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
  }, [expanded, offline, target.operator, target.session, api]);
  const conditional = features.includes("draft-watch") && !!target.sourceHost;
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
  const open = (path: string) =>
    void perform(async () => {
      const read = async (n: number) => {
        const snapshot = await api.revision(workspaceId, draftId, n, path, target.session);
        const expected = (n === revision ? files : previous).find((f) => f.path === path)?.blobId;
        if (
          snapshot.revision !== n ||
          !expected ||
          snapshot.source === undefined ||
          !snapshot.files.some((f) => f.path === path && f.blobId === expected)
        )
          throw Error("scope_changed");
        return snapshot.source;
      };
      const deleted = !files.some((f) => f.path === path);
      const [original, priorText] = await Promise.all([
        deleted ? "" : read(revision),
        previous.some((f) => f.path === path) ? read(compared) : null,
      ]);
      setEditor({
        file: { revision, path, digest: draft.sourceDigest },
        original,
        previous: priorText,
        compared,
        deleted,
        text: original,
      });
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
  const reveal = useEffectEvent(open);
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
  const remember = (next: Editor) => {
    if (target.editingSession.aborted || target.session.aborted) return;
    if (next.text === next.original && !savingInPlace) forgetEditor(target, draftId);
    else {
      const cache = localEdits(target);
      const key = cacheKey(target, draftId);
      if (!cache.has(key) && cache.size >= 16) {
        const first = cache.keys().next().value;
        if (first) cache.delete(first);
      }
      cache.set(key, next);
    }
    setEditor(next);
  };
  const save = (copy: boolean, stay = false) =>
    void perform(async () => {
      if (!editor || !openCopy || restored) return;
      const { file, text } = editor;
      const expected =
        conditional && target.sourceHost && file.digest
          ? { ...target.sourceHost, sourceDigest: file.digest }
          : undefined;
      let id = draftId;
      let base = file.revision;
      if (copy) {
        const fork = await sendPlugin(target, "plugin.draft.fork", {
          workspaceId,
          draftId,
          revision: base,
          title: draft.title,
        });
        if (!fork.draftId) throw Error("outcome_unknown");
        id = fork.draftId;
        base = Number(fork.revision);
      }
      const inPlace = stay && !!expected && !copy;
      if (inPlace) setSavingInPlace(true);
      try {
        const receipt = await saveSource(target, id, base, file.path, text, expected);
        if (inPlace) {
          // A shortcut saves only the submitted snapshot. Rebase any later
          // typing (even an undo to the original) on the confirmed revision.
          const current = localEdits(target).get(cacheKey(target, id));
          if (current?.file === editor.file) {
            const next = savedSourceEditor(editor, current, id, receipt);
            if (next.original === next.text) forgetEditor(target, id);
            else localEdits(target).set(cacheKey(target, id), next);
            setEditor(next);
            setAcknowledged(next.file.revision);
          }
          setHistory(null);
          refresh();
          return;
        }
      } catch (error) {
        // The fork already exists. Keep the user's pending text attached to
        // that identity so a retry cannot create another copy.
        if (copy && !target.editingSession.aborted && !target.session.aborted) {
          const pending = { ...editor, file: { ...file, revision: base }, previous: null, compared: 0 };
          forgetEditor(target, draftId);
          localEdits(target).set(cacheKey(target, id), pending);
          openCopy(id);
        }
        refresh();
        throw error;
      } finally {
        if (inPlace) setSavingInPlace(false);
      }
      forgetEditor(target, draftId);
      setEditor(null);
      setHistory(null);
      refresh();
      if (copy) openCopy(id);
    });
  const change = (text: string) => {
    if (!editor || !openCopy) return;
    const next = { ...editor, text };
    remember(next);
  };
  const choose = (n: number) => {
    if (busy || dirty || n < 1 || n >= revision) return;
    setHistory(n === revision - 1 ? null : n);
    setFailed(false);
    setEditor(null);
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
      show(copy.draftId);
    });
  const commitPackage = (save: () => Promise<void>) => {
    if (!openCopy || busy || dirty || catchingUp || stale || offline) return;
    void perform(async () => {
      await save();
      forgetEditor(target, draftId);
      setEditor(null);
      setHistory(null);
      setAcknowledged(revision + 1);
      refresh();
    });
  };
  const removed = previous.filter((p) => !files.some((f) => f.path === p.path));
  const paths = [...files, ...removed];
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
      <button type="button" className="btn sm ghost" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {t("plugins.source")} · {files.length.toLocaleString(locale)}
      </button>
      {expanded ? (
        <div className="plugin-stack">
          {copyToLibrary ? (
            <button type="button" className="btn sm" disabled={busy || offline} onClick={() => copyRevision(revision)}>
              {t("plugins.fork")} · {version(revision)}
            </button>
          ) : null}
          {target.operator && features.includes("private-source-bundle") ? (
            <>
              <ExportSource target={target} draft={draft} disabled={offline || busy || dirty} />
              {openCopy && conditional && revision > 0 ? (
                <PackageUpdate
                  key={JSON.stringify([target.id, draftId, revision, draft.sourceDigest])}
                  target={target}
                  draft={draft}
                  disabled={offline || busy || dirty || stale || catchingUp}
                  commit={commitPackage}
                />
              ) : null}
            </>
          ) : null}
          {failed || failure ? (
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
              {openCopy || copyToLibrary ? (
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
          {paths.map((file) => {
            const priorFile = previous.find((f) => f.path === file.path);
            const mark =
              revision > 1 && prior?.revision !== compared
                ? ""
                : removed.includes(file)
                  ? "−"
                  : !priorFile
                    ? "+"
                    : priorFile.blobId !== file.blobId
                      ? "±"
                      : "";
            return (
              <div className="plugin-line" key={file.path}>
                <button
                  type="button"
                  className="btn xs ghost plugin-grow"
                  disabled={offline || busy || catchingUp || dirty || (revision > 1 && prior?.revision !== compared)}
                  onClick={() => open(file.path)}
                >
                  <bdi>
                    {mark} {file.path}
                  </bdi>
                </button>
                <code>{file.blobId.slice(0, 10)}</code>
              </div>
            );
          })}
          {editor ? (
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
                  savingInPlace ? t("file.saving") : dirty && t("file.unsaved"),
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </strong>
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
              {editor.file.revision > 1 ? <PluginDiff before={editor.previous ?? ""} after={editor.original} /> : null}
              {openCopy ? (
                <DraftEditor
                  key={`${editPath}/${editor.openedAt ?? editor.file.revision}`}
                  path={editPath ?? editor.file.path}
                  value={editorText(editor.text)}
                  disabled={busy && !savingInPlace}
                  change={(next) => change(fileText(editor.text, next, editor.original))}
                  problem={problem}
                  onLocated={onLocated}
                />
              ) : (
                <SourceExcerpt text={editor.original} problem={problem} onLocated={onLocated} />
              )}
              {dirty ? (
                <Disclosure summary={t("plugins.source")}>
                  <PluginDiff before={editor.original} after={editor.text} />
                </Disclosure>
              ) : null}
              {offline && openCopy ? <span role="status">{t("file.offlineDraft")}</span> : null}
              {stale && dirty ? (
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
                    {t(stale ? "plugins.fork" : "plugins.savePreview")}
                  </button>
                ) : null}
                {openCopy && editor.file.revision > 1 && editor.previous !== null && editor.previous !== editor.text ? (
                  <button
                    className="btn sm"
                    type="button"
                    disabled={busy || dirty}
                    onClick={() => change(editor.previous ?? "")}
                  >
                    {t("plugins.restore")} · {version(editor.compared)}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="btn xs"
                  disabled={busy}
                  onClick={() => {
                    forgetEditor(target, draftId);
                    setEditor(null);
                  }}
                >
                  {t(dirty ? "common.cancel" : "common.close")}
                </button>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
