import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  NativeAndroidImage,
  type NativeAvdAction,
  type NativeAvdManager,
  NativeAvdName,
  type NativeDevice,
  type NativeInventory,
  type NativeResult,
  unidentifiedEmulator,
} from "@ramulus/core";
import { androidSdkRoot } from "./android-sdk.ts";
import { nativeBinary, nativeRun } from "./native-tools.ts";

type Env = NodeJS.ProcessEnv;
const abi = process.arch === "arm64" ? "arm64-v8a" : "x86_64";
async function children(root: string) {
  return (await readdir(root, { withFileTypes: true }).catch(() => []))
    .filter((item) => item.isDirectory())
    .map((item) => item.name);
}
export async function avdTools(env: Env): Promise<NativeAvdManager | undefined> {
  if (!nativeBinary("avdmanager", env)) return;
  const root = join(androidSdkRoot(env), "system-images");
  const images: string[] = [];
  for (const version of (await children(root)).filter((name) => /^android-[1-9]\d{0,2}$/.test(name)).slice(0, 64)) {
    for (const tag of (await children(join(root, version))).slice(0, 32)) {
      const pkg = ["system-images", version, tag, abi].join(";");
      if (!NativeAndroidImage.safeParse(pkg).success) continue;
      const dir = join(root, version, tag, abi);
      if (
        await stat(join(dir, "system.img"))
          .then((s) => s.isFile())
          .catch(() => false)
      )
        images.push(pkg);
    }
  }
  images.sort((a, b) => Number(b.split(";")[1]?.slice(8)) - Number(a.split(";")[1]?.slice(8)));
  const install = `system-images;android-36;default;${abi}`;
  return {
    images: images.slice(0, 128),
    ...(!images.includes(install) && nativeBinary("sdkmanager", env) ? { install } : {}),
  };
}
const exists = async (path: string) =>
  lstat(path).then(
    () => true,
    (e: NodeJS.ErrnoException) => e.code !== "ENOENT",
  );
// Share the checks with inventory, but always re-read the index before a write.
export async function inspectAvdProfile(
  home: string,
  name: string,
  index?: string,
): Promise<{ config: string } | { issue: NonNullable<NativeDevice["avdProfileIssue"]> }> {
  if (!NativeAvdName.safeParse(name).success) return { issue: "unavailable" };
  const root = await realpath(home);
  const ini = join(root, `${name}.ini`);
  if ((await realpath(ini)) !== ini) return { issue: "external" };
  const path = (index ?? (await readFile(ini, "utf8"))).match(/^path=(.+)$/m)?.[1]?.trim();
  if (!path) return { issue: "unavailable" };
  const expected = join(root, `${name}.avd`);
  // The configured home can itself be an alias (for example on macOS).
  // Only accept its direct child and still reject redirected profiles.
  if (
    (resolve(path) !== expected && resolve(path) !== resolve(home, `${name}.avd`)) ||
    (await realpath(path)) !== expected
  )
    return { issue: "external" };
  const config = join(expected, "config.ini");
  if ((await realpath(config)) !== config) return { issue: "external" };
  if (await exists(join(expected, "hardware-qemu.ini.lock"))) return { issue: "locked" };
  return { config };
}

export async function manageAvd(
  env: Env,
  home: string,
  action: NativeAvdAction,
  discover: () => Promise<NativeInventory>,
): Promise<NativeResult["state"]> {
  const tool = nativeBinary("avdmanager", env);
  const tools = await avdTools(env);
  if (!tool || !tools) return "unavailable";
  if (action.kind === "avdImage") {
    const sdk = nativeBinary("sdkmanager", env);
    if (!sdk || action.image !== tools.install) return "unavailable";
    // Never accept SDK terms on the operator's behalf.
    try {
      await nativeRun(env, sdk.file, [`--sdk_root=${androidSdkRoot(env)}`, "--install", action.image], {
        timeout: 1200000,
        limit: 4 * 1024 * 1024,
      });
    } catch (e) {
      return e instanceof Error && e.message === "interrupted" ? "unknown" : "manual";
    }
    return (await avdTools(env))?.images.includes(action.image) ? "ok" : "manual";
  }
  const source = action.id.startsWith("avd:") ? action.id.slice(4) : "";
  if (!NativeAvdName.safeParse(source).success) return "unavailable";
  const before = await discover();
  // An offline or unidentified emulator could be the one about to change.
  if (before.issues.some((i) => i === "adb" || i === "emulator") || unidentifiedEmulator(before.devices))
    return "unavailable";
  const destination = action.kind === "avdCreate" ? source : action.kind === "avdDelete" ? null : action.name;
  if (
    destination &&
    (before.devices.some(
      (d) => (d.avd ?? (d.kind === "avd" ? d.name : "")).toLowerCase() === destination.toLowerCase(),
    ) ||
      (await exists(join(home, `${destination}.ini`))) ||
      (await exists(join(home, `${destination}.avd`))))
  )
    return "conflict";
  let config = "";
  if (action.kind !== "avdCreate") {
    if (
      !before.devices.some((d) => d.kind === "avd" && d.id === action.id && d.state === "stopped") ||
      before.devices.some((d) => d.avd === source)
    )
      return "unavailable";
    const profile = await inspectAvdProfile(home, source).catch(() => null);
    if (!profile || "issue" in profile) return "unavailable";
    config = await readFile(profile.config, "utf8").catch(() => "");
    if (!config) return "unavailable";
  }
  let args: string[];
  if (action.kind === "avdDelete") {
    if (action.confirmName !== source) return "unavailable";
    args = ["delete", "avd", "-n", source];
  } else if (action.kind === "avdRename") {
    args = ["move", "avd", "-n", source, "-r", action.name];
  } else {
    // Duplicate the hardware profile and system image into a clean device.
    // Existing writable disks, accounts, snapshots and paths never cross over.
    const image =
      action.kind === "avdCopy"
        ? config
            .match(/^image\.sysdir\.1=(.+)$/m)?.[1]
            ?.trim()
            .replace(/[/\\]$/, "")
            .replaceAll(/[/\\]/g, ";")
        : action.image;
    const profile =
      action.kind === "avdCopy" ? config.match(/^hw\.device\.name=([A-Za-z0-9_ .-]{1,80})$/m)?.[1] : action.profile;
    if (!image || !tools.images.includes(image) || !profile || !destination) return "unavailable";
    args = ["create", "avd", "-n", destination, "-k", image, "-d", profile];
  }
  // Only creation can ask about a custom hardware profile. Other commands
  // may exit before a write to their unused stdin completes.
  await nativeRun(env, tool.file, args, { timeout: 90000, ...(args[0] === "create" ? { stdin: "no\n" } : {}) });
  const after = await discover();
  if (after.issues.includes("emulator")) return "unknown";
  const present = (name: string) => after.devices.some((d) => (d.kind === "avd" && d.name === name) || d.avd === name);
  if (destination && !present(destination)) return "unknown";
  if ((action.kind === "avdRename" || action.kind === "avdDelete") && present(source)) return "unknown";
  return "ok";
}
