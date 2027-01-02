import type { PluginInstallation, PluginRun } from "@ramulus/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { useVisibleHostTree } from "../host.tsx";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { Disclosure } from "../ui/Disclosure.tsx";
import { useOverlays } from "../ui/overlays.tsx";
import { AutomationFacts, AutomationWizard } from "./AutomationWizard.tsx";
import {
  type AutomationSupport,
  actionLabel,
  automationChoices,
  type Subscription,
  triggerLabel,
} from "./automation.ts";
import { type PluginTarget, sendPlugin, usePluginMutation, usePluginProjection } from "./connection.ts";
import { PluginProblem } from "./PluginView.tsx";

type Props = { target: PluginTarget; item: PluginInstallation; support: AutomationSupport; seq: number };

export function Automations(props: Props) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <Disclosure variant="section" summary={t("plugins.auto.title")} onToggle={setOpen}>
      {open ? <Subscriptions {...props} /> : null}
    </Disclosure>
  );
}

function Subscriptions({ target, item, support, seq }: Props) {
  const t = useT(),
    locale = useLocale();
  const overlays = useOverlays();
  const agents = useVisibleHostTree((s) => s.agents),
    plans = useVisibleHostTree((s) => s.schedules);
  const { busy, failure, perform, clearFailure } = usePluginMutation();
  // Both lists belong to this operator's current workspace. Fetch on expansion
  // only. Keep other installations in memory solely to identify replacements.
  const { turnEnd, scheduleSuccess, actionIds } = support;
  const cursor = useRef(seq);
  cursor.current = Math.max(cursor.current, seq);
  const load = useCallback(
    async (signal: AbortSignal) => {
      const since = cursor.current;
      const [hooks, scheduled] = await Promise.all([
        turnEnd ? target.api.turnHooks(target.workspaceId, signal) : [],
        scheduleSuccess ? target.api.automations(target.workspaceId, signal) : [],
      ]);
      return { seq: since, rules: [...hooks, ...scheduled], target };
    },
    [target, turnEnd, scheduleSuccess],
  );
  const { data, offline, refresh, readFailure } = usePluginProjection(target, "automatic", load, (updates, current) => {
    cursor.current = updates.seq;
    return updates.events.some(
      (e) =>
        e.type === "plugin.access.changed" ||
        e.type === "plugin.installation.changed" ||
        // Only a new run consumes a grant. The expanded result observes its own progress.
        (e.type === "plugin.run.changed" &&
          e.status === "queued" &&
          current.rules.some((rule) => rule.installationId === item.installationId && rule.status === "armed")),
    );
  });
  // The overlay is mounted outside this subtree. Keep its replacement
  // decision current when another window changes a grant.
  const observer = useRef<((rules: Subscription[]) => void) | null>(null);
  useEffect(() => {
    if (data) observer.current?.(data.rules);
  }, [data]);
  const owner = useRef<AbortController | null>(null);
  useEffect(() => {
    if (offline || target.session.aborted) return;
    const controller = new AbortController();
    owner.current = controller;
    return () => controller.abort();
  }, [offline, target.session]);
  const rows = data?.rules.filter((r) => r.installationId === item.installationId);
  const nextExpiry = rows?.reduce((next, r) => (r.status === "armed" ? Math.min(next, r.expiresAt) : next), Infinity);
  useEffect(() => {
    if (!nextExpiry || !Number.isFinite(nextExpiry) || offline || nextExpiry <= Date.now()) return;
    const timer = setTimeout(refresh, nextExpiry - Date.now() + 50);
    return () => clearTimeout(timer);
  }, [nextExpiry, refresh, offline]);
  if (offline || failure)
    return (
      <PluginProblem
        reason={failure ?? readFailure ?? "offline"}
        refresh={() => {
          clearFailure();
          refresh();
        }}
      />
    );
  if (!rows || data?.target !== target) return <span role="status">{t("common.loading")}</span>;
  const workspace = target.workspaceName || target.workspaceId;
  const choices = automationChoices(target.address, agents, plans, t, locale);
  const remove = (rule: Subscription, name: string) =>
    void perform(async () => {
      const signal = owner.current?.signal;
      const { authorizationId, workspaceId } = rule;
      if (
        !signal ||
        !(await overlays.confirm({
          title: t("plugins.auto.remove"),
          body: (
            <>
              <bdi>{name}</bdi> · {workspace}
              <p>{t("plugins.auto.removed")}</p>
            </>
          ),
          danger: true,
        })) ||
        signal.aborted
      )
        return;
      const result = await sendPlugin(
        target,
        rule.trigger === "turn-end" ? "plugin.hook.revoke" : "plugin.automation.revoke",
        { workspaceId, authorizationId },
      );
      if (result.authorizationId !== authorizationId) throw Error("outcome_unknown");
      refresh();
    });
  return (
    <div className="plugin-stack">
      <div className="plugin-line">
        <span className="plugin-grow plugin-caption">
          <bdi>{workspace}</bdi>
          {!rows.length ? ` · ${t("plugins.auto.empty")}` : null}
        </span>
        <button className="btn xs" type="button" disabled={busy} onClick={refresh}>
          {t("right.refresh")}
        </button>
      </div>
      {rows.map((rule) => {
        const name =
          rule.trigger === "turn-end"
            ? choices["turn-end"].find((a) => a.id === rule.agentId)?.title || rule.agentId
            : rule.scheduleTitle;
        return (
          <div key={rule.authorizationId} className="plugin-stack plugin-preview">
            <div className="plugin-line">
              <Icon name={rule.trigger === "turn-end" ? "agent" : "calendar"} cls="sm" />
              <strong className="plugin-grow">
                <bdi>{name}</bdi>
              </strong>
              <span>{t(`plugins.auto.${rule.status}`)}</span>
            </div>
            <span>
              {triggerLabel(t, rule.trigger)} · {actionLabel(t, rule, rule.actionId)}
            </span>
            {rule.status === "armed" ? (
              <span className="plugin-caption">
                {t("plugins.auto.left", { n: rule.remaining })} ·{" "}
                {t("plugins.serviceUntil", { time: new Date(rule.expiresAt).toLocaleString(locale) })}
              </span>
            ) : null}
            {rule.last &&
            rule.status !== "paused" &&
            rule.status !== "expired" &&
            rule.digest === item.digest &&
            rule.generation === item.generation ? (
              <LastResult key={rule.last.runId} rule={rule} target={target} runId={rule.last.runId} />
            ) : null}
            <Disclosure summary={t("plugins.auto.review")}>
              <AutomationFacts rule={rule} name={name} workspace={workspace} />
            </Disclosure>
            <div className="plugin-line">
              <button className="btn xs" type="button" disabled={busy} onClick={() => remove(rule, name)}>
                {t("plugins.auto.remove")}
              </button>
            </div>
          </div>
        );
      })}
      {actionIds.length > 0 && item.status === "active" ? (
        <div className="plugin-line">
          <button
            className="btn sm"
            type="button"
            disabled={busy}
            onClick={() => {
              const signal = owner.current?.signal;
              if (!signal || signal.aborted) return;
              overlays.dialog(
                (close) => (
                  <AutomationWizard
                    item={item}
                    target={target}
                    rules={data.rules}
                    observer={observer}
                    owner={signal}
                    support={support}
                    close={close}
                    refresh={refresh}
                  />
                ),
                { cls: "wiz", title: t("plugins.auto.title") },
              );
            }}
          >
            <Icon name="plus" cls="sm" />
            {t("plugins.auto.add")}
          </button>
        </div>
      ) : null}
    </div>
  );
}

