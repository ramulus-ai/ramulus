// Thread Live Card (--radius-card: 22px) for `computer_activity` items.
import "./computer.css";
import "../workbench/orchestration-cards.css";
import { cacheScopeKey } from "@ramulus/client";
import type { ComputerSession, ItemOf } from "@ramulus/core";
import { useContext, useEffect, useMemo, useState } from "react";
import { formatUserError } from "../errors.ts";
import { useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useFormTier, useShell } from "../shell/context.ts";
import { paneOfKey } from "../state/layout.ts";
import { useUi } from "../state/ui-store.ts";
import { computerKey } from "../workbench/keys.ts";
import { isLocalMediaHost, isSaveDataEnabled, shouldLoadFullInlineAttachment } from "../workbench/rich/image-policy.ts";
import { mediaUrlPool } from "../workbench/rich/media-pool.ts";
import type { ThreadActions } from "../workbench/Thread.tsx";
import { ComputerViewerSession } from "./computer-viewer-context.ts";
import { computerControlOwnerKey, getComputerClientForHost } from "./host-helpers.ts";

function stateTone(status: ComputerSession["state"]): "ok" | "run" | "att" | "err" | "muted" {
  switch (status) {
    case "agent_acting":
      return "run";
    case "human_control":
      return "ok";
    case "handoff_waiting":
      return "att";
    case "stopped":
      return "err";
    default:
      return "muted";
  }
}

