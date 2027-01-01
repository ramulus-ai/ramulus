import { isLocalMagpieEndpoint } from "@ramulus/agents";
import type { PiReview } from "@ramulus/agents/pi-review";
import type { PluginModelAccount } from "@ramulus/core";
import { reject } from "../application/plugins/context.ts";
import type { ModelConnector } from "../application/plugins/model-review.ts";
import { createEngineReviews } from "./engine-review.ts";

type Vault = Parameters<typeof createEngineReviews>[0];

// Compatibility entry point retained for the source-plugin connector. The
// implementation reuses the same Provider SPI as @ramulus/engine, while this
// entry point preserves the legacy Magpie-only account projection.
export function createMagpieReviews(vault: Vault, pi?: PiReview, transport?: typeof globalThis.fetch): ModelConnector {
  const inner = createEngineReviews(vault, pi, {
    openAiMaxTokensField: "max_completion_tokens",
    ...(transport ? { fetch: transport } : {}),
  });
  const isMagpie = (account: PluginModelAccount) => {
    const credential = vault.get(account.id);
    return (
      credential?.provider === "magpie" &&
      credential.kind === "custom_gateway" &&
      typeof credential.baseUrl === "string" &&
      isLocalMagpieEndpoint(credential.baseUrl)
    );
  };
  const assertMagpie = (account: PluginModelAccount) => {
    if (!isMagpie(account)) reject("scope_changed");
  };
  return {
    ...(inner.delegate ? { delegate: inner.delegate } : {}),
    accounts: () => inner.accounts().filter(isMagpie),
    checkAccount(account) {
      assertMagpie(account);
      inner.checkAccount(account);
    },
    safe(text, account) {
      return (!account || isMagpie(account)) && inner.safe(text, account);
    },
    routes(account, signal, check, purpose) {
      assertMagpie(account);
      return inner.routes(account, signal, check, purpose);
    },
    send(input, signal, beforeSend, onBytes) {
      assertMagpie(input.account);
      return inner.send(input, signal, beforeSend, onBytes);
    },
  };
}
