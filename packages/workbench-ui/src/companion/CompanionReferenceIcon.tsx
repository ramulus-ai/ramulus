import { type CompanionMessageRef, formatRamulusUri } from "@ramulus/core";
import { Icon, type IconName, InlineFileIcon } from "../icons.tsx";
import { resolveRamulusUriTarget, useScopedRamulusEntityIndex } from "../model/ramulus-entities.ts";
import { InlineTokenMark } from "../workbench/inline-token-icons.tsx";
import { companionRefIcon } from "./companion-composer-refs.ts";

function AgentIcon({ agent }: { agent: Extract<CompanionMessageRef, { kind: "agent" }> }) {
  const index = useScopedRamulusEntityIndex(formatRamulusUri(agent));
  const entity = resolveRamulusUriTarget(agent, index);
  return (
    <span className="im-ico im-agent-icon" aria-hidden="true">
      <InlineTokenMark icon="agent" executor={entity.executor} statusTone={entity.statusTone} />
    </span>
  );
}

export function CompanionReferenceIcon({
  reference,
  fallback,
}: {
  reference: CompanionMessageRef;
  fallback?: IconName;
}) {
  if (reference.kind === "file") return <InlineFileIcon path={reference.path} />;
  if (reference.kind === "agent") return <AgentIcon agent={reference} />;
  return <Icon name={fallback ?? companionRefIcon(reference.kind)} cls="xs" />;
}
