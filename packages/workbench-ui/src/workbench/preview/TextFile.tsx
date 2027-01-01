import { type FileContent, textFilePreviewKind } from "@ramulus/core";
import {
  type ComponentProps,
  type ReactNode,
  Suspense,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { pathCopyItem } from "../../model/entity-copy.ts";
import { useFormTier, useShell } from "../../shell/context.ts";
import { useDeviceEnvironment } from "../../shell/environment.ts";
import { isShellResizing, subscribeShellResizing } from "../../shell/resize-phase.ts";
import { resolveShortcutEvent } from "../../state/shortcuts.ts";
import { useShortcutChord } from "../../state/ui-store.ts";
import type { MenuItem } from "../../ui/overlays.tsx";
import { writeClipboardText } from "../actions.tsx";
import type { FileSession, FileViewMode } from "../model/file-sessions.ts";
import { FilePreviewHeader, PreviewSplit, PreviewStatus } from "./Controls.tsx";
import { PreviewHeaderProvider, usePreviewHeaderHost } from "./header-slot.tsx";
import { type JsonValidation, validateJson } from "./json-model.ts";
import { CsvPreview, DocumentPreview, JsonPreview, SourcePreview } from "./lazy-previews.ts";
import "./preview.css";

type Kind = ReturnType<typeof textFilePreviewKind>;
export function initialTextMode(kind: Kind): FileViewMode {
  return !kind || kind === "json" ? "source" : "preview";
}

export function useTextFileLayout(supportsSplit: boolean, rawMode: FileViewMode) {
  const tier = useFormTier();
  const rootRef = useRef<HTMLDivElement>(null);
  const [narrowContainer, setNarrowContainer] = useState(false);
  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let pendingWidth: number | null = null;
    const sync = (w: number) => {
      if (w <= 0) return;
      // 24px hysteresis deadband around 640px prevents divider-drag mode oscillation.
      setNarrowContainer((prev) => (prev ? w < 652 : w < 628));
    };
    if (el.clientWidth > 0) setNarrowContainer(el.clientWidth < 640);
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? el.clientWidth;
      if (isShellResizing()) {
        pendingWidth = w;
        return;
      }
      sync(w);
    });
    const stopShellResize = subscribeShellResizing((resizing) => {
      if (!resizing && pendingWidth !== null) {
        const w = pendingWidth;
        pendingWidth = null;
        sync(w);
      }
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      stopShellResize();
    };
  }, []);

  const allowSplit = supportsSplit && tier !== "mobile" && !narrowContainer;
  const mode = rawMode === "split" && !allowSplit ? "source" : rawMode;
  return { rootRef, mode, allowSplit };
}

export function fileReaderItems({
  api,
  header,
  allowSplit,
  mode,
  setMode,
  warmMode,
  extraViewItems = [],
  add,
  reload,
  reloadDisabled,
  copy,
  copyContent,
}: {
  api: ReturnType<typeof useShell>;
  header: ReturnType<typeof usePreviewHeaderHost>;
  allowSplit: boolean;
  mode: FileViewMode;
  setMode: (next: FileViewMode) => void;
  warmMode?: (next: FileViewMode) => void;
  extraViewItems?: MenuItem[];
  add?: MenuItem | undefined;
  reload: () => void;
  reloadDisabled: boolean;
  copy: MenuItem[];
  copyContent?: (() => void) | undefined;
}): MenuItem[] {
  const { t } = api;
  const items: MenuItem[] = [];
  if (add) items.push(add);
  items.push(
    { label: t("file.reload"), icon: "reload", disabled: reloadDisabled, run: reload },
    { sep: true },
    ...copy,
  );
  if (copyContent) items.push({ label: t("file.copyContent"), icon: "copy", run: copyContent });
  const viewerItems = header.getMenuItems();
  if (allowSplit) {
    extraViewItems.push({
      label: t("file.split"),
      icon: "splitR",
      checked: mode === "split",
      run: () => {
        warmMode?.(mode === "split" ? "preview" : "split");
        setMode(mode === "split" ? "preview" : "split");
      },
    });
  }
  if (extraViewItems.length) items.push({ sep: true }, ...extraViewItems);
  if (viewerItems.length) items.push({ sep: true }, ...viewerItems);
  return items;
}

