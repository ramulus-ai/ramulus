// A standalone Linux Host can use the existing authenticated browser bridge without Electron.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { lstatSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { isExecutable } from "../../../apps/host/src/browser/executable.ts";
import { privateDirectory } from "../../../apps/host/src/browser/firefox-bidi.ts";
import {
  BROWSER_STREAM_TYPE,
  encodeBrowserFrame,
  FIREFOX_THEME_CONFLICT,
  FIREFOX_THEME_UNAVAILABLE,
  FirefoxSessions,
  probeFirefox,
} from "../../../apps/host/src/browser/firefox-sessions.ts";

function running(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== "ESRCH";
  }
}

function markerState(path) {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.size > 4096) return "occupied";
    const old = JSON.parse(readFileSync(path, "utf8"));
    if (old.provider !== "firefox-bidi" || !Number.isSafeInteger(old.pid) || old.pid <= 1) return "occupied";
    if (!running(old.pid)) return "available";
    return running(old.ownerPid) ? "occupied" : "closing";
  } catch (error) {
    return error.code === "ENOENT" ? "available" : "occupied";
  }
}

export async function waitForBridgeSlot(path, owner) {
  // On a fast Host restart the previous helper can still be waiting for its owner check.
  for (let i = 0; i <= 16 && running(owner); i++) {
    const state = markerState(path);
    if (state !== "closing") return state === "available";
    if (i < 16) await delay(250);
  }
  return false;
}

function publish(path, url, token, ownerPid) {
  if (markerState(path) !== "available") throw new Error("Browser bridge already exists");
  const text = JSON.stringify({
    provider: "firefox-bidi",
    pid: process.pid,
    ownerPid,
    url,
    token,
    updatedAt: Date.now(),
  });
  try {
    writeFileSync(path, text, { mode: 0o600, flag: "wx" });
  } catch (error) {
    if (error.code !== "EEXIST" || markerState(path) !== "available") throw error;
    unlinkSync(path);
    writeFileSync(path, text, { mode: 0o600, flag: "wx" });
  }
  return () => {
    try {
      if (readFileSync(path, "utf8") === text) unlinkSync(path);
    } catch {
      // Desktop may have taken ownership of the marker.
    }
  };
}

async function body(req) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 2 * 1024 * 1024) throw new Error("Browser request is too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function logs(entries, options) {
  const since = options.since ?? -1;
  const filtered = entries.filter(
    (entry) =>
      entry.seq > since &&
      (!options.failedOnly || entry.failed) &&
      (!options.level || options.level === "all" || entry.level === options.level),
  );
  return { entries: options.tail > 0 ? filtered.slice(-options.tail) : filtered };
}

async function dispatch(path, sessions, data, signal) {
  const id = data.sessionId;
  if (path === "/sessions/reconcile") {
    if (!Array.isArray(data.activeSessionIds)) throw new Error("Invalid browser session list");
    return sessions.reconcile(data.activeSessionIds);
  }
  if (path === "/sessions/close-offscreen") return sessions.reconcile([]);
  if (typeof id !== "string" || !id) throw new Error("Missing session ID");
  if (path === "/session/ensure") return sessions.ensure(data, signal);
  if (path === "/session/close") return sessions.close(id);
  const page = sessions.get(id);
  switch (path) {
    case "/session/navigate":
      return page.navigate(data.url, signal);
    case "/session/back":
      return page.history("back", false, signal);
    case "/session/forward":
      return page.history("forward", false, signal);
    case "/session/reload":
      return page.history("reload", data.hard === true, signal);
    case "/session/snapshot":
      return page.snapshot(data, signal);
    case "/session/act":
      return page.act(data.input, data.options, signal);
    case "/session/eval":
      return page.evaluate(data.expression, signal);
    case "/session/viewport":
      return sessions.resize(id, data.spec, signal);
    case "/session/console":
      return logs(page.console, data);
    case "/session/network":
      return logs(page.network, data);
    case "/session/screenshot":
      return page.screenshot(data, signal);
    case "/session/wait":
      return page.wait(data.input, signal);
    case "/session/input":
      return page.input(data.action, signal);
    default:
      throw new Error("Unknown browser operation");
  }
}

async function stream(res, sessions, options, signal) {
  const page = sessions.get(options.sessionId);
  res.writeHead(200, { "content-type": BROWSER_STREAM_TYPE });
  res.flushHeaders();
  let last;
  while (!signal.aborted && sessions.get(options.sessionId) === page) {
    const frame = await page.screenshot({ format: "jpeg", quality: options.quality }, signal);
    const jpeg = frame.base64 === last ? Buffer.alloc(0) : Buffer.from(frame.base64, "base64");
    last = frame.base64;
    if (!res.write(encodeBrowserFrame(jpeg, frame.viewportWidth, frame.viewportHeight))) {
      await once(res, "drain", { signal });
    }
    await delay(jpeg.length ? 120 : 350, undefined, { signal });
  }
  res.end();
}

