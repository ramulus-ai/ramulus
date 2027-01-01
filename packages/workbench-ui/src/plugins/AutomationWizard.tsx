import type { PluginInstallation } from "@ramulus/core";
import { type RefObject, useEffect, useRef, useState } from "react";
import { cadenceText } from "../destinations/plan-time.ts";
import { useVisibleHostTree } from "../host.tsx";
import { useLocale, useT } from "../i18n.tsx";
import { useOverlays } from "../ui/overlays.tsx";
import {
  WizardFacts,
  WizardFooter,
  WizardHead,
  WizardOptionCard,
  WizardOptionGroup,
  WizardStep,
  WizardToggleList,
  WizardToggleRow,
} from "../ui/Wizard.tsx";
import {
  type ActionForm,
  type AutomationSupport,
  actionForm,
  actionLabel,
  automationChoices,
  automationRequest,
  type Controls,
  fieldLabel,
  type Review,
  type Subscription,
  type Trigger,
  triggerId,
  triggerLabel,
  valueLabel,
  verifyReview,
} from "./automation.ts";
import { type PluginTarget, sendPlugin, usePluginMutation } from "./connection.ts";
import { PluginProblem, pluginTitle } from "./PluginView.tsx";

function NumberField({
  label,
  value,
  min,
  max,
  change,
}: {
  label: string;
  value: number;
  min?: number | undefined;
  max?: number | undefined;
  change: (n: number) => void;
}) {
  return (
    <label className="field plugin-grow">
      <span>{label}</span>
      <input
        className="input"
        type="number"
        min={min}
        max={max}
        step={1}
        value={Number.isFinite(value) ? value : ""}
        onChange={(e) => change(e.currentTarget.valueAsNumber)}
      />
    </label>
  );
}

function ActionFields({
  form,
  builtin,
  input,
  change,
}: {
  form: ActionForm;
  builtin: boolean;
  input: Controls;
  change: (v: Controls) => void;
}) {
  const t = useT(),
    locale = useLocale();
  return form.fields.map((field) => {
    const label = fieldLabel(t, builtin, field.name);
    const set = (value: Controls[string]) => change({ ...input, [field.name]: value });
    const current = input[field.name];
    if (field.kind === "boolean")
      return (
        <WizardToggleList key={field.name}>
          <WizardToggleRow title={label} checked={current === true} onChange={set} />
        </WizardToggleList>
      );
    if (field.kind === "integer")
      return (
        <NumberField
          key={field.name}
          label={label}
          min={field.min}
          max={field.max}
          value={Number(current)}
          change={set}
        />
      );
    return (
      <div key={field.name} className="field">
        <span>{label}</span>
        <WizardOptionGroup label={label} layout="grid">
          {field.values.map((value) => (
            <WizardOptionCard
              key={value}
              selected={current === value}
              title={valueLabel(t, locale, value)}
              compact
              onSelect={() => set(value)}
            />
          ))}
        </WizardOptionGroup>
      </div>
    );
  });
}

export function AutomationFacts({
  rule,
  name,
  workspace,
}: {
  rule: Review | Subscription;
  name: string;
  workspace: string;
}) {
  const t = useT(),
    locale = useLocale();
  const version = (n: number) => t("plugins.revision", { n: n.toLocaleString(locale) });
  const schedule = rule.trigger === "automatic-success";
  return (
    <WizardFacts
      cls="plugin-auto-facts"
      items={[
        { label: t("plans.workspace"), value: <bdi>{workspace}</bdi> },
        {
          label: t(schedule ? "plans.title" : "wb.view.threads"),
          value: (
            <>
              <bdi>{schedule ? rule.scheduleTitle : name}</bdi> ·{" "}
              {schedule ? version(rule.scheduleRevision) : rule.executor} <code>{triggerId(rule)}</code>
            </>
          ),
        },
        ...(schedule
          ? [
              { label: t("plans.cadence"), value: `${cadenceText(rule, t, locale)} · ${rule.timeZone}` },
              {
                label: t("plans.missed"),
                value: t(rule.missedPolicy === "skip" ? "plans.missed.skip" : "plans.missed.catchup"),
              },
            ]
          : rule.hookId && rule.hookRevision
            ? [{ label: t("library.section.hooks"), value: `${rule.hookId} · ${version(rule.hookRevision)}` }]
            : []),
        {
          label: t("library.section.plugins"),
          value: (
            <>
              <bdi>{pluginTitle(t, rule.origin, rule.title)}</bdi> · {version(rule.generation)}{" "}
              <code title={rule.digest}>{rule.digest.slice(0, 12)}</code>
            </>
          ),
        },
        { label: t("plugins.auto.action"), value: <bdi>{actionLabel(t, rule, rule.actionId)}</bdi> },
        ...Object.entries(rule.input).map(([k, v]) => ({
          label: <bdi>{fieldLabel(t, rule.origin === "builtin", k)}</bdi>,
          value: valueLabel(t, locale, v),
        })),
        { label: t("plugins.auto.runs"), value: rule.maxRuns.toLocaleString(locale) },
        { label: t("plugins.auto.until"), value: new Date(rule.expiresAt).toLocaleString(locale) },
      ]}
    />
  );
}

