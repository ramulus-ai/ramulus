import { createHash } from "node:crypto";
import { accessSync, constants } from "node:fs";
import { chmod, link, mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  type NativeInstallId,
  type NativeInstallItem,
  type NativeInstallPlan,
  type NativeResult,
  NativeUtility,
} from "@ramulus/core";
import { androidSdkRoot } from "./android-sdk.ts";
import { nativeBinary, nativeRun } from "./native-tools.ts";
import { verifyAxe } from "./simulator-input.ts";

type Env = NodeJS.ProcessEnv;
type Package = NativeInstallPlan["packages"][number];
type Method = NativeInstallPlan["method"];

// Exact package ids only. Neither Skill text nor a client controls a package
// manager argument or an executable path.
const utilities = {
  gh: ["gh", "GitHub.cli"],
  delta: ["git-delta", "dandavison.delta"],
} as const;

function canDownload() {
  try {
    accessSync("/usr/bin/curl", constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function installPlans(
  env: Env,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  extended = true,
): NativeInstallPlan[] {
  const plans: NativeInstallPlan[] = [];
  const find = (id: Parameters<typeof nativeBinary>[0]) => nativeBinary(id, env, platform);
  const winget = platform === "win32" && find("winget");
  const google =
    (platform === "darwin" && (arch === "arm64" || arch === "x64")) ||
    (platform === "linux" && arch === "x64" && canDownload());
  const manager = winget ? "winget" : (platform === "darwin" || platform === "linux") && find("brew") ? "brew" : null;
  if (manager) {
    for (const id of ["gh", ...(extended ? NativeUtility.options : [])] as const) {
      if (!find(id)) plans.push({ id, method: manager, packages: [id] });
    }
  }
  if (platform === "darwin" && google && !find("axe")) plans.push({ id: "axe", method: "axe", packages: ["axe"] });
  const android = find("android");
  const bootstrap = google ? "google" : winget && arch === "x64" ? "winget" : null;
  const missing: Package[] = [];
  if (!android && bootstrap) {
    plans.push({ id: "android", method: bootstrap, packages: ["android"] });
    missing.push("android");
  }
  const sdk: Method | null = android ? "sdk" : find("sdkmanager") ? "sdkmanager" : bootstrap;
  if (sdk) {
    for (const id of ["adb", "emulator"] as const) {
      if (find(id)) continue;
      plans.push({ id, method: sdk, packages: sdk === "google" || sdk === "winget" ? ["android", id] : [id] });
      missing.push(id);
    }
    if (missing.length > 1)
      plans.push({
        id: "androidKit",
        method: missing.includes("android") && bootstrap ? bootstrap : sdk,
        packages: missing,
      });
  }
  return plans;
}

// Install only the vendor launcher in the Host-managed bin directory. No shell
// profile edits, elevated permissions, arbitrary installer scripts or overwrites.
async function googleLauncher(env: Env, bin: string) {
  const variant = `${process.platform}_${process.arch === "arm64" ? "arm64" : "x86_64"}`;
  await mkdir(bin, { recursive: true, mode: 0o700 });
  const stage = await mkdtemp(join(bin, ".android-"));
  try {
    const file = join(stage, "android");
    const url = `https://dl.google.com/android/cli/latest/${variant}/android`;
    await nativeRun(
      env,
      "/usr/bin/curl",
      [
        "-q",
        "--fail",
        "--silent",
        "--show-error",
        "--proto",
        "=https",
        "--max-filesize",
        "33554432",
        "--output",
        file,
        url,
      ],
      { timeout: 120000 },
    );
    if (process.platform === "darwin") {
      await nativeRun(env, "/usr/bin/codesign", [
        "--verify",
        "--strict",
        "-R=anchor apple generic and certificate leaf[subject.OU] = EQHXZ8M8AV",
        file,
      ]);
    }
    await chmod(file, 0o755);
    await nativeRun(env, file, ["--no-metrics", "--version"], { timeout: 240000 });
    await link(file, join(bin, "android"));
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

// The upstream universal archive includes frameworks adjacent to the executable.
// Pin the complete distribution before extracting and publish a single link
// only after checking its signature and CLI. Never replace an existing tool.
async function installAxe(env: Env, bin: string) {
  const url = "https://github.com/cameroncooke/AXe/releases/download/v2.3.0/AXe-macOS-v2.3.0-universal.tar.gz";
  const digest = "30ce35792b98bf65374383ff68c764a55241402b4948f8bf660b156ddcb0357a";
  await mkdir(bin, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(join(bin, ".axe-"));
  try {
    const file = join(dir, "archive.tar.gz");
    await nativeRun(
      env,
      "/usr/bin/curl",
      [
        "-q",
        "--fail",
        "--silent",
        "--show-error",
        "--location",
        "--proto",
        "=https",
        "--max-filesize",
        "33554432",
        "--output",
        file,
        url,
      ],
      { timeout: 120000 },
    );
    if (
      createHash("sha256")
        .update(await readFile(file))
        .digest("hex") !== digest
    )
      throw new Error("invalid");
    await nativeRun(env, "/usr/bin/tar", ["-xzf", file, "-C", dir], { timeout: 30000 });
    await rm(file);
    await verifyAxe(env, join(dir, "axe"), "use");
    await symlink(join(basename(dir), "axe"), join(bin, "axe"));
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

async function installPackage(env: Env, bin: string, id: Package, method: Method) {
  if (id === "axe") return installAxe(env, bin);
  const opts = { timeout: 480000, limit: 4 * 1024 * 1024 };
  if (id === "adb" || id === "emulator") {
    const android = nativeBinary("android", env);
    const legacy = nativeBinary("sdkmanager", env);
    const root = androidSdkRoot(env);
    const pkg = id === "adb" ? "platform-tools" : "emulator";
    if (android)
      await nativeRun(
        env,
        android.file,
        ["--no-metrics", `--sdk=${root}`, "sdk", "install", "--no-downgrade", pkg],
        opts,
      );
    else if (legacy) await nativeRun(env, legacy.file, [`--sdk_root=${root}`, "--install", pkg], opts);
    else throw new Error("manual");
  } else if (method === "winget") {
    const exe = nativeBinary("winget", env);
    if (!exe) throw new Error("manual");
    await nativeRun(
      env,
      exe.file,
      [
        "install",
        "--id",
        id === "android" ? "Google.AndroidCLI" : utilities[id][1],
        "--exact",
        "--source",
        "winget",
        "--disable-interactivity",
        "--silent",
      ],
      opts,
    );
  } else if (id === "android") {
    await googleLauncher(env, bin);
  } else {
    const brew = nativeBinary("brew", env);
    if (!brew) throw new Error("manual");
    await nativeRun(
      { ...env, HOMEBREW_NO_AUTO_UPDATE: "1", HOMEBREW_NO_INSTALL_CLEANUP: "1" },
      brew.file,
      ["install", utilities[id][0]],
      opts,
    );
  }
  const resolved = nativeBinary(id, env);
  if (!resolved) throw new Error("manual");
  // -version boots the emulator's QEMU binary. Exercise the actual inventory
  // command instead, including on a fresh SDK without any saved devices.
  const args =
    id === "android"
      ? ["--no-metrics", "--version"]
      : id === "adb"
        ? ["version"]
        : id === "emulator"
          ? ["-list-avds"]
          : ["--version"];
  await nativeRun(env, resolved.file, args, { timeout: id === "android" ? 240000 : 60000 });
}

export type InstallProgress = (component: Package, state?: NativeInstallItem["state"]) => void;

// A batch enumerates approved packages, including any shared prerequisite.
// Re-plan each step so an SDK or package installed since the review is reused.
// Never pull in a new dependency which wasn't in the operator's selection.
export async function installNative(
  id: NativeInstallId | readonly Package[],
  env: Env,
  bin: string,
  progress?: InstallProgress,
): Promise<NativeResult["state"]> {
  const plans = () => installPlans(env);
  const packages = typeof id === "string" ? plans().find((plan) => plan.id === id)?.packages : id;
  if (!packages?.length) return "unavailable";

  // Only Android tools write the same SDK metadata. Keep them in one worker,
  // with the approved launcher first, so other packages can proceed immediately.
  const selected = new Set(packages);
  const android = (["android", "adb", "emulator"] as const).filter((pkg) => selected.delete(pkg));
  const jobs: Package[][] = [...selected].map((pkg) => [pkg]);
  if (android.length) jobs.unshift(android);

  const severity = ["ok", "unavailable", "manual", "failed", "unknown"] as const;
  let outcome: (typeof severity)[number] = "ok";
  function report(pkg: Package, state: Exclude<NativeInstallItem["state"], "waiting" | "running">) {
    progress?.(pkg, state);
    if (state !== "present" && severity.indexOf(state) > severity.indexOf(outcome)) outcome = state;
  }

  const worker = async () => {
    for (let job = jobs.shift(); job; job = jobs.shift()) {
      let launcherFailed = false;
      for (const pkg of job) {
        if (outcome === "unknown") {
          report(pkg, "unavailable");
          continue;
        }
        if (nativeBinary(pkg, env)) {
          report(pkg, "present");
          continue;
        }
        // Never invoke an unverified launcher left over from an earlier step.
        const plan = plans().find((p) => p.id === pkg);
        if (!plan || plan.packages.length !== 1 || (launcherFailed && plan.method !== "sdkmanager")) {
          report(pkg, "unavailable");
          continue;
        }
        try {
          progress?.(pkg);
          await installPackage(env, bin, pkg, plan.method);
          report(pkg, "ok");
        } catch (e) {
          if (pkg === "android") launcherFailed = true;
          const manual =
            (e instanceof Error && e.message === "manual") ||
            pkg === "adb" ||
            pkg === "emulator" ||
            plan.method === "winget";
          report(pkg, e instanceof Error && e.message === "interrupted" ? "unknown" : manual ? "manual" : "failed");
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(3, jobs.length) }, worker));
  return outcome;
}
