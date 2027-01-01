import { type PluginDetails, type PluginRunSummary, PluginRunTrace } from "@ramulus/core";

/** The wrapper can succeed even if an external service did not confirm an effect. */
export function runOutcome(row: PluginRunSummary) {
  if (row.status === "outcome_unknown" || row.outcome === "unknown") return "plans.status.unknown";
  if (row.outcome)
    return (
      {
        declined: "plugins.declined",
        pending: "state.running",
        confirmed: "state.done",
        failed: "state.failed",
      } as const
    )[row.outcome];
  return (
    {
      succeeded: "state.done",
      failed: "state.failed",
      cancelled: "studio.cancelled",
      queued: "plans.status.queued",
      running: "state.running",
      awaitingUser: "state.waiting",
    } as const
  )[row.status];
}

/** Build a shareable, explicit allowlist. Never spread a run or installation into a file. */
export function diagnosticFile(data: PluginDetails, includeSettings: boolean) {
  const { installation: item } = data;
  return JSON.stringify(
    {
      format: 1,
      digest: item.digest,
      generation: item.generation,
      status: item.status,
      origin: item.origin,
      actions: item.actions,
      source: data.source,
      ...(includeSettings
        ? {
            preferences: data.preferences ?? {},
            ...(data.privateState ? { privateState: data.privateState } : {}),
            ...(data.preservedState ? { preservedState: data.preservedState } : {}),
            ...(data.stateKeys ? { stateKeys: data.stateKeys } : {}),
          }
        : {}),
      history: data.history.map(({ generation, digest, source, actions }) => ({ generation, digest, source, actions })),
      ...(data.recent
        ? {
            recent: data.recent.map(({ generation, digest, actionId, status, mode, code, effect, outcome, trace }) => ({
              generation,
              digest,
              actionId,
              status,
              mode,
              code,
              effect,
              outcome,
              trace: PluginRunTrace.safeParse(trace).data,
            })),
          }
        : {}),
    },
    null,
    2,
  );
}
