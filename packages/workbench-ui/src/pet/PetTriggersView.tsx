import "./pet-dest-styles.ts";
import type { PetNotificationRule, PetRef, PetTriggerRule, PetTriggerRun } from "@ramulus/core";
import { useMemo, useState } from "react";
import { useConnectionOverview } from "../host/use-connection-state.ts";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { copyClientText } from "../platform-io.ts";
import { useShell } from "../shell/context.ts";
import { EmptyState } from "../ui/EmptyState.tsx";
import { PetOfflineBanner } from "./PetCreateWizard.tsx";
import { openPetTriggerWizard } from "./PetTriggerWizard.tsx";
import {
  rawPetId,
  resolvePetFromList,
  usePetNotifications,
  usePetSummary,
  usePetsDirectory,
  usePetTriggers,
} from "./use-pet.ts";

function formatShortDate(ts: number, locale?: string): string {
  try {
    return new Date(ts).toLocaleString(locale, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return String(ts);
  }
}

function formatTriggerSourceDetail(source: PetTriggerRule["source"]): string {
  const pad2 = (n: number) => String(n).padStart(2, "0");
  switch (source.type) {
    case "schedule": {
      const c = source.cadence;
      const clock = "hour" in c ? `${pad2(c.hour)}:${pad2(c.minute)}` : `:${pad2(c.minute)}`;
      const base = c.kind === "weekly" ? `weekly(d${c.weekday}) ${clock}` : `${c.kind} ${clock}`;
      return `${base} · ${source.timeZone}`;
    }
    case "filesystem":
      return `${source.basePath} (${source.globs.join(", ")})`;
    case "ramulus_event":
      return source.eventTypes.join(", ");
    case "mcp":
      return `${source.serverName} · ${source.eventKind}`;
    case "webhook":
      return `${source.authKind} · ${source.offlinePolicy}`;
  }
}

function triggerGroupFor(rule: PetTriggerRule): "watch" | "schedule" | "webhook" {
  switch (rule.source.type) {
    case "ramulus_event":
    case "filesystem":
      return "watch";
    case "schedule":
      return "schedule";
    case "webhook":
    case "mcp":
      return "webhook";
  }
}

export interface PetTriggersViewProps {
  petRef?: PetRef | null;
}

export function PetTriggersView({ petRef }: PetTriggersViewProps) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const conn = useConnectionOverview();

  const { allPets, primaryPet } = usePetsDirectory();
  const summaryState = usePetSummary(petRef);
  const pet = summaryState.pet ?? resolvePetFromList(allPets, petRef, primaryPet?.petId) ?? null;
  const petId = pet?.petId ?? (petRef ? rawPetId(petRef.petId) : null);

  const {
    triggers,
    runs,
    refresh,
    refreshRuns,
    enableTrigger,
    removeTrigger,
    testTrigger,
    previewTrigger,
    rotatePublicHook,
  } = usePetTriggers(petId);

  const { rules: notifyRules, deliveries, updateRule, testWebhook } = usePetNotifications(petId);

  const [sampleJsonMap, setSampleJsonMap] = useState<Record<string, string>>({});
  const [previewResultMap, setPreviewResultMap] = useState<Record<string, string>>({});
  const [openTesterId, setOpenTesterId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const grouped = useMemo(() => {
    const watch: PetTriggerRule[] = [];
    const schedule: PetTriggerRule[] = [];
    const webhook: PetTriggerRule[] = [];
    for (const rule of triggers) {
      const g = triggerGroupFor(rule);
      if (g === "watch") watch.push(rule);
      else if (g === "schedule") schedule.push(rule);
      else webhook.push(rule);
    }
    return [
      { key: "watch", label: t("pet.triggers.group.watch"), items: watch },
      { key: "schedule", label: t("pet.trigger.channel.schedule"), items: schedule },
      { key: "webhook", label: t("pet.triggers.group.webhook"), items: webhook },
    ];
  }, [t, triggers]);

  const titleByTriggerId = useMemo(() => {
    const map = new Map<string, string>();
    for (const tr of triggers) map.set(tr.triggerId, tr.title);
    return map;
  }, [triggers]);

  if (!pet) return null;

  const handlePreview = async (ruleId: string) => {
    setErrorMsg(null);
    let payload: Record<string, unknown> = {};
    const raw = sampleJsonMap[ruleId] ?? "{}";
    if (raw.trim()) {
      try {
        payload = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        setErrorMsg(t("pet.trigger.invalidJson"));
        return;
      }
    }
    setBusyId(ruleId);
    try {
      const res = await previewTrigger(ruleId, payload);
      setPreviewResultMap((prev) => ({
        ...prev,
        [ruleId]: JSON.stringify(res, null, 2),
      }));
    } finally {
      setBusyId(null);
    }
  };

  const handleTestRun = async (ruleId: string) => {
    setErrorMsg(null);
    let payload: Record<string, unknown> = {};
    const raw = sampleJsonMap[ruleId] ?? "{}";
    if (raw.trim()) {
      try {
        payload = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        setErrorMsg(t("pet.trigger.invalidJson"));
        return;
      }
    }
    setBusyId(ruleId);
    try {
      const res = await testTrigger(ruleId, payload);
      if (res.error) setErrorMsg(res.error);
      else await refreshRuns();
    } finally {
      setBusyId(null);
    }
  };

  const handleRemove = async (rule: PetTriggerRule) => {
    const ok = await api.overlays.confirm({
      title: t("pet.trigger.remove"),
      body: rule.title,
      ok: t("common.delete"),
      danger: true,
    });
    if (!ok) return;
    const res = await removeTrigger(rule.triggerId);
    if (res.error) setErrorMsg(res.error);
  };

  return (
    <div className="pet-doc-scroll">
      <div className="pet-doc">
        {!conn.online ? (
          <PetOfflineBanner message={conn.tipText || conn.statusText || t("pet.hostOfflineBanner")} />
        ) : null}

        <header className="pet-page-head">
          <div>
            <div className="eyebrow">
              <Icon name="bolt" cls="xs" />
              <span>{t("pet.view.triggers")}</span>
            </div>
            <h1>{t("pet.triggers")}</h1>
            <p className="lead">{t("pet.cfg.sources")}</p>
          </div>
          <div className="pet-page-head-acts">
            <button type="button" className="btn sm" onClick={() => void refresh()}>
              <Icon name="reload" cls="xs" />
              <span>{t("pet.action.refresh")}</span>
            </button>
            <button
              type="button"
              className="btn primary sm"
              onClick={() => openPetTriggerWizard(api, { petId: pet.petId, onSaved: () => void refresh() })}
            >
              <Icon name="plus" cls="xs" />
              <span>{t("pet.trigger.new")}</span>
            </button>
          </div>
        </header>

        {errorMsg ? (
          <div className="notice err">
            <span>{errorMsg}</span>
            <button type="button" className="btn xs ghost" onClick={() => setErrorMsg(null)}>
              {t("common.close")}
            </button>
          </div>
        ) : null}

        {triggers.length === 0 ? (
          <EmptyState
            surface="stage"
            scene="pet-companion"
            title={t("pet.trigger.empty")}
            body={t("pet.triggers.emptyLead")}
            actions={
              <button
                type="button"
                className="btn sm primary"
                onClick={() => openPetTriggerWizard(api, { petId: pet.petId, onSaved: () => void refresh() })}
              >
                <Icon name="plus" cls="xs" />
                <span>{t("pet.trigger.new")}</span>
              </button>
            }
          />
        ) : (
          <div className="pet-trigger-groups">
            {grouped
              .filter((group) => group.items.length > 0)
              .map((group) => (
                <section key={group.key} className="pet-studio-section">
                  <div className="pet-section-head">
                    <h2>{group.label}</h2>
                    <span className="tag num">{group.items.length}</span>
                  </div>

                  {group.items.length === 0 ? (
                    <div className="pet-card is-subtle">
                      <span className="muted" style={{ fontSize: "var(--text-meta)" }}>
                        {t("pet.trigger.empty")}
                      </span>
                    </div>
                  ) : (
                    group.items.map((rule) => {
                      const testerOpen = openTesterId === rule.triggerId;
                      const sourceDetail = formatTriggerSourceDetail(rule.source);

                      return (
                        <article key={rule.triggerId} className="pet-trigger-card">
                          <div className="pet-trigger-head">
                            <div className="pet-trigger-title">
                              <b>{rule.title}</b>
                              <span className="tag">{t(`pet.trigger.channel.${rule.source.type}`)}</span>
                              <span className="tag">{t(`pet.trigger.grantCap.${rule.grantCap}`)}</span>
                              <span className="tag">{t(`pet.trigger.health.${rule.health}`)}</span>
                            </div>
                            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                              <button
                                type="button"
                                role="switch"
                                className="switch"
                                aria-checked={rule.enabled}
                                aria-label={rule.title}
                                onClick={() => void enableTrigger(rule.triggerId, !rule.enabled)}
                              />
                              <button
                                type="button"
                                className="btn xs ghost"
                                onClick={() => setOpenTesterId(testerOpen ? null : rule.triggerId)}
                              >
                                <Icon name="play" cls="xs" />
                                <span>{t("pet.trigger.test")}</span>
                              </button>
                              <button
                                type="button"
                                className="btn xs ghost"
                                onClick={() =>
                                  openPetTriggerWizard(api, {
                                    petId: pet.petId,
                                    trigger: rule,
                                    onSaved: () => void refresh(),
                                  })
                                }
                              >
                                <Icon name="edit" cls="xs" />
                                <span>{t("common.edit")}</span>
                              </button>
                              <button
                                type="button"
                                className="btn xs danger ghost"
                                onClick={() => void handleRemove(rule)}
                              >
                                <Icon name="trash" cls="xs" />
                              </button>
                            </div>
                          </div>

                          <div className="pet-trigger-meta">
                            <span className="mono">{sourceDetail}</span>
                            <span>·</span>
                            <span>
                              {t("pet.trigger.debounce")}: {rule.debounceMs}ms
                            </span>
                            <span>·</span>
                            <span>
                              {t("pet.trigger.cooldown")}: {rule.cooldownSec}s
                            </span>
                            <span>·</span>
                            <span>{t(`pet.trigger.quietPolicy.${rule.quietHoursPolicy}`)}</span>
                          </div>

                          {rule.instructionBrief ? (
                            <p style={{ fontSize: "var(--text-meta)", color: "var(--secondary)" }}>
                              {rule.instructionBrief}
                            </p>
                          ) : null}

                          {rule.source.type === "webhook" ? (
                            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                              <div className="pet-trigger-url-box">
                                <span className="muted" style={{ flex: "none" }}>
                                  {t("pet.trigger.webhook.localUrl")}:
                                </span>
                                <code>{`/api/hooks/pet/${rule.triggerId}`}</code>
                                <button
                                  type="button"
                                  className="btn xs ghost"
                                  onClick={() => {
                                    void copyClientText(`/api/hooks/pet/${rule.triggerId}`, api.platform);
                                    api.overlays.toast(t("common.copy"), { kind: "ok" });
                                  }}
                                >
                                  <Icon name="copy" cls="xs" />
                                </button>
                              </div>
                              <div className="pet-trigger-url-box">
                                <span className="muted" style={{ flex: "none" }}>
                                  {t("pet.trigger.webhook.relayUrl")}:
                                </span>
                                <code>
                                  {rule.source.relayPublicHookId
                                    ? `/hooks/${rule.source.relayPublicHookId}`
                                    : t("pet.trigger.health.needs_setup")}
                                </code>
                                {rule.source.relayPublicHookId ? (
                                  <button
                                    type="button"
                                    className="btn xs ghost"
                                    onClick={() => {
                                      if (rule.source?.type !== "webhook" || !rule.source.relayPublicHookId) {
                                        return;
                                      }
                                      void copyClientText(`/hooks/${rule.source.relayPublicHookId}`, api.platform);
                                      api.overlays.toast(t("common.copy"), { kind: "ok" });
                                    }}
                                  >
                                    <Icon name="copy" cls="xs" />
                                  </button>
                                ) : null}
                                <button
                                  type="button"
                                  className="btn xs"
                                  onClick={() => void rotatePublicHook(rule.triggerId, true)}
                                >
                                  <Icon name="rotate" cls="xs" />
                                  <span>{t("pet.trigger.webhook.rotate")}</span>
                                </button>
                              </div>
                            </div>
                          ) : null}

                          {testerOpen ? (
                            <div className="pet-card is-subtle" style={{ padding: 12, gap: 8 }}>
                              <textarea
                                className="input mono"
                                rows={4}
                                value={sampleJsonMap[rule.triggerId] ?? '{\n  "event": "sample"\n}'}
                                onChange={(e) =>
                                  setSampleJsonMap((prev) => ({ ...prev, [rule.triggerId]: e.target.value }))
                                }
                              />
                              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                                <button
                                  type="button"
                                  className="btn sm"
                                  disabled={busyId === rule.triggerId}
                                  onClick={() => void handlePreview(rule.triggerId)}
                                >
                                  {t("pet.trigger.preview")}
                                </button>
                                <button
                                  type="button"
                                  className="btn sm primary"
                                  disabled={busyId === rule.triggerId}
                                  onClick={() => void handleTestRun(rule.triggerId)}
                                >
                                  {t("pet.trigger.test")}
                                </button>
                              </div>
                              {previewResultMap[rule.triggerId] ? (
                                <pre className="pet-compaction-pane">{previewResultMap[rule.triggerId]}</pre>
                              ) : null}
                            </div>
                          ) : null}
                        </article>
                      );
                    })
                  )}
                </section>
              ))}
          </div>
        )}

        <section className="pet-card">
          <div className="pet-section-head">
            <h2>{t("pet.trigger.runs")}</h2>
            <button type="button" className="btn xs ghost" onClick={() => void refreshRuns()}>
              <Icon name="reload" cls="xs" />
              <span>{t("pet.action.refresh")}</span>
            </button>
          </div>
          {runs.length === 0 ? (
            <div className="empty-note">{t("pet.trigger.empty")}</div>
          ) : (
            <div className="pet-audit-list">
              {runs.slice(0, 20).map((run: PetTriggerRun) => (
                <div key={run.runId} className="pet-audit-row">
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <b>{titleByTriggerId.get(run.triggerId) ?? run.triggerId}</b>
                    <span
                      className={`tag${run.outcome === "auth_failed" ? " err" : run.outcome === "accepted" ? " ok" : ""}`}
                    >
                      {t(`pet.trigger.outcome.${run.outcome}`)}
                    </span>
                  </div>
                  <span className="muted num">{formatShortDate(run.createdAt, locale)}</span>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="pet-card">
          <div className="pet-section-head">
            <h2>{t("pet.notify.title")}</h2>
            <button type="button" className="btn xs ghost" onClick={() => api.openSettings("notifications")}>
              <Icon name="bell" cls="xs" />
              <span>{t("pet.notify.openGlobalSettings")}</span>
            </button>
          </div>
          {(() => {
            const primaryRule: PetNotificationRule | undefined = notifyRules[0];
            const alertsEnabled = primaryRule ? primaryRule.mode !== "silent_inbox" : true;
            const webhookUrl = primaryRule?.outboundWebhookUrl ?? null;
            const webhookDeliveries = deliveries.filter((d) => d.channel === "outbound_webhook");
            return (
              <div className="pet-audit-list">
                <div className="pet-audit-row">
                  <div>
                    <b>{alertsEnabled ? t("pet.notify.mode.inherit") : t("pet.notify.mode.silent_inbox")}</b>
                    <div className="muted" style={{ fontSize: "var(--text-caption)", marginTop: 2 }}>
                      {t("pet.notify.globalHint")}
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    className="switch"
                    aria-checked={alertsEnabled}
                    aria-label={t("pet.notify.title")}
                    onClick={() =>
                      void updateRule({
                        petId: pet.petId,
                        mode: alertsEnabled ? "silent_inbox" : "inherit",
                      })
                    }
                  />
                </div>
                {webhookUrl && primaryRule ? (
                  <div className="pet-audit-row">
                    <div>
                      <b>{t("pet.notify.webhookTitle")}</b>
                      <div className="muted mono" style={{ fontSize: "var(--text-caption)", marginTop: 2 }}>
                        {webhookUrl}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn xs"
                      onClick={() => void testWebhook({ petId: pet.petId, ruleId: primaryRule.ruleId })}
                    >
                      {t("pet.notify.testWebhook")}
                    </button>
                  </div>
                ) : null}
                {webhookDeliveries.length > 0 ? (
                  <>
                    <div className="muted" style={{ fontSize: "var(--text-caption)" }}>
                      {t("pet.notify.deliveries")}
                    </div>
                    {webhookDeliveries.slice(0, 10).map((del) => (
                      <div key={del.deliveryId} className="pet-audit-row">
                        <span>
                          {t(`pet.notify.channel.${del.channel}`)} ·{" "}
                          <span className="tag">{t(`pet.notify.status.${del.status}`)}</span>
                        </span>
                        <span className="muted num">{formatShortDate(del.createdAt, locale)}</span>
                      </div>
                    ))}
                  </>
                ) : null}
              </div>
            );
          })()}
        </section>
      </div>
    </div>
  );
}
