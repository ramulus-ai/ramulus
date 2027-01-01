// Conversation entries: user · prose · think · tool · process · plan · approval · question · fail · note ·
// unknownTurn · live — a unified 2-level model where contiguous reasoning/tool runs of 2+ steps share one
// chronological ProcessGroup. Readers can opt into following the active group.

import {
  type Agent,
  type AttachmentRef,
  automaticApprovalOption,
  type ContextCarryPreset,
  classifyApprovalRisk,
  type FileDiff,
  type ItemOf,
  type NativeGoal,
  type ToolOutputChunk,
  type Turn,
  type TurnCheckpoint,
} from "@ramulus/core";
import { formatList, formatNumber, joinLocalizedClauses } from "@ramulus/i18n/runtime";
import {
  defaultRangeExtractor,
  elementScroll,
  observeElementOffset,
  useVirtualizer,
  type VirtualItem,
} from "@tanstack/react-virtual";
import {
  createContext,
  Fragment,
  forwardRef,
  memo,
  type ReactNode,
  type RefObject,
  Suspense,
  useCallback,
  useContext,
  useDeferredValue,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { formatUserError } from "../errors.ts";
import { useStreamingItem } from "../host.tsx";
import { useLocale, useT } from "../i18n.tsx";
import { Icon, type IconName } from "../icons.tsx";
import { type FileOpenTargetOptions, Markdown } from "../markdown.tsx";
import { stripMarkdownLine } from "../markdown-extensions.ts";
import { agentCopyItems } from "../model/entity-copy.ts";
import {
  isWorkbenchPerformanceFlagEnabled,
  startWorkbenchFrameSampler,
  workbenchPerfEnd,
  workbenchPerfStart,
} from "../perf-instrumentation.ts";
import type { ReplyAction } from "../plugins/ReplyPlugins.tsx";
import { useCssZoom, useShell, useTabHidden } from "../shell/context.ts";
import { markThreadScrollWrite } from "../shell/dock-thread.ts";
import { triggerHaptic } from "../shell/environment.ts";
import { isKeyboardAnimating, subscribeKeyboardAnimating } from "../shell/keyboard-anim-state.ts";
import { UiContext, useOptionalUi, useUi } from "../state/ui-store.ts";
import { ActivityLabel } from "../ui/ActivityLabel.tsx";
import { type ApprovalActionOption, ApprovalRequestCard } from "../ui/ApprovalRequestCard.tsx";
import { Collapsible } from "../ui/Collapsible.tsx";
import { Disclosure } from "../ui/Disclosure.tsx";
import { useHoverCard } from "../ui/HoverCard.tsx";
import { deferredSurface, lazyModule, recoverableLazy, SurfacePending } from "../ui/lazy-chunk.tsx";
import { trackMotionVisibility } from "../ui/motion-visibility.ts";
import { ToolOutputButton } from "./ToolOutputButton.tsx";

const LazyComposioConnectCards = recoverableLazy(() =>
  import("../ui/ComposioConnectCard.tsx").then((m) => ({ default: m.ComposioConnectCards })),
);

import type { MenuItem } from "../ui/overlays.tsx";
import { useDelayedPending } from "../ui/use-delayed-pending.ts";
import { writeClipboardText } from "./actions.tsx";
import { CarriedContextCard, ForkMarker } from "./CarriedContextCard.tsx";
import { CodemodeRow } from "./CodemodeRow.tsx";
import { extractGoalCommand, formatGoalDuration } from "./GoalDock.tsx";
import {
  extractExecuteInput,
  hasShellInput,
  LiveActivityHoverPeek,
  ThinkHoverPeek,
  ToolCallHoverPeek,
} from "./HoverPeeks.tsx";
import { InlineDiff } from "./InlineDiff.tsx";
import { agentKey } from "./keys.ts";
import { LazyComposerEditor as ComposerEditor, type ComposerEditorHandle } from "./LazyComposerEditor.tsx";
import { formatCompactDuration, formatHumanDuration, formatWorkCounts, noteLabel, verbKey } from "./labels.ts";
import {
  AnswerActions,
  AssistantMessage,
  CopyButton,
  LiveActivity,
  MessageBubble,
  TurnFooter,
} from "./MessageParts.tsx";
import {
  approvalGuidanceKey,
  approvalReason,
  approvalSummary,
  localizePermissionOption,
} from "./model/approval-guidance.ts";
import { isCodemodeToolCall } from "./model/codemode.ts";
import {
  buildEntries,
  type Entry,
  entryKey,
  formatToolInput,
  type OptimisticSend,
  type ProcessStep,
  planProgress,
  sameEntry,
  shouldShowTurnStatus,
  sumDiffCounts,
  type ToolCallItem,
  tailLines,
  textExcerpt,
  toolInputPreview,
  type WorkStats,
} from "./model/entries.ts";
import { buildErrorCardPresentation } from "./model/error-guidance.ts";
import {
  openWorkspaceFile,
  openWorkspaceFileLink,
  resolveToolPathTarget,
  toWorkspaceCandidates,
} from "./model/file-navigation.ts";
import type { ThreadTasks } from "./model/native-tasks.ts";
import { toolOutputPage } from "./model/tool-output.ts";
import { PlanChecklist } from "./PlanDock.tsx";
import { hasRichUserMarkdown } from "./UserMessageContent.tsx";
import { useItemDetailHydration } from "./use-item-detail-hydration.ts";

const orchestrationCardsMod = lazyModule(() => import("./OrchestrationCards.tsx"));
const AgentReportCard = orchestrationCardsMod.pick("AgentReportCard", null);
const CrossQuestionCard = orchestrationCardsMod.pick("CrossQuestionCard", null);
const DelegationCard = orchestrationCardsMod.pick("DelegationCard", null);
const SubagentCard = orchestrationCardsMod.pick("SubagentCard", null);
const WorktreeOpCard = orchestrationCardsMod.pick("WorktreeOpCard", null);

/** Preloads orchestration card renderers lazily (used in tests or idle warmers without bloating boot JS). */
export function preloadOrchestrationCards(): Promise<unknown> {
  return orchestrationCardsMod.preload();
}

const ComputerLiveCard = deferredSurface(
  () => import("../computer/ComputerLiveCard.tsx").then((m) => ({ default: m.ComputerLiveCard })),
  <SurfacePending variant="inline" />,
);
const AttachmentPreviewModal = deferredSurface(
  () => import("./rich/AttachmentPreviewModal.tsx").then((m) => ({ default: m.AttachmentPreviewModal })),
  null,
);

function attachmentPreviewKind(att: AttachmentRef): "video" | "audio" | "pdf" | null {
  const mime = att.mime.toLowerCase();
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  if (mime === "application/pdf" || /\.pdf$/i.test(att.name)) return "pdf";
  return null;
}

import { CompletedWorkMotion } from "./CompletedWorkMotion.tsx";
import { formatQuestionAnswerValue } from "./model/question-format.ts";
import { hasAnsiCodes, parseAnsiSegments, stripAnsiCodes } from "./rich/ansi.ts";
import { FileActions } from "./rich/FileActions.tsx";
import type { OpenDiffHandler } from "./rich/InlineGenui.tsx";
import { ImageGallery, type InlineImageSource } from "./rich/InlineImage.tsx";
import { formatImageBytes } from "./rich/image-format.ts";
import { buildAttachmentMediaPreviewRequest, useMediaPreview } from "./rich/MediaPreviewOverlay.tsx";
import {
  canCopyFileNatively,
  canSaveAsNatively,
  copyMediaFile,
  copyMediaFileText,
  isTextLikeAttachment,
  resolveDownloadFilename,
  resolveLocalWorkspaceFilePath,
  saveMediaFile,
} from "./rich/media-actions.ts";
import type { WorkspacePathCandidate } from "./rich/workspace-href.ts";
import { ThreadIcon, type ThreadIconKind } from "./ThreadIcons.tsx";
import { useNow, useStreamHidden } from "./use-now.ts";
import { LIVE_MIN_DWELL_MS, useSettledActivity } from "./use-settled-activity.ts";
import { snapCodePointEnd } from "./use-smooth-stream.ts";
import { MessageFoldContext, useMessageFold, useThreadOpenState } from "./use-thread-open.ts";
import {
  afterThreadDisclosure,
  followReplyLines,
  hasReadingFold,
  readScrollMemory,
  rememberVirtualCorrection,
  THREAD_DISCLOSURE_SELECTOR,
  THREAD_SETTLE_MS,
  type ThreadReadingAnchor,
  threadReadingInset,
  threadScrollScale,
  useWorkFoldReady,
} from "./use-thread-scroll.ts";
import {
  primeVoiceConfig,
  speakEntryMarkdown,
  stopSpeechIfActive,
  useEntrySpeechPhase,
  useVoiceTtsEnabled,
} from "./voice-player.ts";

/** Sibling branch switcher state attached to a diverged turn. */
export interface TurnBranchInfo {
  current: number;
  total: number;
  prevAgentId: string | null;
  nextAgentId: string | null;
  branchIds: readonly string[];
}

/** Stable identity slice of Agent needed by thread entries (excludes volatile state/attention/usage). */
export type ThreadAgentIdentity = Pick<Agent, "id" | "workspaceId" | "executor" | "title"> & {
  workspacePath?: string | undefined;
};

/** Stable action callbacks passed through the thread without changing on every streaming delta. */
export interface ThreadActions {
  agent: ThreadAgentIdentity;
  paneId?: string;
  openFile: (path: string, line?: number, opts?: FileOpenTargetOptions) => void;
  focusPin?: (att: AttachmentRef) => void;
  openDiff: OpenDiffHandler;
  textForReply?: ReplyAction | undefined;
  reviewChanges?: (paths: string[]) => void;
  workspaces?: readonly WorkspacePathCandidate[] | null | undefined;
  answerPermission: (item: ItemOf<"permission_request">, optionId: string) => void;
  /** Host-wide Full autopilot or a conversation-level Auto fallback. */
  upgradeApprovalTarget?: "full" | "auto" | null | undefined;
  upgradeAndApprovePermission?: ((item: ItemOf<"permission_request">, mode: "full" | "auto") => void) | undefined;
  canAnswer?: boolean;
  focusQuestion: (item: ItemOf<"question">) => void;
  stop: () => void;
  canStop: boolean;
  inspectTurn: (turnId: string, output: boolean) => void;
  openRunReview?: () => void;
  checkTurn: (turnId: string) => void;
  restoreInput: (turnId: string) => void;
  reauthAndRetry?: (turnId: string) => void;
  resendTurn?: (turnId: string) => void | Promise<void>;
  accountRecovery?: { turnId: string; ready: boolean; description: string } | undefined;
  editAndResend?: (turnId: string, text: string) => void | Promise<void>;
  switchBranch?: (agentId: string) => void;
  openAccountsSettings?: () => void;
  openAgentsSettings?: () => void;
  openSystemSettings?: () => void;
  openAccountPicker?: (anchor: HTMLElement) => void;
  openAuthSwitcherForRetry?: (anchor: HTMLElement, turnId: string) => void;
  openModelPicker?: () => void;
  openLibrary?: () => void;
  compactContext?: () => void | Promise<void>;
  billingUrl?: string | null;
  executorName?: string;
  resetNativeSession?: () => void | Promise<void>;
  reconcileUnknown?: (turnId: string) => void | Promise<void>;
  forkFromTurn?: (turnId: string) => void | Promise<void>;
  forkSubtitleForTurn?: (turnId: string) => string;
  copyContextUpToTurn?: (turnId: string) => void | Promise<void>;
  updateCarriedContext?: (
    itemId: string,
    patch: { preset?: ContextCarryPreset; markdown?: string; skipContext?: boolean },
  ) => Promise<string | null>;
  revertExecutorSwitch?: () => Promise<string | null>;
  copy: (text: string) => void;
  copyRich?: (markdown: string) => void;
  quoteMessage?: (text: string) => void;
  onLink: (href: string, workspaceId?: string) => void;
  openAgent?: (agentId: string) => void;
  openGraph?: (coordinationId: string) => void;
  openWorkspace?: (workspaceId: string) => void;
  compareWorktree?: (baseWorkspaceId: string, targetWorkspaceId: string) => void;
  openWorktreeDelivery?: (workspaceId: string) => void;
  answerChildPermission?: (agentId: string, requestId: string, optionId: string) => Promise<void> | void;
  answerChildQuestion?: (
    agentId: string,
    requestId: string,
    answers: Record<string, string[]> | null,
  ) => Promise<void> | void;
  trustBootstrap?: (workspaceId: string, setupCommand: string, checksum: string) => Promise<void> | void;
  approveGate?: (assignmentId: string) => void | Promise<void>;
  launchGraph?: (coordinationId: string) => void | Promise<void>;
  cancelAssignment?: (assignmentId: string, opts?: { cascade?: boolean }) => void | Promise<void>;
  retryAssignment?: (assignmentId: string, opts?: { executor?: string }) => void | Promise<void>;
  reconcileAssignment?: (assignmentId: string) => void | Promise<void>;
  replyCrossQuestion?: (questionId: string, reply: string) => Promise<boolean | void>;
  reconcileWorktreeOp?: (operationId: string) => Promise<void>;
  quoteAttachment?: (att: AttachmentRef) => void;
  readToolOutput?: (itemId: string, offset: number, limit: number, signal?: AbortSignal) => Promise<ToolOutputChunk>;
  loadItemDetail?: (itemId: string, signal?: AbortSignal) => Promise<void>;
  fillComposer?: (text: string, opts?: { append?: boolean }) => void;
  sendComposer?: (text: string) => void;
  revertCheckpoint?: (checkpoint: TurnCheckpoint) => void | Promise<void>;
  openGoalEditor?: (() => void) | undefined;
  knownFiles?: ReadonlySet<string> | null | undefined;
}

interface ThreadEntryScrollOptions {
  instant?: boolean;
  align?: "start" | "center";
  /** Return true to handle a measured target instead of the default entry alignment. */
  scrollTarget?: (entry: HTMLElement) => boolean;
}

/** Imperative handle exposed by ThreadView for virtualized & non-virtualized entry navigation. */
export interface ThreadViewHandle {
  scrollToEntry(entryId: string, opts?: ThreadEntryScrollOptions): boolean;
  offsetForAnchor(anchor: ThreadReadingAnchor): number | undefined;
}

/** Per-entry dynamic metadata passed only to the specific entries that depend on it. */
export interface ThreadMeta {
  nativeTasks?: ThreadTasks | undefined;
  reconnecting?: boolean;
  unresolvedTurnId: string | null;
  checkingTurn: string | null;
  restorableTurnId: string | null;
  recoveredAuthTurns?: Set<string>;
  requestErrors: Record<string, string>;
  pendingRequests: Set<string>;
  pendingApprovalCount?: number;
  hasPendingNativeFork?: boolean;
  forkingTurnId?: string | null;
  activeFindEntryId?: string | null;
  findMatchEntryIds?: ReadonlySet<string> | null;
  findAutoExpandEntryIds?: ReadonlySet<string> | null;
  checkpointsByTurn?: ReadonlyMap<string, TurnCheckpoint> | null;
  turnBranches?: ReadonlyMap<string, TurnBranchInfo> | null;
  goalReceipt?: { entryId: string; goal: NativeGoal } | null;
}

function sameTurnBranch(a: TurnBranchInfo | undefined, b: TurnBranchInfo | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.current === b.current && a.total === b.total && a.prevAgentId === b.prevAgentId && a.nextAgentId === b.nextAgentId
  );
}

/** Compact inline `< 1 / 2 >` sibling branch switcher capsule rendered below edited turns. */
function BranchSwitcher({
  branch,
  onSwitch,
}: {
  branch: TurnBranchInfo;
  onSwitch?: ((agentId: string) => void) | undefined;
}) {
  const t = useT();
  if (branch.total < 2) return null;
  const tip = t("chat.branchTooltip", { current: branch.current, total: branch.total });
  return (
    <nav className="branch-switcher" aria-label={tip} data-tip={tip}>
      <button
        type="button"
        className="branch-nav-btn"
        aria-label={t("chat.branchPrev")}
        data-tip={t("chat.branchPrev")}
        disabled={!branch.prevAgentId || !onSwitch}
        onClick={(e) => {
          e.stopPropagation();
          if (branch.prevAgentId) onSwitch?.(branch.prevAgentId);
        }}
      >
        <Icon name="left" cls="xs" />
      </button>
      <span className="branch-indicator num">
        <Icon name="branch" cls="xs" />
        <span>{t("chat.branchIndicator", { current: branch.current, total: branch.total })}</span>
      </span>
      <button
        type="button"
        className="branch-nav-btn"
        aria-label={t("chat.branchNext")}
        data-tip={t("chat.branchNext")}
        disabled={!branch.nextAgentId || !onSwitch}
        onClick={(e) => {
          e.stopPropagation();
          if (branch.nextAgentId) onSwitch?.(branch.nextAgentId);
        }}
      >
        <Icon name="chev" cls="xs" />
      </button>
    </nav>
  );
}

