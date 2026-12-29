// Guided Companion Trigger Creation / Edit Wizard (.dlg.wiz):
// supports schedule, ramulus_event, filesystem, webhook, and MCP server event sources,
// debounce/coalesce/cooldown/overlap, quietHoursPolicy, grantCap, filter/fields, and instructionBrief.
import {
  COMPANION_ALERT_EVENTS,
  COMPANION_ALERT_FIELDS,
  COMPANION_EVENT_PRESETS,
  companionNotificationPolicy,
  companionQuietPreview,
} from "@ramulus/companion";
import type {
  CompanionInstanceConfig,
  CompanionTriggerRule,
  CompanionTriggerRuleInput,
  CompanionTriggerSource,
  HostCompanionDefaults,
  LibraryEntry,
  Workspace,
} from "@ramulus/core";
import { canonicalScheduleTimeZone, nextOccurrence, ScheduleCadence } from "@ramulus/core";
import { useState } from "react";
import { weekName } from "../destinations/plan-time.ts";
import { useEnsureDeferredSnapshot, useHostTree } from "../host.tsx";
import { useLocale, useT } from "../i18n.tsx";
import { Icon, type IconName } from "../icons.tsx";
import type { ShellApi } from "../shell/api.ts";
import { useShell } from "../shell/context.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import {
  WizardFacts,
  WizardFooter,
  WizardHead,
  WizardOptionCard,
  WizardOptionGroup,
  WizardRail,
  WizardSection,
  WizardStep,
  WizardToggleList,
  WizardToggleRow,
} from "../ui/Wizard.tsx";
import { reminderEventLabel, reminderSourceLabel, reminderState } from "./reminder-status.ts";
import { useCompanionNotifications, useCompanionTriggers, useSelectedCompanionConfig } from "./use-companion.ts";

type SourceType = CompanionTriggerSource["type"];

const SOURCE_TYPES: Array<{
  type: SourceType;
  icon: IconName;
  labelKey:
    | "companion.trigger.channel.ramulus_event"
    | "companion.trigger.channel.filesystem"
    | "companion.trigger.channel.schedule"
    | "companion.trigger.channel.webhook"
    | "companion.trigger.channel.mcp";
}> = [
  { type: "ramulus_event", icon: "bolt", labelKey: "companion.trigger.channel.ramulus_event" },
  { type: "filesystem", icon: "folder", labelKey: "companion.trigger.channel.filesystem" },
  { type: "schedule", icon: "calendarClock", labelKey: "companion.trigger.channel.schedule" },
  { type: "webhook", icon: "globe", labelKey: "companion.trigger.channel.webhook" },
  { type: "mcp", icon: "server", labelKey: "companion.trigger.channel.mcp" },
];

const TRIGGER_STARTERS: ReadonlyArray<{
  id: "digest" | "agentAlert" | "fileWatch" | "webhook";
  icon: IconName;
  sourceType: SourceType;
  titleKey:
    | "companion.triggers.starter.digest.title"
    | "companion.triggers.starter.agentAlert.title"
    | "companion.triggers.starter.fileWatch.title"
    | "companion.triggers.starter.webhook.title";
  descKey:
    | "companion.triggers.starter.digest.desc"
    | "companion.triggers.starter.agentAlert.desc"
    | "companion.triggers.starter.fileWatch.desc"
    | "companion.triggers.starter.webhook.desc";
}> = [
  {
    id: "digest",
    icon: "calendarClock",
    sourceType: "schedule",
    titleKey: "companion.triggers.starter.digest.title",
    descKey: "companion.triggers.starter.digest.desc",
  },
  {
    id: "agentAlert",
    icon: "bolt",
    sourceType: "ramulus_event",
    titleKey: "companion.triggers.starter.agentAlert.title",
    descKey: "companion.triggers.starter.agentAlert.desc",
  },
  {
    id: "fileWatch",
    icon: "folder",
    sourceType: "filesystem",
    titleKey: "companion.triggers.starter.fileWatch.title",
    descKey: "companion.triggers.starter.fileWatch.desc",
  },
  {
    id: "webhook",
    icon: "globe",
    sourceType: "webhook",
    titleKey: "companion.triggers.starter.webhook.title",
    descKey: "companion.triggers.starter.webhook.desc",
  },
];

function defaultCadence(trigger?: CompanionTriggerRule | null): ScheduleCadence {
  if (trigger?.source.type === "schedule") return trigger.source.cadence;
  return { kind: "daily", hour: 9, minute: 0 };
}

