// Rich contextual Inspector & shared status helpers for the Orchestration / Delegation Graph:
// surfaces task brief, causal lineage navigation, inline CrossAgentQuestion replies,
// structured AgentReport findings/artifacts with workspace-aware jumps, and live actions.
import "./orchestration-cards.css";
import { type CrossAgentQuestion, contextRefToRamulusUri, shortenIdentifier, unscopeIdentifier } from "@ramulus/core";
import { useMemo, useState } from "react";
import { useConversation, useHostStore, useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { ExecLogo, Icon } from "../icons.tsx";
import { openRamulusUri } from "../model/ramulus-navigation.ts";
import { openPairRemoteHostDialog } from "../settings/host/HostConnections.tsx";
import { useShell } from "../shell/context.ts";
import { archetypeIcon, archetypeLabel, routingSourceLabel } from "./draft-orch-model.ts";
import { EntityIdChip, SessionIdBadge } from "./EntityIdChip.tsx";
import { formatCompactDuration } from "./labels.ts";
import type { DisplayGraphStatus, EnrichedGraph, EnrichedGraphNode } from "./model/delegation-graph.ts";
import { parsePathWithLocation } from "./rich/workspace-href.ts";
import { useNow } from "./use-now.ts";
import { useObserveAgent } from "./use-observed-agents.ts";

function withUniqueKeys<T>(items: readonly T[], baseKey: (item: T) => string): Array<{ key: string; value: T }> {
  const seen = new Map<string, number>();
  return items.map((value) => {
    const base = baseKey(value);
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    return { key: count === 1 ? base : `${base}#${count}`, value };
  });
}

export function graphStatusLabel(t: ReturnType<typeof useT>, status: DisplayGraphStatus): string {
  switch (status) {
    case "pending_deps":
      return t("orch.status.pending_deps");
    case "queued":
      return t("orch.status.queued");
    case "pending_gate":
      return t("orch.status.pending_gate");
    case "running":
      return t("orch.status.running");
    case "awaiting_approval":
      return t("orch.status.awaiting_approval");
    case "awaiting_question":
      return t("orch.status.awaiting_question");
    case "blocked":
      return t("orch.status.waiting");
    case "completed":
      return t("orch.status.completed");
    case "partial":
      return t("orch.report.partial");
    case "failed":
      return t("orch.status.failed");
    case "cancelled":
      return t("orch.status.cancelled");
    case "interrupted":
      return t("orch.status.interrupted");
    case "idle":
      return t("state.idle");
    default:
      return t("orch.status.unknown");
  }
}

/** Lightweight ticking clock for running nodes and static duration for settled nodes. */
export function GraphElapsed({
  startedAt,
  endedAt,
  fallbackMs,
  running,
}: {
  startedAt: number | null;
  endedAt: number | null;
  fallbackMs: number | null;
  running: boolean;
}) {
  const now = useNow(running && Boolean(startedAt));

  let secs: number | null = null;
  if (startedAt) {
    const refEnd = running ? now : endedAt;
    if (refEnd && refEnd > startedAt) {
      secs = Math.floor((refEnd - startedAt) / 1000);
    }
  }
  if (secs === null && fallbackMs !== null && fallbackMs >= 1000) {
    secs = Math.floor(fallbackMs / 1000);
  }
  if (secs === null || (!running && secs < 1)) return null;
  return <span className="graph-elapsed num">{formatCompactDuration(secs)}</span>;
}

export interface GraphInspectorActions {
  busyAction: string | null;
  live: boolean;
  onSelectNode: (id: string, panToNode?: boolean) => void;
  onOpenAgent: (agentId: string) => void;
  onOpenFile: (wsId: string, path: string, line?: number) => void;
  onOpenDiff: (wsId: string, path: string) => void;
  onCompareWorktree?: ((baseWsId: string, targetWsId: string) => void) | undefined;
  onOpenWorkspace?: ((wsId: string) => void) | undefined;
  onOpenLink?: ((url: string) => void) | undefined;
  onApproveGate: (assignmentId: string) => void;
  onReconcile: (assignmentId: string) => void;
  onRetry: (assignmentId: string) => void;
  onCancel: (assignmentId: string) => void;
  onReplyQuestion: (questionId: string, reply: string) => Promise<void>;
  onAnswerPermission?: ((agentId: string, requestId: string, optionId: string) => Promise<void>) | undefined;
  onReconnectPeer?: ((hostId: string) => Promise<void>) | undefined;
}

/** Action button cluster shared across Inspector modes and List cards. */
export function GraphNodeActions({
  item,
  rootWorkspaceId,
  actions,
  size = "xs",
}: {
  item: EnrichedGraphNode;
  rootWorkspaceId: string | null;
  actions: GraphInspectorActions;
  size?: "xs" | "sm";
}) {
  const t = useT();
  const { node, displayStatus, assignment } = item;
  const asgnId = node.assignmentId;
  const busy = actions.busyAction !== null;

  const canApprove = displayStatus === "pending_gate" && Boolean(asgnId);
  const canReconcile = (displayStatus === "unknown" || displayStatus === "partial") && Boolean(asgnId);
  const canRetry =
    Boolean(asgnId) &&
    (displayStatus === "failed" ||
      displayStatus === "cancelled" ||
      displayStatus === "unknown" ||
      displayStatus === "partial");
  const canCancel =
    Boolean(asgnId) &&
    (displayStatus === "running" ||
      displayStatus === "queued" ||
      displayStatus === "pending_deps" ||
      displayStatus === "pending_gate" ||
      displayStatus === "blocked" ||
      displayStatus === "awaiting_approval" ||
      displayStatus === "awaiting_question");
  const canCompareWt =
    node.scope === "sibling-worktree" &&
    Boolean(actions.onCompareWorktree) &&
    Boolean(rootWorkspaceId) &&
    Boolean(node.workspaceId) &&
    rootWorkspaceId !== node.workspaceId;

  const openIsPrimary =
    !canApprove && !canReconcile && (displayStatus === "awaiting_approval" || displayStatus === "awaiting_question");

  return (
    <div className="graph-act-row">
      {canApprove && asgnId ? (
        <button
          type="button"
          className={`btn ${size} primary`}
          disabled={busy || !actions.live}
          onClick={() => actions.onApproveGate(asgnId)}
        >
          {actions.busyAction === `approve:${asgnId}` ? <span className="spin" /> : <Icon name="check" cls="xs" />}
          <span>{t("orch.approveGate")}</span>
        </button>
      ) : null}

      {canReconcile && asgnId ? (
        <button
          type="button"
          className={`btn ${size} primary`}
          disabled={busy || !actions.live}
          onClick={() => actions.onReconcile(asgnId)}
        >
          {actions.busyAction === `reconcile:${asgnId}` ? <span className="spin" /> : <Icon name="reload" cls="xs" />}
          <span>{displayStatus === "partial" ? t("orch.reconcileConfirm") : t("orch.reconcileTask")}</span>
        </button>
      ) : null}

      {canRetry && asgnId ? (
        <button
          type="button"
          className={`btn ${size}${displayStatus === "failed" || displayStatus === "cancelled" ? " primary" : ""}`}
          disabled={busy || !actions.live}
          onClick={() => actions.onRetry(asgnId)}
        >
          {actions.busyAction === `retry:${asgnId}` ? <span className="spin" /> : <Icon name="reset" cls="xs" />}
          <span>{t("orch.retry")}</span>
        </button>
      ) : null}

      {canCompareWt && rootWorkspaceId ? (
        <button
          type="button"
          className={`btn ${size} ghost`}
          onClick={() => actions.onCompareWorktree?.(rootWorkspaceId, node.workspaceId)}
        >
          <Icon name="compare" cls="xs" />
          <span>{t("graph.inspector.compareWorktree")}</span>
        </button>
      ) : null}

      {canCancel && asgnId ? (
        <button
          type="button"
          className={`btn ${size} ghost orch-cancel-btn`}
          disabled={busy || !actions.live}
          onClick={() => actions.onCancel(asgnId)}
        >
          {actions.busyAction === `cancel:${asgnId}` ? <span className="spin" /> : <Icon name="stop" cls="xs" />}
          <span>{t("orch.cancelTask")}</span>
        </button>
      ) : null}

      {node.agentId ? (
        <button
          type="button"
          className={`btn ${size}${openIsPrimary ? " primary" : ""}`}
          onClick={() => {
            if (node.agentId) actions.onOpenAgent(node.agentId);
          }}
        >
          <span>{t("orch.openAgent")}</span>
          <Icon name="arrowR" cls="xs" />
        </button>
      ) : assignment?.status === "pending_deps" ? null : null}
    </div>
  );
}

function InlineQuestionBox({
  question,
  live,
  onReply,
}: {
  question: CrossAgentQuestion;
  live: boolean;
  onReply: (questionId: string, reply: string) => Promise<void>;
}) {
  const t = useT();
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);

  const submit = async (text: string) => {
    const clean = text.trim();
    if (!clean || sending || !live) return;
    setSending(true);
    try {
      await onReply(question.id, clean);
      setDraft("");
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="graph-ins-question">
      <div className="graph-ins-q-head">
        <Icon name="comment" cls="xs" />
        <span>{t("graph.inspector.openQuestion")}</span>
      </div>
      <p className="graph-ins-q-body">{question.question}</p>
      {question.options.length > 0 ? (
        <div className="graph-ins-q-opts">
          {question.options.map((opt) => (
            <button
              key={opt}
              type="button"
              className="btn xs"
              disabled={sending || !live}
              onClick={() => void submit(opt)}
            >
              {opt}
            </button>
          ))}
        </div>
      ) : null}
      <form
        className="graph-ins-q-form"
        onSubmit={(e) => {
          e.preventDefault();
          void submit(draft);
        }}
      >
        <input
          type="text"
          className="input graph-ins-q-input"
          placeholder={t("orch.replyPlaceholder")}
          value={draft}
          disabled={sending || !live}
          onChange={(e) => setDraft(e.target.value)}
        />
        <button type="submit" className="btn xs primary" disabled={sending || !live || !draft.trim()}>
          {sending ? <span className="spin" /> : <Icon name="reply" cls="xs" />}
          <span>{t("orch.replySend")}</span>
        </button>
      </form>
    </div>
  );
}

function GraphInlineApproval({
  agentId,
  blockerSummary,
  isCrossHost,
  live,
  onAnswerPermission,
}: {
  agentId: string;
  blockerSummary: string | null;
  isCrossHost: boolean;
  live: boolean;
  onAnswerPermission?: ((agentId: string, requestId: string, optionId: string) => Promise<void>) | undefined;
}) {
  const api = useShell();
  const host = useHostStore();
  const t = useT();
  const hasLocalAgent = useHostTree((s) => s.agents.some((a) => a.id === agentId));
  const unpairedRemote = isCrossHost && !hasLocalAgent;
  const conv = useConversation(unpairedRemote ? null : agentId);
  useObserveAgent(host, !unpairedRemote && conv ? agentId : null);
  const [busyOpt, setBusyOpt] = useState<string | null>(null);

  const pendingPerm = useMemo(() => {
    const items = conv?.items;
    if (!items?.length) return null;
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      if (it?.kind === "permission_request" && it.status === "pending") return it;
    }
    return null;
  }, [conv?.items]);

  if (unpairedRemote) {
    return (
      <div className="orch-inline-approval">
        <span className="orch-inline-approval-copy ell" title={blockerSummary || t("attn.approval")}>
          <Icon name="shield" cls="xs" />
          <span>{blockerSummary || t("attn.approval")}</span>
        </span>
        {api.platform.remoteHosts ? (
          <button type="button" className="btn xs primary" onClick={() => openPairRemoteHostDialog(api)}>
            <Icon name="server" cls="xs" />
            <span>{t("orch.crossHost.pairToApprove")}</span>
          </button>
        ) : null}
      </div>
    );
  }

  if (!pendingPerm || !onAnswerPermission) return null;
  const opts = pendingPerm.options.slice(0, 3);
  const titleText = pendingPerm.detail
    ? `${pendingPerm.title}: ${pendingPerm.detail}`
    : pendingPerm.title || blockerSummary || t("attn.approval");

  return (
    <div className="orch-inline-approval">
      <span className="orch-inline-approval-copy ell" title={titleText}>
        <Icon name="shield" cls="xs" />
        <span>{titleText}</span>
      </span>
      <span className="orch-inline-approval-btns">
        {opts.map((opt, idx) => (
          <button
            key={opt.id}
            type="button"
            className={`btn xs${opt.kind === "allow_once" || opt.kind === "allow_always" || idx === 0 ? " primary" : " ghost"}`}
            disabled={busyOpt !== null || !live}
            onClick={async () => {
              setBusyOpt(opt.id);
              try {
                await onAnswerPermission(agentId, pendingPerm.requestId, opt.id);
              } finally {
                setBusyOpt(null);
              }
            }}
          >
            {busyOpt === opt.id ? <span className="spin" /> : null}
            <span>{opt.label}</span>
          </button>
        ))}
      </span>
    </div>
  );
}

