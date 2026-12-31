import type { NativeToolId } from "@ramulus/core";

const xcode = "https://developer.apple.com/xcode/";
export const nativeCliLinks: Record<NativeToolId | "rg" | "jq", string> = {
  gh: "https://cli.github.com/",
  delta: "https://github.com/dandavison/delta",
  rg: "https://github.com/BurntSushi/ripgrep",
  jq: "https://jqlang.org/download/",
  android: "https://developer.android.com/tools/agents/android-cli/download",
  adb: "https://developer.android.com/tools/releases/platform-tools",
  emulator: "https://developer.android.com/studio/run/managing-avds",
  simctl: xcode,
  devicectl: xcode,
  axe: "https://github.com/cameroncooke/AXe",
};