function escapeFindAttr(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") return CSS.escape(value);
  return value.replace(/["\\]/g, "\\$&");
}

function entryContainsId(entry: Entry, targetId: string): boolean {
  if (entry.id === targetId) return true;
  switch (entry.k) {
    case "process":
      return entry.steps.some((step) => step.id === targetId);
    case "delegation":
      return entry.items.some((it) => it.id === targetId);
    case "subagent":
      return entry.items.some((it) => it.id === targetId);
    default:
      return false;
  }
}

function unitContainsId(unit: ThreadUnit, targetId: string): boolean {
  if (unit.kind === "single") return entryContainsId(unit.entry, targetId);
  return unit.entries.some((entry) => entryContainsId(entry, targetId));
}

function itemFindState(id: string, meta: ThreadMeta): "active" | "match" | undefined {
  if (meta.activeFindEntryId === id) return "active";
  if (meta.findMatchEntryIds?.has(id)) return "match";
  return undefined;
}

function itemAutoExpandKey(id: string, meta: ThreadMeta): string | null {
  if (meta.activeFindEntryId === id) return id;
  if (meta.findAutoExpandEntryIds?.has(id)) return id;
  return null;
}

function findAutoExpandTargetInEntry(entry: Entry, meta: ThreadMeta): string | null {
  // A turn jump also paints the prompt's focus ring. Only a text match
  // needs to open it, or dismissing the ring would collapse it mid-read.
  if (entry.k === "user") {
    return meta.findMatchEntryIds?.has(entry.id) || meta.findAutoExpandEntryIds?.has(entry.id) ? entry.id : null;
  }
  if (meta.activeFindEntryId && entryContainsId(entry, meta.activeFindEntryId)) {
    return meta.activeFindEntryId;
  }
  if (meta.findAutoExpandEntryIds && meta.findAutoExpandEntryIds.size > 0) {
    for (const id of meta.findAutoExpandEntryIds) {
      if (entryContainsId(entry, id)) return id;
    }
  }
  return null;
}

function findStateOfEntry(entry: Entry, meta: ThreadMeta): "active" | "match" | undefined {
  if (meta.activeFindEntryId && entryContainsId(entry, meta.activeFindEntryId)) return "active";
  if (meta.findMatchEntryIds && meta.findMatchEntryIds.size > 0) {
    if (meta.findMatchEntryIds.has(entry.id)) return "match";
    if (entry.k === "process" && entry.steps.some((step) => meta.findMatchEntryIds?.has(step.id))) return "match";
    if (entry.k === "delegation" && entry.items.some((it) => meta.findMatchEntryIds?.has(it.id))) return "match";
    if (entry.k === "subagent" && entry.items.some((it) => meta.findMatchEntryIds?.has(it.id))) return "match";
  }
  return undefined;
}

function findSubSignature(entry: Entry, meta: ThreadMeta): string {
  if (entry.k !== "process" && entry.k !== "delegation") return "";
  if (!meta.activeFindEntryId && !meta.findMatchEntryIds?.size && !meta.findAutoExpandEntryIds?.size) return "";
  const parts: string[] = [];
  if (entry.k === "process") {
    for (const step of entry.steps) {
      const st = itemFindState(step.id, meta);
      const ax = itemAutoExpandKey(step.id, meta);
      if (st || ax) parts.push(`${step.id}:${st ?? ""}:${ax ?? ""}`);
    }
  } else {
    for (const it of entry.items) {
      const st = itemFindState(it.id, meta);
      if (st) parts.push(`${it.id}:${st}`);
    }
  }
  return parts.join("|");
}

/** Leaf elapsed timer starting from `0s` and scaling cleanly to `1m 05s` / `15m 29s` without re-rendering parents. */
function Elapsed({ since, cls }: { since: number; cls: string }) {
  const now = useNow(true, 1000);
  const secs = Math.max(0, Math.floor((now - since) / 1000));
  return <span className={cls}>{formatCompactDuration(secs)}</span>;
}

/** A saved turn keeps its own disclosure and speech state, separate from the live tab. */
const SnapshotContext = createContext<{ hostScopeId: string | undefined } | null>(null);

function threadOpenKey(agentId: string, id: string) {
  return `thread:${agentId}:${id}`;
}

/** Disclosure state that synchronously auto-expands when an active find hit lands inside without mutating stored prefs. */
function useFindAwareOpen(
  agentId: string,
  id: string,
  autoExpandKey: string | null | undefined,
  defaultOpen = false,
): [boolean, () => void] {
  const snapshot = useContext(SnapshotContext);
  const [storedOpen, setStored] = useThreadOpenState(snapshot ? null : threadOpenKey(agentId, id));
  const [suppressedKey, setSuppressedKey] = useState<string | null>(null);
  const effectiveKey = autoExpandKey ?? null;
  const findOpen = effectiveKey !== null && suppressedKey !== effectiveKey;
  const chosen = storedOpen ?? defaultOpen;
  const open = chosen || findOpen;
  const toggle = useCallback(() => {
    setSuppressedKey(findOpen ? effectiveKey : null);
    // Closing a search-only reveal must not change how the group normally opens.
    if (chosen || !findOpen) setStored(!chosen);
  }, [chosen, effectiveKey, findOpen, setStored]);
  return [open, toggle];
}

function clock(t: ReturnType<typeof useT>, ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return d.toDateString() === now.toDateString() ? hm : t("time.dateTime", { m: d.getMonth() + 1, d: d.getDate(), hm });
}

function splitPath(path: string): { dir: string; base: string } {
  const idx = path.lastIndexOf("/");
  if (idx < 0) return { dir: "", base: path };
  return { dir: path.slice(0, idx + 1), base: path.slice(idx + 1) };
}

/** Removes a duplicated leading verb from tool titles like `Read docs/a.md` when the verb badge is shown beside it. */
function stripLeadingVerb(title: string, verb: string): string {
  const trimmed = title.trim();
  if (!verb || trimmed.length <= verb.length) return trimmed;
  if (trimmed.toLowerCase().startsWith(verb.toLowerCase())) {
    const rest = trimmed.slice(verb.length);
    if (/^[\s:：·—–-]+/.test(rest)) return rest.replace(/^[\s:：·—–-]+/, "");
  }
  return trimmed;
}

/** Inline diff summary chips shared by ProcessGroup headers. */
function WorkBadges({ stats }: { stats: WorkStats }) {
  const t = useT();
  const hasDiff = stats.diffStats.add > 0 || stats.diffStats.del > 0;
  if (!hasDiff) return null;
  return (
    <span className="work-badges">
      <span className="diffn work-diff" title={t("tool.diffTotals")}>
        {stats.diffStats.add > 0 ? <span className="p">+{stats.diffStats.add}</span> : null}
        {stats.diffStats.del > 0 ? <span className="m">−{stats.diffStats.del}</span> : null}
      </span>
    </span>
  );
}

type UserBubbleActions = Pick<
  ThreadActions,
  | "openFile"
  | "openAgent"
  | "openWorkspace"
  | "onLink"
  | "copy"
  | "editAndResend"
  | "quoteMessage"
  | "textForReply"
  | "forkFromTurn"
  | "forkSubtitleForTurn"
  | "copyContextUpToTurn"
  | "restoreInput"
  | "quoteAttachment"
  | "focusPin"
  | "switchBranch"
  | "workspaces"
  | "knownFiles"
> & {
  agent?: Pick<ThreadAgentIdentity, "workspaceId" | "workspacePath"> | undefined;
};

export function OpeningPrompt({
  prompt,
  workspaceId,
  sending,
}: {
  prompt: OptimisticSend;
  workspaceId: string;
  sending: boolean;
}) {
  const api = useShell();
  const actions = useMemo<UserBubbleActions>(() => {
    const allWorkspaces = api.host.getState().workspaces;
    const ws = allWorkspaces.find((w) => w.id === workspaceId);
    return {
      agent: { workspaceId, workspacePath: ws?.path },
      workspaces: toWorkspaceCandidates(allWorkspaces),
      copy: (text) => void writeClipboardText(text),
      openFile: (path, line, opts) =>
        openWorkspaceFile(api, { ...(opts ?? {}), workspaceId: opts?.workspaceId ?? workspaceId, path, line }),
      onLink: (href) =>
        openWorkspaceFileLink(api, {
          href,
          activeWorkspaceId: workspaceId,
          activeWorkspacePath: ws?.path,
        }),
      openAgent: (id) => api.openTab(agentKey(id)),
      openWorkspace: (id) => api.setWs(id),
      restoreInput: () => {},
    };
  }, [api, workspaceId]);
  const entries = buildEntries([], [], { optimisticSend: prompt, showOptimisticLive: sending });
  return (
    <div className="scroll-stage">
      <div className="scroll">
        <div className="col">
          {entries.map((entry) => {
            if (entry.k === "user") {
              return <UserBubble key={entryKey(entry)} e={entry} actions={actions} fresh={false} canRestore={false} />;
            }
            return entry.k === "live" ? <Live key={entryKey(entry)} e={entry} /> : null;
          })}
        </div>
      </div>
    </div>
  );
}

function isImageAttachment(attachment: AttachmentRef): boolean {
  return (attachment.kind === "image" || attachment.kind === "browser_capture") && attachment.mime.startsWith("image/");
}

function attachmentImageSources(
  attachments: readonly AttachmentRef[],
  quoteAttachment: UserBubbleActions["quoteAttachment"],
  workspaceId: string | undefined,
): InlineImageSource[] {
  return attachments.filter(isImageAttachment).map((ref) => ({
    kind: "attachment",
    ref,
    workspaceId,
    ...(quoteAttachment ? { onQuote: (image: AttachmentRef = ref) => quoteAttachment(image) } : {}),
  }));
}

const ThreadEntriesContext = createContext<RefObject<Entry[]> | null>(null);

function MessageMoreButton({
  entry,
  actions,
  canRestore,
}: {
  entry: Extract<Entry, { k: "user" | "prose" }>;
  actions: UserBubbleActions;
  canRestore: boolean;
}) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const { text, turnId } = entry.item;
  if (!text || (entry.k === "prose" && entry.item.streaming)) return null;

  const { quoteMessage } = actions;
  const device = api.platform.device;
  const committed = entry.k === "prose" || !entry.optimistic;
  const copyContext = committed && actions.copyContextUpToTurn;
  const restore = committed && canRestore && actions.restoreInput;
  // The answer already has a dedicated fork button.
  const fork = entry.k === "user" && committed && actions.forkFromTurn;
  const liveUsage = entry.k === "prose" && entry.foot?.computerLive && entry.foot.usage;
  const textForReply = entry.k === "prose" && entry.foot?.status === "completed" ? actions.textForReply : undefined;
  if (!quoteMessage && !device?.share && !copyContext && !restore && !fork && !liveUsage && !textForReply) return null;

  const open = (ev: React.MouseEvent<HTMLButtonElement>) => {
    const items: MenuItem[] = [];
    if (quoteMessage) items.push({ label: t("msg.quoteReply"), icon: "reply", run: () => quoteMessage(text) });
    const run = textForReply?.(entry.item);
    if (run) items.push({ label: t("plugins.forText"), icon: "puzzle", run });
    if (device?.share) {
      items.push({
        label: t("msg.shareText"),
        icon: "externalLink",
        run: () => void device.share?.({ text }).catch(() => {}),
      });
    }
    if (fork) {
      const sub = actions.forkSubtitleForTurn?.(turnId);
      items.push({ label: t("msg.forkHere"), icon: "branch", ...(sub ? { sub } : {}), run: () => void fork(turnId) });
    }
    if (copyContext) {
      items.push({ label: t("agent.copyContextUpToHere"), icon: "context", run: () => void copyContext(turnId) });
    }
    if (restore) items.push({ label: t("msg.restoreHere"), icon: "reset", run: () => restore(turnId) });
    const agent = committed && api.host.getState().agents.find((a) => a.id === entry.item.agentId);
    if (liveUsage) items.unshift({ group: usageLabels(t, liveUsage, locale).join(" · ") }, { sep: true });
    if (agent) items.push({ sep: true }, ...agentCopyItems(api, agent));
    api.overlays.menu(ev.currentTarget, items, { align: entry.k === "user" ? "end" : "start" });
  };

  return (
    <button
      type="button"
      className="ibtn"
      aria-label={t("common.more")}
      aria-haspopup="menu"
      data-tip={t("common.more")}
      onClick={open}
    >
      <Icon name="more" />
    </button>
  );
}

function UserBubble({
  e,
  actions,
  fresh,
  canRestore,
  findState,
  revealMatch = false,
  branch,
  showBranch,
  forkingTurn,
}: {
  e: Extract<Entry, { k: "user" }>;
  actions: UserBubbleActions;
  fresh: boolean;
  canRestore: boolean;
  findState?: "active" | "match" | undefined;
  revealMatch?: boolean;
  branch?: TurnBranchInfo | undefined;
  showBranch?: boolean | undefined;
  forkingTurn?: boolean | undefined;
}) {
  const api = useShell();
  const t = useT();
  const mediaPreview = useMediaPreview();
  const sendKeyPref = useUi((s) => s.prefs.sendKey);
  const threadEntries = useContext(ThreadEntriesContext);
  const rowRef = useRef<HTMLDivElement>(null);
  const editEditorRef = useRef<ComposerEditorHandle>(null);
  const [expanded = false, setExpanded] = useMessageFold("resume");
  const [capsuleBodyMounted, setCapsuleBodyMounted] = useState(false);
  if (expanded && !capsuleBodyMounted) setCapsuleBodyMounted(true);
  useEffect(() => {
    if (expanded || !capsuleBodyMounted) return;
    const timer = setTimeout(() => setCapsuleBodyMounted(false), 240);
    return () => clearTimeout(timer);
  }, [capsuleBodyMounted, expanded]);
  const [rawMode, setRawMode] = useState(false);
  const [actsOpen, setActsOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [editText, setEditText] = useState(e.item.text);
  const [submittingEdit, setSubmittingEdit] = useState(false);
  const [previewAttachment, setPreviewAttachment] = useState<AttachmentRef | null>(null);
  const hasRichMd = useMemo(() => hasRichUserMarkdown(e.item.text), [e.item.text]);

  useEffect(() => {
    const el = rowRef.current;
    if (!el || !hasRichMd) return;
    const onToggleRaw = () => setRawMode((v) => !v);
    el.addEventListener("ramulus:toggle-user-raw", onToggleRaw);
    return () => el.removeEventListener("ramulus:toggle-user-raw", onToggleRaw);
  }, [hasRichMd]);

  const startEdit = useCallback(() => {
    setEditText(e.item.text);
    setEditing(true);
    requestAnimationFrame(() => {
      editEditorRef.current?.focus();
    });
  }, [e.item.text]);

  const submitEdit = useCallback(async () => {
    const trimmed = editText.trim();
    if (!trimmed || submittingEdit || !actions.editAndResend) return;
    setSubmittingEdit(true);
    try {
      await Promise.resolve(actions.editAndResend(e.item.turnId, trimmed));
      setEditing(false);
    } finally {
      setSubmittingEdit(false);
    }
  }, [actions, e.item.turnId, editText, submittingEdit]);

  const attachments = e.item.attachments ?? [];
  const goalCmd = extractGoalCommand(e.item.text, e.item.mentions, rawMode);
  const strippedGoal = goalCmd && !goalCmd.isControl ? goalCmd : null;
  const imageSources = useMemo(
    () => attachmentImageSources(attachments, actions.quoteAttachment, actions.agent?.workspaceId),
    [actions.quoteAttachment, actions.agent?.workspaceId, attachments],
  );
  const materialChips = useMemo(() => attachments.filter((a) => !isImageAttachment(a)), [attachments]);
  const getGallery = (clickedIndex: number) => {
    const sources: InlineImageSource[] = [];
    let index = -1;
    // Read the loaded messages at open time, including rows outside the virtualized viewport.
    for (const entry of threadEntries?.current ?? []) {
      if (entry.k !== "user") continue;
      if (entry.id === e.id) {
        index = sources.length + clickedIndex;
        sources.push(...imageSources);
      } else if (entry.item.attachments?.length) {
        sources.push(
          ...attachmentImageSources(entry.item.attachments, actions.quoteAttachment, actions.agent?.workspaceId),
        );
      }
    }
    return index < 0 ? { sources: imageSources, index: clickedIndex } : { sources, index };
  };

  if (e.turnOrigin === "auto_resume") {
    return (
      <div
        className="m auto-resume-row"
        data-turn-anchor={e.id}
        data-msg-turn-id={e.item.turnId}
        data-msg-entry-id={e.id}
        data-msg-role="auto_resume"
        data-find-entry={e.id}
        data-find-hit={findState}
        data-fresh={fresh ? "true" : undefined}
      >
        <div className="auto-resume-capsule" data-expanded={expanded ? "true" : undefined}>
          <button
            type="button"
            className="auto-resume-capsule-head"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            <span className="auto-resume-capsule-ic" aria-hidden="true">
              <Icon name="reload" cls="xs" />
            </span>
            <span className="auto-resume-capsule-title">{t("autoResume.capsule.title")}</span>
            {e.autoResumeAttempt ? (
              <span className="auto-resume-capsule-attempt num">
                {t("autoResume.capsule.attempt", { n: e.autoResumeAttempt })}
              </span>
            ) : null}
            <span className="auto-resume-capsule-toggle">
              <span>{t(expanded ? "autoResume.capsule.hidePrompt" : "autoResume.capsule.showPrompt")}</span>
              <Icon name="chev" cls="chv xs" />
            </span>
          </button>
          <div className="auto-resume-capsule-collapse" data-open={expanded ? "true" : undefined}>
            <div className="auto-resume-capsule-collapse-in" aria-hidden={!expanded}>
              {capsuleBodyMounted ? <div className="auto-resume-capsule-body">{e.item.text}</div> : null}
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      ref={rowRef}
      className="m user"
      data-turn-anchor={e.id}
      data-msg-turn-id={e.optimistic ? undefined : e.item.turnId}
      data-msg-entry-id={e.id}
      data-msg-role="user"
      data-user-raw={rawMode ? "true" : undefined}
      data-find-entry={e.id}
      data-find-hit={findState}
      data-fresh={fresh && !e.optimistic && !e.reconciledKey ? "true" : undefined}
      data-optimistic={e.optimistic ? "true" : undefined}
      data-editing={editing ? "true" : undefined}
      data-forking-turn={forkingTurn ? "true" : undefined}
      data-acts={actsOpen ? "open" : undefined}
    >
      {editing ? (
        <div className="user-edit-box">
          <ComposerEditor
            ref={editEditorRef}
            value={editText}
            tokens={e.item.mentions}
            placeholder={t("chat.editResendPlaceholder")}
            ariaLabel={t("chat.editResend")}
            disabled={submittingEdit}
            autoFocus
            onChange={(nextText) => setEditText(nextText)}
            onKeyDown={(ev) => {
              if (ev.key === "Escape" && !submittingEdit) {
                ev.preventDefault();
                setEditing(false);
                return true;
              }
              if (ev.key === "Enter") {
                const mod = ev.metaKey || ev.ctrlKey;
                if (sendKeyPref === "mod-enter") {
                  if (!mod) return false;
                  ev.preventDefault();
                  void submitEdit();
                  return true;
                }
                if (ev.shiftKey) return false;
                ev.preventDefault();
                void submitEdit();
                return true;
              }
              return false;
            }}
          />
          <div className="user-edit-acts">
            <button type="button" className="btn xs ghost" disabled={submittingEdit} onClick={() => setEditing(false)}>
              {t("common.cancel")}
            </button>
            <button
              type="button"
              className="btn xs primary"
              disabled={submittingEdit || !editText.trim()}
              aria-busy={submittingEdit || undefined}
              onClick={() => void submitEdit()}
            >
              {submittingEdit ? <span className="spin" /> : null}
              <span>{t("chat.editResendSubmit")}</span>
            </button>
          </div>
        </div>
      ) : (
        <>
          {e.item.text ? (
            <MessageBubble
              rich={hasRichMd && !rawMode}
              onToggleActions={() => setActsOpen((v) => !v)}
              text={e.item.text}
              mentions={e.item.mentions}
              rawMode={rawMode}
              forceExpanded={revealMatch}
              workspaceId={actions.agent?.workspaceId}
              workspacePath={actions.agent?.workspacePath}
              workspaces={actions.workspaces}
              knownFiles={actions.knownFiles}
              onOpenFile={actions.openFile}
              onOpenAgent={actions.openAgent}
              onOpenWorkspace={actions.openWorkspace}
              onLink={actions.onLink}
              onCopy={actions.copy}
            />
          ) : null}
          {imageSources.length > 0 || materialChips.length > 0 ? (
            <div className="message-materials">
              {imageSources.length > 0 ? (
                <div className="message-images">
                  <ImageGallery sources={imageSources} getGallery={getGallery} />
                </div>
              ) : null}
              {materialChips.length > 0 ? (
                <div className="message-material-chips">
                  {materialChips.map((att) => {
                    const mediaKind = attachmentPreviewKind(att);
                    const iconName = att.selector
                      ? "pin"
                      : att.kind === "snippet"
                        ? "code"
                        : mediaKind === "video"
                          ? "film"
                          : mediaKind === "audio"
                            ? "volume"
                            : mediaKind === "pdf"
                              ? "file"
                              : "clip";
                    const downloadName = resolveDownloadFilename({
                      fileName: att.name,
                      sourcePath: att.sourcePath,
                      mime: att.mime,
                      fallbackBase: "attachment",
                    });
                    const localPath =
                      att.sourcePath && actions.agent?.workspaceId
                        ? resolveLocalWorkspaceFilePath(api.host, actions.agent.workspaceId, att.sourcePath)
                        : null;
                    const createAttTicket = api.host.client.createAttachmentStreamTicket;
                    const loadStreamUrl =
                      typeof createAttTicket === "function"
                        ? () =>
                            createAttTicket(att.id, { download: true })
                              .then((ticket) => ticket?.url ?? null)
                              .catch(() => null)
                        : undefined;
                    const readAtt = api.host.client.readAttachment;
                    const loadBlob =
                      typeof readAtt === "function" ? () => readAtt(att.id, { variant: "full" }) : undefined;
                    const canReadAtt = Boolean(loadStreamUrl || loadBlob || localPath);
                    const source = {
                      filename: downloadName,
                      mimeType: att.mime,
                      localPath: loadBlob || loadStreamUrl ? null : localPath,
                      loadStreamUrl,
                      loadBlob,
                      platform: api.platform,
                      overlays: api.overlays,
                      t,
                    };
                    const isTextAtt = isTextLikeAttachment(att.mime, downloadName);
                    const openMediaAttachment = () => {
                      const req = mediaPreview
                        ? buildAttachmentMediaPreviewRequest(att, api.host.client, {
                            platform: api.platform,
                            revealPath: localPath,
                            onOpenFile: actions.openFile,
                            onDownloadError: (err) => api.overlays.toast(formatUserError(err, t), { kind: "err" }),
                          })
                        : null;
                      if (mediaPreview && req) mediaPreview.open(req);
                      else setPreviewAttachment(att);
                    };
                    const buildAttachmentMenu = (): MenuItem[] => {
                      const items: MenuItem[] = [];
                      if (att.selector && actions.focusPin) {
                        items.push({
                          label: t("media.lightbox.locate"),
                          icon: "pin",
                          run: () => actions.focusPin?.(att),
                        });
                      }
                      if (mediaKind) {
                        items.push({
                          label: t("media.previewAttachment"),
                          icon: "read",
                          run: openMediaAttachment,
                        });
                      }
                      if (att.sourcePath) {
                        const sourcePath = att.sourcePath;
                        items.push({
                          label: t("file.view"),
                          icon: "file",
                          run: () => actions.openFile(sourcePath, att.lineStart ?? undefined),
                        });
                      }
                      if (items.length > 0 && canReadAtt) {
                        items.push({ sep: true });
                      }
                      if (canReadAtt) {
                        if (canCopyFileNatively(api.platform)) {
                          items.push({
                            label: t("media.copyFile"),
                            icon: "copy",
                            run: () => void copyMediaFile(source),
                          });
                        }
                        if (isTextAtt && loadBlob) {
                          items.push({
                            label: t("media.copyFileText"),
                            icon: "copy",
                            run: () =>
                              void copyMediaFileText({
                                loadBlob,
                                platform: api.platform,
                                overlays: api.overlays,
                                t,
                              }),
                          });
                        }
                        items.push({
                          label: t("media.downloadAttachment"),
                          icon: "download",
                          run: () => void saveMediaFile(source),
                        });
                        if (canSaveAsNatively(api.platform)) {
                          items.push({
                            label: t("media.saveAs"),
                            icon: "download",
                            run: () => void saveMediaFile({ ...source, mode: "save-as" }),
                          });
                        }
                      }
                      if (localPath && api.platform.revealPath) {
                        items.push({
                          label: t("ws.reveal"),
                          icon: "folder",
                          run: () => api.platform.revealPath?.(localPath),
                        });
                      }
                      if (actions.quoteAttachment) {
                        const quoteAttachment = actions.quoteAttachment;
                        if (items.length > 0) items.push({ sep: true });
                        items.push({
                          label: t("media.lightbox.quote"),
                          icon: "reply",
                          run: () => quoteAttachment(att),
                        });
                      }
                      return items;
                    };
                    return (
                      <span className="message-attachment" key={att.id}>
                        <button
                          type="button"
                          className={`inline-material ${att.selector ? "is-pin" : mediaKind ? `is-media is-${mediaKind}` : "is-file"}`}
                          title={
                            att.selector
                              ? `${att.name} (${att.selector})`
                              : mediaKind
                                ? `${t("media.previewAttachment")}: ${att.name}`
                                : (att.sourcePath ?? `${att.name}${att.size ? ` · ${formatImageBytes(att.size)}` : ""}`)
                          }
                          onClick={(ev) => {
                            if (att.selector && actions.focusPin) actions.focusPin(att);
                            else if (mediaKind) {
                              openMediaAttachment();
                            } else if (att.sourcePath) actions.openFile(att.sourcePath, att.lineStart ?? undefined);
                            else {
                              const items = buildAttachmentMenu();
                              if (items.length > 0) {
                                api.overlays.menu(ev.currentTarget, items, { align: "start" });
                              }
                            }
                          }}
                          onContextMenu={(ev) => {
                            const items = buildAttachmentMenu();
                            if (items.length === 0) return;
                            ev.preventDefault();
                            ev.stopPropagation();
                            api.overlays.menu(ev.currentTarget, items, { point: { x: ev.clientX, y: ev.clientY } });
                          }}
                        >
                          <Icon name={iconName} />
                          <span className="ell">
                            {att.name}
                            {att.lineStart != null
                              ? att.lineEnd != null && att.lineEnd !== att.lineStart
                                ? `:${att.lineStart}-${att.lineEnd}`
                                : `:${att.lineStart}`
                              : att.lineCount
                                ? ` · ${att.lineCount}L`
                                : mediaKind || (!att.sourcePath && att.size > 0)
                                  ? ` · ${formatImageBytes(att.size)}`
                                  : ""}
                          </span>
                        </button>
                        {canReadAtt && !att.selector && att.kind !== "snippet" ? (
                          <FileActions source={source} revealPath={localPath} />
                        ) : null}
                      </span>
                    );
                  })}
                </div>
              ) : null}
            </div>
          ) : null}
          {previewAttachment ? (
            <AttachmentPreviewModal
              attachment={previewAttachment}
              workspaceId={actions.agent?.workspaceId}
              onClose={() => setPreviewAttachment(null)}
              onOpenFile={actions.openFile}
            />
          ) : null}
          {strippedGoal ? (
            <div className="user-goal-caption">
              <Icon name="goal" cls="xs" />
              <span>
                {strippedGoal.name === "goal" ? t("goal.sentAs") : t("goal.sentAsCommand", { cmd: strippedGoal.token })}
              </span>
            </div>
          ) : null}
          <div className="user-foot">
            {showBranch && branch && branch.total >= 2 ? (
              <BranchSwitcher branch={branch} onSwitch={actions.switchBranch} />
            ) : null}
            <fieldset className="msg-acts" aria-label={t("msg.actions")}>
              {hasRichMd ? (
                <button
                  type="button"
                  className={`ibtn${rawMode ? " on" : ""}`}
                  aria-pressed={rawMode}
                  data-tip={t(rawMode ? "msg.viewRendered" : "msg.viewRaw")}
                  aria-label={t(rawMode ? "msg.viewRendered" : "msg.viewRaw")}
                  onClick={(ev) => {
                    ev.stopPropagation();
                    triggerHaptic(api.platform, api.ui, "selection");
                    setRawMode((v) => !v);
                  }}
                >
                  <Icon name={rawMode ? "read" : "code"} />
                </button>
              ) : null}
              {!e.optimistic && actions.editAndResend && e.item.text ? (
                <button
                  type="button"
                  className="ibtn"
                  data-tip={t("chat.editResend")}
                  aria-label={t("chat.editResend")}
                  onClick={(ev) => {
                    ev.stopPropagation();
                    startEdit();
                  }}
                >
                  <Icon name="edit" />
                </button>
              ) : null}
              <CopyButton text={e.item.text} label={t("msg.copyText")} onCopy={actions.copy} />
              <MessageMoreButton entry={e} actions={actions} canRestore={canRestore} />
            </fieldset>
          </div>
        </>
      )}
    </div>
  );
}

/** Group consecutive/MultiEdit diffs referencing the same path into one unified file diff card. */
function groupDiffsByPath(diffs: readonly FileDiff[]): { path: string; primary: FileDiff; all: FileDiff[] }[] {
  const byPath = new Map<string, { path: string; primary: FileDiff; all: FileDiff[] }>();
  const ordered: { path: string; primary: FileDiff; all: FileDiff[] }[] = [];
  for (const d of diffs) {
    const existing = byPath.get(d.path);
    if (existing) existing.all.push(d);
    else {
      const entry = { path: d.path, primary: d, all: [d] };
      byPath.set(d.path, entry);
      ordered.push(entry);
    }
  }
  return ordered;
}

function ItemDetailHydrationBar({
  pending,
  error,
  onRetry,
}: {
  pending: boolean;
  error: string | null;
  onRetry: () => void;
}) {
  const t = useT();
  if (!pending && !error) return null;
  return (
    <div className="tool-out-more" role={error ? "alert" : "status"}>
      {error ? (
        <span className="inline-err">
          <Icon name="info" cls="xs" />
          <span>{t("thread.loadOutputFailed", { message: error })}</span>
        </span>
      ) : null}
      <ToolOutputButton pending={pending} onClick={onRetry}>
        {t("common.retry")}
      </ToolOutputButton>
    </div>
  );
}

/** Expandable file edit/write row: single line with `+N −M` badges, expanding to Level-3 InlineDiff. */
const DiffRow = memo(function DiffRow({
  itemId,
  diffIndex,
  diff,
  allDiffs,
  toolItem,
  detailOmitted,
  actions,
  fresh,
  autoExpandKey,
}: {
  itemId: string;
  diffIndex: number;
  diff: FileDiff;
  allDiffs?: readonly FileDiff[];
  toolItem?: ToolCallItem | undefined;
  detailOmitted?: boolean | undefined;
  actions: ThreadActions;
  fresh?: boolean | undefined;
  autoExpandKey?: string | null | undefined;
}) {
  const t = useT();
  const workspaces = actions.workspaces;
  const [open, toggle] = useFindAwareOpen(actions.agent.id, `diff:${itemId}:${diff.path}:${diffIndex}`, autoExpandKey);
  const { triggerProps: diffHoverProps } = useHoverCard({
    key: `diff-peek:${itemId}:${diffIndex}`,
    disabled: open || !toolItem,
    side: "auto",
    size: "wide",
    ariaLabel: diff.path,
    render: (ctx) =>
      toolItem ? <ToolCallHoverPeek item={toolItem} actions={actions} onExpandInline={toggle} ctx={ctx} /> : null,
  });
  const detailHydration = useItemDetailHydration(
    itemId,
    Boolean(open && detailOmitted && actions.loadItemDetail),
    actions.loadItemDetail,
  );
  const counts = sumDiffCounts(allDiffs?.length ? allDiffs : [diff]);
  const resolvedTarget = useMemo(
    () => resolveToolPathTarget(diff.path, diff.external, actions.agent.workspaceId, workspaces),
    [actions.agent.workspaceId, diff.external, diff.path, workspaces],
  );
  const displayPath = resolvedTarget?.displayPath ?? diff.path;
  const { dir, base } = splitPath(displayPath);
  const isCreate = diff.changeKind === "create" || (!diff.changeKind && diff.oldText === null && !diff.patch);

  return (
    <div className="tool-wrap" data-fresh={fresh ? "true" : undefined}>
      <div className="tool-row-shell">
        <button type="button" className="tool tool-diff" aria-expanded={open} onClick={toggle} {...diffHoverProps}>
          <span className="tool-ico">
            <ThreadIcon kind={isCreate ? "write" : "edit"} />
          </span>
          <span className="v">{t(isCreate ? "tool.verb.write" : "tool.verb.edit")}</span>
          {resolvedTarget?.crossWorkspace && resolvedTarget.workspaceLabel ? (
            <span className="wt-loc-badge">
              <Icon name={resolvedTarget.isSiblingWorktree ? "branch" : "folder"} cls="xs" />
              <span>{resolvedTarget.workspaceLabel}</span>
            </span>
          ) : null}
          <span className="tg diff-path" title={open ? diff.path : undefined}>
            <span className="diff-base">{base}</span>
            {dir ? <span className="diff-dir">{dir}</span> : null}
          </span>
          <span className="diffn">
            {counts.add > 0 ? <span className="p">+{counts.add}</span> : null}
            {counts.del > 0 ? <span className="m">−{counts.del}</span> : null}
          </span>
          <Icon name="chev" cls="chv xs" />
        </button>
        {resolvedTarget && !resolvedTarget.hostFs ? (
          <div className="tool-quick">
            <button
              type="button"
              className="ibtn sm"
              data-tip={t("tool.openDiff")}
              aria-label={t("tool.openDiff")}
              onClick={(e) => {
                e.stopPropagation();
                if (resolvedTarget.crossWorkspace) actions.openDiff(resolvedTarget.path, resolvedTarget.workspaceId);
                else actions.openDiff(resolvedTarget.path);
              }}
            >
              <Icon name="splitR" cls="xs" />
            </button>
          </div>
        ) : null}
      </div>
      <Collapsible open={open} className="tool-out-collapse">
        {detailHydration.pending || detailHydration.error ? (
          <div className="tool-detail">
            <ItemDetailHydrationBar
              pending={detailHydration.pending}
              error={detailHydration.error}
              onRetry={detailHydration.retry}
            />
          </div>
        ) : (
          <>
            <InlineDiff
              diff={diff}
              diffs={allDiffs}
              onOpenFull={
                resolvedTarget && !resolvedTarget.hostFs
                  ? () => {
                      if (resolvedTarget.crossWorkspace)
                        actions.openDiff(resolvedTarget.path, resolvedTarget.workspaceId);
                      else actions.openDiff(resolvedTarget.path);
                    }
                  : undefined
              }
              onOpenAtLine={
                resolvedTarget
                  ? (line) => {
                      if (resolvedTarget.crossWorkspace) {
                        actions.openFile(resolvedTarget.path, line, { workspaceId: resolvedTarget.workspaceId });
                      } else {
                        actions.openFile(resolvedTarget.path, line);
                      }
                    }
                  : undefined
              }
            />
            {open && !diff.external && toolItem?.status === "completed" && actions.reviewChanges ? (
              <div className="plugin-line">
                <button type="button" className="btn sm" onClick={() => actions.reviewChanges?.([diff.path])}>
                  <Icon name="sliders" cls="xs" />
                  {t("plugins.forChanges")}
                </button>
              </div>
            ) : null}
          </>
        )}
      </Collapsible>
    </div>
  );
});

function AnsiOutput({ text }: { text: string }) {
  const segments = useMemo(() => {
    if (!hasAnsiCodes(text)) return null;
    const seen = new Map<string, number>();
    return parseAnsiSegments(text).map((seg) => {
      const base = `${seg.cls}\0${seg.text}`;
      const count = (seen.get(base) ?? 0) + 1;
      seen.set(base, count);
      return { key: count === 1 ? base : `${base}#${count}`, cls: seg.cls, text: seg.text };
    });
  }, [text]);
  if (!segments) return <div className="out">{text}</div>;
  return (
    <div className="out">
      {segments.map((seg) =>
        seg.cls ? (
          <span key={seg.key} className={seg.cls}>
            {seg.text}
          </span>
        ) : (
          <Fragment key={seg.key}>{seg.text}</Fragment>
        ),
      )}
    </div>
  );
}

function ToolJsonInput({ text }: { text: string }) {
  const [highlighted, setHighlighted] = useState<{ text: string; html: string } | null>(null);
  useEffect(() => {
    let alive = true;
    void import("./preview/source-highlight.ts")
      .then((m) => (alive ? m.highlightCodeToHtml(text, "json") : null))
      .then((html) => {
        if (alive && html) setHighlighted({ text, html });
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [text]);
  if (highlighted?.text === text) {
    return (
      // biome-ignore lint/security/noDangerouslySetInnerHtml: Lezer highlightCodeToHtml escapes all HTML entities
      <pre className="tool-in" dangerouslySetInnerHTML={{ __html: highlighted.html }} />
    );
  }
  return <pre className="tool-in">{text}</pre>;
}

/** Skip brief steps. Retain visible output only through the closing transition
 * so the status line doesn't jump when a tool finishes. */
function LiveStepPreview({
  startedAt,
  open,
  className,
  children,
}: {
  startedAt: number;
  open: boolean;
  className: string;
  children: ReactNode;
}) {
  const [delay] = useState(() => Math.max(0, LIVE_MIN_DWELL_MS - Math.max(0, Date.now() - startedAt)));
  const ready = useDelayedPending(true, delay);
  return (
    <Collapsible open={ready && open} className={`${className} step-collapse`} startingStyle>
      {children}
    </Collapsible>
  );
}

function BackgroundStatus({ count, live }: { count: number; live: boolean }) {
  const t = useT();
  const locale = useLocale();
  return (
    <span className="tool-background" data-live={live}>
      {t(live ? "orch.subagent.background" : "term.offline")}
      {count > 1 ? ` · ${formatNumber(count, locale)}` : null}
    </span>
  );
}

// Keep file resolution and input formatting inside the disclosure. The
// output changes independently, even while the same detail panel is open.
const ToolLocations = memo(function ToolLocations({
  locations,
  actions,
}: {
  locations: ToolCallItem["locations"];
  actions: ThreadActions;
}) {
  const seenLocs = new Map<string, number>();
  return (
    <div className="tool-locs">
      {locations.map((loc) => {
        const target = resolveToolPathTarget(loc.path, loc.external, actions.agent.workspaceId, actions.workspaces);
        const display = target ? target.displayPath : loc.path;
        const base = `${loc.path}:${loc.line ?? ""}:${loc.external ? "ext" : "ws"}`;
        const count = (seenLocs.get(base) ?? 0) + 1;
        seenLocs.set(base, count);
        const locKey = count === 1 ? base : `${base}#${count}`;
        return (
          <button
            key={locKey}
            type="button"
            className={`inline-material is-file${target?.crossWorkspace ? " is-cross-ws" : ""}`}
            disabled={!target}
            title={target?.crossWorkspace && target.workspaceLabel ? `${target.workspaceLabel} · ${display}` : loc.path}
            onClick={() => {
              if (!target) return;
              if (target.crossWorkspace) {
                actions.openFile(target.path, loc.line ?? undefined, { workspaceId: target.workspaceId });
              } else {
                actions.openFile(target.path, loc.line ?? undefined);
              }
            }}
          >
            <Icon name={target?.crossWorkspace && target.isSiblingWorktree ? "branch" : "file"} />
            {target?.crossWorkspace && target.workspaceLabel ? (
              <span className="wt-loc-chip">{target.workspaceLabel}</span>
            ) : null}
            <span className="mono">
              {display}
              {loc.line != null ? `:${loc.line}` : ""}
            </span>
          </button>
        );
      })}
    </div>
  );
});

const ToolInput = memo(function ToolInput({
  execute,
  input,
  title,
}: Pick<ToolCallItem, "input" | "title"> & { execute: boolean }) {
  if (!execute) {
    const formatted = formatToolInput(input);
    return formatted ? <ToolJsonInput text={formatted} /> : null;
  }
  const { command, cwd, extraJson } = extractExecuteInput({ input, title });
  return (
    <>
      {command ? (
        <pre className="tool-in">
          {cwd ? `# ${cwd}\n` : ""}$ {command}
        </pre>
      ) : null}
      {extraJson ? <ToolJsonInput text={extraJson} /> : null}
    </>
  );
});

type ToolRowProps = {
  backgroundCount?: number | undefined;
  connected?: boolean | undefined;
  item: ToolCallItem;
  actions: ThreadActions;
  live: boolean;
  fresh?: boolean | undefined;
  findState?: "active" | "match" | undefined;
  autoExpandKey?: string | null | undefined;
};

// The collapsed preview shows three single-line excerpts. A single JSON line
// can be much longer than the pane. Leave the expanded and copied text intact.
const TOOL_PREVIEW_CHARS = 1024;
function toolTail(output: string) {
  return tailLines(output, 3).map(({ offset, text }) => {
    const plain = hasAnsiCodes(text) ? stripAnsiCodes(text) : text;
    const preview =
      plain.length > TOOL_PREVIEW_CHARS ? `${plain.slice(0, snapCodePointEnd(plain, TOOL_PREVIEW_CHARS))}…` : plain;
    return { offset, text: preview };
  });
}

function LiveToolRow(props: ToolRowProps) {
  const item = useStreamingItem(props.item, props.item.status === "running");
  return <ToolRowBody {...props} item={item} />;
}

const ToolRow = memo(function ToolRow(props: ToolRowProps) {
  const everLiveRef = useRef(props.item.status === "running");
  if (props.item.status === "running") everLiveRef.current = true;
  const snapshot = useContext(SnapshotContext);
  if (!snapshot && everLiveRef.current) return <LiveToolRow {...props} />;
  return <ToolRowBody {...props} />;
});

const TOOL_IMAGE_PATH = /\.(png|jpe?g|webp|gif|avif|svg)$/i;

function toolHeading(item: ToolCallItem, t: ReturnType<typeof useT>) {
  const isExec = item.toolKind === "execute";
  const verb = isExec ? "" : t(verbKey(item.toolKind));
  const displayTitle = isExec ? item.title : stripLeadingVerb(item.title, verb);
  const showVerb = !isExec && displayTitle.toLowerCase() !== verb.toLowerCase();
  return { isExec, verb, displayTitle, showVerb };
}

const ToolRowBody = memo(function ToolRowBody({
  item,
  actions,
  live,
  fresh,
  findState,
  autoExpandKey,
  backgroundCount,
  connected,
}: ToolRowProps) {
  const t = useT();
  const workspaces = actions.workspaces;
  const running = item.status === "running";
  const failed = item.status === "failed";
  const [open, toggle] = useFindAwareOpen(actions.agent.id, `tool:${item.id}`, autoExpandKey);
  const [fullOut, setFullOut] = useState<{ text: string; offset: number; hasMore: boolean; loading: boolean } | null>(
    null,
  );
  const [loadOutError, setLoadOutError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const loadAbortRef = useRef<AbortController | null>(null);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadAbortRef.current?.abort();
      loadAbortRef.current = null;
    };
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset load error and abort in-flight tool output fetch when item.id changes
  useEffect(() => {
    setLoadOutError(null);
    return () => {
      loadAbortRef.current?.abort();
      loadAbortRef.current = null;
    };
  }, [item.id]);
  const isCodemode = useMemo(() => isCodemodeToolCall(item), [item]);
  const tail = useMemo(
    () => (running && live && !open && !isCodemode ? toolTail(item.output) : []),
    [item.output, running, live, open, isCodemode],
  );
  const lastTailRef = useRef(tail);
  if (tail.length > 0) lastTailRef.current = tail;
  const shownTail = tail.length > 0 ? tail : lastTailRef.current;
  const argPreview = useMemo(() => (isCodemode ? null : toolInputPreview(item)), [isCodemode, item]);
  const imageArtifactSources = useMemo<InlineImageSource[]>(() => {
    if (running || item.diffs.length || !item.locations.length) return [];
    const seen = new Set<string>();
    const out: InlineImageSource[] = [];
    for (const loc of item.locations) {
      if (!loc.path) continue;
      const target = resolveToolPathTarget(loc.path, loc.external, actions.agent.workspaceId, workspaces);
      if (!target) continue;
      if (!TOOL_IMAGE_PATH.test(target.path)) continue;
      const key = `${target.workspaceId}:${target.path}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        kind: "workspace",
        workspaceId: target.workspaceId,
        path: target.path,
        onLocate: () =>
          target.crossWorkspace
            ? actions.openFile(target.path, undefined, { workspaceId: target.workspaceId })
            : actions.openFile(target.path),
      });
    }
    return out;
  }, [actions, item.diffs.length, item.locations, running, workspaces]);
  const expandable = !!(
    item.detailOmitted ||
    item.output ||
    item.input != null ||
    item.locations.length > 0 ||
    item.diffs.length > 0
  );
  const rendersStandaloneDiffs = !isCodemode && item.diffs.length > 0 && !running && !failed;
  const detailHydration = useItemDetailHydration(
    item.id,
    Boolean(open && !running && !rendersStandaloneDiffs && item.detailOmitted && actions.loadItemDetail),
    actions.loadItemDetail,
  );
  const { isExec, verb, displayTitle, showVerb } = toolHeading(item, t);
  const shell = hasShellInput(item);
  const durationSecs =
    !running && item.completedAt && item.completedAt > item.createdAt
      ? Math.max(0, Math.round((item.completedAt - item.createdAt) / 1000))
      : null;
  const { triggerProps: toolHoverProps } = useHoverCard({
    key: `tool-peek:${item.id}`,
    disabled: open || isCodemode || rendersStandaloneDiffs,
    side: "auto",
    size: shell ? "wide" : "default",
    ariaLabel: item.title,
    render: (ctx) => (
      <ToolCallHoverPeek item={item} actions={actions} onExpandInline={expandable ? toggle : undefined} ctx={ctx} />
    ),
  });

  const background = backgroundCount ? <BackgroundStatus count={backgroundCount} live={!!connected} /> : null;
  if (rendersStandaloneDiffs) {
    const grouped = groupDiffsByPath(item.diffs);
    return (
      <div className="tool-diff-group" data-find-entry={item.id} data-find-hit={findState}>
        {background}
        {grouped.map((g, idx) => (
          <DiffRow
            key={`${item.id}:${g.path}`}
            itemId={item.id}
            diffIndex={idx}
            diff={g.primary}
            allDiffs={g.all}
            toolItem={item}
            detailOmitted={Boolean(item.detailOmitted)}
            actions={actions}
            fresh={fresh}
            autoExpandKey={autoExpandKey}
          />
        ))}
      </div>
    );
  }

  const loadFullPage = async () => {
    if (!actions.readToolOutput || fullOut?.loading) return;
    const nextOffset = fullOut ? fullOut.offset : 0;
    loadAbortRef.current?.abort();
    const ac = new AbortController();
    loadAbortRef.current = ac;
    setLoadOutError(null);
    setFullOut((prev) => ({ text: prev?.text ?? "", offset: nextOffset, hasMore: true, loading: true }));
    try {
      const chunk = await actions.readToolOutput(item.id, nextOffset, 65_536, ac.signal);
      if (ac.signal.aborted || !mountedRef.current) return;
      const page = toolOutputPage(chunk);
      setFullOut((prev) => ({
        text: (prev?.text ?? "") + page.text,
        offset: page.offset,
        hasMore: page.hasMore,
        loading: false,
      }));
    } catch (err) {
      if (ac.signal.aborted || !mountedRef.current) return;
      const msg = formatUserError(err, t);
      setLoadOutError(msg || t("error.surface"));
      setFullOut((prev) => (prev ? { ...prev, loading: false } : null));
    } finally {
      if (loadAbortRef.current === ac) loadAbortRef.current = null;
    }
  };

  const renderedOutput = fullOut?.text ? fullOut.text : item.output;
  const showLoadMore = Boolean(
    !running &&
      !detailHydration.pending &&
      item.outputTruncated &&
      actions.readToolOutput &&
      (fullOut === null || fullOut.hasMore),
  );

  if (isCodemode) {
    const groupedDiffs = item.diffs.length > 0 && !running ? groupDiffsByPath(item.diffs) : null;
    return (
      <CodemodeRow
        background={background}
        item={item}
        actions={actions}
        live={live}
        open={open}
        onToggle={toggle}
        fresh={fresh}
        findState={findState}
        renderedOutput={renderedOutput}
        showLoadMore={showLoadMore}
        loadingOutput={Boolean(fullOut?.loading)}
        loadOutError={loadOutError}
        onLoadMore={() => void loadFullPage()}
        detailPending={detailHydration.pending}
        detailError={detailHydration.error}
        onRetryDetail={detailHydration.retry}
        renderDiffs={
          groupedDiffs
            ? () => (
                <div className="tool-diff-group">
                  {groupedDiffs.map((g, idx) => (
                    <DiffRow
                      key={`${item.id}:${g.path}`}
                      itemId={item.id}
                      diffIndex={idx}
                      diff={g.primary}
                      allDiffs={g.all}
                      detailOmitted={Boolean(item.detailOmitted)}
                      actions={actions}
                      fresh={false}
                      autoExpandKey={autoExpandKey}
                    />
                  ))}
                </div>
              )
            : undefined
        }
        renderImages={
          imageArtifactSources.length > 0
            ? () => (
                <div className="tool-artifacts">
                  <ImageGallery sources={imageArtifactSources} />
                </div>
              )
            : undefined
        }
      />
    );
  }

  return (
    <div
      className="tool-wrap"
      data-status={item.status}
      data-find-entry={item.id}
      data-find-hit={findState}
      data-fresh={fresh ? "true" : undefined}
    >
      <button
        ref={running ? trackMotionVisibility : undefined}
        type="button"
        className="tool"
        aria-expanded={expandable ? open : undefined}
        data-status={running ? "running" : failed ? "failed" : undefined}
        onClick={expandable ? toggle : undefined}
        {...toolHoverProps}
      >
        <span className="tool-ico" data-running={running ? "true" : undefined}>
          <ThreadIcon kind={item.toolKind} live={running} failed={failed} />
        </span>
        {showVerb ? (
          <span className="v">
            <ActivityLabel active={running && live}>{verb}</ActivityLabel>
          </span>
        ) : null}
        <span className={`tg${isExec ? " is-cmd" : ""}`} title={open ? item.title : undefined}>
          <ActivityLabel active={!showVerb && running && live}>{displayTitle}</ActivityLabel>
        </span>
        {argPreview ? <span className="tool-arg ell">{argPreview}</span> : null}
        {background}
        {running ? (
          <Elapsed since={item.createdAt} cls="tool-status run" />
        ) : (
          <span className={`tool-status${failed ? " bad" : ""}`}>
            {failed
              ? item.exitCode !== null
                ? t("tool.exitCompact", { code: item.exitCode })
                : t("tool.failed")
              : item.exitCode !== null && isExec
                ? t("tool.exitCompact", { code: item.exitCode })
                : durationSecs !== null && durationSecs >= 1
                  ? formatCompactDuration(durationSecs)
                  : ""}
          </span>
        )}
        {expandable ? <Icon name="chev" cls="chv xs" /> : null}
      </button>
      {shownTail.length > 0 ? (
        <LiveStepPreview startedAt={item.createdAt} open={tail.length > 0} className="tail-collapse">
          <div className="tool-tail" aria-live="off">
            {shownTail.map((l) => (
              <div key={l.offset}>{l.text}</div>
            ))}
          </div>
        </LiveStepPreview>
      ) : null}
      {imageArtifactSources.length > 0 ? (
        <div className="tool-artifacts">
          <ImageGallery sources={imageArtifactSources} />
        </div>
      ) : null}
      {expandable ? (
        <Collapsible open={open} className="tool-out-collapse step-collapse" startingStyle>
          <div className="tool-detail">
            {item.locations.length > 0 ? <ToolLocations locations={item.locations} actions={actions} /> : null}
            <ToolInput execute={shell} input={item.input} title={item.title} />
            {renderedOutput ? <AnsiOutput text={renderedOutput} /> : null}
            {item.diffs.length > 0 && !running
              ? groupDiffsByPath(item.diffs).map((g) => {
                  const target = resolveToolPathTarget(
                    g.primary.path,
                    g.primary.external,
                    actions.agent.workspaceId,
                    workspaces,
                  );
                  return (
                    <InlineDiff
                      key={`${item.id}:detail-diff:${g.path}`}
                      diff={g.primary}
                      diffs={g.all}
                      onOpenFull={
                        target && !target.hostFs
                          ? () => {
                              if (target.crossWorkspace) actions.openDiff(target.path, target.workspaceId);
                              else actions.openDiff(target.path);
                            }
                          : undefined
                      }
                      onOpenAtLine={
                        target
                          ? (line) => {
                              if (target.crossWorkspace) {
                                actions.openFile(target.path, line, { workspaceId: target.workspaceId });
                              } else {
                                actions.openFile(target.path, line);
                              }
                            }
                          : undefined
                      }
                    />
                  );
                })
              : null}
            <ItemDetailHydrationBar
              pending={detailHydration.pending}
              error={detailHydration.error}
              onRetry={detailHydration.retry}
            />
            {showLoadMore ? (
              <div className="tool-out-more">
                {loadOutError ? (
                  <span className="inline-err">
                    <Icon name="info" cls="xs" />
                    <span>{t("thread.loadOutputFailed", { message: loadOutError })}</span>
                  </span>
                ) : null}
                <ToolOutputButton pending={fullOut?.loading} onClick={() => void loadFullPage()}>
                  {loadOutError
                    ? t("common.retry")
                    : t("thread.loadMoreOutput", {
                        bytes: formatImageBytes(item.outputTotalBytes ?? item.output.length),
                      })}
                </ToolOutputButton>
              </div>
            ) : null}
          </div>
        </Collapsible>
      ) : null}
    </div>
  );
});

function ThinkStreamBody({ text, streaming, actions }: { text: string; streaming: boolean; actions: ThreadActions }) {
  const snapshot = useContext(SnapshotContext);
  return (
    <div className="think-text">
      <Markdown
        text={text}
        cls="prose-think"
        hostScopeId={snapshot?.hostScopeId}
        streaming={streaming}
        workspaceId={actions.agent.workspaceId}
        workspacePath={actions.agent.workspacePath}
        workspaces={actions.workspaces}
        knownFiles={actions.knownFiles}
        onLink={actions.onLink}
        onOpenFile={actions.openFile}
        onCopy={actions.copy}
      />
    </div>
  );
}

type ThinkEntryLike = Pick<Extract<Entry, { k: "think" }>, "id" | "item" | "seconds" | "preview">;

type ThinkProps = {
  e: ThinkEntryLike;
  actions: ThreadActions;
  fresh: boolean;
  nested?: boolean | undefined;
  findState?: "active" | "match" | undefined;
  autoExpandKey?: string | null | undefined;
};

function LiveThink(props: ThinkProps) {
  const item = useStreamingItem(props.e.item, props.e.item.streaming);
  return <ThinkBody {...props} item={item} />;
}

const Think = memo(function Think(props: ThinkProps) {
  const everLiveRef = useRef(props.e.item.streaming);
  if (props.e.item.streaming) everLiveRef.current = true;
  if (everLiveRef.current) return <LiveThink {...props} />;
  return <ThinkBody {...props} item={props.e.item} />;
});

const ThinkBody = memo(function ThinkBody({
  e,
  item,
  actions,
  fresh,
  nested,
  findState,
  autoExpandKey,
}: ThinkProps & { item: ThinkEntryLike["item"] }) {
  const t = useT();
  const [o, toggle] = useFindAwareOpen(actions.agent.id, `think:${e.id}`, autoExpandKey);
  const live = item.streaming;
  const preview = live ? textExcerpt(item.text) : e.preview;
  const livePeek = useMemo(() => {
    if (!live || o) return [];
    // Walk back through the last few lines and strip Markdown delimiters so thinking peeks
    // never flash raw `**Title**`, `` `code` ``, or standalone fence markers.
    const candidates = tailLines(item.text, 6);
    const cleaned: { offset: number; text: string }[] = [];
    for (const row of candidates) {
      const text = stripMarkdownLine(row.text);
      if (text) cleaned.push({ offset: row.offset, text });
    }
    const slice = cleaned.slice(-2);
    // Avoid echoing the exact same single line already displayed in `.act-preview` on the header row.
    if (slice.length === 1 && slice[0]?.text === preview) return [];
    return slice;
  }, [item.text, live, o, preview]);
  const lastPeekRef = useRef(livePeek);
  if (livePeek.length > 0) lastPeekRef.current = livePeek;
  const shownPeek = livePeek.length > 0 ? livePeek : lastPeekRef.current;
  const heading = live
    ? t("think.live")
    : e.seconds !== null
      ? t("think.doneDur", { dur: formatHumanDuration(t, e.seconds) })
      : t("think.doneShort");
  const { triggerProps: thinkHoverProps } = useHoverCard({
    key: `think-peek:${e.id}`,
    disabled: o || !item.text.trim(),
    side: "auto",
    size: "default",
    ariaLabel: heading,
    render: (ctx) => (
      <ThinkHoverPeek item={item} seconds={e.seconds} actions={actions} onExpandInline={toggle} ctx={ctx} />
    ),
  });
  return (
    <div
      className={nested ? "think-wrap" : "m tight"}
      data-find-entry={e.id}
      data-find-hit={findState}
      data-live={live ? "true" : undefined}
      data-fresh={fresh ? "true" : undefined}
    >
      <button
        ref={live ? trackMotionVisibility : undefined}
        type="button"
        className={`act-line${live ? " is-live" : ""}`}
        aria-expanded={o}
        onClick={toggle}
        {...thinkHoverProps}
      >
        <span className="act-ico">
          <ThreadIcon kind="think" live={live} />
        </span>
        <span className="act-title">
          <ActivityLabel active={live}>{heading}</ActivityLabel>
        </span>
        {!o && preview ? <span className="act-preview ell">{preview}</span> : null}
        <span className="act-trail">
          <Icon name="chev" cls="chv xs" />
        </span>
      </button>
      {shownPeek.length > 0 ? (
        <LiveStepPreview startedAt={item.createdAt} open={livePeek.length > 0} className="peek-collapse">
          <div className="think-peek" aria-live="off">
            <div className="think-peek-lines">
              {shownPeek.map((l) => (
                <div key={l.offset} className="ell">
                  {l.text}
                </div>
              ))}
            </div>
          </div>
        </LiveStepPreview>
      ) : null}
      <Collapsible open={o} className="act-collapse step-collapse" startingStyle>
        <div className="act-body">
          <ThinkStreamBody text={item.text} streaming={live} actions={actions} />
        </div>
      </Collapsible>
    </div>
  );
});

// Reserve one line per folded tool below the initial viewport. Each row
// mounts once, without reconciling the entire process on every batch.
type PendingTools = Map<Element, () => void>;
const INITIAL_TOOL_ROWS = 32;
const IDLE_TOOL_BATCH = 8;

function DeferredTool({
  pending,
  item,
  eager,
  children,
}: {
  pending: PendingTools;
  item: ToolCallItem;
  eager: boolean;
  children: ReactNode;
}) {
  const t = useT();
  const [ready, setReady] = useState(eager);
  if (!ready && eager) setReady(true);
  const register = useCallback(
    (row: HTMLDivElement | null) => {
      if (!row) return;
      pending.set(row, () => setReady(true));
      return () => {
        pending.delete(row);
      };
    },
    [pending],
  );
  if (ready) return children;
  // A scrollbar jump may paint before IntersectionObserver delivers.
  // Keep the real title at its final position even in that first frame.
  const { isExec, verb, displayTitle, showVerb } = toolHeading(item, t);
  return (
    <div
      ref={register}
      className={isExec ? "proc-pending is-cmd" : "proc-pending"}
      data-find-entry={item.id}
      data-verb={showVerb ? verb : undefined}
    >
      {displayTitle}
    </div>
  );
}

function usePendingTools(steps: readonly ProcessStep[], actions: ThreadActions, active: boolean, open: boolean) {
  const [queue] = useState(() => {
    if (
      active ||
      steps.length <= INITIAL_TOOL_ROWS + 2 * IDLE_TOOL_BATCH ||
      typeof IntersectionObserver === "undefined"
    ) {
      return null;
    }
    const bookmark = readScrollMemory(actions.agent.id, actions.paneId);
    const anchor = !bookmark?.pinned && bookmark?.anchor?.entryId;
    const start = anchor ? steps.findIndex((step) => step.id === anchor) : -1;
    // Only defer rows that were offscreen at mount. Do not introduce
    // placeholders into an ongoing turn or move a row back into the queue.
    const ids = new Set<string>();
    for (let i = INITIAL_TOOL_ROWS; i < steps.length; i++) {
      const step = steps[i];
      if (step?.k === "tool" && (i < start || i >= start + INITIAL_TOOL_ROWS)) ids.add(step.id);
    }
    return ids.size ? { ids, pending: new Map<Element, () => void>() } : null;
  });
  useEffect(() => {
    if (!open || !queue?.pending.size) return;
    const { pending } = queue;
    let stopped = false;
    const reveal = (row: Element) => {
      observer.unobserve(row);
      pending.get(row)?.();
      pending.delete(row);
    };
    // A fling or a restored bookmark can skip directly to the end.
    const observer = new IntersectionObserver(
      (entries) => {
        if (stopped) return;
        for (const entry of entries) if (entry.isIntersecting) reveal(entry.target);
      },
      { root: pending.keys().next().value?.closest(".scroll") ?? null, rootMargin: "320px 0px" },
    );
    for (const row of pending.keys()) observer.observe(row);
    // Make the rest available to selection and keyboard navigation without
    // competing with the disclosure animation or an intervening gesture.
    let idle: number | undefined;
    let frame: number | undefined;
    const fill = () => {
      let count = 0;
      for (const row of pending.keys()) {
        reveal(row);
        if (++count === IDLE_TOOL_BATCH) break;
      }
      if (!pending.size) return;
      if (typeof window.requestIdleCallback === "function") idle = window.requestIdleCallback(fill, { timeout: 500 });
      else frame = requestAnimationFrame(fill);
    };
    const cancel = afterThreadDisclosure(fill);
    return () => {
      stopped = true;
      cancel();
      if (idle !== undefined) window.cancelIdleCallback(idle);
      if (frame !== undefined) cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [open, queue]);
  return queue;
}

// Collapsible owns the lifetime of the rows, including the exit transition.
function ProcessSteps({
  promoting,
  steps,
  actions,
  meta,
  active,
  open,
}: {
  promoting: boolean;
  steps: readonly ProcessStep[];
  actions: ThreadActions;
  meta: ThreadMeta;
  active: boolean;
  open: boolean;
}) {
  // When the second step creates an open group, only that new step glides in.
  // Opening an existing group or returning to history must not replay arrivals.
  const [seenSteps, setSeenSteps] = useState(() => {
    const initial = promoting ? steps.slice(0, 1) : steps;
    return new Set(active ? initial.map((step) => step.id) : []);
  });
  const streamHidden = useStreamHidden(active);
  const wasHidden = useRef(streamHidden);
  const catchingUp = streamHidden || wasHidden.current;
  const unseenStepIds = useMemo(
    () => (active ? steps.filter((s) => !seenSteps.has(s.id)).map((s) => s.id) : []),
    [active, steps, seenSteps],
  );
  useEffect(() => {
    wasHidden.current = streamHidden;
    if (unseenStepIds.length === 0) return;
    const remember = () => setSeenSteps((seen) => new Set([...seen, ...unseenStepIds]));
    if (catchingUp) {
      remember();
      return;
    }
    const timer = setTimeout(remember, 320);
    return () => clearTimeout(timer);
  }, [catchingUp, streamHidden, unseenStepIds]);
  const tasks = meta.nativeTasks;
  const api = useShell();
  const hidden = useTabHidden();
  const queue = usePendingTools(steps, actions, active, open && !hidden);
  const choices = queue && api.ui.getState().open;
  return (
    <div className="act-body proc-body">
      {steps.map((step) => {
        const isFresh = active && !catchingUp && !seenSteps.has(step.id);
        const findState = itemFindState(step.id, meta);
        const autoExpandKey = itemAutoExpandKey(step.id, meta);
        if (step.k === "tool") {
          const item = step.item;
          const row = (
            <ToolRow
              key={step.id}
              backgroundCount={tasks?.byItem.get(step.id)}
              connected={tasks?.live}
              item={item}
              actions={actions}
              live={item.status === "running"}
              fresh={isFresh}
              findState={findState}
              autoExpandKey={autoExpandKey}
            />
          );
          if (!queue?.ids.has(step.id)) return row;
          // Only single-line, folded tools have a predictable footprint.
          const eager = Boolean(
            active ||
              findState ||
              autoExpandKey ||
              choices?.[`thread:${actions.agent.id}:tool:${step.id}`] ||
              item.status !== "completed" ||
              item.diffs.length ||
              isCodemodeToolCall(item) ||
              item.locations.some((loc) => TOOL_IMAGE_PATH.test(loc.path)),
          );
          return (
            <DeferredTool key={step.id} pending={queue.pending} item={item} eager={eager}>
              {row}
            </DeferredTool>
          );
        }
        if (step.k === "note") {
          return (
            <CompactNote
              key={step.id}
              id={step.id}
              compact={step.compaction}
              actions={actions}
              findState={findState}
              autoExpandKey={autoExpandKey}
            />
          );
        }
        if (step.k === "prose") {
          return (
            <ProseEntry
              key={step.id}
              e={step}
              actions={actions}
              fresh={false}
              canRestore={false}
              findState={findState}
            />
          );
        }
        return step.k === "plan" ? (
          <Plan
            key={step.id}
            item={step.item}
            fresh={isFresh}
            findState={findState}
            autoExpandKey={autoExpandKey}
            nested
          />
        ) : (
          <Think
            key={step.id}
            e={step}
            actions={actions}
            fresh={isFresh}
            nested
            findState={findState}
            autoExpandKey={autoExpandKey}
          />
        );
      })}
    </div>
  );
}

function isReadingProcess(steps: readonly ProcessStep[], actions: ThreadActions, choices: Record<string, boolean>) {
  const agentId = actions.agent.id;
  const bookmark = readScrollMemory(agentId, actions.paneId);
  const anchor = !bookmark?.pinned && bookmark?.anchor?.entryId;
  return steps.some((step) => step.id === anchor || isStepOpen(step, agentId, choices));
}

function isStepOpen(step: ProcessStep, agentId: string, choices: Record<string, boolean>) {
  if (choices[threadOpenKey(agentId, `${step.k}:${step.id}`)]) return true;
  return (
    step.k === "tool" &&
    step.item.diffs.length > 0 &&
    groupDiffsByPath(step.item.diffs).some(
      (diff, i) => choices[threadOpenKey(agentId, `diff:${step.id}:${diff.path}:${i}`)],
    )
  );
}

function isWorkOpen(entry: Entry, agentId: string, choices: Record<string, boolean>) {
  if (entry.k === "note" && entry.compaction) return choices[threadOpenKey(agentId, `compact:${entry.id}`)];
  if (entry.k === "process") {
    // Closing the parent releases the group even if an inner choice is saved.
    return choices[threadOpenKey(agentId, entry.id)] ?? entry.steps.some((step) => isStepOpen(step, agentId, choices));
  }
  return (entry.k === "tool" || entry.k === "think" || entry.k === "plan") && isStepOpen(entry, agentId, choices);
}

// Only defer a summary that would replace rows already on screen. Previously
// folded history stays folded when scrolling away or inspecting the summary.
export function useReadingWork(
  agentId: string,
  timeline: Entry[],
  projected: Entry[],
  atTail: boolean,
  scrollRef: RefObject<HTMLDivElement | null>,
) {
  const shown = useRef<{ agentId: string; ids: Set<string> } | null>(null);
  const pending = useMemo(() => {
    const previous = shown.current;
    if (timeline === projected || previous?.agentId !== agentId) return null;
    const runs = new Map<string, Entry[]>();
    for (const entry of projected) {
      if (entry.k !== "process" || !entry.sourceRows || previous.ids.has(entry.id)) continue;
      if (entry.sourceRows.some((row) => previous.ids.has(row.id))) runs.set(entry.id, entry.sourceRows);
    }
    return runs.size ? runs : null;
  }, [agentId, timeline, projected]);
  const ready = useWorkFoldReady(scrollRef, !!pending, atTail);
  const choices = useUi((s) => (pending && ready ? s.open : null));
  const entries = useMemo(() => {
    if (!pending) return projected;
    const previous = shown.current;
    const held = new Map<string, Entry[]>();
    for (const [id, run] of pending) {
      if (previous?.ids.has(id)) continue;
      if (!choices || run.some((row) => isWorkOpen(row, agentId, choices))) held.set(id, run);
    }
    return held.size ? projected.flatMap((entry) => held.get(entry.id) ?? entry) : projected;
  }, [agentId, projected, pending, choices]);
  useLayoutEffect(() => {
    shown.current = { agentId, ids: new Set(entries.map((e) => e.id)) };
  }, [agentId, entries]);
  return entries;
}

function ProcessGroup({
  e,
  actions,
  meta,
  fresh,
  findState,
  autoExpandKey,
}: {
  e: Extract<Entry, { k: "process" }>;
  actions: ThreadActions;
  meta: ThreadMeta;
  fresh: boolean;
  findState?: "active" | "match" | undefined;
  autoExpandKey?: string | null | undefined;
}) {
  const t = useT();
  const ui = useContext(UiContext);
  const snapshot = useContext(SnapshotContext);
  const autoExpand = useOptionalUi(
    (s) =>
      !snapshot &&
      !e.computerLive &&
      s.prefs.autoExpandToolGroups &&
      (e.active || (e.precedesReply === true && s.prefs.collapseCompletedWork)),
    false,
  );
  const [mode, setMode] = useState<"idle" | "promoting" | "following" | "reading" | "folding">(() => {
    if (!autoExpand || !e.active) return "idle";
    return fresh && e.steps.length === 2 ? "promoting" : "following";
  });
  // Only carry an existing disclosure through the reply. Restoring a window
  // or enabling the setting partway through a reply must not reopen it.
  const following = mode === "following" || mode === "promoting";
  const follow = autoExpand && (e.active || following);
  const [open, toggle] = useFindAwareOpen(actions.agent.id, e.id, autoExpandKey, follow || mode === "reading");

  // Only inspect child choices at a segment boundary. Idle gaps between calls
  // stay active, and a reader inside an output or diff keeps their place.
  const promoting = mode === "promoting" && fresh && open && e.active;
  if (follow && mode !== "following" && !promoting) {
    setMode("following");
  } else if (!follow && following) {
    if (e.active || !ui) setMode("idle");
    else setMode(isReadingProcess(e.steps, actions, ui.getState().open) ? "reading" : "folding");
  } else if (open && mode === "folding") {
    setMode("idle");
  }
  const tasks = meta.nativeTasks;
  const hiddenTasks = !open && tasks ? e.steps.reduce((count, step) => count + (tasks.byItem.get(step.id) ?? 0), 0) : 0;
  const archivedPlan = useMemo(() => {
    for (let i = e.steps.length - 1; i >= 0; i--) {
      const step = e.steps[i];
      if (step?.k === "plan") return step.item;
    }
    return null;
  }, [e.steps]);
  const planDigest = archivedPlan
    ? (() => {
        const p = planProgress(archivedPlan.entries);
        return p.total > 0 ? t("plan.summary", { done: p.done, total: p.total }) : "";
      })()
    : "";
  const isPureReasoning = e.reasoningCount === e.steps.length;
  const countsDigest =
    formatWorkCounts(t, e.stats) || (e.stats.stepCount ? t("live.stepsDone", { n: e.stats.stepCount }) : "");
  const workDigest = [countsDigest, planDigest].filter(Boolean).join(" · ");
  let primaryTitle: string;
  let secondaryDigest: string;
  if (e.active) {
    primaryTitle = isPureReasoning ? (e.live ? t("think.live") : t("think.doneShort")) : workDigest;
    secondaryDigest = isPureReasoning && e.reasoningCount > 1 ? t("think.n", { n: e.reasoningCount }) : "";
  } else if (isPureReasoning) {
    primaryTitle =
      e.seconds !== null ? t("think.doneDur", { dur: formatHumanDuration(t, e.seconds) }) : t("think.doneShort");
    secondaryDigest = e.reasoningCount > 1 ? t("think.n", { n: e.reasoningCount }) : "";
  } else if (e.seconds !== null) {
    primaryTitle = t("turn.worked", { dur: formatHumanDuration(t, e.seconds) });
    secondaryDigest = workDigest;
  } else {
    primaryTitle = workDigest || t("tool.process");
    secondaryDigest = "";
  }

  return (
    <div
      className="m tight turn-group"
      data-turn-process=""
      data-work-summary={e.id.startsWith("work:") ? "true" : undefined}
      data-promoting={promoting ? "true" : undefined}
      data-active={e.active ? "true" : undefined}
      data-live={e.live ? "true" : undefined}
      data-open={open ? "true" : undefined}
      data-find-entry={!open ? e.id : undefined}
      data-find-hit={!open ? findState : undefined}
      data-fresh={fresh ? "true" : undefined}
    >
      <button
        ref={e.active ? trackMotionVisibility : undefined}
        type="button"
        className={`act-line work-head${e.active ? " is-live" : ""}`}
        aria-expanded={open}
        onClick={toggle}
      >
        <span className="act-ico">
          {e.active ? (
            // Keep the same orbit between calls. Individual rows still stop
            // as soon as their tool completes, even during a long idle gap.
            <ThreadIcon kind={isPureReasoning ? "think" : "cluster"} live />
          ) : isPureReasoning ? (
            <ThreadIcon kind="think" />
          ) : (
            <ThreadIcon kind="work" done />
          )}
        </span>
        <span className="work-dur" title={primaryTitle}>
          <ActivityLabel active={e.active && !open}>{primaryTitle}</ActivityLabel>
        </span>
        {secondaryDigest && (!e.computerLive || open) ? (
          <span className="work-digest ell" title={secondaryDigest}>
            {secondaryDigest}
          </span>
        ) : null}
        <span className="act-trail">
          {hiddenTasks ? <BackgroundStatus count={hiddenTasks} live={!!tasks?.live} /> : null}
          <WorkBadges stats={e.stats} />
          <Icon name="chev" cls="chv xs" />
        </span>
      </button>
      <Collapsible
        open={open}
        className={
          open
            ? "act-collapse"
            : mode === "folding"
              ? "act-collapse proc-closing proc-auto-closing"
              : "act-collapse proc-closing"
        }
        startingStyle
      >
        <ProcessSteps
          promoting={promoting}
          steps={e.steps}
          actions={actions}
          meta={meta}
          active={e.active}
          open={open}
        />
      </Collapsible>
    </div>
  );
}

function Plan({
  item,
  agentId,
  fresh,
  findState,
  autoExpandKey,
  nested = false,
}: {
  item: ItemOf<"plan">;
  agentId?: string | undefined;
  fresh: boolean;
  findState?: "active" | "match" | undefined;
  autoExpandKey?: string | null | undefined;
  nested?: boolean;
}) {
  const t = useT();
  const [open, toggle] = useFindAwareOpen(agentId ?? item.agentId, `plan:${item.id}`, autoExpandKey);
  const { total, done, ratio, allDone } = planProgress(item.entries);
  if (total === 0) return null;

  if (nested) {
    return (
      <section
        className="plan"
        aria-label={t("plan.title")}
        data-nested="true"
        data-find-entry={item.id}
        data-find-hit={findState}
        data-fresh={fresh ? "true" : undefined}
        data-complete={allDone ? "true" : undefined}
      >
        <h5>
          <span className="act-ico">
            <ThreadIcon kind="plan" done={allDone} />
          </span>
          <span>{t("plan.title")}</span>
          <span className="plan-count num">
            {done}/{total}
          </span>
          <span className="plan-progress" aria-hidden="true">
            <span className="plan-progress-fill" style={{ transform: `scaleX(${ratio})` }} />
          </span>
        </h5>
        <PlanChecklist entries={item.entries} />
      </section>
    );
  }

  return (
    <section
      className="plan is-archived"
      aria-label={t("plan.title")}
      data-open={open ? "true" : undefined}
      data-find-entry={item.id}
      data-find-hit={findState}
      data-fresh={fresh ? "true" : undefined}
      data-complete={allDone ? "true" : undefined}
    >
      <button type="button" className="act-line plan-head" aria-expanded={open} onClick={toggle}>
        <span className="act-ico">
          <ThreadIcon kind="plan" done={allDone} />
        </span>
        <span className="plan-label">{t("plan.title")}</span>
        <span className="plan-count num">
          {done}/{total}
        </span>
        <span className="plan-progress" aria-hidden="true">
          <span className="plan-progress-fill" style={{ transform: `scaleX(${ratio})` }} />
        </span>
        <span className="act-trail">
          <Icon name="chev" cls="chv xs" />
        </span>
      </button>
      <Collapsible open={open} className="act-collapse">
        <PlanChecklist entries={item.entries} />
      </Collapsible>
    </section>
  );
}

function Approval({
  item,
  actions,
  fresh,
  err,
  busy,
  pendingCount,
  findState,
}: {
  item: ItemOf<"permission_request">;
  actions: ThreadActions;
  fresh: boolean;
  err: string | undefined;
  busy: boolean;
  pendingCount?: number | undefined;
  findState?: "active" | "match" | undefined;
}) {
  const t = useT();
  const [pickedOptionId, setPickedOptionId] = useState<string | null>(null);
  useEffect(() => {
    if (!busy) setPickedOptionId(null);
  }, [busy]);

  const riskView = useMemo(
    () => item.riskView ?? classifyApprovalRisk({ title: item.title, detail: item.detail }),
    [item.detail, item.riskView, item.title],
  );
  const summaryText = approvalSummary(riskView, item.title, t);
  const technicalDetail = riskView.technicalDetail ?? item.detail;

  if (item.status !== "pending") return null;

  const isHighRisk = riskView.riskTier === "high_risk";
  const canAnswer = actions.canAnswer !== false;
  const upgradeTarget = actions.upgradeApprovalTarget ?? null;

  const triggerOption = (optionId: string) => {
    if (busy || !canAnswer) return;
    setPickedOptionId(optionId);
    actions.answerPermission(item, optionId);
  };

  const presentedOpts = item.options.map((optItem) => ({
    opt: optItem,
    presented: localizePermissionOption(optItem, t),
  }));

  // Curate clear decision order: primary Allow + primary Deny side-by-side first,
  // followed by session/always scope shortcuts, with extra stop/always-deny options cleanly tucked in `⋯`.
  const primaryAllow =
    presentedOpts.find((o) => o.opt.kind === "allow_once") ??
    presentedOpts.find((o) => !o.opt.kind.startsWith("reject"));
  const primaryReject =
    presentedOpts.find((o) => o.opt.kind === "reject_once" && !o.presented.isStopReject) ??
    presentedOpts.find((o) => o.opt.kind.startsWith("reject"));
  const scopeAllows = presentedOpts.filter((o) => o !== primaryAllow && !o.opt.kind.startsWith("reject"));
  const extraRejects = presentedOpts.filter((o) => o !== primaryReject && o.opt.kind.startsWith("reject"));

  const cardActions: ApprovalActionOption[] = [];
  const overflowActions: MenuItem[] = [];

  const toActionOption = (
    entry: (typeof presentedOpts)[number],
    variant: ApprovalActionOption["variant"],
  ): ApprovalActionOption => ({
    id: entry.opt.id,
    label: entry.presented.label,
    hint: entry.presented.hint,
    icon: entry.presented.icon,
    variant,
    busy: busy && pickedOptionId === entry.opt.id,
    disabled: busy || !canAnswer,
    onClick: () => triggerOption(entry.opt.id),
  });

  if (primaryAllow) cardActions.push(toActionOption(primaryAllow, "primary"));
  if (primaryReject) cardActions.push(toActionOption(primaryReject, "reject"));

  // Keep the first broader-scope allow (e.g. Allow for session) directly clickable; tuck additional ones.
  for (let i = 0; i < scopeAllows.length; i++) {
    const entry = scopeAllows[i];
    if (!entry) continue;
    if (i === 0 && !isHighRisk) {
      cardActions.push(toActionOption(entry, "default"));
    } else if (i === 0 && isHighRisk && cardActions.length < 3) {
      cardActions.push(toActionOption(entry, "default"));
    } else {
      overflowActions.push({
        label: entry.presented.label,
        sub: entry.presented.hint,
        icon: entry.presented.icon,
        disabled: busy || !canAnswer,
        run: () => triggerOption(entry.opt.id),
      });
    }
  }

  if (upgradeTarget && actions.upgradeAndApprovePermission && canAnswer && automaticApprovalOption(item.options)) {
    const upgradeId = `__upgrade_${upgradeTarget}`;
    const upgradeLabel = t(upgradeTarget === "full" ? "set.perm.preset.unrestricted" : "approval.upgradeAuto");
    const upgradeHint = t(
      upgradeTarget === "full" ? "set.perm.preset.unrestrictedDesc" : "approval.optHint.upgradeAuto",
    );
    const upgradeIcon: IconName = upgradeTarget === "full" ? "unlock" : "checks";
    const runUpgrade = () => {
      if (busy) return;
      setPickedOptionId(upgradeId);
      actions.upgradeAndApprovePermission?.(item, upgradeTarget);
    };
    // Full autopilot always confirms the Host-wide scope.
    if (isHighRisk && upgradeTarget !== "full") {
      overflowActions.push({
        label: upgradeLabel,
        sub: upgradeHint,
        icon: upgradeIcon,
        disabled: busy,
        run: runUpgrade,
      });
    } else {
      cardActions.push({
        id: upgradeId,
        label: upgradeLabel,
        hint: upgradeHint,
        scopeLabel: upgradeTarget === "full" ? t("set.perm.projectScopeAll") : undefined,
        icon: upgradeIcon,
        variant: "default",
        busy: busy && pickedOptionId === upgradeId,
        disabled: busy,
        onClick: runUpgrade,
      });
    }
  }

  if (extraRejects.length > 0 && overflowActions.length > 0) {
    overflowActions.push({ sep: true });
  }
  for (const entry of extraRejects) {
    overflowActions.push({
      label: entry.presented.label,
      sub: entry.presented.hint,
      icon: entry.presented.icon,
      danger: entry.presented.isStopReject || entry.opt.kind === "reject_always",
      disabled: busy || !canAnswer,
      run: () => triggerOption(entry.opt.id),
    });
  }

  const handleOpenTargetFile = (targetPath: string) => {
    const resolved = resolveToolPathTarget(targetPath, undefined, actions.agent.workspaceId, actions.workspaces);
    if (resolved) {
      if (resolved.crossWorkspace) {
        actions.openFile(resolved.path, undefined, { workspaceId: resolved.workspaceId });
      } else {
        actions.openFile(resolved.path);
      }
      return;
    }
    actions.openFile(targetPath);
  };

  return (
    <ApprovalRequestCard
      riskTier={riskView.riskTier}
      summary={summaryText}
      reason={approvalReason(item.detail, riskView.command)}
      guide={t(approvalGuidanceKey(riskView.riskTier))}
      when={clock(t, item.createdAt)}
      command={riskView.command}
      targetPaths={riskView.targetPaths}
      cwd={riskView.cwd}
      technicalDetail={technicalDetail}
      technicalDefaultOpen={findState === "active"}
      disabledReason={!canAnswer ? t("approval.disabledOffline") : undefined}
      pendingCount={pendingCount}
      onOpenFile={handleOpenTargetFile}
      onCopy={actions.copy}
      findEntryId={item.id}
      findHit={findState}
      fresh={fresh}
      error={err}
      actions={cardActions}
      overflowActions={overflowActions.length > 0 ? overflowActions : undefined}
    />
  );
}

function QuestionEntry({
  item,
  actions,
  fresh,
  findState,
  autoExpandKey,
}: {
  item: ItemOf<"question">;
  actions: ThreadActions;
  fresh: boolean;
  findState?: "active" | "match" | undefined;
  autoExpandKey?: string | null | undefined;
}) {
  const t = useT();
  const locale = useLocale();
  const [open, toggle] = useFindAwareOpen(actions.agent.id, `q:${item.id}`, autoExpandKey);
  const first = item.questions[0];
  if (item.status === "pending") {
    return (
      <div
        className="m tight"
        data-find-entry={item.id}
        data-find-hit={findState}
        data-fresh={fresh ? "true" : undefined}
      >
        <button
          type="button"
          className="q-placeholder"
          onClick={() => actions.focusQuestion(item)}
          aria-description={t("question.answerBelow")}
          data-tip={t("question.answerBelow")}
        >
          <span className="q-placeholder-ic" aria-hidden="true">
            <Icon name="comment" cls="xs" />
          </span>
          <span className="q-placeholder-text ell">{first?.prompt ?? t("question.title")}</span>
          {item.questions.length > 1 ? (
            <span className="q-count num">{t("question.count", { n: item.questions.length })}</span>
          ) : null}
          <Icon name="arrowDown" cls="xs q-wait" />
        </button>
      </div>
    );
  }
  const answers = item.answers ?? {};
  const skipped = (q: ItemOf<"question">["questions"][number]) =>
    item.skipPolicy === "individual" && answers[q.id]?.length === 0;
  const formatAnswerList = (q: ItemOf<"question">["questions"][number]) =>
    formatList(
      (answers[q.id] ?? []).map((v) => formatQuestionAnswerValue(q, v, t)),
      locale,
    );
  const answeredCount = item.questions.filter((q) => answers[q.id]?.length).length;
  const messageReply = item.mode === "message" && item.status === "answered";
  const emptyForm = item.status === "answered" && !answeredCount;
  const resolvedGroup = (item.status === "answered" || item.skipped) && item.questions.length > 1;
  if (!emptyForm && (messageReply || resolvedGroup)) {
    const summary = item.skipped
      ? `${t("question.skipped")} · ${t("question.count", { n: item.questions.length })}`
      : item.questions.length === 1
        ? t("orch.questionAnswered")
        : answeredCount < item.questions.length
          ? t("question.answeredProgress", { done: answeredCount, total: item.questions.length })
          : t("question.answeredMulti", { n: item.questions.length });
    const pairs = item.questions
      .map((q) => ({
        id: q.id,
        prompt: q.prompt,
        value: item.skipped || skipped(q) ? t("question.skipped") : formatAnswerList(q),
      }))
      .filter((p) => p.value.length > 0);
    // Message replies already quote the answers in the conversation. Keep the details on demand.
    const compact = messageReply || item.skipped;
    const preview = compact || open ? null : pairs.map((p) => p.value).join(" · ");
    return (
      <div
        className="m tight q-answered"
        data-compact={compact || undefined}
        data-skipped={item.skipped}
        data-open={open ? "true" : undefined}
        data-find-entry={item.id}
        data-find-hit={findState}
        data-fresh={fresh ? "true" : undefined}
      >
        <button type="button" className="q-answered-sum" aria-expanded={open} onClick={toggle}>
          <span className="q-answered-ic" aria-hidden="true">
            <Icon name={item.skipped ? "minus" : "check"} cls="xs" />
          </span>
          <span className="q-answered-title">{summary}</span>
          {preview ? <span className="q-answered-preview ell">{preview}</span> : null}
          <span className="act-trail">
            <Icon name="chev" cls="chv xs" />
          </span>
        </button>
        <Collapsible open={open}>
          <div className="q-answered-list">
            {pairs.map((p) => (
              <div key={p.id} className="q-answered-row">
                <span className="q-answered-q">{p.prompt}</span>
                <span className="q-answered-a">{p.value}</span>
              </div>
            ))}
          </div>
        </Collapsible>
      </div>
    );
  }
  const text = joinLocalizedClauses(
    item.questions.map((q) => formatAnswerList(q)),
    locale,
    "semicolon",
  );
  const prompt = first?.prompt ?? t("question.title");
  return (
    <div
      className="decided"
      data-find-entry={item.id}
      data-find-hit={findState}
      data-outcome={item.status === "answered" ? "allow" : "other"}
      data-fresh={fresh ? "true" : undefined}
    >
      <Icon name={item.skipped ? "minus" : item.status === "answered" ? "check" : "info"} />
      <span>
        {item.skipped || emptyForm
          ? `${item.skipped ? t("question.skipped") : t("state.done")} · ${prompt}`
          : item.status === "answered"
            ? t("question.answered", { q: prompt, a: text })
            : item.status === "cancelled"
              ? t("question.cancelled", { q: prompt })
              : t("question.expired", { q: prompt })}
      </span>
    </div>
  );
}

/** Show the same token counts and optional summary in the timeline and inside completed work. */
function CompactNote({
  id,
  compact,
  actions,
  findState,
  autoExpandKey,
}: {
  id: string;
  compact: NonNullable<Extract<Entry, { k: "note" }>["compaction"]>;
  actions: ThreadActions;
  findState: "active" | "match" | undefined;
  autoExpandKey: string | null;
}) {
  const t = useT();
  const locale = useLocale();
  const [open, toggle] = useFindAwareOpen(actions.agent.id, `compact:${id}`, autoExpandKey);
  const { before, after, summary } = compact;
  const tokens = (value: string) => (/^\d+$/.test(value) ? formatNumber(Number(value), locale) : value);
  const range =
    before && after
      ? t("thread.compactRange", { before: tokens(before), after: tokens(after) })
      : before
        ? t("thread.compactBefore", { n: tokens(before) })
        : after
          ? t("thread.compactAfter", { n: tokens(after) })
          : null;
  const label = (
    <>
      <ThreadIcon kind="compact" />
      <span className="compact-caption">
        <span className="compact-title">{t("composer.ctx.compacted")}</span>
        {range ? <span className="compact-tokens">{range}</span> : null}
      </span>
    </>
  );
  return (
    <div className="compact-note" data-find-entry={id} data-find-hit={findState}>
      <div className="compact-divider">
        {summary ? (
          <button type="button" className="compact-pill" aria-expanded={open} onClick={toggle}>
            {label}
            <Icon name="chev" cls="chv xs" />
          </button>
        ) : (
          <span className="compact-pill">{label}</span>
        )}
      </div>
      {summary ? (
        <Collapsible open={open}>
          <div className="compact-body">
            <CopyButton text={summary} label={t("context.copySummary")} onCopy={actions.copy} />
            <Markdown text={summary} cls="prose-a" onCopy={actions.copy} onLink={actions.onLink} />
          </div>
        </Collapsible>
      ) : null}
    </div>
  );
}

/** Rich single-line live execution strip: settled phase icon & label, active target, progress stats & 0s+ clock. */
function Live({
  e,
  actions,
  reconnecting = false,
}: {
  e: Extract<Entry, { k: "live" }>;
  actions?: ThreadActions | undefined;
  reconnecting?: boolean;
}) {
  const t = useT();
  const a = useSettledActivity(e.activity, "thread");
  const showReconnect = useDelayedPending(reconnecting, LIVE_MIN_DWELL_MS);
  // Keep an already visible command with its settled verb through short gaps.
  // Its own group still controls disclosure, even after the next call arrives.
  const current = a === e.activity;
  const [visibleTool, setVisibleTool] = useState<{ processId: string | undefined } | null>(null);
  const processId = current ? e.detailProcessId : visibleTool?.processId;
  const processOpen = useUi(
    (s) =>
      processId &&
      (s.open[threadOpenKey(e.turn.agentId, processId)] ?? (!e.computerLive && s.prefs.autoExpandToolGroups)),
  );
  const showDetail = !processOpen && (current ? !e.detailVisibleAbove : visibleTool !== null);
  if (a.kind === "tool" && showDetail && !showReconnect) {
    if (!visibleTool || visibleTool.processId !== processId) setVisibleTool({ processId });
  } else if (visibleTool) {
    setVisibleTool(null);
  }
  const reasoning = useStreamingItem(e.reasoning, a.kind === "thinking");
  const waiting = showReconnect || a.kind === "approval" || a.kind === "question";
  const replying = a.kind === "replying";

  let verbLabel: string;
  let phaseIcon: ThreadIconKind;
  let detailText: string | null = null;
  let detailMono = false;
  switch (a.kind) {
    case "sending":
      phaseIcon = "sending";
      verbLabel = t("live.sending");
      break;
    case "working":
    case "thinking":
      phaseIcon = "think";
      verbLabel = t("live.thinking");
      if (a.kind === "thinking" && showDetail)
        detailText = reasoning ? textExcerpt(reasoning.text, true, 72) : a.preview;
      break;
    case "replying":
      phaseIcon = "reply";
      verbLabel = t("live.replying");
      break;
    case "tool": {
      phaseIcon = a.toolKind;
      verbLabel = t(verbKey(a.toolKind));
      if (showDetail) {
        const stripped = stripLeadingVerb(a.title, verbLabel);
        detailText = stripped.toLowerCase() === verbLabel.toLowerCase() ? null : stripped;
        detailMono = true;
      }
      break;
    }
    case "approval":
      phaseIcon = "waiting";
      verbLabel = t("live.approval");
      detailText = a.title;
      break;
    case "question":
      phaseIcon = "waiting";
      verbLabel = t("live.question");
      break;
    case "retrying":
      phaseIcon = "waiting";
      verbLabel =
        a.attempt != null && a.maxAttempts != null
          ? t("live.retryingAttempt", { attempt: a.attempt, max: a.maxAttempts })
          : a.attempt != null
            ? t("live.retryingCount", { attempt: a.attempt })
            : t("live.retrying");
      detailText = a.message || null;
      break;
  }

  if (showReconnect) {
    phaseIcon = "waiting";
    verbLabel = t("conn.reconnecting");
    detailText = null;
  }
  const ariaLabel = detailText ? `${verbLabel} · ${detailText}` : verbLabel;
  const { triggerProps: liveHoverProps } = useHoverCard({
    key: `live-peek:${e.turn.id}`,
    disabled: Boolean(!actions || e.optimistic || replying || reconnecting),
    side: "auto",
    size: "wide",
    ariaLabel: verbLabel,
    render: (ctx) => (actions ? <LiveActivityHoverPeek entry={e} actions={actions} ctx={ctx} /> : null),
  });
  // Progress messages can stream between calls. The counters belong to the entire turn.
  const hasStats = !showReconnect && e.stats.stepCount > 0;
  const hasDiff = e.stats.diffStats.add > 0 || e.stats.diffStats.del > 0;

  return (
    <div
      ref={waiting ? undefined : trackMotionVisibility}
      className="live"
      data-s={waiting ? "waiting" : "running"}
      data-kind={showReconnect ? "reconnecting" : a.kind}
      data-optimistic={e.optimistic ? "true" : undefined}
      role="status"
      aria-label={ariaLabel}
      {...liveHoverProps}
    >
      <LiveActivity
        phaseIcon={phaseIcon}
        waiting={waiting}
        active={!waiting && !replying && !e.optimistic}
        verbLabel={verbLabel}
        detailText={detailText}
        detailMono={detailMono}
      />
      {hasStats ? (
        <span className="live-digest" aria-hidden="true">
          <span>{t("live.stepsDone", { n: e.stats.stepCount })}</span>
          {hasDiff ? (
            <span className="diffn" title={t("tool.diffTotals")}>
              {e.stats.diffStats.add > 0 ? <span className="p">+{e.stats.diffStats.add}</span> : null}
              {e.stats.diffStats.del > 0 ? <span className="m">−{e.stats.diffStats.del}</span> : null}
            </span>
          ) : null}
          <span className="live-digest-sep">·</span>
        </span>
      ) : null}
      {showReconnect ? null : <Elapsed since={e.startedAt} cls="el" />}
    </div>
  );
}

function usageLabels(
  t: ReturnType<typeof useT>,
  usage: NonNullable<Turn["usage"]>,
  locale: ReturnType<typeof useLocale>,
) {
  const labels = [t("chat.usage.in", { count: formatNumber(usage.inputTokens, locale) })];
  if (usage.cacheReadTokens)
    labels.push(t("chat.usage.cached", { count: formatNumber(usage.cacheReadTokens, locale) }));
  labels.push(t("chat.usage.out", { count: formatNumber(usage.outputTokens, locale) }));
  if ("costUsd" in usage && usage.costUsd) labels.push(`$${usage.costUsd.toFixed(4)}`);
  return labels;
}

function parseRetryAfterSec(message: string): number | null {
  const m = /(?:retry[- ]?after|try again in|wait)\s*:?\s*(\d+)\s*(?:s|sec|seconds?|\u79d2)?/i.exec(message);
  if (!m?.[1]) return null;
  const n = Number.parseInt(m[1], 10);
  return Number.isFinite(n) && n > 0 && n <= 300 ? n : null;
}

function RateLimitRetryButton({
  turnId,
  message,
  retryAfterSec,
  createdAt,
  busy,
  onRetry,
}: {
  turnId: string;
  message: string;
  retryAfterSec?: number | null | undefined;
  createdAt: number;
  busy?: boolean | undefined;
  onRetry: (turnId: string) => void;
}) {
  const t = useT();
  const initialSec = useMemo(
    () => (retryAfterSec != null && retryAfterSec > 0 ? retryAfterSec : (parseRetryAfterSec(message) ?? 0)),
    [message, retryAfterSec],
  );
  const retryAt = createdAt + initialSec * 1000;
  const counting = initialSec > 0 && Date.now() < retryAt;
  const now = useNow(counting);
  const remaining = counting ? Math.max(0, Math.ceil((retryAt - now) / 1000)) : 0;

  return (
    <button
      type="button"
      className="btn sm primary num"
      disabled={busy}
      aria-busy={busy || undefined}
      onClick={() => onRetry(turnId)}
    >
      {busy ? <span className="spin" /> : <Icon name={remaining > 0 ? "clock" : "reset"} cls="xs" />}
      <span>{remaining > 0 ? t("rateLimit.retryIn", { sec: remaining }) : t("rateLimit.retryNow")}</span>
    </button>
  );
}

function ErrorEntryCard({
  e,
  actions,
  fresh,
  canRestore,
  authRecovered,
  findState,
}: {
  e: Extract<Entry, { k: "fail" }>;
  actions: ThreadActions;
  fresh: boolean;
  canRestore: boolean;
  authRecovered: boolean;
  findState: "active" | "match" | undefined;
}) {
  const t = useT();
  const api = useShell();
  const item = e.item;
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const snapshot = useContext(SnapshotContext);
  const [copiedDetails, setCopiedDetails] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const runAsync = (key: string, fn: (() => void | Promise<void>) | undefined) => {
    if (!fn || busyKey !== null) return;
    const result = fn();
    if (result && typeof (result as Promise<unknown>).then === "function") {
      setBusyKey(key);
      void Promise.resolve(result).finally(() => setBusyKey(null));
    }
  };

  const isReauth = item.recoveryAction === "reauth" || item.code === "auth_required";
  const isBilling = !isReauth && (item.recoveryAction === "billing" || item.code === "billing_required");
  const isRateLimited = item.code === "rate_limited";

  if ((isReauth || isRateLimited || isBilling) && authRecovered) {
    const review = actions.accountRecovery?.turnId === item.turnId ? actions.accountRecovery : null;
    return (
      <div
        className="card recovered"
        data-find-entry={e.id}
        data-find-hit={findState}
        data-fresh={fresh ? "true" : undefined}
      >
        <div className="err-head">
          <span className="err-ic is-ok" aria-hidden="true">
            <Icon name="check" cls="sm" />
          </span>
          <div className="err-copy">
            <div className="err-title-row">
              <h5>
                {review
                  ? t("accountAction.nextSend")
                  : isReauth
                    ? t("flow.authRecoveredTitle")
                    : t("flow.rateLimitRecoveredTitle")}
              </h5>
              {!review && <span className="err-status-pill is-ok">{t("error.badge.recovered")}</span>}
              <span className="card-when">{clock(t, item.createdAt)}</span>
            </div>
            <p className="err-guide" aria-live="polite">
              {review?.description ?? (isReauth ? t("flow.authRecoveredBody") : t("flow.rateLimitRecoveredBody"))}
            </p>
          </div>
        </div>
        <div className="acts err-recovery-bar">
          {review && !review.ready ? (
            <button className="btn sm" type="button" onClick={() => actions.inspectTurn(item.turnId, false)}>
              {t("recovery.record")}
            </button>
          ) : actions.resendTurn ? (
            <button
              type="button"
              className="btn sm primary"
              disabled={busyKey !== null}
              aria-busy={busyKey === "resend" || undefined}
              onClick={() => runAsync("resend", () => actions.resendTurn?.(item.turnId))}
            >
              {busyKey === "resend" ? <span className="spin" /> : <Icon name="reset" cls="xs" />}
              <span>{t("accountAction.reviewResend")}</span>
            </button>
          ) : null}
          {canRestore ? (
            <button
              type="button"
              className="btn sm"
              disabled={busyKey !== null}
              onClick={() => actions.restoreInput(item.turnId)}
            >
              <Icon name="pen" cls="xs" />
              <span>{t("recovery.restore")}</span>
            </button>
          ) : null}
        </div>
      </div>
    );
  }

  const pres = buildErrorCardPresentation(item, t, e.failedBeforeDispatch);
  const isCompact = item.recoveryAction === "compact" || item.code === "context_overflow";
  const isResetSession = !isCompact && (item.recoveryAction === "reset_session" || item.code === "session_expired");
  const isSwitchModel = !isRateLimited && (item.recoveryAction === "switch_model" || item.code === "model_unavailable");
  const isOpenLibrary = item.recoveryAction === "open_library" || item.code === "library_configuration";
  const isStartFailed = item.code === "start_failed" && !pres.managedPreferences;
  const isOverloaded = item.code === "overloaded";
  const isInvalidRequest = item.code === "invalid_request";
  const isAttention = pres.tone === "attention";
  const modelAction = actions.openModelPicker ?? actions.openAccountsSettings;

  const copyDetailPayload = () => {
    const lines = [
      pres.nativeCode ? `[${pres.nativeCode}]` : "",
      item.message,
      pres.collapsedDetail && pres.collapsedDetail !== item.message.trim() ? pres.collapsedDetail : "",
    ].filter(Boolean);
    actions.copy(lines.join("\n"));
    setCopiedDetails(true);
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null;
      setCopiedDetails(false);
    }, 1500);
  };

  type VisibleAction = {
    key: string;
    label: string;
    icon?: IconName;
    primary?: boolean;
    onClick: (el: HTMLButtonElement) => void;
    customNode?: ReactNode;
  };

  const visible: VisibleAction[] = [];
  const overflow: MenuItem[] = [];
  const usedKeys = new Set<string>();
  const pushVisible = (action: VisibleAction) => {
    if (visible.length >= 2 || usedKeys.has(action.key)) return false;
    usedKeys.add(action.key);
    visible.push(action);
    return true;
  };

  // Curate at most 2 calm, high-signal visible actions per error type; secondary tools go to `⋯`.
  if (pres.accountReview) {
    if (e.failedBeforeDispatch && actions.openAccountPicker) {
      pushVisible({
        key: "choose_account",
        label: t("accountChoice.reselect"),
        icon: "key",
        primary: true,
        onClick: (anchor) => actions.openAccountPicker?.(anchor),
      });
    }
    if (canRestore) {
      pushVisible({
        key: "restore",
        label: t("recovery.restore"),
        icon: "pen",
        primary: visible.length === 0,
        onClick: () => actions.restoreInput(item.turnId),
      });
    }
  } else if (pres.missingRuntime) {
    if (actions.openSystemSettings) {
      pushVisible({
        key: "open_system",
        label: t("error.openEnvironment"),
        icon: "wrench",
        primary: true,
        onClick: () => actions.openSystemSettings?.(),
      });
    } else if (actions.openAgentsSettings) {
      pushVisible({
        key: "open_agents",
        label: t("error.openAgentsSettings"),
        icon: "gear",
        primary: true,
        onClick: () => actions.openAgentsSettings?.(),
      });
    }
    if (item.retryable && actions.resendTurn) {
      pushVisible({
        key: "retry",
        label: t("error.retryTurn"),
        icon: "reset",
        primary: visible.length === 0,
        onClick: () => runAsync("retry", () => actions.resendTurn?.(item.turnId)),
      });
    } else if (canRestore) {
      pushVisible({
        key: "restore",
        label: t("recovery.restore"),
        icon: "pen",
        primary: visible.length === 0,
        onClick: () => actions.restoreInput(item.turnId),
      });
    }
  } else if (isRateLimited) {
    if (actions.resendTurn) {
      const retryFn = actions.resendTurn;
      pushVisible({
        key: "retry",
        label: t("rateLimit.retryNow"),
        primary: true,
        onClick: () => runAsync("retry", () => retryFn(item.turnId)),
        customNode: (
          <RateLimitRetryButton
            key="retry"
            turnId={item.turnId}
            message={item.message}
            retryAfterSec={item.retryAfterSec}
            createdAt={item.createdAt}
            busy={busyKey === "retry"}
            onRetry={(tid) => runAsync("retry", () => retryFn(tid))}
          />
        ),
      });
    }
    if (actions.openAuthSwitcherForRetry) {
      pushVisible({
        key: "switch_account",
        label: t("error.switchAccount"),
        icon: "key",
        primary: visible.length === 0,
        onClick: (el) => actions.openAuthSwitcherForRetry?.(el, item.turnId),
      });
    } else if (modelAction) {
      pushVisible({
        key: "switch_model",
        label: t("error.switchModel"),
        icon: "sliders",
        primary: visible.length === 0,
        onClick: () => modelAction(),
      });
    }
  } else if (isReauth) {
    if (actions.reauthAndRetry) {
      pushVisible({
        key: "reauth",
        label: t("flow.reloginExec", { name: actions.executorName ?? actions.agent.executor }),
        icon: "key",
        primary: true,
        onClick: () => actions.reauthAndRetry?.(item.turnId),
      });
    }
    if (actions.openAuthSwitcherForRetry) {
      pushVisible({
        key: "switch_account",
        label: t("error.switchAccount"),
        icon: "key",
        primary: visible.length === 0,
        onClick: (el) => actions.openAuthSwitcherForRetry?.(el, item.turnId),
      });
    } else if (actions.openAccountsSettings) {
      pushVisible({
        key: "accounts",
        label: t("flow.switchAccountOrVault"),
        icon: "key",
        primary: visible.length === 0,
        onClick: () => actions.openAccountsSettings?.(),
      });
    }
  } else if (isBilling) {
    if (actions.openAuthSwitcherForRetry) {
      pushVisible({
        key: "switch_account",
        label: t("error.switchAccount"),
        icon: "key",
        primary: true,
        onClick: (el) => actions.openAuthSwitcherForRetry?.(el, item.turnId),
      });
    } else if (actions.openAccountsSettings) {
      pushVisible({
        key: "accounts",
        label: t("flow.switchAccountOrVault"),
        icon: "key",
        primary: true,
        onClick: () => actions.openAccountsSettings?.(),
      });
    }
    if (actions.billingUrl) {
      pushVisible({
        key: "billing",
        label: t("conv.authBillingLink"),
        icon: "externalLink",
        primary: visible.length === 0,
        onClick: () => {
          if (actions.billingUrl) actions.onLink(actions.billingUrl);
        },
      });
    } else if (modelAction) {
      pushVisible({
        key: "switch_model",
        label: t("error.switchModel"),
        icon: "sliders",
        primary: visible.length === 0,
        onClick: () => modelAction(),
      });
    }
  } else if (isCompact) {
    if (actions.compactContext) {
      pushVisible({
        key: "compact",
        label: t("error.compactContext"),
        icon: "sparkles",
        primary: true,
        onClick: () => runAsync("compact", () => actions.compactContext?.()),
      });
    }
    if (actions.resetNativeSession) {
      pushVisible({
        key: "reset_session",
        label: t("flow.resetSession"),
        icon: "reset",
        primary: visible.length === 0,
        onClick: () => runAsync("reset_session", () => actions.resetNativeSession?.()),
      });
    }
  } else if (isResetSession) {
    if (actions.resetNativeSession) {
      pushVisible({
        key: "reset_session",
        label: t("flow.resetSession"),
        icon: "reset",
        primary: true,
        onClick: () => runAsync("reset_session", () => actions.resetNativeSession?.()),
      });
    }
    if (canRestore) {
      pushVisible({
        key: "restore",
        label: t("recovery.restore"),
        icon: "pen",
        primary: visible.length === 0,
        onClick: () => actions.restoreInput(item.turnId),
      });
    }
  } else if (isSwitchModel) {
    if (modelAction) {
      pushVisible({
        key: "switch_model",
        label: t("error.switchModel"),
        icon: "sliders",
        primary: true,
        onClick: () => modelAction(),
      });
    }
    if (canRestore) {
      pushVisible({
        key: "restore",
        label: t("recovery.restore"),
        icon: "pen",
        onClick: () => actions.restoreInput(item.turnId),
      });
    }
  } else if (isOpenLibrary) {
    if (actions.openLibrary) {
      pushVisible({
        key: "open_library",
        label: t("error.openLibrary"),
        icon: "puzzle",
        primary: true,
        onClick: () => actions.openLibrary?.(),
      });
    }
    if (canRestore) {
      pushVisible({
        key: "restore",
        label: t("recovery.restore"),
        icon: "pen",
        onClick: () => actions.restoreInput(item.turnId),
      });
    }
  } else if (isStartFailed) {
    if (actions.openAgentsSettings) {
      pushVisible({
        key: "open_agents",
        label: t("error.openAgentsSettings"),
        icon: "gear",
        primary: true,
        onClick: () => actions.openAgentsSettings?.(),
      });
    }
    if (item.retryable && actions.resendTurn) {
      pushVisible({
        key: "retry",
        label: t("error.retryTurn"),
        icon: "reset",
        primary: visible.length === 0,
        onClick: () => runAsync("retry", () => actions.resendTurn?.(item.turnId)),
      });
    } else if (canRestore) {
      pushVisible({
        key: "restore",
        label: t("recovery.restore"),
        icon: "pen",
        primary: visible.length === 0,
        onClick: () => actions.restoreInput(item.turnId),
      });
    }
  } else if (isOverloaded) {
    if (actions.resendTurn) {
      pushVisible({
        key: "retry",
        label: t("error.retryTurn"),
        icon: "reset",
        primary: true,
        onClick: () => runAsync("retry", () => actions.resendTurn?.(item.turnId)),
      });
    }
    if (modelAction) {
      pushVisible({
        key: "switch_model",
        label: t("error.switchModel"),
        icon: "sliders",
        primary: visible.length === 0,
        onClick: () => modelAction(),
      });
    } else if (canRestore) {
      pushVisible({
        key: "restore",
        label: t("recovery.restore"),
        icon: "pen",
        primary: visible.length === 0,
        onClick: () => actions.restoreInput(item.turnId),
      });
    }
  } else if (isInvalidRequest) {
    if (canRestore) {
      pushVisible({
        key: "restore",
        label: t("recovery.restore"),
        icon: "pen",
        primary: true,
        onClick: () => actions.restoreInput(item.turnId),
      });
    }
    if (actions.resetNativeSession) {
      pushVisible({
        key: "reset_session",
        label: t("flow.resetSession"),
        icon: "reset",
        primary: visible.length === 0,
        onClick: () => runAsync("reset_session", () => actions.resetNativeSession?.()),
      });
    } else if (item.retryable && actions.resendTurn) {
      pushVisible({
        key: "retry",
        label: t("error.retryTurn"),
        icon: "reset",
        primary: visible.length === 0,
        onClick: () => runAsync("retry", () => actions.resendTurn?.(item.turnId)),
      });
    }
  } else {
    if (item.retryable && actions.resendTurn) {
      pushVisible({
        key: "retry",
        label: t("error.retryTurn"),
        icon: "reset",
        primary: true,
        onClick: () => runAsync("retry", () => actions.resendTurn?.(item.turnId)),
      });
    }
    if (canRestore) {
      pushVisible({
        key: "restore",
        label: t("recovery.restore"),
        icon: "pen",
        primary: visible.length === 0,
        onClick: () => actions.restoreInput(item.turnId),
      });
    }
  }

  // Secondary recovery tools stay cleanly tucked in the `⋯` overflow menu.
  if (
    (isRateLimited || isBilling || isOverloaded || item.code === "unsupported") &&
    modelAction &&
    !usedKeys.has("switch_model")
  ) {
    overflow.push({
      label: t("error.switchModel"),
      icon: "sliders",
      run: () => modelAction(),
    });
  }
  if ((isRateLimited || isReauth || isBilling) && actions.billingUrl && !usedKeys.has("billing")) {
    overflow.push({
      label: t("conv.authBillingLink"),
      icon: "externalLink",
      run: () => {
        if (actions.billingUrl) actions.onLink(actions.billingUrl);
      },
    });
  }
  if ((isStartFailed || item.code === "protocol_error") && actions.openAgentsSettings && !usedKeys.has("open_agents")) {
    overflow.push({
      label: t("error.openAgentsSettings"),
      icon: "gear",
      run: () => actions.openAgentsSettings?.(),
    });
  }
  if (isStartFailed && actions.openSystemSettings && !usedKeys.has("open_system")) {
    overflow.push({
      label: t("error.openEnvironment"),
      icon: "wrench",
      run: () => actions.openSystemSettings?.(),
    });
  }
  if (
    (item.code === "transport_lost" || item.code === "protocol_error" || item.code === "internal") &&
    actions.resetNativeSession &&
    !usedKeys.has("reset_session")
  ) {
    overflow.push({
      label: t("flow.resetSession"),
      icon: "reset",
      run: () => runAsync("reset_session", () => actions.resetNativeSession?.()),
    });
  }
  if (canRestore && !usedKeys.has("restore")) {
    overflow.push({
      label: t("error.editOriginal"),
      icon: "pen",
      run: () => actions.restoreInput(item.turnId),
    });
  }
  if (e.hasToolOutput) {
    if (overflow.length > 0) overflow.push({ sep: true });
    overflow.push({
      label: t("error.viewToolRecord"),
      icon: "term",
      run: () => actions.inspectTurn(item.turnId, true),
    });
  }
  if (overflow.length > 0) overflow.push({ sep: true });
  overflow.push({
    label: t("error.copyDetails"),
    icon: "copy",
    run: copyDetailPayload,
  });

  return (
    <div
      className={`card fail ${isAttention ? "is-attention" : "is-error"}`}
      data-error-code={item.code}
      data-find-entry={e.id}
      data-find-hit={findState}
      data-fresh={fresh ? "true" : undefined}
    >
      <div className="err-head">
        <span className={`err-ic ${isAttention ? "is-attention" : "is-error"}`} aria-hidden="true">
          <Icon name={pres.icon} cls="sm" />
        </span>
        <div className="err-copy">
          <div className="err-title-row">
            <h5>{pres.title}</h5>
            {pres.statusLabel ? (
              <span className={`err-status-pill ${isAttention ? "is-attention" : "is-error"}`}>{pres.statusLabel}</span>
            ) : null}
            {pres.showCompactCodeBadge ? <span className="err-code-pill mono">{pres.nativeCode}</span> : null}
            <span className="card-when">{clock(t, item.createdAt)}</span>
          </div>
          {!snapshot ? <p className="err-guide">{pres.guide}</p> : null}
        </div>
      </div>

      {pres.reasonPreview ? <div className="cs err-msg err-reason">{pres.reasonPreview}</div> : null}

      {pres.hasDetails ? (
        <Disclosure variant="pill" className="err-details" summary={t("error.details")}>
          <div className="err-details-head">
            <div className="err-details-pills">
              <span className="err-code-pill mono">{item.code}</span>
              {pres.nativeCode ? (
                <span className="err-code-pill mono">{t("error.nativeCode", { code: pres.nativeCode })}</span>
              ) : null}
            </div>
            <button type="button" className="btn xs ghost" onClick={copyDetailPayload}>
              <Icon name={copiedDetails ? "check" : "copy"} cls="xs" />
              <span>{t("error.copyDetails")}</span>
            </button>
          </div>
          {pres.collapsedDetail ? <pre className="err-details-pre">{pres.collapsedDetail}</pre> : null}
        </Disclosure>
      ) : null}

      {visible.length > 0 || overflow.length > 0 ? (
        <div className="acts err-recovery-bar">
          {visible.map((act) =>
            act.customNode ? (
              act.customNode
            ) : (
              <button
                key={act.key}
                type="button"
                className={`btn sm${act.primary ? " primary" : ""}`}
                disabled={busyKey !== null}
                aria-busy={busyKey === act.key || undefined}
                onClick={(ev) => act.onClick(ev.currentTarget)}
              >
                {busyKey === act.key ? <span className="spin" /> : act.icon ? <Icon name={act.icon} cls="xs" /> : null}
                <span>{act.label}</span>
              </button>
            ),
          )}
          {overflow.length > 0 ? (
            <button
              type="button"
              className="ibtn sm err-more-btn"
              aria-label={t("error.moreActions")}
              data-tip={t("error.moreActions")}
              onClick={(ev) => api.overlays.menu(ev.currentTarget, overflow, { align: "end" })}
            >
              <Icon name="more" cls="sm" />
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function UnknownTurnCard({
  turn,
  actions,
  checking,
  anyChecking,
  unresolvedRun,
  fresh,
}: {
  turn: Turn;
  actions: ThreadActions;
  checking: boolean;
  anyChecking: boolean;
  unresolvedRun: boolean;
  fresh: boolean;
}) {
  const t = useT();
  const [reconciling, setReconciling] = useState(false);

  const handleReconcile = () => {
    if (reconciling || !actions.reconcileUnknown) return;
    const res = actions.reconcileUnknown(turn.id);
    if (res && typeof (res as Promise<unknown>).then === "function") {
      setReconciling(true);
      void Promise.resolve(res).finally(() => setReconciling(false));
    }
  };

  return (
    <div className="card unknown-card" data-fresh={fresh ? "true" : undefined} role="status">
      <div className="err-head">
        <span className="err-ic is-attention" aria-hidden="true">
          <Icon name="clock" cls="sm" />
        </span>
        <div className="err-copy">
          <div className="err-title-row">
            <h5>{t("turn.unknownTitle")}</h5>
            <span className="err-status-pill is-attention">{t("turn.unknownBadge")}</span>
            {turn.startedAt ? <span className="card-when">{clock(t, turn.startedAt)}</span> : null}
          </div>
          <p className="err-guide">{t("turn.unknownBody", { why: turn.message ?? t("turn.unknownWhy") })}</p>
        </div>
      </div>
      <p className="unknown-step-hint">{t("turn.unknownGuide")}</p>
      <div className="acts err-recovery-bar">
        <button
          type="button"
          className="btn sm primary"
          disabled={anyChecking || reconciling}
          aria-busy={checking || undefined}
          onClick={() => actions.checkTurn(turn.id)}
        >
          {checking ? <span className="spin" /> : <Icon name="reload" cls="xs" />}
          <span>{t(checking ? "recovery.checking" : "recovery.check")}</span>
        </button>
        {actions.reconcileUnknown ? (
          <button
            type="button"
            className="btn sm"
            disabled={anyChecking || reconciling}
            aria-busy={reconciling || undefined}
            onClick={handleReconcile}
          >
            {reconciling ? <span className="spin" /> : <Icon name="check" cls="xs" />}
            <span>{t("flow.reconcileUnknown")}</span>
          </button>
        ) : null}
        <button
          type="button"
          className="btn sm ghost"
          disabled={reconciling}
          onClick={() => actions.inspectTurn(turn.id, false)}
        >
          <Icon name="file" cls="xs" />
          <span>{t("recovery.record")}</span>
        </button>
        {unresolvedRun && actions.openRunReview ? (
          <button type="button" className="btn sm ghost" onClick={actions.openRunReview}>
            <Icon name="sched" cls="xs" />
            <span>{t("plans.openRun")}</span>
          </button>
        ) : null}
      </div>
    </div>
  );
}

type ProseEntryProps = {
  e: Extract<Entry, { k: "prose" }>;
  actions: ThreadActions;
  checkpoint?: TurnCheckpoint | undefined;
  branch?: TurnBranchInfo | undefined;
  completedGoal?: NativeGoal | null | undefined;
  fresh: boolean;
  canRestore: boolean;
  findState?: "active" | "match" | undefined;
  forkingTurn?: boolean | undefined;
};

function LiveProseEntry(props: ProseEntryProps) {
  const item = useStreamingItem(props.e.item, props.e.item.streaming);
  const e = item === props.e.item ? props.e : { ...props.e, item };
  const hidden = useStreamHidden(item.streaming);
  // The last buffered text may wrap after the Host has finished the turn.
  const settled = useDelayedPending(!item.streaming, THREAD_SETTLE_MS);
  return <ProseEntryBody {...props} e={e} followLines={!settled && !hidden} />;
}

const ProseEntry = memo(function ProseEntry(props: ProseEntryProps) {
  const everLiveRef = useRef(props.e.item.streaming);
  if (props.e.item.streaming) everLiveRef.current = true;
  if (everLiveRef.current) return <LiveProseEntry {...props} />;
  return <ProseEntryBody {...props} />;
});

const ProseEntryBody = memo(function ProseEntryBody({
  e,
  actions,
  checkpoint,
  branch,
  completedGoal,
  fresh,
  canRestore,
  findState,
  forkingTurn,
  followLines,
}: ProseEntryProps & { followLines?: boolean }) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const wasStreamingRef = useRef(e.item.streaming);
  if (e.item.streaming) wasStreamingRef.current = true;
  const usage = !e.foot?.computerLive && e.foot?.usage;
  const goalDuration = completedGoal?.timeUsedSeconds ?? 0;
  const [localForking, setLocalForking] = useState(false);
  const forking = localForking || Boolean(forkingTurn);
  const [reverting, setReverting] = useState(false);
  const snapshot = useContext(SnapshotContext);
  const speechId = snapshot ? `snapshot:${actions.agent.id}:${e.id}` : e.id;
  const speechPhase = useEntrySpeechPhase(speechId);
  const ttsEnabled = useVoiceTtsEnabled(api.host?.client);
  const speaking = speechPhase !== "idle";
  const speechLoading = speechPhase === "loading";

  useEffect(
    () => () => {
      stopSpeechIfActive(speechId);
    },
    [speechId],
  );

  const toggleReadAloud = useCallback(() => {
    void speakEntryMarkdown({
      entryId: speechId,
      markdown: e.item.text,
      client: api.host?.client,
      onUnsupported: () => {
        api.overlays.toast(t("chat.ttsUnsupported"), { kind: "info" });
      },
      onError: (error) => api.overlays.toast(formatUserError(error, t), { kind: "err" }),
      onFallback: () => {
        api.overlays.toast(t("voice.ttsFallbackNotice"), { kind: "info" });
      },
    });
  }, [api.host?.client, api.overlays, speechId, e.item.text, t]);

  return (
    <AssistantMessage
      ref={followLines ? followReplyLines : undefined}
      turnId={e.item.turnId}
      data-msg-entry-id={e.id}
      data-find-entry={e.id}
      data-find-hit={findState}
      hasFoot={!!e.foot}
      streaming={e.item.streaming}
      data-stream-start={fresh && wasStreamingRef.current && !e.foot ? "true" : undefined}
      data-fresh={fresh && !wasStreamingRef.current ? "true" : undefined}
      data-forking-turn={forkingTurn ? "true" : undefined}
    >
      <Markdown
        text={e.item.text}
        cls="prose-a"
        renderVisualizations
        streaming={e.item.streaming}
        animateInitial={fresh && e.item.streaming}
        agentId={actions.agent.id}
        hostScopeId={snapshot?.hostScopeId}
        workspaceId={actions.agent.workspaceId}
        workspacePath={actions.agent.workspacePath}
        workspaces={actions.workspaces}
        knownFiles={actions.knownFiles}
        onLink={actions.onLink}
        onOpenFile={actions.openFile}
        onOpenDiff={actions.openDiff}
        onFillComposer={actions.fillComposer}
        onSendComposer={actions.sendComposer}
        onCopy={actions.copy}
      />
      {!snapshot && !e.item.streaming && e.item.text.includes("composio.dev") ? (
        <Suspense fallback={null}>
          <LazyComposioConnectCards text={e.item.text} onContinue={actions.fillComposer} />
        </Suspense>
      ) : null}
      {e.foot ? (
        <TurnFooter latest={e.foot.latest} fresh={fresh || (e.foot.latest && wasStreamingRef.current)}>
          <AnswerActions text={e.item.text} onCopy={actions.copyRich ?? actions.copy}>
            {ttsEnabled ? (
              <button
                type="button"
                className={`ibtn tts-btn${speaking ? " is-speaking" : ""}`}
                aria-pressed={speaking}
                aria-busy={speechLoading || undefined}
                data-tip={t(speechLoading ? "chat.ttsLoading" : speaking ? "chat.stopReading" : "chat.readAloud")}
                aria-label={t(speechLoading ? "chat.ttsLoading" : speaking ? "chat.stopReading" : "chat.readAloud")}
                onClick={toggleReadAloud}
              >
                {speechLoading ? <span className="spin" /> : <Icon name={speaking ? "stop" : "volume"} cls="sm" />}
              </button>
            ) : null}
            {actions.forkFromTurn ? (
              <button
                type="button"
                className="ibtn"
                data-tip={
                  actions.forkSubtitleForTurn ? actions.forkSubtitleForTurn(e.item.turnId) : t("flow.forkConversation")
                }
                aria-label={t("flow.forkConversation")}
                disabled={forking}
                aria-busy={forking || undefined}
                onClick={() => {
                  if (forking) return;
                  setLocalForking(true);
                  void Promise.resolve(actions.forkFromTurn?.(e.item.turnId)).finally(() => setLocalForking(false));
                }}
              >
                {forking ? <span className="spin" /> : <Icon name="branch" cls="sm" />}
              </button>
            ) : null}
            <MessageMoreButton entry={e} actions={actions} canRestore={canRestore} />
            {checkpoint && checkpoint.files.length > 0 && actions.revertCheckpoint ? (
              checkpoint.revertedAt ? (
                <span className="pill sm quiet">{t("checkpoint.reverted")}</span>
              ) : (
                <button
                  type="button"
                  className="btn sm ghost"
                  disabled={reverting}
                  aria-busy={reverting || undefined}
                  onClick={() => {
                    if (reverting) return;
                    setReverting(true);
                    void Promise.resolve(actions.revertCheckpoint?.(checkpoint)).finally(() => setReverting(false));
                  }}
                >
                  <Icon name="reset" cls="xs" />
                  {t("checkpoint.undoTurn", { count: checkpoint.files.length })}
                </button>
              )
            ) : null}
          </AnswerActions>
          {completedGoal ? (
            <button
              type="button"
              className="goal-achieved-receipt"
              aria-label={
                goalDuration > 0
                  ? t("goal.achievedIn", { duration: formatGoalDuration(goalDuration, locale) })
                  : undefined
              }
              disabled={!actions.openGoalEditor}
              onClick={() => actions.openGoalEditor?.()}
            >
              <Icon name="check" cls="xs" />
              <span>{t("goal.achieved")}</span>
              {goalDuration > 0 ? <span className="num">{formatCompactDuration(goalDuration)}</span> : null}
            </button>
          ) : null}
          {branch && branch.total >= 2 ? <BranchSwitcher branch={branch} onSwitch={actions.switchBranch} /> : null}
          {usage ? (
            <span className="turn-usage-line">
              {usageLabels(t, usage, locale).map((label) => (
                <span key={label}>{label}</span>
              ))}
            </span>
          ) : null}
          {!e.foot.suppressStatus ? (
            <TurnStatus status={e.foot.status} message={e.foot.message} interruptionKind={e.foot.interruptionKind} />
          ) : null}
        </TurnFooter>
      ) : null}
    </AssistantMessage>
  );
});

function interruptedTurnLabel(
  message: string | null,
  interruptionKind: Turn["interruptionKind"],
  t: ReturnType<typeof useT>,
): string {
  if (
    interruptionKind === "host_restart" ||
    interruptionKind === "host_crash" ||
    message?.startsWith("Host restarted")
  ) {
    return t("turn.interruptedHostRestart");
  }
  if (message?.startsWith("Confirmed interrupted from native session")) return t("turn.interruptedNativeConfirmed");
  return t("turn.interrupted");
}

function TurnStatus({
  status,
  message,
  interruptionKind,
}: {
  status: Turn["status"];
  message: string | null;
  interruptionKind?: Turn["interruptionKind"];
}) {
  const t = useT();
  if (!shouldShowTurnStatus({ status, message, interruptionKind })) return null;
  return (
    <span className="turn-status" data-s={status === "failed" ? "x" : "stop"}>
      <Icon name={status === "failed" ? "info" : "stop"} />
      <span>
        {status === "failed"
          ? t("turn.failed", { message: message ?? "" })
          : interruptedTurnLabel(message, interruptionKind, t)}
      </span>
    </span>
  );
}

interface EntryViewProps {
  e: Entry;
  actions: ThreadActions;
  meta: ThreadMeta;
  fresh: boolean;
  canRestore: boolean;
  checking: boolean;
  unresolvedRun: boolean;
  authRecovered: boolean;
  reqErr: string | undefined;
  reqBusy: boolean;
  hasPendingNativeFork: boolean;
  forkingTurn: boolean;
  findState: "active" | "match" | undefined;
  findAutoExpandKey: string | null;
  findSubSig: string;
  branch?: TurnBranchInfo | undefined;
  showBranchOnUser?: boolean | undefined;
  completedGoal?: NativeGoal | null | undefined;
}

const goalEventIcons = { started: "goal", paused: "pause", resumed: "play" } as const;

const EntryView = memo(
  function EntryView({
    e,
    actions,
    meta,
    fresh,
    canRestore,
    checking,
    unresolvedRun,
    authRecovered,
    reqErr,
    reqBusy,
    hasPendingNativeFork,
    forkingTurn,
    findState,
    findAutoExpandKey,
    branch,
    showBranchOnUser,
    completedGoal,
  }: EntryViewProps) {
    const t = useT();
    switch (e.k) {
      case "user":
        return (
          <UserBubble
            e={e}
            actions={actions}
            fresh={fresh}
            canRestore={canRestore}
            findState={findState}
            revealMatch={findAutoExpandKey !== null}
            branch={branch}
            showBranch={showBranchOnUser}
            forkingTurn={forkingTurn}
          />
        );
      case "prose":
        return (
          <ProseEntry
            e={e}
            actions={actions}
            checkpoint={meta.checkpointsByTurn?.get(e.item.turnId)}
            branch={branch}
            completedGoal={completedGoal}
            fresh={fresh}
            canRestore={canRestore}
            findState={findState}
            forkingTurn={forkingTurn}
          />
        );
      case "think":
        return <Think e={e} actions={actions} fresh={fresh} findState={findState} autoExpandKey={findAutoExpandKey} />;
      case "tool":
        return (
          <div className="m tight" data-live={e.live ? "true" : undefined} data-fresh={fresh ? "true" : undefined}>
            <ToolRow
              backgroundCount={meta.nativeTasks?.byItem.get(e.id)}
              connected={meta.nativeTasks?.live}
              item={e.item}
              actions={actions}
              live={e.live}
              findState={findState}
              autoExpandKey={findAutoExpandKey}
            />
          </div>
        );
      case "process":
        return (
          <ProcessGroup
            e={e}
            actions={actions}
            meta={meta}
            fresh={fresh}
            findState={findState}
            autoExpandKey={findAutoExpandKey}
          />
        );
      case "plan":
        return (
          <Plan
            item={e.item}
            agentId={actions.agent.id}
            fresh={fresh}
            findState={findState}
            autoExpandKey={findAutoExpandKey}
          />
        );
      case "approval":
        return (
          <Approval
            item={e.item}
            actions={actions}
            fresh={fresh}
            err={reqErr}
            busy={reqBusy}
            pendingCount={meta.pendingApprovalCount}
            findState={findState}
          />
        );
      case "question":
        return (
          <QuestionEntry
            item={e.item}
            actions={actions}
            fresh={fresh}
            findState={findState}
            autoExpandKey={findAutoExpandKey}
          />
        );
      case "fail":
        return (
          <ErrorEntryCard
            e={e}
            actions={actions}
            fresh={fresh}
            canRestore={canRestore}
            authRecovered={authRecovered}
            findState={findState}
          />
        );
      case "note": {
        if (e.compaction) {
          return (
            <CompactNote
              id={e.id}
              compact={e.compaction}
              actions={actions}
              findState={findState}
              autoExpandKey={findAutoExpandKey}
            />
          );
        }
        const event = e.item.goalEvent;
        return (
          <div
            className="decided"
            data-goal-event={event}
            data-find-entry={e.id}
            data-find-hit={findState}
            data-fresh={fresh ? "true" : undefined}
          >
            <Icon name={event ? goalEventIcons[event] : "info"} />
            <span>{noteLabel(t, e.item)}</span>
            {event ? <time>{clock(t, e.item.createdAt)}</time> : null}
          </div>
        );
      }
      case "delegation": {
        const activeDelegId =
          meta.activeFindEntryId && e.items.some((it) => it.id === meta.activeFindEntryId)
            ? meta.activeFindEntryId
            : e.id;
        return (
          <div className="find-entry-wrap" data-find-entry={activeDelegId} data-find-hit={findState}>
            <DelegationCard items={e.items} actions={actions} fresh={fresh} />
          </div>
        );
      }
      case "agentReport":
        return (
          <div className="find-entry-wrap" data-find-entry={e.id} data-find-hit={findState}>
            <AgentReportCard item={e.item} actions={actions} fresh={fresh} />
          </div>
        );
      case "crossQuestion":
        return (
          <div className="find-entry-wrap" data-find-entry={e.id} data-find-hit={findState}>
            <CrossQuestionCard item={e.item} actions={actions} fresh={fresh} />
          </div>
        );
      case "worktreeOp":
        return (
          <div className="find-entry-wrap" data-find-entry={e.id} data-find-hit={findState}>
            <WorktreeOpCard item={e.item} actions={actions} fresh={fresh} />
          </div>
        );
      case "computerActivity":
        return (
          <div className="find-entry-wrap" data-find-entry={e.id} data-find-hit={findState}>
            <ComputerLiveCard item={e.item} actions={actions} fresh={fresh} fromLive={!!e.computerLive} />
          </div>
        );
      case "subagent":
        return (
          <div className="find-entry-wrap" data-find-entry={e.id} data-find-hit={findState}>
            <SubagentCard items={e.items} actions={actions} fresh={fresh} />
          </div>
        );
      case "forkMarker":
        return <ForkMarker item={e.item} actions={actions} hasPendingNativeFork={hasPendingNativeFork} fresh={fresh} />;
      case "carriedContext":
        return <CarriedContextCard item={e.item} actions={actions} fresh={fresh} findState={findState} />;
      case "turnEnd":
        return (
          <div
            className="decided turn-end-row"
            data-find-entry={e.id}
            data-outcome={e.turn.status === "failed" ? "fail" : "stop"}
            data-fresh={fresh ? "true" : undefined}
          >
            <span className="turn-end-pill">
              <Icon name={e.turn.status === "failed" ? "info" : "stop"} cls="xs" />
              <span>
                {e.turn.status === "failed"
                  ? t("turn.failed", { message: e.turn.message ?? "" })
                  : interruptedTurnLabel(e.turn.message, e.turn.interruptionKind, t)}
              </span>
            </span>
          </div>
        );
      case "unknownTurn":
        return (
          <UnknownTurnCard
            turn={e.turn}
            actions={actions}
            checking={checking}
            anyChecking={meta.checkingTurn !== null}
            unresolvedRun={unresolvedRun}
            fresh={fresh}
          />
        );
      case "live":
        return <Live e={e} actions={actions} reconnecting={!!meta.reconnecting && !e.optimistic} />;
    }
  },
  (prev, next) =>
    prev.actions === next.actions &&
    prev.fresh === next.fresh &&
    prev.canRestore === next.canRestore &&
    prev.checking === next.checking &&
    prev.unresolvedRun === next.unresolvedRun &&
    prev.authRecovered === next.authRecovered &&
    prev.reqErr === next.reqErr &&
    prev.reqBusy === next.reqBusy &&
    prev.hasPendingNativeFork === next.hasPendingNativeFork &&
    prev.forkingTurn === next.forkingTurn &&
    prev.findState === next.findState &&
    prev.findAutoExpandKey === next.findAutoExpandKey &&
    prev.findSubSig === next.findSubSig &&
    prev.showBranchOnUser === next.showBranchOnUser &&
    prev.completedGoal === next.completedGoal &&
    sameTurnBranch(prev.branch, next.branch) &&
    (next.e.k !== "prose" ||
      prev.meta.checkpointsByTurn?.get(next.e.item.turnId) === next.meta.checkpointsByTurn?.get(next.e.item.turnId)) &&
    (next.e.k !== "approval" || prev.meta.pendingApprovalCount === next.meta.pendingApprovalCount) &&
    (next.e.k !== "live" || prev.meta.reconnecting === next.meta.reconnecting) &&
    (next.e.k !== "unknownTurn" || (prev.meta.checkingTurn !== null) === (next.meta.checkingTurn !== null)) &&
    sameEntry(prev.e, next.e) &&
    sameTaskStatus(next.e, prev.meta.nativeTasks, next.meta.nativeTasks),
);

function sameTaskStatus(entry: Entry, a?: ThreadTasks, b?: ThreadTasks) {
  if (a === b || (entry.k !== "tool" && entry.k !== "process")) return true;
  const same = (id: string) => {
    const count = a?.byItem.get(id);
    return count === b?.byItem.get(id) && (!count || a?.live === b?.live);
  };
  return entry.k === "tool" ? same(entry.id) : entry.steps.every((step) => same(step.id));
}

function goalForEntry(entry: Entry, meta: ThreadMeta) {
  return entry.k === "prose" && meta.goalReceipt?.entryId === entry.id ? meta.goalReceipt.goal : null;
}

// ThreadMeta is shared by the list, but each entry consumes only a small subset of it. Compare
// those inputs per unit so an active task or find highlight does not invalidate the whole history.
function sameEntryMeta(entry: Entry, previous: ThreadMeta, next: ThreadMeta): boolean {
  if (entry.k === "live" && previous.reconnecting !== next.reconnecting) return false;
  if (findStateOfEntry(entry, previous) !== findStateOfEntry(entry, next)) return false;
  if (findAutoExpandTargetInEntry(entry, previous) !== findAutoExpandTargetInEntry(entry, next)) return false;
  if (findSubSignature(entry, previous) !== findSubSignature(entry, next)) return false;

  if (entry.k === "user" || entry.k === "prose" || entry.k === "fail") {
    if ((previous.restorableTurnId === entry.item.turnId) !== (next.restorableTurnId === entry.item.turnId))
      return false;
    if (entry.k === "fail") {
      if (previous.recoveredAuthTurns?.has(entry.item.turnId) !== next.recoveredAuthTurns?.has(entry.item.turnId))
        return false;
    }
  }
  if (entry.k === "user" || (entry.k === "prose" && entry.foot)) {
    if ((previous.forkingTurnId === entry.item.turnId) !== (next.forkingTurnId === entry.item.turnId)) return false;
    if (!sameTurnBranch(previous.turnBranches?.get(entry.item.turnId), next.turnBranches?.get(entry.item.turnId))) {
      return false;
    }
    if (
      entry.k === "prose" &&
      previous.checkpointsByTurn?.get(entry.item.turnId) !== next.checkpointsByTurn?.get(entry.item.turnId)
    ) {
      return false;
    }
    if (goalForEntry(entry, previous) !== goalForEntry(entry, next)) return false;
  }
  if (entry.k === "approval") {
    if (previous.requestErrors[entry.item.requestId] !== next.requestErrors[entry.item.requestId]) return false;
    if (previous.pendingRequests.has(entry.item.requestId) !== next.pendingRequests.has(entry.item.requestId))
      return false;
    if (previous.pendingApprovalCount !== next.pendingApprovalCount) return false;
  }
  if (entry.k === "forkMarker" && previous.hasPendingNativeFork !== next.hasPendingNativeFork) return false;
  if (entry.k === "unknownTurn") {
    if ((previous.unresolvedTurnId === entry.turn.id) !== (next.unresolvedTurnId === entry.turn.id)) return false;
    if ((previous.checkingTurn === entry.turn.id) !== (next.checkingTurn === entry.turn.id)) return false;
    if ((previous.checkingTurn !== null) !== (next.checkingTurn !== null)) return false;
  }
  if (!sameTaskStatus(entry, previous.nativeTasks, next.nativeTasks)) return false;
  return true;
}

function sameThreadUnitMeta(unit: ThreadUnit, previous: ThreadMeta, next: ThreadMeta): boolean {
  if (previous === next) return true;
  const entries = unit.kind === "single" ? [unit.entry] : unit.entries;
  return entries.every((entry) => sameEntryMeta(entry, previous, next));
}

function renderEntry(
  e: Entry,
  actions: ThreadActions,
  meta: ThreadMeta,
  freshIds: Set<string>,
  turnsWithProseFoot: ReadonlySet<string>,
) {
  const stableKey = entryKey(e);
  const fresh = freshIds.has(stableKey);
  const canRestore = (e.k === "fail" || e.k === "user" || e.k === "prose") && meta.restorableTurnId === e.item.turnId;
  const checking = e.k === "unknownTurn" && meta.checkingTurn === e.turn.id;
  const unresolvedRun = e.k === "unknownTurn" && meta.unresolvedTurnId === e.turn.id;
  const authRecovered = e.k === "fail" && Boolean(meta.recoveredAuthTurns?.has(e.item.turnId));
  const reqErr = e.k === "approval" ? meta.requestErrors[e.item.requestId] : undefined;
  const reqBusy = e.k === "approval" ? meta.pendingRequests.has(e.item.requestId) : false;
  const hasPendingNativeFork = e.k === "forkMarker" ? Boolean(meta.hasPendingNativeFork) : false;
  const forkingTurn =
    (e.k === "prose" || (e.k === "user" && !e.optimistic)) &&
    Boolean(meta.forkingTurnId && meta.forkingTurnId === e.item.turnId);
  const findState = findStateOfEntry(e, meta);
  const findAutoExpandKey = findAutoExpandTargetInEntry(e, meta);
  const findSubSig = findSubSignature(e, meta);
  const branch =
    (e.k === "user" && !e.optimistic) || (e.k === "prose" && e.foot)
      ? meta.turnBranches?.get(e.item.turnId)
      : undefined;
  const showBranchOnUser = e.k === "user" && !e.optimistic && Boolean(branch) && !turnsWithProseFoot.has(e.item.turnId);
  return (
    <EntryView
      key={stableKey}
      e={e}
      actions={actions}
      meta={meta}
      fresh={fresh}
      canRestore={canRestore}
      checking={checking}
      unresolvedRun={unresolvedRun}
      authRecovered={authRecovered}
      reqErr={reqErr}
      reqBusy={reqBusy}
      hasPendingNativeFork={hasPendingNativeFork}
      forkingTurn={forkingTurn}
      findState={findState}
      findAutoExpandKey={findAutoExpandKey}
      findSubSig={findSubSig}
      branch={branch}
      showBranchOnUser={showBranchOnUser}
      completedGoal={goalForEntry(e, meta)}
    />
  );
}

type ThreadUnit =
  { kind: "single"; key: string; entry: Entry } | { kind: "stack"; key: string; entries: Entry[]; live: boolean };

type ThreadUnitState = {
  entries: readonly Entry[];
  units: ThreadUnit[];
  renderWeight: number;
};

// Stream updates usually replace one Entry object. Preserve every unaffected unit so the virtual window
// can update its geometry without re-running historical message trees.
function sameThreadUnit(previous: ThreadUnit, next: ThreadUnit): boolean {
  if (previous === next || previous.key !== next.key || previous.kind !== next.kind) return previous === next;
  if (previous.kind === "single" && next.kind === "single") return previous.entry === next.entry;
  if (previous.kind !== "stack" || next.kind !== "stack" || previous.live !== next.live) return false;
  if (previous.entries.length !== next.entries.length) return false;
  for (let i = 0; i < previous.entries.length; i++) {
    if (previous.entries[i] !== next.entries[i]) return false;
  }
  return true;
}

const VIRTUALIZE_ENTER_THRESHOLD = 36;
const VIRTUALIZE_FORCE_THRESHOLD = 96;
const DEFAULT_VIRTUAL_RECT = { width: 780, height: 800 };
// Only the virtual spacer is allowed to trail an expanding tool group.
// Keep that difference below one compact tool row and settle it on idle.
const TOOL_MEASUREMENT_STEP_PX = 28;
const TOOL_MEASUREMENT_IDLE_MS = 80;
const MAX_THREAD_HEIGHT_CACHE = 4000;
const THREAD_ROW_HEIGHT_CACHE = new Map<string, number>();

function threadWidthBucket(containerWidth: number): number {
  const safe = Number.isFinite(containerWidth) && containerWidth > 0 ? containerWidth : DEFAULT_VIRTUAL_RECT.width;
  return Math.max(240, Math.round(safe / 24) * 24);
}

function threadHeightCacheKey(agentId: string, widthBucket: number, unitKey: string): string {
  return `${agentId}|${widthBucket}|${unitKey}`;
}

function setCachedUnitHeight(key: string, height: number): void {
  if (!(height > 0)) return;
  if (THREAD_ROW_HEIGHT_CACHE.has(key)) THREAD_ROW_HEIGHT_CACHE.delete(key);
  THREAD_ROW_HEIGHT_CACHE.set(key, height);
  if (THREAD_ROW_HEIGHT_CACHE.size > MAX_THREAD_HEIGHT_CACHE) {
    const oldest = THREAD_ROW_HEIGHT_CACHE.keys().next().value;
    if (oldest !== undefined) THREAD_ROW_HEIGHT_CACHE.delete(oldest);
  }
}

/** Clears cached per-unit row heights (useful in tests). */
export function clearThreadHeightCacheForTests(): void {
  THREAD_ROW_HEIGHT_CACHE.clear();
}

function resolveThreadContentWidth(containerWidth: number): number {
  const w = Number.isFinite(containerWidth) && containerWidth > 0 ? containerWidth : DEFAULT_VIRTUAL_RECT.width;
  if (w <= 480) return Math.max(220, w - 24);
  if (w <= 590) return Math.max(240, w - 28);
  if (w <= 760) return Math.max(280, w - 40);
  return Math.max(320, Math.min(800, w) - 64);
}

/** Estimates wrapped visual line count accounting for CJK/fullwidth glyph widths and explicit line breaks. */
function estimateWrappedLines(text: string, lineWidthPx: number, maxLines: number): number {
  if (!text) return 1;
  const sampleLen = Math.min(text.length, 240);
  let cjkCount = 0;
  for (let i = 0; i < sampleLen; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x2e80 && code <= 0x9fff) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjkCount++;
    }
  }
  const cjkRatio = sampleLen > 0 ? cjkCount / sampleLen : 0;
  const avgCharPx = 8.1 + cjkRatio * 7.2;
  const charsPerLine = Math.max(12, Math.floor(lineWidthPx / avgCharPx));

  let lines = 0;
  let segStart = 0;
  const len = text.length;
  for (let i = 0; i <= len; i++) {
    if (i === len || text.charCodeAt(i) === 10) {
      const segLen = i - segStart;
      lines += segLen <= 0 ? 1 : Math.ceil(segLen / charsPerLine);
      if (lines >= maxLines) return maxLines;
      segStart = i + 1;
    }
  }
  return Math.max(1, lines);
}

function defaultInitialVirtualRect(): { width: number; height: number } {
  if (typeof window === "undefined") return DEFAULT_VIRTUAL_RECT;
  const w =
    window.innerWidth > 0 ? Math.min(DEFAULT_VIRTUAL_RECT.width, window.innerWidth) : DEFAULT_VIRTUAL_RECT.width;
  const h = window.innerHeight > 0 ? Math.max(360, window.innerHeight - 160) : DEFAULT_VIRTUAL_RECT.height;
  return { width: w, height: h };
}

function threadUnitEntryCount(unit: ThreadUnit): number {
  return unit.kind === "single" ? 1 : unit.entries.length;
}

function groupThreadEntriesFull(entries: readonly Entry[], previous: readonly ThreadUnit[] = []): ThreadUnit[] {
  let previousByKey: Map<string, ThreadUnit> | undefined;
  const units: ThreadUnit[] = [];
  const reuseUnit = (next: ThreadUnit): ThreadUnit => {
    const positional = previous[units.length];
    if (positional && positional.key === next.key && sameThreadUnit(positional, next)) return positional;
    previousByKey ??= new Map(previous.map((unit) => [unit.key, unit]));
    const prior = previousByKey.get(next.key);
    return prior && sameThreadUnit(prior, next) ? prior : next;
  };
  for (let i = 0; i < entries.length; ) {
    const e = entries[i] as Entry;
    if (e.k !== "think" && e.k !== "tool") {
      const next: ThreadUnit = { kind: "single", key: entryKey(e), entry: e };
      units.push(reuseUnit(next));
      i++;
      continue;
    }
    let end = i + 1;
    while (end < entries.length && ((entries[end] as Entry).k === "think" || (entries[end] as Entry).k === "tool")) {
      end++;
    }
    const group = entries.slice(i, end);
    const next: ThreadUnit = {
      kind: "stack",
      key: `stack-${e.id}`,
      entries: group,
      live: group.some((x) => (x.k === "think" && x.item.streaming) || (x.k === "tool" && x.live)),
    };
    units.push(reuseUnit(next));
    i = end;
  }
  return units;
}

function sumThreadRenderWeight(units: readonly ThreadUnit[]): number {
  let total = 0;
  for (const unit of units) total += threadRenderWeight(unit);
  return total;
}

// One Host update can settle a tool, replace a reply and retire its status
// row together. Only the shared prefix is safe to keep in both indexes.
function firstChangedEntry(previous: readonly Entry[], entries: readonly Entry[]): number {
  const limit = Math.min(previous.length, entries.length);
  let index = 0;
  while (index < limit && previous[index] === entries[index]) index++;
  return index;
}

function groupThreadEntries(entries: readonly Entry[], previous: ThreadUnitState): ThreadUnitState {
  if (previous.entries === entries) return previous;
  if (previous.entries.length === 0) {
    const units = groupThreadEntriesFull(entries);
    return { entries, units, renderWeight: sumThreadRenderWeight(units) };
  }

  const changedAt = firstChangedEntry(previous.entries, entries);
  if (changedAt === previous.entries.length && changedAt === entries.length) {
    return { ...previous, entries };
  }
  // Include the preceding unit when touching a boundary so adjacent
  // reasoning and tool rows can merge into one stack.
  let rebuildUnitIndex = previous.units.length;
  let rebuildStart = previous.entries.length;
  // Appending to a single row cannot extend a reasoning or tool stack.
  const appendAfterSingle = changedAt === previous.entries.length && previous.units.at(-1)?.kind === "single";
  while (!appendAfterSingle && rebuildUnitIndex > 0 && rebuildStart >= changedAt) {
    const unit = previous.units[--rebuildUnitIndex];
    if (unit) rebuildStart -= threadUnitEntryCount(unit);
  }
  const previousTail = previous.units.slice(rebuildUnitIndex);
  const rebuilt = groupThreadEntriesFull(entries.slice(rebuildStart), previousTail);
  return {
    entries,
    units: [...previous.units.slice(0, rebuildUnitIndex), ...rebuilt],
    renderWeight: previous.renderWeight - sumThreadRenderWeight(previousTail) + sumThreadRenderWeight(rebuilt),
  };
}

function threadRenderWeight(unit: ThreadUnit): number {
  if (unit.kind === "stack") return unit.entries.length;
  const entry = unit.entry;
  if (entry.k === "process")
    return Math.max(1, Math.min(8, Math.ceil((entry.stats.stepCount + entry.reasoningCount) / 3)));
  if (entry.k === "prose" || entry.k === "user") {
    const text = entry.item.text;
    let weight = Math.max(1, Math.ceil(text.length / 1_200));
    if (entry.k === "prose") {
      if (text.includes("```")) weight += 2;
      if (text.includes("\n|")) weight += 2;
    }
    return weight;
  }
  return 1;
}

export function estimateUnitHeight(
  unit: ThreadUnit,
  containerWidth = DEFAULT_VIRTUAL_RECT.width,
  autoExpandToolGroups = false,
): number {
  const contentWidth = resolveThreadContentWidth(containerWidth);
  const narrow = containerWidth <= 480;
  if (unit.kind === "stack") {
    let height = 16;
    for (const entry of unit.entries) {
      if (entry.k === "tool" && entry.live) {
        height += narrow ? 48 : 42;
      } else {
        height += narrow ? 42 : 36;
      }
    }
    return Math.max(48, Math.min(1800, height));
  }
  switch (unit.entry.k) {
    case "user": {
      const bubbleRatio = narrow ? 0.94 : 0.86;
      const bubbleWidth = Math.max(180, Math.round(contentWidth * bubbleRatio) - (narrow ? 24 : 34));
      const wrapLines = estimateWrappedLines(unit.entry.item.text, bubbleWidth, 24);
      const hasImgs = (unit.entry.item.attachments?.length ?? 0) > 0;
      return Math.min(640, (narrow ? 52 : 56) + wrapLines * 25 + (hasImgs ? 148 : 0));
    }
    case "prose": {
      const text = unit.entry.item.text;
      const estLines = estimateWrappedLines(text, contentWidth, 56);
      let fenceCount = 0;
      let pos = text.indexOf("```");
      while (pos >= 0 && fenceCount < 8) {
        fenceCount++;
        pos = text.indexOf("```", pos + 3);
      }
      const fenceBoost = Math.ceil(fenceCount / 2) * 76;
      const tableBoost = text.includes("\n|") ? 64 : 0;
      return Math.min(1400, Math.max(60, 28 + estLines * 25 + fenceBoost + tableBoost + (unit.entry.foot ? 28 : 0)));
    }
    case "process":
      return autoExpandToolGroups && unit.entry.active && !unit.entry.computerLive
        ? 44 + unit.entry.steps.length * (narrow ? 36 : 30)
        : 44;
    case "tool":
      return narrow ? 44 : 38;
    case "live":
      return 42;
    case "plan":
      return 40;
    case "approval":
    case "question":
      return narrow ? 156 : 132;
    case "subagent":
      return unit.entry.items.length > 1 ? 80 + Math.min(unit.entry.items.length, 6) * 58 : 92;
    case "carriedContext":
      return narrow ? 208 : 184;
    case "forkMarker":
      return 42;
    default:
      return 56;
  }
}

function unitIsPrepended(unit: ThreadUnit, prependedIds?: ReadonlySet<string>): boolean {
  if (!prependedIds || prependedIds.size === 0) return false;
  if (prependedIds.has(unit.key)) return true;
  if (unit.kind === "single") return prependedIds.has(entryKey(unit.entry));
  return unit.entries.some((entry) => prependedIds.has(entryKey(entry)));
}

function renderThreadUnit(
  unit: ThreadUnit,
  actions: ThreadActions,
  meta: ThreadMeta,
  freshIds: Set<string>,
  turnsWithProseFoot: ReadonlySet<string>,
): ReactNode {
  if (unit.kind === "stack") {
    return (
      <div
        ref={unit.live && unit.entries.length > 1 ? trackMotionVisibility : undefined}
        className={unit.entries.length > 1 ? "activity-stack" : undefined}
        data-live={unit.live ? "true" : undefined}
        key={unit.key}
      >
        {unit.entries.map((x) => renderEntry(x, actions, meta, freshIds, turnsWithProseFoot))}
      </div>
    );
  }
  const content = renderEntry(unit.entry, actions, meta, freshIds, turnsWithProseFoot);
  if (unit.entry.k === "user" || unit.entry.k === "prose") {
    return (
      <MessageFoldContext.Provider key={unit.key} value={`thread:${actions.agent.id}:message:${unit.entry.id}`}>
        {content}
      </MessageFoldContext.Provider>
    );
  }
  return <Fragment key={unit.key}>{content}</Fragment>;
}

type ThreadUnitContentProps = {
  unit: ThreadUnit;
  actions: ThreadActions;
  meta: ThreadMeta;
  freshIds: Set<string>;
  turnsWithProseFoot: ReadonlySet<string>;
};

function sameUnitArrivals(unit: ThreadUnit, previous: Set<string>, next: Set<string>) {
  if (previous === next) return true;
  if (unit.kind === "single") return previous.has(unit.key) === next.has(unit.key);
  return unit.entries.every((entry) => previous.has(entryKey(entry)) === next.has(entryKey(entry)));
}

const ThreadUnitContent = memo(
  function ThreadUnitContent({ unit, actions, meta, freshIds, turnsWithProseFoot }: ThreadUnitContentProps) {
    return renderThreadUnit(unit, actions, meta, freshIds, turnsWithProseFoot);
  },
  (previous, next) =>
    previous.actions === next.actions &&
    sameThreadUnit(previous.unit, next.unit) &&
    sameUnitArrivals(next.unit, previous.freshIds, next.freshIds) &&
    (next.unit.kind !== "single" ||
      next.unit.entry.k !== "user" ||
      previous.turnsWithProseFoot.has(next.unit.entry.item.turnId) ===
        next.turnsWithProseFoot.has(next.unit.entry.item.turnId)) &&
    sameThreadUnitMeta(next.unit, previous.meta, next.meta),
);

function scrollDomTargetIntoView(targetEl: HTMLElement, opts?: ThreadEntryScrollOptions): void {
  if (opts?.scrollTarget?.(targetEl)) return;
  if (typeof targetEl.scrollIntoView !== "function") return;
  const reduced =
    opts?.instant ||
    (typeof window !== "undefined" && Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches));
  targetEl.scrollIntoView({ block: opts?.align ?? "center", behavior: reduced ? "auto" : "smooth" });
}

function mountedEntryOffset(scroller: HTMLElement, anchor: ThreadReadingAnchor): number | undefined {
  const row = scroller.querySelector<HTMLElement>(`[data-find-entry="${escapeFindAttr(anchor.entryId)}"]`);
  if (!row) return undefined;
  const rect = row.getBoundingClientRect();
  if (rect.height <= 0) return undefined;
  const viewport = scroller.getBoundingClientRect();
  const scale = threadScrollScale(scroller, viewport.height);
  const offset = Math.max(anchor.offset, 1 - rect.height / scale);
  return scroller.scrollTop + (rect.top - viewport.top) / scale - threadReadingInset(scroller) - offset;
}

interface VirtualThreadWindow {
  items: VirtualItem[];
  indexes: number[];
  height: number;
}

const VirtualizedThreadUnits = forwardRef<
  ThreadViewHandle,
  {
    units: ThreadUnit[];
    scrollRef: RefObject<HTMLDivElement | null>;
    actions: ThreadActions;
    meta: ThreadMeta;
    freshIds: Set<string>;
    prependedIds?: ReadonlySet<string> | undefined;
    initialPinned?: boolean | undefined;
    pinned?: boolean | undefined;
    revealTail?: boolean | undefined;
    turnsWithProseFoot: ReadonlySet<string>;
  }
>(function VirtualizedThreadUnits(
  {
    units,
    scrollRef,
    actions,
    meta,
    freshIds,
    prependedIds,
    initialPinned = false,
    pinned = initialPinned,
    revealTail = false,
    turnsWithProseFoot,
  },
  ref,
) {
  const tabHidden = useStreamHidden();
  const cssZoom = useCssZoom();
  const cssZoomRef = useRef(cssZoom);
  cssZoomRef.current = cssZoom;
  const listRef = useRef<HTMLDivElement>(null);
  const widthBucketRef = useRef(threadWidthBucket(DEFAULT_VIRTUAL_RECT.width));
  const [mountedScrollEl, setMountedScrollEl] = useState<HTMLDivElement | null>(() => scrollRef.current);
  const [scrollMargin, setScrollMargin] = useState(0);
  const lastWindow = useRef<VirtualThreadWindow | null>(null);
  const refineRafRef = useRef<number | null>(null);
  const agentIdRef = useRef(actions.agent.id);
  agentIdRef.current = actions.agent.id;
  const paneId = actions.paneId;

  useEffect(() => {
    if (scrollRef.current !== mountedScrollEl) {
      setMountedScrollEl(scrollRef.current);
    }
  }, [mountedScrollEl, scrollRef]);

  // Signal to useThreadScroll that TanStack Virtual owns prepend anchoring & iOS `_holdOffset`.
  useLayoutEffect(() => {
    const scroller = mountedScrollEl ?? scrollRef.current;
    if (!scroller) return;
    scroller.dataset.threadVirtualized = "true";
    return () => {
      if (scroller.dataset.threadVirtualized === "true") {
        delete scroller.dataset.threadVirtualized;
      }
    };
  }, [mountedScrollEl, scrollRef]);

  useEffect(
    () => () => {
      if (refineRafRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(refineRafRef.current);
        refineRafRef.current = null;
      }
    },
    [],
  );

  useLayoutEffect(() => {
    const list = listRef.current;
    const scroller = mountedScrollEl ?? scrollRef.current;
    if (!list || !scroller || tabHidden) return;
    const measureMargin = () => {
      if (scroller.clientHeight <= 0) return;
      widthBucketRef.current = threadWidthBucket(scroller.clientWidth);
      // Compute layout-space margin via `offsetTop` chain up to `.scroll` (`position: relative`) so
      // GPU `transform`/`translate` animations on `.col` (keyboard / compact composer) never corrupt `scrollMargin`.
      let layoutOffset = 0;
      let node: HTMLElement | null = list;
      let reachedScroller = false;
      while (node && node !== scroller) {
        layoutOffset += node.offsetTop;
        const parent = node.offsetParent as HTMLElement | null;
        if (!parent) break;
        if (parent === scroller) {
          reachedScroller = true;
          break;
        }
        node = parent;
      }
      let next: number;
      if (reachedScroller) {
        next = Math.max(0, Math.round(layoutOffset));
      } else {
        // Synthetic DOM fallback: skip while keyboard or compact-composer transforms are active on `.col`.
        if (isKeyboardAnimating() || scroller.closest(".conv")?.querySelector('.composer[data-morphing="true"]')) {
          return;
        }
        const visualOffset = list.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
        next = Math.max(0, Math.round(visualOffset / cssZoom + scroller.scrollTop));
      }
      setScrollMargin((prev) => (Math.abs(prev - next) > 1 ? next : prev));
    };
    measureMargin();
    const stopKeyboardAnim = subscribeKeyboardAnimating((animating) => {
      if (!animating) measureMargin();
    });
    if (typeof ResizeObserver === "undefined") {
      return () => {
        stopKeyboardAnim();
      };
    }
    // Observe only the scroller and siblings above `list` (never `list.parentElement` `.col`, which grows
    // on every streaming token and would trigger synchronous layout thrash at 60fps).
    const ro = new ResizeObserver(measureMargin);
    const observeSiblings = () => {
      ro.disconnect();
      ro.observe(scroller);
      let sib = list.previousElementSibling;
      while (sib) {
        ro.observe(sib);
        sib = sib.previousElementSibling;
      }
    };
    observeSiblings();
    // Direct childList changes on `.col` (e.g. `.thread-older-bar` morphing to `.thread-origin-cap`)
    // keep scrollMargin exact without ever observing streaming subtree mutations.
    const parent = list.parentElement;
    const mo =
      parent && typeof MutationObserver !== "undefined"
        ? new MutationObserver(() => {
            observeSiblings();
            measureMargin();
          })
        : null;
    if (parent && mo) mo.observe(parent, { childList: true });
    return () => {
      stopKeyboardAnim();
      mo?.disconnect();
      ro.disconnect();
    };
  }, [cssZoom, mountedScrollEl, scrollRef, tabHidden]);

  // Attach can supply the real pane width a commit later. Keep estimates
  // stable so that measuring the top inset doesn't reflow the unseen prefix.
  const [initialRect] = useState(() => {
    const el = mountedScrollEl ?? scrollRef.current;
    if (el && el.clientWidth > 0 && el.clientHeight > 0) {
      return { width: el.clientWidth, height: el.clientHeight };
    }
    return defaultInitialVirtualRect();
  });

  const estimateBucket = threadWidthBucket(initialRect.width);
  const autoExpandToolGroups = useOptionalUi((s) => s.prefs.autoExpandToolGroups, false);

  const estimateUnit = useCallback(
    (index: number) => {
      const u = units[index];
      if (!u) return 64;
      const cached = THREAD_ROW_HEIGHT_CACHE.get(threadHeightCacheKey(agentIdRef.current, estimateBucket, u.key));
      if (cached !== undefined) return cached;
      return estimateUnitHeight(u, estimateBucket, autoExpandToolGroups);
    },
    [units, estimateBucket, autoExpandToolGroups],
  );

  const getItemKey = useCallback((index: number) => units[index]?.key ?? index, [units]);
  const firstKey = units[0]?.key;
  const previousFirstKey = useRef(firstKey);
  const observedTop = useRef<number | null>(null);
  const pendingTravel = useRef(0);
  const observeOffset = useCallback<typeof observeElementOffset>(
    (instance, notify) => {
      observedTop.current = null;
      pendingTravel.current = 0;
      const scroller = instance.scrollElement;
      const mode = scroller?.getAttribute("data-pin");
      if (mode === "latest" && instance.getVirtualIndexes().at(-1) !== instance.options.count - 1) {
        // A hidden tab can gain more rows than the overscan covers. Seed
        // the new range on attachment, before the column observer pins the
        // viewport. Otherwise the first paint shows only the bottom spacer.
        const height = instance.scrollRect?.height || instance.options.initialRect.height;
        notify(Math.max(0, instance.getTotalSize() + instance.options.scrollMargin - height), false);
      } else if (scroller && mode === "reading") {
        // The tab may have hidden between a native scroll and its event.
        // Preserve that last gesture before attachment writes a stale offset.
        const top = scroller.scrollTop;
        if (top !== instance.scrollOffset) {
          const saved = readScrollMemory(agentIdRef.current, paneId);
          if (saved && !saved.pinned && saved.scrollTop === top) notify(top, false);
        }
      }
      return observeElementOffset(instance, (top, scrolling) => {
        observedTop.current = top;
        pendingTravel.current = 0;
        notify(top, scrolling);
      });
    },
    [paneId],
  );
  const scrollToFn = useCallback<typeof elementScroll>(
    (offset, options, instance) => {
      const scroller = scrollRef.current;
      if (scroller) markThreadScrollWrite(scroller);
      // A page can arrive after the browser moved but before its scroll event.
      // Carry just that unreported motion through the prepend and its measurement
      // corrections until the next native read. Explicit navigation owns its target.
      if (pinned || options.behavior) {
        observedTop.current = null;
        pendingTravel.current = 0;
      } else if (scroller && previousFirstKey.current !== firstKey && observedTop.current !== null) {
        pendingTravel.current = Math.max(0, scroller.scrollTop) - Math.max(0, observedTop.current);
        observedTop.current = null;
      } else if (options.adjustments) {
        // A correction is already reflected in the virtual offset before its scroll event.
        observedTop.current = null;
      }
      elementScroll(offset + pendingTravel.current, options, instance);
      if (scroller && pinned) rememberVirtualCorrection(scroller);
    },
    [firstKey, pinned, scrollRef],
  );
  const pendingTail = useRef<{ node: Element; timer: ReturnType<typeof setTimeout> } | null>(null);
  const cancelTail = useCallback(() => {
    if (pendingTail.current) clearTimeout(pendingTail.current.timer);
    pendingTail.current = null;
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: queued measurements belong to one visible conversation.
  useLayoutEffect(() => cancelTail, [cancelTail, tabHidden, actions.agent.id]);
  const measureRowElement = useCallback(
    (
      el: Element,
      entry: ResizeObserverEntry | undefined,
      instance: {
        indexFromElement: (node: Element) => number;
        resizeItem: (index: number, height: number) => void;
        options: {
          getItemKey: (idx: number) => string | number | bigint;
          estimateSize: (idx: number) => number;
        };
        itemSizeCache: Map<string | number | bigint, number>;
      },
    ) => {
      // A subsequent measurement (including a reversal) supersedes the queued one.
      if (entry && pendingTail.current?.node === el) cancelTail();
      const zoom = cssZoomRef.current || 1;
      let rawHeight: number;
      if (entry?.borderBoxSize?.[0]) {
        rawHeight = entry.borderBoxSize[0].blockSize;
      } else {
        if (!entry) {
          const idx = instance.indexFromElement(el);
          const key = instance.options.getItemKey(idx);
          const cached = instance.itemSizeCache.get(key);
          if (cached !== undefined) return cached;
          // During a split, React attaches each row between Markdown DOM
          // writes. Wait for the observer's batch at the final pane width
          // instead of forcing a full layout for every row in the commit.
          if (typeof ResizeObserver !== "undefined") return instance.options.estimateSize(idx);
        }
        const rectH = el.getBoundingClientRect().height / zoom;
        rawHeight = rectH > 0 ? rectH : (el as HTMLElement).offsetHeight;
      }
      if (rawHeight <= 0) {
        // Never collapse cached/estimated row sizes to 0px during keep-alive `display:none` hides or unlaid-out synthetic DOMs.
        const idx = instance.indexFromElement(el);
        const key = instance.options.getItemKey(idx);
        return instance.itemSizeCache.get(key) ?? instance.options.estimateSize(idx);
      }
      // Preserve fractional line heights so the spacer matches the rows it replaces as the window moves.
      const unitKey = (el as HTMLElement).dataset?.unitKey;
      if (unitKey) {
        // TanStack can rebuild estimates between rows of one ResizeObserver delivery.
        // Publishing a height before resizeItem compares it with the old estimate
        // would erase that row's scroll correction. Keep the whole batch consistent.
        const key = threadHeightCacheKey(agentIdRef.current, widthBucketRef.current, unitKey);
        // The final open group is in normal flow. The column observer follows
        // its exact height every frame. Avoid committing a second React layout
        // for every fractional pixel of the entrance animation.
        const prior = instance.itemSizeCache.get(unitKey);
        if (
          entry &&
          prior !== undefined &&
          rawHeight > prior &&
          rawHeight - prior < TOOL_MEASUREMENT_STEP_PX &&
          el.firstElementChild?.matches(".turn-group[data-active][data-open]") &&
          el.nextElementSibling?.firstElementChild?.classList.contains("live") &&
          el.nextElementSibling === listRef.current?.lastElementChild &&
          scrollRef.current?.dataset.pin === "latest" &&
          !isKeyboardAnimating()
        ) {
          const timer = setTimeout(() => {
            pendingTail.current = null;
            if (!el.isConnected || el.parentElement !== listRef.current) return;
            const index = instance.indexFromElement(el);
            if (
              index < 0 ||
              instance.options.getItemKey(index) !== unitKey ||
              instance.itemSizeCache.get(unitKey) !== prior
            )
              return;
            instance.resizeItem(index, rawHeight);
            setCachedUnitHeight(key, rawHeight);
          }, TOOL_MEASUREMENT_IDLE_MS);
          cancelTail();
          pendingTail.current = { node: el, timer };
          return prior;
        }
        queueMicrotask(() => setCachedUnitHeight(key, rawHeight));
      }
      return rawHeight;
    },
    [cancelTail, scrollRef],
  );

  // When entering a pinned conversation at scrollTop=0, seed both virtualizer initialOffset AND the DOM
  // scrollTop BEFORE useVirtualizer's mount layout effect runs observeElementOffset (which otherwise reads
  // scrollTop=0 and unmounts the tail rows for a frame!).
  const tailSeededAgentRef = useRef<string | null>(null);
  const computeEstimatedTailOffset = useCallback(() => {
    if (!initialPinned || units.length === 0) return 0;
    const el = mountedScrollEl ?? scrollRef.current;
    const viewportH = el && el.clientHeight > 0 ? el.clientHeight : initialRect.height;
    let total = 0;
    for (let i = 0; i < units.length; i++) {
      total += estimateUnit(i);
    }
    return Math.max(0, total - viewportH);
  }, [estimateUnit, initialPinned, initialRect.height, mountedScrollEl, scrollRef, units.length]);

  useLayoutEffect(() => {
    const scroller = mountedScrollEl ?? scrollRef.current;
    if (!scroller || tabHidden || !initialPinned || units.length === 0) return;
    if (tailSeededAgentRef.current === actions.agent.id) return;
    tailSeededAgentRef.current = actions.agent.id;
    if (scroller.scrollTop > 0) return;
    const target = computeEstimatedTailOffset();
    if (target > 0) {
      markThreadScrollWrite(scroller);
      scroller.scrollTop = target;
    }
  }, [
    actions.agent.id,
    computeEstimatedTailOffset,
    initialPinned,
    mountedScrollEl,
    scrollRef,
    tabHidden,
    units.length,
  ]);

  const computeInitialOffset = useCallback(() => {
    const el = mountedScrollEl ?? scrollRef.current;
    const currentTop = el?.scrollTop ?? 0;
    if (currentTop > 0) return currentTop;
    if (initialPinned) return computeEstimatedTailOffset();
    // A tab evicted from the keep-alive pool has no mounted rows. Start
    // around the saved message so the first layout can anchor its real DOM
    // position, even when the pane width or loaded history has changed.
    const saved = readScrollMemory(agentIdRef.current, paneId);
    if (!saved || saved.pinned) return 0;
    const anchor = saved.anchor;
    if (anchor) {
      const index = units.findIndex((unit) => unitContainsId(unit, anchor.entryId));
      if (index >= 0) {
        let top = 0;
        for (let i = 0; i < index; i++) top += estimateUnit(i);
        return Math.max(0, top - (el ? threadReadingInset(el) : 0) - Math.max(anchor.offset, 1 - estimateUnit(index)));
      }
    }
    return saved.scrollTop;
  }, [computeEstimatedTailOffset, estimateUnit, initialPinned, mountedScrollEl, paneId, scrollRef, units]);

  // Retain the mounted rows only while they cover the viewport. A stale
  // minimum height would hide a shrinking fold from the column observer,
  // leaving the virtualizer to move the reader on the next measurement.
  const [fold, setFold] = useState<{ firstKey: string | undefined; indexes: number[] } | null>(null);
  // A prepend changes the meaning of every captured index.
  const foldWindow = fold?.firstKey === firstKey ? fold?.indexes : undefined;
  useEffect(() => {
    if (!fold) return;
    return afterThreadDisclosure(() => setFold(null));
  }, [fold]);
  const extractRange = useCallback<typeof defaultRangeExtractor>(
    (range) => {
      const first = foldWindow?.[0];
      const last = foldWindow?.at(-1);
      if (
        foldWindow &&
        first !== undefined &&
        last !== undefined &&
        last < range.count &&
        (hasReadingFold(scrollRef.current) ||
          (range.endIndex <= last && range.startIndex >= first && range.startIndex - first <= range.overscan * 2))
      )
        return foldWindow;
      return defaultRangeExtractor(range);
    },
    [foldWindow, scrollRef],
  );
  const virtualizer = useVirtualizer({
    count: units.length,
    // Detach observers while hidden. Disabling the virtualizer also discards
    // its measured heights and offset, making a warm return estimate them again.
    getScrollElement: () => (tabHidden ? null : (mountedScrollEl ?? scrollRef.current)),
    estimateSize: estimateUnit,
    measureElement: measureRowElement,
    getItemKey,
    overscan: 6,
    rangeExtractor: extractRange,
    // Rows are in normal flow. While reading, compensate new overscan rows
    // and late resizes above the reader in the same paint as their layout.
    // Measure incoming overscan before a fold releases its height guard.
    // A stale estimate here can otherwise restore several screens of space.
    useAnimationFrameWithResizeObserver: pinned && !foldWindow,
    scrollMargin,
    initialRect,
    initialOffset: computeInitialOffset,
    // Anchor visible rows synchronously across older-turn prepends while reading (`!pinned`);
    // while pinned to latest, switch to `"start"` so appends, sends, and turn folds never trigger
    // a competing top-row anchor yank against `useThreadScroll`.
    anchorTo: pinned ? "start" : "end",
    scrollEndThreshold: -1,
    observeElementOffset: observeOffset,
    scrollToFn,
  });
  useLayoutEffect(() => {
    previousFirstKey.current = firstKey;
  }, [firstKey]);

  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, delta, instance) => {
    const scroller = scrollRef.current;
    if (!scroller || tabHidden || scroller.clientHeight <= 0) return false;
    if (scroller.dataset.restoringAnchor === "true" || hasReadingFold(scroller) || isKeyboardAnimating()) return false;
    // While following, the browser already clamps to a shrinking bottom.
    // A delayed negative correction would apply the shrink a second time,
    // sometimes against a stale minimum height, then glide back down.
    if (pinned && delta < 0) return false;
    const scrollOffset = instance.scrollOffset ?? 0;
    // TanStack records the measurement immediately after this predicate runs.
    const isFirstMeasure = !instance.itemSizeCache.has(item.key);
    // Compensate rows strictly above the viewport (and unmeasured rows starting above the top edge)
    // synchronously BEFORE paint even while `data-pin="latest"`, so off-screen overscan measurement
    // drift never shoves middle-of-screen content down into a multi-frame chase. Already-measured rows
    // inside or spanning the viewport still return false so `useThreadScroll` owns live tail growth.
    const shouldAdjust = isFirstMeasure ? item.start < scrollOffset : item.end <= scrollOffset + 1;
    if (shouldAdjust) {
      markThreadScrollWrite(scroller);
    }
    return shouldAdjust;
  };

  useImperativeHandle(
    ref,
    () => ({
      offsetForAnchor(anchor): number | undefined {
        const scroller = scrollRef.current;
        if (!scroller) return undefined;
        const mounted = mountedEntryOffset(scroller, anchor);
        if (mounted !== undefined) return mounted;
        const index = units.findIndex((unit) => unitContainsId(unit, anchor.entryId));
        if (index < 0) return undefined;
        const offset = virtualizer.getOffsetForIndex(index, "start")?.[0];
        return offset === undefined ? undefined : offset - threadReadingInset(scroller) - anchor.offset;
      },
      scrollToEntry(entryId: string, opts?: ThreadEntryScrollOptions): boolean {
        const unitIndex = units.findIndex((u) => unitContainsId(u, entryId));
        if (unitIndex < 0) return false;
        if (refineRafRef.current !== null && typeof cancelAnimationFrame === "function") {
          cancelAnimationFrame(refineRafRef.current);
          refineRafRef.current = null;
        }
        const selector = `[data-find-entry="${escapeFindAttr(entryId)}"]`;
        // Measuring a newly exposed row above a jump writes scrollTop, which
        // cancels native smooth scrolling. Include the destination's leading
        // overscan even if the target itself is already on screen.
        const mounted =
          opts?.align === "start" && !opts.instant && scrollRef.current?.querySelector<HTMLElement>(selector);
        // The prompt's scroll margin exposes the preceding row as well.
        const first = Math.max(0, unitIndex - 1 - virtualizer.options.overscan);
        if (mounted && units.slice(first, unitIndex + 1).every((unit) => virtualizer.itemSizeCache.has(unit.key))) {
          virtualizer.cancelScroll();
          scrollDomTargetIntoView(mounted, opts);
          return true;
        }
        virtualizer.scrollToIndex(unitIndex, { align: opts?.align ?? "center" });
        const refine = (remainingAttempts: number, measured = false) => {
          refineRafRef.current = null;
          const scroller = scrollRef.current;
          if (!scroller) return;
          const targetEl = scroller.querySelector<HTMLElement>(selector);
          if (targetEl) {
            // The mounted text can now take over from the estimated virtual row.
            virtualizer.cancelScroll();
            // ResizeObserver corrects the estimated offset after this frame.
            // Apply the header inset once those writes have settled.
            if (opts?.align === "start" && !measured && typeof requestAnimationFrame === "function") {
              refineRafRef.current = requestAnimationFrame(() => refine(remainingAttempts, true));
              return;
            }
            scrollDomTargetIntoView(targetEl, opts?.align === "start" ? { ...opts, instant: true } : opts);
            return;
          }
          if (remainingAttempts > 0 && typeof requestAnimationFrame === "function") {
            refineRafRef.current = requestAnimationFrame(() => refine(remainingAttempts - 1));
          }
        };
        if (typeof requestAnimationFrame === "function") {
          refineRafRef.current = requestAnimationFrame(() => refine(1));
        } else {
          refine(0);
        }
        return true;
      },
    }),
    [scrollRef, units, virtualizer],
  );

  const liveItems = virtualizer.getVirtualItems();
  const liveTotalSize = virtualizer.getTotalSize();
  // Detaching the scroller loses the space below the list. Its temporary
  // clamped range mounts extra Markdown rows on hide and drops them on reveal.
  // Preserve the measured tail until reattachment, unless the history changed.
  const previous = lastWindow.current;
  let windowRows: VirtualThreadWindow;
  if (
    previous &&
    !virtualizer.scrollElement &&
    previous.items.at(-1)?.index === units.length - 1 &&
    previous.items.every((item) => units[item.index]?.key === item.key)
  ) {
    windowRows = previous;
  } else if (liveItems.length) {
    // Keep the virtualizer's stable index array across measurement updates.
    windowRows = { items: liveItems, indexes: virtualizer.getVirtualIndexes(), height: liveTotalSize };
    if (!tabHidden) lastWindow.current = windowRows;
  } else {
    const items = previous?.items.filter((item) => item.index < units.length) ?? [];
    windowRows = {
      items,
      indexes: items.map((item) => item.index),
      height: Math.max(liveTotalSize, previous?.height ?? 0),
    };
  }
  const { items: vItems, indexes, height: totalHeight } = windowRows;
  // Releasing the old minimum in a synchronous row correction would resize
  // the observed parent column inside ResizeObserver delivery. Defer only
  // this floor, never the row offsets or the reader's scroll adjustment.
  const readingFloor = useDeferredValue(pinned ? null : totalHeight);
  const minHeight = pinned ? totalHeight : (readingFloor ?? totalHeight);

  // WebKit can clamp scrollTop as rows leave the DOM, before their replacement
  // padding lands. Keep the virtual extent on the persistent list throughout
  // the swap. A minimum still lets streaming rows grow before measurement.
  const first = vItems[0];
  const last = vItems.at(-1);
  const tail = units.at(-1);
  const alignTail = (pinned || !!meta.activeFindEntryId) && last?.index === units.length - 1;
  const before = first ? first.start - scrollMargin : 0;
  const after = last ? Math.max(0, totalHeight - (last.end - scrollMargin)) : totalHeight;
  // The final reply replaces the live row before the group finishes
  // shrinking. Its previous virtual height can lag the visible track by
  // hundreds of pixels. Release the floor before that first paint too.
  useLayoutEffect(() => {
    if (tail && !fold && !tabHidden && listRef.current?.getElementsByClassName("proc-auto-closing").length) {
      setFold({ firstKey, indexes: indexes.slice() });
    }
  }, [firstKey, fold, indexes, tabHidden, tail]);
  // Only the outer spacer needs the changing heights, except for iOS holds.
  const firstMargin = Math.min(0, before);
  const measureElement = virtualizer.measureElement;
  const rows = useMemo(() => {
    const tailRevealStart = Math.max(0, units.length - 4);
    return indexes.map((index, position) => {
      const unit = units[index];
      if (!unit) return null;
      const prevUnit = index > 0 ? units[index - 1] : undefined;
      const prevHasProseFoot =
        prevUnit?.kind === "single" && prevUnit.entry.k === "prose" && Boolean(prevUnit.entry.foot);
      const isPrepended = unitIsPrepended(unit, prependedIds);
      const tailSlot = revealTail && index >= tailRevealStart ? String(index - tailRevealStart) : undefined;
      return (
        <div
          key={unit.key}
          className="thread-vrow"
          data-index={index}
          data-unit-key={unit.key}
          data-vrow-first={index === 0 ? "true" : undefined}
          data-after-prose-foot={prevHasProseFoot ? "true" : undefined}
          data-prepended={isPrepended ? "true" : undefined}
          data-tail-reveal={tailSlot}
          ref={measureElement}
          // A held prepend correction on iOS can make the first offset negative.
          style={position === 0 && firstMargin < 0 ? { marginTop: firstMargin } : undefined}
        >
          <ThreadUnitContent
            unit={unit}
            actions={actions}
            meta={meta}
            freshIds={freshIds}
            turnsWithProseFoot={turnsWithProseFoot}
          />
        </div>
      );
    });
  }, [
    indexes,
    units,
    prependedIds,
    revealTail,
    measureElement,
    firstMargin,
    actions,
    meta,
    freshIds,
    turnsWithProseFoot,
  ]);
  return (
    <div
      ref={listRef}
      className="thread-vlist"
      onClickCapture={(event) => {
        if (event.target instanceof Element && event.target.closest(THREAD_DISCLOSURE_SELECTOR)) {
          setFold({ firstKey, indexes: indexes.slice() });
        }
      }}
      style={{
        // A mounted tail supplies its exact bottom. During a jump the old
        // page's deferred floor would make a short last turn look scrollable,
        // then clamp it after alignment and leave follow mode detached.
        minHeight: alignTail || indexes === foldWindow ? undefined : minHeight,
        paddingTop: Math.max(0, before),
        paddingBottom: after,
      }}
    >
      {rows}
    </div>
  );
});

const NO_ARRIVALS = new Set<string>();
const NO_PROSE_FEET = new Set<string>();

/** Render one saved turn in normal flow, without live scrolling, arrival or voice preload effects. */
export const ThreadSnapshotTurn = memo(function ThreadSnapshotTurn({
  hostScopeId,
  entries,
  actions,
  meta,
}: {
  entries: Entry[];
  actions: ThreadActions;
  meta: ThreadMeta;
  hostScopeId?: string | undefined;
}) {
  const snapshot = useMemo(() => ({ hostScopeId }), [hostScopeId]);
  const ref = useRef(entries);
  useLayoutEffect(() => {
    ref.current = entries;
  }, [entries]);
  return (
    <SnapshotContext.Provider value={snapshot}>
      <ThreadEntriesContext.Provider value={ref}>
        {entries.map((entry) => renderEntry(entry, actions, meta, NO_ARRIVALS, NO_PROSE_FEET))}
      </ThreadEntriesContext.Provider>
    </SnapshotContext.Provider>
  );
});

export interface ThreadViewProps {
  entries: Entry[];
  actions: ThreadActions;
  meta: ThreadMeta;
  freshIds: Set<string>;
  prependedIds?: ReadonlySet<string> | undefined;
  initialPinned?: boolean | undefined;
  pinned?: boolean | undefined;
  hasMore?: boolean | undefined;
  hasNewer?: boolean | undefined;
  revealTail?: boolean | undefined;
  scrollRef?: RefObject<HTMLDivElement | null>;
}

export type ThreadFootState = {
  entries: readonly Entry[];
  footTurns: ReadonlySet<string>;
  footTurnCounts: ReadonlyMap<string, number>;
  proseCount: number;
};

export function updateThreadFootState(entries: readonly Entry[], previous: ThreadFootState): ThreadFootState {
  if (previous.entries === entries) return previous;
  const startedAt = workbenchPerfStart();

  const changedAt = firstChangedEntry(previous.entries, entries);

  if (changedAt === previous.entries.length && changedAt === entries.length) {
    workbenchPerfEnd("threadFoot", startedAt, { count: entries.length, changed: 0 });
    return {
      entries,
      footTurns: previous.footTurns,
      footTurnCounts: previous.footTurnCounts,
      proseCount: previous.proseCount,
    };
  }

  let proseChanged = false;
  for (let i = changedAt; i < previous.entries.length; i++) {
    if (previous.entries[i]?.k === "prose") {
      proseChanged = true;
      break;
    }
  }
  if (!proseChanged) {
    for (let i = changedAt; i < entries.length; i++) {
      if (entries[i]?.k === "prose") {
        proseChanged = true;
        break;
      }
    }
  }
  if (!proseChanged) {
    workbenchPerfEnd("threadFoot", startedAt, { count: entries.length, changed: 0 });
    return {
      entries,
      footTurns: previous.footTurns,
      footTurnCounts: previous.footTurnCounts,
      proseCount: previous.proseCount,
    };
  }

  const footTurns = new Set(previous.footTurns);
  const footTurnCounts = new Map(previous.footTurnCounts);
  let proseCount = previous.proseCount;
  for (let i = changedAt; i < previous.entries.length; i++) {
    const entry = previous.entries[i];
    if (entry?.k !== "prose") continue;
    proseCount--;
    if (entry.foot) {
      const nextCount = (footTurnCounts.get(entry.item.turnId) ?? 1) - 1;
      if (nextCount > 0) footTurnCounts.set(entry.item.turnId, nextCount);
      else {
        footTurnCounts.delete(entry.item.turnId);
        footTurns.delete(entry.item.turnId);
      }
    }
  }
  for (let i = changedAt; i < entries.length; i++) {
    const entry = entries[i];
    if (entry?.k !== "prose") continue;
    proseCount++;
    if (entry.foot) {
      footTurnCounts.set(entry.item.turnId, (footTurnCounts.get(entry.item.turnId) ?? 0) + 1);
      footTurns.add(entry.item.turnId);
    }
  }
  workbenchPerfEnd("threadFoot", startedAt, {
    count: entries.length,
    changed: Math.max(0, entries.length - changedAt),
  });
  return { entries, footTurns, footTurnCounts, proseCount };
}

/** Renders entries, stacking adjacent think/tools rows as one connected activity timeline. */
function VoiceConfigPrimer({ hasProse }: { hasProse: boolean }) {
  const { host } = useShell();
  const hidden = useStreamHidden(hasProse);
  useEffect(() => {
    if (!hidden && hasProse) void primeVoiceConfig(host?.client);
  }, [hasProse, hidden, host?.client]);
  return null;
}

export const ThreadView = memo(
  forwardRef<ThreadViewHandle, ThreadViewProps>(function ThreadView(
    {
      entries,
      actions,
      meta,
      freshIds,
      prependedIds,
      initialPinned = false,
      pinned = initialPinned,
      hasMore = false,
      hasNewer = false,
      revealTail = false,
      scrollRef,
    },
    ref,
  ) {
    const previousUnitsRef = useRef<ThreadUnitState>({ entries: [], units: [], renderWeight: 0 });
    const unitState = useMemo(() => {
      const next = groupThreadEntries(entries, previousUnitsRef.current);
      previousUnitsRef.current = next;
      return next;
    }, [entries]);
    const units = unitState.units;
    const renderWeight = unitState.renderWeight;
    const threadEntries = useRef(entries);
    useLayoutEffect(() => {
      threadEntries.current = entries;
    }, [entries]);
    const threadFootStateRef = useRef<ThreadFootState>({
      entries: [],
      footTurns: new Set(),
      footTurnCounts: new Map(),
      proseCount: 0,
    });
    const threadFootState = useMemo(() => {
      const next = updateThreadFootState(entries, threadFootStateRef.current);
      threadFootStateRef.current = next;
      return next;
    }, [entries]);
    const turnsWithProseFoot = threadFootState.footTurns;
    const hasProse = threadFootState.proseCount > 0;
    const agentId = actions.agent.id;
    const virtualHandleRef = useRef<ThreadViewHandle | null>(null);
    const nonVirtualRafRef = useRef<number | null>(null);

    useEffect(
      () => () => {
        if (nonVirtualRafRef.current !== null && typeof cancelAnimationFrame === "function") {
          cancelAnimationFrame(nonVirtualRafRef.current);
          nonVirtualRafRef.current = null;
        }
      },
      [],
    );
    const tabHidden = useTabHidden();
    useEffect(() => {
      if (tabHidden && isWorkbenchPerformanceFlagEnabled("inactivePaneDerivedWork")) return;
      return startWorkbenchFrameSampler();
    }, [tabHidden]);

    // Once enabled, keep positional measurements through paging, finding, and live turn folds.
    // A cached tail can arrive before its paging cursors. Start measuring
    // as soon as either cursor appears so the virtualizer already knows
    // the visible rows when the first page is prepended.
    const modeRef = useRef<{ agentId: string; initialized: boolean; virtualized: boolean }>({
      agentId,
      initialized: false,
      virtualized: false,
    });
    if (modeRef.current.agentId !== agentId) {
      modeRef.current = { agentId, initialized: false, virtualized: false };
    }
    const firstForAgent = !modeRef.current.initialized && units.length > 0;
    if (units.length > 0) {
      modeRef.current.initialized = true;
    }
    if (!scrollRef) {
      modeRef.current.virtualized = false;
    } else if (
      hasMore ||
      hasNewer ||
      renderWeight >= VIRTUALIZE_FORCE_THRESHOLD ||
      (firstForAgent && renderWeight >= VIRTUALIZE_ENTER_THRESHOLD)
    ) {
      modeRef.current.virtualized = true;
    }

    const isVirtualized = Boolean(scrollRef && modeRef.current.virtualized);

    useImperativeHandle(
      ref,
      () => ({
        offsetForAnchor(anchor): number | undefined {
          if (isVirtualized) return virtualHandleRef.current?.offsetForAnchor(anchor);
          const scroller = scrollRef?.current;
          return scroller ? mountedEntryOffset(scroller, anchor) : undefined;
        },
        scrollToEntry(entryId: string, opts?: ThreadEntryScrollOptions): boolean {
          if (isVirtualized && virtualHandleRef.current) {
            return virtualHandleRef.current.scrollToEntry(entryId, opts);
          }
          if (nonVirtualRafRef.current !== null && typeof cancelAnimationFrame === "function") {
            cancelAnimationFrame(nonVirtualRafRef.current);
            nonVirtualRafRef.current = null;
          }
          const selector = `[data-find-entry="${escapeFindAttr(entryId)}"]`;
          const root = scrollRef?.current ?? (typeof document !== "undefined" ? document : null);
          const targetEl = root?.querySelector<HTMLElement>(selector) ?? null;
          if (targetEl) {
            scrollDomTargetIntoView(targetEl, opts);
            return true;
          }
          const existsInUnits = units.some((u) => unitContainsId(u, entryId));
          if (!existsInUnits) return false;
          if (typeof requestAnimationFrame === "function") {
            nonVirtualRafRef.current = requestAnimationFrame(() => {
              nonVirtualRafRef.current = null;
              const retryRoot = scrollRef?.current ?? (typeof document !== "undefined" ? document : null);
              const el = retryRoot?.querySelector<HTMLElement>(selector);
              if (el) scrollDomTargetIntoView(el, opts);
            });
          }
          return true;
        },
      }),
      [isVirtualized, scrollRef, units],
    );

    return (
      <ThreadEntriesContext.Provider value={threadEntries}>
        <VoiceConfigPrimer hasProse={hasProse} />
        {scrollRef && (
          <CompletedWorkMotion
            scroller={scrollRef}
            agentId={agentId}
            entries={entries}
            freshIds={freshIds}
            hidden={tabHidden}
          />
        )}
        {scrollRef && isVirtualized ? (
          <VirtualizedThreadUnits
            ref={virtualHandleRef}
            units={units}
            scrollRef={scrollRef}
            actions={actions}
            meta={meta}
            freshIds={freshIds}
            prependedIds={prependedIds}
            initialPinned={initialPinned}
            pinned={pinned}
            revealTail={revealTail}
            turnsWithProseFoot={turnsWithProseFoot}
          />
        ) : (
          units.map((unit) => (
            <ThreadUnitContent
              key={unit.key}
              unit={unit}
              actions={actions}
              meta={meta}
              freshIds={freshIds}
              turnsWithProseFoot={turnsWithProseFoot}
            />
          ))
        )}
      </ThreadEntriesContext.Provider>
    );
  }),
);
