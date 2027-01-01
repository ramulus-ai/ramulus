// Unified Tier-4 frosted glass trigger popover for `@` (files / agents / worktrees),
// `/` (Host actions / linked UI controls / native Agent commands / skills),
// and `#` (staged / unstaged Git diffs). Shared by Composer and DesignChatPane.

import type { ExecutorInfo } from "@ramulus/core";
import { type RefObject, useEffect, useRef, useState } from "react";
import { useT } from "../i18n.tsx";
import { AgentMark, ExecMark, FileIcon, Icon } from "../icons.tsx";
import { useTabHidden } from "../shell/context.ts";
import { SurfacePending } from "../ui/SurfacePending.tsx";
import type { AttachMenuAction } from "./ComposerAttachMenu.tsx";
import type { ComposerEditorHandle, ComposerTrigger, TriggerKind } from "./ComposerEditor.tsx";
import { InlineTokenIcon } from "./inline-token-icons.tsx";
import { attentionKey, stateKey } from "./labels.ts";
import { buildHighlightSpans, type TriggerCandidate, type TriggerSection } from "./use-composer-triggers.ts";

export interface ComposerTriggerPopProps {
  popRef: RefObject<HTMLDivElement | null>;
  trigger: ComposerTrigger & { sel: number };
  sections: TriggerSection[];
  flat: TriggerCandidate[];
  totalAvailable: number;
  /** Which trigger symbol tabs to display in the header (defaults to `["@", "/", "#"]`). */
  tabs?: readonly TriggerKind[] | undefined;
  /** Optional accessible heading override for the listbox. */
  headingLabel?: string | undefined;
  exec?: ExecutorInfo | undefined;
  branchName?: string | null | undefined;
  filesLoaded: boolean;
  changesLoaded?: boolean | undefined;
  fileSearchLive?: boolean;
  fileSearchError?: string | null;
  onRetryFiles?: () => void;
  slashSyncing?: boolean;
  slashProbeError?: string | null;
  onRefreshSlash?: () => void;
  onOpenLibrary?: () => void;
  virtualKb?: boolean;
  onSelect: (cand: TriggerCandidate) => void;
  onHoverIndex: (index: number) => void;
  onSwitchTrigger: (kind: TriggerKind) => void;
  onInteractStart?: () => void;
  onInteractEnd?: () => void;
  onScrollKeepFocus?: () => void;
}

// Keep popup selection and dismissal with the draft, independent of its data source.
export function useComposerTriggerState() {
  const [trigger, setTrigger] = useState<(ComposerTrigger & { sel: number }) | null>(null);
  const dismissedTriggerRef = useRef<string | null>(null);
  return { trigger, setTrigger, dismissedTriggerRef };
}

type PickerOptions = Omit<
  ComposerTriggerPopProps,
  "popRef" | "trigger" | "onHoverIndex" | "onSwitchTrigger" | "onInteractStart" | "onInteractEnd" | "onScrollKeepFocus"
> & {
  disabled: boolean;
  onEditorFocus?: (() => void) | undefined;
  onMention?: () => void;
};

