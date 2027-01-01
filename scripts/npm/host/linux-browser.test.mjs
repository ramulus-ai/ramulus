import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { DesktopBrowserBridgeDriver } from "../../../apps/host/src/browser/driver.ts";
import { firefoxEnv, linuxFirefoxFallback } from "../../../apps/host/src/browser/executable.ts";
import { FirefoxConnection } from "../../../apps/host/src/browser/firefox-bidi.ts";
import { FirefoxPage, firefoxInput } from "../../../apps/host/src/browser/firefox-page.ts";
import { FirefoxSessions } from "../../../apps/host/src/browser/firefox-sessions.ts";
import { bridgeServer, waitForBridgeSlot } from "./linux-browser.mjs";
import { checkLinux } from "./linux-setup.mjs";
import { computerEnv } from "./start.mjs";

const helper = join(import.meta.dirname, "linux-browser.mjs");
const linux = process.platform === "linux";

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), "linux-browser-"));
  t.after(() => rmSync(home, { force: true, recursive: true }));
  return home;
}

test("standalone Firefox respects explicit Chromium, absolute paths and the opt-out", () => {
  const env = { RAMULUS_FIREFOX_BIN: process.execPath };
  assert.equal(linuxFirefoxFallback({}, process.execPath), null);
  assert.equal(linuxFirefoxFallback(env, null), process.execPath);
  assert.equal(linuxFirefoxFallback({ ...env, RAMULUS_BROWSER_BIN: process.execPath }), null);
  assert.equal(linuxFirefoxFallback({ RAMULUS_FIREFOX_BIN: "0" }, null), null);
  assert.equal(linuxFirefoxFallback({ RAMULUS_FIREFOX_BIN: "./firefox" }, null), null);
  assert.equal(computerEnv("/virtual", env, "linux").RAMULUS_FIREFOX_BIN, process.execPath);
  assert.equal(computerEnv("/virtual", env, "darwin").RAMULUS_FIREFOX_BIN, undefined);
});

test("browser helpers inherit neither Host secrets nor system access overrides", () => {
  const env = firefoxEnv({
    HOME: "/private",
    PATH: "/usr/bin",
    DISPLAY: "localhost:10.0",
    RAMULUS_AGENT_TOKEN: "forbidden",
    LD_PRELOAD: "forbidden",
    NODE_OPTIONS: "forbidden",
    MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: "1",
    MOZ_DISABLE_CONTENT_SANDBOX: "1",
  });
  assert.deepEqual(env, { HOME: "/private", PATH: "/usr/bin" });
  assert.equal(firefoxEnv({ DISPLAY: ":52.0" }).DISPLAY, ":52.0");
});

test("setup checks a real Firefox launch only on request and never publishes a broken bridge", {
  skip: !linux,
}, (t) => {
  const root = fixture(t);
  const path = join(root, "firefox");
  writeFileSync(path, '#!/bin/sh\n: > "$HOME/attempt"\nexit 1\n', { mode: 0o700 });
  const env = { PATH: "", HOME: root, TMPDIR: root, RAMULUS_FIREFOX_BIN: path };
  const quick = checkLinux(root, env, false);
  assert.equal(quick.browserEngine, "firefox");
  assert.equal(quick.browserStatus, "found");
  assert.equal(existsSync(join(root, "attempt")), false);
  assert.equal(checkLinux(root, env, true).browserStatus, "cannot-start");
  assert.equal(existsSync(join(root, "attempt")), true);
  const result = spawnSync(process.execPath, [helper, "--serve", path, root, String(process.pid)], {
    env,
    timeout: 15000,
  });
  assert.equal(result.status, 1);
  assert.equal(existsSync(join(root, "desktop/browser-bridge.json")), false);
});

test("a Desktop-owned marker prevents even the Firefox probe", { skip: !linux }, (t) => {
  const root = fixture(t);
  const marker = join(root, "desktop/browser-bridge.json");
  mkdirSync(join(root, "desktop"), { mode: 0o700 });
  const original = JSON.stringify({ pid: process.pid, url: "http://127.0.0.1:1" });
  writeFileSync(marker, original, { mode: 0o600 });
  const result = spawnSync(process.execPath, [helper, "--serve", process.execPath, root, String(process.pid)], {
    env: firefoxEnv(process.env),
    timeout: 15000,
  });
  assert.equal(result.status, 0);
  assert.equal(readFileSync(marker, "utf8"), original);
});

