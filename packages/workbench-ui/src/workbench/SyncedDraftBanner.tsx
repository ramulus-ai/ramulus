// Calm concentric cross-device & stashed draft continuity cards + per-target remote draft badges.
import type { SyncedDraft, SyncedDraftScope } from "@ramulus/core";
import { memo, useEffect, useRef, useState } from "react";
import { formatBytesCompact, formatRelativeTime } from "../destinations/history/store.ts";
import { useT } from "../i18n.tsx";
import type { IconName } from "../icon-paths.ts";
import { Icon } from "../icons.tsx";
import type { StashedNewDraft } from "../state/draft-store.ts";
import { countSyncedDraftExtras, resolveDraftPlatformIcon, useRemoteSyncedDraft } from "./model/draft-continuity.ts";
import { useNow } from "./use-now.ts";

const COLLAPSED_CHIP_LIMIT = 3;

interface DraftPreviewChip {
  key: string;
  icon: IconName;
  label: string;
  meta?: string | undefined;
  thumbUrl?: string | null | undefined;
  mono?: boolean | undefined;
}

function basenameOf(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

function snippetRangeLabel(lineStart?: number, lineEnd?: number, lineCount?: number): string | undefined {
  if (lineStart != null && lineStart > 0) {
    if (lineEnd != null && lineEnd > lineStart) return `L${lineStart}–${lineEnd}`;
    return `L${lineStart}`;
  }
  if (lineCount != null && lineCount > 0) return `${lineCount}L`;
  return undefined;
}

function buildSyncedChips(draft: SyncedDraft): DraftPreviewChip[] {
  return [
    ...draft.attachments.map((att) => ({
      key: `att:${att.id}`,
      icon: (att.kind === "image" || att.kind === "browser_capture" ? "camera" : "file") as IconName,
      label: att.name,
      meta: att.size > 0 ? formatBytesCompact(att.size) : undefined,
      thumbUrl: att.lqip ?? null,
    })),
    ...draft.snippets.map((snip) => ({
      key: `snip:${snip.id}`,
      icon: "code" as IconName,
      label: snip.sourcePath ? basenameOf(snip.sourcePath) : snip.name,
      meta: snippetRangeLabel(snip.lineStart, snip.lineEnd, snip.lineCount),
      mono: true,
    })),
    ...draft.captures.map((cap) => ({
      key: `cap:${cap.id}`,
      icon: "globe" as IconName,
      label: cap.name,
      thumbUrl: cap.ref?.lqip ?? null,
    })),
  ];
}

function buildStashedChips(draft: StashedNewDraft): DraftPreviewChip[] {
  const chips: DraftPreviewChip[] = [];
  if (draft.suite) {
    chips.push({
      key: `suite:${draft.suite}`,
      icon: "sparkles",
      label: draft.suite,
      mono: true,
    });
  }
  for (const mat of draft.materials) {
    if (mat.kind === "image") {
      chips.push({
        key: `mat:${mat.id}`,
        icon: "camera",
        label: mat.name,
        meta: mat.size > 0 ? formatBytesCompact(mat.size) : undefined,
        thumbUrl: mat.localUrl || mat.lqip || null,
      });
    } else if (mat.kind === "file") {
      chips.push({
        key: `mat:${mat.id}`,
        icon: "file",
        label: mat.name,
        meta: mat.size > 0 ? formatBytesCompact(mat.size) : undefined,
      });
    } else if (mat.kind === "snippet") {
      chips.push({
        key: `mat:${mat.id}`,
        icon: "code",
        label: mat.sourcePath ? basenameOf(mat.sourcePath) : mat.name,
        meta: snippetRangeLabel(mat.lineStart, mat.lineEnd, mat.lineCount),
        mono: true,
      });
    } else if (mat.kind === "capture") {
      chips.push({
        key: `mat:${mat.id}`,
        icon: "globe",
        label: mat.name,
        thumbUrl: mat.localUrl || mat.ref?.lqip || null,
      });
    }
  }
  return chips;
}

interface DraftContinuityCardProps {
  kind: "synced" | "stashed";
  icon: IconName;
  sourceLabel: string;
  timestamp: number;
  text: string;
  extraCount: number;
  chips: readonly DraftPreviewChip[];
  contextTag?: string | null | undefined;
  revisionKey: string;
  liveRevision?: number | undefined;
  hasLocalContent: boolean;
  discarding?: boolean;
  discardLabel: string;
  onApply: () => void;
  onAppend?: (() => void) | undefined;
  onReplace?: (() => void) | undefined;
  onDiscard: () => void;
}

function DraftContinuityCard({
  kind,
  icon,
  sourceLabel,
  timestamp,
  text,
  extraCount,
  chips,
  contextTag,
  revisionKey,
  liveRevision,
  hasLocalContent,
  discarding = false,
  discardLabel,
  onApply,
  onAppend,
  onReplace,
  onDiscard,
}: DraftContinuityCardProps) {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  const [freshPulse, setFreshPulse] = useState(false);
  const prevRevRef = useRef<{ key: string; rev: number | undefined }>({ key: revisionKey, rev: liveRevision });
  // Tick calmly every 30s so relative timestamp ("Just now" -> "1m ago") stays accurate.
  useNow(true, 30_000);

  // Collapse expansion when switching targets, and pulse softly when an open draft receives a live SSE revision.
  useEffect(() => {
    const prev = prevRevRef.current;
    const sameTarget = prev.key === revisionKey;
    const revAdvanced = sameTarget && liveRevision !== undefined && prev.rev !== undefined && liveRevision > prev.rev;
    prevRevRef.current = { key: revisionKey, rev: liveRevision };
    if (!sameTarget) {
      setExpanded(false);
      setFreshPulse(false);
      return;
    }
    if (revAdvanced) {
      setFreshPulse(true);
      const timer = setTimeout(() => setFreshPulse(false), 900);
      return () => clearTimeout(timer);
    }
  }, [revisionKey, liveRevision]);

  const trimmedText = text.trim();
  const lineCount = trimmedText ? trimmedText.split("\n").length : 0;
  const hiddenChipCount = Math.max(0, chips.length - COLLAPSED_CHIP_LIMIT);
  const canExpand = lineCount > 1 || trimmedText.length > 84 || hiddenChipCount > 0;
  const visibleChips = expanded ? chips : chips.slice(0, COLLAPSED_CHIP_LIMIT);
  const relTime = timestamp > 0 ? formatRelativeTime(timestamp, t) : null;
  const hasConflict = Boolean(hasLocalContent && onAppend && onReplace);

  return (
    <section
      className="continuity-draft"
      data-kind={kind}
      data-conflict={hasConflict ? "true" : undefined}
      data-expanded={expanded ? "true" : undefined}
      data-fresh={freshPulse ? "true" : undefined}
      aria-label={sourceLabel}
      role="status"
    >
      <div className={hasConflict ? "continuity-draft-head is-conflict" : "continuity-draft-head"}>
        <div className="continuity-draft-meta">
          <span className="continuity-draft-ico" aria-hidden="true">
            <Icon name={icon} cls="xs" />
          </span>
          <span className="continuity-draft-title ell">{sourceLabel}</span>
          {relTime ? (
            <>
              <span className="continuity-draft-dot" aria-hidden="true">
                ·
              </span>
              <span className="continuity-draft-time">{relTime}</span>
            </>
          ) : null}
          {hasConflict ? <span className="continuity-draft-conflict-pill">{t("continuity.conflictBadge")}</span> : null}
        </div>
        <div className="continuity-draft-acts">
          {hasConflict ? (
            <>
              <button type="button" className="btn xs continuity-draft-apply" disabled={discarding} onClick={onAppend}>
                <Icon name="plus" cls="xs" />
                <span>{t("continuity.appendDraft")}</span>
              </button>
              <button
                type="button"
                className="btn xs ghost continuity-draft-replace"
                disabled={discarding}
                onClick={onReplace}
              >
                {t("continuity.replaceDraft")}
              </button>
            </>
          ) : (
            <button type="button" className="btn xs continuity-draft-apply" disabled={discarding} onClick={onApply}>
              <Icon name="arrowDown" cls="xs" />
              <span>{t("continuity.applyDraft")}</span>
            </button>
          )}
          <button
            type="button"
            className="ibtn xs continuity-draft-discard"
            disabled={discarding}
            aria-busy={discarding || undefined}
            aria-label={discardLabel}
            data-tip={discardLabel}
            onClick={onDiscard}
          >
            <Icon name="x" cls="xs" />
          </button>
        </div>
      </div>

      <div className="continuity-draft-paper">
        {canExpand ? (
          <button
            type="button"
            className="continuity-draft-preview-btn"
            aria-expanded={expanded}
            aria-label={expanded ? t("continuity.collapseDraft") : t("continuity.expandDraft")}
            onClick={() => setExpanded((v) => !v)}
          >
            <span className={`continuity-draft-preview${expanded ? " is-expanded" : ""}`}>
              {trimmedText || t("continuity.attachmentsOnly", { n: extraCount })}
            </span>
            <span className="continuity-draft-toggle-meta">
              {!expanded && lineCount > 2 ? (
                <span className="continuity-draft-lines num">{t("continuity.linesCount", { n: lineCount })}</span>
              ) : null}
              <span className="continuity-draft-chev" aria-hidden="true">
                <Icon name="chev" cls="xs" />
              </span>
            </span>
          </button>
        ) : (
          <div className="continuity-draft-preview-static">
            <span className="continuity-draft-preview">
              {trimmedText || t("continuity.attachmentsOnly", { n: extraCount })}
            </span>
          </div>
        )}

        {contextTag || visibleChips.length > 0 ? (
          <div className="continuity-draft-chips">
            {contextTag ? (
              <span className="continuity-draft-chip is-context">
                <Icon name="folder" cls="xs" />
                <span className="ell">{contextTag}</span>
              </span>
            ) : null}
            {visibleChips.map((chip) => (
              <span
                key={chip.key}
                className={`continuity-draft-chip${chip.thumbUrl ? " has-thumb" : ""}${chip.mono ? " is-mono" : ""}`}
                title={chip.meta ? `${chip.label} (${chip.meta})` : chip.label}
              >
                {chip.thumbUrl ? (
                  <img className="continuity-draft-thumb" src={chip.thumbUrl} alt="" aria-hidden="true" />
                ) : (
                  <Icon name={chip.icon} cls="xs" />
                )}
                <span className="ell">{chip.label}</span>
                {chip.meta ? <span className="continuity-draft-chip-meta num">{chip.meta}</span> : null}
              </span>
            ))}
            {!expanded && hiddenChipCount > 0 ? (
              <button type="button" className="continuity-draft-chip is-more" onClick={() => setExpanded(true)}>
                {t("continuity.moreItems", { n: hiddenChipCount })}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </section>
  );
}

export interface SyncedDraftBannerProps {
  draft: SyncedDraft;
  /** True when the local composer already holds unsent text or attachments (switches to Append / Replace). */
  hasLocalContent: boolean;
  /** Optional contextual matter label (Pet drafts tied to a specific Matter). */
  matterLabel?: string | null | undefined;
  /** True while a remote discard request is in flight. */
  discarding?: boolean;
  onApply: () => void;
  onAppend: () => void;
  onReplace: () => void;
  onDiscard: () => void;
}

export function SyncedDraftBanner({
  draft,
  hasLocalContent,
  matterLabel,
  discarding = false,
  onApply,
  onAppend,
  onReplace,
  onDiscard,
}: SyncedDraftBannerProps) {
  const t = useT();
  const sourceLabel = draft.deviceName
    ? t("continuity.fromDevice", { device: draft.deviceName })
    : t("continuity.resumeDraft");

  return (
    <DraftContinuityCard
      kind="synced"
      icon={resolveDraftPlatformIcon(draft.devicePlatform, draft.deviceName)}
      sourceLabel={sourceLabel}
      timestamp={draft.updatedAt}
      text={draft.text}
      extraCount={countSyncedDraftExtras(draft)}
      chips={buildSyncedChips(draft)}
      contextTag={matterLabel}
      revisionKey={`${draft.scope}:${draft.targetId}`}
      liveRevision={draft.revision}
      hasLocalContent={hasLocalContent}
      discarding={discarding}
      discardLabel={t("continuity.dismissDraft")}
      onApply={onApply}
      onAppend={onAppend}
      onReplace={onReplace}
      onDiscard={onDiscard}
    />
  );
}

export interface StashedDraftBannerProps {
  draft: StashedNewDraft;
  onApply: () => void;
  onDiscard: () => void;
}

export function StashedDraftBanner({ draft, onApply, onDiscard }: StashedDraftBannerProps) {
  const t = useT();
  return (
    <DraftContinuityCard
      kind="stashed"
      icon="edit"
      sourceLabel={t("draft.stashedBannerTitle")}
      timestamp={draft.savedAt}
      text={draft.text}
      extraCount={draft.materials.length}
      chips={buildStashedChips(draft)}
      revisionKey={`stash:${draft.savedAt}`}
      hasLocalContent={false}
      discardLabel={t("continuity.dismissLocalDraft")}
      onApply={onApply}
      onDiscard={onDiscard}
    />
  );
}

/**
 * Quiet per-row indicator surfaced in Sidebar, Mobile Hub, and Pet List whenever another device
 * has an unacknowledged synced draft waiting for this exact target.
 */
export const RemoteDraftBadge = memo(function RemoteDraftBadge({
  scope,
  targetId,
  variant,
}: {
  scope: SyncedDraftScope;
  targetId: string;
  variant: "sidebar" | "mobile" | "pet";
}) {
  const t = useT();
  const draft = useRemoteSyncedDraft(scope, targetId);
  if (!draft) return null;

  const icon = resolveDraftPlatformIcon(draft.devicePlatform, draft.deviceName);
  const rawPreview = draft.text.trim().replace(/\s+/g, " ");
  const extraCount = countSyncedDraftExtras(draft);
  const preview =
    rawPreview.length > 56
      ? `${rawPreview.slice(0, 56)}…`
      : rawPreview || t("continuity.attachmentsOnly", { n: extraCount });
  const tip = draft.deviceName
    ? t("continuity.badgeTip", { device: draft.deviceName, preview })
    : t("continuity.badgeTipGeneric", { preview });

  if (variant === "mobile") {
    const label = draft.deviceName
      ? t("continuity.badgeShort", { device: draft.deviceName })
      : t("continuity.badgeShortGeneric");
    return (
      <span className="mob-pill draft" title={tip}>
        <Icon name={icon} cls="xs" />
        <span className="ell">{label}</span>
      </span>
    );
  }

  if (variant === "pet") {
    return (
      <span className="pet-draft-badge" role="img" title={tip} aria-label={tip}>
        <Icon name={icon} cls="xs" />
      </span>
    );
  }

  return (
    <span className="sb-draft-badge" role="img" data-tip={tip} aria-label={tip}>
      <Icon name={icon} cls="xs" />
    </span>
  );
});
