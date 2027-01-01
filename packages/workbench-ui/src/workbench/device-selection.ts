import type { NativeDevice } from "@ramulus/core";
import type { T } from "../i18n.tsx";

// An AVD moves between a saved definition and a live transport. Only bridge
// these two forms by the verified console name. Never reattach a phone by
// model, serial alone or its position in a refreshed list.
export function selectedDevice(selected: NativeDevice | null, devices: readonly NativeDevice[]) {
  if (!selected) return null;
  const exact = devices.find((d) => d.id === selected.id);
  if (exact) {
    if (selected.avd && exact.avd && selected.avd !== exact.avd) return null;
    return exact;
  }
  if (selected.kind === "avd") return devices.find((d) => d.kind === "android" && d.avd === selected.name) ?? null;
  if (selected.avd) return devices.find((d) => d.kind === "avd" && d.name === selected.avd) ?? null;
  return null;
}

// Only the routing key survives a reload, never a serial, UDID or screen.
export function deviceHostKey(key: string) {
  return key.replace(/^devices:(?:tab\/[a-z0-9]+\/)?/, "");
}

export function tabletDevice(device: NativeDevice) {
  if (device.simulatorFamily) return device.simulatorFamily === "iPad";
  return device.apple ? device.apple.family === "iPad" : /tablet|ipad|galaxy[ _-]tab\b/i.test(device.name);
}

// An emulator can be offline before the console can report its AVD name.
// This is presentation only. Operations still require the verified target.
export function isExternalAndroid(device: NativeDevice) {
  return device.kind === "android" && !device.avd && !/^emulator-\d+$/.test(device.detail);
}

function androidLevel(device: NativeDevice) {
  return device.androidApi ?? (device.kind === "avd" && device.detail.match(/^android-(\d+)$/)?.[1]);
}

export function appleState(device: NativeDevice, t: T) {
  if (device.kind !== "apple" || device.state !== "unauthorized") return;
  return t(device.apple?.developerMode === false ? "mobileTools.enableDeveloper" : "mobileTools.appleUnpaired");
}

export function deviceType(device: NativeDevice, t: T) {
  if (device.kind === "apple") return t("mobileTools.appleType", { platform: device.detail });
  if (device.kind === "simulator") return t("mobileTools.simulatorType", { platform: devicePlatform(device) });
  if (isExternalAndroid(device)) {
    // A network endpoint can also be a forwarded transport.
    return t(
      /:\d+$|\._adb-tls-connect\._tcp\.?$/i.test(device.detail)
        ? "mobileTools.networkType"
        : "mobileTools.physicalType",
    );
  }
  const api = androidLevel(device);
  return api ? t("mobileTools.emulatorApi", { level: api }) : t("mobileTools.emulatorType");
}

export function devicePlatform(device: NativeDevice) {
  if (device.kind === "apple") return device.detail;
  if (device.kind === "simulator")
    return tabletDevice(device) ? device.detail.replace(/^iOS\b/, "iPadOS") : device.detail;
  const api = androidLevel(device);
  if (api) return `Android API\u00a0${api}`;
  // Discovery falls back to the serial as the name until a model is available.
  return device.kind === "android" && device.detail && device.detail !== device.name
    ? `Android · ${device.detail}`
    : "Android";
}