function QuietSummary({
  source,
  policy,
  defaults,
  config,
}: {
  source: CompanionTriggerSource;
  policy: CompanionTriggerRule["quietHoursPolicy"];
  defaults: HostCompanionDefaults | null;
  config: CompanionInstanceConfig | null;
}) {
  const t = useT();
  if (!config || !defaults || config.hostId !== defaults.hostId) {
    return <p className="muted">{t("companion.trigger.quietUnknown")}</p>;
  }
  const scheduled = source.type === "schedule";
  const at = scheduled ? nextOccurrence(source.cadence, source.timeZone, Date.now()) : Date.now();
  const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const preview = companionQuietPreview(defaults, config, at, localZone);
  if (!preview) return <p className="muted">{t("companion.trigger.quietOff")}</p>;
  if (preview === "manual") {
    return (
      <div className="notice" role="status">
        <span>
          {t("companion.trigger.quietManual")} {t(`companion.trigger.policyHint.${policy}`)}
        </span>
      </div>
    );
  }
  const { time, start, end, timeZone, conflict } = preview;
  const hours = defaults.quietHours;
  return (
    <>
      <div className="muted">
        {start && end ? t("companion.trigger.localHours", { start, end, zone: localZone }) : null}
        {timeZone !== localZone || !start || !end ? (
          <div>{t("companion.cfg.quietHostSummary", { start: hours.start, end: hours.end, tz: timeZone })}</div>
        ) : null}
      </div>
      {scheduled && conflict ? (
        <div className="notice" role="status">
          <Icon name="info" cls="sm" />
          <span>
            {policy === "defer_digest" && end
              ? t("companion.trigger.quietConflict", { time, end })
              : `${t("companion.trigger.quietAt", { time })} ${t(`companion.trigger.policyHint.${policy}`)}`}
          </span>
        </div>
      ) : null}
    </>
  );
}

interface CompanionTriggerWizardProps {
  companionId: string;
  initialTrigger?: CompanionTriggerRule | null | undefined;
  onCancel: () => void;
  onSaved: () => void;
}

