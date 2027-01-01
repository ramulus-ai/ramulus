import {
  type ComponentPropsWithoutRef,
  type PropsWithChildren,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useFormTier, useShell, useTabHidden } from "../shell/context.ts";
import { triggerHaptic, useDeviceEnvironment } from "../shell/environment.ts";
import { resolveShortcutEvent, type ShortcutId } from "../state/shortcuts.ts";
import { useOptionalUi, useShortcutChord, useUi } from "../state/ui-store.ts";
import { ChristmasTrim } from "./ChristmasTrim.tsx";
import {
  type AttachMenuAction,
  type ComposerAttachMenuProps,
  composerControlVisible,
  openComposerAttachMenu,
} from "./ComposerAttachMenu.tsx";
import { StopButton, SubmitButton } from "./ComposerButtons.tsx";
import { ComposerModeBar, useExpandedSurfaceMotion } from "./ComposerModeBar.tsx";
import type { useComposerPicker } from "./ComposerTriggerPop.tsx";
import { composerSendChord, handleComposerSendKey } from "./composer-keys.ts";
import { type ComposerEditorHandle, type ComposerEditorProps, LazyComposerEditor } from "./LazyComposerEditor.tsx";
import { useCompactComposer, useFoldedDraftCaretLock } from "./use-compact-composer.ts";

export function useComposerSurface({
  fold,
  editorRef,
  getText,
}: {
  fold: boolean;
  editorRef: RefObject<ComposerEditorHandle | null>;
  getText: () => string;
}) {
  const t = useT();
  const [editorExpanded, setEditorExpanded] = useState(false);
  const [previewMode, setPreviewMode] = useState(false);
  useEffect(() => {
    if (!editorExpanded && previewMode) setPreviewMode(false);
  }, [editorExpanded, previewMode]);

  const hidden = useTabHidden(),
    api = useShell(),
    env = useDeviceEnvironment();
  const sendKey = useOptionalUi((s) => s.prefs.sendKey, "enter");
  const isVirtualKb = env.input.keyboardMode === "virtual";
  const isTabletWeb =
    (env.runtime === "browser" || env.runtime === "pwa-standalone") &&
    (env.formFactor === "tablet" || env.os === "ipados");
  const expandKbd = useShortcutChord("expand-composer");

  const recall = useRef<{ index: number; text: string } | null>(null);
  const compactExpandStateRef = useRef<{
    visuallyCompact: boolean;
    restingCapsule: boolean;
  }>({
    visuallyCompact: false,
    restingCapsule: false,
  });
  const foldedCaretLock = useFoldedDraftCaretLock({
    isRestingCapsule: () => compactExpandStateRef.current.restingCapsule,
    getText,
    focusEnd: () => editorRef.current?.focus(),
  });
  const handleCompactExpand = useCallback(() => {
    if (!compactExpandStateRef.current.visuallyCompact) return;
    // Expanding a draft keeps the reading position. Send and Jump to latest
    // own navigation, including when viewing an older page of the conversation.
    foldedCaretLock.onExpand();
  }, [foldedCaretLock]);
  const { box, compact, expanded } = useCompactComposer(fold, {
    hidden,
    compactOnNarrow: !isTabletWeb,
    forceExpanded: editorExpanded,
    onExpand: handleCompactExpand,
  });
  const captureExpandMotion = useExpandedSurfaceMotion(box, editorExpanded);
  const toggleEditorExpanded = useCallback(() => {
    captureExpandMotion();
    triggerHaptic(api.platform, api.ui, "selection");
    setEditorExpanded((v) => !v);
  }, [api.platform, api.ui, captureExpandMotion]);

  const enterKeyHint: "enter" | "send" = isVirtualKb || sendKey === "mod-enter" ? "enter" : "send";
  return {
    box,
    compact,
    expanded,
    editorExpanded,
    previewMode,
    setPreviewMode,
    editorRef,
    recall,
    compactExpandStateRef,
    foldedCaretLock,
    toggleEditorExpanded,
    expandKbd,
    isVirtualKb,
    isTabletWeb,
    enterKeyHint,
    sendKey,
    placeholder: ({ blocked, running, start }: { blocked?: boolean; running: boolean; start?: string | undefined }) =>
      blocked
        ? t("composer.ph.blocked")
        : running
          ? t(compact && !expanded ? "composer.ph.runningCompact" : "composer.ph.running")
          : (start ?? t("composer.ph.reply")),
  };
}
type Surface = ReturnType<typeof useComposerSurface>;

export function ComposerDock({ target, children }: PropsWithChildren<{ target: string }>) {
  return (
    <div className="dock" data-target={target}>
      <div className="dock-in">
        <ChristmasTrim />
        {children}
      </div>
    </div>
  );
}

