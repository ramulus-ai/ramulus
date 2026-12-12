import type { LocalHostInstance, LocalHostStatus } from "./index.ts";
import { candidateBuild, type Journal, type Observation, type ServiceConfig } from "./private-state.ts";

export function serviceStatus(
  config: ServiceConfig,
  journal: Journal,
  observation: Observation,
  owned: LocalHostInstance | null = null,
): LocalHostStatus {
  const operation = journal.latest ? (journal.operations[journal.latest] ?? null) : null;
  const observed = observation.kind === "connected" ? observation.instance : null;
  const instance =
    observed && owned?.id === observed.id ? { ...observed, ...owned } : (observed ?? owned ?? journal.managed);
  const candidate = candidateBuild(config);
  const status: LocalHostStatus = {
    state: "absent",
    startup: journal.suppressed ? "suppressed" : "allowed",
    connection: observed ? "connected" : "unreachable",
    home: config.home,
    baseUrl: config.baseUrl,
    observedAt: Date.now(),
    instance,
    candidate,
    actions: [],
    operation,
    message: observation.kind === "unconfirmed" ? observation.message : null,
    ...(journal.autoUpgrade ? { autoUpgrade: journal.autoUpgrade } : {}),
  };
  if (journal.terminalState === "cleanup_failed") {
    status.state = "cleanup_failed";
    status.message ??= "Tracked resources were not confirmed closed";
    if (observation.kind === "absent" && !instance && candidate) status.actions = ["start"];
  } else if (operation && !operation.settled) {
    const active = operation.steps.find((step) => ["acknowledged", "starting", "stopping"].includes(step.state));
    status.state = active ? (active.action === "start" ? "starting" : "stopping") : "unconfirmed";
  } else if (observed) {
    status.state = "running";
    if (owned?.id === observed.id) status.actions = candidate ? ["restart", "stop"] : ["stop"];
  } else if (instance || observation.kind === "unconfirmed") {
    status.state = "unconfirmed";
  } else {
    status.state = journal.terminalState === "closed" ? "closed" : "absent";
    if (candidate) status.actions = ["start"];
    else status.message ??= "Local Host runtime entry was not found";
  }
  return status;
}
