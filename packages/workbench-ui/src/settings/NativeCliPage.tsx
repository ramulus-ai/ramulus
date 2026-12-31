import type { NativeInstallPlan, NativePackage, NativeResult, NativeToolId } from "@ramulus/core";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { nativeCliLinks } from "../native-cli-links.ts";
import { runNative, waitNative } from "../native-operation.ts";
import { openExternalUrl } from "../platform-io.ts";
import { useShell } from "../shell/context.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { devicesKey } from "../workbench/keys.ts";
import { BatchInstall } from "./BatchInstall.tsx";
import { CommandLine, HostPicker, PageHead, Row, SetSection } from "./controls.tsx";
import { NativeToolIcon } from "./NativeToolIcon.tsx";
import type { NativeCliState } from "./use-native-cli-tools.ts";

const commands: Record<NativeToolId, string> = {
  delta: "delta --version",
  gh: "gh auth status",
  android: "android --version",
  adb: "adb version",
  emulator: "emulator -list-avds",
  simctl: "xcrun --find simctl",
  devicectl: "xcrun --find devicectl",
  axe: "axe --version",
};
const groups = [
  ["code", ["gh", "delta"]],
  ["google", ["android", "adb", "emulator"]],
  ["apple", ["simctl", "devicectl", "axe"]],
] as const;

function source(plan: NativeInstallPlan) {
  const name = {
    google: "Google",
    axe: "AXe · GitHub",
    brew: "Homebrew",
    winget: "WinGet",
    sdk: "Android CLI",
    sdkmanager: "sdkmanager",
  }[plan.method];
  return plan.packages.length > 1 ? `${name} + Android CLI` : name;
}

type Batch = { id: "batch"; packages: NativePackage[] };