export function bridgeServer(token, sessions, ready) {
  const bearer = Buffer.from(`Bearer ${token}`);
  return createServer(async (req, res) => {
    const auth = Buffer.from(req.headers.authorization ?? "");
    res.setHeader("cache-control", "no-store");
    res.setHeader("content-type", "application/json");
    if (req.headers.origin !== undefined || bearer.length !== auth.length || !timingSafeEqual(auth, bearer)) {
      return res.writeHead(403).end("{}");
    }
    if (req.method === "GET" && req.url === "/health") return res.writeHead(ready() ? 200 : 503).end("{}");
    if (req.method !== "POST" || req.headers["content-type"] !== "application/json")
      return res.writeHead(400).end("{}");
    const controller = new AbortController();
    res.once("close", () => controller.abort());
    try {
      const data = await body(req);
      if (req.url === "/session/stream") return await stream(res, sessions, data, controller.signal);
      const result = await dispatch(req.url, sessions, data, controller.signal);
      res.end(JSON.stringify(result ?? {}));
    } catch (error) {
      if (res.headersSent || res.destroyed) return res.destroy();
      // Never relay paths, credentials, page contents or WebDriver diagnostics.
      const message = [
        FIREFOX_THEME_CONFLICT,
        FIREFOX_THEME_UNAVAILABLE,
        "Firefox failed while opening a tab",
        "Firefox failed while applying the viewport",
        "Firefox failed while loading the page",
        "Firefox did not start its loopback WebDriver BiDi endpoint",
        "Firefox disconnected",
        "Firefox requires a private, user-owned directory",
      ].includes(error.message)
        ? error.message
        : "Firefox browser request failed";
      res.writeHead(400).end(JSON.stringify({ error: message }));
    }
  });
}

async function serve(executable, home, owner) {
  if (!isAbsolute(home) || !running(owner)) throw new Error("Invalid Host");
  const marker = join(privateDirectory(join(home, "desktop")), "browser-bridge.json");
  if (!(await waitForBridgeSlot(marker, owner))) return;
  const sessions = new FirefoxSessions(executable, join(home, "host", "browser-profiles"));
  const token = randomBytes(32).toString("base64url");
  let checking = false;
  const server = bridgeServer(token, sessions, () => !sessions.failed && isExecutable(executable));
  const stop = new AbortController();
  const shutdown = () => stop.abort();
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  let unpublish;
  const watch = setInterval(() => {
    if (!running(owner)) return shutdown();
    if (unpublish) {
      try {
        if (JSON.parse(readFileSync(marker, "utf8")).token !== token) shutdown();
      } catch {
        shutdown();
      }
    }
  }, 2000);
  const check = async () => {
    if (checking || stop.signal.aborted) return;
    checking = true;
    try {
      await probeFirefox(executable, AbortSignal.any([stop.signal, AbortSignal.timeout(24_000)]));
      sessions.failed = false;
    } catch {
      sessions.failed = true;
    } finally {
      checking = false;
    }
  };
  const retry = setInterval(() => {
    if (sessions.failed) void check();
  }, 60_000);
  try {
    await check();
    if (sessions.failed || stop.signal.aborted || !running(owner)) throw new Error("Firefox check failed");
    server.listen(0, "127.0.0.1");
    await once(server, "listening", { signal: stop.signal });
    unpublish = publish(marker, `http://127.0.0.1:${server.address().port}`, token, owner);
    if (process.connected) process.send("ready", () => process.disconnect());
    await new Promise((resolve) => stop.signal.addEventListener("abort", resolve, { once: true }));
  } finally {
    stop.abort();
    clearInterval(watch);
    clearInterval(retry);
    unpublish?.();
    server.close();
    server.closeAllConnections();
    await sessions.shutdown();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.umask(0o077);
  const [, , mode, executable, home, owner] = process.argv;
  try {
    if (!isAbsolute(executable) || !isExecutable(executable)) throw new Error("Invalid Firefox executable");
    if (mode === "--check") await probeFirefox(executable, AbortSignal.timeout(24_000));
    else if (mode === "--serve") await serve(executable, home, Number(owner));
    else throw new Error("Invalid mode");
  } catch {
    console.error("Firefox bridge unavailable. Check the executable with setup --browser.");
    process.exitCode = 1;
  }
}
