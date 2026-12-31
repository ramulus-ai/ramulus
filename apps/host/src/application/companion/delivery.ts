import type { CommandOf } from "@ramulus/core";

/** Choice admission is local and must finish inside the command transaction. */
export interface CompanionDelivery {
  answerChoice(cmd: CommandOf<"companion.choice.answer">): { messageId: string; choiceId: string };
}

// The Companion outbox can outlive the general command receipt window.
// Pin the original receipt and authority binding together, including a native
// steering reservation whose outcome may still be unknown.
export const COMPANION_DELIVERY_KEY = "companion.delivery.";
export const COMPANION_DELIVERIES_KEPT = 10_000;