function CompanionTriggerWizard({ companionId, initialTrigger, onCancel, onSaved }: CompanionTriggerWizardProps) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const { upsertTrigger } = useCompanionTriggers(companionId, false);
  const { config, error: configError, refresh: reloadConfig } = useSelectedCompanionConfig(companionId);
  const defaults = useHostTree((s) => {
    const source =
      config &&
      s.hostSources?.find((item) => item.host?.id === config.hostId && item.host.dataEpoch === config.dataEpoch);
    return source && api.host.directory?.hostState
      ? (api.host.directory.hostState(source.key)?.companionDefaults ?? null)
      : s.companionDefaults?.hostId === config?.hostId
        ? s.companionDefaults
        : null;
  });
  useEnsureDeferredSnapshot(initialTrigger?.source.type === "schedule", "activity");
  const schedules = useHostTree((s) => s.schedules);
  const existingState =
    initialTrigger && config ? reminderState(initialTrigger, schedules, config.status, t, locale) : null;

  const workspaces = Object.values(api.host.getState().workspaces ?? {}) as Workspace[];

  const mcpEntries = useHostTree((state) => state.library).filter(
    (entry): entry is LibraryEntry & { resource: Extract<LibraryEntry["resource"], { kind: "mcp" }> } =>
      entry.resource.kind === "mcp",
  );

  const [step, setStep] = useState(0);
  const notifications = useCompanionNotifications(step >= 2 ? companionId : null, false);
  const policy = companionNotificationPolicy(companionId, notifications.rules);
  const delivery = notifications.loading
    ? t("common.loading")
    : notifications.error || !config || !defaults || configError
      ? t("companion.notify.unknown")
      : policy.muted
        ? t("companion.notify.chatOnly")
        : (config.paceOverride ?? defaults.defaultPace) === "urgent"
          ? t("companion.notify.urgentOnly")
          : t("companion.notify.chatAndAlerts");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [title, setTitle] = useState(initialTrigger?.title ?? "");
  const [enabled, setEnabled] = useState(initialTrigger?.enabled ?? true);
  const [sourceType, setSourceType] = useState<SourceType>(initialTrigger?.source.type ?? "ramulus_event");

  useEnsureDeferredSnapshot(sourceType === "mcp", "library");

  // Schedule state
  const initCadence = defaultCadence(initialTrigger);
  const [cadenceKind, setCadenceKind] = useState<ScheduleCadence["kind"]>(initCadence.kind);
  const [cadenceHour, setCadenceHour] = useState("hour" in initCadence ? initCadence.hour : 9);
  const [cadenceMinute, setCadenceMinute] = useState(initCadence.minute);
  const [cadenceWeekday, setCadenceWeekday] = useState(initCadence.kind === "weekly" ? initCadence.weekday : 1);
  const [timeZone, setTimeZone] = useState(
    initialTrigger?.source.type === "schedule"
      ? initialTrigger.source.timeZone
      : Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
  );
  const [missedPolicy, setMissedPolicy] = useState<"skip" | "catchup">(
    initialTrigger?.source.type === "schedule" ? initialTrigger.source.missedPolicy : "skip",
  );

  // Ramulus event state
  const eventOptions = new Set<string>(COMPANION_EVENT_PRESETS);
  if (initialTrigger?.source.type === "ramulus_event") {
    for (const type of initialTrigger.source.eventTypes) eventOptions.add(type);
  }
  const [ramulusEvents, setRamulusEvents] = useState<string[]>(
    initialTrigger?.source.type === "ramulus_event" ? initialTrigger.source.eventTypes : ["agent.failed"],
  );

  // Filesystem state
  const [fsWorkspaceId, setFsWorkspaceId] = useState<string>(
    initialTrigger?.source.type === "filesystem"
      ? (initialTrigger.source.workspaceId ?? "")
      : (workspaces[0]?.id ?? ""),
  );
  const [fsBasePath, setFsBasePath] = useState(
    initialTrigger?.source.type === "filesystem" ? initialTrigger.source.basePath : (workspaces[0]?.path ?? "."),
  );
  const [fsGlobsText, setFsGlobsText] = useState(
    initialTrigger?.source.type === "filesystem" ? initialTrigger.source.globs.join(", ") : "**/*.ts, **/*.md",
  );

  // Webhook state
  const [webhookAuthKind, setWebhookAuthKind] = useState<"hmac_sha256" | "bearer">(
    initialTrigger?.source.type === "webhook" ? initialTrigger.source.authKind : "hmac_sha256",
  );
  const [webhookSecretId, setWebhookSecretId] = useState(
    initialTrigger?.source.type === "webhook" ? initialTrigger.source.secretCredentialId : "webhook-default",
  );
  const [offlinePolicy, setOfflinePolicy] = useState<"reject_503" | "relay_buffer">(
    initialTrigger?.source.type === "webhook" ? initialTrigger.source.offlinePolicy : "relay_buffer",
  );

  // MCP server event state
  const [mcpServerName, setMcpServerName] = useState(
    initialTrigger?.source.type === "mcp" ? initialTrigger.source.serverName : "",
  );
  const [mcpLibraryEntryId, setMcpLibraryEntryId] = useState<string | null>(
    initialTrigger?.source.type === "mcp" ? initialTrigger.source.libraryEntryId : null,
  );
  const [mcpEventKind, setMcpEventKind] = useState(
    initialTrigger?.source.type === "mcp" ? initialTrigger.source.eventKind : "*",
  );

  // Filter & fields
  const [filterJsonText, setFilterJsonText] = useState(
    initialTrigger?.filter ? JSON.stringify(initialTrigger.filter, null, 2) : "",
  );
  const [customFields, setCustomFields] = useState<string | null>(
    initialTrigger ? initialTrigger.fields.join(", ") : null,
  );
  const fieldsText = customFields ?? (sourceType === "ramulus_event" ? COMPANION_ALERT_FIELDS.join(", ") : "");

  // Anti-storm & Policy
  const [debounceMs, setDebounceMs] = useState(initialTrigger?.debounceMs ?? 1000);
  const [coalesceWindowSec, setCoalesceWindowSec] = useState(initialTrigger?.coalesceWindowSec ?? 5);
  const [cooldownSec, setCooldownSec] = useState(initialTrigger?.cooldownSec ?? 15);
  const [overlap, setOverlap] = useState<CompanionTriggerRule["overlap"]>(initialTrigger?.overlap ?? "merge");
  const [quietHoursPolicy, setQuietHoursPolicy] = useState<CompanionTriggerRule["quietHoursPolicy"]>(
    initialTrigger?.quietHoursPolicy ?? "defer_digest",
  );
  const [grantCap, setGrantCap] = useState<CompanionTriggerRule["grantCap"]>(
    initialTrigger?.grantCap ?? "readonly_triage",
  );
  const [instructionBrief, setInstructionBrief] = useState(initialTrigger?.instructionBrief ?? "");

  const steps = [
    { id: "kind", label: t("companion.trigger.step.kind") },
    { id: "source", label: t("companion.trigger.step.source") },
    { id: "policy", label: t("companion.trigger.step.policy") },
    { id: "review", label: t("companion.create.stepReview") },
  ];

  const buildCadence = (): ScheduleCadence => {
    const h = Math.max(0, Math.min(23, Number(cadenceHour) || 0));
    const m = Math.max(0, Math.min(59, Number(cadenceMinute) || 0));
    switch (cadenceKind) {
      case "hourly":
        return { kind: "hourly", minute: m };
      case "weekdays":
        return { kind: "weekdays", hour: h, minute: m };
      case "weekly":
        return { kind: "weekly", weekday: Math.max(0, Math.min(6, Number(cadenceWeekday) || 0)), hour: h, minute: m };
      case "daily":
        return { kind: "daily", hour: h, minute: m };
    }
  };

  const buildSource = (): CompanionTriggerSource => {
    switch (sourceType) {
      case "schedule":
        return {
          type: "schedule",
          scheduleId: initialTrigger?.source.type === "schedule" ? initialTrigger.source.scheduleId : null,
          cadence: buildCadence(),
          timeZone: timeZone.trim() || "UTC",
          missedPolicy,
        };
      case "ramulus_event":
        return {
          ...(initialTrigger?.source.type === "ramulus_event" ? initialTrigger.source : {}),
          type: "ramulus_event",
          eventTypes: ramulusEvents,
        };
      case "filesystem":
        return {
          type: "filesystem",
          workspaceId: fsWorkspaceId || null,
          basePath: fsBasePath.trim() || ".",
          globs: fsGlobsText
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean),
        };
      case "webhook":
        return {
          type: "webhook",
          authKind: webhookAuthKind,
          secretCredentialId: webhookSecretId.trim() || "webhook-default",
          relayPublicHookId: initialTrigger?.source.type === "webhook" ? initialTrigger.source.relayPublicHookId : null,
          offlinePolicy,
        };
      case "mcp": {
        const name = mcpServerName.trim();
        const matched = mcpEntries.find((e) => e.resource.name.toLowerCase() === name.toLowerCase());
        return {
          type: "mcp",
          serverName: name,
          eventKind: mcpEventKind.trim() || "*",
          libraryEntryId: matched?.id ?? mcpLibraryEntryId,
        };
      }
    }
  };

  const source = buildSource();
  const goStep = (next: number) => {
    setError(null);
    if (next > 0 && !title.trim()) {
      setError(t("common.nameRequired"));
      return;
    }
    if (next > 1) {
      if (sourceType === "schedule") {
        try {
          if (!timeZone.trim()) throw new RangeError();
          canonicalScheduleTimeZone(timeZone.trim());
          ScheduleCadence.parse({
            kind: cadenceKind,
            hour: cadenceHour,
            minute: cadenceMinute,
            weekday: cadenceWeekday,
          });
        } catch {
          setError(t("plans.invalidTime"));
          return;
        }
      }
      if (sourceType === "ramulus_event" && ramulusEvents.length === 0) {
        setError(t("companion.trigger.selectEvent"));
        return;
      }
      if (sourceType === "filesystem" && !fsGlobsText.trim()) {
        setError(t("companion.trigger.errGlobsRequired"));
        return;
      }
      if (sourceType === "mcp" && !mcpServerName.trim()) {
        setError(t("companion.trigger.errMcpRequired"));
        return;
      }
    }
    setStep(next);
  };

  const handleSave = async () => {
    setError(null);
    let parsedFilter: Record<string, unknown> | undefined;
    if (filterJsonText.trim()) {
      try {
        const obj = JSON.parse(filterJsonText);
        if (typeof obj === "object" && obj !== null && !Array.isArray(obj)) {
          parsedFilter = obj as Record<string, unknown>;
        } else {
          setError(t("companion.trigger.errFilterObj"));
          return;
        }
      } catch {
        setError(t("companion.trigger.errFilterJson"));
        return;
      }
    }

    const fields = fieldsText
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

    const payload: CompanionTriggerRuleInput = {
      ...(initialTrigger?.triggerId ? { triggerId: initialTrigger.triggerId } : {}),
      title: title.trim(),
      enabled,
      source,
      ...(parsedFilter ? { filter: parsedFilter } : {}),
      fields,
      debounceMs: Math.max(0, Number(debounceMs) || 0),
      coalesceWindowSec: Math.max(0, Number(coalesceWindowSec) || 0),
      cooldownSec: Math.max(0, Number(cooldownSec) || 0),
      overlap,
      quietHoursPolicy,
      untrustedSource: sourceType === "webhook" || sourceType === "mcp" || Boolean(initialTrigger?.untrustedSource),
      grantCap,
      notificationMode: initialTrigger?.notificationMode ?? "inherit",
      instructionBrief: instructionBrief.trim(),
    };

    setSaving(true);
    try {
      const outcome = await upsertTrigger(payload);
      if (outcome.error) {
        setError(outcome.error);
        return;
      }
      onSaved();
    } finally {
      setSaving(false);
    }
  };

  const toggleRamulusEvent = (ev: string) => {
    setRamulusEvents((prev) => (prev.includes(ev) ? prev.filter((x) => x !== ev) : [...prev, ev]));
  };

  return (
    <div className="companion-wiz-shell">
      <WizardRail steps={steps} current={step} onSelect={goStep} disabled={saving} />

      <WizardStep stepKey={step}>
        {step === 0 && (
          <>
            <WizardHead
              title={initialTrigger ? t("companion.trigger.edit") : t("companion.trigger.new")}
              sub={t("companion.triggers.plansBoundary")}
            />
            {!initialTrigger ? (
              <WizardSection title={t("companion.triggers.starterTitle")}>
                <WizardOptionGroup mode="radio" label={t("companion.triggers.starterTitle")}>
                  {TRIGGER_STARTERS.map((st) => (
                    <WizardOptionCard
                      key={st.id}
                      compact
                      selected={sourceType === st.sourceType && title === t(st.titleKey)}
                      onSelect={() => {
                        setSourceType(st.sourceType);
                        setCustomFields(null);
                        setGrantCap("readonly_triage");
                        setTitle(t(st.titleKey));
                        if (st.id === "digest") {
                          setCadenceKind("daily");
                          setCadenceHour(9);
                          setCadenceMinute(0);
                          setQuietHoursPolicy("defer_digest");
                          setInstructionBrief(t("companion.triggers.starter.digest.desc"));
                        } else if (st.id === "agentAlert") {
                          setRamulusEvents([...COMPANION_ALERT_EVENTS]);
                          setQuietHoursPolicy("urgent_breakthrough");
                          setInstructionBrief(t("companion.triggers.starter.agentAlert.brief"));
                        } else if (st.id === "fileWatch") {
                          setFsGlobsText("docs/**/*.md, README*.md");
                          setQuietHoursPolicy("defer_digest");
                          setInstructionBrief(t("companion.triggers.starter.fileWatch.desc"));
                        } else {
                          setQuietHoursPolicy("defer_digest");
                          setInstructionBrief(t("companion.triggers.starter.webhook.desc"));
                        }
                      }}
                      icon={st.icon}
                      title={t(st.titleKey)}
                      description={t(st.descKey)}
                    />
                  ))}
                </WizardOptionGroup>
              </WizardSection>
            ) : null}
            <WizardSection title={t("common.name")}>
              <input
                className="input"
                value={title}
                placeholder={t("companion.trigger.new")}
                onChange={(e) => setTitle(e.target.value)}
              />
            </WizardSection>
            <Disclosure
              summary={t("companion.cfg.sources")}
              trailing={t(`companion.trigger.channel.${sourceType}`)}
              open={!!initialTrigger}
            >
              <WizardOptionGroup label={t("companion.cfg.sources")}>
                {SOURCE_TYPES.map((opt) => (
                  <WizardOptionCard
                    key={opt.type}
                    compact
                    selected={sourceType === opt.type}
                    onSelect={() => setSourceType(opt.type)}
                    icon={opt.icon}
                    title={t(opt.labelKey)}
                  />
                ))}
              </WizardOptionGroup>
            </Disclosure>
          </>
        )}

        {step === 1 && (
          <>
            <WizardHead title={t(`companion.trigger.channel.${sourceType}`)} sub={title} />

            {sourceType === "schedule" && (
              <>
                <WizardSection title={t("companion.trigger.cadence")}>
                  <div className="seg">
                    {(["hourly", "daily", "weekdays", "weekly"] as const).map((c) => (
                      <button key={c} type="button" aria-pressed={cadenceKind === c} onClick={() => setCadenceKind(c)}>
                        {t(`companion.trigger.cadence.${c}`)}
                      </button>
                    ))}
                  </div>
                </WizardSection>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(120px, 1fr))", gap: 10 }}>
                  {cadenceKind !== "hourly" ? (
                    <WizardSection title={t("companion.trigger.hour")}>
                      <input
                        className="input num"
                        type="number"
                        min={0}
                        max={23}
                        aria-label={t("companion.trigger.hour")}
                        value={cadenceHour}
                        onChange={(e) => setCadenceHour(Number(e.target.value))}
                      />
                    </WizardSection>
                  ) : null}
                  <WizardSection title={t("companion.trigger.minute")}>
                    <input
                      className="input num"
                      type="number"
                      min={0}
                      max={59}
                      aria-label={t("companion.trigger.minute")}
                      value={cadenceMinute}
                      onChange={(e) => setCadenceMinute(Number(e.target.value))}
                    />
                  </WizardSection>
                  {cadenceKind === "weekly" ? (
                    <WizardSection title={t("companion.trigger.weekday")}>
                      <select
                        className="input"
                        value={cadenceWeekday}
                        aria-label={t("companion.trigger.weekday")}
                        onChange={(e) => setCadenceWeekday(Number(e.target.value))}
                      >
                        {[1, 2, 3, 4, 5, 6, 0].map((day) => (
                          <option key={day} value={day}>
                            {weekName(day, locale)}
                          </option>
                        ))}
                      </select>
                    </WizardSection>
                  ) : null}
                </div>
                <WizardSection title={t("companion.trigger.timeZone")}>
                  <input
                    className="input mono"
                    aria-label={t("companion.trigger.timeZone")}
                    value={timeZone}
                    onChange={(e) => setTimeZone(e.target.value)}
                  />
                </WizardSection>
                <WizardSection title={t("companion.trigger.missedPolicy")}>
                  <div className="seg">
                    <button
                      type="button"
                      aria-pressed={missedPolicy === "skip"}
                      onClick={() => setMissedPolicy("skip")}
                    >
                      {t("companion.trigger.missed.skip")}
                    </button>
                    <button
                      type="button"
                      aria-pressed={missedPolicy === "catchup"}
                      onClick={() => setMissedPolicy("catchup")}
                    >
                      {t("companion.trigger.missed.catchup")}
                    </button>
                  </div>
                </WizardSection>
              </>
            )}

            {sourceType === "ramulus_event" && (
              <WizardSection title={t("companion.trigger.channel.ramulus_event")}>
                <WizardToggleList>
                  {[...eventOptions].map((ev) => (
                    <WizardToggleRow
                      key={ev}
                      title={reminderEventLabel(ev, t)}
                      description={
                        ev === "agent.needs_approval" || ev === "approval.requested"
                          ? t(`companion.trigger.eventHint.${ev}`)
                          : undefined
                      }
                      checked={ramulusEvents.includes(ev)}
                      onChange={() => toggleRamulusEvent(ev)}
                    />
                  ))}
                </WizardToggleList>
              </WizardSection>
            )}

            {sourceType === "filesystem" && (
              <>
                {workspaces.length > 0 ? (
                  <WizardSection title={t("companion.trigger.workspace")}>
                    <select
                      className="input"
                      value={fsWorkspaceId}
                      onChange={(e) => {
                        const wsId = e.target.value;
                        setFsWorkspaceId(wsId);
                        const hit = workspaces.find((w) => w.id === wsId);
                        if (hit) setFsBasePath(hit.path);
                      }}
                    >
                      <option value="">{t("companion.trigger.customPath")}</option>
                      {workspaces.map((ws) => (
                        <option key={ws.id} value={ws.id}>
                          {ws.name} ({ws.path})
                        </option>
                      ))}
                    </select>
                  </WizardSection>
                ) : null}
                <WizardSection title={t("companion.dir.path")}>
                  <input className="input mono" value={fsBasePath} onChange={(e) => setFsBasePath(e.target.value)} />
                </WizardSection>
                <WizardSection title={t("companion.trigger.globs")}>
                  <input
                    className="input mono"
                    value={fsGlobsText}
                    placeholder="**/*.ts, **/*.md"
                    onChange={(e) => setFsGlobsText(e.target.value)}
                  />
                </WizardSection>
              </>
            )}

            {sourceType === "webhook" && (
              <>
                <WizardSection title={t("companion.trigger.webhook.authKind")}>
                  <div className="seg">
                    <button
                      type="button"
                      aria-pressed={webhookAuthKind === "hmac_sha256"}
                      onClick={() => setWebhookAuthKind("hmac_sha256")}
                    >
                      {t("companion.trigger.webhook.hmac")}
                    </button>
                    <button
                      type="button"
                      aria-pressed={webhookAuthKind === "bearer"}
                      onClick={() => setWebhookAuthKind("bearer")}
                    >
                      {t("companion.trigger.webhook.bearer")}
                    </button>
                  </div>
                </WizardSection>
                <WizardSection title={t("companion.trigger.vaultCredId")}>
                  <input
                    className="input mono"
                    value={webhookSecretId}
                    onChange={(e) => setWebhookSecretId(e.target.value)}
                  />
                </WizardSection>
                <WizardSection title={t("companion.trigger.webhook.offlinePolicy")}>
                  <div className="seg">
                    <button
                      type="button"
                      aria-pressed={offlinePolicy === "reject_503"}
                      onClick={() => setOfflinePolicy("reject_503")}
                    >
                      {t("companion.trigger.webhook.reject503")}
                    </button>
                    <button
                      type="button"
                      aria-pressed={offlinePolicy === "relay_buffer"}
                      onClick={() => setOfflinePolicy("relay_buffer")}
                    >
                      {t("companion.trigger.webhook.relayBuffer")}
                    </button>
                  </div>
                </WizardSection>
              </>
            )}

            {sourceType === "mcp" && (
              <>
                <WizardSection title={t("companion.trigger.mcp.server")}>
                  {mcpEntries.length > 0 ? (
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 8 }}>
                      {mcpEntries.map((entry) => {
                        const active = mcpServerName.trim().toLowerCase() === entry.resource.name.toLowerCase();
                        return (
                          <button
                            key={entry.id}
                            type="button"
                            className={`btn xs${active ? " primary" : ""}`}
                            onClick={() => {
                              setMcpServerName(entry.resource.name);
                              setMcpLibraryEntryId(entry.id);
                            }}
                          >
                            {entry.resource.name}
                          </button>
                        );
                      })}
                    </div>
                  ) : null}
                  <input
                    className="input mono"
                    value={mcpServerName}
                    placeholder={t("companion.trigger.mcp.serverPlaceholder")}
                    onChange={(e) => {
                      const next = e.target.value;
                      setMcpServerName(next);
                      const hit = mcpEntries.find((m) => m.resource.name.toLowerCase() === next.trim().toLowerCase());
                      setMcpLibraryEntryId(hit?.id ?? null);
                    }}
                  />
                </WizardSection>
                <WizardSection title={t("companion.trigger.mcp.eventKind")}>
                  <input
                    className="input mono"
                    value={mcpEventKind}
                    placeholder={t("companion.trigger.mcp.eventKindPlaceholder")}
                    onChange={(e) => setMcpEventKind(e.target.value)}
                  />
                </WizardSection>
              </>
            )}

            <Disclosure summary={t("companion.triggers.advancedSettings")}>
              <div style={{ display: "flex", flexDirection: "column", gap: 10, paddingTop: 8 }}>
                {sourceType === "ramulus_event" ? <span className="muted mono">{ramulusEvents.join(", ")}</span> : null}
                <WizardSection title={t("companion.trigger.fields")}>
                  <input
                    className="input mono"
                    value={fieldsText}
                    placeholder="repository.full_name, pull_request.title, sender.login"
                    onChange={(e) => setCustomFields(e.target.value)}
                  />
                </WizardSection>
                <WizardSection title={t("companion.trigger.filterJson")}>
                  <textarea
                    className="input mono"
                    rows={3}
                    value={filterJsonText}
                    placeholder='{"action": "opened"}'
                    onChange={(e) => setFilterJsonText(e.target.value)}
                  />
                </WizardSection>
              </div>
            </Disclosure>
          </>
        )}

        {step === 2 && (
          <>
            <WizardHead title={t("companion.cfg.quietHours")} sub={reminderSourceLabel(source, t, locale)} />
            <QuietSummary
              source={source}
              policy={quietHoursPolicy}
              defaults={defaults}
              config={configError ? null : config}
            />
            {configError ? (
              <button type="button" className="btn sm" onClick={() => void reloadConfig()}>
                {t("common.retry")}
              </button>
            ) : null}
            <WizardOptionGroup label={t("companion.cfg.quietHours")}>
              {(["defer_digest", "silence", "urgent_breakthrough"] as const).map((qp) => (
                <WizardOptionCard
                  key={qp}
                  compact
                  title={t(`companion.trigger.quietPolicy.${qp}`)}
                  selected={quietHoursPolicy === qp}
                  description={t(`companion.trigger.policyHint.${qp}`)}
                  onSelect={() => setQuietHoursPolicy(qp)}
                />
              ))}
            </WizardOptionGroup>
            <WizardSection title={t("companion.trigger.instructionBrief")}>
              <textarea
                className="input"
                rows={3}
                value={instructionBrief}
                onChange={(e) => setInstructionBrief(e.target.value)}
              />
            </WizardSection>
            <Disclosure summary={t("companion.triggers.advancedSettings")}>
              <div style={{ display: "flex", flexDirection: "column", gap: 12, paddingTop: 8 }}>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))", gap: 10 }}>
                  <WizardSection title={t("companion.trigger.debounce")}>
                    <input
                      className="input num"
                      type="number"
                      min={0}
                      value={debounceMs}
                      onChange={(e) => setDebounceMs(Number(e.target.value))}
                    />
                  </WizardSection>
                  <WizardSection title={t("companion.trigger.coalesce")}>
                    <input
                      className="input num"
                      type="number"
                      min={0}
                      value={coalesceWindowSec}
                      onChange={(e) => setCoalesceWindowSec(Number(e.target.value))}
                    />
                  </WizardSection>
                  <WizardSection title={t("companion.trigger.cooldown")}>
                    <input
                      className="input num"
                      type="number"
                      min={0}
                      value={cooldownSec}
                      onChange={(e) => setCooldownSec(Number(e.target.value))}
                    />
                  </WizardSection>
                </div>
                <WizardSection title={t("companion.trigger.overlap")}>
                  <div className="seg">
                    {(["merge", "queue", "skip"] as const).map((op) => (
                      <button key={op} type="button" aria-pressed={overlap === op} onClick={() => setOverlap(op)}>
                        {t(`companion.trigger.overlap.${op}`)}
                      </button>
                    ))}
                  </div>
                </WizardSection>
                <WizardSection title={t("companion.cfg.grants")}>
                  <WizardOptionGroup label={t("companion.cfg.grants")}>
                    <WizardOptionCard
                      compact
                      selected={grantCap === "readonly_triage"}
                      onSelect={() => setGrantCap("readonly_triage")}
                      title={t("companion.trigger.grantCap.readonly_triage")}
                    />
                    <WizardOptionCard
                      compact
                      selected={grantCap === "standard"}
                      onSelect={() => setGrantCap("standard")}
                      title={t("companion.trigger.grantCap.standard")}
                    />
                  </WizardOptionGroup>
                </WizardSection>
              </div>
            </Disclosure>
          </>
        )}

        {step === 3 && (
          <>
            <WizardHead title={t("companion.create.stepReview")} sub={title} />
            <WizardFacts
              items={[
                { label: t("companion.cfg.sources"), value: reminderSourceLabel(source, t, locale) },
                { label: t("companion.notify.title"), value: delivery },
                ...(!policy.muted && policy.effective?.outboundWebhookUrl
                  ? [
                      {
                        label: t("companion.notify.webhookTitle"),
                        value: new URL(policy.effective.outboundWebhookUrl).hostname,
                      },
                    ]
                  : []),
                { label: t("companion.cfg.quietHours"), value: t(`companion.trigger.quietPolicy.${quietHoursPolicy}`) },
                { label: t("companion.cfg.grants"), value: t(`companion.trigger.grantCap.${grantCap}`) },
              ]}
            />
            {notifications.error ? (
              <button type="button" className="btn sm" onClick={() => void notifications.refresh()}>
                {t("common.retry")}
              </button>
            ) : null}
            {instructionBrief.trim() ? <p>{instructionBrief.trim()}</p> : null}
            {enabled && !(source.type === "schedule" && existingState?.blocked) ? (
              <QuietSummary
                source={source}
                policy={quietHoursPolicy}
                defaults={defaults}
                config={configError ? null : config}
              />
            ) : null}
            <WizardToggleList>
              <WizardToggleRow
                title={t("companion.trigger.enable")}
                checked={enabled}
                onChange={setEnabled}
                description={source.type === "schedule" && existingState?.blocked ? existingState.label : undefined}
              />
            </WizardToggleList>
          </>
        )}

        {error ? (
          <p className="inline-err" role="alert">
            <Icon name="info" cls="xs" />
            <span>{error}</span>
          </p>
        ) : null}
      </WizardStep>

      <WizardFooter
        stepLabel={`${step + 1} / ${steps.length}`}
        backLabel={step > 0 ? t("companion.wizard.prev") : undefined}
        onBack={step > 0 ? () => goStep(step - 1) : undefined}
        backDisabled={saving}
        cancelLabel={step === 0 ? t("common.cancel") : undefined}
        onCancel={step === 0 ? onCancel : undefined}
        primaryType="button"
        primaryLabel={step < steps.length - 1 ? t("companion.wizard.next") : t("common.save")}
        primaryArrow={step < steps.length - 1}
        primaryDisabled={saving || (step === 3 && notifications.loading)}
        onPrimary={step < steps.length - 1 ? () => goStep(step + 1) : () => void handleSave()}
      />
    </div>
  );
}

export function openCompanionTriggerWizard(
  api: ShellApi,
  opts: {
    companionId: string;
    trigger?: CompanionTriggerRule | null;
    initialTrigger?: CompanionTriggerRule | null;
    onSaved?: () => void;
  },
) {
  const existing = opts.trigger ?? opts.initialTrigger ?? null;
  return api.overlays.dialog(
    (close) => (
      <CompanionTriggerWizard
        companionId={opts.companionId}
        initialTrigger={existing}
        onCancel={close}
        onSaved={() => {
          opts.onSaved?.();
          close();
        }}
      />
    ),
    {
      title: existing ? api.t("companion.trigger.edit") : api.t("companion.trigger.new"),
      cls: "wiz",
    },
  );
}
