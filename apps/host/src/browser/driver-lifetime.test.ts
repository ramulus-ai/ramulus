import { EventEmitter, getEventListeners } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { HeadlessCdpDriver } from "./driver.ts";

class Child extends EventEmitter {
  stderr = new PassThrough();
  exitCode = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  signals: NodeJS.Signals[] = [];
  deferExit = false;
  kill(signal: NodeJS.Signals = "SIGTERM") {
    this.signals.push(signal);
    this.killed = true;
    if (!this.deferExit) this.exit(signal);
  }
  exit(signal: NodeJS.Signals) {
    this.signalCode = signal;
    this.emit("exit", null, signal);
  }
  ready() {
    this.stderr.write("DevTools listening on ws://example.invalid/cdp\n");
  }
}

const options = { profileId: "isolated" };
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0)) await dispose();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function fixture() {
  vi.useFakeTimers();
  const dataDir = mkdtempSync(join(tmpdir(), "browser-lifetime-"));
  const children: Child[] = [];
  const methods: string[] = [];
  const targets = new Set<string>();
  const driver = new HeadlessCdpDriver({
    dataDir,
    env: { RAMULUS_BROWSER_BIN: process.execPath },
    sessionLauncher() {
      const child = new Child();
      children.push(child);
      return child;
    },
  });
  const gate = { pause: "", resume: () => {}, connected: () => {} };
  const sockets: Socket[] = [];
  class Socket extends EventTarget {
    static OPEN = 1;
    readyState = 1;
    constructor() {
      super();
      sockets.push(this);
      queueMicrotask(() => {
        if (gate.pause === "open") return this.close();
        this.dispatchEvent(new Event("open"));
        queueMicrotask(gate.connected);
      });
    }
    send(raw: string) {
      const { id, method, params } = JSON.parse(raw);
      methods.push(method);
      if (method === "Target.createTarget") targets.add(String(id));
      if (method === "Target.closeTarget") targets.delete(params.targetId);
      if (method === "Browser.close") targets.clear();
      const result =
        method === "Page.navigate" && gate.pause === "load"
          ? { loaderId: "loading" }
          : { targetId: String(id), sessionId: String(id), result: { value: { url: "", title: "" } } };
      const reply = () => this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ id, result }) }));
      if (method === gate.pause) gate.resume = reply;
      else queueMicrotask(reply);
    }
    close() {
      if (this.readyState !== 1) return;
      this.readyState = 3;
      queueMicrotask(() => this.dispatchEvent(new Event("close")));
    }
  }
  vi.stubGlobal("WebSocket", Socket);
  cleanup.push(async () => {
    for (const child of children) {
      if (child.deferExit && !child.signalCode) child.exit("SIGKILL");
    }
    await driver.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  });
  return { children, driver, methods, gate, sockets, targets };
}

it("creates and closes one target for concurrent cold opens of the same session", async () => {
  const { driver, children, methods, targets } = fixture();
  const retained = driver.ensureSession("peer", options);
  const first = driver.ensureSession("a", options);
  const second = driver.ensureSession("a", options);
  children[0]!.ready();
  await Promise.all([retained, first, second]);
  expect(methods.filter((method) => method === "Target.createTarget")).toHaveLength(2);
  expect(targets.size).toBe(2);
  await driver.closeSession("a");
  expect(targets.size).toBe(1);
  expect(driver.hasLiveSession("peer")).toBe(true);
  expect(driver.hasLiveSession("a")).toBe(false);
});

it.each(["Target.createTarget", "Page.navigate"])(
  "keeps a same-session waiter through cancellation at %s",
  async (pause) => {
    const { driver, children, methods, gate, targets } = fixture();
    gate.pause = pause;
    const controller = new AbortController();
    const first = driver.ensureSession("a", { ...options, url: "about:blank" }, controller.signal);
    children[0]!.ready();
    await vi.advanceTimersByTimeAsync(1);
    expect(methods).toContain(pause);
    const ready = vi.fn();
    const second = driver.ensureSession("a", options).then(ready);
    controller.abort();
    await expect(first).rejects.toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(1);
    expect(ready).not.toHaveBeenCalled();
    expect(targets.size).toBe(1);
    gate.resume();
    await second;
    expect(methods.filter((method) => method === "Page.navigate")).toHaveLength(1);
    expect(driver.hasLiveSession("a")).toBe(true);
    expect(children[0]!.killed).toBe(false);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  },
);

