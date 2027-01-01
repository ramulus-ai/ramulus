import type { BrowserSession } from "@ramulus/core";
import { afterEach, expect, it, vi } from "vitest";
import type { CommandStore } from "../application/ports.ts";
import { BrowserCoordinator } from "../browser/coordinator.ts";
import { type BrowserDriver, DesktopBrowserBridgeDriver, HeadlessCdpDriver } from "../browser/driver.ts";
import type { ComputerCoordinator } from "../computer/coordinator.ts";
import { createPluginMeasurements } from "./measurements.ts";

const workspace = "workspace";
const url = "https://site.test:4040/path/private?session=secret#section";
const actor = { kind: "local-operator" as const, actorId: "local-operator" };
const frame = { url, viewport: { width: 1180, height: 820 } };
const close: BrowserCoordinator[] = [];

afterEach(async () => {
  for (const browser of close.splice(0)) await browser.shutdown();
  vi.unstubAllGlobals();
});

async function fixture() {
  const sessions = new Map<string, BrowserSession>();
  const repo = {
    write: (fn: () => void) => fn(),
    browserSessions: () => [...sessions.values()],
    browserHandoffRequested: vi.fn(),
    browserSession: (id: string) => sessions.get(id) ?? null,
    saveBrowserSession: (session: BrowserSession) => sessions.set(session.id, session),
    deleteBrowserSession: (id: string) => sessions.delete(id),
  } as unknown as CommandStore;
  const read = vi.fn(async (signal: AbortSignal) => {
    signal.throwIfAborted();
    return frame;
  });
  const ensureSession = vi.fn(async () => ({ url, title: "Private dashboard", loading: false }));
  let binding = "page-one";
  const driver = {
    kind: "desktop_bridge",
    isAvailable: async () => true,
    ensureSession,
    viewportReader: () => (binding ? { binding, read } : undefined),
    closeSession: async () => {},
    shutdown: async () => {},
  } as unknown as BrowserDriver;
  // Same tick throughout. Takeover and stop must invalidate even if the saved
  // URL and all persisted timestamps look identical after release.
  const browser = new BrowserCoordinator({
    repo,
    dataDir: "/unused",
    desktopBridge: driver,
    headlessDriver: driver,
    now: () => 100,
  });
  close.push(browser);
  const session = await browser.openSession(
    { workspaceId: workspace, url, name: "human", backend: "desktop_bridge" },
    actor,
  );
  const api = createPluginMeasurements(browser, {} as ComputerCoordinator);
  const controller = new AbortController();
  const list = () => api.targets(workspace, "browser", controller.signal);
  const target = (await list())[0]!;
  const check = vi.fn(() => {});
  const measure = (dimension: "width" | "height" = "width") =>
    api.measure(workspace, target, dimension, controller.signal, check);
  return {
    api,
    session,
    browser,
    ensureSession,
    list,
    controller,
    target,
    measure,
    read,
    check,
    sessions,
    replace: (id: string) => {
      binding = id;
    },
  };
}

it("offers only attached human tabs in the exact workspace and returns a single integer", async () => {
  const f = await fixture();
  const { id } = f.session;
  expect(f.target).toEqual({
    kind: "browser",
    label: "https://site.test:4040",
    targetId: id,
    revision: expect.stringMatching(/^[0-9a-f]{64}$/),
  });
  expect(await f.api.targets("other", "browser", f.controller.signal)).toEqual([]);
  expect(f.read).not.toHaveBeenCalled();
  expect(await f.measure("height")).toBe(820);
  expect(f.read).toHaveBeenCalledTimes(1);
  expect(f.check).toHaveBeenCalledTimes(2);
  for (const patch of [
    { state: "hibernated" as const },
    { ownerKind: "agent" as const },
    { agentId: "other" },
    { loading: true },
    { url: "file:///private" },
    { url: "https://user:pass@site.test/" },
    { workspaceId: null },
  ]) {
    f.sessions.set(id, { ...f.session, ...patch });
    expect(await f.list()).toEqual([]);
    await expect(f.measure()).rejects.toThrow("scope_changed");
  }
  f.sessions.set(id, f.session);
  f.replace("");
  expect(await f.list()).toEqual([]);
  await expect(f.measure()).rejects.toThrow("scope_changed");
  expect(f.ensureSession).toHaveBeenCalledTimes(1);
  expect(f.read).toHaveBeenCalledTimes(1);
});

