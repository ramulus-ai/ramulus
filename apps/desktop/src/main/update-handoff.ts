import { execFileSync } from "node:child_process";
import { dirname, join, win32 } from "node:path";
import type { DesktopUpgradeAttempt, DesktopUpgradeIdentity } from "@ramulus/workbench-ui";
import { desktopRuntimeIdentity } from "./distribution.ts";
import { sameIdentity } from "./update-install.ts";

// Only probe on a recent launch of the exact build that handed off the update.
// Even a stuck helper must not permanently lock someone out of their installation.
const MAX_HANDOFF_AGE = 5 * 60_000;

function queryInstaller(file: string, args: string[]) {
  return execFileSync(file, args, {
    encoding: "utf8",
    windowsHide: true,
    timeout: process.platform === "win32" ? 1500 : 500,
    stdio: ["ignore", "pipe", "ignore"],
  });
}

function runningInstaller(attempt: DesktopUpgradeAttempt): boolean {
  if (process.platform === "darwin") {
    const label = `${desktopRuntimeIdentity(attempt.source.channel).appId}.ShipIt`;
    const program = join(dirname(process.execPath), "../Frameworks/Squirrel.framework/Resources/ShipIt");
    // launchd retains inactive jobs and Squirrel leaves its state plist after a swap.
    const job = queryInstaller("/bin/launchctl", ["print", `gui/${process.getuid?.()}/${label}`]);
    return shipItRunning(job, program);
  }
  // AppImage replaces the executable synchronously before relaunch.
  return process.platform === "win32" && nsisRunning(attempt.target, process.env, queryInstaller);
}

export function nsisRunning(
  target: DesktopUpgradeIdentity,
  env: NodeJS.ProcessEnv,
  query: typeof queryInstaller,
): boolean {
  const root = env.SystemRoot;
  const session = env.SESSIONNAME;
  if (!root || !win32.isAbsolute(root) || !session || target.architecture !== "win32-x64") return false;
  if (!/^\d+\.\d+\.\d+(?:-(?:beta|nightly)\.\d+)?$/.test(target.version)) return false;
  // NSIS runs the exact, versioned release asset in the interactive session.
  const prefix = target.channel === "nightly" ? "Ramulus-Nightly" : "Ramulus";
  const name = `${prefix}-${target.version}-win-x64.exe`;
  const result = query(win32.join(root, "System32", "tasklist.exe"), [
    "/FI",
    `IMAGENAME eq ${name}`,
    "/FI",
    `SESSIONNAME eq ${session}`,
    "/FO",
    "CSV",
    "/NH",
  ]);
  return result.split(/\r?\n/).some((line) => line.toLowerCase().startsWith(`"${name.toLowerCase()}",`));
}

export function shipItRunning(job: string, program: string): boolean {
  // launchctl also prints state and process information for nested resources.
  const fields = job
    .split("\n")
    .filter((line) => /^\t\S/.test(line))
    .map((line) => line.trim());
  return (
    fields.includes(`program = ${program}`) &&
    fields.includes("state = running") &&
    fields.some((line) => /^pid = [1-9]\d*$/.test(line))
  );
}

export function shouldYieldToInstaller(
  attempt: DesktopUpgradeAttempt | undefined,
  current: DesktopUpgradeIdentity,
  probe = runningInstaller,
): boolean {
  if (!attempt || attempt.result !== "pending" || !sameIdentity(attempt.source, current)) return false;
  const age = Date.now() - attempt.attemptedAt;
  if (age < 0 || age > MAX_HANDOFF_AGE || sameIdentity(attempt.target, current)) return false;
  try {
    return probe(attempt);
  } catch {
    // Missing jobs, permissions and timeouts must leave normal startup and retry available.
    return false;
  }
}