type InputOptions = Omit<ComponentPropsWithoutRef<typeof ComposerInput>, "surface" | "value"> &
  ({ value: string } | { prefixLength: number });

// Only the personal editor subscribes to the persistent draft store. A
// controlled draft never falls back to that store, even when it is empty.
function DraftEditor({
  target,
  prefixLength,
  ...props
}: Omit<ComponentPropsWithoutRef<typeof ComposerInput>, "value"> & { target: string; prefixLength: number }) {
  const value = useUi((s) => (s.drafts[target] ?? "").slice(prefixLength));
  return <ComposerInput {...props} value={value} />;
}

export function ComposerSurface({
  above,
  beforeInput,
  input,
  picker,
  toolbar,
  canExpand,
  surface,
  target,
  blocked: hardBlocked = false,
  dragging = false,
  command,
  goal,
  start,
  foldable = true,
  hasReference,
  voicePhase,
  hasText,
  materials,
  banner,
  children,
  ...drag
}: PropsWithChildren<
  {
    above?: ReactNode;
    beforeInput?: ReactNode;
    picker: ReturnType<typeof useComposerPicker>;
    input: InputOptions;
    toolbar: Omit<
      ComponentPropsWithoutRef<typeof ComposerToolbar>,
      "mobile" | "children" | "mention" | "expand" | "leading"
    > & {
      insert?: readonly AttachMenuAction[];
      before?: (stop: ReactNode) => ReactNode;
      extra?: ReactNode;
      pending?: ReactNode;
      commandButton?: ReactNode;
      submit: Omit<ComponentPropsWithoutRef<typeof SubmitButton>, "shortcut" | "onSend"> & { hasPayload?: boolean };
      stop?:
        | {
            stopping: boolean;
            disabled: boolean;
            label?: string;
            tip?: string;
            run: () => void;
          }
        | undefined;
      onFind?: (() => void) | undefined;
      attachments?: {
        materialCount: number;
        items: (anchor: HTMLElement) => Omit<ComposerAttachMenuProps, "close">;
      };
    };
    canExpand: boolean;
    surface: Surface;
    target: string;
    blocked?: boolean;
    dragging?: boolean;
    command?: string | undefined;
    goal?: boolean;
    start?: boolean;
    foldable?: boolean;
    hasReference?: boolean;
    voicePhase?: string | undefined;
    hasText: boolean;
    materials?: boolean;
    banner?: boolean;
  } & Pick<ComponentPropsWithoutRef<"div">, "onDragEnter" | "onDragOver" | "onDragLeave" | "onDrop">
>) {
  const api = useShell();
  const t = useT();
  const mobile = useFormTier() === "mobile";
  const { before, onFind, attachments, insert, extra, pending, commandButton, submit, stop, ...bar } = toolbar;
  const stopLabel = t(stop?.stopping ? "composer.stopping" : "composer.stop");
  const stopButton = stop ? (
    <StopButton
      stopping={stop.stopping}
      disabled={stop.disabled || stop.stopping}
      aria-label={stop.label ?? stopLabel}
      data-tip={stop.tip ?? stopLabel}
      onClick={() => {
        triggerHaptic(api.platform, api.ui, "light");
        stop.run();
      }}
    />
  ) : null;
  const { hasPayload = hasText, ...sendButton } = submit;
  const queue = hasPayload ? submit.mode : undefined;
  const expand = <ComposerExpandButton surface={surface} available={canExpand} />;
  const { box, compact, expanded, editorExpanded, editorRef, compactExpandStateRef, foldedCaretLock } = surface;
  const visuallyCompact = compact && foldable && !hasReference && !banner && !materials;
  compactExpandStateRef.current = { visuallyCompact, restingCapsule: visuallyCompact && !expanded && !hardBlocked };
  return (
    <ComposerDock target={target}>
      {above}
      {/* biome-ignore lint/a11y/noStaticElementInteractions: dropzone, resting-capsule tap focus and Escape keyboard exit */}
      <div
        ref={box}
        className={`composer${hardBlocked ? " disabled" : ""}${dragging ? " is-drag" : ""}${editorExpanded ? " is-tall" : ""}`}
        data-target={target}
        data-armed-command={command}
        data-goal-mode={goal ? "true" : undefined}
        data-start={start ? "label" : undefined}
        data-compact={compact && foldable ? "auto" : "off"}
        data-expanded={compact && (expanded || hasReference) ? "true" : undefined}
        data-voice-phase={voicePhase}
        data-has-draft={hasText ? "true" : undefined}
        data-has-materials={materials ? "true" : undefined}
        data-has-blocked={banner ? "true" : undefined}
        style={{ position: "relative" }}
        {...drag}
        onPointerDown={(e) => {
          foldedCaretLock.armFromPointer(e.target);
        }}
        onPointerCancel={() => {
          foldedCaretLock.cancelPointer();
        }}
        onMouseDown={(e) => {
          if (compactExpandStateRef.current.restingCapsule) {
            foldedCaretLock.armFromPointer(e.target);
          }
        }}
        onClick={(e) => {
          if (hardBlocked) return;
          if (foldedCaretLock.consumeClick(e.target)) return;
          if (!compact || expanded) return;
          const target = e.target as Element | null;
          if (target?.closest('button, a, input, [role="button"], .composer-editor')) return;
          editorRef.current?.focus();
        }}
        onKeyDown={(e) => {
          if (
            !compact ||
            e.key !== "Escape" ||
            e.defaultPrevented ||
            e.nativeEvent.isComposing ||
            e.keyCode === 229 ||
            api.overlays.hasOverlay()
          )
            return;
          const active = document.activeElement;
          if (!(active instanceof HTMLElement) || !e.currentTarget.contains(active)) return;
          e.preventDefault();
          e.stopPropagation();
          active.blur();
        }}
      >
        {compact ? <span className="composer-surface" aria-hidden="true" /> : null}
        {beforeInput}
        {"value" in input ? (
          <ComposerInput {...picker.input} {...input} surface={surface} />
        ) : (
          <DraftEditor {...picker.input} {...input} target={target} surface={surface} />
        )}
        {picker.popup}
        {before?.(stopButton)}
        <ComposerToolbar
          {...bar}
          mobile={mobile}
          leading={
            <ComposerAddButton
              tip={t(attachments ? "composer.attach.tip" : "composer.attach.label")}
              materialCount={attachments?.materialCount ?? 0}
              openMenu={(anchor) => {
                const menu = attachments?.items(anchor);
                openComposerAttachMenu(api.overlays, anchor, {
                  ...menu,
                  attachments: menu?.attachments ?? [],
                  insert: [
                    {
                      ...picker.menuItem,
                      shortcutOnly: composerControlVisible(anchor, "[data-composer-mention]"),
                      disabled: hardBlocked || input.previewMode,
                    },
                    ...(menu?.insert ?? []),
                    {
                      id: "expand",
                      label: t(editorExpanded ? "composer.collapse" : "composer.expand"),
                      icon: editorExpanded ? "down" : "up",
                      run: surface.toggleEditorExpanded,
                      kbd: surface.isVirtualKb ? undefined : surface.expandKbd,
                    },
                    {
                      id: "code",
                      label: t("composer.fmtFence"),
                      icon: "code",
                      disabled: hardBlocked || input.previewMode,
                      run: () => editorRef.current?.format("fence"),
                    },
                    ...(onFind ? [{ id: "find", label: t("chat.find"), icon: "search" as const, run: onFind }] : []),
                    ...(insert ?? []),
                  ],
                });
              }}
            />
          }
          mention={picker.mention}
          expand={expand}
        >
          {extra}
          {pending ?? (
            <>
              {commandButton ??
                ((queue || !stop) && (
                  <SubmitButton
                    {...sendButton}
                    mode={queue}
                    shortcut={surface.isVirtualKb ? undefined : composerSendChord(surface.sendKey)}
                    onSend={() => input.onSend(false)}
                  />
                ))}
              {stopButton}
            </>
          )}
        </ComposerToolbar>
        {children}
      </div>
    </ComposerDock>
  );
}

