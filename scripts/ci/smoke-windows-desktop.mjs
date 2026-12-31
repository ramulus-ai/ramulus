// Public packaged Nightly on a disposable, standard GitHub-hosted Windows VM only.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { open } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { nightlyOrigin, validateManifest } from "../../infra/releases-worker/nightly.mjs";
import { exerciseCli, run, testEnv } from "./smoke-windows-cli.mjs";
import { recorder } from "./windows-report.mjs";

export function selectInstaller(manifest) {
  const { version, sha, assets } = validateManifest(manifest);
  const asset = assets.find((item) => item.kind === "desktop" && item.target === "win32-x64");
  assert.ok(asset && asset.size <= 1024 ** 3);
  return { version, sha, asset };
}

async function download(url, ms) {
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(ms) });
  if (response.status !== 200) throw new Error("http");
  return response;
}

export async function saveInstaller(asset, body, path) {
  const file = await open(path, "wx");
  const hash = createHash("sha256");
  let size = 0;
  try {
    for await (const chunk of body) {
      size += chunk.byteLength;
      if (size > asset.size) throw new Error("digest");
      hash.update(chunk);
      await file.writeFile(chunk);
    }
    if (size !== asset.size || hash.digest("hex") !== asset.sha256) throw new Error("digest");
  } finally {
    await file.close();
  }
}

async function port() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function powershell(script, env, timeout = 15_000) {
  const result = run(
    "pwsh.exe",
    ["-NoProfile", "-NonInteractive", "-Command", `$ErrorActionPreference='Stop'\n${script}`],
    { env, timeout },
  );
  if (result.status !== 0) throw new Error("process");
  return result.stdout.trim();
}

const installScript = `
$signature = (Get-AuthenticodeSignature -LiteralPath $env:SETUP_FILE).Status
if ($signature -ne $env:EXPECTED_SIGNATURE) { throw 'Unexpected installer signature' }
$install = Start-Process -FilePath $env:SETUP_FILE -ArgumentList '/S', '/currentuser', "/D=$env:INSTALL_DIR" -Wait -PassThru
exit $install.ExitCode`;
const removeScript = `
$remove = Start-Process -FilePath $env:UNINSTALL_FILE -ArgumentList '/S', '/currentuser' -Wait -PassThru
exit $remove.ExitCode`;

// The first file navigation can take 60 s before Desktop retries it once.
const rendererTimeout = 130_000;

async function until(proc, check, timeout = rendererTimeout) {
  const end = Date.now() + timeout;
  do {
    if (proc.exitCode !== null || proc.signalCode !== null) throw new Error("process");
    const value = await check();
    if (value) return value;
    await delay(300);
  } while (Date.now() < end);
  throw new Error("timeout");
}