// One file page owns the header, save shortcut, refresh feedback and mode
// controls. Connections provide their supported actions and preview bodies.
export function FilePage({
  rootRef,
  handleKeyDown,
  refreshing,
  controls,
  actions,
  saveButton,
  children,
  ...header
}: ComponentProps<typeof FilePreviewHeader> & {
  rootRef: ReturnType<typeof useTextFileLayout>["rootRef"];
  handleKeyDown: ReturnType<typeof useFileSaveControls>["handleKeyDown"];
  refreshing: boolean;
  controls: ComponentProps<typeof TextFileControls>;
  actions?: ReactNode;
  saveButton: ReactNode;
}) {
  return (
    <PreviewHeaderProvider value={header.header.contextValue}>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: scoped editor save shortcut */}
      <div ref={rootRef} className="file-preview" onKeyDown={handleKeyDown}>
        {refreshing && <div className="swr-bar" aria-hidden="true" />}
        <FilePreviewHeader {...header}>
          {actions}
          {saveButton}
          <TextFileControls {...controls} />
        </FilePreviewHeader>
        {children}
      </div>
    </PreviewHeaderProvider>
  );
}

function TextFileControls({
  moreMenu,
  ...props
}: ComponentProps<typeof TextFileMode> & { moreMenu: (anchor: HTMLElement) => void }) {
  const t = useT();
  return (
    <>
      <TextFileMode {...props} />
      <button
        type="button"
        className="ibtn"
        data-tip={t("common.more")}
        aria-label={t("file.actions")}
        aria-haspopup="menu"
        onClick={(e) => moreMenu(e.currentTarget)}
      >
        <Icon name="more" cls="sm" />
      </button>
    </>
  );
}

function TextFileMode({
  kind,
  mode,
  warm,
  onChange,
}: {
  kind: Kind;
  mode: FileViewMode;
  warm?: (mode: FileViewMode) => void;
  onChange: (mode: FileViewMode) => void;
}) {
  const t = useT();
  if (!kind) return null;
  const primary = initialTextMode(kind);
  const choice = (value: FileViewMode) => (
    <button
      key={value}
      type="button"
      aria-pressed={mode === value}
      onPointerEnter={() => warm?.(value)}
      onFocus={() => warm?.(value)}
      onClick={() => onChange(value)}
    >
      {t(
        value === "source"
          ? "file.source"
          : kind === "json"
            ? "preview.tree"
            : kind === "delimited"
              ? "preview.table"
              : "file.preview",
      )}
    </button>
  );
  return (
    <fieldset className="seg preview-mode" aria-label={t("file.view")}>
      {choice(primary)}
      {choice(primary === "source" ? "preview" : "source")}
    </fieldset>
  );
}

