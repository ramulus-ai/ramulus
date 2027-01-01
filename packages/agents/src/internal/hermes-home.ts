import { lstat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { linkDirectory } from "./isolation-links.ts";
import { windowsEnv } from "./windows-launch.ts";

/** Resolve the same login for the CLI, catalog, gateway and Host login lease. */
export function hermesHome(env: NodeJS.ProcessEnv, home?: string, platform = process.platform): string {
  const read = (key: string) => (platform === "win32" ? windowsEnv(env, key) : env[key])?.trim();
  const explicit = read("HERMES_HOME");
  if (explicit) return explicit;
  const base = home || read("HOME") || read("USERPROFILE") || homedir();
  const suffix = read("HERMES_DATA_DIR_SUFFIX") || "";
  const name = `hermes${/^[a-z0-9._-]*$/i.test(suffix) ? suffix : ""}`;
  return platform === "win32"
    ? join(read("LOCALAPPDATA") || join(base, "AppData", "Local"), name)
    : join(base, `.${name}`);
}

// Native named profiles keep the package manager in the installation root.
export function hermesInstallRoot(home: string) {
  return basename(dirname(home)) === "profiles" ? dirname(dirname(home)) : home;
}

/** Source installs need their selected dependency generation even for --version.
 * Link only the package store. The login, memories and gateway remain private. */
export async function linkHermesInstall(env: NodeJS.ProcessEnv, directory: string) {
  const root = hermesInstallRoot(resolve(hermesHome(env)));
  const source = join(root, "installs");
  const target = join(directory, "installs");
  if (!(await lstat(source)).isDirectory() || !(await lstat(directory)).isDirectory()) return;
  // Never replace a private install or follow a redirected installs directory.
  await linkDirectory(await realpath(source), target);
}
