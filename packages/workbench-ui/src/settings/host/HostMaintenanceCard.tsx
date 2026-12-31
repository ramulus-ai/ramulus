import "./host-maintenance.css";
import type {
  HostMaintenanceOperation as Operation,
  HostMaintenanceReview as Review,
  HostMaintenanceStatus as Status,
} from "@ramulus/core";
import { type ReactNode, useEffect, useLayoutEffect, useState } from "react";
import { type T, useLocale, useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { useShell } from "../../shell/context.ts";
import { Disclosure } from "../../ui/Disclosure.tsx";
import type { MenuItem } from "../../ui/overlays.tsx";
import { WizardFooter, WizardHead, WizardOptionCard, WizardOptionGroup } from "../../ui/Wizard.tsx";
import { StepUpUnlockCard } from "./RemoteAccessCard.tsx";
import {
  failedCheck,
  inProgress,
  type MaintenanceError,
  type MaintenanceRequest,
  maintenanceError,
  useMaintenance,
} from "./use-maintenance.ts";

const errors = {
  legacy: "maintenance.legacy",
  local: "maintenance.local",
  permission: "maintenance.grant",
  unauthorized: "conn.authExpired",
  changed: "maintenance.changed",
  check: "maintenance.feedError",
  database_check: "maintenance.database",
  preflight_timeout: "maintenance.preflightTimeout",
  storage_full: "maintenance.storage",
  offline: "maintenance.offline",
  unknown: "host.receiptNotFound",
  elevate: "stepUp.title",
} as const;

const phases = {
  downloading: "agentSoftware.phase.downloading",
  verifying: "maintenance.verifying",
  preflight: "maintenance.preflight",
  waiting: "maintenance.waiting",
  stopping: "host.step.stopping",
  starting: "host.step.starting",
  complete: "host.operation.complete",
  cancelled: "agentSoftware.phase.cancelled",
  failed: "host.operation.failed",
  unknown: "host.operation.unknown",
} as const;

const failures = {
  changed: "maintenance.changed",
  authorization: "maintenance.revoked",
  interrupted: "maintenance.interrupted",
  restored: "maintenance.restored",
  download: "maintenance.download",
  integrity: "maintenance.integrity",
  database_check: "maintenance.database",
  preflight_timeout: "maintenance.preflightTimeout",
  storage_full: "maintenance.storage",
  startup: "maintenance.interrupted",
  shutdown: "maintenance.interrupted",
} as const;

const issues = {
  build_outdated: "maintenance.installed",
  previous_failure: "maintenance.interrupted",
  unresolved_operation: "host.diag.issue.unresolved_operation",
  runtime_missing: "host.diag.stageRuntimeMissingTitle",
} as const;

function maintenanceHint(
  status: Status | undefined,
  error: MaintenanceError | null,
  enabled: boolean,
  connected: boolean,
  supported: boolean,
) {
  if (!enabled) return "conn.paused";
  if (!connected) return "maintenance.offline";
  if (!supported) return "maintenance.legacy";
  if (error) return errors[error];
  if (status?.state === "external") return "maintenance.external";
  if (status?.state === "supervisor_outdated") return "maintenance.legacy";
  if (status?.issue === "unresolved_operation") return issues.unresolved_operation;
  if (status?.state === "unconfirmed") return "host.state.unconfirmed";
  if (status?.update?.kind === "desktop") return "maintenance.desktopHint";
  return status?.issue && !status.update ? issues[status.issue] : null;
}

function actionLabel(t: T, action: Review["action"], version: string) {
  if (action === "restart") return t("host.action.restart");
  if (action === "rollback") return t("maintenance.rollback", { version });
  return t("agentSoftware.upgradeVersion", { name: "Host", version });
}

function Impact({ value }: { value: Review["impact"] }) {
  const t = useT();
  const { activeAgents, pendingAgents, busyJobs, agents } = value;
  if (!activeAgents && !pendingAgents && !busyJobs && !agents.length) {
    return (
      <div className="maint-impact">
        <span className="maint-version">
          <Icon name="check" cls="xs" />
          {t("maintenance.quiet")}
        </span>
      </div>
    );
  }
  const counted = new Map<string, number>();
  return (
    <div className="maint-impact">
      <span>
        {[
          activeAgents ? t("maintenance.active", { active: activeAgents }) : null,
          pendingAgents ? t("maintenance.pending", { pending: pendingAgents }) : null,
          busyJobs ? t("maintenance.jobs", { jobs: busyJobs }) : null,
        ]
          .filter(Boolean)
          .join(" · ")}
      </span>
      {agents.length > 0 && (
        <ul>
          {agents.map(({ title, state }) => {
            const count = (counted.get(title) ?? 0) + 1;
            counted.set(title, count);
            return (
              <li key={JSON.stringify([title, count])}>
                <span className="ell">{title}</span>
                <small>{t(`state.${state}`)}</small>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function ReviewDialog({
  request,
  action,
  version,
  name,
  hostOnly,
  close,
  apply,
}: {
  request: MaintenanceRequest;
  action: Review["action"];
  version: string;
  name: string;
  hostOnly: boolean;
  close: () => void;
  apply: (id: string) => void;
}) {
  const t = useT();
  const [choice, setChoice] = useState<Pick<Review, "mode">>({ mode: "idle" });
  const { mode } = choice;
  const [review, setReview] = useState<Review>();
  const [error, setError] = useState<MaintenanceError>();
  useEffect(() => {
    const controller = new AbortController();
    // A phone and a remote computer may disagree about wall time. The Host enforces the expiry.
    const requestedAt = performance.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    setReview(undefined);
    setError(undefined);
    void request({ type: "review", action, version, ...choice }, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        const next = result.review;
        if (!next || next.mode !== choice.mode || next.version !== version || next.action !== action) {
          setError("changed");
          return;
        }
        setReview(next);
        timer = setTimeout(
          () => {
            setReview(undefined);
            setError("changed");
          },
          Math.max(0, 90_000 - (performance.now() - requestedAt)),
        );
      })
      .catch((cause) => {
        if (!controller.signal.aborted) setError(maintenanceError(cause));
      });
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [request, action, choice, version]);
  const ready = review?.mode === mode ? review : null;
  return (
    <div className="wiz-form">
      <div className="wiz-body maint-review">
        <WizardHead title={name} sub={hostOnly ? t("maintenance.hostOnly") : undefined} />
        <WizardOptionGroup label={t("maintenance.permission")}>
          <WizardOptionCard
            icon="clock"
            title={t("maintenance.idle")}
            description={t("maintenance.idleHint")}
            selected={mode === "idle"}
            onSelect={() => mode !== "idle" && setChoice({ mode: "idle" })}
          />
          <WizardOptionCard
            icon="reload"
            title={t("maintenance.now")}
            description={t("maintenance.nowHint")}
            selected={mode === "now"}
            onSelect={() => mode !== "now" && setChoice({ mode: "now" })}
          />
        </WizardOptionGroup>
        <div className="maint-review-activity" aria-live="polite">
          {ready ? (
            <Impact value={ready.impact} />
          ) : error ? (
            <div className="set-note err" role="alert">
              <span>{t(errors[error])}</span>
              <button type="button" className="btn sm" onClick={() => setChoice({ mode })}>
                {t("common.retry")}
              </button>
            </div>
          ) : (
            <span className="set-sub">{t("host.diag.checking")}</span>
          )}
          {mode === "idle" && <span className="set-sub">{t("maintenance.briefOffline")}</span>}
        </div>
      </div>
      <WizardFooter
        onCancel={close}
        primaryType="button"
        primaryDisabled={!ready}
        primaryLabel={t("host.reviewConfirm")}
        onPrimary={() => {
          if (!ready) return;
          apply(ready.id);
          close();
        }}
      />
    </div>
  );
}

function Receipt({
  op,
  status,
  disabled,
  cancel,
}: {
  op: Operation;
  status: Status;
  disabled: boolean;
  cancel: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const running = inProgress(op);
  const fraction = op.progress && op.progress.total > 0 ? Math.min(1, op.progress.completed / op.progress.total) : null;
  return (
    <div className="maint-receipt" data-phase={op.phase}>
      <div className="maint-line">
        <span className="maint-result" role="status">
          {running && op.phase !== "waiting" ? (
            <span className="spin" />
          ) : (
            <Icon name={op.phase === "complete" ? "check" : op.phase === "waiting" ? "clock" : "info"} cls="xs" />
          )}
          <span>
            {actionLabel(t, op.action, op.version)} · {t(phases[op.phase])}
          </span>
          {fraction !== null && <span className="num">{fraction.toLocaleString(locale, { style: "percent" })}</span>}
        </span>
        {!running && (
          <time className="set-sub" dateTime={new Date(op.updatedAt).toISOString()}>
            {new Date(op.updatedAt).toLocaleString(locale, { dateStyle: "short", timeStyle: "short" })}
          </time>
        )}
        {op.phase === "waiting" && (
          <button type="button" className="btn sm" onClick={cancel} disabled={disabled}>
            {t("host.deferredCancel")}
          </button>
        )}
      </div>
      {fraction !== null && <progress value={fraction} max={1} aria-label={t(phases[op.phase])} />}
      {op.failure && <div role="alert">{t(failures[op.failure])}</div>}
      {op.phase === "waiting" && status.activity && <Impact value={status.activity} />}
    </div>
  );
}

export interface MaintenanceConnection {
  request: MaintenanceRequest | undefined;
  scope: string;
  name: string;
  enabled: boolean;
  live: boolean;
  version: string | undefined;
}

export interface MaintenanceActivity {
  id: string | null;
  tracking: boolean;
  handlesBuildUpdate: boolean;
}

// Desktop shares one header, action menu and details disclosure with the service controls.
export interface LocalMaintenanceView {
  version: string | undefined;
  release: ReactNode;
  action: ReactNode;
  more: MenuItem[];
  feedback: ReactNode;
  details: ReactNode;
}

export function HostMaintenanceCard({
  request,
  scope,
  name,
  enabled,
  live,
  version,
  address,
  onPendingChange,
  local,
}: MaintenanceConnection & {
  address?: string;
  onPendingChange?: (scope: string | null) => void;
  local?: {
    disabled: boolean;
    reconnecting: boolean;
    onActivity: (value: MaintenanceActivity) => void;
    render: (view: LocalMaintenanceView) => ReactNode;
  };
}) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const { status, error, busy, pinned, paused, recovered, run, retry, clearUnknown } = useMaintenance(
    request,
    scope,
    enabled,
    live,
  );
  // The previous receipt is unrelated while the new request is awaiting acknowledgement.
  const op = pinned && status?.operation?.id !== pinned ? null : status?.operation;
  const pending = inProgress(op) || !!pinned;
  const tracking = pending && enabled && !paused && error !== "unknown";
  const reconnecting =
    (tracking && (!live || error === "offline")) || (!pending && enabled && !live && !recovered && local?.reconnecting);
  const operationId = pinned ?? op?.id ?? null;
  const [activeId, setActiveId] = useState<string | null>(null);
  useEffect(() => {
    if (tracking) setActiveId(operationId);
  }, [operationId, tracking]);
  const onActivity = local?.onActivity;
  const update = status?.update;
  // Installed builds can change revision without changing their displayed version.
  const installed = !!local && update?.kind === "installed";
  const sameVersionBuild = installed && update.version === status?.version;
  const hint = maintenanceHint(status, error, enabled, live || pending || recovered, !!request);
  const handlesBuildUpdate =
    !!request &&
    enabled &&
    live &&
    !error &&
    (!status || tracking || (status.state === "running" && (installed || hint === "maintenance.installed")));
  // Avoid flashing the recovery panel while the initial maintenance status loads.
  useLayoutEffect(() => {
    onActivity?.({ id: operationId, tracking, handlesBuildUpdate });
  }, [onActivity, operationId, tracking, handlesBuildUpdate]);
  useEffect(() => {
    onPendingChange?.(tracking ? scope : null);
    return () => onPendingChange?.(null);
  }, [onPendingChange, tracking, scope]);
  const locked =
    local?.disabled ||
    !enabled ||
    !live ||
    !!busy ||
    pending ||
    !status ||
    status.state !== "running" ||
    status.issue === "unresolved_operation" ||
    (!!error && !failedCheck(error));
  const managed = status && !["external", "supervisor_outdated"].includes(status.state);
  const check = busy === "check";
  const action = (kind: Review["action"], target: string) => {
    if (!request || locked) return;
    api.overlays.dialog(
      (close) => (
        <ReviewDialog
          request={request}
          name={name}
          hostOnly={
            status?.source === "desktop" && kind !== "restart" && (kind === "rollback" || update?.kind === "download")
          }
          action={kind}
          version={target}
          close={close}
          apply={(id) => {
            setActiveId(id);
            void run({ type: "apply", id });
          }}
        />
      ),
      {
        title: t("host.review", {
          action: kind === "update" && sameVersionBuild ? t("updater.restartToUpdate") : actionLabel(t, kind, target),
        }),
        cls: "wiz",
      },
    );
  };
  const refresh = (!!error && !failedCheck(error)) || !live || status?.state === "unconfirmed";
  const title = status?.version ?? version;
  const inService = (status?.state === "running" && !pinned) || op?.phase === "waiting";
  const canCheck = enabled && request && (!pending || paused) && !recovered && (managed || refresh);
  const retryLabel = local ? "common.retry" : "host.diag.recheck";
  const checkLabel = t(check ? "updater.checking" : refresh || paused ? retryLabel : "updater.check");
  const checkDisabled = !!busy || !!(local?.disabled && !refresh && !paused);
  const checkUpdates = () => (refresh || paused ? retry() : void run({ type: "check" }));
  const checkButton = canCheck && (
    <button type="button" className={local ? "btn sm" : "btn xs"} disabled={checkDisabled} onClick={checkUpdates}>
      {busy ? <span className="spin" /> : <Icon name="reload" cls="xs" />}
      {checkLabel}
    </button>
  );
  const release = managed && status.checkedAt && !pending && !error && !check && (
    <span className="maint-version" role="status">
      {!local && <Icon name={update ? "download" : "check"} cls="xs" />}
      {update?.kind === "desktop"
        ? `${t("maintenance.source.desktop")} · v${update.version}`
        : update
          ? sameVersionBuild
            ? t("updater.ready")
            : t("updater.available", { version: update.version })
          : t(
              status.source === "desktop"
                ? "maintenance.noCompatible"
                : status.source === "npm"
                  ? "updater.upToDate"
                  : "maintenance.noBuild",
            )}
    </span>
  );
  const canAct = managed && !pending && status.state === "running" && status.issue !== "runtime_missing" && !refresh;
  const updateButton = canAct && update && update.kind !== "desktop" && (
    <button type="button" className="btn sm primary" disabled={locked} onClick={() => action("update", update.version)}>
      {!local && <Icon name="download" cls="xs" />}
      {t(installed ? "updater.restartToUpdate" : "agentSoftware.upgrade")}
    </button>
  );
  const previous = canAct && status.issue !== "build_outdated" && status.previousVersion;
  const receipt = status && op && !reconnecting && (
    <Receipt
      op={op}
      status={status}
      disabled={!enabled || !live || !!busy}
      cancel={() => void run({ type: "cancel", id: op.id })}
    />
  );
  const previousSuccess =
    !!local &&
    op?.phase === "complete" &&
    (op.id !== activeId || !!update || status?.issue === "build_outdated" || op.version !== status?.version);
  const feedback = (
    <>
      {busy === "status" && !status && !error && (
        <span className="set-sub" role="status">
          {t("host.diag.checking")}
        </span>
      )}
      {busy === "apply" && !op && !reconnecting && (
        <span className="maint-result" role="status">
          <span className="spin" />
          {t("host.operation.pending")}
        </span>
      )}
      {reconnecting ? (
        <div className="maint-result" role="status">
          <span className="spin" />
          {t(tracking ? "maintenance.reconnect" : "conn.reconnecting")}
        </div>
      ) : (
        hint &&
        !(local && pending && hint === "maintenance.installed") && (
          <div className="maint-hint" role="status">
            <Icon name="info" cls="sm" />
            <span>{t(hint)}</span>
          </div>
        )
      )}
      {error === "elevate" && <StepUpUnlockCard inline onUnlocked={retry} />}
      {error === "unknown" && (
        <button type="button" className="btn sm" disabled={!!busy} onClick={clearUnknown}>
          {t("host.operationClose")}
        </button>
      )}
    </>
  );
  const details = (
    <>
      {address && (
        <>
          <span>
            {t("set.host.address")} · {address}
          </span>
          <span>
            {t("set.host.client")} · {t("set.host.client.web")}
          </span>
        </>
      )}
      {status && <span>{t("maintenance.compatible", { version: status.protocol })}</span>}
      {live && status?.activity && op?.phase !== "waiting" && <Impact value={status.activity} />}
      {status?.checkedAt && (
        <span>
          {t("host.observedAt")} · {new Date(status.checkedAt).toLocaleString(locale)}
        </span>
      )}
      {(pinned || op) && (
        <span>
          {t("host.operationId")} · <code>{pinned ?? op?.id}</code>
        </span>
      )}
      {request && (
        <button type="button" className="btn xs" disabled={!!busy || !enabled} onClick={retry}>
          {t(pinned ? "host.operationQuery" : "host.diag.recheck")}
        </button>
      )}
    </>
  );

  if (local) {
    const desktopUpdate = !pending && (hint === "maintenance.desktopHint" || hint === "maintenance.legacy") && (
      <button type="button" className="btn sm" onClick={() => api.openSettings("about", "set.desktop.updates")}>
        {t("set.desktop.updates")}
      </button>
    );
    const primary = updateButton || desktopUpdate;
    const more: MenuItem[] = [];
    if (primary && canCheck) {
      more.push({ label: checkLabel, icon: "download", disabled: checkDisabled, run: checkUpdates });
    }
    if (previous) {
      more.push({
        label: t("maintenance.rollback", { version: previous }),
        icon: "history",
        disabled: locked,
        run: () => action("rollback", previous),
      });
    }
    return local.render({
      version: title,
      release,
      action: check ? checkButton : primary || checkButton,
      more,
      feedback: (
        <section className="maint-section local-host-maintenance" aria-label={t("maintenance.hostUpdates")}>
          {feedback}
          {!previousSuccess && receipt}
        </section>
      ),
      details: (op || pinned) && (
        <div className="local-host-maintenance-details">
          <b>{t(previousSuccess ? "host.lastOperation" : "maintenance.hostUpdates")}</b>
          {previousSuccess && receipt}
          {details}
        </div>
      ),
    });
  }

  return (
    <div className="set-section host-sheet-sec maint-section">
      <div className="sec-h">
        <span className="sec-h-title">{t("maintenance.permission")}</span>
        {checkButton && <span className="sec-act">{checkButton}</span>}
      </div>
      <div className="set-group maint-card">
        <div className="maint-main">
          <div className="maint-line">
            <div className="maint-title">
              {address && <b>{name}</b>}
              {address ? title && <span className="set-sub num">v{title}</span> : <b>{title ? `v${title}` : name}</b>}
              {status && <span className="set-sub">{t(`maintenance.source.${status.source}`)}</span>}
            </div>
            {managed && live && (
              <span className={`set-status ${inService ? "ok" : "att"}`}>
                {t(
                  inService
                    ? "host.state.running"
                    : status.state === "unconfirmed"
                      ? "host.state.unconfirmed"
                      : "host.operation.pending",
                )}
              </span>
            )}
          </div>

          {feedback}
          {release}
          {canAct && (
            <div className="maint-actions">
              {updateButton}
              {status.issue !== "build_outdated" && (
                <button
                  type="button"
                  className="btn sm"
                  disabled={locked}
                  onClick={() => action("restart", status.version)}
                >
                  <Icon name="reload" cls="xs" />
                  {t("host.action.restart")}
                </button>
              )}
              {previous && (
                <button
                  type="button"
                  className="btn sm ghost"
                  disabled={locked}
                  onClick={() => action("rollback", previous)}
                >
                  {t("maintenance.rollback", { version: previous })}
                </button>
              )}
            </div>
          )}
        </div>
        {receipt}
        {(address || status || pinned) && (
          <Disclosure summary={t("host.operationDetails")} className="maint-details">
            {details}
          </Disclosure>
        )}
      </div>
    </div>
  );
}
