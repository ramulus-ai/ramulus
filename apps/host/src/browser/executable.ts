import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

const CHROME_CANDIDATES: readonly string[] =
  process.platform === "darwin"
    ? [
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
        "/Applications/Chromium.app/Contents/MacOS/Chromium",
        "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
        join(homedir(), "Applications", "Google Chrome.app/Contents/MacOS/Google Chrome"),
        join(homedir(), "Applications", "Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary"),
        join(homedir(), "Applications", "Chromium.app/Contents/MacOS/Chromium"),
        join(homedir(), "Applications", "Microsoft Edge.app/Contents/MacOS/Microsoft Edge"),
        join(homedir(), "Applications", "Brave Browser.app/Contents/MacOS/Brave Browser"),
      ]
    : process.platform === "win32"
      ? [
          "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
          "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
          "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
          "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
        ]
      : [
          "/usr/bin/google-chrome",
          "/usr/bin/google-chrome-stable",
          "/usr/bin/chromium",
          "/usr/bin/chromium-browser",
          "/snap/bin/chromium",
          "/usr/bin/microsoft-edge",
        ];

export function findHeadlessBrowserExecutable(env: NodeJS.ProcessEnv = process.env): string | null {
  const override = env.RAMULUS_BROWSER_BIN?.trim();
  if (override && isExecutable(override)) return override;
  for (const candidate of CHROME_CANDIDATES) {
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

export function linuxFirefoxFallback(
  env: NodeJS.ProcessEnv,
  chromium = findHeadlessBrowserExecutable(env),
): string | null {
  const override = env.RAMULUS_FIREFOX_BIN?.trim();
  if (env.RAMULUS_BROWSER_BIN?.trim() || override === "0") return null;
  if (override) return isAbsolute(override) && isExecutable(override) ? override : null;
  if (chromium) return null;
  return ["/usr/bin/firefox-esr", "/usr/bin/firefox"].find(isExecutable) ?? null;
}

// The standalone helper and its children must never inherit Host credentials or loader hooks.
export function firefoxEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const keys = [
    "HOME",
    "USER",
    "LOGNAME",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "PATH",
    "TMPDIR",
    "TZ",
    "XAUTHORITY",
    "XDG_RUNTIME_DIR",
    "XDG_SESSION_TYPE",
    "DBUS_SESSION_BUS_ADDRESS",
  ];
  const child = Object.fromEntries(keys.filter((key) => env[key]).map((key) => [key, env[key]]));
  if (/^(?:unix)?:\d+(?:\.\d+)?$/.test(env.DISPLAY ?? "")) child.DISPLAY = env.DISPLAY;
  return child;
}
