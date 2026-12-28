import { type HostClient, HostRequestError } from "@ramulus/client";
import type { NativeAvdAction, NativeDevice, NativeDeviceAction, NativeInventory } from "@ramulus/core";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { type HostResourceState, useHostResource } from "../model/use-host-resource.ts";
import { type ApkInstall, runNative } from "../native-operation.ts";
import { HostPicker } from "../settings/controls.tsx";
import { useShell, useStageSplitCapability } from "../shell/context.ts";
import { allKeys } from "../state/layout.ts";
import { newId, useUi } from "../state/ui-store.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { formDialog } from "../ui/form-dialog.tsx";
import type { MenuItem } from "../ui/overlays.tsx";
import { openAgentDraftWithContext } from "./actions.tsx";
import { avdMenu, createDevice } from "./DeviceAvds.tsx";
import { DeviceInputNote, DeviceMenu, DeviceScreen } from "./DeviceScreen.tsx";
import { DeviceBoot, DeviceMark, DeviceStatus } from "./DeviceStatus.tsx";
import { devicePlatform, selectedDevice } from "./device-selection.ts";
import { useDeviceSession } from "./device-session.ts";
import { devicesKey } from "./keys.ts";
import "./devices.css";

type Props = { tabKey: string; hostKey: string; hidden: boolean; paneId: string };
type Devices = NonNullable<HostClient["nativeDevices"]>;
type Inventory = NativeInventory | "legacy" | "forbidden";
function useVisible(hidden: boolean) {
  const [visible, setVisible] = useState(() => !document.hidden);
  useEffect(() => {
    const update = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  return !hidden && visible;
}

export function DevicesView({ tabKey, hostKey, hidden, paneId }: Props) {
  const api = useShell();
  const t = useT();
  const sources = useHostTree((s) => s.hostSources);
  const connection = useHostTree((s) => s.connection);
  const source = sources?.find((s) => s.key === hostKey);
  const online = source
    ? source.enabled && source.connection === "live"
    : !sources?.length && hostKey === "local" && connection === "live";
  const reconnecting =
    (source?.enabled ?? true) &&
    (source?.connection ?? connection) === "reconnecting" &&
    (!source?.authorization || source.authorization.expiresAt > Date.now());
  const [retain, setRetain] = useState(online);
  useEffect(() => {
    if (!reconnecting) {
      setRetain(online);
      return;
    }
    const timer = setTimeout(() => setRetain(false), 15000);
    return () => clearTimeout(timer);
  }, [online, reconnecting]);
  const client =
    api.host.directory?.clientForHost?.(hostKey) ??
    (source?.local || (!sources?.length && hostKey === "local") ? api.host.client : null);
  const settings = useUi((s) => s.settings);
  const visible = useVisible(hidden || !!settings);
  const scope = JSON.stringify([
    "mobileDevices",
    hostKey,
    source?.reference,
    source?.authorization?.device,
    source?.authorization?.expiresAt,
  ]);
  const picker = (
    <HostPicker
      sources={sources}
      value={hostKey}
      onChange={(key) => api.openTab(devicesKey(key), { dest: "workbench", paneId })}
    />
  );
  return (
    <div className="device-workbench">
      {(!online && !(retain && reconnecting)) || !client || !client.nativeDevices ? (
        <DeviceStatus icon="info" label={t(!online || !client ? "notif.hostOfflineTitle" : "nativeCli.legacy")}>
          {picker}
          <button type="button" className="btn" onClick={() => api.openSettings("nativeCli")}>
            {t("nativeCli.title")}
          </button>
        </DeviceStatus>
      ) : (
        <DeviceList
          key={scope}
          {...{ tabKey, hostKey, paneId, visible, scope, picker, online }}
          devices={client.nativeDevices}
        />
      )}
    </div>
  );
}

type ListProps = {
  tabKey: string;
  hostKey: string;
  scope: string;
  paneId: string;
  visible: boolean;
  online: boolean;
  devices: Devices;
  picker: ReactNode;
};
// Input updates should never make an idle inventory stale on the same render.
function DeviceList(props: ListProps) {
  const api = useShell();
  const { scope, visible, devices, online } = props;
  const resource = useHostResource<Inventory>(
    api.host,
    scope,
    async (signal) => {
      try {
        return await devices.list(signal);
      } catch (e) {
        if (e instanceof HostRequestError) {
          if (e.status === 403 || e.status === 401) return "forbidden";
          if (e.status === 404) return "legacy";
        }
        throw e;
      }
    },
    { staleTimeMs: 4000, gcTimeMs: 30000, enabled: visible && online },
  );
  // Following a transport break, require a new inventory before using a
  // cached transport ID. A different Host instance remounts the entire screen.
  const [recheck, setRecheck] = useState(!online);
  const { refresh } = resource;
  useEffect(() => {
    if (!online) {
      setRecheck(true);
      return;
    }
    if (!visible || !recheck) return;
    let disposed = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    async function check() {
      const ok = await refresh();
      if (disposed) return;
      if (ok) setRecheck(false);
      else retry = setTimeout(() => void check(), 3000);
    }
    void check();
    return () => {
      disposed = true;
      clearTimeout(retry);
    };
  }, [online, recheck, refresh, visible]);
  return <DeviceWorkspace {...props} online={online && !recheck} resource={resource} />;
}

function OpenAfterInstall({ change }: { change: (value: boolean) => void }) {
  const [open, setOpen] = useState(false);
  const t = useT();
  return (
    <button
      type="button"
      className="dlg-confirm-skip device-open-after"
      role="switch"
      aria-checked={open}
      onClick={() => {
        setOpen(!open);
        change(!open);
      }}
    >
      <span className="dlg-confirm-skip-lbl">{t("mobileTools.openAfterInstall")}</span>
      <span className="switch" aria-hidden="true" data-checked={open || undefined} />
    </button>
  );
}

function DeviceWorkspace({
  tabKey,
  hostKey,
  scope,
  online,
  paneId,
  visible,
  devices,
  picker,
  resource,
}: ListProps & { resource: HostResourceState<Inventory> }) {
  const api = useShell();
  const split = useStageSplitCapability();
  const t = useT();
  const ws = useUi((s) => s.ws);
  const workspace =
    ws && (!api.host.directory || api.host.directory.sourceForWorkspace(ws)?.key === hostKey) ? ws : null;
  const binding = useUi((s) => s.deviceTabs[tabKey]);
  const [chosen, chooseLocal] = useState<NativeDevice | null>(null);
  const dedicated = tabKey !== devicesKey(hostKey);
  const selected = dedicated ? (binding?.scope === scope ? binding.device : null) : chosen;
  const select = useCallback(
    (device: NativeDevice | null) => {
      if (!dedicated) return chooseLocal(device);
      api.ui.getState().set((s) => {
        const deviceTabs = { ...s.deviceTabs };
        if (device) deviceTabs[tabKey] = { device, scope };
        else delete deviceTabs[tabKey];
        return { deviceTabs };
      });
    },
    [dedicated, api, scope, tabKey],
  );
  useEffect(() => {
    if (binding && binding.scope !== scope) select(null);
  }, [binding, scope, select]);
  const [intent, setIntent] = useState<Pick<NativeDeviceAction | ApkInstall | NativeAvdAction, "id" | "kind"> | null>(
    null,
  );
  const [error, setError] = useState<"unknown" | "failed" | "inputChanged" | null>(null);
  const [restored, resetScreen] = useState(0);
  const [capture, setCapture] = useState(0);
  const pending = useRef<AbortController | null>(null);
  const confirmedStop = useRef<string | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  const { data, refresh, loading, refreshing } = resource;
  const report = data && typeof data !== "string" && (!resource.error || (!online && resource.retryable)) ? data : null;
  const connected = useRef(online);
  connected.current = online;
  const list = report?.devices ?? [];
  const available = list
    .filter((d) => d.state !== "broken")
    .sort((a, b) => Number(b.state === "ready") - Number(a.state === "ready"));
  const broken = list.filter((d) => d.state === "broken");
  const empty = !!report && !available.length && !broken.length;
  const current = selectedDevice(selected, list);
  // ADB can stay offline longer than the boot receipt. Reconcile from inventory,
  // never start a second instance or offer a wipe during this gap.
  const { session, boots } = useDeviceSession(devices, scope, report?.instance);
  const bootState = current && session.boot(current);
  const checkingStart = bootState === "checking" || bootState === "running";
  const starting = Array.from(boots.values()).includes("checking") || list.some((d) => d.state === "starting");
  useEffect(() => {
    if (report && boots.size) session.reconcile(report.devices);
  }, [report, session, boots]);
  const refreshManually = () => {
    const unresolved = Array.from(boots)
      .filter(([, state]) => state === "unresolved")
      .map(([key]) => key);
    void refresh().then((updated) => {
      if (updated) {
        session.acknowledge(unresolved);
        setError(null);
      }
    });
  };
  useEffect(() => {
    if (!visible || !online || !starting || intent || refreshing) return;
    const timer = setTimeout(() => void refresh(), 3000);
    return () => clearTimeout(timer);
  }, [visible, online, refresh, starting, intent, refreshing]);
  useEffect(() => {
    if (intent || !report || !selected) return;
    const stopped = confirmedStop.current === selected.id;
    confirmedStop.current = null;
    if (!current) {
      select(null);
      // An emulator outside this Host's AVD home has no saved row to return to.
      if (!stopped) setError((prev) => prev ?? "failed");
    } else if (selected.id !== current.id || (!selected.avd && current.avd)) {
      // A transient offline row may lack a console name. Keep the last verified
      // identity until discovery can match the saved AVD again.
      select(current);
    }
  }, [report, current, intent, selected, select]);
  // A selection replaces the menu's anchor. Hand focus to the matching
  // control only for an explicit switch, never on background discovery.
  const focusId = useRef<string | null>(null);
  function focusChoice(id: string, node: HTMLButtonElement | null) {
    if (!node || node.disabled || id !== focusId.current) return;
    focusId.current = null;
    if (visible) node.focus();
  }
  const [appsTarget, setAppsTarget] = useState<string | null>(null);
  const [logTarget, setLogTarget] = useState<string | null>(null);
  const choose = (device: NativeDevice | null, logs = false, apps = false) => {
    setAppsTarget(apps && device ? device.id : null);
    setLogTarget(logs && device ? device.id : null);
    focusId.current = device?.id === current?.id ? null : (device?.id ?? current?.id ?? null);
    select(device);
    setError(null);
  };
  async function perform(
    action: NativeDeviceAction | ApkInstall,
    target = current,
    onSuccess?: (opened?: boolean) => void,
  ) {
    if (!connected.current || !report || pending.current || !target || target.id !== action.id) return;
    if ((action.kind === "start" || action.kind === "coldBoot" || action.kind === "erase") && session.boot(target))
      return;
    const controller = new AbortController();
    pending.current = controller;
    if (
      action.kind === "stop" ||
      action.kind === "restart" ||
      action.kind === "apk" ||
      (action.kind === "app" && (action.operation === "clear" || action.operation === "uninstall"))
    ) {
      const title =
        action.kind === "app"
          ? t(`mobileTools.${action.operation}`)
          : action.kind === "apk"
            ? t("mobileTools.installApk")
            : t(`mobileTools.${action.kind}`);
      let open = false;
      const confirmed = await api.overlays.confirm({
        title,
        body:
          action.kind === "app" ? (
            t("mobileTools.deleteAppData", { app: action.appId, device: target.name })
          ) : action.kind === "apk" ? (
            <>
              <div>{t("mobileTools.installOn", { file: action.file.name, device: target.name })}</div>
              {report.apkLaunch && (
                <OpenAfterInstall
                  change={(value) => {
                    open = value;
                  }}
                />
              )}
            </>
          ) : (
            target.name
          ),
        ok: title,
        danger: action.kind === "app" || action.kind === "stop",
      });
      if (!confirmed || !connected.current || controller.signal.aborted) {
        pending.current = null;
        return;
      }
      if (action.kind === "apk" && open) action = { ...action, open: true };
    }
    // A new boot opens the screen even if the previous session ended in logs.
    const boot =
      action.kind === "start" || action.kind === "restart" || action.kind === "coldBoot" || action.kind === "erase";
    const trackBoot =
      action.kind === "start" || action.kind === "coldBoot" || (action.kind === "erase" && target.kind === "avd");
    const finishBoot = trackBoot ? session.begin(target) : undefined;
    if (boot) choose(target);
    setIntent({ kind: action.kind, id: action.id });
    setError(null);
    const { state: result, opened } = await runNative(devices, report.instance, action, controller.signal);
    // Keep other tabs guarded until discovery confirms the new transport.
    finishBoot?.(result === "unknown" || result === "ok");
    if (controller.signal.aborted) return;
    if (result !== "ok") {
      const changed =
        result === "unavailable" &&
        current?.simulatorInput === "axe" &&
        !boot &&
        action.kind !== "stop" &&
        action.kind !== "app";
      if (!trackBoot || result !== "unknown")
        setError(result === "unknown" ? "unknown" : changed ? "inputChanged" : "failed");
    }
    if (result === "ok") onSuccess?.(opened);
    if (current && action.kind === "stop" && result === "ok") confirmedStop.current = action.id;
    if (result === "ok" && (action.kind === "app" || action.kind === "apk" || action.kind === "erase")) {
      api.overlays.toast(
        t(
          action.kind === "app"
            ? `mobileTools.${action.operation}Done`
            : action.kind === "apk"
              ? action.open
                ? opened
                  ? "mobileTools.installedOpened"
                  : "mobileTools.openManually"
                : "mobileTools.apkDone"
              : "mobileTools.erased",
        ),
      );
    }
    const restore =
      action.kind === "snapshot" && action.operation === "load" && (result === "ok" || result === "unknown");
    if (restore) {
      resetScreen((n) => n + 1);
      setAppsTarget(null);
      setLogTarget(null);
    }
    if (boot || restore || action.kind === "stop" || result !== "ok") {
      // A successful ADB reboot can issue a new transport ID. Rebind only through its verified AVD name.
      if (((action.kind === "restart" && result === "ok") || restore) && target.avd)
        select({ id: `avd:${target.avd}`, kind: "avd", name: target.avd, detail: target.detail, state: "stopped" });
      await refresh();
    } else if (action.kind !== "app" || action.operation !== "terminate") setCapture((n) => n + 1);
    setIntent(null);
    pending.current = null;
  }
  const issue = resource.error
    ? t("nativeCli.error")
    : data === "forbidden"
      ? t("sys.readOnlyNotice")
      : data === "legacy"
        ? t("nativeCli.legacy")
        : null;
  function openDevice(device: NativeDevice) {
    const state = api.ui.getState();
    const existing = allKeys(api.group(state, "workbench")).find((key) => {
      const tab = state.deviceTabs[key];
      return tab?.scope === scope && selectedDevice(tab.device, [device]);
    });
    const key = existing ?? `devices:tab/${newId("d")}/${hostKey}`;
    if (!existing) state.set((s) => ({ deviceTabs: { ...s.deviceTabs, [key]: { device, scope } } }));
    select(null);
    setError(null);
    api.openTab(key, { dest: "workbench", paneId });
  }
  function pair() {
    if (!workspace) return;
    const key = openAgentDraftWithContext(api, workspace, "", undefined, {
      paneId,
      stayInPlace: true,
      guidanceScenario: null,
    });
    api.openTab(key, { dest: "workbench", beside: { paneId, force: true } });
  }
  async function manage(action: NativeAvdAction) {
    if (!report?.avdManager || pending.current || !connected.current) return t("mobileTools.failed");
    const controller = new AbortController();
    pending.current = controller;
    setIntent({ id: action.id, kind: action.kind });
    setError(null);
    try {
      const result = await runNative(devices, report.instance, action, controller.signal);
      if (controller.signal.aborted) return t("mobileTools.unknown");
      if (
        result.state === "ok" &&
        current?.id === action.id &&
        (action.kind === "avdDelete" || action.kind === "avdRename")
      )
        choose(null);
      await refresh();
      if (result.state === "unknown") setError("unknown");
      if (result.state === "ok") {
        api.overlays.toast(t("mobileTools.avdDone"));
        return null;
      }
      return t(
        result.state === "unknown"
          ? "mobileTools.unknown"
          : result.state === "conflict"
            ? "mobileTools.avdDuplicate"
            : result.state === "manual"
              ? "mobileTools.avdSetup"
              : "mobileTools.avdFailed",
      );
    } finally {
      pending.current = null;
      setIntent(null);
    }
  }
  const avdOptions =
    report?.avdManager && online && !report.issues.includes("adb") && !report.issues.includes("emulator")
      ? { tools: report.avdManager, devices: list, submit: manage }
      : null;
  function confirmErase(device: NativeDevice) {
    formDialog(api.overlays, {
      title: t(device.kind === "avd" ? "mobileTools.eraseBoot" : "mobileTools.erase"),
      sub: t("mobileTools.eraseWarning", { name: device.name }),
      fields: [{ id: "name", label: t("mobileTools.confirmDevice"), placeholder: device.name }],
      ok: t("mobileTools.erase"),
      submit: async ({ name }) => {
        if (name !== device.name) return { field: "name", message: t("mobileTools.mismatch") };
        void perform({ kind: "erase", id: device.id, confirmName: name }, device);
        return null;
      },
    });
  }
  function deviceMenu(device: NativeDevice, inList: boolean) {
    const items: MenuItem[] = [];
    if (inList && report?.management && devices.apps && device.state === "ready")
      items.push({ label: t("mobileTools.apps"), icon: "panels", run: () => choose(device, false, true) });
    if (inList && device.state === "ready")
      items.push({ label: t("mobileTools.logs"), icon: "term", run: () => choose(device, true) });
    if (!inList && workspace && split.mode !== "single")
      items.push({ label: t("mobileTools.pair"), icon: split.defaultDir === "col" ? "splitD" : "splitR", run: pair });
    if (!dedicated || inList)
      items.push({ label: t("mobileTools.openTab"), icon: "externalLink", run: () => openDevice(device) });
    if (!inList) {
      if (items.length) items.push({ sep: true });
      items.push({ label: t("right.refresh"), icon: "reload", disabled: refreshing, run: refreshManually });
    }
    if (!inList || device.state !== "ready")
      items.push({ label: t("nativeCli.title"), icon: "sliders", run: () => api.openSettings("nativeCli") });
    if (
      report?.management &&
      !session.boot(device) &&
      error !== "unknown" &&
      device.state === "stopped" &&
      (device.kind === "simulator" || (device.kind === "avd" && !report.issues.includes("adb")))
    ) {
      items.push({ sep: true });
      if (device.kind === "avd")
        items.push({
          label: t("mobileTools.coldBoot"),
          icon: "bolt",
          run: () => void perform({ kind: "coldBoot", id: device.id }, device),
        });
      items.push({
        label: t(device.kind === "avd" ? "mobileTools.eraseBoot" : "mobileTools.erase"),
        icon: "trash",
        danger: true,
        run: () => confirmErase(device),
      });
    }
    if (
      avdOptions &&
      device.kind === "avd" &&
      device.state === "stopped" &&
      !session.boot(device) &&
      error !== "unknown"
    ) {
      items.push({ sep: true }, ...avdMenu(api, device, avdOptions));
    }
    if (device.state === "ready" && (device.kind === "simulator" || device.avd))
      items.push(
        { sep: true },
        ...(report?.management
          ? [
              {
                label: t("mobileTools.restart"),
                icon: "reset" as const,
                run: () => void perform({ kind: "restart", id: device.id }, device),
              },
            ]
          : []),
        {
          label: t("mobileTools.stop"),
          icon: "stop",
          danger: true,
          run: () => void perform({ kind: "stop", id: device.id }, device),
        },
      );
    return items;
  }
  function startControl(device: NativeDevice, compact: boolean) {
    const setup = device.kind === "avd" && report?.issues.includes("adb");
    const label = t(setup ? "nativeCli.adb" : "mobileTools.start");
    return (
      <button
        type="button"
        className={compact ? "ibtn device-start" : "btn primary"}
        aria-label={compact ? `${label} · ${device.name}` : undefined}
        data-tip={compact ? label : undefined}
        disabled={!!intent}
        onClick={() =>
          setup
            ? api.openSettings("nativeCli", "nativeCli.adb")
            : void perform({ kind: "start", id: device.id }, device)
        }
      >
        <Icon name={setup ? "sliders" : "play"} cls="sm" />
        {!compact && label}
      </button>
    );
  }
  const describe = (device: NativeDevice) => `${t(`mobileTools.${device.state}`)} · ${devicePlatform(device)}`;
  const stageState =
    intent?.kind === "stop"
      ? "stopping"
      : checkingStart || (intent && ["start", "restart", "erase", "coldBoot"].includes(intent.kind))
        ? "starting"
        : current?.state;
  const stageDescription = current && stageState && `${t(`mobileTools.${stageState}`)} · ${devicePlatform(current)}`;
  const heading = current && (
    <button
      type="button"
      ref={(node) => focusChoice(current.id, node)}
      className="device-switch"
      aria-label={`${t("mobileTools.devices")} · ${current.name} · ${stageDescription}`}
      aria-haspopup="menu"
      data-tip={`${current.name} · ${stageDescription}`}
      data-state={online ? stageState : "offline"}
      disabled={!!intent || !online}
      onClick={(e) => {
        const choices: MenuItem[] = available.map((device) => ({
          label: device.name,
          sub: describe(device),
          mark: <DeviceMark device={device} />,
          checked: device.id === current.id,
          run: () => choose(device),
        }));
        if (choices.length) choices.push({ sep: true });
        choices.push({
          label: t("mobileTools.devices"),
          icon: "list",
          run: () => {
            if (dedicated) api.openTab(devicesKey(hostKey), { dest: "workbench", paneId });
            else choose(null);
          },
        });
        api.overlays.menu(e.currentTarget, choices, {
          cls: "device-picker",
          align: "start",
          toggle: true,
          focus: e.detail === 0,
        });
      }}
    >
      <Icon name="list" cls="device-compact-icon" />
      <span className="device-dot" aria-hidden="true" />
      <span className="ell">{dedicated ? devicePlatform(current) : current.name}</span>
      <Icon name="down" cls="xs" />
    </button>
  );
  const warningKey = bootState === "unresolved" ? "unknown" : error;
  const warning = warningKey && !checkingStart && (
    <div role="alert" className="device-issue">
      {t(`mobileTools.${warningKey}`)}
    </div>
  );
  const row = (d: NativeDevice) => {
    const guard = session.boot(d);
    const state =
      guard && guard !== "unresolved"
        ? "starting"
        : intent?.kind === "stop" && intent.id === d.id
          ? "stopping"
          : d.state;
    return (
      <div className="device-entry" key={d.id}>
        <button
          type="button"
          ref={(node) => focusChoice(d.id, node)}
          className="device-choice"
          aria-description={d.state === "ready" ? t("mobileTools.privacy") : undefined}
          data-tip={d.state === "ready" ? t("mobileTools.privacy") : undefined}
          disabled={!!intent}
          onClick={() => choose(d)}
        >
          <DeviceMark device={d} />
          <span>
            <b>{d.name}</b>
            <small data-state={state}>
              <span>
                {t(
                  guard === "unresolved"
                    ? "mobileTools.unknown"
                    : guard === "checking"
                      ? "mobileTools.checking"
                      : `mobileTools.${state}`,
                )}
              </span>{" "}
              · {devicePlatform(d)}
            </small>
          </span>
        </button>
        {!guard && state === "stopped" && startControl(d, true)}
        <DeviceMenu name={d.name} items={deviceMenu(d, true)} busy={!!intent} />
      </div>
    );
  };
  if (!online && stageState !== "ready") return <DeviceStatus pending label={t("computer.reconnecting")} />;
  if (!current || !stageState)
    return (
      <div className="devices-body">
        <div className="devices-nav">
          <div className="device-toolbar">
            <strong>{t(available.length ? "mobileTools.choose" : "mobileTools.devices")}</strong>
            {avdOptions && (available.length > 0 || broken.length > 0) && (
              <button
                className="ibtn"
                type="button"
                aria-label={t("mobileTools.avdCreate")}
                data-tip={t("mobileTools.avdCreate")}
                disabled={!!intent || loading || refreshing || error === "unknown"}
                onClick={() => createDevice(api, avdOptions)}
              >
                <Icon name="plus" />
              </button>
            )}
            <button
              type="button"
              className="ibtn"
              aria-label={t("right.refresh")}
              data-tip={t("right.refresh")}
              disabled={loading || refreshing || !!intent}
              onClick={refreshManually}
            >
              {refreshing ? <span className="spin" /> : <Icon name="reload" />}
            </button>
            <button
              type="button"
              className="ibtn"
              data-tip={t("nativeCli.title")}
              aria-label={t("nativeCli.title")}
              onClick={() => api.openSettings("nativeCli")}
            >
              <Icon name="sliders" />
            </button>
          </div>
          {picker}
          {issue ? (
            <DeviceStatus icon="info" label={issue} />
          ) : loading ? (
            <DeviceStatus pending label={t("common.loading")} />
          ) : empty ? (
            <DeviceStatus label={t("mobileTools.empty")}>
              {avdOptions && (
                <button type="button" className="btn primary" onClick={() => createDevice(api, avdOptions)}>
                  <Icon name="plus" cls="sm" />
                  {t("mobileTools.avdCreate")}
                </button>
              )}
            </DeviceStatus>
          ) : null}
          {report?.issues.map((id) => (
            <button
              type="button"
              className="device-issue"
              key={id}
              onClick={() => api.openSettings("nativeCli", `nativeCli.${id}`)}
            >
              <Icon name="info" cls="sm" />
              {t(`nativeCli.${id}`)}
              <Icon name="chev" cls="xs" />
            </button>
          ))}
          {warning}
          {available.length > 0 && <div className="device-choices">{available.map(row)}</div>}
          {!!broken.length && (
            <Disclosure variant="section" summary={t("mobileTools.broken")} trailing={broken.length}>
              {broken.map(row)}
            </Disclosure>
          )}
        </div>
      </div>
    );
  const menu = deviceMenu(current, false);
  const toolbar = (
    <div className="device-toolbar">
      {heading}
      <DeviceMenu items={menu} busy={!!intent} />
    </div>
  );
  return (
    <section className="device-stage">
      {stageState === "ready" ? (
        <DeviceScreen
          key={JSON.stringify([report?.instance, current.id, restored])}
          session={session}
          disconnected={!online}
          device={current}
          initialLogs={logTarget === current.id}
          initialApps={appsTarget === current.id}
          management={!!report?.management}
          androidKeyboard={!!report?.androidKeyboard}
          androidPreview={!!report?.androidPreview}
          androidVideo={!!report?.androidVideo}
          androidArtwork={!!report?.androidArtwork}
          fileInstance={report?.androidFiles ? report.instance : undefined}
          androidContact={!!report?.androidContact && !!current.avd && (current.androidApi ?? 0) >= 34}
          contactPending={intent?.kind === "contact"}
          inputPending={!!intent && ["tap", "swipe", "key", "button", "text"].includes(intent.kind)}
          snapshots={!!report?.androidSnapshots}
          installing={intent?.kind === "apk"}
          {...{ devices, paneId, workspace, visible, capture, heading, menu, warning }}
          busy={!!intent}
          perform={(action, onSuccess) => perform(action, current, onSuccess)}
        />
      ) : stageState === "starting" ? (
        <div className="device-live" data-immersive="false">
          {toolbar}
          {warning}
          <div className="device-surface">
            <DeviceBoot
              ratio={session.ratio(current)}
              device={current}
              label={t(
                bootState === "checking"
                  ? "mobileTools.checking"
                  : intent?.kind === "erase"
                    ? "mobileTools.erasing"
                    : intent?.kind === "restart"
                      ? "mobileTools.restarting"
                      : "mobileTools.starting",
              )}
            />
          </div>
          <DeviceInputNote device={current} />
        </div>
      ) : (
        <>
          {toolbar}
          {warning}
          <DeviceStatus
            device={current}
            pending={stageState === "stopping"}
            label={t(`mobileTools.${stageState}`)}
            icon={current.state === "stopped" ? "moon" : current.state === "unauthorized" ? "lock" : "info"}
          >
            {current.state === "stopped" && !intent && !bootState && error !== "unknown" ? (
              startControl(current, false)
            ) : !intent && stageState !== "stopping" ? (
              <button type="button" className="btn" disabled={refreshing} onClick={refreshManually}>
                {t("right.refresh")}
              </button>
            ) : null}
          </DeviceStatus>
        </>
      )}
    </section>
  );
}