/** Rich body sections shared between floating Inspector, bottom drawer, and expandable Task List rows. */
export function GraphInspectorBody({
  item,
  graph,
  actions,
}: {
  item: EnrichedGraphNode;
  graph: EnrichedGraph;
  actions: GraphInspectorActions;
}) {
  const t = useT();
  const api = useShell();
  const { node, assignment, latestReport, openQuestions, reason, tone } = item;

  const parentNode = item.parentId ? graph.nodesById.get(item.parentId) : undefined;
  const depNodes = item.dependencyIds
    .map((id) => graph.nodesById.get(id))
    .filter((n): n is EnrichedGraphNode => Boolean(n));
  const childNodes = item.childIds
    .map((id) => graph.nodesById.get(id))
    .filter((n): n is EnrichedGraphNode => Boolean(n));
  const dependentNodes = item.dependentIds
    .map((id) => graph.nodesById.get(id))
    .filter((n): n is EnrichedGraphNode => Boolean(n));

  const hasRelations = Boolean(parentNode || depNodes.length || childNodes.length || dependentNodes.length);

  const gateText =
    node.gate === "human"
      ? t("graph.inspector.gateHuman")
      : node.gate === "coordinator"
        ? t("graph.inspector.gateCoordinator")
        : node.gate === "auto"
          ? t("graph.inspector.gateAuto")
          : null;

  const scopeText = node.scope ? t(`orch.scope.${node.scope}` as "orch.scope.same-workspace") : null;

  return (
    <div className="graph-ins-sections">
      {/* Offline or Blocker / Attention notice */}
      {node.offline || (reason && (tone === "att" || tone === "err")) ? (
        <div className={`graph-ins-callout is-${node.offline ? "att" : tone}`}>
          <Icon name={tone === "err" ? "info" : "shield"} cls="xs" />
          <span className="grow">{node.offline ? t("graph.offlineHost") : reason}</span>
          {node.offline && node.hostId && actions.onReconnectPeer ? (
            <button
              type="button"
              className="btn xs ghost"
              disabled={actions.busyAction === `peer:${node.hostId}`}
              onClick={() => void actions.onReconnectPeer?.(node.hostId)}
            >
              {actions.busyAction === `peer:${node.hostId}` ? (
                <span className="spin" />
              ) : (
                <Icon name="reload" cls="xs" />
              )}
              <span>{t("orch.crossHost.reconnectPeer")}</span>
            </button>
          ) : null}
        </div>
      ) : null}

      {/* Inline permission approval directly inside the Graph Inspector */}
      {node.agentId && item.displayStatus === "awaiting_approval" ? (
        <GraphInlineApproval
          agentId={node.agentId}
          blockerSummary={assignment?.blockerDetail?.summary ?? node.blockerDetail?.summary ?? reason ?? null}
          isCrossHost={node.scope === "cross-host"}
          live={actions.live}
          onAnswerPermission={actions.onAnswerPermission}
        />
      ) : null}

      {/* Open Cross-Agent Questions — answerable right from the Graph! */}
      {openQuestions.map((q) => (
        <InlineQuestionBox key={q.id} question={q} live={actions.live} onReply={actions.onReplyQuestion} />
      ))}

      {/* Causal Flow & Lineage Navigator */}
      {hasRelations ? (
        <section className="graph-ins-sec">
          <h4 className="graph-ins-label">{t("graph.inspector.relations")}</h4>
          <div className="graph-ins-rel-groups">
            {parentNode ? (
              <div className="graph-ins-rel-row">
                <span className="graph-ins-rel-k">{t("graph.inspector.delegatedBy")}</span>
                <button
                  type="button"
                  className="graph-rel-chip"
                  onClick={() => actions.onSelectNode(parentNode.id, true)}
                >
                  <span className={`graph-rel-dot is-${parentNode.tone}`} aria-hidden="true" />
                  <span className="ell">{parentNode.node.title}</span>
                </button>
              </div>
            ) : null}

            {depNodes.length > 0 ? (
              <div className="graph-ins-rel-row">
                <span className="graph-ins-rel-k">{t("graph.dependsOn")}</span>
                <div className="graph-ins-rel-list">
                  {depNodes.map((d) => (
                    <button
                      key={d.id}
                      type="button"
                      className="graph-rel-chip is-dep"
                      onClick={() => actions.onSelectNode(d.id, true)}
                    >
                      <span className={`graph-rel-dot is-${d.tone}`} aria-hidden="true" />
                      <span className="ell">{d.node.title}</span>
                    </button>
                  ))}
                </div>
              </div>
            ) : null}

            {dependentNodes.length > 0 ? (
              <div className="graph-ins-rel-row">
                <span className="graph-ins-rel-k">{t("graph.inspector.downstream")}</span>
                <div className="graph-ins-rel-list">
                  {dependentNodes.map((d) => (
                    <button
                      key={d.id}
                      type="button"
                      className="graph-rel-chip is-dep"
                      onClick={() => actions.onSelectNode(d.id, true)}
                    >
                      <span className={`graph-rel-dot is-${d.tone}`} aria-hidden="true" />
                      <span className="ell">{d.node.title}</span>
                    </button>
                  ))}
                </div>
              </div>
            ) : null}

            {childNodes.length > 0 ? (
              <div className="graph-ins-rel-row">
                <span className="graph-ins-rel-k">{t("graph.inspector.children")}</span>
                <div className="graph-ins-rel-list">
                  {childNodes.map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      className="graph-rel-chip"
                      onClick={() => actions.onSelectNode(c.id, true)}
                    >
                      <span className={`graph-rel-dot is-${c.tone}`} aria-hidden="true" />
                      <span className="ell">{c.node.title}</span>
                    </button>
                  ))}
                </div>
              </div>
            ) : null}
          </div>
        </section>
      ) : null}

      {/* Latest Structured Report */}
      {latestReport ? (
        <section className="graph-ins-sec">
          <div className="graph-ins-sec-head">
            <h4 className="graph-ins-label">{t("orch.report")}</h4>
            <span
              className={`orch-pill is-${latestReport.status === "done" ? "ok" : latestReport.status === "failed" ? "err" : "att"}`}
            >
              {t(`orch.report.${latestReport.status}` as "orch.report.done")}
            </span>
          </div>
          <p className="graph-ins-prose">{latestReport.summary}</p>
          {latestReport.findings.length > 0 ? (
            <ul className="graph-ins-findings">
              {withUniqueKeys(
                latestReport.findings,
                (f) => `${f.severity}:${f.title}:${f.location ?? ""}:${f.detail ?? ""}`,
              ).map(({ key: findingKey, value: f }) => (
                <li key={findingKey} className="graph-ins-finding">
                  <span className={`orch-sev is-${f.severity}`}>{f.severity}</span>
                  <div className="graph-ins-finding-copy">
                    <b>{f.title}</b>
                    {f.detail ? <span>{f.detail}</span> : null}
                    {f.location ? (
                      <button
                        type="button"
                        className="orch-loc mono"
                        onClick={() => {
                          if (!f.location) return;
                          const { path, location } = parsePathWithLocation(f.location);
                          actions.onOpenFile(node.workspaceId, path, location.line);
                        }}
                      >
                        {f.location}
                      </button>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          ) : null}
          {latestReport.artifacts.length > 0 ? (
            <div className="orch-artifacts">
              {withUniqueKeys(latestReport.artifacts, (art) => `${art.kind}:${art.ref}:${art.label}`).map(
                ({ key: artKey, value: art }) => (
                  <button
                    key={artKey}
                    type="button"
                    className="orch-artifact-pill"
                    onClick={() => {
                      if (art.kind === "file") {
                        const { path, location } = parsePathWithLocation(art.ref);
                        actions.onOpenFile(node.workspaceId, path, location.line);
                      } else if (art.kind === "diff") {
                        actions.onOpenDiff(node.workspaceId, art.ref);
                      } else if (art.kind === "branch") {
                        actions.onOpenWorkspace?.(art.ref);
                      } else if (art.kind === "link") {
                        actions.onOpenLink?.(art.ref);
                      }
                    }}
                  >
                    <Icon
                      name={
                        art.kind === "file"
                          ? "file"
                          : art.kind === "diff"
                            ? "commit"
                            : art.kind === "branch"
                              ? "branch"
                              : art.kind === "command"
                                ? "term"
                                : "link"
                      }
                      cls="xs"
                    />
                    <span>{art.label}</span>
                  </button>
                ),
              )}
            </div>
          ) : null}
          {latestReport.nextAction ? (
            <div className="orch-next">
              <Icon name="arrowR" cls="xs" />
              <span>
                <b>{t("orch.nextActionLabel")}</b>
                {latestReport.nextAction}
              </span>
            </div>
          ) : null}
        </section>
      ) : null}

      {/* Task Objective, Acceptance Criteria & Context Refs */}
      {assignment ? (
        <section className="graph-ins-sec">
          <h4 className="graph-ins-label">{t("graph.inspector.objective")}</h4>
          <p className="graph-ins-prose">{assignment.context.objective}</p>
          {assignment.context.acceptanceCriteria.length > 0 ? (
            <div className="graph-ins-sub">
              <span className="graph-ins-sub-k">{t("graph.inspector.criteria")}</span>
              <ul className="graph-ins-bullets">
                {withUniqueKeys(assignment.context.acceptanceCriteria, (c) => c).map(
                  ({ key: criteriaKey, value: c }) => (
                    <li key={criteriaKey}>
                      <Icon name="check" cls="xs" />
                      <span>{c}</span>
                    </li>
                  ),
                )}
              </ul>
            </div>
          ) : null}
          {assignment.context.constraints.length > 0 ? (
            <div className="graph-ins-sub">
              <span className="graph-ins-sub-k">{t("graph.inspector.constraints")}</span>
              <div className="graph-ins-chips">
                {withUniqueKeys(assignment.context.constraints, (c) => c).map(({ key: constraintKey, value: c }) => (
                  <span key={constraintKey} className="orch-chip">
                    {c}
                  </span>
                ))}
              </div>
            </div>
          ) : null}
          {(assignment.context.refs ?? []).length > 0 ? (
            <div className="graph-ins-sub">
              <span className="graph-ins-sub-k">{t("graph.inspector.refs")}</span>
              <div className="graph-ins-chips">
                {withUniqueKeys(assignment.context.refs, (ref) => JSON.stringify(ref)).map(
                  ({ key: refKey, value: ref }) => {
                    if (ref.kind === "file") {
                      return (
                        <button
                          key={refKey}
                          type="button"
                          className="orch-chip is-btn mono"
                          onClick={() => actions.onOpenFile(ref.workspaceId, ref.path, ref.lines?.[0])}
                        >
                          <Icon name="file" cls="xs" />
                          <span>{ref.path}</span>
                        </button>
                      );
                    }
                    const uri = contextRefToRamulusUri(ref);
                    const label =
                      ref.kind === "artifact"
                        ? ref.label
                        : ref.kind === "agent"
                          ? shortenIdentifier(unscopeIdentifier(ref.agentRef.agentId), 14)
                          : ref.kind === "report"
                            ? shortenIdentifier(unscopeIdentifier(ref.reportId), 14)
                            : ref.kind === "spec"
                              ? ref.relPath
                              : ref.kind === "diff"
                                ? (ref.paths?.[0] ?? "diff")
                                : ref.kind === "terminal"
                                  ? (ref.name ?? shortenIdentifier(unscopeIdentifier(ref.terminalId), 14))
                                  : ref.kind === "browser"
                                    ? (ref.name ?? shortenIdentifier(unscopeIdentifier(ref.sessionId), 14))
                                    : ref.kind === "computer"
                                      ? (ref.targetLabel ?? shortenIdentifier(unscopeIdentifier(ref.sessionId), 14))
                                      : shortenIdentifier(ref.rev, 10);
                    const icon =
                      ref.kind === "agent"
                        ? "agent"
                        : ref.kind === "report"
                          ? "report"
                          : ref.kind === "spec"
                            ? "spec"
                            : ref.kind === "diff"
                              ? "diff"
                              : ref.kind === "artifact"
                                ? "artifact"
                                : ref.kind === "terminal"
                                  ? "terminal"
                                  : ref.kind === "browser"
                                    ? "browser"
                                    : ref.kind === "computer"
                                      ? "computer"
                                      : "worktree";
                    return (
                      <EntityIdChip
                        key={refKey}
                        icon={icon}
                        label={label}
                        rawId={uri ?? label}
                        copyable={!uri}
                        onClick={uri ? () => openRamulusUri(api, uri) : undefined}
                      />
                    );
                  },
                )}
              </div>
            </div>
          ) : null}
        </section>
      ) : null}

      {/* Execution Environment Facts */}
      <section className="graph-ins-sec">
        <h4 className="graph-ins-label">{t("graph.inspector.execution")}</h4>
        <dl className="graph-ins-facts">
          {node.profile ? (
            <>
              <dt>{t("right.profile")}</dt>
              <dd className="mono">{node.profile}</dd>
            </>
          ) : null}
          {item.archetype ? (
            <>
              <dt>{t("graph.inspector.archetype")}</dt>
              <dd>
                <span className="orch-arch-badge" data-archetype={item.archetype}>
                  <Icon name={archetypeIcon(item.archetype)} cls="xs" />
                  <span>{archetypeLabel(t, item.archetype)}</span>
                </span>
              </dd>
            </>
          ) : null}
          {item.routingSource ? (
            <>
              <dt>{t("graph.inspector.routingSource")}</dt>
              <dd>{routingSourceLabel(t, item.routingSource)}</dd>
            </>
          ) : null}
          {item.routingReason ? (
            <>
              <dt>{t("graph.inspector.routingReason")}</dt>
              <dd>{item.routingReason}</dd>
            </>
          ) : null}
          {item.heterogeneousWith ? (
            <>
              <dt>{t("graph.inspector.heterogeneousWith")}</dt>
              <dd>
                <span className="orch-pill is-ok">
                  <Icon name="shield" cls="xs" />
                  <span>{t("orch.card.heterogeneous", { role: item.heterogeneousWith })}</span>
                </span>
              </dd>
            </>
          ) : null}
          {item.degradedReason ? (
            <>
              <dt>{t("graph.inspector.degradedReason")}</dt>
              <dd>
                <span className="orch-pill is-warn">
                  <Icon name="info" cls="xs" />
                  <span>{item.degradedReason}</span>
                </span>
              </dd>
            </>
          ) : null}
          {assignment?.model || item.agent?.model ? (
            <>
              <dt>{t("graph.inspector.model")}</dt>
              <dd className="mono">
                {assignment?.model ?? item.agent?.model}
                {assignment?.effort || item.agent?.effort ? ` · ${assignment?.effort ?? item.agent?.effort}` : ""}
              </dd>
            </>
          ) : null}
          {scopeText ? (
            <>
              <dt>{t("graph.inspector.scope")}</dt>
              <dd>{scopeText}</dd>
            </>
          ) : null}
          {node.workspaceName ? (
            <>
              <dt>{t("graph.inspector.workspace")}</dt>
              <dd>{node.workspaceName}</dd>
            </>
          ) : null}
          {node.branch ? (
            <>
              <dt>{t("graph.inspector.branch")}</dt>
              <dd className="mono">{node.branch}</dd>
            </>
          ) : null}
          {node.hostName ? (
            <>
              <dt>{t("graph.inspector.host")}</dt>
              <dd>{node.hostName}</dd>
            </>
          ) : null}
          {item.agent?.nativeRef ? (
            <>
              <dt>{t("right.native")}</dt>
              <dd>
                <SessionIdBadge
                  executor={item.agent.nativeRef.executor}
                  nativeId={item.agent.nativeRef.nativeId}
                  active
                  compact
                />
              </dd>
            </>
          ) : item.agent?.nativeSubagent?.nativeId ? (
            <>
              <dt>{t("right.native")}</dt>
              <dd>
                <SessionIdBadge
                  executor={item.agent.executor}
                  nativeId={item.agent.nativeSubagent.nativeId}
                  active
                  compact
                />
              </dd>
            </>
          ) : null}
          {gateText ? (
            <>
              <dt>{t("graph.inspector.gate")}</dt>
              <dd>{gateText}</dd>
            </>
          ) : null}
        </dl>
      </section>
    </div>
  );
}

/** Floating glass side inspector (wide canvas) or contextual bottom overlay sheet (narrow/split/mobile canvas). */
export function GraphInspectorPanel({
  item,
  graph,
  mode,
  expanded,
  onToggleExpanded,
  onClose,
  actions,
}: {
  item: EnrichedGraphNode;
  graph: EnrichedGraph;
  mode: "floating" | "sheet";
  expanded: boolean;
  onToggleExpanded: () => void;
  onClose: () => void;
  actions: GraphInspectorActions;
}) {
  const t = useT();
  const rootWorkspaceId = graph.rootId ? (graph.nodesById.get(graph.rootId)?.node.workspaceId ?? null) : null;
  const { node, tone, isRunning, displayStatus } = item;

  if (mode === "floating") {
    return (
      <aside className="graph-inspector is-floating" data-tone={tone} aria-label={t("graph.selected")}>
        <header className="graph-ins-head">
          <span className={`graph-node-exec is-${tone}`} aria-hidden="true">
            <ExecLogo executor={node.executor} />
            <span className={`orch-corner-dot is-${tone}${isRunning ? " is-pulse" : ""}`} />
          </span>
          <div className="graph-ins-head-copy">
            <div className="graph-ins-title-row">
              <strong>{node.title}</strong>
            </div>
            <div className="graph-ins-sub-row">
              <span className={`orch-pill is-${tone}`}>
                {isRunning ? <span className="orch-dot-pulse" aria-hidden="true" /> : null}
                {graphStatusLabel(t, displayStatus)}
              </span>
              {item.isRoot ? <span className="graph-root-tag">{t("graph.rootBadge")}</span> : null}
              <GraphElapsed
                startedAt={item.startedAt}
                endedAt={item.endedAt}
                fallbackMs={node.elapsedMs}
                running={isRunning}
              />
            </div>
          </div>
          <button
            type="button"
            className="ibtn sm graph-ins-close"
            aria-label={t("common.close")}
            data-tip={t("common.close")}
            onClick={onClose}
          >
            <Icon name="x" cls="sm" />
          </button>
        </header>

        <div className="graph-ins-cta">
          <GraphNodeActions item={item} rootWorkspaceId={rootWorkspaceId} actions={actions} size="sm" />
        </div>

        <div className="graph-ins-scroll">
          <GraphInspectorBody item={item} graph={graph} actions={actions} />
        </div>
      </aside>
    );
  }

  // Contextual bottom frosted glass overlay sheet (only shown when a node is explicitly selected)
  return (
    <aside
      className={`graph-inspector is-sheet${expanded ? " is-expanded" : ""}`}
      data-tone={tone}
      aria-label={t("graph.selected")}
    >
      <header className="graph-sheet-head">
        <div className="graph-sheet-info">
          <span className={`graph-node-exec is-${tone}`} aria-hidden="true">
            <ExecLogo executor={node.executor} />
            <span className={`orch-corner-dot is-${tone}${isRunning ? " is-pulse" : ""}`} />
          </span>
          <div className="graph-sheet-copy">
            <div className="graph-sheet-title-row">
              <strong className="ell">{node.title}</strong>
              <span className={`orch-pill is-${tone}`}>
                {isRunning ? <span className="orch-dot-pulse" aria-hidden="true" /> : null}
                {graphStatusLabel(t, displayStatus)}
              </span>
              <GraphElapsed
                startedAt={item.startedAt}
                endedAt={item.endedAt}
                fallbackMs={node.elapsedMs}
                running={isRunning}
              />
            </div>
            {!expanded && (item.insightText || node.offline) ? (
              <p className={`graph-detail-whisper${tone === "att" ? " is-att" : tone === "err" ? " is-err" : ""}`}>
                {node.offline ? t("graph.offlineHost") : item.insightText}
              </p>
            ) : null}
          </div>
        </div>
        <div className="graph-sheet-head-btns">
          <button
            type="button"
            className="btn xs ghost graph-detail-expand-btn"
            aria-expanded={expanded}
            onClick={onToggleExpanded}
          >
            <span>{expanded ? t("graph.inspector.close") : t("graph.inspector.open")}</span>
            <Icon name="chev" cls={`chv xs${expanded ? " is-up" : " is-down"}`} />
          </button>
          <button
            type="button"
            className="ibtn sm graph-ins-close"
            aria-label={t("common.close")}
            data-tip={t("common.close")}
            onClick={onClose}
          >
            <Icon name="x" cls="sm" />
          </button>
        </div>
      </header>

      <div className="graph-sheet-cta">
        <GraphNodeActions item={item} rootWorkspaceId={rootWorkspaceId} actions={actions} size="xs" />
      </div>

      {expanded ? (
        <div className="graph-ins-scroll">
          <GraphInspectorBody item={item} graph={graph} actions={actions} />
        </div>
      ) : null}
    </aside>
  );
}
