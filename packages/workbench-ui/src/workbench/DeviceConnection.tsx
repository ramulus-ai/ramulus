import type { NativeInventory } from "@ramulus/core";
import { useState } from "react";
import { useT } from "../i18n.tsx";
import { Icon, type IconName } from "../icons.tsx";
import { Seg } from "../settings/controls.tsx";
import { NativeToolIcon } from "../settings/NativeToolIcon.tsx";
import { useShell } from "../shell/context.ts";
import { WizardFooter, WizardStep } from "../ui/Wizard.tsx";
import { isExternalAndroid } from "./device-selection.ts";

export type DevicePlatform = "android" | "apple";
export function PlatformPicker({
  value,
  change,
  disabled,
}: {
  value: DevicePlatform;
  change: (value: DevicePlatform) => void;
  disabled: boolean;
}) {
  const t = useT();
  return (
    <Seg<DevicePlatform>
      className="device-platform"
      label={t("mobileTools.platform")}
      value={value}
      options={[
        [
          "android",
          <span key="android" className="device-platform-name">
            <NativeToolIcon id="android" />
            {t("mobileTools.android")}
          </span>,
        ],
        [
          "apple",
          <span key="apple" className="device-platform-name">
            <NativeToolIcon id="devicectl" />
            {t("mobileTools.apple")}
          </span>,
        ],
      ]}
      onChange={change}
      disabled={disabled}
    />
  );
}

export function DeviceSetup({
  issues,
  apple,
  android,
  empty,
  busy,
  connect,
  create,
  canCreate,
}: {
  issues: NativeInventory["issues"];
  apple: NativeInventory["apple"];
  android: boolean;
  empty: boolean;
  busy: boolean;
  connect: () => void;
  create: (() => void) | undefined;
  canCreate: boolean;
}) {
  const api = useShell();
  const t = useT();
  function action(icon: IconName, label: string, hint: string, run: () => void, disabled = false) {
    return (
      <button type="button" disabled={busy || disabled} onClick={run}>
        <Icon name={icon} cls="sm" />
        <span>
          {label}
          {empty && <small>{hint}</small>}
        </span>
        {empty && <Icon name="chev" cls="xs" />}
      </button>
    );
  }
  function setup(id: NativeInventory["issues"][number]) {
    return action("sliders", t(`mobileTools.setup.${id}`), t(`mobileTools.hint.${id}`), () =>
      api.openSettings("nativeCli", `nativeCli.${id}`),
    );
  }
  return (
    <>
      <div className={empty ? "device-add device-choices" : "device-add"}>
        {apple
          ? action("link", t("mobileTools.connectDevice"), t("mobileTools.connectBoth"), connect)
          : issues.includes("adb")
            ? setup("adb")
            : action("link", t("mobileTools.connect"), t("mobileTools.connectionHint"), connect)}
        {create &&
          action(
            "plus",
            t("mobileTools.avdCreate"),
            t(
              apple?.runtimes
                ? android
                  ? "mobileTools.createBoth"
                  : "mobileTools.createApple"
                : "mobileTools.emulatorHint",
            ),
            create,
            !canCreate,
          )}
        {issues.includes("emulator") && setup("emulator")}
        {issues.includes("simctl") && setup("simctl")}
      </div>
      {empty && !create && !issues.includes("emulator") && (
        <p className="device-setup-note">{t("mobileTools.empty")}</p>
      )}
    </>
  );
}

