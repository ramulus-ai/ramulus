import type { HostStore } from "@ramulus/client";
import { type ReactNode, useEffect } from "react";
import { useHostStore, useVisibleHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { useTabHidden } from "../shell/context.ts";
import { peekConversationJump } from "./model/conversation-jump.ts";

export function loadMissingConversation(host: HostStore, agentId: string) {
  if (peekConversationJump(agentId)?.turnIndex != null || host.getState().conversations[agentId]) return;
  void host.loadConversation(agentId, { silent: true });
}

// Seeded tabs can reach the loading pane without a saved-tab or pointer
// preload. Only subscribe while waiting for the conversation module.
export function ConversationTabPending({ agentId }: { agentId: string }) {
  const host = useHostStore();
  const hidden = useTabHidden();
  const exists = useVisibleHostTree((s) => s.agents.some((agent) => agent.id === agentId));
  useEffect(() => {
    if (!hidden && exists) loadMissingConversation(host, agentId);
  }, [agentId, exists, hidden, host]);
  return <ThreadPanePending />;
}

export function ThreadPanePending({ recovery }: { recovery?: ReactNode }) {
  return (
    <div className="conv">
      <div className="scroll-stage" data-shell-swipe="reading">
        <div className="scroll">
          <div className="col">{recovery ?? <ThreadLoading />}</div>
        </div>
      </div>
    </div>
  );
}

export function ThreadLoading({ label, compact = false }: { label?: string; compact?: boolean }) {
  const t = useT();
  return (
    <div
      className={`conv-loading thread-loading${compact ? " is-compact" : ""}`}
      role="status"
      aria-label={label ?? t("conv.loading")}
      aria-busy="true"
    >
      <div className="thread-skel" aria-hidden="true">
        <div className="thread-skel-user">
          <span className="thread-skel-bubble" />
        </div>
        <div className="thread-skel-prose">
          <span className="thread-skel-line is-w1" />
          <span className="thread-skel-line is-w2" />
          <span className="thread-skel-line is-w3" />
        </div>
        {!compact ? (
          <div className="thread-skel-prose is-second">
            <span className="thread-skel-line is-w4" />
            <span className="thread-skel-line is-w5" />
          </div>
        ) : null}
      </div>
    </div>
  );
}