function ComposerExpandButton({ surface, available }: { surface: Surface; available: boolean }) {
  const { editorExpanded, isVirtualKb, toggleEditorExpanded, expandKbd } = surface;
  const t = useT();
  return editorExpanded || available ? (
    <button
      type="button"
      className={`chip icon${editorExpanded ? " on" : ""}`}
      aria-pressed={editorExpanded}
      aria-label={t(editorExpanded ? "composer.collapse" : "composer.expand")}
      data-tip={t(editorExpanded ? "composer.collapse" : "composer.expand")}
      data-kbd={isVirtualKb ? undefined : expandKbd}
      onClick={toggleEditorExpanded}
    >
      <Icon name={editorExpanded ? "down" : "up"} cls="xs" />
    </button>
  ) : null;
}

function ComposerToolbar({
  mobile,
  hidden,
  leading,
  executor,
  context,
  mention,
  permission,
  mode,
  controls,
  expand,
  children,
}: PropsWithChildren<{
  mobile: boolean;
  hidden?: boolean;
  leading?: ReactNode;
  executor?: ReactNode;
  mention: ReactNode;
  permission: ReactNode;
  mode?: ReactNode;
  controls?: ReactNode;
  expand: ReactNode;
  context?: ReactNode;
}>) {
  return (
    <div className="cbar" hidden={hidden} data-mobile={mobile ? "true" : undefined}>
      <div className="l">
        {leading}
        {mobile ? (
          <div className="cbar-strip">
            {executor}
            {mode}
            {permission}
            {controls}
            {mention}
            {context}
            {expand}
          </div>
        ) : (
          <>
            {mention}
            {permission}
            {mode}
            {controls}
            {expand}
          </>
        )}
      </div>
      <div className="r">
        {!mobile && (
          <>
            {executor}
            {context}
          </>
        )}
        {children}
      </div>
    </div>
  );
}

