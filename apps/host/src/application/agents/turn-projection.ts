import type { Turn } from "@ramulus/core";

/** The runtime persists identity comparisons for restart-safe retry suppression.
 * Public history needs only the opaque member references and their revisions. */
export function projectAccountTurn(turn: Turn): Turn {
  const recovery = turn.poolRecovery;
  if (!recovery || typeof recovery !== "object" || !("triedIdentities" in recovery)) return turn;
  const { triedIdentities: _private, ...references } = recovery;
  return { ...turn, poolRecovery: references };
}