it.each(["takeover", "stop", "handoff", "detach", "relocate", "cancel", "revoked", "navigate", "close"])(
  "discards an in-flight viewport on %s and rejects reusing the selection",
  async (reason) => {
    const f = await fixture();
    const { id } = f.session;
    let resume!: () => void;
    f.read.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resume = () => resolve(frame);
        }),
    );
    const reading = f.measure();
    expect(f.read).toHaveBeenCalledTimes(1);
    switch (reason) {
      case "takeover": {
        const lease = f.browser.takeControl(id, actor);
        f.browser.releaseControl(id, lease.id, actor);
        break;
      }
      case "stop":
        f.browser.emergencyStop(id, undefined, actor);
        break;
      case "handoff":
        f.browser.requestHandoff(id, { reason: "test" }, actor);
        break;
      case "detach":
        f.replace("page-two");
        break;
      case "relocate":
        f.browser.updateSession(id, { workspaceId: "another" }, actor);
        f.browser.updateSession(id, { workspaceId: workspace }, actor);
        break;
      case "cancel":
        f.controller.abort();
        break;
      case "revoked":
        f.check.mockImplementation(() => {
          throw Error("revoked");
        });
        break;
      case "navigate":
        f.browser.syncRendererState(id, { url: `${url}other` }, actor);
        f.browser.syncRendererState(id, { url }, actor);
        break;
      case "close":
        await f.browser.closeSession(id, actor);
        break;
    }
    resume();
    await expect(reading).rejects.toThrow();
    await expect(f.measure()).rejects.toThrow();
    expect(f.read).toHaveBeenCalledTimes(1);
  },
);

it("rejects live redirects, invalid sizes and unfiltered driver errors without driver retries", async () => {
  const f = await fixture();
  for (const actual of ["https://site.test:4040/other", "https://site.test/", "https://elsewhere.test/"]) {
    f.read.mockResolvedValueOnce({ ...frame, url: actual });
    await expect(f.measure()).rejects.toThrow("scope_changed");
  }
  for (const width of [0, 65536, 0.5, NaN]) {
    f.read.mockResolvedValueOnce({ ...frame, viewport: { width, height: 100 } });
    await expect(f.measure()).rejects.toThrow("endpoint_unavailable");
  }
  f.read.mockRejectedValueOnce(Error(url));
  await expect(f.measure()).rejects.toThrow(/^scope_changed$/);
  expect(f.ensureSession).toHaveBeenCalledTimes(1);
});

it("uses the existing desktop endpoint with an empty isolated selection, no screenshot and no fallback", async () => {
  const fetch = vi.fn(async () => Response.json({ ...frame, title: "private", textExcerpt: "private" }));
  vi.stubGlobal("fetch", fetch);
  const env = {
    RAMULUS_DESKTOP_BROWSER_BRIDGE_URL: "http://127.0.0.1:3010",
    RAMULUS_DESKTOP_BROWSER_BRIDGE_TOKEN: "stub",
    RAMULUS_HOME: "/unused",
  };
  const driver = new DesktopBrowserBridgeDriver({ env });
  expect(driver.viewportReader("tab")).toBeUndefined();
  await driver.ensureSession("tab", { profileId: "default" });
  const reader = driver.viewportReader("tab")!;
  fetch.mockClear();
  const signal = new AbortController().signal;
  expect(await reader.read(signal)).toEqual(frame);
  expect(fetch).toHaveBeenCalledWith(
    "http://127.0.0.1:3010/session/snapshot",
    expect.objectContaining({
      body: JSON.stringify({ sessionId: "tab", selector: ":not(*)", screenshot: "none" }),
      redirect: "error",
      signal,
    }),
  );
  fetch.mockResolvedValueOnce(new Response(null, { status: 401 }));
  await expect(reader.read(signal)).rejects.toThrow("target_lost");
  env.RAMULUS_DESKTOP_BROWSER_BRIDGE_TOKEN = "rotated";
  await expect(reader.read(signal)).rejects.toThrow("target_lost");
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("uses only frame metadata and CSS layout metrics on the attached CDP page", async () => {
  const driver = new HeadlessCdpDriver({ dataDir: "/unused", env: {} });
  expect(driver.viewportReader("tab")).toBeUndefined();
  const send = vi.fn(async (method: string) =>
    method === "Page.getFrameTree"
      ? { frameTree: { frame: { url: url.split("#")[0], urlFragment: "#section" } } }
      : { cssLayoutViewport: { clientWidth: 1180, clientHeight: 820 } },
  );
  const stub = driver as unknown as { pages: Map<string, unknown>; browsers: Map<string, unknown> };
  const page = { profileId: "a", targetId: "p", cdpSessionId: "cdp", documentRevision: 0 };
  stub.pages.set("tab", page);
  stub.browsers.set("a", {
    cdp: { send, isClosed: () => false },
    child: { killed: false, exitCode: null, signalCode: null },
  });
  const reader = driver.viewportReader("tab")!;
  expect(await reader.read(new AbortController().signal)).toEqual(frame);
  expect(send.mock.calls.map(([name]) => name)).toEqual(["Page.getFrameTree", "Page.getLayoutMetrics"]);
  page.documentRevision++;
  expect(driver.viewportReader("tab")?.binding).not.toBe(reader.binding);
});