export function rendererSocket(targets, base, debugPort) {
  const prefix = `${pathToFileURL(join(base, "resources")).href.toLowerCase()}/`;
  const target = targets.find(
    ({ type, url }) =>
      type === "page" && url.toLowerCase().startsWith(prefix) && /\/renderer\/index\.html(?:[?#]|$)/i.test(url),
  );
  if (!target) return null;
  const ws = new URL(target.webSocketDebuggerUrl);
  assert.equal(ws.origin, `ws://127.0.0.1:${debugPort}`);
  assert.match(ws.pathname, /^\/devtools\/page\/[a-z0-9-]+$/i);
  return ws;
}

// Only attach to this installation's file renderer. Do not capture the runner desktop.
async function renderer(proc, installDir, debugPort, evidence) {
  const ws = await until(proc, async () => {
    const response = await download(`http://127.0.0.1:${debugPort}/json/list`, 2000).catch(() => null);
    return response && rendererSocket(await response.json(), installDir, debugPort);
  });
  const socket = new WebSocket(ws);
  let seq = 0;
  let exceptions = 0;
  let consoleErrors = 0;
  socket.addEventListener("message", ({ data }) => {
    const { method, params } = JSON.parse(data);
    if (method === "Runtime.exceptionThrown") exceptions++;
    if (method === "Runtime.consoleAPICalled" && params.type === "error") consoleErrors++;
  });
  async function call(method, params = {}, timeout = 10_000) {
    const id = ++seq;
    const controller = new AbortController();
    const signal = controller.signal;
    const timer = setTimeout(() => controller.abort(), timeout);
    const reply = new Promise((resolve, reject) => {
      socket.addEventListener(
        "message",
        ({ data }) => {
          const msg = JSON.parse(data);
          if (msg.id !== id) return;
          if (msg.error || msg.result?.exceptionDetails) reject(new Error("renderer"));
          else resolve(msg.result);
        },
        { signal },
      );
      signal.addEventListener("abort", () => reject(new Error("timeout")), { once: true });
      socket.send(JSON.stringify({ id, method, params }));
    });
    try {
      return await reply;
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }
  const evaluate = async (expression) =>
    (
      await call("Runtime.evaluate", {
        expression,
        returnByValue: true,
        awaitPromise: true,
      })
    ).result.value;
  const capture = async () => {
    // Recheck the page before capturing, including on the error path. A
    // navigated external tab must never end up in a public artifact.
    const url = await evaluate("location.href");
    const current = { type: "page", url, webSocketDebuggerUrl: ws.href };
    if (!rendererSocket([current], installDir, debugPort)) throw new Error("renderer");
    const { data } = await call("Page.captureScreenshot", { format: "png", fromSurface: true });
    if (exceptions || consoleErrors) evidence.startup("Workbench renderer reported errors");
    return Buffer.from(data, "base64");
  };
  try {
    await once(socket, "open", { signal: AbortSignal.timeout(8000) });
    await call("Runtime.enable", {}, rendererTimeout);
    await until(proc, () =>
      evaluate(`(() => {
      const api = window.ramulusDesktop;
      return api?.platform === "win32" && api.desktop.windows?.identity.kind === "workbench" &&
        document.readyState === "complete" && document.visibilityState === "visible";
    })()`),
    );
    return {
      evaluate,
      close: () => socket.close(),
      capture,
    };
  } catch (error) {
    if (socket.readyState === WebSocket.OPEN)
      await capture()
        .then(evidence.screenshot)
        .catch(() => {});
    socket.close();
    throw error;
  }
}

// Windows child processes may log only to files. Keep raw bytes inside the disposable profile.
export async function scanStartupLogs(root, startup) {
  const service = join(root, "home", "host-service");
  const files = [join(service, "supervisor.log"), join(service, "host.log"), join(root, "electron.log")];
  for (const path of files) {
    if (!existsSync(path)) continue;
    const file = await open(path, "r");
    try {
      const head = Buffer.alloc(256 * 1024);
      const { bytesRead } = await file.read(head, 0, head.length, 0);
      startup(head.toString("utf8", 0, bytesRead));
    } finally {
      await file.close();
    }
  }
  assert.ok(existsSync(files[0]) && existsSync(files[1]));
}

async function installedSmoke() {
  assert.ok(process.platform === "win32" && process.arch === "x64");
  assert.ok(process.env.GITHUB_ACTIONS === "true" && process.env.RUNNER_ENVIRONMENT === "github-hosted");
  const dir = join(process.env.RUNNER_TEMP, "windows-installed");
  mkdirSync(dir);
  const evidence = recorder(dir);
  const { step, finish, startup } = evidence;
  const root = mkdtempSync(join(process.env.RUNNER_TEMP, "ramulus-"));
  const installer = join(root, "setup.exe");
  const installDir = join(root, "Ramulus Nightly");
  const app = join(installDir, "Ramulus Nightly.exe");
  const uninstall = join(installDir, "Uninstall Ramulus Nightly.exe");
  const home = join(root, "home");
  const env = {
    ...testEnv(root),
    RAMULUS_HOME: home,
    RAMULUS_SPACES_DIR: join(root, "spaces"),
    RAMULUS_HOST_NAME: "Windows test",
    RAMULUS_LOCAL_PREVIEW: "1",
    RAMULUS_HOST_URL: `http://127.0.0.1:${await port()}`,
  };
  let proc;
  let page;
  const errors = [];
  try {
    const product = await step("manifest", async () => {
      const res = await download(`${nightlyOrigin}manifest.json`, 30_000);
      return selectInstaller(await res.json());
    });
    await step("download", async () => {
      const response = await download(product.asset.url, 180_000);
      await saveInstaller(product.asset, response.body, installer);
    });
    await step("install", () => {
      powershell(
        installScript,
        {
          ...env,
          SETUP_FILE: installer,
          INSTALL_DIR: installDir,
          EXPECTED_SIGNATURE: product.asset.signing === "signed" ? "Valid" : "NotSigned",
        },
        360_000,
      );
      assert.ok(existsSync(app) && existsSync(uninstall));
      const build = JSON.parse(readFileSync(join(installDir, "resources/host/build-manifest.json"), "utf8"));
      assert.equal(build.distribution, "desktop");
      assert.equal(build.releaseVersion, product.version);
      assert.equal(build.buildSha, product.sha);
      assert.ok(existsSync(join(installDir, "resources/cli/main.mjs")));
    });
    const debugPort = await step("launch", async () => {
      const debug = await port();
      assert.notEqual(String(debug), new URL(env.RAMULUS_HOST_URL).port);
      proc = spawn(
        app,
        [
          "--enable-logging=file",
          `--log-file=${join(root, "electron.log")}`,
          "--remote-debugging-address=127.0.0.1",
          `--remote-debugging-port=${debug}`,
        ],
        {
          env,
          cwd: installDir,
          stdio: ["ignore", "ignore", "pipe"],
        },
      );
      proc.stderr.setEncoding("utf8").on("data", startup);
      await once(proc, "spawn");
      return debug;
    });
    await step("window", () => {
      powershell(
        `
        $process = Get-Process -Id $env:APP_PID
        for ($i = 0; $i -lt 120; $i++) {
          $process.Refresh()
          if ($process.HasExited) { exit 1 }
          if ($process.Path -eq $env:APP_FILE -and $process.MainWindowHandle -ne 0 -and $process.Responding) { exit 0 }
          Start-Sleep -Milliseconds 500
        }
        exit 1`,
        { ...env, APP_PID: String(proc.pid), APP_FILE: app },
        70_000,
      );
    });
    page = await step("renderer", () => renderer(proc, installDir, debugPort, evidence));
    await step("host", async () => {
      const ready = await until(
        proc,
        () =>
          page.evaluate(`(async () => {
        const api = window.ramulusDesktop;
        const status = await api.localHostStatus();
        const app = document.querySelector('#root .app[data-runtime="electron"][data-os="windows"][data-tier]');
        if (!app?.clientWidth || !app.clientHeight || !app.querySelector("button") ||
            status.state !== "running" || status.connection !== "connected") return null;
        return {
          pinned: status.baseUrl === ${JSON.stringify(env.RAMULUS_HOST_URL)},
          hostVersion: status.instance?.version,
          version: (await api.desktop.updater.status()).currentVersion,
          ipc: typeof await api.getWindowFullscreen() === "boolean"
        };
      })()`),
        // The supervisor and Host start in sequence on a cold installation.
        280_000,
      );
      assert.ok(ready.pinned && ready.ipc);
      assert.equal(ready.version, product.version);
      assert.equal(ready.hostVersion, product.version);
    });
    await step("startup-logs", () => scanStartupLogs(root, startup));
    await step("screenshot", () => page.capture());
    await exerciseCli({ root, env, step, nightly: true });
  } catch (error) {
    errors.push(error);
    if (page && !existsSync(join(dir, "workbench.png"))) {
      await page
        .capture()
        .then(evidence.screenshot)
        .catch(() => {});
    }
    if (proc?.pid) await scanStartupLogs(root, startup).catch(() => {});
  } finally {
    // Keep each cleanup result even if an earlier action failed. Only target our process tree.
    const cleanup = async (name, fn) => {
      try {
        await step(name, fn);
      } catch (error) {
        errors.push(error);
      }
    };
    if (proc?.pid)
      await cleanup("shutdown", async () => {
        page?.close();
        if (proc.exitCode !== null || proc.signalCode !== null) throw new Error("process");
        const result = run("taskkill.exe", ["/PID", String(proc.pid), "/T", "/F"], { env, timeout: 15_000 });
        assert.equal(result.status, 0);
        await once(proc, "exit", { signal: AbortSignal.timeout(20_000) });
      });
    if (existsSync(uninstall))
      await cleanup("uninstall", () => {
        powershell(removeScript, { ...env, UNINSTALL_FILE: uninstall }, 180_000);
        assert.ok(!existsSync(app));
      });
    await cleanup("cleanup", () => rmSync(root, { recursive: true, force: true, maxRetries: 7, retryDelay: 250 }));
  }
  if (errors.length) throw new AggregateError(errors);
  finish();
}

if (import.meta.main) {
  try {
    await installedSmoke();
  } catch {
    console.error("Installed Windows acceptance failed. Inspect the last recorded phases in report.json.");
    process.exitCode = 1;
  }
}
