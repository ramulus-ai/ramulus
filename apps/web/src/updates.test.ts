// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWebUpdates } from "./updates.ts";

function worker(id: string) {
  const postMessage = vi.fn((data: { type: string }, ports?: MessagePort[]) => {
    if (data.type === "ramulus:update-info") {
      ports?.[0]?.postMessage({ id, release: { version: "1.2.3", summary: "Fix reconnection", important: true } });
    }
  });
  return Object.assign(new EventTarget(), { postMessage });
}

async function setup(waiting: ReturnType<typeof worker> | null = worker("first")) {
  const registration = Object.assign(new EventTarget(), { waiting, update: vi.fn(async () => {}) });
  const workers = Object.assign(new EventTarget(), { controller: worker("old"), register: async () => registration });
  const reload = vi.fn();
  const { updates, register } = createWebUpdates(workers as unknown as ServiceWorkerContainer, reload);
  await register();
  function activate() {
    if (!registration.waiting) throw new Error("Missing worker");
    workers.controller = registration.waiting;
    registration.waiting = null;
    workers.dispatchEvent(new Event("controllerchange"));
  }
  if (waiting) await vi.waitFor(() => expect(updates.getState().state).toBe("ready"));
  return { updates, reload, registration, activate };
}

describe("Web updates", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("defers only one build, even after activation from a second tab", async () => {
    const { updates, reload, activate, registration } = await setup();
    expect(updates.getState().release).toEqual({ version: "1.2.3", summary: "Fix reconnection", important: true });
    updates.defer();
    activate();
    expect(reload).not.toHaveBeenCalled();
    expect(updates.getState().deferred).toBe(true);
    registration.waiting = worker("second");
    registration.dispatchEvent(new Event("updatefound"));
    await vi.waitFor(() => expect(updates.getState().deferred).toBe(false));
  });

  it("rechecks dirty edits when control changes and supports refreshing an already activated tab", async () => {
    const { updates, activate, reload } = await setup();
    let clean = true;
    updates.apply(() => clean);
    clean = false;
    activate();
    expect(reload).not.toHaveBeenCalled();
    expect(updates.getState().state).toBe("ready");
    updates.apply(() => true);
    expect(reload).toHaveBeenCalledOnce();
  });

  it("expires the reload request after timeout and lets the user retry", async () => {
    const { updates, activate, reload } = await setup();
    updates.apply(() => true);
    vi.advanceTimersByTime(10_000);
    expect(updates.getState().state).toBe("applyFailed");
    activate();
    expect(reload).not.toHaveBeenCalled();
    updates.apply(() => true);
    expect(reload).toHaveBeenCalledOnce();
  });

  it("does not transfer consent to a newer worker that replaces a pending update", async () => {
    const { updates, registration, activate, reload } = await setup();
    updates.apply(() => true);
    registration.waiting = worker("newer");
    registration.dispatchEvent(new Event("updatefound"));
    await vi.waitFor(() => expect(updates.getState().state).toBe("ready"));
    activate();
    vi.advanceTimersByTime(10_000);
    expect(reload).not.toHaveBeenCalled();
    expect(updates.getState().state).toBe("ready");
  });

  it("recovers when the worker cannot receive an activation message", async () => {
    const waiting = worker("first");
    const { updates, activate, reload } = await setup(waiting);
    waiting.postMessage.mockImplementationOnce(() => {
      throw new Error("unavailable");
    });
    updates.apply(() => true);
    expect(updates.getState().state).toBe("applyFailed");
    updates.apply(() => true);
    activate();
    expect(reload).toHaveBeenCalledOnce();
  });

  it("coalesces manual checks and recovers from a failed check", async () => {
    const { updates, registration } = await setup(null);
    registration.update.mockRejectedValueOnce(new Error("offline"));
    updates.check();
    updates.check();
    await vi.waitFor(() => expect(updates.getState().state).toBe("checkFailed"));
    expect(registration.update).toHaveBeenCalledOnce();
    updates.check();
    await vi.waitFor(() => expect(updates.getState().state).toBe("current"));
  });
});
