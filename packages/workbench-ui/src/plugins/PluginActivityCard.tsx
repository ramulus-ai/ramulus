import { splitHostScope } from "@ramulus/core";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useOverlays } from "../ui/overlays.tsx";
import { type PluginTarget, usePluginProjection, usePluginTarget } from "./connection.ts";
import { awaitingCreation, forgetCreation } from "./creation.ts";
import { DraftCard } from "./DraftCard.tsx";
import { PluginDrafts } from "./PluginDrafts.tsx";
import { PluginProblem } from "./PluginView.tsx";

type ContinueDraft = { writing?: boolean | undefined; followUp?: ((prompt: string) => void) | undefined };
type ActivityProps = { target: PluginTarget; agentId: string } & ContinueDraft;

export function PluginActivityCard({
  workspaceId,
  agentId,
  ...editing
}: { workspaceId: string; agentId: string } & ContinueDraft) {
  const target = usePluginTarget(workspaceId);
  const agent = splitHostScope(agentId);
  if (!target?.operator || agent.sourceKey !== splitHostScope(workspaceId).sourceKey) return null;
  if (!target.activityHints)
    return <Activity key={`${target.id}/${agentId}`} target={target} agentId={agent.rawId} {...editing} />;
  return <ActivityGate key={`${target.id}/${agentId}`} target={target} agentId={agent.rawId} {...editing} />;
}

function ActivityGate({ target, agentId, ...editing }: ActivityProps) {
  const { observe, snapshot } = target.api.authoring;
  const active = useSyncExternalStore(observe, snapshot, snapshot);
  const [fallback, setFallback] = useState<AbortSignal | null>(null);
  useEffect(() => {
    // An older tab may own the shared stream. Fall back to the authorized
    // projection if it cannot forward the Host's optional comment.
    if (active !== null || !target.online) return;
    const timer = setTimeout(() => setFallback(target.session), 3000);
    return () => clearTimeout(timer);
  }, [active, target.session, target.online]);
  if (active === false || (active === null && fallback !== target.session))
    return <CreationRequest target={target} agentId={agentId} {...editing} />;
  return <Activity target={target} agentId={agentId} {...editing} />;
}

function CreationRequest({ target, agentId, writing, followUp, offline }: ActivityProps & { offline?: boolean }) {
  const t = useT();
  const [dismissed, setDismissed] = useState(false);
  if (dismissed || !awaitingCreation(target, agentId)) return null;
  const disconnected = offline || !target.online || target.session.aborted;
  return (
    <section className="plugin-card plugin-draft plugin-line" aria-label={t("plugins.withAgent")}>
      <Icon name="puzzle" cls="sm" />
      <span className="plugin-grow" role="status">
        {t(disconnected ? "conn.reconnecting" : writing ? "plugins.awaitCreation" : "plugins.noCreation")}
      </span>
      {!disconnected && !writing && followUp ? (
        <button type="button" className="btn xs" onClick={() => followUp(t("plugins.requestFirstPrompt"))}>
          {t("plugins.requestFirst")}
        </button>
      ) : null}
      <button
        type="button"
        className="ibtn sm"
        aria-label={t("common.close")}
        onClick={() => {
          forgetCreation(target, agentId);
          setDismissed(true);
        }}
      >
        <Icon name="x" cls="sm" />
      </button>
    </section>
  );
}

function Activity({ target, agentId, ...editing }: ActivityProps) {
  const t = useT();
  const overlays = useOverlays();
  const load = useCallback(
    (signal: AbortSignal) => target.api.activity(target.workspaceId, agentId, signal),
    [target, agentId],
  );
  const { data, offline, readFailure, refresh } = usePluginProjection(target, agentId, load, ({ events }, value) =>
    events.some(
      (e) =>
        e.type === "plugin.draft.changed" ||
        e.type === "plugin.access.changed" ||
        e.resourceId === value.draft?.draftId ||
        e.resourceId === value.run?.runId,
    ),
  );
  const expiresAt = data?.proposal?.expiresAt;
  // A terminated event stream clears the projection and stops retries.
  // Remember only that this session had a card, never its contents.
  const [shown, setShown] = useState<AbortSignal | null>(null);
  useEffect(() => {
    if (!expiresAt) return;
    const timer = setTimeout(refresh, Math.max(1000, expiresAt - Date.now() + 100));
    return () => clearTimeout(timer);
  }, [expiresAt, refresh]);
  useEffect(() => {
    if (!data) return;
    setShown(data.draft ? target.session : null);
    if (data.draft) forgetCreation(target, agentId);
  }, [data, target, agentId]);
  // Dialogs outlive their opening render. A follow-up must still belong to this
  // conversation, under its current permission and live Host connection.
  const followUp = useRef(editing.followUp);
  const canEdit = !!editing.followUp && !offline;
  const dismissHistory = useRef<(() => void) | undefined>(undefined);
  useLayoutEffect(() => {
    followUp.current = canEdit && !target.session.aborted ? editing.followUp : undefined;
  }, [canEdit, editing.followUp, target.session]);
  useLayoutEffect(() => {
    const close = () => {
      followUp.current = undefined;
      dismissHistory.current?.();
      dismissHistory.current = undefined;
    };
    if (!canEdit) close();
    target.session.addEventListener("abort", close, { once: true });
    return () => {
      target.session.removeEventListener("abort", close);
      close();
    };
  }, [canEdit, target.session]);
  if (!data?.draft) {
    const interrupted = !data && offline && target.online && !target.session.aborted;
    if (interrupted && (shown === target.session || awaitingCreation(target, agentId)))
      return <PluginProblem reason={readFailure ?? "offline"} refresh={refresh} />;
    return <CreationRequest target={target} agentId={agentId} offline={offline} {...editing} />;
  }
  return (
    <DraftCard
      key={data.draft.draftId}
      conversation
      {...editing}
      target={target}
      draft={data.draft}
      data={data}
      browseConversation={() => {
        dismissHistory.current = overlays.dialog(
          (close) => (
            <PluginDrafts
              target={target}
              agentId={agentId}
              followUp={
                canEdit
                  ? (prompt) => {
                      const append = followUp.current;
                      if (target.session.aborted || !append) return;
                      close();
                      append(prompt);
                    }
                  : undefined
              }
            />
          ),
          {
            title: t("plugins.conversationDrafts"),
            onClose: () => {
              dismissHistory.current = undefined;
            },
          },
        );
      }}
      copyToLibrary={(id) =>
        overlays.dialog(() => <PluginDrafts target={target} initial={id} />, { title: t("plugins.drafts") })
      }
      offline={offline}
      refresh={refresh}
    />
  );
}
