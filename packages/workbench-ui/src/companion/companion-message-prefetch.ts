import type { CompanionConversationState, HostStore } from "@ramulus/client";
import { loadCompanionSavedScrollAnchor } from "./companion-backdrop.ts";

export const COMPANION_MESSAGES_TTL_MS = 5_000;

// The SDK can resolve a skipped, cancelled or failed read. Only the new,
// usable projection itself can satisfy an immediate foreground open.
const warmed = new WeakMap<CompanionConversationState, number>();

export async function prefetchCompanionTalk(host: HostStore, companionId: string, intent: "hover" | "commit") {
  if (!host.prefetchCompanionMessages || loadCompanionSavedScrollAnchor(companionId)?.atBottom === false) return;
  const before = host.getCompanionConversation?.(companionId);
  await host.prefetchCompanionMessages(companionId, intent).then(
    () => {
      const current = host.getCompanionConversation?.(companionId);
      if (current !== before && current?.status === "ready" && !current.cached && !current.error && !current.matterId) {
        warmed.set(current, Date.now());
      }
    },
    () => {},
  );
}

export function hasFreshCompanionMessagePrefetch(current: CompanionConversationState): boolean {
  const at = warmed.get(current);
  return at !== undefined && Date.now() - at < COMPANION_MESSAGES_TTL_MS;
}