// Background reads don't have interactive callbacks. A result is never copied
// into preferences, diagnostics or recent run history.
type LastRun = { rule: Subscription; target: PluginTarget; runId: string };

function LastResult(props: LastRun) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <Disclosure variant="card" summary={t("plugins.auto.result")} onToggle={setOpen}>
      {open ? <ResultReader {...props} /> : null}
    </Disclosure>
  );
}

function ResultReader({ rule, target, runId }: LastRun) {
  const t = useT();
  const load = useCallback(
    async (signal: AbortSignal) => {
      const run = await target.api.run(target.workspaceId, runId, signal);
      if (
        run.runId !== runId ||
        run.installationId !== rule.installationId ||
        run.generation !== rule.generation ||
        run.actionId !== rule.actionId ||
        run.workspaceId !== rule.workspaceId ||
        run.mode !== "read"
      )
        throw Error("scope_changed");
      return { run, seq: run.seq ?? 0 };
    },
    [target, runId, rule.installationId, rule.generation, rule.actionId, rule.workspaceId],
  );
  const { data, offline, readFailure, refresh } = usePluginProjection(target, runId, load, ({ events }) =>
    events.some((e) => e.resourceId === runId || e.type === "plugin.access.changed"),
  );
  // A missing or retired run (404/410) cannot be recreated by refreshing its old ID.
  if (readFailure === "unavailable") return <span>{t("plugins.auto.gone")}</span>;
  if (offline) return <PluginProblem reason={readFailure ?? "offline"} refresh={refresh} />;
  if (!data) return <span role="status">{t("common.loading")}</span>;
  if (data.run.diagnostic?.code === "stale_frame") return <span>{t("plugins.auto.gone")}</span>;
  return <Result run={data.run} builtin={rule.origin === "builtin"} />;
}

function Result({ run, builtin }: { run: PluginRun; builtin: boolean }) {
  const t = useT(),
    locale = useLocale();
  if (run.status === "queued" || run.status === "running") return <span role="status">{t("state.running")}</span>;
  if (run.diagnostic || run.status !== "succeeded")
    return <PluginProblem reason={run.diagnostic?.code ?? "rejected"} />;
  const result = run.result;
  if (result === undefined) return <span>{t("plugins.auto.gone")}</span>;
  if (builtin && result && typeof result === "object") {
    if ("total" in result && typeof result.total === "number")
      return <strong>{t("plugins.auto.total", { n: result.total })}</strong>;
    if ("rows" in result && Array.isArray(result.rows)) {
      const rows = result.rows.filter(
        (row): row is { path: string; lines: number; area: string } =>
          typeof row?.path === "string" && typeof row.lines === "number" && typeof row.area === "string",
      );
      const missing = "missing" in result && typeof result.missing === "number" ? result.missing : 0;
      const truncated = "truncated" in result && typeof result.truncated === "number" ? result.truncated : 0;
      return (
        <div className="plugin-stack">
          {!rows.length && !missing && !truncated ? <span>{t("genui.kit.noChanges")}</span> : null}
          {rows.map((row) => (
            <div className="plugin-line" key={`${row.area}/${row.path}`}>
              <bdi className="plugin-grow">{row.path}</bdi>
              <strong>{row.lines.toLocaleString(locale)}</strong>
            </div>
          ))}
          {missing > 0 ? (
            <span className="plugin-caption">{t("plugins.omitted", { n: missing.toLocaleString(locale) })}</span>
          ) : null}
          {truncated > 0 ? (
            <span className="plugin-caption">{t("plugins.truncated", { n: truncated.toLocaleString(locale) })}</span>
          ) : null}
        </div>
      );
    }
  }
  return (
    <pre className="plugin-source" dir="ltr">
      {JSON.stringify(result, null, 2)}
    </pre>
  );
}