export function ComputerLiveCard({
  item,
  actions,
  fresh,
  fromLive = false,
}: {
  item: ItemOf<"computer_activity">;
  actions: ThreadActions;
  fresh: boolean;
  fromLive?: boolean;
}) {
  const api = useShell();
  const t = useT();
  const isMobile = useFormTier() === "mobile";
  const liveSession = useHostTree((s) => s.computerSessions?.find((sess) => sess.id === item.sessionId));
  const host = useHostTree((s) => s.host);
  const status = liveSession?.state ?? item.status;
  const handoff = liveSession ? liveSession.handoff : item.handoff;
  const autoTakeOver = useUi((s) => s.computerPrefs.autoTakeOver);
  const tone = stateTone(status);
  const inViewer = useContext(ComputerViewerSession) === item.sessionId;
  const key = computerKey(item.sessionId);
  const existingPane = useUi((s) => (s.dest === "workbench" ? paneOfKey(api.group(s), key) : undefined));
  const watching = inViewer || existingPane?.tabs[existingPane.act] === key;
  const attId = watching ? null : item.previewAttachmentId;
  const scope = useMemo(() => {
    const resolved = api.host.scopeForResource?.(attId ?? undefined);
    if (resolved) return resolved;
    return host?.id ? { hostId: host.id, dataEpoch: host.dataEpoch ?? "", grantId: null } : null;
  }, [api.host, attId, host?.dataEpoch, host?.id]);
  const scopeKey = scope ? cacheScopeKey(scope) : "anon";
  const preferFull =
    attId !== null &&
    shouldLoadFullInlineAttachment({
      isLocalHost: isLocalMediaHost(api.host, attId),
      saveData: isSaveDataEnabled(),
    });
  const poolKey = attId ? `att:${attId}:${preferFull ? "full" : "thumb"}` : null;
  const [thumbUrl, setThumbUrl] = useState<string | null>(() =>
    poolKey ? mediaUrlPool.peek(scopeKey, poolKey) : null,
  );
  const [thumbFailed, setThumbFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [controlError, setControlError] = useState<{ status: ComputerSession["state"]; message: string } | null>(null);
  const ownerKey = useHostTree(() => (liveSession ? computerControlOwnerKey(api.host, liveSession) : null));

  useEffect(() => {
    setThumbFailed(false);
    if (!attId || !poolKey || !api.host.client.readAttachment) {
      setThumbUrl(null);
      return;
    }
    const retained = mediaUrlPool.retain(scopeKey, poolKey);
    if (retained !== null) {
      setThumbUrl(retained);
      return () => {
        mediaUrlPool.release(retained);
      };
    }

    const ac = new AbortController();
    let acquired: string | null = null;
    const scheduler = api.host.mediaSchedulerForResource?.(attId) ?? api.host.mediaScheduler;
    const variant = preferFull ? "full" : "thumb";
    const fetcher = (signal: AbortSignal) =>
      api.host.client.readAttachment
        ? api.host.client.readAttachment(attId, { variant, signal })
        : Promise.reject(new Error("readAttachment unavailable"));
    const promise = scheduler
      ? scheduler.load({ scope, key: poolKey, priority: 1, fetcher, signal: ac.signal })
      : fetcher(ac.signal);

    void promise
      .then((blob) => {
        if (ac.signal.aborted) return;
        const url = mediaUrlPool.acquire(scopeKey, poolKey, blob);
        acquired = url;
        setThumbUrl(url);
      })
      .catch(() => {
        if (!ac.signal.aborted) setThumbFailed(true);
      });

    return () => {
      ac.abort();
      if (acquired) mediaUrlPool.release(acquired);
    };
  }, [api.host, attId, poolKey, preferFull, scope, scopeKey]);

  const isHandoffWaiting = handoff?.status === "waiting" || status === "handoff_waiting";
  const isHumanResolving = handoff?.status === "human_taking_over";
  const showHandoff = handoff && (isHandoffWaiting || isHumanResolving);
  const humanControl = status === "human_control";
  const showAction = status !== "stopped" && status !== "closed" && (!humanControl || isHumanResolving);
  const appLabel = item.appName || actions.agent.title;
  const showApp = appLabel && appLabel !== item.targetLabel;
  const showLastAction =
    item.actionCount > 0 &&
    !showHandoff &&
    item.lastAction &&
    item.lastAction !== item.targetLabel &&
    item.lastAction !== appLabel;
  const watchLabel =
    existingPane || humanControl || status === "stopped"
      ? t("computer.wizard.startSession")
      : t(isMobile ? "computer.dest.watchDesktop" : "computer.card.splitWatch");
  const openSession = () => {
    if (inViewer) return;
    if (existingPane) api.openTab(key, { dest: "workbench", paneId: existingPane.id });
    else api.openTab(key, isMobile ? { dest: "workbench" } : { dest: "workbench", split: "right" });
  };
  const control = async () => {
    if (busy || !ownerKey) return;
    setBusy(true);
    setControlError(null);
    try {
      const client = getComputerClientForHost(api.host, ownerKey);
      if (isHumanResolving) {
        await client.resumeHandoff(item.sessionId, { handoffId: handoff.handoffId });
        api.overlays.toast(t("computer.card.handoffResolved"), { kind: "ok" });
      } else {
        await client.takeControl(item.sessionId);
        openSession();
      }
    } catch (err) {
      setControlError({ status, message: formatUserError(err, t) });
    } finally {
      setBusy(false);
    }
  };

  const preview =
    attId && !thumbFailed ? (
      <div className="comp-live-thumb" data-loaded={thumbUrl ? "true" : "false"}>
        {thumbUrl ? (
          <img src={thumbUrl} alt={item.targetLabel} draggable={false} onError={() => setThumbFailed(true)} />
        ) : null}
      </div>
    ) : null;

  // Keep the activity in the transcript, without offering to open the
  // session it is already beside. Never swallow an unresolved handoff.
  if (inViewer && !showHandoff) {
    return (
      <div className="comp-live-history" title={item.targetLabel}>
        <Icon name="monitor" cls="sm" />
        <span className="ell">{showLastAction ? item.lastAction : item.targetLabel}</span>
      </div>
    );
  }

  // History can outlive the share. Its last recorded controller is not a
  // current grant, even while the session list is being restored.
  if (status === "closed" || (fromLive && !liveSession)) {
    return (
      <>
        <div className="comp-live-history" title={item.lastAction}>
          <Icon name="monitor" cls="sm" />
          <span className="ell" title={item.targetLabel}>
            {item.targetLabel}
          </span>
        </div>
        {preview}
      </>
    );
  }

  // Reopen the shared target without converting a gesture into a pinned lease.
  // A real handoff always keeps its reason and resolution controls.
  if (
    liveSession?.mode === "live" &&
    liveSession.liveSubMode === "act" &&
    autoTakeOver &&
    !isHandoffWaiting &&
    !isHumanResolving &&
    !liveSession.pendingApproval &&
    !liveSession.preempted &&
    status !== "stopped"
  ) {
    return (
      <>
        <button
          type="button"
          className="comp-live-return"
          onClick={() => api.openTab(computerKey(item.sessionId), { dest: "workbench" })}
        >
          <Icon name="monitor" cls="sm" />
          <span className="ell" title={liveSession.target.label}>
            {liveSession.target.label}
          </span>
          <span>{t("computer.liveEntry.resume")}</span>
          <Icon name="arrowDiag" cls="sm" />
        </button>
        {preview}
      </>
    );
  }

  return (
    <section
      className={`comp-live-card orch-card${isHandoffWaiting ? " is-handoff" : ""}`}
      data-tone={tone}
      data-fresh={fresh ? "true" : undefined}
      aria-label={item.targetLabel}
    >
      <div className="comp-activity">
        <header className="orch-head">
          <span className={`orch-tile is-${tone}`} aria-hidden="true">
            <Icon name={showHandoff ? "hand" : "monitor"} />
          </span>
          <div className="orch-head-copy">
            <div className="orch-title-row">
              <strong>{item.targetLabel}</strong>
              <span className={`orch-pill is-${tone}`} role="status">
                {status === "agent_acting" ? <span className="orch-dot-pulse" aria-hidden="true" /> : null}
                {t(`computer.state.${status}`)}
              </span>
            </div>
            {showApp || item.actionCount > 0 ? (
              <div className="comp-activity-meta" title={item.lastAction}>
                {showApp ? <span className="ell">{appLabel}</span> : null}
                {item.actionCount > 0 ? <span>{t("computer.card.actionsCount", { n: item.actionCount })}</span> : null}
                {showLastAction ? <span className="ell">{item.lastAction}</span> : null}
              </div>
            ) : null}
          </div>
        </header>
        {showHandoff ? (
          <p className="comp-live-handoff" role="status">
            {handoff.reason}
          </p>
        ) : null}
        {preview}
        {!watching || showAction ? (
          <div className="comp-live-acts">
            {!watching ? (
              <button type="button" className="btn sm" disabled={busy} onClick={openSession}>
                <Icon name={isMobile || existingPane ? "monitor" : "splitR"} cls="sm" />
                <span>{watchLabel}</span>
              </button>
            ) : null}
            {showAction ? (
              <button
                type="button"
                className="btn sm primary"
                disabled={busy || !ownerKey}
                aria-busy={busy || undefined}
                onClick={() => void control()}
              >
                {busy ? (
                  <span className="spin" />
                ) : (
                  <Icon name={isHumanResolving ? "reply" : isHandoffWaiting ? "hand" : "cursor"} cls="sm" />
                )}
                <span>
                  {t(
                    isHumanResolving
                      ? "computer.card.handBack"
                      : isHandoffWaiting
                        ? "computer.card.takeOverResolve"
                        : "computer.card.takeOver",
                  )}
                </span>
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
      {showAction && controlError?.status === status ? (
        <p className="comp-live-error" role="alert">
          {controlError.message}
        </p>
      ) : null}
    </section>
  );
}