export function TextFileBody({
  path,
  mode,
  split,
  source,
  preview,
  previewStatus,
  delimited,
  previewText,
  json,
  editable,
  onChange,
  onJumpToLine,
  onSendNode,
}: {
  path: string;
  mode: FileViewMode;
  split: boolean;
  source: ReactNode;
  preview: ReactNode;
  previewStatus?: ReactNode;
  delimited: boolean;
  previewText: string | null;
  json: JsonValidation | null;
  editable: boolean;
  onChange?: (next: string) => void;
  onJumpToLine?: ComponentProps<typeof JsonPreview>["onJumpToLine"];
  onSendNode?: ComponentProps<typeof JsonPreview>["onSendNode"];
}) {
  // Keep Source and live Preview mounted across mode switches once visited so CodeMirror undo/scroll/folds
  // and rendered Mermaid/KaTeX/DOM preview state survive Preview <-> Split <-> Source transitions cleanly.
  const [visitedSource, setVisitedSource] = useState(mode !== "preview");
  const [visitedPreview, setVisitedPreview] = useState(mode !== "source");
  useEffect(() => {
    if (!split) return;
    if (mode !== "preview") setVisitedSource(true);
    if (mode !== "source") setVisitedPreview(true);
  }, [mode, split]);

  if (split)
    return (
      <PreviewSplit
        layout={mode === "split" ? "split" : mode === "source" ? "primary" : "secondary"}
        primary={visitedSource || mode !== "preview" ? source : null}
        secondary={visitedPreview || mode !== "source" ? preview : null}
      />
    );
  if (mode === "source") return source;
  if (previewStatus) return previewStatus;
  if (delimited && previewText !== null)
    return <CsvPreview text={previewText} path={path} editable={editable} onChange={onChange} />;
  if (json) return <JsonPreview validation={json} onJumpToLine={onJumpToLine} onSendNode={onSendNode} />;
  return source;
}

export function useFileSaveControls(
  session: FileSession | undefined | null,
  editable: boolean,
  disconnected: boolean,
  handleSave: (force?: boolean) => void,
  reload: (content: FileContent) => void,
) {
  const api = useShell();
  const t = useT();
  const isVirtualKb = useDeviceEnvironment().input.keyboardMode === "virtual";
  const [savedToast, setSavedToast] = useState(false);
  // Brief "Saved" badge animation after save completes.
  useEffect(() => {
    if (!session?.savedAt) {
      setSavedToast(false);
      return;
    }
    setSavedToast(true);
    const timer = setTimeout(() => setSavedToast(false), 1800);
    return () => clearTimeout(timer);
  }, [session?.savedAt]);

  const saveKbd = useShortcutChord("file-save");
  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (resolveShortcutEvent(e, api.ui.getState().prefs.shortcuts, { scopes: ["editor"] }) === "file-save") {
      e.preventDefault();
      e.stopPropagation();
      if (editable && session?.dirty) void handleSave(false);
    }
  };

  const saveButton = session?.dirty ? (
    <button
      type="button"
      className="btn sm primary fv-save"
      disabled={!editable || session.saving || disconnected}
      data-tip={disconnected ? t("file.offlineSaveHint") : undefined}
      data-kbd={isVirtualKb ? undefined : saveKbd}
      onClick={() => void handleSave(false)}
    >
      {session.saving ? <span className="spin" /> : <Icon name="check" cls="sm" />}
      {session.saving ? t("file.saving") : t("file.save")}
    </button>
  ) : savedToast ? (
    <span className="fv-saved-pill" role="status">
      <Icon name="check" cls="sm" />
      {t("file.saved")}
    </span>
  ) : null;
  const saveBanner = session?.conflict ? (
    <div className="preview-banner preview-conflict" role="alert">
      <Icon name="info" cls="sm" />
      <span className="preview-banner-text">{t("file.conflictNotice")}</span>
      <div className="preview-banner-acts">
        <button
          type="button"
          className="btn xs ghost"
          onClick={() => {
            if (session.conflict) reload(session.conflict);
          }}
        >
          {t("file.conflictReload")}
        </button>
        <button
          type="button"
          className="btn xs primary"
          disabled={disconnected || session.saving}
          onClick={() => void handleSave(true)}
        >
          {t("file.conflictOverwrite")}
        </button>
      </div>
    </div>
  ) : session?.saveError ? (
    <div className="preview-banner preview-error-bar" role="alert">
      <Icon name="info" cls="sm" />
      <span className="preview-banner-text">{session.saveError}</span>
      <button type="button" className="btn xs ghost" disabled={disconnected} onClick={() => void handleSave(false)}>
        {t("common.retry")}
      </button>
    </div>
  ) : null;
  return { handleKeyDown, saveButton, saveBanner };
}

