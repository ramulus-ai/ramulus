import {
  type Agent,
  acceptsPluginValue,
  type PluginAutomation,
  PluginAutomationRequest,
  type PluginAutomationReview,
  type PluginDescription,
  type PluginDetails,
  type PluginInstallation,
  type PluginTurnHook,
  PluginTurnHookRequest,
  type PluginTurnHookReview,
  type PluginValueSchema,
  pluginAutomationControls,
  type Schedule,
  splitHostScope,
} from "@ramulus/core";
import type { T } from "../i18n.tsx";
import { cadenceText } from "../model/schedule-cadence.ts";

export type AutomationSupport = NonNullable<PluginDetails["automation"]>;
export type Subscription = PluginAutomation | PluginTurnHook;
export type Review = PluginAutomationReview | PluginTurnHookReview;
export type Controls = PluginAutomationRequest["input"];
export type Trigger = Subscription["trigger"];
export type Choice = { id: string; title: string; detail: string };

export function triggerId(rule: Subscription | Review) {
  return rule.trigger === "turn-end" ? rule.agentId : rule.scheduleId;
}

export function triggerLabel(t: T, trigger: Trigger) {
  return t(trigger === "turn-end" ? "plugins.auto.turn" : "plugins.auto.schedule");
}

export function actionLabel(t: T, item: Pick<PluginInstallation, "origin">, action: string) {
  if (item.origin === "builtin") {
    if (action === "count") return t("plugins.auto.count");
    if (action === "open") return t("plugins.ranking");
  }
  return action;
}

export function fieldLabel(t: T, builtin: boolean, name: string) {
  if (builtin && name === "staged") return t("plugins.auto.staged");
  if (builtin && name === "includeTests") return t("plugins.includeTests");
  return name;
}

export function valueLabel(t: T, locale: string, value: Controls[string]) {
  if (typeof value === "boolean") return t(value ? "question.yes" : "question.no");
  if (typeof value === "number") return value.toLocaleString(locale);
  return t(value === "all" ? "changes.allShort" : value === "staged" ? "changes.staged" : "changes.unstaged");
}

// Scope before unwrapping IDs. An aggregate directory can contain the same raw
// Agent and schedule IDs on different Hosts. The Host checks the live grant again.
export function automationChoices(
  address: string,
  agents: Agent[],
  plans: Schedule[],
  t: T,
  locale: string,
): Record<Trigger, Choice[]> {
  const turns = agents.filter(
    (a) =>
      a.workspaceId === address &&
      !a.archived &&
      !a.scopeFence &&
      !a.nativeSubagent &&
      !a.spawnedByAgentId &&
      !a.parentId &&
      !a.assignmentId &&
      !a.coordinationId &&
      !a.pendingExecutorSwitch,
  );
  const schedules = plans.filter(
    (p) =>
      p.workspaceId === address &&
      p.target.kind !== "companion_trigger" &&
      !p.companionId &&
      p.deletedAt === null &&
      p.enabled &&
      p.executionAuthorized,
  );
  return {
    "turn-end": turns.map((a) => ({
      id: splitHostScope(a.id).rawId,
      title: a.title || splitHostScope(a.id).rawId,
      detail: a.executor,
    })),
    "automatic-success": schedules.map((s) => ({
      id: splitHostScope(s.id).rawId,
      title: s.title,
      detail: `${cadenceText(s, t, locale)} · ${s.timeZone}`,
    })),
  };
}

export type ActionForm = { id: string; schema: PluginValueSchema } & NonNullable<
  ReturnType<typeof pluginAutomationControls>
>;

// Never retain free text in a background rule. Render only the flat controls
// accepted by the automation protocol, even when a script accepts wider input.
export function actionForm(item: PluginInstallation, id: string, description: PluginDescription): ActionForm {
  const { installation, action } = description;
  if (
    installation.installationId !== item.installationId ||
    installation.workspaceId !== item.workspaceId ||
    installation.generation !== item.generation ||
    installation.digest !== item.digest ||
    installation.status !== "active" ||
    installation.unavailable ||
    installation.unavailableActions?.includes(id) ||
    action.id !== id ||
    action.uses.length !== 1 ||
    action.uses[0] !== "workspace.changes.read" ||
    action.optionalUses.length ||
    action.effects.some((effect) => effect !== "read") ||
    action.input.kind !== "object"
  )
    throw Error("scope_changed");
  const controls = pluginAutomationControls(action.input);
  if (!controls) throw Error("incompatible_contract");
  return { id, schema: action.input, ...controls };
}

export function automationRequest(
  form: ActionForm | undefined,
  trigger: Trigger,
  selected: Choice | undefined,
  installationId: string,
  input: Controls,
  maxRuns: number,
  hours: number,
) {
  if (!form || !selected || !acceptsPluginValue(form.schema, input)) return;
  const base = { installationId, actionId: form.id, input, maxRuns, hours };
  return trigger === "turn-end"
    ? PluginTurnHookRequest.safeParse({ ...base, agentId: selected.id }).data
    : PluginAutomationRequest.safeParse({ ...base, scheduleId: selected.id }).data;
}

export function verifyReview(
  review: Review,
  item: PluginInstallation,
  trigger: Trigger,
  selected: Choice,
  existing: Subscription | undefined,
) {
  // SDK already checks request identity and controls. Also bind the version and
  // the previous grant shown to the user before offering a replacement.
  if (
    review.workspaceId !== item.workspaceId ||
    review.installationId !== item.installationId ||
    review.generation !== item.generation ||
    review.digest !== item.digest ||
    review.origin !== item.origin ||
    review.trigger !== trigger ||
    triggerId(review) !== selected.id ||
    review.replacing !== (existing?.authorizationId ?? null)
  )
    throw Error("scope_changed");
}
