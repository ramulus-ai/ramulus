import { textFilePreviewKind } from "@ramulus/core";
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
import { isShellResizing, subscribeShellResizing } from "../../shell/resize-phase.ts";
import type { MenuItem } from "../../ui/overlays.tsx";
import { writeClipboardText } from "../actions.tsx";
import type { FileViewMode } from "../model/file-sessions.ts";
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

export function TextFileControls({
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

// A text-only grant can reuse the reader without a personal workspace, file
// session, link resolver or live HTML/SVG surface. Mode stays in this tab.
export function ReadOnlyTextFile({
  path,
  text,
  error,
  reload,
  refreshing,
  onSendSelection,
  add,
}: {
  path: string;
  text: string | undefined;
  error: string;
  reload: (() => void) | undefined;
  refreshing: boolean;
  add: (() => void) | undefined;
  onSendSelection: ComponentProps<typeof SourcePreview>["onSendSelection"];
}) {
  const t = useT();
  const api = useShell();
  const header = usePreviewHeaderHost();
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
    <PreviewHeaderProvider value={header.contextValue}>
      <div ref={rootRef} className="file-preview">
        {refreshing && <div className="swr-bar" aria-hidden="true" />}
        <FilePreviewHeader header={header} name={name} dir={path.slice(0, -name.length)} title={path} resetKey={path}>
          <TextFileControls
            kind={text === undefined ? null : kind}
            mode={mode}
            onChange={setMode}
            moreMenu={moreMenu}
          />
        </FilePreviewHeader>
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
              editable={false}
              json={json}
              source={
                <SourcePreview
                  path={path}
                  text={text}
                  editable={false}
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
      </div>
    </PreviewHeaderProvider>
  );
}
