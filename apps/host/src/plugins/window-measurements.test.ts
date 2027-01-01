import { EventEmitter } from "node:events";
import { setImmediate } from "node:timers/promises";
import { ComputerSession, ComputerSettings } from "@ramulus/core";
import { afterEach, expect, it, vi } from "vitest";
import type { CommandStore } from "../application/ports.ts";
import type { BrowserCoordinator } from "../browser/coordinator.ts";
import { ComputerCoordinator } from "../computer/coordinator.ts";
import { PersistentIpcClient } from "../computer/ipc-client.ts";
import { createPluginMeasurements } from "./measurements.ts";

const proof = { pid: 30, windowId: 42, appName: "Notes", geometryEpoch: 5, width: 640, height: 480 };
const workspace = "workspace";
const close: ComputerCoordinator[] = [];

afterEach(async () => {
  for (const computer of close.splice(0)) await computer.shutdown();
});

async function fixture(confirmed = true) {
  const session = ComputerSession.parse({
    id: "cs-test",
    workspaceId: workspace,
    ownerKind: "user",
    agentId: null,
    state: "observing",
    controller: { kind: "none", actorId: null, leaseId: null, expiresAt: null },
    targetId: "window:42",
    target: {
      ...proof,
      id: "window:42",
      kind: "window",
      label: "My private note",
      detail: null,
      displayId: 1,
      spaceId: 1,
      onCurrentSpace: true,
      backgroundCapable: true,
      bounds: { x: 0, y: 0, width: 320, height: 240 },
    },
    transport: "none",
    qualityPreset: "auto",
    mode: "background",
    recordingPath: null,
    handoff: null,
    createdAt: 1,
    updatedAt: 1,
  });
  const settings = ComputerSettings.parse({});
  const repo = {
    computerSettings: () => settings,
    computerSessions: () => [session],
    computerSession: () => session,
    write: (run: () => void) => run(),
    saveComputerSession: (updated: ComputerSession) => Object.assign(session, updated),
    deleteComputerSession: () => {
      session.state = "closed";
    },
    saveComputerAuditEvent: vi.fn(),
  } as unknown as CommandStore;
  const hello = { platform: "macos", capabilities: { focusedWindow: true } };
  const ipc = Object.assign(new EventEmitter(), {
    isConnected: vi.fn(() => true),
    helloInfo: () => hello,
    privacyBlackoutSync: vi.fn(async () => ({ ok: confirmed })),
    focusedWindow: vi.fn<PersistentIpcClient["focusedWindow"]>(async () => proof),
    close: vi.fn(),
  });
  const ensureDaemon = vi.fn(async () => false);
  const computer = new ComputerCoordinator({
    repo,
    ipc: ipc as unknown as PersistentIpcClient,
    platform: "darwin",
    dataDir: null,
    liveCredentialsEnv: {},
    ensureDaemon,
    now: () => 100,
  });
  close.push(computer);
  const api = createPluginMeasurements({} as BrowserCoordinator, computer);
  const controller = new AbortController();
  const list = () => api.targets(workspace, "window", controller.signal);
  ipc.emit("connected");
  expect(api.available("window")).toBe(false);
  await setImmediate();
  return { session, settings, hello, ipc, ensureDaemon, computer, api, controller, list };
}

it("uses fresh native geometry of the same focused window and exposes only its application and id for review", async () => {
  const f = await fixture();
  expect(f.api.available("window")).toBe(true);
  expect(await f.api.targets("another", "window", f.controller.signal)).toEqual([]);
  expect(f.ipc.focusedWindow).not.toHaveBeenCalled();
  const targets = await f.list();
  expect(targets).toEqual([
    { kind: "window", label: "Notes", targetId: "window:42", revision: expect.stringMatching(/^[0-9a-f]{64}$/) },
  ]);
  const target = targets[0]!;
  expect(f.ipc.focusedWindow).toHaveBeenCalledWith(30, 42, expect.any(AbortSignal));
  const check = vi.fn();
  f.ipc.focusedWindow.mockResolvedValueOnce({ ...proof, height: 970 });
  expect(await f.api.measure(workspace, target, "height", f.controller.signal, check)).toBe(970);
  expect(check).toHaveBeenCalled();
  await expect(
    f.api.measure(workspace, { ...target, revision: "forged" }, "width", f.controller.signal, check),
  ).rejects.toThrow("scope_changed");
  expect(f.ipc.focusedWindow).toHaveBeenCalledTimes(2);
  expect(f.ensureDaemon).not.toHaveBeenCalled();
});