export function AutomationWizard({
  target,
  item,
  support,
  rules: initial,
  observer,
  owner,
  close,
  refresh,
}: {
  target: PluginTarget;
  item: PluginInstallation;
  support: AutomationSupport;
  rules: Subscription[];
  observer: RefObject<((rules: Subscription[]) => void) | null>;
  owner: AbortSignal;
  close: () => void;
  refresh: () => void;
}) {
  const t = useT(),
    locale = useLocale();
  const overlays = useOverlays();
  const [rules, setRules] = useState(initial);
  useEffect(() => {
    observer.current = setRules;
    return () => {
      observer.current = null;
    };
  }, [observer]);
  const [step, setStep] = useState<"when" | "what" | "review">("when");
  const [trigger, setTrigger] = useState<Trigger>(support.turnEnd ? "turn-end" : "automatic-success");
  const [id, select] = useState(""),
    [filter, search] = useState("");
  const [action, choose] = useState(support.actionIds[0] ?? "");
  const [form, setForm] = useState<ActionForm>();
  const [input, setInput] = useState<Controls>({});
  const [runs, setRuns] = useState(1),
    [hours, setHours] = useState(24);
  const [review, setReview] = useState<Review>();
  const [expired, setExpired] = useState(false);
  const { failure, busy, perform, clearFailure } = usePluginMutation();
  const [fieldError, setFieldError] = useState<string>();
  const mounted = useRef(false);
  const agents = useVisibleHostTree((s) => s.agents),
    plans = useVisibleHostTree((s) => s.schedules);
  const choices = automationChoices(target.address, agents, plans, t, locale)[trigger];
  const selected = choices.find((choice) => choice.id === id);
  const filtered = choices.filter((choice) =>
    choice.title.toLocaleLowerCase(locale).includes(filter.trim().toLocaleLowerCase(locale)),
  );
  const previous = rules.find((r) => r.trigger === trigger && triggerId(r) === id);
  const changed = !!review && review.replacing !== (previous?.authorizationId ?? null);
  const workspace = target.workspaceName || target.workspaceId;
  const request = automationRequest(form, trigger, selected, item.installationId, input, runs, hours);
  const title = pluginTitle(t, item.origin, item.title);
  useEffect(() => {
    mounted.current = true;
    const signal = AbortSignal.any([owner, target.session]);
    if (signal.aborted) close();
    const dismiss = () => close();
    signal.addEventListener("abort", dismiss, { once: true });
    return () => {
      mounted.current = false;
      signal.removeEventListener("abort", dismiss);
    };
  }, [close, owner, target.session]);
  // Never describe every action just to populate the picker.
  useEffect(() => {
    if (step !== "what" || form?.id === action || fieldError) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, owner, target.session]);
    void target.api
      .describe(target.workspaceId, item.installationId, action, signal)
      .then((description) => {
        if (signal.aborted) return;
        const next = actionForm(item, action, description);
        setInput(next.defaults);
        setForm(next);
      })
      .catch((e) => {
        if (!signal.aborted) setFieldError(e instanceof Error ? e.message : "offline");
      });
    return () => controller.abort();
  }, [step, form?.id, action, target, item, owner, fieldError]);

  useEffect(() => {
    if (!review) return;
    const timer = setTimeout(() => setExpired(true), Math.max(0, review.confirmBefore - Date.now()));
    return () => clearTimeout(timer);
  }, [review]);

  const go = (next: typeof step) => {
    clearFailure();
    setReview(undefined);
    setExpired(false);
    setStep(next);
  };
  const active = () => mounted.current && !owner.aborted && !target.session.aborted;
  const next = () => {
    if (!selected || busy || !active()) return;
    if (step === "when") {
      go("what");
      return;
    }
    if (step === "what" && request && form?.id === action) {
      void perform(async () => {
        const response =
          "agentId" in request
            ? await target.api.reviewTurnHook(target.workspaceId, request, owner)
            : await target.api.reviewAutomation(target.workspaceId, request, owner);
        if (!active()) return;
        verifyReview(response, item, trigger, selected, previous);
        setReview(response);
        setStep("review");
      });
      return;
    }
    if (!review || expired || failure || changed) return;
    void perform(async () => {
      if (review.confirmBefore <= Date.now()) throw Error("consent_expired");
      const { handle, requestDigest, workspaceId } = review;
      const result = await sendPlugin(
        target,
        review.trigger === "turn-end" ? "plugin.hook.approve" : "plugin.automation.approve",
        { handle, requestDigest, workspaceId },
      );
      if (!result.authorizationId) throw Error("outcome_unknown");
      if (!active()) return;
      refresh();
      close();
      overlays.toast(t("plugins.auto.added"), { kind: "ok" });
    });
  };
  const blocked =
    !selected ||
    (step === "what" && (!request || action !== form?.id)) ||
    (step === "review" && (!review || expired || !!failure || changed));
  return (
    <div className="wiz-form plugin-auto-form">
      <WizardStep stepKey={step}>
        {step === "when" ? (
          <>
            <WizardHead title={t("plugins.auto.when")} sub={<bdi>{workspace}</bdi>} />
            <WizardOptionGroup label={t("plugins.auto.when")} layout="grid">
              {(["turn-end", "automatic-success"] as const).map((kind) =>
                (kind === "turn-end" ? support.turnEnd : support.scheduleSuccess) ? (
                  <WizardOptionCard
                    key={kind}
                    icon={kind === "turn-end" ? "agent" : "calendar"}
                    title={triggerLabel(t, kind)}
                    selected={trigger === kind}
                    onSelect={() => {
                      if (kind !== trigger) {
                        setTrigger(kind);
                        select("");
                        search("");
                      }
                    }}
                  />
                ) : null,
              )}
            </WizardOptionGroup>
            {choices.length > 6 || filter ? (
              <input
                className="input"
                type="search"
                placeholder={t("plugins.auto.filter")}
                aria-label={t("plugins.auto.filter")}
                value={filter}
                onChange={(e) => {
                  select("");
                  search(e.target.value);
                }}
              />
            ) : null}
            {!filtered.length ? (
              <span role="status">
                {t(
                  !choices.length
                    ? trigger === "turn-end"
                      ? "plugins.auto.noAgent"
                      : "plugins.auto.noPlan"
                    : "composer.trigger.none",
                )}
              </span>
            ) : (
              <WizardOptionGroup label={t("plugins.auto.target")} cls="plugin-auto-choices">
                {filtered.map((choice) => (
                  <WizardOptionCard
                    compact
                    key={choice.id}
                    selected={choice.id === id}
                    onSelect={() => select(choice.id)}
                    title={<bdi>{choice.title}</bdi>}
                    description={
                      <>
                        {choice.detail} · <bdi>{choice.id}</bdi>
                      </>
                    }
                  />
                ))}
              </WizardOptionGroup>
            )}
          </>
        ) : step === "what" ? (
          <div inert={busy} className="plugin-stack">
            <WizardHead
              title={t("plugins.auto.what")}
              sub={
                <bdi>
                  {title} · {selected?.title}
                </bdi>
              }
            />
            <WizardOptionGroup label={t("plugins.auto.action")} layout="grid">
              {support.actionIds.map((key) => (
                <WizardOptionCard
                  key={key}
                  compact
                  title={actionLabel(t, item, key)}
                  selected={key === action}
                  disabled={busy}
                  onSelect={() => {
                    if (key !== action) {
                      choose(key);
                      setForm(undefined);
                      setFieldError(undefined);
                      clearFailure();
                    }
                  }}
                />
              ))}
            </WizardOptionGroup>
            {form?.id === action ? (
              <ActionFields form={form} builtin={item.origin === "builtin"} input={input} change={setInput} />
            ) : fieldError ? (
              <PluginProblem reason={fieldError} refresh={() => setFieldError(undefined)} />
            ) : (
              <span role="status">{t("common.loading")}</span>
            )}
            <div className="plugin-line">
              <NumberField label={t("plugins.auto.runs")} value={runs} min={1} max={24} change={setRuns} />
              <NumberField label={t("plugins.auto.hours")} value={hours} min={1} max={168} change={setHours} />
            </div>
            <span className="plugin-caption">{t("plugins.auto.limits")}</span>
            {form && !request && selected ? (
              <span className="plugin-warning" role="status">
                {t("plugins.auto.invalid")}
              </span>
            ) : null}
          </div>
        ) : review ? (
          <>
            <WizardHead title={t("plugins.auto.review")} sub={triggerLabel(t, review.trigger)} />
            {previous && !changed ? (
              <div className="plugin-warning" role="status">
                {t("plugins.auto.replaces")} <bdi>{pluginTitle(t, previous.origin, previous.title)}</bdi> ·{" "}
                {actionLabel(t, previous, previous.actionId)} · <code>{previous.authorizationId}</code>
              </div>
            ) : null}
            <AutomationFacts rule={review} name={selected?.title || id} workspace={workspace} />
            <span className="plugin-caption">
              {t("plugins.auto.scope")} {t("plugins.auto.limits")}
            </span>
          </>
        ) : null}
        {(step !== "when" && !selected) || changed ? (
          <PluginProblem reason="scope_changed" />
        ) : expired ? (
          <PluginProblem reason="consent_expired" />
        ) : failure ? (
          <PluginProblem reason={failure} />
        ) : null}
      </WizardStep>
      <WizardFooter
        primaryType="button"
        onCancel={close}
        cancelDisabled={busy}
        primaryBusy={busy}
        backDisabled={busy}
        onBack={step === "when" ? undefined : () => go(step === "what" ? "when" : "what")}
        primaryLabel={
          step === "when"
            ? t("wizard.next")
            : step === "what"
              ? t("plugins.auto.review")
              : t(review?.replacing ? "plugins.auto.replace" : "plugins.auto.allow")
        }
        primaryArrow={step !== "review"}
        primaryDisabled={blocked || busy}
        onPrimary={next}
      />
    </div>
  );
}
