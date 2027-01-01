// Delegation handoffs share replies, results and artifacts across Talk, details and Work.
import type { CompanionDelegation, CompanionSummary } from "@ramulus/core";
import { companionFsWorkspaceId, DEFAULT_COMPANION_APPEARANCE } from "@ramulus/core";
import { useLayoutEffect, useRef, useState } from "react";
import { useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon, InlineFileIcon } from "../icons.tsx";
import { useShell } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";
import { canAnimateStage } from "../shell/stage-motion.ts";
import { motionTime } from "../ui/gesture-motion.ts";
import { fileKey } from "../workbench/keys.ts";
import { CompanionAvatar } from "./CompanionAvatar.tsx";
import { PanelRow, WorkSubtitle } from "./CompanionPanelRow.tsx";
import { CompanionTabButton } from "./CompanionTabButton.tsx";
import {
  type CompanionDelegationTarget,
  rawCompanionId,
  toCompanionRef,
  useCompanionActions,
  useCompanionsDirectory,
} from "./use-companion.ts";

export interface CompanionDelegationCardProps {
  delegation: CompanionDelegation;
  currentCompanionId: string;
  currentHostId?: string | null | undefined;
  targets?: readonly CompanionDelegationTarget[] | undefined;
  variant?: "stream" | "panel" | "work";
  onReply?: ((delegationId: string, text: string) => Promise<{ error?: string | null } | unknown>) | undefined;
  onCancel?: ((delegationId: string) => Promise<unknown>) | undefined;
  onOpenArtifact?: ((artifactId: string, name: string) => void) | undefined;
}

export function delegationTone(
  status: CompanionDelegation["status"],
): "attention" | "working" | "ok" | "error" | "muted" {
  switch (status) {
    case "needs_input":
      return "attention";
    case "pending_delivery":
    case "accepted":
    case "running":
      return "working";
    case "completed":
      return "ok";
    case "failed":
    case "unknown":
      return "error";
    case "cancelled":
      return "muted";
  }
}