export function NativeCliPage({
  state,
  setHostKey,
  target,
}: {
  state: NativeCliState;
  setHostKey: (key: string) => void;
  target?: string | undefined;
}) {
  const t = useT();
  const locale = useLocale();
  const api = useShell();
  const { platform } = api;
  const [installing, setInstalling] = useState<NativeInstallPlan | Batch | null>(null);
  const [receipt, setReceipt] = useState<NativeResult>();
  const [outcome, setOutcome] = useState<NativeResult["state"] | null>(null);
  const pending = useRef<AbortController | null>(null);
  const { cacheKey } = state;
  useEffect(
    () => () => {
      if (!pending.current) return;
      pending.current.abort();
      api.host.resources?.invalidate(cacheKey, { exact: true });
    },
    [api.host, cacheKey],
  );
  const { report, operations, setProgress } = state;
  const active = installing?.id ?? report?.installation?.installing;
  const needsConfirmation = outcome === "unknown" && !active;
  const step = receipt?.component ?? report?.installation?.component ?? installing?.packages[0];
  const items = receipt?.items ?? report?.installation?.items;
  const runningItems = items?.filter((item) => item.state === "running");
  const ready = items?.filter((item) => item.state === "ok" || item.state === "present").length ?? 0;
  const remaining = items?.filter((item) => item.state !== "ok" && item.state !== "present");
  const progress = active && ready ? receipt : undefined;
  useLayoutEffect(() => {
    if (!progress) return;
    setProgress(progress);
    return () => setProgress(undefined);
  }, [progress, setProgress]);
  const plans = report?.plans ?? [];
  const kit = installing?.id === "androidKit" ? installing : plans.find((p) => p.id === "androidKit");
  // Recheck the badge and individual rows when a component has been verified.
  useEffect(() => {
    if (installing && installing.id !== "batch" && step && installing.packages.indexOf(step) > 0) void state.refresh();
  }, [installing, step, state.refresh]);
  const resumed = report?.installation;
  useEffect(() => {
    if (installing || !resumed || !operations) return;
    const controller = new AbortController();
    const { instance, commandId } = resumed;
    void waitNative(operations, { instance, commandId }, "install", controller.signal, resumed, setReceipt).then(
      (result) => {
        if (controller.signal.aborted) return;
        setOutcome(result.state);
        void state.refresh();
      },
    );
    return () => controller.abort();
  }, [installing, resumed, operations, state.refresh]);
  async function install(plan: NativeInstallPlan | Batch) {
    if (!operations || !report?.instance || pending.current || needsConfirmation) return;
    const controller = new AbortController();
    pending.current = controller;
    setOutcome(null);
    setReceipt(undefined);
    setInstalling(plan);
    const result = await runNative(
      operations,
      report.instance,
      plan.id === "batch"
        ? { kind: "install", id: "batch", packages: plan.packages }
        : { kind: "install", id: plan.id },
      controller.signal,
      setReceipt,
    );
    if (!controller.signal.aborted) {
      await state.refresh();
      setOutcome(result.state);
      setInstalling(null);
      pending.current = null;
    }
  }
  const { sources, key, tools, reason, attention, setupIds, busy, refresh } = state;
  const choices = groups.flatMap(([group, ids]) =>
    ids.flatMap((id) => {
      const plan = plans.find((p) => p.id === id);
      if (!plan || plan.id === "androidKit" || !tools.some((tool) => tool.id === id && tool.status === "missing"))
        return [];
      return [
        {
          id: plan.id,
          group: t(`nativeCli.group.${group}`),
          title: t(`nativeCli.${id}`),
          leading: <NativeToolIcon id={id} />,
          detail: source(plan),
          requires: plan.packages.filter((pkg) => pkg !== id),
        },
      ];
    }),
  );
  const [onlyPending, setOnlyPending] = useState(false);
  // A settings search result must be present on the render that scrolls to it.
  const filtering = onlyPending && attention > 0 && !target;
  useEffect(() => {
    if (!attention || target) setOnlyPending(false);
  }, [attention, target]);
  const sections = filtering
    ? groups
        .map(([group, ids]) => [group, ids.filter((id) => setupIds.has(id))] as const)
        .filter(([, ids]) => ids.length)
    : groups;
  const refreshLabel = busy ? t("sys.refreshing") : reason === "error" ? t("common.retry") : t("sys.refresh");
  const found = tools.filter((tool) => tool.status === "found").length;
  const skills = new Set(tools.flatMap((tool) => tool.skills));
  const list = new Intl.ListFormat(locale, { style: "short", type: "conjunction" });
  function installButton(plan: NativeInstallPlan) {
    const id = plan.id;
    const running =
      active === id || (active === "batch" && (runningItems?.some((item) => item.id === id) ?? step === id));
    const title = id === "androidKit" ? t("mobileTools.kit") : t("mobileTools.install");
    return (
      <button
        type="button"
        className="btn sm primary native-cli-install"
        aria-busy={running}
        disabled={!!active || busy || needsConfirmation}
        onClick={() => void install(plan)}
        aria-label={id === "androidKit" ? title : `${title} · ${t(`nativeCli.${id}`)}`}
      >
        <span aria-hidden="true">
          <Icon name="download" cls="xs" />
          {title}
        </span>
        <span aria-hidden="true">
          <span className={running ? "spin" : "ico xs"} />
          {t("mobileTools.installing")}
        </span>
      </button>
    );
  }
  return (
    <div className="native-cli-page">
      <PageHead
        title={t("nativeCli.title")}
        lead={t("nativeCli.lead")}
        actions={<HostPicker sources={sources} value={key} onChange={setHostKey} />}
      />
      <div className="sys-toolbar">
        <div className="sys-summary-pills" role="status">
          {tools.length ? (
            <span className={found ? "set-status ok" : "set-status"}>{t("nativeCli.detected", { count: found })}</span>
          ) : null}
          {attention ? (
            <button
              type="button"
              className="native-cli-filter"
              aria-pressed={filtering}
              data-tip={t(filtering ? "wb.clearFilter" : "dest.filter")}
              onClick={() => setOnlyPending(!filtering)}
            >
              <span className="chip attn">
                <Icon name={filtering ? "check" : "sliders"} cls="xs" />
                {t("nativeCli.attention", { count: attention })}
              </span>
            </button>
          ) : null}
        </div>
        <div className="sys-toolbar-acts">
          {operations && report?.instance && report.batchInstall ? (
            <BatchInstall
              scope={report.instance}
              choices={choices}
              disabled={!!active || busy || needsConfirmation}
              onSubmit={(rows) => void install({ id: "batch", packages: rows.map((row) => row.id) })}
            />
          ) : null}
          {operations && report?.instance ? (
            <button
              type="button"
              className="btn sm"
              onClick={() => {
                api.ui.getState().set(() => ({ settings: null, settingsTarget: null }));
                api.openTab(devicesKey(key), { dest: "workbench" });
              }}
            >
              <Icon name="phone" cls="xs" />
              {t("mobileTools.title")}
            </button>
          ) : null}
          <button
            type="button"
            className="btn sm ghost native-cli-refresh"
            aria-label={refreshLabel}
            data-tip={refreshLabel}
            disabled={busy || !state.canRefresh}
            onClick={() => {
              setOutcome(null);
              if (!active) setReceipt(undefined);
              void refresh();
            }}
          >
            {busy ? <span className="spin" aria-hidden="true" /> : <Icon name="reload" cls="sm" />}
            <span>{refreshLabel}</span>
          </button>
        </div>
      </div>
      {reason ? (
        <div className="set-note warn" role="status">
          <Icon name="info" cls="sm" />
          <span>
            {reason === "offline"
              ? t("nativeCli.offline")
              : reason === "forbidden"
                ? t("sys.readOnlyNotice")
                : reason === "legacy"
                  ? t("nativeCli.legacy")
                  : t("nativeCli.error")}
          </span>
        </div>
      ) : null}
      {active || outcome ? (
        <div role="status" className={active || outcome === "ok" ? "set-note" : "set-note warn"}>
          {active ? (
            items ? (
              t("batch.progress", {
                active: runningItems?.length ?? 0,
                current: items.filter((item) => !["waiting", "running"].includes(item.state)).length,
                total: items.length,
              })
            ) : (
              [t("mobileTools.installing"), step && t(`nativeCli.${step}`)].filter(Boolean).join(" ")
            )
          ) : (
            <span>
              {items && t("batch.summary", { done: ready, total: items.length })}{" "}
              {outcome === "ok"
                ? !items && t("mobileTools.installed")
                : outcome === "unknown"
                  ? t("mobileTools.unknown")
                  : outcome === "busy"
                    ? t("nativeCli.busy")
                    : outcome === "unavailable"
                      ? t("nativeCli.unavailable")
                      : outcome === "manual"
                        ? t("mobileTools.manual")
                        : !items && t("mobileTools.installError")}{" "}
              {remaining?.length
                ? t("batch.remaining", { names: list.format(remaining.map(({ id }) => t(`nativeCli.${id}`))) })
                : null}
            </span>
          )}
        </div>
      ) : null}
      {sections.map(([group, ids]) => (
        <SetSection key={group} title={t(`nativeCli.group.${group}`)}>
          {group === "google" && kit && operations && report?.instance ? (
            <Row
              cls="native-cli-row"
              title={kit.packages.map((id) => (id === "adb" ? "ADB" : t(`nativeCli.${id}`))).join(" · ")}
            >
              {installButton(kit)}
            </Row>
          ) : null}
          {ids.map((id) => {
            const tool = tools.find((tool) => tool.id === id);
            const result = items?.find((item) => item.id === id)?.state;
            const failed = result === "failed" || result === "manual";
            const status = tool?.status;
            const label =
              active && result === "waiting"
                ? t("agents.store.pill.queued")
                : active && result === "running"
                  ? t("mobileTools.installing")
                  : failed
                    ? t("agentSoftware.phase.failed")
                    : result === "unknown"
                      ? t("nativeCli.status.unknown")
                      : status && t(`nativeCli.status.${status}`);
            const command = commands[id];
            const plan = operations && report?.instance && status === "missing" && plans.find((p) => p.id === id);
            const setup = setupIds.has(id);
            const hint =
              status === "sdk"
                ? id === "emulator"
                  ? t("mobileTools.sdkEmulator")
                  : t("nativeCli.path")
                : status === "missing" && group === "apple" && id !== "axe"
                  ? t("nativeCli.xcode")
                  : t(`nativeCli.hint.${id}`);
            return (
              <Row
                key={id}
                cls="native-cli-row"
                setting={`nativeCli.${id}`}
                leading={<NativeToolIcon id={id} />}
                title={
                  <span className="rt-title">
                    {t(`nativeCli.${id}`)}
                    {status ? (
                      <span
                        className={`set-status ${failed || result === "unknown" ? "att" : status === "found" ? "ok" : setup ? "att" : ""}`}
                      >
                        {label}
                      </span>
                    ) : null}
                  </span>
                }
                sub={
                  plan ? (
                    <>
                      {hint} <span className="set-status">{source(plan)}</span>
                    </>
                  ) : (
                    hint
                  )
                }
                extra={
                  status !== "unsupported" ? (
                    <CommandLine command={command} ariaLabel={`${t("set.copyCommand")} · ${command}`} />
                  ) : null
                }
              >
                {status !== "unsupported" ? (
                  <fieldset className="native-cli-actions" aria-label={t(`nativeCli.${id}`)}>
                    {plan ? installButton(plan) : null}
                    <button
                      type="button"
                      className={`btn sm ${status === "missing" && !plan ? "primary" : "ghost"}`}
                      onClick={() => openExternalUrl(nativeCliLinks[id], platform)}
                    >
                      <span>{status === "missing" && !plan ? t("nativeCli.download") : t("nativeCli.guide")}</span>
                      <Icon name="externalLink" cls="xs" />
                    </button>
                  </fieldset>
                ) : null}
              </Row>
            );
          })}
        </SetSection>
      ))}
      {skills.size ? (
        <Disclosure summary={t("nativeCli.skills")} className="native-cli-skills">
          {[...skills].sort().map((name) => (
            <div key={name} className="set-sub">
              <code>{name}</code> ·{" "}
              {list.format(tools.filter((tool) => tool.skills.includes(name)).map((tool) => tool.id))}
            </div>
          ))}
        </Disclosure>
      ) : null}
    </div>
  );
}
