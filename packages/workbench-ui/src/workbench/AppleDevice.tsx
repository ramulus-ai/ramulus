import type { HostClient } from "@ramulus/client";
import type { NativeDevice, NativeDeviceAction } from "@ramulus/core";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { saveClientFileDetailed } from "../platform-io.ts";
import { useShell } from "../shell/context.ts";
import { DeviceApps } from "./DeviceApps.tsx";
import { DeviceMark } from "./DeviceStatus.tsx";
import { appleState } from "./device-selection.ts";

type Props = {
  device: NativeDevice;
  devices: NonNullable<HostClient["nativeDevices"]>;
  toolbar: ReactNode;
  warning: ReactNode;
  busy: boolean;
  visible: boolean;
  refresh: () => void;
  apps: boolean;
  initialApps: boolean;
  perform: (action: NativeDeviceAction, onSuccess: () => void) => Promise<void>;
};

// Physical Apple devices have an on-demand still, not a live input surface.
export function AppleDevice({
  device,
  devices,
  toolbar,
  warning,
  busy,
  visible,
  refresh,
  apps,
  initialApps,
  perform,
}: Props) {
  const t = useT();
  const [panel, openApps] = useState(initialApps);
  const [revision, update] = useState(0);
  const ready = device.state === "ready";
  const meta = device.apple;
  const showApps = ready && apps && panel;
  return (
    <>
      {toolbar}
      {warning}
      {showApps ? (
        <>
          <div className="device-apple-back">
            <button type="button" className="btn" onClick={() => openApps(false)}>
              <Icon name="back" cls="sm" />
              {t("mobileTools.deviceInfo")}
            </button>
          </div>
          <DeviceApps
            developerOnly
            active
            visible={visible}
            id={device.id}
            devices={devices}
            revision={revision}
            busy={busy}
            perform={(action) =>
              perform(action, () => {
                if (action.kind === "app" && action.operation === "uninstall") update((r) => r + 1);
              })
            }
          />
        </>
      ) : (
        <div className="devices-body">
          <div className="devices-nav device-apple">
            <div className="device-choices">
              <div className="device-entry">
                <div className="device-choice">
                  <DeviceMark device={device} />
                  <span>
                    <b>{meta?.model ?? meta?.family ?? device.name}</b>
                    <small data-state={device.state}>
                      <span>{appleState(device, t) ?? t(`mobileTools.${device.state}`)}</span>
                      {" · "}
                      {device.detail}
                      {meta?.transport &&
                        ` · ${t(meta.transport === "usb" ? "mobileTools.usb" : "mobileTools.wifiNetworkName")}`}
                    </small>
                  </span>
                </div>
                <button
                  type="button"
                  className="ibtn"
                  disabled={busy}
                  onClick={refresh}
                  aria-label={t("right.refresh")}
                  data-tip={t("right.refresh")}
                >
                  <Icon name="reload" />
                </button>
              </div>
            </div>
            {ready ? (
              <AppleActions
                device={device}
                devices={devices}
                enabled={visible && !busy}
                visible={visible}
                apps={apps}
                open={() => openApps(true)}
              />
            ) : (
              <div className="device-apple-note" role="status">
                <Icon name={device.state === "offline" ? "link" : "lock"} />
                <span>
                  {t(
                    device.state === "offline"
                      ? "mobileTools.appleOffline"
                      : meta?.developerMode === false
                        ? "mobileTools.developerHint"
                        : "mobileTools.trustHint",
                  )}
                </span>
              </div>
            )}
          </div>
        </div>
      )}
    </>
  );
}

function AppleActions({
  device,
  devices,
  enabled,
  visible,
  apps,
  open,
}: Pick<Props, "device" | "devices" | "apps" | "visible"> & { enabled: boolean; open: () => void }) {
  const t = useT();
  const api = useShell();
  const [picture, setPicture] = useState<{ url: string; blob: Blob } | null>(null);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => {
    if (!visible) {
      setPicture(null);
      setPending(false);
      setFailed(false);
    }
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [visible]);
  useEffect(
    () => () => {
      if (picture) URL.revokeObjectURL(picture.url);
    },
    [picture],
  );
  async function capture() {
    if (!enabled || request.current || !device.apple?.capture) return;
    const controller = new AbortController();
    request.current = controller;
    setPending(true);
    setFailed(false);
    try {
      const blob = await devices.screen(device.id, controller.signal);
      if (!controller.signal.aborted) setPicture({ url: URL.createObjectURL(blob), blob });
    } catch {
      if (!controller.signal.aborted) setFailed(true);
    } finally {
      if (!controller.signal.aborted) {
        request.current = null;
        setPending(false);
      }
    }
  }
  async function save(blob: Blob) {
    const filename = `screenshot-${Date.now()}.png`;
    try {
      const result = await saveClientFileDetailed({ blob, filename }, api.platform);
      if (!result.canceled)
        api.overlays.toast(
          result.saved ? t("media.savedToast", { name: result.filename ?? filename }) : t("media.downloadFailed"),
        );
    } catch {
      api.overlays.toast(t("media.downloadFailed"));
    }
  }
  return (
    <>
      <div className="device-apple-actions">
        {device.apple?.capture && (
          <button type="button" className="btn primary" disabled={!enabled || pending} onClick={() => void capture()}>
            {pending ? <span className="spin" /> : <Icon name="camera" cls="sm" />}
            {t(pending ? "mobileTools.capturing" : picture ? "mobileTools.recapture" : "mobileTools.capture")}
          </button>
        )}
        {picture && (
          <button type="button" className="btn" disabled={!enabled || pending} onClick={() => void save(picture.blob)}>
            <Icon name="download" cls="sm" />
            {t("mobileTools.save")}
          </button>
        )}
        {apps && (
          <button type="button" className="btn" disabled={!enabled || pending} onClick={open}>
            <Icon name="panels" cls="sm" />
            {t("mobileTools.developerApps")}
          </button>
        )}
      </div>
      {failed ? (
        <div className="device-issue" role="alert">
          {t("mobileTools.captureFailed")}
        </div>
      ) : (
        !picture && (
          <div className="device-apple-note">
            <Icon name="lock" cls="sm" />
            {t(device.apple?.capture ? "mobileTools.applePrivacy" : "mobileTools.appleNoCapture")}
          </div>
        )
      )}
      {picture && (
        <img
          className="device-apple-shot"
          alt={t("mobileTools.still", { name: device.name })}
          src={picture.url}
          onError={() => {
            setPicture(null);
            setFailed(true);
          }}
        />
      )}
    </>
  );
}
