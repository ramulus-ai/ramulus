import type { Turn } from "@ramulus/core";

/** Keep identity material out of both the live and replayed Agent views. */
export function turnWithoutAccounts(turn: Turn): Turn {
  const { accountAttempts: _attempts, poolRecovery: _recovery, ...publicTurn } = turn;
  return publicTurn;
}

/** Preserve only opaque account references in operator-facing conversation history. */
export function projectAccountTurn(turn: Turn): Turn {
  const recovery = turn.poolRecovery;
  if (!recovery || typeof recovery !== "object" || !("triedIdentities" in recovery)) return turn;
  const { triedIdentities: _private, ...references } = recovery;
  return { ...turn, poolRecovery: references };
}