it("closes only the abandoned target when all waiters leave and the same ID reopens", async () => {
  const { driver, children, gate, targets } = fixture();
  const peer = driver.ensureSession("peer", options);
  children[0]!.ready();
  await peer;
  gate.pause = "Target.createTarget";
  const a = new AbortController();
  const b = new AbortController();
  const first = driver.ensureSession("a", options, a.signal);
  const second = driver.ensureSession("a", options, b.signal);
  await vi.advanceTimersByTimeAsync(1);
  expect(targets.size).toBe(2);
  b.abort();
  await expect(second).rejects.toThrow();
  a.abort();
  await expect(first).rejects.toThrow();
  gate.pause = "";
  await driver.ensureSession("a", options);
  expect(targets.size).toBe(3);
  gate.resume();
  await vi.advanceTimersByTimeAsync(1);
  expect(targets.size).toBe(2);
  expect(driver.hasLiveSession("a")).toBe(true);
  await driver.closeSession("a");
  expect(targets.size).toBe(1);
  expect(driver.hasLiveSession("peer")).toBe(true);
});

it("reaps a cold launch whose sole waiter left before the DevTools endpoint arrived", async () => {
  const { driver, children, methods } = fixture();
  await expect(driver.ensureSession("none", options, AbortSignal.abort())).rejects.toThrow();
  expect(children).toHaveLength(0);
  const controller = new AbortController();
  const pending = driver.ensureSession("a", options, controller.signal);
  expect(children[0]!.killed).toBe(false);
  controller.abort();
  await expect(pending).rejects.toThrow();
  await driver.closeSession("a");
  children[0]!.ready();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(methods).not.toContain("Target.createTarget");
  expect(children[0]!.killed).toBe(true);
});

it("cancels after the CDP connection opens but before creating a page", async () => {
  const { driver, children, methods, gate } = fixture();
  const controller = new AbortController();
  gate.connected = () => controller.abort();
  const pending = driver.ensureSession("a", options, controller.signal);
  children[0]!.ready();
  await expect(pending).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(methods).not.toContain("Target.createTarget");
  expect(children[0]!.killed).toBe(true);
});

it.each(["Target.createTarget", "Target.attachToTarget"])("cleans up cancellation during %s", async (pause) => {
  const { driver, children, methods, gate } = fixture();
  gate.pause = pause;
  const controller = new AbortController();
  const pending = driver.ensureSession("a", options, controller.signal);
  children[0]!.ready();
  await vi.advanceTimersByTimeAsync(1);
  expect(methods).toContain(pause);
  controller.abort();
  const rejected = expect(pending).rejects.toThrow();
  gate.resume();
  await rejected;
  await vi.advanceTimersByTimeAsync(5_000);
  expect(driver.hasLiveSession("a")).toBe(false);
  expect(children[0]!.killed).toBe(true);
});

it.each([
  "Emulation.setDeviceMetricsOverride",
  "Page.navigate",
  "load",
  "Page.getNavigationHistory",
  "Runtime.evaluate",
])("rolls back a newly registered page on cancellation during %s", async (pause) => {
  const { driver, children, gate, methods } = fixture();
  gate.pause = pause;
  const controller = new AbortController();
  const pending = driver.ensureSession("a", { ...options, viewport: {}, url: "about:blank" }, controller.signal);
  children[0]!.ready();
  await vi.advanceTimersByTimeAsync(1);
  expect(methods).toContain(pause === "load" ? "Page.navigate" : pause);
  expect(driver.hasLiveSession("a")).toBe(true);
  const rejected = expect(pending).rejects.toThrow();
  gate.pause = "Target.closeTarget";
  controller.abort();
  gate.resume();
  await rejected;
  await vi.advanceTimersByTimeAsync(1);
  expect(driver.hasLiveSession("a")).toBe(false);
  expect(methods.filter((m) => m === "Browser.close")).toHaveLength(1);
  expect(children[0]!.killed).toBe(true);
  if (pause === "load") expect(methods).not.toContain("Page.getNavigationHistory");
  if (pause === "Page.getNavigationHistory") expect(methods).not.toContain("Runtime.evaluate");
});

it("detaches the caller's abort listener and rolls back the page if initial viewport setup times out", async () => {
  const { driver, children, gate } = fixture();
  gate.pause = "Emulation.setDeviceMetricsOverride";
  const { signal } = new AbortController();
  const pending = driver.ensureSession("a", { ...options, viewport: {} }, signal);
  children[0]!.ready();
  const rejected = expect(pending).rejects.toThrow("Emulation.setDeviceMetricsOverride timed out");
  await vi.advanceTimersByTimeAsync(1);
  const waiter = expect(driver.ensureSession("a", options)).rejects.toThrow(
    "Emulation.setDeviceMetricsOverride timed out",
  );
  await vi.advanceTimersByTimeAsync(20_100);
  await Promise.all([rejected, waiter]);
  expect(getEventListeners(signal, "abort")).toHaveLength(0);
  expect(driver.hasLiveSession("a")).toBe(false);
  expect(children[0]!.killed).toBe(true);
});