// Scoped text uses the same editor, controls and preview layout, with inert
// Markdown and no personal workspace resolver or live HTML/SVG surface.
export function ScopedTextFile({
  path,
  text,
  editor,
  error,
  reload,
  refreshing,
  onSendSelection,
  add,
}: {
  path: string;
  text: string | undefined;
  editor?:
    | {
        session: FileSession;
        save: (force?: boolean) => void;
        change: (next: string, sync?: boolean) => void;
        reload: (content: FileContent) => void;
      }
    | undefined;
  error: string;
  reload: (() => void) | undefined;
  refreshing: boolean;
  add: (() => void) | undefined;
  onSendSelection: ComponentProps<typeof SourcePreview>["onSendSelection"];
}) {
  const t = useT();
  const api = useShell();
  const header = usePreviewHeaderHost();
  const { handleKeyDown, saveButton, saveBanner } = useFileSaveControls(
    editor?.session,
    !!editor,
    !reload,
    (force) => editor?.save(force),
    (content) => editor?.reload(content),
  );
  const name = path.split("/").at(-1) ?? path;
  const detected = textFilePreviewKind(path);
  const kind = detected === "html" || detected === "svg" ? null : detected;
  const [rawMode, setMode] = useState(() => initialTextMode(kind));
  const { rootRef, mode, allowSplit } = useTextFileLayout(kind === "markdown", rawMode);
  const scrollSyncRef = useRef<((ratio: number) => void) | null>(null);
  const moreMenu = (anchor: HTMLElement) => {
    const items = fileReaderItems({
      api,
      header,
      mode,
      setMode,
      allowSplit: allowSplit && text !== undefined,
      add: add && { label: t("sel.addToChat"), icon: "comment", run: add },
      reload: () => reload?.(),
      reloadDisabled: !reload || refreshing || (text === undefined && !error),
      copy: [pathCopyItem(api, path, false)],
      copyContent:
        text === undefined
          ? undefined
          : () =>
              void writeClipboardText(text).then((ok) => {
                api.overlays.toast(t(ok ? "preview.copied" : "common.copyFailed"), { kind: ok ? "ok" : "err" });
              }),
    });
    api.overlays.menu(anchor, items, { align: "end" });
  };
  const json = useMemo(
    () => (kind === "json" && mode === "preview" && text !== undefined ? validateJson(text) : null),
    [kind, mode, text],
  );
  return (
    <FilePage
      header={header}
      name={name}
      dir={path.slice(0, -name.length)}
      title={path}
      resetKey={path}
      rootRef={rootRef}
      handleKeyDown={handleKeyDown}
      refreshing={refreshing}
      saveButton={saveButton}
      controls={{ kind: text === undefined ? null : kind, mode, onChange: setMode, moreMenu }}
    >
      {saveBanner}
      {error ? (
        <PreviewStatus error={error} retry={reload} />
      ) : text === undefined ? (
        <PreviewStatus />
      ) : (
        <Suspense fallback={<PreviewStatus />}>
          <TextFileBody
            key={path}
            path={path}
            mode={mode}
            split={kind === "markdown"}
            previewText={text}
            delimited={kind === "delimited"}
            editable={!!editor}
            onChange={(next) => editor?.change(next, true)}
            json={json}
            source={
              <SourcePreview
                path={path}
                text={text}
                editable={!!editor}
                {...(editor && {
                  dirty: editor.session.dirty,
                  saving: editor.session.saving,
                  syncSeq: editor.session.syncSeq,
                  onChange: (next: string) => editor.change(next),
                  onSave: () => editor.save(),
                })}
                canSendSelection={!!onSendSelection}
                onSendSelection={onSendSelection}
                {...(mode === "split" ? { onScrollRatio: (ratio: number) => scrollSyncRef.current?.(ratio) } : {})}
              />
            }
            preview={
              kind === "markdown" ? (
                <DocumentPreview
                  path={path}
                  inertMarkdown={text}
                  scrollSyncRef={mode === "split" ? scrollSyncRef : undefined}
                />
              ) : null
            }
          />
        </Suspense>
      )}
    </FilePage>
  );
}