function ComposerAddButton({
  tip,
  openMenu,
  materialCount = 0,
}: {
  tip: string;
  openMenu: (anchor: HTMLElement) => void;
  materialCount?: number;
}) {
  const t = useT();
  return (
    <button
      type="button"
      className="chip icon"
      data-composer-add=""
      data-tip={tip}
      aria-label={t("composer.attach.label")}
      aria-haspopup="menu"
      onClick={(e) => openMenu(e.currentTarget)}
    >
      <Icon name="plus" />
      {materialCount > 0 ? <span className="attach-badge num">{materialCount}</span> : null}
    </button>
  );
}

// The caller owns the draft store and session capabilities. Keep the editor
// mounted while previewing so undo history and selection survive mode changes.
function ComposerInput({
  surface,
  previewMode,
  setPreviewMode,
  preview,
  historyPrompts,
  onChange,
  onBlur,
  onKeyDown,
  onSend,
  ...editor
}: Omit<ComposerEditorProps, "expanded" | "enterKeyHint" | "className" | "onKeyDown"> & {
  surface: Surface;
  previewMode: boolean;
  setPreviewMode: (value: boolean) => void;
  preview: ReactNode;
  historyPrompts?: readonly string[] | undefined;
  onKeyDown?: (event: KeyboardEvent, shortcut: ShortcutId | null) => boolean | undefined;
  onSend: (alternate: boolean) => void;
}) {
  const api = useShell();
  const { editorRef, editorExpanded, foldedCaretLock, recall } = surface;
  const showingPreview = editorExpanded && previewMode;
  return (
    <>
      {editorExpanded && (
        <ComposerModeBar
          text={editor.value}
          previewMode={previewMode}
          onChangeMode={(next) => {
            setPreviewMode(next);
            if (!next) requestAnimationFrame(() => editorRef.current?.focus());
          }}
          onFormat={(action) => editorRef.current?.format(action)}
        />
      )}
      {showingPreview && <div className="composer-preview-pane composer-pane-in">{preview}</div>}
      <LazyComposerEditor
        {...editor}
        ref={editorRef}
        expanded={editorExpanded}
        className={showingPreview ? "is-hidden" : undefined}
        enterKeyHint={surface.enterKeyHint}
        onChange={(text, tokens) => {
          foldedCaretLock.disarm();
          if (recall.current?.text !== text) recall.current = null;
          onChange(text, tokens);
        }}
        onBlur={() => {
          foldedCaretLock.disarm();
          onBlur?.();
        }}
        onKeyDown={(event) => {
          if (event.isComposing || event.keyCode === 229) return false;
          const shortcut = resolveShortcutEvent(event, api.ui.getState().prefs.shortcuts, { scopes: ["conversation"] });
          if (shortcut === "expand-composer") {
            event.preventDefault();
            surface.toggleEditorExpanded();
            return true;
          }
          const handled = onKeyDown?.(event, shortcut);
          if (handled !== undefined) return handled;
          if (
            historyPrompts?.length &&
            (event.key === "ArrowUp" || event.key === "ArrowDown") &&
            !event.metaKey &&
            !event.ctrlKey &&
            !event.shiftKey &&
            !event.altKey
          ) {
            const last = recall.current;
            // Edits from another pane must never be overwritten by an old recall cursor.
            const index = last && last.text === editor.value ? last.index : -1;
            const up = event.key === "ArrowUp";
            if (index >= 0 || (up && editorRef.current?.isEmpty())) {
              const next = up ? Math.min(historyPrompts.length - 1, index + 1) : index - 1;
              const text = historyPrompts[next] ?? "";
              event.preventDefault();
              recall.current = next < 0 ? null : { index: next, text };
              editorRef.current?.setText(text);
              return true;
            }
          }
          return handleComposerSendKey(event, surface.sendKey, surface.isVirtualKb, (alternate) => {
            recall.current = null;
            onSend(alternate);
          });
        }}
      />
    </>
  );
}
