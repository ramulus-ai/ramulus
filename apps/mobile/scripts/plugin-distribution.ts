import { pluginRuntimePolicy } from "@ramulus/core";

// One Capacitor Web build is used for both stores. The native build selects
// its own channel and updater. This receipt is for packaging checks only.
export const pluginPolicyFile = "plugin-distribution.json";
export function mobilePluginPolicy(direct: boolean) {
  const ids = direct ? (["apk"] as const) : (["play", "app-store", "testflight"] as const);
  return {
    format: 1,
    updates: direct ? "direct" : "store",
    profiles: ids.map((id) => pluginRuntimePolicy(id)),
  };
}
export function mobilePluginBuild(direct: boolean) {
  return {
    __RAMULUS_DIRECT_APK__: JSON.stringify(direct),
    __RAMULUS_STORE_BUILD__: JSON.stringify(!direct),
  };
}