test("a rapid Host restart waits for the previous Firefox helper and respects a new owner", {
  skip: !linux,
}, async (t) => {
  const marker = join(fixture(t), "browser-bridge.json");
  const exited = spawnSync(process.execPath, ["-e", ""]).pid;
  const write = (pid, ownerPid) => writeFileSync(marker, JSON.stringify({ provider: "firefox-bidi", pid, ownerPid }));
  write(process.pid, exited);
  const pending = waitForBridgeSlot(marker, process.pid);
  rmSync(marker);
  assert.equal(await pending, true);
  write(process.pid, exited);
  const replaced = waitForBridgeSlot(marker, process.pid);
  write(process.pid, process.pid);
  assert.equal(await replaced, false);
  write(exited, exited);
  assert.equal(await waitForBridgeSlot(marker, process.pid), true);
  assert.equal(await waitForBridgeSlot(marker, exited), false);
});

test("bridge access checks bearer bytes, Origin, failed probes, request size and cancellation", async (t) => {
  const token = randomBytes(24).toString("hex");
  let ready = false;
  const sessions = { get: () => ({ wait: (_, signal) => once(signal, "abort") }) };
  const server = bridgeServer(token, sessions, () => ready);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const health = (headers) => fetch(`${base}/health`, { headers }).then((res) => res.status);
  assert.equal(await health({}), 403);
  assert.equal(await health({ authorization: `Bearer ${"x".repeat(token.length)}` }), 403);
  assert.equal(await health({ ...headers, origin: "http://127.0.0.1" }), 403);
  assert.equal(await health(headers), 503);
  ready = true;
  assert.equal(await health(headers), 200);
  const response = await fetch(`${base}/session/wait`, { method: "POST", headers, body: "x".repeat(2097153) });
  assert.equal(response.status, 400);
  const quit = new AbortController();
  const aborted = Promise.withResolvers();
  const started = Promise.withResolvers();
  sessions.get = () => ({
    wait: (_, signal) => {
      started.resolve();
      signal.addEventListener("abort", aborted.resolve, { once: true });
      return aborted.promise;
    },
  });
  const pending = fetch(`${base}/session/wait`, {
    method: "POST",
    headers,
    body: '{"sessionId":"test"}',
    signal: quit.signal,
  });
  await started.promise;
  quit.abort();
  await assert.rejects(pending, { name: "AbortError" });
  await aborted.promise;
  assert.equal(await health(headers), 200);
});

test("untrusted session ids never become profile paths or navigate outside the web", async (t) => {
  const sessions = new FirefoxSessions(process.execPath, fixture(t));
  const signal = AbortSignal.timeout(1000);
  await assert.rejects(sessions.ensure({ sessionId: "id", profileId: "../bad" }, signal), /Invalid/);
  const page = new FirefoxPage({}, "tab");
  await assert.rejects(page.navigate("file:///etc/hosts", signal), /Unsupported/);
  await assert.rejects(page.navigate("javascript:alert(1)", signal), /Unsupported/);
});

test("closing a Firefox profile after a failed theme rollback allows the same session to reopen", async (t) => {
  const launches = [];
  t.mock.method(FirefoxConnection, "launch", async () => {
    const browser = {
      connected: true,
      appearance: "system",
      call: async () => ({ contexts: [{ context: "initial", url: "about:blank" }] }),
      setAppearance: async () => {
        throw new Error("Theme unavailable");
      },
      async close() {
        this.connected = false;
      },
    };
    launches.push(browser);
    return browser;
  });
  t.mock.method(FirefoxPage.prototype, "resize", async () => {});
  t.mock.method(FirefoxPage.prototype, "info", async () => ({ url: "about:blank" }));
  const sessions = new FirefoxSessions(process.execPath, fixture(t));
  const tab = { sessionId: "one", profileId: "test" };
  const signal = AbortSignal.timeout(3000);
  await sessions.ensure(tab, signal);
  await assert.rejects(sessions.resize(tab.sessionId, { appearance: "dark" }, signal), /color scheme/);
  assert.equal(launches[0].connected, false);
  await sessions.ensure(tab, signal);
  assert.equal(launches.length, 2);
  assert.equal(sessions.get(tab.sessionId).browser, launches[1]);
  await sessions.shutdown();
});

test("Firefox raw input uses the last CSS pixel, matched modifier releases and Unicode text", () => {
  const viewport = { width: 390, height: 844 };
  const click = firefoxInput({ kind: "click", nx: 1, ny: 1, button: "right", clicks: 2 }, viewport);
  assert.deepEqual(click.actions[0], { type: "pointerMove", duration: 0, x: 389, y: 843 });
  assert.equal(click.actions.length, 5);
  const key = firefoxInput({ kind: "key_press", key: "Enter", modifiers: ["ctrl", "shift"] }, viewport);
  assert.equal(key.actions[0].value, key.actions.at(-1).value);
  assert.equal(key.actions[2].value, "\uE007");
  assert.equal(firefoxInput({ kind: "text", text: "A\u{1F642}" }, viewport).actions.length, 4);
});

