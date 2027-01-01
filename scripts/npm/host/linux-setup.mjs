// Bundled into the Linux Host. Never load the Host or open an existing profile here.
import { spawn, spawnSync } from "node:child_process";
import { lstatSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import {
  findHeadlessBrowserExecutable,
  firefoxEnv,
  isExecutable,
  linuxFirefoxFallback,
} from "../../../apps/host/src/browser/executable.ts";

const firefoxHelper = join(import.meta.dirname, "linux-browser.mjs");

export function startLinuxBrowser(home, env, register, chromium = findHeadlessBrowserExecutable(env)) {
  const firefox = linuxFirefoxFallback(env, null);
  if (!firefox) return;
  let pending;
  const start = () => {
    pending ??= new Promise((resolve) => {
      const child = spawn(process.execPath, [firefoxHelper, "--serve", firefox, home, String(process.pid)], {
        env: firefoxEnv(env),
        stdio: ["ignore", "ignore", "inherit", "ipc"],
      });
      const timeout = setTimeout(() => {
        child.kill("SIGTERM");
        resolve(false);
      }, 32_000);
      const finish = (ok) => {
        clearTimeout(timeout);
        resolve(ok);
      };
      child.once("message", (msg) => finish(msg === "ready"));
      child.once("exit", () => finish(false));
      child.once("error", () => finish(false));
      child.unref();
    }).finally(() => {
      pending = undefined;
    });
    return pending;
  };
  register?.(start);
  if (linuxFirefoxFallback(env, chromium)) void start();
}

function checkFirefoxLaunch(executable, env) {
  return (
    spawnSync(process.execPath, [firefoxHelper, "--check", executable], {
      env: firefoxEnv(env),
      timeout: 32_000,
      stdio: "ignore",
    }).status === 0
  );
}

const desktopTools = ["Xvfb", "xvfb-run", "xauth", "dbus-run-session", "openbox", "xterm"];
const wlrootsTools = ["wtype", "grim"];
const desktopPackages = ["xvfb", "xauth", "dbus-daemon", "openbox", "xterm", "xfonts-base", "at-spi2-core"];

function probeX11(display, env) {
  if (!/^(?:unix)?:\d+(?:\.\d+)?$/.test(display ?? "")) return null;
  const query = (timeout) =>
    spawnSync("xdpyinfo", ["-display", display, "-ext", "SHAPE"], {
      env: { ...env, LC_ALL: "C" },
      encoding: "utf8",
      timeout,
      maxBuffer: 4 * 1024 * 1024,
    });
  // Reopen a stalled local VNC connection once. Never retry an authorization failure.
  const first = query(2000);
  const info = first.error?.code === "ETIMEDOUT" ? query(8000) : first;
  if (info.status !== 0 || info.error) return null;
  if (!/^number of extensions:/m.test(info.stdout)) return { x11OverlayMissing: null };
  // An accessible desktop can still be missing the extensions needed for a click-through overlay.
  const missing = [];
  if (!/^[ \t]+RANDR[ \t]*$/m.test(info.stdout)) missing.push("RandR");
  const shape = /^SHAPE version (\d+)\.(\d+)/m.exec(info.stdout);
  const oldShape = shape && (Number(shape[1]) < 1 || (Number(shape[1]) === 1 && Number(shape[2]) < 1));
  if (!/^[ \t]+SHAPE[ \t]*$/m.test(info.stdout) || oldShape) missing.push("SHAPE 1.1");
  return { x11OverlayMissing: missing.length || shape ? missing : null };
}

// A local VNC session can pass its display number without exporting DISPLAY.
// Only follow that explicit hint, never enumerate other sessions or borrow their credentials.
function localVncCandidate(env, stat) {
  if (
    env.DISPLAY ||
    env.WAYLAND_DISPLAY ||
    env.SSH_CONNECTION ||
    env.SSH_TTY ||
    env.SSH_CLIENT ||
    env.RAMULUS_COMPUTER_AUTOSTART === "0" ||
    !/^:?(?:0|[1-9]\d{0,4})$/.test(env.VNC_DISPLAY ?? "")
  )
    return null;
  const number = env.VNC_DISPLAY.replace(/^:/, "");
  try {
    const socket = stat(`/tmp/.X11-unix/X${number}`);
    if (!socket.isSocket() || socket.uid !== process.getuid()) return null;
    return `:${number}`;
  } catch {
    return null;
  }
}

export function localVncDisplay(env, { stat = lstatSync, check = probeX11 } = {}) {
  const display = localVncCandidate(env, stat);
  return display && check(display, env) ? display : null;
}

function checkHeadlessLaunch(binary, env) {
  let profile;
  try {
    profile = mkdtempSync(join(tmpdir(), "ramulus-browser-check-"));
    const probe = spawnSync(
      binary,
      [
        "--headless=new",
        `--user-data-dir=${profile}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-background-networking",
        "--disable-sync",
        "--dump-dom",
        "data:text/html,<title>ramulus-browser-check</title>",
      ],
      { env, timeout: 12000, killSignal: "SIGKILL", encoding: "utf8", maxBuffer: 65536 },
    );
    return probe.status === 0 && probe.stdout.includes("<title>ramulus-browser-check</title>");
  } catch {
    return false;
  } finally {
    if (profile) {
      try {
        rmSync(profile, { recursive: true, force: true, maxRetries: 2 });
      } catch {
        // A lingering child can still own files. Preserve the diagnostic result, including --json.
      }
    }
  }
}

function distribution() {
  try {
    return /^ID=["']?([a-z0-9.-]+)["']?$/m.exec(readFileSync("/etc/os-release", "utf8"))?.[1] ?? "unknown";
  } catch {
    return "unknown";
  }
}

export function installPlan({ distro, git, missing, driver, browser, target, ffmpeg, chineseFonts }, withBrowser) {
  if (!["debian", "ubuntu"].includes(distro)) return [];
  const packages = [];
  if (!git) packages.push("git");
  if (target === "server") return packages;
  if (target === "workstation" && !ffmpeg) packages.push("ffmpeg");
  if (target === "workstation" && !chineseFonts) packages.push("fontconfig", "fonts-noto-cjk");
  if (missing.length) packages.push(...(target === "wlroots" ? wlrootsTools : desktopPackages));
  if (driver === "cannot-start") packages.push("libx11-6", "libxi6", "libxtst6", "libxkbcommon0");
  // Ubuntu's chromium-browser can require a separate snap service.
  if (withBrowser && !browser && distro === "debian") packages.push("chromium", "chromium-sandbox");
  return packages;
}

export function checkLinux(root, env, withBrowser, wlroots = false) {
  const dirs = (env.PATH ?? "").split(delimiter).filter(isAbsolute);
  const has = (tool) => dirs.some((dir) => isExecutable(join(dir, tool)));
  const binary = env.RAMULUS_COMPUTER_BIN?.trim() || join(root, "bin", "ramulus-computer");
  const probe =
    isAbsolute(binary) && isExecutable(binary)
      ? spawnSync(binary, ["--version"], { env, timeout: 5000, encoding: "utf8", maxBuffer: 8192 })
      : null;
  const driver = !probe
    ? "missing"
    : probe.status === 0 && /^ramulus-computer \d+\./.test(probe.stdout)
      ? "ready"
      : "cannot-start";
  const missing = (wlroots ? wlrootsTools : desktopTools).filter((tool) => !has(tool));
  const chromium = findHeadlessBrowserExecutable(
    env.RAMULUS_BROWSER_BIN && !isAbsolute(env.RAMULUS_BROWSER_BIN) ? {} : env,
  );
  let firefox = linuxFirefoxFallback(env, chromium);
  const executable = firefox ?? chromium;
  let browserStatus = !executable
    ? "missing"
    : !withBrowser
      ? "found"
      : (firefox ? checkFirefoxLaunch(firefox, env) : checkHeadlessLaunch(executable, env))
        ? "ready"
        : "cannot-start";
  if (chromium && !firefox && browserStatus === "cannot-start") {
    const fallback = linuxFirefoxFallback(env, null);
    if (fallback && checkFirefoxLaunch(fallback, env)) {
      firefox = fallback;
      browserStatus = "ready";
    }
  }
  const x11 = driver === "ready" ? probeX11(env.DISPLAY || localVncCandidate(env, lstatSync), env) : null;
  const git = has("git");
  const state = {
    distro: distribution(),
    target: wlroots ? "wlroots" : "virtual",
    git,
    driver,
    missing,
    browser: executable !== null,
    browserEngine: firefox ? "firefox" : chromium ? "chromium" : null,
    browserStatus,
    localDesktop: x11 !== null,
    x11OverlayMissing: env.WAYLAND_DISPLAY ? null : (x11?.x11OverlayMissing ?? null),
    ffmpeg: has("ffmpeg"),
    chineseFonts:
      has("fc-list") &&
      spawnSync("fc-list", ["--quiet", ":lang=zh-cn"], { env, stdio: "ignore", timeout: 3000 }).status === 0,
    library: /loading shared libraries: ([a-zA-Z0-9_.+-]+):/.exec(probe?.stderr ?? "")?.[1] ?? null,
    virtualDesktop: driver === "ready" && (wlroots ? desktopTools.every(has) : !missing.length),
  };
  return {
    ...state,
    ready: git && driver === "ready" && !missing.length && (!withBrowser || browserStatus === "ready"),
    packages: installPlan(state, withBrowser),
  };
}

function report(state, t) {
  const mark = (ok) => (ok ? t("found", "已找到") : t("missing", "未找到"));
  console.log("Linux", state.distro, process.arch);
  console.log("Git", mark(state.git));
  console.log(
    "Computer",
    state.driver === "ready"
      ? t("driver responds", "驱动可运行")
      : state.driver === "missing"
        ? t("check RAMULUS_COMPUTER_BIN or reinstall this Host", "请检查 RAMULUS_COMPUTER_BIN 或重新安装 Host")
        : t("driver failed to start", "驱动无法启动"),
    state.library ?? "",
  );
  console.log(
    state.target === "wlroots" ? t("wlroots tools", "wlroots 工具") : t("Virtual desktop tools", "虚拟桌面工具"),
    state.missing.length ? `${t("missing", "缺少")} ${state.missing.join(", ")}` : mark(true),
  );
  if (state.localDesktop) console.log(t("Local X11 desktop available.", "本地 X11 桌面可用。"));
  if (state.x11OverlayMissing?.length)
    console.log(
      t("The cursor overlay and live annotations also require", "光标浮层和实时标注还需要"),
      state.x11OverlayMissing.join(", "),
    );
  console.log(
    state.browserEngine ? `Browser (${state.browserEngine})` : "Browser",
    state.browserStatus === "cannot-start"
      ? t("headless launch failed", "无头启动失败")
      : state.browserStatus === "ready"
        ? t("headless launch verified", "无头启动验证通过")
        : mark(state.browser),
  );
  console.log("ffmpeg", mark(state.ffmpeg), t("(optional)", "（可选）"));
  console.log(t("Chinese fonts", "中文字体"), mark(state.chineseFonts));
  if (state.packages.length) console.log("apt-get install --no-install-recommends", ...state.packages);
  if (!state.browser && !state.packages.includes("chromium")) {
    console.log(
      t(
        "For Browser, install Chromium or Firefox. Set RAMULUS_BROWSER_BIN for Chromium or RAMULUS_FIREFOX_BIN for Firefox.",
        "如需 Browser，请安装 Chromium 或 Firefox。可用 RAMULUS_BROWSER_BIN 指定 Chromium，或用 RAMULUS_FIREFOX_BIN 指定 Firefox。",
      ),
    );
  }
  if (state.target === "wlroots") {
    console.log(
      t(
        "In the graphical session, set RAMULUS_COMPUTER_ENABLE_WAYLAND=1 before starting the Host. Capture and input depend on the compositor.",
        "请在图形会话中设置 RAMULUS_COMPUTER_ENABLE_WAYLAND=1，再启动 Host。捕获与输入取决于合成器。",
      ),
    );
  } else if (state.virtualDesktop) console.log(t("Start with", "启动参数"), "serve --virtual-desktop");
}

export function setupLinux(root, args, env, t) {
  const withBrowser = args.includes("--browser");
  const check = () => checkLinux(root, env, withBrowser, args.includes("--wlroots"));
  let state = check();
  if (args.includes("--json")) console.log(JSON.stringify(state));
  else report(state, t);
  if (args.includes("--install") && state.packages.length) {
    if (!installPackages(state.packages, env, t)) return 1;
    state = check();
    report(state, t);
  }
  return state.ready ? 0 : 1;
}

export function installPackages(packages, env, t) {
  const apt = "/usr/bin/apt-get";
  const command = process.getuid() === 0 ? [apt] : ["/usr/bin/sudo", apt];
  for (const flags of [["update"], ["install", "--no-install-recommends", ...packages]]) {
    const result = spawnSync(command[0], [...command.slice(1), ...flags], { stdio: "inherit", env });
    if (result.status !== 0) {
      console.error(
        t(
          "Package installation failed. Ask the administrator to install the listed packages and run setup again.",
          "安装未完成。请管理员安装上列软件包，然后重新运行 setup。",
        ),
      );
      return false;
    }
  }
  return true;
}