it("does not connect, request access or observe on a missing or ineligible runtime", async () => {
  const open = vi.fn(() => {
    throw Error("must stay disconnected");
  });
  const client = new PersistentIpcClient({ socketPath: "/unused", createControlStream: open });
  expect(await client.focusedWindow(30, 42, new AbortController().signal)).toBeNull();
  expect(open).not.toHaveBeenCalled();
  await client.close();
  const unconfirmed = await fixture(false);
  expect(unconfirmed.api.available("window")).toBe(false);
  expect(await unconfirmed.list()).toEqual([]);
  expect(unconfirmed.ipc.focusedWindow).not.toHaveBeenCalled();
  const f = await fixture();
  const blocked = async () => {
    expect(f.api.available("window")).toBe(false);
    expect(await f.list()).toEqual([]);
    expect(f.ipc.focusedWindow).not.toHaveBeenCalled();
    expect(f.ensureDaemon).not.toHaveBeenCalled();
  };
  f.hello.capabilities.focusedWindow = false;
  await blocked();
  f.hello.capabilities.focusedWindow = true;
  f.hello.platform = "linux";
  await blocked();
  f.hello.platform = "macos";
  f.settings.safety.scopeMode = "disabled";
  await blocked();
  f.settings.safety.scopeMode = "smart";
  f.settings.live.customRedactedRects.push({ id: "mask", displayId: 1, nx: 0, ny: 0, nw: 1, nh: 1 });
  await blocked();
  f.settings.live.customRedactedRects = [];
  f.session.ownerKind = "agent";
  await blocked();
  f.session.ownerKind = "user";
  f.session.target.label = "1Password";
  await blocked();
  f.session.target.label = "Private note";
  f.session.preempted = true;
  await blocked();
  f.session.preempted = false;
  f.session.controller.kind = "human";
  await blocked();
  f.session.controller.kind = "none";
  f.ipc.emit("permissions.changed", { accessibility: false, screen_recording: true });
  await blocked();
});

it("does not infer focus from session metadata or trust a changed native identity", async () => {
  const f = await fixture();
  const target = (await f.list())[0]!;
  for (const mismatch of [
    null,
    { pid: 31 },
    { windowId: 43 },
    { appName: "Other" },
    { geometryEpoch: 6 },
    { height: 0 },
    { width: 1.2 },
    { width: 65536 },
  ]) {
    f.ipc.focusedWindow.mockResolvedValueOnce(mismatch && { ...proof, ...mismatch });
    await expect(f.api.measure(workspace, target, "width", f.controller.signal, vi.fn())).rejects.toThrow(
      "scope_changed",
    );
  }
  f.ipc.focusedWindow.mockRejectedValueOnce(Error("My private note"));
  expect(await f.list()).toEqual([]);
});

it.each(["preempt", "emergency", "close", "reconnect", "revocation", "cancel"])(
  "drops an in-flight measurement after %s",
  async (reason) => {
    const f = await fixture();
    const target = (await f.list())[0]!;
    const check = vi.fn(() => {});
    const measure = () => f.api.measure(workspace, target, "width", f.controller.signal, check);
    let resume!: () => void;
    f.ipc.focusedWindow.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resume = () => resolve(proof);
        }),
    );
    const reading = measure();
    const signal = f.ipc.focusedWindow.mock.calls[1]![2];
    switch (reason) {
      case "preempt":
        f.ipc.emit("physical.preempt", { kind: "physical_preempt" });
        break;
      case "emergency":
        await f.computer.emergencyStop(f.session.id, undefined, { kind: "local-operator", actorId: "local-operator" });
        expect(f.session.state).toBe("stopped");
        break;
      case "close": {
        const closing = f.computer.closeSession(f.session.id, { kind: "local-operator", actorId: "local-operator" });
        expect(f.api.available("window")).toBe(false);
        expect(signal.aborted).toBe(true);
        await closing;
        break;
      }
      case "reconnect":
        f.ipc.emit("disconnected");
        f.ipc.emit("connected");
        await setImmediate();
        break;
      case "revocation":
        check.mockImplementation(() => {
          throw Error("revoked");
        });
        break;
      case "cancel":
        f.controller.abort();
        break;
    }
    if (reason !== "revocation") expect(signal.aborted).toBe(true);
    resume();
    await expect(reading).rejects.toThrow("scope_changed");
    await expect(measure()).rejects.toThrow();
    expect(f.ipc.focusedWindow).toHaveBeenCalledTimes(2);
  },
);