test("Firefox logs truncate entries and keep a bounded failure history", () => {
  const page = new FirefoxPage({}, "tab");
  for (let i = 0; i < 520; i++) {
    const request = { request: String(i), url: "http://127.0.0.1", method: "GET" };
    page.record("log.entryAdded", { level: "warn", text: "x".repeat(8000) });
    page.record("network.beforeRequestSent", { request });
    page.record("network.responseCompleted", { request, response: { status: 404 } });
  }
  assert.equal(page.console.length, 256);
  assert.equal(page.console.at(-1).text.length, 4096);
  assert.equal(page.network.length, 512);
  assert.equal(page.network.at(-1).failed, true);
});

test("standalone Firefox serves real tabs, screenshots, input and streams through the Host driver", {
  skip: !linux || !process.env.RAMULUS_TEST_FIREFOX_BIN,
  timeout: 90_000,
}, async (t) => {
  const home = fixture(t);
  const marker = join(home, "desktop/browser-bridge.json");
  const child = spawn(
    process.execPath,
    [helper, "--serve", process.env.RAMULUS_TEST_FIREFOX_BIN, home, String(process.pid)],
    {
      env: firefoxEnv(process.env),
      stdio: "inherit",
    },
  );
  const exited = once(child, "exit");
  const site = createServer((_req, res) =>
    res.end(`<title>QA</title>
    <style>body{color: black}@media(prefers-color-scheme:dark){body{color:white}}</style>
    <script>window.initialDark = matchMedia("(prefers-color-scheme:dark)").matches</script>
    <input id='field'><input type='password'>`),
  );
  site.listen(0, "127.0.0.1");
  await once(site, "listening");
  const driver = new DesktopBrowserBridgeDriver({ env: { RAMULUS_HOME: home }, desktopDataDir: join(home, "desktop") });
  try {
    for (let n = 0; n < 320 && !existsSync(marker) && child.exitCode === null; n++) await delay(100);
    assert.equal(statSync(marker).mode & 0o777, 0o600);
    assert.equal(JSON.parse(readFileSync(marker, "utf8")).ownerPid, process.pid);
    assert.equal(await driver.isAvailable(), true);
    const options = {
      url: `http://127.0.0.1:${site.address().port}/`,
      profileId: "qa",
      viewport: { viewport: "phone" },
    };
    assert.equal((await driver.ensureSession("first", options)).title, "QA");
    const appearance = async (id) =>
      (
        await driver.evaluate(
          id,
          `[matchMedia("(prefers-color-scheme: dark)").matches, getComputedStyle(document.body).color]`,
        )
      ).value;
    const system = await appearance("first");
    const dark = [true, "rgb(255, 255, 255)"];
    const light = [false, "rgb(0, 0, 0)"];
    await driver.setViewport("first", { appearance: "dark" });
    assert.deepEqual(await appearance("first"), dark);
    await driver.reload("first");
    assert.equal((await driver.evaluate("first", "window.initialDark")).value, true);
    await driver.setViewport("first", { appearance: "light" });
    await driver.reload("first", { hard: true });
    assert.deepEqual(await appearance("first"), light);
    await driver.setViewport("first", { appearance: "system" });
    assert.deepEqual(await appearance("first"), system);
    await driver.act("first", { op: "fill", selector: "#field", value: "one" });
    assert.equal(
      (await driver.act("first", { op: "fill", selector: "[type=password]", value: "test" })).code,
      "password_field_blocked",
    );
    await driver.ensureSession("second", options);
    await assert.rejects(driver.setViewport("second", { appearance: "dark" }), /share a color scheme/);
    assert.deepEqual(await appearance("first"), system);
    assert.equal((await driver.evaluate("second", "document.querySelector('input').value")).value, "");
    await driver.reconcileOffscreen(["first"]);
    await driver.dispatchRawInput("first", { kind: "text", text: "2" });
    assert.equal((await driver.evaluate("first", "document.querySelector('input').value")).value, "one2");
    const snapshot = await driver.snapshot("first", { screenshot: "png" });
    assert.equal(snapshot.viewport.width, 390);
    assert.match(snapshot.screenshotBase64, /^iVBOR/);
    const frame = Promise.withResolvers();
    const cancel = await driver.subscribeScreencast("first", {}, (data) => {
      frame.resolve(data);
      return true;
    });
    try {
      assert.equal((await frame.promise).viewportWidth, 390);
    } finally {
      cancel();
    }
    await driver.closeSession("first");
    await driver.ensureSession("dark", { ...options, viewport: { appearance: "dark" } });
    assert.deepEqual(await appearance("dark"), dark);
    assert.equal((await driver.evaluate("dark", "window.initialDark")).value, true);
    await driver.setViewport("dark", { appearance: "system" });
    assert.deepEqual(await appearance("dark"), system);
    await driver.closeSession("dark");
  } finally {
    site.close();
    await driver.shutdown();
    child.kill("SIGTERM");
    await exited;
  }
  assert.equal(existsSync(marker), false);
});