/** Pairing stays on the Host. Only refresh discovery here, never select a transport. */
export function DeviceConnection({
  host,
  initial,
  check,
  close,
  reveal,
}: {
  host: string;
  initial: NativeInventory;
  check: () => Promise<NativeInventory | null>;
  close: () => void;
  reveal: (id: string) => void;
}) {
  const t = useT();
  const [platform, setPlatform] = useState<DevicePlatform>(
    initial.apple && initial.issues.includes("adb") ? "apple" : "android",
  );
  const apple = platform === "apple";
  const setup = apple
    ? initial.apple?.discovery === "setup"
      ? "devicectl"
      : null
    : initial.issues.includes("adb")
      ? "adb"
      : null;
  const api = useShell();
  const [method, setMethod] = useState<"usb" | "wifi">("usb");
  const [checking, setChecking] = useState(false);
  const [unchanged, setUnchanged] = useState(false);
  const [unavailable, setUnavailable] = useState(initial.apple?.discovery === "unavailable");
  const steps = apple
    ? method === "wifi"
      ? [t("mobileTools.wifiNetwork", { host }), t("mobileTools.appleWifi"), t("mobileTools.appleNearby")]
      : [t("mobileTools.appleCable", { host }), t("mobileTools.appleTrust"), t("mobileTools.applePair")]
    : method === "usb"
      ? [t("mobileTools.usbEnable"), t("mobileTools.usbCable", { host }), t("mobileTools.usbAllow")]
      : [t("mobileTools.wifiNetwork", { host }), t("mobileTools.wifiEnable"), t("mobileTools.wifiPair")];

  async function discover() {
    if (setup) {
      close();
      api.openSettings("nativeCli", `nativeCli.${setup}`);
      return;
    }
    setChecking(true);
    setUnchanged(false);
    const result = await check();
    setChecking(false);
    if (!result || (apple ? !result.apple || result.apple.discovery === "setup" : result.issues.includes("adb")))
      return close();
    if (apple) {
      setUnavailable(result.apple?.discovery !== "available");
      if (result.apple?.discovery !== "available") return;
    }
    const changed = result.devices.find(
      (d) =>
        (apple ? d.kind === "apple" : isExternalAndroid(d)) &&
        d.state !== "offline" &&
        !initial.devices.some(
          (old) => old.id === d.id && old.state === d.state && old.apple?.developerMode === d.apple?.developerMode,
        ),
    );
    if (!changed) return setUnchanged(true);
    reveal(changed.id);
    close();
  }

  return (
    <>
      <WizardStep stepKey="connect" cls="device-connect">
        {initial.apple && (
          <PlatformPicker
            value={platform}
            disabled={checking}
            change={(next) => {
              setPlatform(next);
              setUnchanged(false);
            }}
          />
        )}
        {!setup && (
          <div className="device-method">
            <span>{t("mobileTools.connectionMethod")}</span>
            <Seg<"usb" | "wifi">
              label={t("mobileTools.connectionMethod")}
              value={method}
              options={[
                ["usb", t("mobileTools.usb")],
                ["wifi", t(apple ? "mobileTools.wifiNetworkName" : "mobileTools.wifi")],
              ]}
              disabled={checking}
              onChange={(next) => {
                setMethod(next);
                setUnchanged(false);
              }}
            />
          </div>
        )}
        {setup ? (
          <p className="device-setup-note">{t(apple ? "mobileTools.setupApple" : "mobileTools.hint.adb")}</p>
        ) : (
          <>
            <ol>
              {steps.map((step, index) => (
                <li key={step}>
                  <span aria-hidden="true">{index + 1}</span>
                  {step}
                </li>
              ))}
            </ol>
            <div role="status" data-attention={unchanged || (apple && unavailable)}>
              <Icon name={unchanged || (apple && unavailable) ? "info" : "lock"} cls="sm" />
              {apple
                ? t(
                    unavailable
                      ? "mobileTools.appleUnavailable"
                      : unchanged
                        ? method === "wifi"
                          ? "mobileTools.appleWifiRetry"
                          : "mobileTools.appleRetry"
                        : "mobileTools.applePrivacy",
                  )
                : unchanged
                  ? t(method === "usb" ? "mobileTools.usbRetry" : "mobileTools.wifiRetry")
                  : t("mobileTools.privacy")}
            </div>
          </>
        )}
      </WizardStep>
      <WizardFooter
        onCancel={close}
        primaryType="button"
        primaryLabel={t(setup ? (apple ? "mobileTools.setupAppleTool" : "mobileTools.setup.adb") : "mobileTools.find")}
        primaryBusy={checking}
        onPrimary={() => void discover()}
      />
    </>
  );
}