export function useComposerPicker(
  { trigger, setTrigger, dismissedTriggerRef }: ReturnType<typeof useComposerTriggerState>,
  { box, editorRef }: { box: RefObject<HTMLElement | null>; editorRef: RefObject<ComposerEditorHandle | null> },
  { disabled, onEditorFocus, onMention, ...options }: PickerOptions,
) {
  const t = useT();
  const hidden = useTabHidden();
  const { flat: filtered, onSelect: pickCandidate, virtualKb: isVirtualKb } = options;
  const blurTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mentionPopRef = useRef<HTMLDivElement>(null);
  const mentionInteractingRef = useRef(false);
  function cancelBlur() {
    if (blurTimerRef.current) clearTimeout(blurTimerRef.current);
    blurTimerRef.current = null;
  }
  function interact() {
    mentionInteractingRef.current = true;
    cancelBlur();
  }
  function release() {
    mentionInteractingRef.current = false;
  }
  function dismiss() {
    if (trigger) dismissedTriggerRef.current = `${trigger.kind}:${trigger.from}:${trigger.to}:${trigger.query}`;
    setTrigger(null);
  }
  useEffect(() => {
    if (hidden) return;
    return () => {
      mentionInteractingRef.current = false;
      if (blurTimerRef.current) clearTimeout(blurTimerRef.current);
      blurTimerRef.current = null;
    };
  }, [hidden]);
  // Dismiss @mention / /skill popup only when tapping outside both the popup and the composer.
  useEffect(() => {
    if (!trigger) return;
    const onPointerDownOutside = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (mentionPopRef.current?.contains(target) || box.current?.contains(target)) return;
      mentionInteractingRef.current = false;
      setTrigger(null);
    };
    window.addEventListener("pointerdown", onPointerDownOutside, true);
    return () => window.removeEventListener("pointerdown", onPointerDownOutside, true);
  }, [trigger, box, setTrigger]);
  const input = {
    triggerOpen: Boolean(trigger),
    onTriggerChange: (next: ComposerTrigger | null) => {
      if (!next || (options.tabs && !options.tabs.includes(next.kind))) {
        dismissedTriggerRef.current = null;
        setTrigger(null);
        return;
      }
      const key = `${next.kind}:${next.from}:${next.to}:${next.query}`;
      if (dismissedTriggerRef.current === key) return;
      dismissedTriggerRef.current = null;
      setTrigger((prev) => ({
        ...next,
        sel: prev && prev.kind === next.kind && prev.query === next.query ? prev.sel : 0,
      }));
    },
    onFocus: () => {
      cancelBlur();
      onEditorFocus?.();
    },
    onBlur: () => {
      if (hidden || mentionInteractingRef.current) return;
      cancelBlur();
      blurTimerRef.current = setTimeout(() => {
        blurTimerRef.current = null;
        if (!mentionInteractingRef.current && !mentionPopRef.current?.contains(document.activeElement))
          setTrigger(null);
      }, 150);
    },
    onKeyDown: (e: KeyboardEvent) => {
      // Trigger popup navigation (clamped safely against async list shrinks + scrollIntoView)
      if (trigger && filtered.length) {
        const safeSel = Math.min(trigger.sel, filtered.length - 1);
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return false;
          e.preventDefault();
          const d = e.key === "ArrowDown" ? 1 : -1;
          const nextSel = (safeSel + d + filtered.length) % filtered.length;
          setTrigger({ ...trigger, sel: nextSel });
          requestAnimationFrame(() => {
            mentionPopRef.current
              ?.querySelectorAll<HTMLElement>('[role="option"]')
              [nextSel]?.scrollIntoView({ block: "nearest" });
          });
          return true;
        }
        if (e.key === "Enter" || (e.key === "Tab" && !e.ctrlKey && !e.metaKey && !e.altKey)) {
          e.preventDefault();
          const hit = filtered[safeSel];
          if (hit) pickCandidate(hit);
          return true;
        }
      }
      if (e.key === "Escape" && trigger) {
        e.preventDefault();
        e.stopPropagation();
        dismiss();
        return true;
      }
      return undefined;
    },
  };
  const popup = trigger ? (
    <ComposerTriggerPop
      {...options}
      popRef={mentionPopRef}
      trigger={trigger}
      onHoverIndex={(idx) => setTrigger((prev) => (prev ? { ...prev, sel: idx } : prev))}
      onSwitchTrigger={(nextKind) => {
        dismissedTriggerRef.current = null;
        editorRef.current?.switchTrigger(nextKind, { from: trigger.from, to: trigger.to });
      }}
      onInteractStart={interact}
      onInteractEnd={release}
      onScrollKeepFocus={cancelBlur}
    />
  ) : null;
  function insertMention() {
    dismissedTriggerRef.current = null;
    if (onMention) onMention();
    else editorRef.current?.triggerSymbol("@");
  }
  const menuItem: AttachMenuAction = {
    id: "mention",
    label: options.headingLabel ?? t("composer.attach.ref"),
    ...(options.headingLabel ? {} : { detail: t("composer.attach.refDetail") }),
    icon: "at",
    kbd: isVirtualKb ? undefined : "@",
    run: insertMention,
  };
  const mention = (
    <button
      type="button"
      className={`chip icon mention-toggle${trigger?.kind === "@" ? " on" : ""}`}
      data-composer-mention=""
      disabled={disabled}
      aria-label={options.headingLabel ?? t("composer.mentionBtn")}
      aria-expanded={trigger?.kind === "@"}
      aria-haspopup="listbox"
      data-tip={options.headingLabel ?? t("composer.mentionBtnTip")}
      data-kbd={isVirtualKb ? undefined : "@"}
      onPointerDown={(e) => {
        interact();
        if (e.pointerType === "mouse") e.preventDefault();
      }}
      onPointerUp={release}
      onPointerCancel={release}
      onClick={() => {
        release();
        if (trigger?.kind === "@") {
          dismiss();
          editorRef.current?.focus();
        } else {
          insertMention();
        }
      }}
    >
      <Icon name="at" />
    </button>
  );
  return { input, popup, mention, menuItem };
}