it("closes only the failed target when another session owns the profile", async () => {
  const { driver, children, gate, methods } = fixture();
  const retained = driver.ensureSession("a", options);
  children[0]!.ready();
  await retained;
  gate.pause = "Page.getNavigationHistory";
  const controller = new AbortController();
  const pending = driver.ensureSession("b", options, controller.signal);
  await vi.advanceTimersByTimeAsync(1);
  expect(driver.hasLiveSession("b")).toBe(true);
  const rejected = expect(pending).rejects.toThrow();
  controller.abort();
  await rejected;
  gate.resume();
  expect(methods.filter((m) => m === "Target.closeTarget")).toHaveLength(1);
  expect(driver.hasLiveSession("a")).toBe(true);
  expect(driver.hasLiveSession("b")).toBe(false);
  expect(children[0]!.killed).toBe(false);
});

it("keeps a shared browser and a reopened session when the previous initialization fails late", async () => {
  const { driver, children, gate, methods } = fixture();
  const retained = driver.ensureSession("a", options);
  children[0]!.ready();
  await retained;
  await expect(driver.ensureSession("a", options, AbortSignal.abort())).rejects.toThrow();
  expect(driver.hasLiveSession("a")).toBe(true);

  gate.pause = "Runtime.evaluate";
  const controller = new AbortController();
  const pending = driver.ensureSession("b", options, controller.signal);
  await vi.advanceTimersByTimeAsync(1);
  expect(driver.hasLiveSession("b")).toBe(true);
  const rejected = expect(pending).rejects.toThrow();
  await driver.closeSession("b");
  gate.pause = "";
  await driver.ensureSession("b", options);
  controller.abort();
  gate.resume();
  await rejected;
  expect(methods.filter((m) => m === "Target.closeTarget")).toHaveLength(1);
  expect(driver.hasLiveSession("b")).toBe(true);
  expect(driver.hasLiveSession("a")).toBe(true);
  expect(children).toHaveLength(1);
  expect(children[0]!.killed).toBe(false);
});

it("closes a late target after the caller leaves while another page remains", async () => {
  const { driver, children, methods, gate } = fixture();
  const retained = driver.ensureSession("a", options);
  children[0]!.ready();
  await retained;
  gate.pause = "Target.createTarget";
  const controller = new AbortController();
  const pending = driver.ensureSession("b", options, controller.signal);
  await vi.advanceTimersByTimeAsync(1);
  controller.abort();
  await expect(pending).rejects.toThrow();
  gate.resume();
  await vi.advanceTimersByTimeAsync(1);
  expect(methods.filter((m) => m === "Target.closeTarget")).toHaveLength(1);
  expect(driver.hasLiveSession("a")).toBe(true);
  expect(children[0]!.killed).toBe(false);
});

it("preserves another waiter, an in-progress page and later reuse on the same profile", async () => {
  const { driver, children, gate, methods } = fixture();
  const controller = new AbortController();
  const a = driver.ensureSession("a", options, controller.signal);
  const b = driver.ensureSession("b", options);
  controller.abort();
  await expect(a).rejects.toThrow();
  children[0]!.ready();
  await b;
  gate.pause = "Target.createTarget";
  const c = driver.ensureSession("c", options);
  void c.catch(() => {});
  await vi.advanceTimersByTimeAsync(1);
  await driver.closeSession("b");
  expect(children[0]!.killed).toBe(false);
  gate.resume();
  await c;
  gate.pause = "";
  await driver.ensureSession("d", options);
  expect(children).toHaveLength(1);
  await driver.closeSession("c");
  expect(driver.hasLiveSession("d")).toBe(true);
  await driver.closeSession("d");
  expect(methods.filter((method) => method === "Browser.close")).toHaveLength(1);
  expect(children[0]!.killed).toBe(true);
});

it("reaps a launched child when the CDP socket closes before opening", async () => {
  const { driver, children, methods, gate } = fixture();
  gate.pause = "open";
  const pending = driver.ensureSession("a", options);
  children[0]!.ready();
  await expect(pending).rejects.toThrow("Failed to connect CDP WebSocket");
  expect(children[0]!.signals).toEqual(["SIGTERM"]);
  expect(methods).toEqual([]);
});