export function CompanionDelegationCard({
  delegation,
  currentCompanionId,
  currentHostId,
  targets,
  variant = "stream",
  onReply,
  onCancel,
  onOpenArtifact,
}: CompanionDelegationCardProps) {
  const api = useShell();
  const t = useT();
  const { allCompanions, hostGroups } = useCompanionsDirectory();
  const peerHosts = useHostTree((s) => s.peerHosts);
  const { selectCompanion, setView } = useCompanionActions();

  const [replyText, setReplyText] = useState("");
  const [replyBusy, setReplyBusy] = useState(false);
  const [replyErr, setReplyErr] = useState<string | null>(null);

  const rawCurrent = rawCompanionId(currentCompanionId);
  const currentSummary = allCompanions.find(
    (c) =>
      c.companionId === currentCompanionId ||
      (currentHostId ? c.hostId === currentHostId && rawCompanionId(c.companionId) === rawCurrent : false),
  );
  const effectiveHostId = currentHostId ?? currentSummary?.hostId ?? null;
  const rawFromId = rawCompanionId(delegation.fromCompanion.companionId);
  const rawToId = rawCompanionId(delegation.toCompanion.companionId);

  const isOutbound =
    rawFromId === rawCurrent && (!effectiveHostId || delegation.fromCompanion.hostId === effectiveHostId);
  const fromCompanion: CompanionSummary | undefined = allCompanions.find(
    (c) => c.hostId === delegation.fromCompanion.hostId && rawCompanionId(c.companionId) === rawFromId,
  );
  const toCompanion: CompanionSummary | undefined = allCompanions.find(
    (c) => c.hostId === delegation.toCompanion.hostId && rawCompanionId(c.companionId) === rawToId,
  );
  const fromTarget = targets?.find(
    (tgt) => rawCompanionId(tgt.companionId) === rawFromId && tgt.hostId === delegation.fromCompanion.hostId,
  );
  const toTarget = targets?.find(
    (tgt) => rawCompanionId(tgt.companionId) === rawToId && tgt.hostId === delegation.toCompanion.hostId,
  );
  const peerCompanion = isOutbound ? toCompanion : fromCompanion;
  const peerTarget = isOutbound ? toTarget : fromTarget;
  const peerRef = isOutbound ? delegation.toCompanion : delegation.fromCompanion;
  const peerHostName =
    hostGroups.find((g) => g.hostId === peerRef.hostId)?.hostName ??
    peerTarget?.hostName ??
    peerHosts?.find((p) => p.hostId === peerRef.hostId)?.name ??
    (delegation.transportMode === "local" ? t("companion.delegate.localBadge") : peerRef.hostId);

  const fromName = fromCompanion?.name ?? fromTarget?.name ?? delegation.fromCompanion.companionId.slice(-6);
  const toName = toCompanion?.name ?? toTarget?.name ?? delegation.toCompanion.companionId.slice(-6);
  const tone = delegationTone(delegation.status);
  const active =
    delegation.status === "pending_delivery" ||
    delegation.status === "accepted" ||
    delegation.status === "running" ||
    delegation.status === "needs_input";
  const needsInput = delegation.status === "needs_input";
  const card = useRef<HTMLElement>(null);
  const pending = useRef<string | null>(null);
  useLayoutEffect(() => {
    const finished = pending.current === delegation.delegationId && delegation.status === "completed";
    pending.current = active ? delegation.delegationId : null;
    const el = card.current;
    if (!finished || !el || el.closest("[inert]") || !canAnimateStage()) return;
    const style = getComputedStyle(el);
    const duration = motionTime(style, "--motion-overlay", 220);
    const easing = style.getPropertyValue("--ease-expo").trim() || "ease-out";
    for (const part of el.querySelectorAll<HTMLElement>(".companion-del-result, .companion-del-artifacts")) {
      part.animate(
        [
          { opacity: 0.55, translate: "0 -6px" },
          { opacity: 1, translate: "0 0" },
        ],
        { duration, easing },
      );
    }
    el.querySelector<HTMLElement>(
      '.companion-del-av-btn:last-of-type .companion-avatar:not([data-temperament="still"])',
    )?.animate(
      [
        { rotate: "0deg", translate: "0 0" },
        { rotate: "-6deg", translate: "0 2px" },
        { rotate: "0deg", translate: "0 0" },
      ],
      { duration: motionTime(style, "--motion-sheet", 300), easing },
    );
  }, [active, delegation.delegationId, delegation.status]);

  const transportLabel =
    delegation.transportMode === "local"
      ? t("companion.delegate.localBadge")
      : `${peerHostName} · ${t(`companion.delegate.mode.${delegation.transportMode}`)}`;

  const jumpToCompanion = (target: CompanionSummary | undefined) => {
    if (!target) return;
    triggerHaptic(api.platform, api.ui, "selection");
    selectCompanion(toCompanionRef(target));
    setView("talk", { companionId: target.companionId });
  };

  const submitReply = async () => {
    const text = replyText.trim();
    if (!text || !onReply || replyBusy) return;
    setReplyBusy(true);
    setReplyErr(null);
    try {
      const res = (await onReply(delegation.delegationId, text)) as { error?: string | null } | undefined;
      if (res?.error) {
        setReplyErr(res.error);
      } else {
        setReplyText("");
      }
    } catch (err) {
      setReplyErr(err instanceof Error ? err.message : String(err));
    } finally {
      setReplyBusy(false);
    }
  };

  return (
    <section
      ref={card}
      className={`companion-del-card is-${variant}`}
      data-status={delegation.status}
      data-tone={tone}
      aria-label={`${t("companion.delegate.handoff")}: ${delegation.title}`}
    >
      {variant === "work" ? (
        <PanelRow
          icon={
            <CompanionAvatar
              companionId={peerCompanion?.companionId}
              appearance={peerCompanion?.appearance ?? DEFAULT_COMPANION_APPEARANCE}
              state={needsInput ? "waiting" : active ? "running" : "idle"}
              size={30}
            />
          }
          title={delegation.title}
          tooltip={[delegation.title, isOutbound ? toName : fromName, transportLabel].join(" · ")}
          subtitle={
            <WorkSubtitle icon={isOutbound ? "arrowUp" : "arrowDown"} label={t("companion.inspector.delegations")}>
              <span>
                {t(isOutbound ? "companion.panel.outboundDelegations" : "companion.panel.inboundDelegations")}
              </span>
              {" · "}
              {t(`companion.delegate.status.${delegation.status}`)}
              {" · "}
              {isOutbound ? toName : fromName}
            </WorkSubtitle>
          }
          onClick={peerCompanion ? () => jumpToCompanion(peerCompanion) : undefined}
          actions={
            active && onCancel ? (
              <button
                type="button"
                className="ibtn sm"
                aria-label={t("companion.delegate.cancel")}
                data-tip={t("companion.delegate.cancel")}
                onClick={() => void onCancel(delegation.delegationId)}
              >
                <Icon name="stop" cls="xs" />
              </button>
            ) : null
          }
        />
      ) : (
        <header className="companion-del-head">
          <div className="companion-del-pair">
            <button
              type="button"
              className="companion-del-av-btn"
              disabled={!fromCompanion}
              onClick={() => jumpToCompanion(fromCompanion)}
              data-tip={fromName}
              aria-label={fromName}
            >
              <CompanionAvatar
                companionId={fromCompanion?.companionId}
                appearance={fromCompanion?.appearance ?? DEFAULT_COMPANION_APPEARANCE}
                state={active && isOutbound ? "thinking" : "idle"}
                size={variant === "panel" ? 24 : 28}
              />
            </button>
            <span className="companion-del-arrow" aria-hidden="true">
              <Icon name="arrowR" cls="xs" />
            </span>
            <button
              type="button"
              className="companion-del-av-btn"
              disabled={!toCompanion}
              onClick={() => jumpToCompanion(toCompanion)}
              data-tip={toCompanion ? t("companion.delegate.jumpTarget", { name: toName }) : toName}
              aria-label={toName}
            >
              <CompanionAvatar
                companionId={toCompanion?.companionId}
                appearance={toCompanion?.appearance ?? DEFAULT_COMPANION_APPEARANCE}
                state={needsInput ? "waiting" : active ? "running" : "idle"}
                size={variant === "panel" ? 24 : 28}
              />
            </button>
            <div className="companion-del-who">
              <b className="ell">{isOutbound ? toName : fromName}</b>
              <span className="companion-del-host ell">{transportLabel}</span>
            </div>
          </div>
          <span className="companion-del-pill" data-tone={tone}>
            {tone === "ok" ? <Icon name="check" cls="xs" /> : null}
            <span>{t(`companion.delegate.status.${delegation.status}`)}</span>
          </span>
        </header>
      )}

      {variant !== "work" || delegation.resultSummary ? (
        <div className="companion-del-body">
          {variant !== "work" ? <div className="companion-del-title">{delegation.title}</div> : null}
          {delegation.brief && variant === "stream" ? <p className="companion-del-brief">{delegation.brief}</p> : null}
          {delegation.resultSummary ? (
            <div className="companion-del-result">
              <Icon name={tone === "ok" ? "check" : "info"} cls="xs" />
              <span>{delegation.resultSummary}</span>
            </div>
          ) : null}
        </div>
      ) : null}

      {needsInput ? (
        <div className="companion-del-needs-box">
          {delegation.needsInputPrompt ? (
            <p className="companion-del-needs-prompt">{delegation.needsInputPrompt}</p>
          ) : null}
          {onReply ? (
            <form
              className="companion-del-reply-form"
              onSubmit={(e) => {
                e.preventDefault();
                void submitReply();
              }}
            >
              <input
                type="text"
                className="input companion-del-reply-input"
                value={replyText}
                aria-label={t("companion.delegate.reply")}
                aria-description={t("companion.delegate.replyPlaceholder")}
                placeholder={t("companion.delegate.reply")}
                disabled={replyBusy}
                onChange={(e) => setReplyText(e.target.value)}
              />
              <button
                type="submit"
                className="btn primary"
                aria-label={t("common.send")}
                data-tip={t("common.send")}
                disabled={!replyText.trim() || replyBusy}
              >
                {replyBusy ? <span className="spin" /> : <Icon name="arrowUp" cls="sm" />}
              </button>
            </form>
          ) : null}
          {replyErr ? <p className="companion-del-err">{replyErr}</p> : null}
        </div>
      ) : null}

      {delegation.resultArtifacts.length > 0 ? (
        <div className="companion-del-artifacts">
          {delegation.resultArtifacts.map((art) => (
            <CompanionTabButton
              key={`${art.sha256}:${art.name}`}
              tabKey={
                variant !== "stream" && onOpenArtifact
                  ? fileKey(companionFsWorkspaceId(currentCompanionId), art.immutableRelPath)
                  : undefined
              }
              dragTitle={art.name}
              className="companion-ref-pill"
              onClick={() => onOpenArtifact?.(art.immutableRelPath, art.name)}
            >
              <InlineFileIcon path={art.name} />
              <span className="ell">{art.name}</span>
            </CompanionTabButton>
          ))}
        </div>
      ) : null}

      {variant !== "work" && (peerCompanion || (active && onCancel)) ? (
        <footer className="companion-del-foot">
          {peerCompanion ? (
            <button type="button" className="btn xs ghost" onClick={() => jumpToCompanion(peerCompanion)}>
              <Icon name="comment" cls="xs" />
              <span className="ell">{t("companion.delegate.jumpTarget", { name: peerCompanion.name })}</span>
            </button>
          ) : (
            <span />
          )}
          {active && onCancel ? (
            <button type="button" className="btn xs ghost" onClick={() => void onCancel(delegation.delegationId)}>
              <Icon name="stop" cls="xs" />
              <span>{variant === "panel" ? t("common.cancel") : t("companion.delegate.cancel")}</span>
            </button>
          ) : null}
        </footer>
      ) : null}
    </section>
  );
}