function HighlightText({ text, query }: { text: string; query: string }) {
  const spans = buildHighlightSpans(text, query);
  let offset = 0;
  return (
    <>
      {spans.map((s) => {
        const key = `${offset}:${s.match ? "m" : "t"}:${s.text}`;
        offset += s.text.length;
        return s.match ? (
          <mark key={key} className="tp-hl">
            {s.text}
          </mark>
        ) : (
          <span key={key}>{s.text}</span>
        );
      })}
    </>
  );
}

const TRIGGER_TABS: readonly TriggerKind[] = ["@", "/", "#"];

export function ComposerTriggerPop({
  popRef,
  trigger,
  sections,
  flat,
  totalAvailable,
  tabs = TRIGGER_TABS,
  headingLabel,
  exec,
  branchName,
  filesLoaded,
  changesLoaded,
  fileSearchLive = true,
  fileSearchError,
  onRetryFiles,
  slashSyncing = false,
  slashProbeError,
  onRefreshSlash,
  onOpenLibrary,
  virtualKb = false,
  onSelect,
  onHoverIndex,
  onSwitchTrigger,
  onInteractStart,
  onInteractEnd,
  onScrollKeepFocus,
}: ComposerTriggerPopProps) {
  const t = useT();
  const safeSel = flat.length ? Math.min(trigger.sel, flat.length - 1) : 0;
  const activeCand = flat[safeSel] ?? null;
  const loaded = trigger.kind === "#" ? changesLoaded : trigger.kind === "@" ? filesLoaded : undefined;
  const showFileStatus = loaded !== undefined && (Boolean(fileSearchError) || !loaded);

  const heading =
    (trigger.kind === "@" ? headingLabel : undefined) ??
    (trigger.kind === "/"
      ? t("composer.trigger.tab.slash")
      : trigger.kind === "#"
        ? t("composer.trigger.changes")
        : t("composer.mentionBtnTip"));

  const tabLabel = (k: TriggerKind) =>
    k === "@"
      ? t("composer.trigger.tab.at")
      : k === "/"
        ? t("composer.trigger.tab.slash")
        : t("composer.trigger.tab.hash");

  let optIdx = 0;

  return (
    <div
      ref={popRef}
      className="pop mention-pop trigger-pop"
      data-trigger-kind={trigger.kind}
      role="listbox"
      aria-label={heading}
      onPointerDown={() => onInteractStart?.()}
      onPointerUp={() => onInteractEnd?.()}
      onPointerCancel={() => onInteractEnd?.()}
    >
      {/* Unified header with clickable @ / # switcher and live executor/branch context */}
      <div className="tp-head">
        <div className="tp-tabs" role="tablist" aria-label={t("composer.trigger.switch")}>
          {tabs.map((k) => {
            const active = trigger.kind === k;
            return (
              <button
                key={k}
                type="button"
                role="tab"
                aria-selected={active}
                className={`tp-tab${active ? " is-active" : ""}`}
                onPointerDown={(e) => {
                  if (e.pointerType === "mouse") e.preventDefault();
                }}
                onClick={() => {
                  onInteractEnd?.();
                  if (!active) onSwitchTrigger(k);
                }}
              >
                <span className="tp-tab-sym" aria-hidden="true">
                  {k}
                </span>
                <span className="tp-tab-lbl">{tabLabel(k)}</span>
              </button>
            );
          })}
        </div>

        <div className="tp-ctx">
          {trigger.kind === "/" ? (
            <>
              {exec ? <ExecMark executor={exec.id} /> : null}
              <span className="tp-ctx-name ell">{exec?.name ?? t("composer.trigger.tab.slash")}</span>
              {slashSyncing ? (
                <span className="spin tp-spin" role="status" aria-label={t("composer.trigger.syncing")} />
              ) : (
                <span className="tp-ctx-count num">{totalAvailable}</span>
              )}
              {slashProbeError && onRefreshSlash ? (
                <button
                  type="button"
                  className="ibtn xs tp-refresh"
                  data-tip={slashProbeError}
                  aria-label={t("common.retry")}
                  onPointerDown={(e) => {
                    if (e.pointerType === "mouse") e.preventDefault();
                  }}
                  onClick={() => {
                    onInteractEnd?.();
                    onRefreshSlash();
                  }}
                >
                  <Icon name="reload" cls="xs" />
                </button>
              ) : null}
            </>
          ) : trigger.kind === "#" ? (
            <>
              <Icon name="branch" cls="xs" />
              {branchName ? <span className="tp-ctx-name ell">{branchName}</span> : null}
              <span className="tp-ctx-count num">{totalAvailable}</span>
            </>
          ) : (
            <>
              {!filesLoaded ? <span className="spin tp-spin" /> : null}
              <span className="tp-ctx-count num">{totalAvailable}</span>
            </>
          )}
        </div>
      </div>

      {/* Scrollable candidate list */}
      <div className="tp-body" onScroll={() => onScrollKeepFocus?.()}>
        {showFileStatus ? (
          <div className="mention-group tp-section">
            <div className="mgroup tp-group">
              {t(trigger.kind === "#" ? "composer.trigger.changes" : "composer.trigger.files")}
            </div>
            {fileSearchError ? (
              <div className="empty-note">
                {t("palette.fileFailed", { message: fileSearchError })}{" "}
                {onRetryFiles ? (
                  <button
                    type="button"
                    className="link-btn"
                    disabled={!fileSearchLive}
                    onClick={() => {
                      onInteractEnd?.();
                      onRetryFiles();
                    }}
                  >
                    {t("common.retry")}
                  </button>
                ) : null}
              </div>
            ) : (
              <div className="empty-note">
                {fileSearchLive ? (
                  <SurfacePending variant="inline" labelKey="palette.loadingFiles" />
                ) : (
                  t("conn.reconnecting")
                )}
              </div>
            )}
          </div>
        ) : null}

        {!flat.length && loaded !== false ? (
          <div className="empty-note tp-empty">
            <span>
              {trigger.kind === "#" && totalAvailable === 0
                ? t("composer.trigger.noChanges")
                : trigger.kind === "/" && totalAvailable === 0
                  ? t("composer.trigger.noCommands")
                  : t("composer.trigger.none")}
            </span>
            {trigger.kind === "/" && totalAvailable === 0 && onOpenLibrary ? (
              <button
                type="button"
                className="btn xs ghost"
                onPointerDown={(e) => {
                  if (e.pointerType === "mouse") e.preventDefault();
                }}
                onClick={() => {
                  onInteractEnd?.();
                  onOpenLibrary();
                }}
              >
                <Icon name="spark" cls="xs" />
                <span>{t("composer.trigger.openLibrary")}</span>
              </button>
            ) : null}
          </div>
        ) : null}

        {sections.map((section) => (
          <div key={section.id} className="mention-group tp-section">
            <div className="mgroup tp-group">{section.label}</div>
            {section.items.map((cand) => {
              const i = optIdx++;
              const selected = i === safeSel;
              const isDiff = trigger.kind === "#";
              const hasDiffStats = isDiff && ((cand.additions ?? 0) > 0 || (cand.deletions ?? 0) > 0);
              const useTokenIcon = cand.tone === "skill" || cand.tone === "worktree";
              return (
                <button
                  key={cand.key}
                  type="button"
                  className={`mi mention-row tp-item${cand.disabledReason ? " is-disabled" : ""}`}
                  role="option"
                  aria-selected={selected}
                  aria-disabled={cand.disabledReason ? true : undefined}
                  onPointerDown={(e) => {
                    if (e.pointerType === "mouse") e.preventDefault();
                  }}
                  onMouseMove={() => {
                    if (i !== safeSel) onHoverIndex(i);
                  }}
                  onClick={() => {
                    onInteractEnd?.();
                    onSelect(cand);
                  }}
                >
                  {cand.kind === "file" ? (
                    <span className="mention-ic fmark tp-ico is-file">
                      <FileIcon name={cand.ref} />
                    </span>
                  ) : cand.kind === "agent" && cand.agent ? (
                    <span className="mention-ic tp-ico is-agent">
                      <AgentMark
                        agent={cand.agent}
                        label={cand.sub || cand.label}
                        stateLabel={
                          cand.agent.attention ? t(attentionKey(cand.agent.attention)) : t(stateKey(cand.agent.state))
                        }
                      />
                    </span>
                  ) : (
                    <span className={`mention-ic tp-ico is-${cand.tone}`}>
                      {useTokenIcon ? (
                        <InlineTokenIcon
                          kind={cand.tone === "skill" ? "skill" : "worktree"}
                          className="im-svg tp-tok-svg"
                        />
                      ) : (
                        <Icon name={cand.icon} cls="sm" />
                      )}
                    </span>
                  )}

                  <span className="mention-main tp-main">
                    <span className="tp-line1">
                      <span className="mention-label tp-name">
                        <HighlightText text={cand.label} query={trigger.query} />
                      </span>
                      {cand.argumentHint ? <span className="tp-arg">{cand.argumentHint}</span> : null}
                      {cand.matchedAlias ? <span className="tp-alias">= {cand.matchedAlias}</span> : null}
                    </span>
                    {cand.disabledReason ? (
                      <span className="mention-sub tp-sub tp-warn">{cand.disabledReason}</span>
                    ) : cand.sub ? (
                      <span className="mention-sub tp-sub">{cand.sub}</span>
                    ) : null}
                  </span>

                  <span className="tp-trail">
                    {hasDiffStats ? (
                      <span className="tp-diff num">
                        {(cand.additions ?? 0) > 0 ? <span className="tp-diff-add">+{cand.additions}</span> : null}
                        {(cand.deletions ?? 0) > 0 ? <span className="tp-diff-del">−{cand.deletions}</span> : null}
                      </span>
                    ) : null}
                    {cand.badge ? (
                      <span
                        className={`mention-badge tp-badge is-${cand.badgeTone ?? "muted"}`}
                        data-tone={cand.badgeTone}
                      >
                        {cand.badge}
                      </span>
                    ) : null}
                  </span>
                </button>
              );
            })}
          </div>
        ))}
      </div>

      {/* Desktop fine-pointer footer: full untruncated detail + keyboard hints */}
      {!virtualKb && flat.length > 0 ? (
        <div className="tp-foot">
          <span className="tp-foot-detail ell">{activeCand?.detail ?? ""}</span>
          <span className="tp-foot-keys" aria-hidden="true">
            <span className="kbd">↑↓</span>
            <span className="kbd">↵</span>
            <span className="kbd">Esc</span>
          </span>
        </div>
      ) : null}
    </div>
  );
}