it.each(["Target.createTarget", "Target.attachToTarget", "Page.getNavigationHistory", "Runtime.evaluate"])(
  "rejects the session and reaps the child when CDP drops during %s",
  async (pause) => {
    const { driver, children, methods, gate, sockets } = fixture();
    gate.pause = pause;
    const pending = driver.ensureSession("a", options);
    children[0]!.ready();
    await vi.advanceTimersByTimeAsync(1);
    expect(methods).toContain(pause);
    const rejected = expect(pending).rejects.toThrow("CDP connection closed");
    sockets[0]!.close();
    await rejected;
    gate.resume();
    await driver.shutdown();
    expect(driver.hasLiveSession("a")).toBe(false);
    expect(children[0]!.signals).toEqual(["SIGTERM"]);
    expect(methods).not.toContain("Browser.close");
  },
);

it("settles pending creation when the child exits before the socket close event", async () => {
  const { driver, children, gate, sockets, methods } = fixture();
  gate.pause = "Target.createTarget";
  const pending = driver.ensureSession("a", options);
  children[0]!.ready();
  await vi.advanceTimersByTimeAsync(1);
  expect(methods).toContain(gate.pause);
  const close = vi.spyOn(sockets[0]!, "close").mockImplementation(() => {});
  const rejected = expect(pending).rejects.toThrow("CDP connection closed");
  children[0]!.exit("SIGKILL");
  await rejected;
  close.mockRestore();
  sockets[0]!.close();
  await driver.shutdown();
  expect(children[0]!.signals).toEqual([]);
  expect(methods).not.toContain("Browser.close");
});

it("waits for the disconnected child before reopening and ignores its late close and screenshot", async () => {
  const { driver, children, sockets, methods } = fixture();
  const first = driver.ensureSession("a", options);
  const old = children[0]!;
  old.ready();
  await first;
  await driver.subscribeScreencast("a", {}, () => undefined);
  old.deferExit = true;
  sockets[0]!.close();
  await vi.advanceTimersByTimeAsync(1);
  expect(driver.hasLiveSession("a")).toBe(false);
  expect(old.signals).toEqual(["SIGTERM"]);

  const controller = new AbortController();
  const cancelled = driver.ensureSession("b", options, controller.signal);
  const next = driver.ensureSession("a", options);
  controller.abort();
  await expect(cancelled).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(1);
  expect(children).toHaveLength(1);
  old.exit("SIGTERM");
  await vi.advanceTimersByTimeAsync(1);
  expect(children).toHaveLength(2);
  children[1]!.ready();
  await next;
  old.emit("close", null, "SIGTERM");
  await vi.advanceTimersByTimeAsync(100);
  expect(driver.hasLiveSession("a")).toBe(true);
  expect(children[1]!.signals).toEqual([]);
  expect(old.signals).toEqual(["SIGTERM"]);
  expect(methods).not.toContain("Page.captureScreenshot");
  expect(methods).not.toContain("Browser.close");
});

it("joins disconnected child retirement on shutdown through escalation and delayed exit", async () => {
  const { driver, children, sockets, gate, methods } = fixture();
  gate.pause = "load";
  const opening = driver.ensureSession("a", { ...options, url: "about:blank" });
  const child = children[0]!;
  child.ready();
  await vi.advanceTimersByTimeAsync(1);
  expect(methods).toContain("Page.navigate");
  child.deferExit = true;
  const rejected = expect(opening).rejects.toThrow("CDP connection closed");
  sockets[0]!.close();
  await vi.advanceTimersByTimeAsync(1);
  await rejected;
  const stopped = vi.fn();
  const shutdown = driver.shutdown().then(stopped);
  child.emit("error", new Error("signal delivery failed"));
  await vi.advanceTimersByTimeAsync(2_000);
  expect(child.signals).toEqual(["SIGTERM", "SIGKILL"]);
  expect(stopped).not.toHaveBeenCalled();
  child.exit("SIGKILL");
  await shutdown;
  expect(stopped).toHaveBeenCalledOnce();
  expect(methods).not.toContain("Browser.close");
});

it("blocks only the disconnected profile after a kill timeout until exit is confirmed", async () => {
  const { driver, children, sockets } = fixture();
  const first = driver.ensureSession("a", options);
  const old = children[0]!;
  old.ready();
  await first;
  const peer = driver.ensureSession("peer", { profileId: "other" });
  children[1]!.ready();
  await peer;
  old.deferExit = true;
  sockets[0]!.close();
  await vi.advanceTimersByTimeAsync(2_600);
  expect(old.signals).toEqual(["SIGTERM", "SIGKILL"]);
  await expect(driver.ensureSession("a", options)).rejects.toThrow("Timed out waiting for headless browser to exit");
  expect(children).toHaveLength(2);
  expect(driver.hasLiveSession("peer")).toBe(true);
  expect(children[1]!.signals).toEqual([]);

  old.exit("SIGKILL");
  const retry = driver.ensureSession("a", options);
  children[2]!.ready();
  await retry;
  expect(driver.hasLiveSession("a")).toBe(true);
});
