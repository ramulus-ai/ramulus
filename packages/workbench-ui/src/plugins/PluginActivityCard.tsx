import { splitHostScope } from "@ramulus/core";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { useT } from "../i18n.tsx";
import { useOverlays } from "../ui/overlays.tsx";
import { type PluginTarget, usePluginProjection, usePluginTarget } from "./connection.ts";
import { DraftCard } from "./DraftCard.tsx";
import { PluginDrafts } from "./PluginDrafts.tsx";

export function PluginActivityCard({ workspaceId, agentId }: { workspaceId: string; agentId: string }) {
  const target = usePluginTarget(workspaceId);
  const agent = splitHostScope(agentId);
  if (!target?.operator || agent.sourceKey !== splitHostScope(workspaceId).sourceKey) return null;
  if (!target.activityHints) return <Activity key={`${target.id}/${agentId}`} target={target} agentId={agent.rawId} />;
  return <ActivityGate key={`${target.id}/${agentId}`} target={target} agentId={agent.rawId} />;
}

function ActivityGate({ target, agentId }: { target: PluginTarget; agentId: string }) {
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
  if (active === false || (active === null && fallback !== target.session)) return null;
  return <Activity target={target} agentId={agentId} />;
}

function Activity({ target, agentId }: { target: PluginTarget; agentId: string }) {
  const t = useT();
  const overlays = useOverlays();
  const load = useCallback(
    (signal: AbortSignal) => target.api.activity(target.workspaceId, agentId, signal),
    [target, agentId],
  );
  const { data, offline, refresh } = usePluginProjection(target, agentId, load, ({ events }, value) =>
    events.some(
      (e) =>
        e.type === "plugin.draft.changed" ||
        e.type === "plugin.access.changed" ||
        e.resourceId === value.draft?.draftId ||
        e.resourceId === value.run?.runId,
    ),
  );
  const expiresAt = data?.proposal?.expiresAt;
  useEffect(() => {
    if (!expiresAt) return;
    const timer = setTimeout(refresh, Math.max(1000, expiresAt - Date.now() + 100));
    return () => clearTimeout(timer);
  }, [expiresAt, refresh]);
  if (!data?.draft) return null;
  return (
    <DraftCard
      key={data.draft.draftId}
      target={target}
      draft={data.draft}
      data={data}
      browseConversation={() =>
        overlays.dialog(() => <PluginDrafts target={target} agentId={agentId} />, {
          title: t("plugins.conversationDrafts"),
        })
      }
      copyToLibrary={(id) =>
        overlays.dialog(() => <PluginDrafts target={target} initial={id} />, { title: t("plugins.drafts") })
      }
      offline={offline}
      refresh={refresh}
    />
  );
}
