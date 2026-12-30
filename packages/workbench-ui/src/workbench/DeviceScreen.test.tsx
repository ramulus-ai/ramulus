// @vitest-environment happy-dom
import { DeviceVideoEmptyStream, DeviceVideoKeyframeTimeout, HostRequestError } from "@ramulus/client";
import type { NativeDevice } from "@ramulus/core";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copyClientText } from "../platform-io.ts";
import { DeviceKeyboard } from "./DeviceKeyboard.tsx";
import { DeviceScreen } from "./DeviceScreen.tsx";
import * as deviceVideo from "./device-video.ts";

const { openSettings, toast, confirm } = vi.hoisted(() => ({
  confirm: vi.fn(),
  toast: vi.fn(),
  openSettings: vi.fn(),
}));
vi.mock("../shell/context.ts", async () => {
  const { createContext } = await import("react");
  const api = { openSettings, overlays: { toast, confirm } };
  return { useShell: () => api, ShellContext: createContext(null), getActiveCssZoom: () => 1 };
});
vi.mock("../i18n.tsx", () => ({ useT: () => (key: string) => key, useLocale: () => "en" }));
vi.mock("../platform-io.ts", () => ({ copyClientText: vi.fn() }));
vi.mock("./visual-context.ts", () => ({ sendVisualContextToAgent: vi.fn() }));

const base: NativeDevice = { kind: "simulator", id: "sim:A", name: "Test Phone", detail: "iOS", state: "ready" };
const sim: NativeDevice = { ...base, simulatorInput: "axe" };
beforeEach(() => {
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  openSettings.mockReset();
  toast.mockReset();
  confirm.mockReset();
  vi.mocked(copyClientText).mockReset();
});

async function mount(device: NativeDevice, strict = false, management = false) {
  const perform = vi.fn(async (_action: unknown, success?: () => void) => {
    success?.();
  });
  const devices = {
    list: vi.fn(),
    screen: vi.fn(async () => new Blob()),
    logs: vi.fn(),
    perform: vi.fn(),
    result: vi.fn(),
  };
  const props = {
    device,
    devices,
    perform,
    management,
    androidKeyboard: management,
    visible: true,
    paneId: "test",
    workspace: null,
    capture: 0,
    busy: false,
  };
  const view = render(<DeviceScreen {...props} />, { reactStrictMode: strict });
  const image = await screen.findByAltText(device.name);
  Object.defineProperties(image, {
    naturalWidth: { value: 1179, configurable: true },
    naturalHeight: { value: 2556, configurable: true },
    getBoundingClientRect: { value: () => ({ left: 10, top: 25, width: 393, height: 852 }) },
    setPointerCapture: { value: vi.fn() },
  });
  fireEvent.load(image);
  function pointer(type: "pointerdown" | "pointerup" | "pointercancel", x = 110, y = 225) {
    fireEvent(
      image,
      new PointerEvent(type, { pointerId: 1, isPrimary: true, button: 0, bubbles: true, clientX: x, clientY: y }),
    );
  }
  return {
    image,
    pointer,
    perform,
    devices,
    offline: (disconnected: boolean) => view.rerender(<DeviceScreen {...props} disconnected={disconnected} />),
    update: (busy: boolean) => view.rerender(<DeviceScreen {...props} busy={busy} />),
  };
}

describe("device screen input", () => {
  it("requires confirmation before restoring a named snapshot and recovers from a list failure", async () => {
    const device = { ...base, kind: "android", id: "android:4:emulator-5554", avd: "Demo" } as const;
    const snapshots = vi
      .fn()
      .mockRejectedValueOnce(new Error("busy"))
      .mockResolvedValue({ snapshots: [{ name: "Clean", savedAt: 1704000000000 }] });
    const devices = {
      list: vi.fn(),
      perform: vi.fn(),
      result: vi.fn(),
      screen: vi.fn(async () => new Blob()),
      logs: vi.fn(),
      snapshots,
    };
    const perform = vi.fn(async (_action: unknown, done?: () => void) => done?.());
    render(
      <DeviceScreen
        device={device}
        devices={devices}
        management
        snapshots
        visible
        paneId="test"
        workspace={null}
        capture={0}
        busy={false}
        perform={perform}
      />,
    );
    expect(snapshots).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "mobileTools.snapshots" }));
    await screen.findByText("mobileTools.snapshotFailed");
    fireEvent.click(screen.getByRole("button", { name: "common.retry" }));
    const restore = await screen.findByRole("button", { name: "mobileTools.restoreSnapshot · Clean" });
    expect(snapshots).toHaveBeenLastCalledWith(device.id, "Demo", expect.anything());
    expect(document.querySelector("time")?.dateTime).toBe(new Date(1704000000000).toISOString());
    confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await act(async () => {
      fireEvent.click(restore);
    });
    expect(perform).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(restore);
    });
    expect(perform).toHaveBeenCalledTimes(1);
    expect(perform).toHaveBeenCalledWith(
      { id: device.id, avd: "Demo", kind: "snapshot", operation: "load", name: "Clean" },
      expect.any(Function),
    );
    expect(toast).toHaveBeenCalledWith("mobileTools.snapshotRestored");
  });
  it("never forwards queued edits after a failed key or loss of focus", async () => {
    const device = { ...base, kind: "android", id: "android:3:phone" } as const;
    const { perform } = await mount(device, false, true);
    const input = screen.getByLabelText("mobileTools.keyboardInput");
    input.focus();
    for (const blur of [false, true]) {
      perform.mockClear();
      let release = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      perform.mockImplementationOnce(async (_action, done) => {
        await gate;
        if (blur) done?.();
      });
      fireEvent.keyDown(input, { key: "ArrowLeft" });
      fireEvent.keyDown(input, { key: "Delete" });
      await waitFor(() => expect(perform).toHaveBeenCalledTimes(1));
      if (blur) input.blur();
      await act(async () => {
        release();
      });
      expect(perform).toHaveBeenCalledTimes(1);
    }
  });
  it("keeps app and log filters and scroll positions without repeated reads across panels", async () => {
    const devices = {
      list: vi.fn(),
      perform: vi.fn(),
      result: vi.fn(),
      screen: vi.fn(),
      apps: vi.fn(async () => ({ apps: ["org.test.notes", "org.test.mail"] })),
      logs: vi.fn(async () => ({ text: "a warning\nerror" })),
    };
    render(
      <DeviceScreen
        device={sim}
        devices={devices}
        management
        initialPanel="apps"
        visible
        paneId="test"
        workspace={null}
        capture={0}
        busy={false}
        perform={vi.fn()}
      />,
    );
    await screen.findByText("org.test.notes");
    const search = () => screen.getByRole("searchbox") as HTMLInputElement;
    const select = (mode: string) => fireEvent.click(screen.getByRole("button", { name: `mobileTools.${mode}` }));
    fireEvent.change(search(), { target: { value: "notes" } });
    const list = document.querySelector(".device-app-scroll");
    if (!list) throw new Error("missing list");
    list.scrollTop = 32;
    select("logs");
    await screen.findByText(/warning/);
    fireEvent.change(search(), { target: { value: "error" } });
    select("apps");
    expect(search().value).toBe("notes");
    expect(document.querySelector(".device-app-scroll")?.scrollTop).toBe(32);
    select("logs");
    expect(search().value).toBe("error");
    await act(async () => {});
    expect(devices.apps).toHaveBeenCalledTimes(1);
    expect(devices.logs).toHaveBeenCalledTimes(1);
    expect(devices.screen).not.toHaveBeenCalled();
  });

  it("shows placeholders only for the first read and keeps filtered results through a refresh", async () => {
    let finish!: (apps: string[]) => void;
    const devices = {
      list: vi.fn(),
      perform: vi.fn(),
      result: vi.fn(),
      screen: vi.fn(),
      apps: vi.fn(
        () =>
          new Promise<{ apps: string[] }>((resolve) => {
            finish = (apps) => resolve({ apps });
          }),
      ),
      logs: vi.fn(),
    };
    render(
      <DeviceScreen
        device={sim}
        devices={devices}
        management
        initialPanel="apps"
        visible
        paneId="test"
        workspace={null}
        capture={0}
        busy={false}
        perform={vi.fn()}
      />,
    );
    const placeholder = () => screen.queryByText("common.loading");
    await waitFor(() => expect(devices.apps).toHaveBeenCalledTimes(1));
    expect(placeholder()).toBeTruthy();
    expect(screen.queryByText("mobileTools.noApps")).toBeNull();
    const filter = screen.getByRole("searchbox");
    fireEvent.change(filter, { target: { value: "notes" } });
    finish(["org.test.notes", "org.test.mail"]);
    const row = await screen.findByText("org.test.notes");
    expect(placeholder()).toBeNull();
    const refresh = screen.getByLabelText("right.refresh");
    fireEvent.click(refresh);
    await waitFor(() => expect(refresh.getAttribute("aria-busy")).toBe("true"));
    expect(screen.getByText("org.test.notes")).toBe(row);
    expect(screen.queryByText("org.test.mail")).toBeNull();
    expect(placeholder()).toBeNull();
    finish([]);
    await screen.findByText("term.searchNoMatch");
    expect(refresh.hasAttribute("disabled")).toBe(false);
    fireEvent.change(filter, { target: { value: "" } });
    fireEvent.click(refresh);
    await waitFor(() => expect(devices.apps).toHaveBeenCalledTimes(3));
    expect(screen.getByText("mobileTools.noApps")).toBeTruthy();
    expect(placeholder()).toBeNull();
    finish(["org.test.mail"]);
    await screen.findByText("org.test.mail");
    expect(devices.screen).not.toHaveBeenCalled();
    expect(devices.logs).not.toHaveBeenCalled();
  });

  it("opens recent logs directly without requesting a screen until explicitly switched", async () => {
    const devices = {
      list: vi.fn(),
      screen: vi.fn(async () => new Blob()),
      logs: vi.fn(async () => ({ text: "Boot complete" })),
      perform: vi.fn(),
      result: vi.fn(),
    };
    render(
      <DeviceScreen
        device={sim}
        devices={devices}
        initialPanel="logs"
        visible
        paneId="test"
        workspace={null}
        capture={0}
        busy={false}
        perform={vi.fn()}
      />,
    );
    await screen.findByText("Boot complete");
    expect(devices.screen).not.toHaveBeenCalled();
    expect(document.querySelector(".device-boot")).toBeNull();
    fireEvent.click(screen.getByLabelText("mobileTools.screen"));
    await screen.findByAltText(sim.name);
    expect(devices.screen).toHaveBeenCalledTimes(1);
  });
  it("waits for decoded pixels before revealing the controls and resets the preview on retry", async () => {
    const { image, devices, perform } = await mount(sim);
    fireEvent.error(image);
    expect(screen.getByRole("alert").textContent).toBe("mobileTools.screenFailed");
    expect(screen.queryByLabelText("computer.hud.immersiveEnter")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "common.retry" }));
    const retry = await screen.findByAltText(sim.name);
    expect(devices.screen).toHaveBeenLastCalledWith(sim.id, expect.anything(), undefined);
    expect(screen.getByRole("status").textContent).toBe("common.loading");
    expect(screen.getByRole("status").closest(".device-boot-screen")?.getAttribute("data-tablet")).toBe("false");
    expect(retry.closest(".device-studio")?.getAttribute("data-waiting")).toBe("true");
    expect(retry.getAttribute("data-input")).toBe("false");
    expect(screen.queryByLabelText("computer.hud.immersiveEnter")).toBeNull();
    Object.defineProperties(retry, { naturalWidth: { value: 390 }, naturalHeight: { value: 844 } });
    fireEvent.load(retry);
    expect(screen.queryByRole("status")).toBeNull();
    expect(retry.closest(".device-studio")?.getAttribute("data-waiting")).toBe("false");
    expect(retry.getAttribute("data-input")).toBe("true");
    expect(screen.getByLabelText("computer.hud.immersiveEnter")).toBeTruthy();
    expect(perform).not.toHaveBeenCalled();
  });

  it("keeps the original image and capture loop while entering immersive mode and dismisses zoom first", async () => {
    const { image, devices, perform } = await mount(sim);
    const live = image.closest(".device-live");
    if (!live) throw new Error("missing");
    const show = vi.fn();
    Object.defineProperty(live, "showPopover", { value: show });
    fireEvent.click(screen.getByLabelText("computer.hud.immersiveEnter"));
    expect(show).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("dialog")).toBe(live);
    fireEvent.click(screen.getByRole("button", { name: "mobileTools.zoom" }));
    expect(screen.getByRole("slider")).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("slider")).toBeNull();
    expect(screen.getByRole("dialog")).toBe(live);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByAltText(sim.name)).toBe(image);
    expect(perform).not.toHaveBeenCalled();
    expect(devices.screen).toHaveBeenCalledTimes(1);
  });
  it("distinguishes fit from 1:1 even at equal scales and scopes keyboard focus to the zoom panel", async () => {
    const { image, perform } = await mount(sim);
    Object.defineProperties(image, { naturalWidth: { value: 100 }, naturalHeight: { value: 100 } });
    fireEvent.load(image);
    const zoom = screen.getByRole("button", { name: "mobileTools.zoom" });
    fireEvent.click(zoom, { detail: 0 });
    const slider = screen.getByRole("slider");
    expect(document.activeElement).toBe(slider);
    const fit = screen.getByRole("button", { name: "preview.fit" });
    const actual = screen.getByLabelText("media.lightbox.actualSize");
    const selected = () => [fit, actual].map((button) => button.getAttribute("aria-pressed"));
    expect(selected()).toEqual(["true", "false"]);
    fireEvent.click(actual);
    expect(selected()).toEqual(["false", "true"]);
    fireEvent.click(screen.getByLabelText("preview.zoomIn"));
    expect(selected()).toEqual(["false", "false"]);
    fireEvent.click(fit);
    expect(selected()).toEqual(["true", "false"]);
    fireEvent.keyDown(slider, { key: "Escape" });
    expect(document.activeElement).toBe(zoom);
    expect(perform).not.toHaveBeenCalled();
  });

  it("marks the effective pan mode, never forwarding a drag or a paused tap to the device", async () => {
    const { image, pointer, perform } = await mount(sim);
    fireEvent.click(screen.getByRole("button", { name: "mobileTools.zoom" }));
    fireEvent.click(screen.getByLabelText("preview.zoomIn"));
    fireEvent.keyDown(window, { key: "Escape" });
    const cursor = screen.getByLabelText("mobileTools.control");
    const hand = screen.getByLabelText("mobileTools.pan");
    expect(cursor.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(hand);
    expect(hand.getAttribute("aria-pressed")).toBe("true");
    expect(cursor.getAttribute("aria-pressed")).toBe("false");
    expect(image.dataset.move).toBe("true");
    pointer("pointerdown");
    pointer("pointerup", 200, 201);
    fireEvent.click(cursor);
    expect(image.dataset.input).toBe("true");
    fireEvent.click(screen.getByLabelText("mobileTools.pause"));
    expect(hand.getAttribute("aria-pressed")).toBe("true");
    expect(cursor.hasAttribute("disabled")).toBe(true);
    pointer("pointerdown");
    pointer("pointerup");
    expect(perform).not.toHaveBeenCalled();
    fireEvent.click(screen.getByLabelText("media.lightbox.fit"));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "mobileTools.zoom" }));
  });

  it("filters locally, copies only matching log lines, and preserves the filter and last result across a failed refresh", async () => {
    const { devices } = await mount(sim, true);
    devices.logs.mockResolvedValueOnce({ text: "A ERR[1]\r\nB INFO\nC err[1]\n" });
    fireEvent.click(screen.getByLabelText("mobileTools.logs"));
    await screen.findByText(/B INFO/);
    const filter = screen.getByRole("searchbox");
    fireEvent.change(filter, { target: { value: "eRr[1]" } });
    const content = () => document.querySelector(".device-logs")?.textContent;
    expect(content()).toBe("A ERR[1]\nC err[1]");
    const copy = screen.getByLabelText("mobileTools.copyMatches");
    vi.mocked(copyClientText).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    fireEvent.click(copy);
    await waitFor(() => expect(toast).toHaveBeenLastCalledWith("preview.copied"));
    expect(copyClientText).toHaveBeenCalledWith("A ERR[1]\nC err[1]", undefined);
    fireEvent.click(copy);
    await waitFor(() => expect(toast).toHaveBeenLastCalledWith("common.copyFailed"));
    expect(devices.logs).toHaveBeenCalledTimes(1);
    devices.logs.mockRejectedValueOnce(new Error("offline"));
    fireEvent.click(screen.getByLabelText("right.refresh"));
    expect(content()).toBe("A ERR[1]\nC err[1]");
    await screen.findByText("mobileTools.logsStale");
    expect(content()).toBe("A ERR[1]\nC err[1]");
    devices.logs.mockResolvedValueOnce({ text: "D INFO" });
    fireEvent.click(screen.getByLabelText("common.retry"));
    await screen.findByText("term.searchNoMatch");
    expect(copy.hasAttribute("disabled")).toBe(true);
    fireEvent.keyDown(filter, { key: "Escape" });
    expect(content()).toBe("D INFO");
    expect(document.activeElement).toBe(filter);
    expect(screen.getByLabelText("mobileTools.copyLogs").hasAttribute("disabled")).toBe(false);
    expect(devices.logs).toHaveBeenCalledTimes(3);
    expect(devices.screen).toHaveBeenCalledTimes(1);
  });

  it("skips the discarded Strict Mode read and revalidates the mounted image after logs", async () => {
    const { devices, image, pointer, perform } = await mount(sim, true);
    expect(devices.screen).toHaveBeenCalledTimes(1);
    const frame = await devices.screen.mock.results[0]?.value;
    devices.logs.mockResolvedValueOnce({ text: "recent events" });
    fireEvent.click(screen.getByLabelText("mobileTools.logs"));
    await screen.findByText("recent events");
    expect(image.closest(".device-surface")?.hasAttribute("hidden")).toBe(true);
    expect(devices.screen).toHaveBeenCalledTimes(1);
    let confirmFrame!: (frame: Blob) => void;
    devices.screen.mockReturnValueOnce(
      new Promise((resolve) => {
        confirmFrame = resolve;
      }),
    );
    fireEvent.click(screen.getByLabelText("mobileTools.screen"));
    await waitFor(() => expect(devices.screen).toHaveBeenLastCalledWith(sim.id, expect.anything(), frame));
    expect(screen.getByAltText(sim.name)).toBe(image);
    // Loading a cached image while the Host is still reading cannot unlock input.
    fireEvent.load(image);
    pointer("pointerdown");
    pointer("pointerup");
    expect(image.dataset.input).toBe("false");
    expect(perform).not.toHaveBeenCalled();
    await act(async () => confirmFrame(frame));
    expect(image.dataset.input).toBe("true");
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
  });
  it("preserves the paused viewport and zoom if a log read fails", async () => {
    const { image, devices } = await mount(sim);
    fireEvent.click(screen.getByLabelText("mobileTools.pause"));
    fireEvent.click(screen.getByRole("button", { name: "mobileTools.zoom" }));
    fireEvent.click(screen.getByLabelText("preview.zoomIn"));
    fireEvent.keyDown(window, { key: "Escape" });
    const fit = screen.getByLabelText("media.lightbox.fit");
    devices.logs.mockRejectedValueOnce(new Error("unavailable"));
    fireEvent.click(screen.getByLabelText("mobileTools.logs"));
    await screen.findByRole("alert");
    fireEvent.click(screen.getByLabelText("mobileTools.screen"));
    expect(screen.getByAltText(sim.name)).toBe(image);
    expect(screen.getByLabelText("media.lightbox.fit")).toBe(fit);
    expect(image.dataset.input).toBe("false");
    expect(devices.screen).toHaveBeenCalledTimes(1);
  });
  it("coalesces trackpad scrolling over the fitted screen and drops pending motion on blur", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 393, 852));
    const device = { ...base, id: "android:2:device", kind: "android" } as const;
    const { image, perform } = await mount(device);
    const scroll = () => {
      const event = Object.assign(new WheelEvent("wheel", { deltaX: 0, deltaY: 18, cancelable: true, bubbles: true }), {
        clientX: 160,
        clientY: 400,
      });
      fireEvent(image, event);
      return event.defaultPrevented;
    };
    vi.useFakeTimers();
    try {
      expect(scroll()).toBe(true);
      fireEvent(window, new Event("blur"));
      act(() => {
        vi.advanceTimersByTime(100);
      });
      expect(perform).not.toHaveBeenCalled();
      for (let i = 0; i < 4; i++) expect(scroll()).toBe(true);
      act(() => {
        vi.advanceTimersByTime(100);
      });
      expect(perform).toHaveBeenCalledOnce();
      expect(perform.mock.calls[0]?.[0]).toEqual({
        kind: "swipe",
        id: device.id,
        x: 450,
        y: 1233,
        endX: 450,
        endY: 1017,
        duration: 160,
      });
    } finally {
      vi.useRealTimers();
    }
  });
  it("combines wheel deltas at paint time and cancels pending movement on a new gesture", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 393, 852));
    const { image, pointer, perform } = await mount(sim);
    const canvas = image.parentElement;
    if (!canvas) throw new Error("missing canvas");
    const added = vi.spyOn(canvas, "addEventListener");
    const bounds = vi.spyOn(canvas, "getBoundingClientRect");
    const scroll = (deltaY: number, ctrlKey = false) => {
      // happy-dom ignores inherited mouse properties in WheelEventInit.
      const event = Object.assign(new WheelEvent("wheel", { deltaX: 0, deltaY, cancelable: true }), {
        ctrlKey,
        clientX: 196,
        clientY: 426,
      });
      fireEvent(canvas, event);
      return event.defaultPrevented;
    };
    vi.useFakeTimers();
    try {
      expect(image.style.transform).toContain("scale(1)");
      // Outside the device image the page still owns the wheel.
      expect(scroll(8)).toBe(false);
      const initial = image.style.transform;
      bounds.mockClear();
      for (let i = 0; i < 8; i++) expect(scroll(-5, true)).toBe(true);
      expect(bounds).toHaveBeenCalledTimes(1);
      expect(image.style.transform).toBe(initial);
      act(() => {
        vi.advanceTimersToNextFrame();
      });
      const ratio = Number(image.style.transform.match(/scale\(([^)]+)/)?.[1]);
      expect(ratio).toBeCloseTo(Math.exp(0.32));
      expect(scroll(6)).toBe(true);
      expect(scroll(8)).toBe(true);
      act(() => {
        vi.advanceTimersToNextFrame();
      });
      expect(image.style.transform).toContain("-14px");
      expect(added.mock.calls.some(([name]) => name === "wheel")).toBe(false);
      const last = image.style.transform;
      scroll(-9, true);
      pointer("pointerdown");
      pointer("pointercancel");
      act(() => {
        vi.advanceTimersToNextFrame();
      });
      expect(image.style.transform).toBe(last);
      expect(perform).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
  it("never treats a dismissing touch or a pinch as a gesture on the device", async () => {
    const { image, pointer, perform } = await mount(sim);
    fireEvent.click(screen.getByRole("button", { name: "mobileTools.zoom" }));
    pointer("pointerdown");
    pointer("pointerup");
    expect(screen.queryByRole("slider")).toBeNull();
    pointer("pointerdown");
    fireEvent(
      image,
      new PointerEvent("pointerdown", {
        pointerId: 2,
        isPrimary: false,
        button: 0,
        bubbles: true,
        clientX: 70,
        clientY: 81,
      }),
    );
    fireEvent(
      image,
      new PointerEvent("pointermove", {
        pointerId: 2,
        isPrimary: false,
        button: 0,
        bubbles: true,
        clientX: 40,
        clientY: 44,
      }),
    );
    fireEvent(image, new PointerEvent("pointerup", { pointerId: 2, button: 0, bubbles: true }));
    pointer("pointerup");
    expect(perform).not.toHaveBeenCalled();
  });
  it("accepts a validated unchanged frame after resuming without rebuilding the image URL", async () => {
    const { image, devices } = await mount(sim);
    const frame = await devices.screen.mock.results[0]?.value;
    fireEvent.click(screen.getByLabelText("mobileTools.pause"));
    expect(image.dataset.input).toBe("false");
    devices.screen.mockResolvedValueOnce(frame);
    fireEvent.click(screen.getByLabelText("mobileTools.resume"));
    await waitFor(() => expect(image.dataset.input).toBe("true"));
    expect(devices.screen).toHaveBeenLastCalledWith(sim.id, expect.anything(), frame);
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
  });
  it("keeps a paused screen available across logs and revalidates before allowing input", async () => {
    const { devices, perform } = await mount(sim);
    const frame = await devices.screen.mock.results[0]?.value;
    fireEvent.click(screen.getByLabelText("mobileTools.pause"));
    devices.logs.mockResolvedValueOnce({ text: "device log" });
    expect(devices.logs).not.toHaveBeenCalled();
    fireEvent.click(screen.getByLabelText("mobileTools.logs"));
    await screen.findByText("device log");
    fireEvent.click(screen.getByLabelText("mobileTools.screen"));
    const image = screen.getByAltText(sim.name);
    fireEvent.load(image);
    expect(image.dataset.input).toBe("false");
    expect(devices.screen).toHaveBeenCalledTimes(1);
    const resume = screen.getByLabelText("mobileTools.resume");
    expect(resume.hasAttribute("disabled")).toBe(false);
    devices.screen.mockResolvedValueOnce(frame);
    fireEvent.click(resume);
    await waitFor(() => expect(image.dataset.input).toBe("true"));
    expect(devices.screen).toHaveBeenLastCalledWith(sim.id, expect.anything(), frame);
    expect(perform).not.toHaveBeenCalled();
  });
  it("keeps legacy simulators view-only and never dispatches from an image alone", async () => {
    const { pointer, perform } = await mount(base);
    pointer("pointerdown");
    pointer("pointerup");
    expect(perform).not.toHaveBeenCalled();
    expect(screen.getByText("mobileTools.viewOnly")).toBeTruthy();
    expect(screen.queryByLabelText("mobileTools.home")).toBeNull();
  });
  it.each([
    ["setup", "enableInput"],
    ["incompatible", "checkInput"],
  ] as const)("links %s to AXe settings", async (simulatorInput, label) => {
    const { perform } = await mount({ ...base, simulatorInput });
    fireEvent.click(screen.getByText(`mobileTools.${label}`));
    expect(openSettings).toHaveBeenCalledWith("nativeCli", "nativeCli.axe");
    expect(perform).not.toHaveBeenCalled();
  });
  it("sends frame pixel coordinates with the underlying image size, including clamped swipes", async () => {
    const { pointer, perform } = await mount(sim);
    pointer("pointerdown");
    pointer("pointerup");
    pointer("pointerdown");
    pointer("pointerup", 600, -10);
    const frame = { width: 1179, height: 2556 };
    expect(perform.mock.calls).toEqual([
      [{ id: sim.id, kind: "tap", x: 300, y: 600, frame }],
      [{ id: sim.id, kind: "swipe", x: 300, y: 600, frame, endX: 1178, endY: 0, duration: expect.any(Number) }],
    ]);
  });
  it("discards cancelled, rotated and interrupted gestures and waits for a new frame", async () => {
    const { pointer, perform, image, update, devices } = await mount(sim);
    pointer("pointerdown");
    pointer("pointercancel");
    pointer("pointerup");
    pointer("pointerdown");
    Object.defineProperty(image, "naturalWidth", { value: 2556 });
    pointer("pointerup");
    pointer("pointerdown");
    update(true);
    pointer("pointerup");
    update(false);
    await waitFor(() => expect(devices.screen.mock.calls.length).toBeGreaterThan(1));
    const home = screen.getByLabelText("mobileTools.home");
    expect(home.hasAttribute("disabled")).toBe(true);
    expect(perform).not.toHaveBeenCalled();
    fireEvent.load(image);
    for (const label of ["edgeBack", "home", "switcher"])
      fireEvent.click(screen.getByLabelText(`mobileTools.${label}`));
    expect(perform.mock.calls).toEqual(["back", "home", "recent"].map((key) => [{ kind: "key", id: sim.id, key }]));
    fireEvent.click(screen.getByLabelText("mobileTools.pause"));
    expect(home.hasAttribute("disabled")).toBe(true);
    expect(image.dataset.input).toBe("false");
    pointer("pointerdown");
    pointer("pointerup");
    expect(perform).toHaveBeenCalledTimes(3);
  });
  it("retains a read-only screen through a Host reconnect until a new frame decodes", async () => {
    const { image, offline, devices, perform, pointer } = await mount(sim);
    offline(true);
    expect(image.isConnected).toBe(true);
    expect(image.dataset.input).toBe("false");
    expect(screen.getByText("mobileTools.reconnecting")).toBeTruthy();
    pointer("pointerdown");
    pointer("pointerup");
    expect(perform).not.toHaveBeenCalled();
    expect(devices.screen).toHaveBeenCalledOnce();
    offline(false);
    await waitFor(() => expect(devices.screen).toHaveBeenCalledTimes(2));
    expect(image.dataset.input).toBe("false");
    fireEvent.load(image);
    expect(image.dataset.input).toBe("true");
    expect(screen.queryByText("mobileTools.reconnecting")).toBeNull();
  });
  it("drops a denied frame without retrying or leaving an old image available", async () => {
    const { image, devices, update } = await mount(sim);
    update(true);
    devices.screen.mockClear().mockRejectedValueOnce(new HostRequestError(403, "denied", "Forbidden"));
    update(false);
    await screen.findByRole("alert");
    expect(image.isConnected).toBe(false);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:test");
    expect(devices.screen).toHaveBeenCalledOnce();
  });
  it("holds the decoded frame across multiple failures and retries only the read", async () => {
    const { image, devices, update, perform } = await mount(sim);
    update(true);
    vi.useFakeTimers();
    try {
      devices.screen.mockClear().mockRejectedValueOnce(new Error("lost")).mockRejectedValueOnce(new Error("lost"));
      update(false);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(devices.screen).toHaveBeenCalledTimes(2);
      expect(image.isConnected).toBe(true);
      expect(image.dataset.input).toBe("false");
      expect(screen.getByText("mobileTools.reconnecting")).toBeTruthy();
      await act(async () => {
        fireEvent.click(screen.getByLabelText("common.retry"));
      });
      expect(devices.screen).toHaveBeenCalledTimes(3);
      expect(image.dataset.input).toBe("false");
      fireEvent.load(image);
      expect(image.dataset.input).toBe("true");
      expect(perform).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
  it("recovers a transient screen read failure without submitting any input", async () => {
    const { image, devices, perform, update } = await mount(sim);
    update(true);
    vi.useFakeTimers();
    try {
      devices.screen.mockClear().mockRejectedValueOnce(new Error("timeout"));
      update(false);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(250);
      });
      expect(devices.screen).toHaveBeenCalledTimes(1);
      expect(image.dataset.input).toBe("false");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(550);
      });
      expect(devices.screen).toHaveBeenCalledTimes(2);
      expect(screen.queryByRole("alert")).toBeNull();
      fireEvent.load(image);
      expect(image.dataset.input).toBe("true");
      expect(perform).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
  it("batches focused typing, orders edits, and discards unsupported, paused and unfocused input", async () => {
    const device = { ...base, kind: "android", id: "android:3:phone" } as const;
    const { perform } = await mount(device, false, true);
    const input = screen.getByLabelText("mobileTools.keyboardInput");
    input.focus();
    fireEvent.input(input, { target: { value: "hello" } });
    fireEvent.input(input, { target: { value: "!" } });
    fireEvent.input(input, { target: { value: " world" } });
    fireEvent.keyDown(input, { key: "ArrowLeft", metaKey: true });
    fireEvent.keyDown(input, { key: "Backspace", isComposing: true });
    fireEvent.keyDown(input, { key: "ArrowLeft" });
    fireEvent.keyDown(input, { key: "Delete" });
    await waitFor(() => expect(perform).toHaveBeenCalledTimes(3));
    expect(perform.mock.calls.map(([action]) => action)).toEqual([
      { kind: "text", id: device.id, text: "hello world" },
      { kind: "button", id: device.id, button: "left" },
      { kind: "button", id: device.id, button: "delete" },
    ]);
    expect(toast).toHaveBeenCalledWith("mobileTools.textUnsupported", expect.anything());
    fireEvent.input(input, { target: { value: "never send" } });
    input.blur();
    fireEvent.click(screen.getByLabelText("mobileTools.pause"));
    expect(screen.queryByLabelText("mobileTools.keyboardInput")).toBeNull();
    expect(perform).toHaveBeenCalledTimes(3);
  });
  it("forwards only committed composition and rejects an oversized paste as a unit", async () => {
    const { perform } = await mount(sim, false, true);
    const input = screen.getByLabelText("mobileTools.keyboardInput");
    input.focus();
    fireEvent.compositionStart(input);
    fireEvent.input(input, { target: { value: "ni" } });
    expect(perform).not.toHaveBeenCalled();
    fireEvent.compositionEnd(input, { data: "你好", target: { value: "你好" } });
    fireEvent.paste(input, { clipboardData: { getData: () => "日".repeat(86) } });
    await waitFor(() => expect(perform).toHaveBeenCalledTimes(1));
    expect(perform.mock.calls[0]?.[0]).toEqual({ kind: "text", id: sim.id, text: "你好" });
    expect(toast).toHaveBeenCalledWith("mobileTools.textLimit");
  });
  it("preserves Android keys and legacy gesture payloads", async () => {
    const android = { ...base, id: "android:2:device", kind: "android" } as const;
    const { pointer, perform } = await mount(android);
    expect(screen.queryByLabelText("mobileTools.keyboardInput")).toBeNull();
    pointer("pointerdown");
    pointer("pointerup");
    expect(perform.mock.calls).toEqual([[{ kind: "tap", id: android.id, x: 300, y: 600 }]]);
    expect(screen.getByLabelText("mobileTools.back")).toBeTruthy();
    expect(screen.getByLabelText("mobileTools.recent")).toBeTruthy();
  });
});

describe("Android preview lifecycle", () => {
  function setup(heartbeat = false, failure = new Error("lost")) {
    const device = { ...base, kind: "android", id: "android:3:phone" } as const;
    const signals: AbortSignal[] = [];
    let interrupt = () => {};
    const devices = {
      list: vi.fn(),
      logs: vi.fn(),
      result: vi.fn(),
      perform: vi.fn(),
      screen: vi.fn(async () => new Blob(["png"])),
      preview: vi.fn(async function* (_id: string, signal: AbortSignal) {
        signals.push(signal);
        const end = new Promise<void>((resolve) => {
          interrupt = resolve;
          signal.addEventListener("abort", resolve.bind(null, undefined), { once: true });
        });
        const frame = new Blob(["live"]);
        yield frame;
        yield frame;
        while (heartbeat && !signal.aborted) {
          await new Promise<void>((resolve) => {
            const finish = () => {
              clearTimeout(timer);
              signal.removeEventListener("abort", finish);
              resolve();
            };
            const timer = setTimeout(finish, 1000);
            signal.addEventListener("abort", finish, { once: true });
          });
          if (!signal.aborted) yield frame;
        }
        await end;
        throw failure;
      }),
    };
    const props = {
      devices,
      device,
      androidPreview: true,
      perform: vi.fn(),
      visible: true,
      paneId: "test",
      workspace: null,
      capture: 0,
      busy: false,
    };
    return { props, signals, lose: () => interrupt() };
  }

  it("keeps reading through input, cancels on pause or hide and waits for decoded frames on resume", async () => {
    const { props, signals } = setup();
    const view = render(<DeviceScreen {...props} />, { reactStrictMode: true });
    const image = await screen.findByAltText(base.name);
    fireEvent.load(image);
    expect(URL.createObjectURL).toHaveBeenCalledOnce();
    view.rerender(<DeviceScreen {...props} busy inputPending />);
    expect(image.getAttribute("data-input")).toBe("false");
    view.rerender(<DeviceScreen {...props} capture={1} />);
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(false);
    const pause = view.container.querySelector(".device-playback")!;
    fireEvent.click(pause);
    expect(signals[0]?.aborted).toBe(true);
    fireEvent.click(pause);
    await waitFor(() => expect(signals).toHaveLength(2));
    expect(image.getAttribute("data-input")).toBe("false");
    fireEvent.load(image);
    expect(image.getAttribute("data-input")).toBe("true");
    view.rerender(<DeviceScreen {...props} visible={false} />);
    expect(signals[1]?.aborted).toBe(true);
    expect(props.devices.screen).not.toHaveBeenCalled();
  });

  it("switches to screenshots on loss without replaying an input or treating the old frame as fresh", async () => {
    const { props, lose } = setup();
    render(<DeviceScreen {...props} />);
    const image = await screen.findByAltText(base.name);
    fireEvent.load(image);
    lose();
    await waitFor(() => expect(props.devices.screen).toHaveBeenCalled());
    expect(image.getAttribute("data-input")).toBe("false");
    fireEvent.load(image);
    expect(image.getAttribute("data-input")).toBe("true");
    expect(props.devices.preview).toHaveBeenCalledOnce();
    expect(props.perform).not.toHaveBeenCalled();
  });

  it("routes only advertised emulator video and falls back once on decoder failure", async () => {
    const { props } = setup();
    const stream = vi.fn(async function* () {
      yield { data: new Uint8Array([0, 0, 1, 103, 100, 0, 51]), key: true, rotation: 0, timestamp: 1 };
    });
    const context = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({} as CanvasRenderingContext2D);
    vi.stubGlobal(
      "VideoDecoder",
      class {
        configure() {
          throw new Error("unsupported");
        }
        close() {}
      },
    );
    vi.stubGlobal("EncodedVideoChunk", class {});
    try {
      const devices = { ...props.devices, video: stream };
      const device = { ...props.device, id: "android:3:emulator-5554", avd: "Demo" };
      const view = render(<DeviceScreen {...props} device={device} devices={devices} androidVideo />, {
        reactStrictMode: true,
      });
      await screen.findByAltText(base.name);
      expect(context).toHaveBeenCalled();
      expect(stream).toHaveBeenCalledOnce();
      expect(stream).toHaveBeenCalledWith(device.id, device.avd, expect.anything());
      expect(devices.preview).toHaveBeenCalledOnce();
      expect(devices.screen).not.toHaveBeenCalled();
      expect(view.container.querySelector("canvas")).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps a single usable preview through two idle startup retries and then stops retrying", async () => {
    const { props, signals } = setup(true);
    const device = { ...props.device, id: "android:3:emulator-5554", avd: "Demo" };
    const devices = { ...props.devices, video: vi.fn() };
    const renderVideo = vi.spyOn(deviceVideo, "renderDeviceVideo").mockRejectedValue(new DeviceVideoKeyframeTimeout());
    vi.stubGlobal("VideoDecoder", class {});
    vi.stubGlobal("EncodedVideoChunk", class {});
    vi.useFakeTimers();
    const advance = (ms: number) =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    try {
      const screenProps = { ...props, device, devices, androidVideo: true };
      const view = render(<DeviceScreen {...screenProps} />);
      await advance(0);
      await advance(5000);
      expect(renderVideo).toHaveBeenCalledOnce();
      fireEvent.load(screen.getByAltText(base.name));
      await advance(2000);
      view.rerender(<DeviceScreen {...screenProps} busy inputPending />);
      await advance(4000);
      expect(renderVideo).toHaveBeenCalledOnce();
      view.rerender(<DeviceScreen {...screenProps} />);
      await advance(2999);
      expect(renderVideo).toHaveBeenCalledOnce();
      await advance(1);
      await advance(0);
      expect(renderVideo).toHaveBeenCalledTimes(2);
      expect(signals[0]?.aborted).toBe(false);
      expect(screen.getByAltText(base.name).getAttribute("data-input")).toBe("true");
      await advance(2999);
      expect(renderVideo).toHaveBeenCalledTimes(2);
      view.rerender(<DeviceScreen {...screenProps} busy inputPending />);
      await advance(5000);
      expect(renderVideo).toHaveBeenCalledTimes(2);
      view.rerender(<DeviceScreen {...screenProps} />);
      await advance(2999);
      expect(renderVideo).toHaveBeenCalledTimes(2);
      await advance(1);
      await advance(0);
      expect(renderVideo).toHaveBeenCalledTimes(3);
      await advance(90_000);
      expect(renderVideo).toHaveBeenCalledTimes(3);
      expect(devices.preview).toHaveBeenCalledOnce();
      expect(devices.screen).not.toHaveBeenCalled();
      expect(screen.getByAltText(base.name).getAttribute("data-input")).toBe("true");
      expect(props.perform).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it.each(["dragging", "stalled", "preview denied", "video denied", "paused", "hidden"] as const)(
    "limits input to the visible preview during video warmup (%s)",
    async (reason) => {
      const { props, signals, lose } = setup(false, new HostRequestError(403, "denied", "Forbidden"));
      const device = { ...props.device, id: "android:3:emulator-5554", avd: "Demo" };
      const screenProps = {
        ...props,
        device,
        devices: { ...props.devices, video: vi.fn() },
        androidVideo: true,
        androidContact: true,
      };
      let denyVideo: () => void;
      const renderVideo = vi
        .spyOn(deviceVideo, "renderDeviceVideo")
        .mockRejectedValueOnce(new DeviceVideoEmptyStream())
        .mockImplementation(async (_canvas, _open, signal) => {
          await new Promise<void>((end, reject) => {
            denyVideo = () => reject(new HostRequestError(401, "denied", "Unauthorized"));
            signal.addEventListener("abort", () => end(), { once: true });
          });
        });
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 360, 800));
      vi.stubGlobal("VideoDecoder", class {});
      vi.stubGlobal("EncodedVideoChunk", class {});
      vi.useFakeTimers();
      try {
        const view = render(<DeviceScreen {...screenProps} />);
        await act(() => vi.advanceTimersByTimeAsync(0));
        const image = screen.getByAltText(base.name);
        Object.defineProperties(image, { naturalWidth: { value: 1080 }, naturalHeight: { value: 2400 } });
        fireEvent.load(image);
        await act(() => vi.advanceTimersByTimeAsync(3000));
        const [, , videoSignal, ready] = renderVideo.mock.calls[1]!;
        const canvas = view.container.querySelector("canvas")!;
        expect(canvas.dataset.input).toBe("false");
        expect(image.dataset.input).toBe("true");
        expect(signals[0]?.aborted).toBe(false);
        if (reason === "dragging") {
          props.perform.mockImplementation(async (_action, confirm) => confirm());
          Object.defineProperty(image, "setPointerCapture", { value: vi.fn() });
          const pointer = { pointerId: 1, isPrimary: true, button: 0, bubbles: true, clientX: 140, clientY: 300 };
          fireEvent(image, new PointerEvent("pointerdown", pointer));
          fireEvent(image, new PointerEvent("pointermove", { ...pointer, clientY: 220 }));
          await act(() => vi.advanceTimersByTimeAsync(0));
          await act(async () => ready(1080, 2400));
          fireEvent(canvas, new PointerEvent("pointerup", pointer));
          expect(props.perform.mock.calls.map(([action]) => action.phase)).toEqual(["down", "move", "cancel"]);
          expect(view.container.querySelector(".device-trace")).toBeNull();
          expect(canvas.dataset.input).toBe("true");
        } else if (reason === "stalled") {
          const wheel = Object.assign(new WheelEvent("wheel", { deltaY: 32, bubbles: true, cancelable: true }), {
            clientX: 160,
            clientY: 400,
          });
          fireEvent(image, wheel);
          await act(() => vi.advanceTimersByTimeAsync(500));
          expect(props.perform).toHaveBeenCalledOnce();
          expect(props.perform).toHaveBeenCalledWith(expect.objectContaining({ kind: "swipe", id: device.id }));
          expect(image.dataset.input).toBe("false");
          expect(canvas.dataset.input).toBe("false");
          expect(videoSignal.aborted).toBe(false);
          act(() => {
            ready(1080, 2400);
            // An image event can already be queued when the video takes over.
            fireEvent.load(image);
            fireEvent.error(image);
          });
          expect(canvas.dataset.input).toBe("true");
          expect(screen.queryByAltText(base.name)).toBeNull();
          expect(props.perform).toHaveBeenCalledOnce();
        } else {
          if (reason === "preview denied" || reason === "video denied") {
            await act(async () => (reason === "preview denied" ? lose() : denyVideo()));
            expect(screen.queryByAltText(base.name)).toBeNull();
            expect(view.container.querySelector("canvas")).toBeNull();
            expect(screen.getByRole("alert")).toBeTruthy();
          } else if (reason === "paused") fireEvent.click(screen.getByLabelText("mobileTools.pause"));
          else view.rerender(<DeviceScreen {...screenProps} visible={false} />);
          expect(videoSignal.aborted).toBe(true);
          expect(props.perform).not.toHaveBeenCalled();
        }
        expect(signals[0]?.aborted).toBe(true);
        expect(props.devices.screen).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
        vi.unstubAllGlobals();
      }
    },
  );

  it("suspends screenshot polling and input while a video retry waits for a picture", async () => {
    const { props } = setup();
    const device = { ...props.device, id: "android:3:emulator-5554", avd: "Demo" };
    const devices = { ...props.devices, video: vi.fn() };
    const still = new Blob(["png"]);
    devices.screen.mockResolvedValue(still);
    const renderVideo = vi
      .spyOn(deviceVideo, "renderDeviceVideo")
      .mockRejectedValueOnce(new DeviceVideoKeyframeTimeout())
      .mockImplementation(async (_canvas, _open, signal) => {
        await new Promise<void>((end) => signal.addEventListener("abort", () => end(), { once: true }));
      });
    vi.stubGlobal("VideoDecoder", class {});
    vi.stubGlobal("EncodedVideoChunk", class {});
    vi.useFakeTimers();
    try {
      const view = render(
        <DeviceScreen {...props} device={device} devices={devices} androidVideo androidPreview={false} />,
      );
      await act(() => vi.advanceTimersByTimeAsync(0));
      const image = screen.getByAltText(base.name);
      fireEvent.load(image);
      expect(image.dataset.input).toBe("true");
      await act(() => vi.advanceTimersByTimeAsync(3000));
      const reads = devices.screen.mock.calls.length;
      expect(renderVideo).toHaveBeenCalledTimes(2);
      fireEvent.load(image);
      await act(() => vi.advanceTimersByTimeAsync(2000));
      expect(devices.screen).toHaveBeenCalledTimes(reads);
      expect(devices.preview).not.toHaveBeenCalled();
      expect(image.dataset.input).toBe("false");
      act(() => renderVideo.mock.calls[1]![3](1080, 2400));
      expect(view.container.querySelector("canvas")?.dataset.input).toBe("true");
      expect(screen.queryByAltText(base.name)).toBeNull();
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("retries an empty video response once after the fallback becomes usable", async () => {
    const { props } = setup(true);
    const device = { ...props.device, id: "android:3:emulator-5554", avd: "Demo" };
    const devices = { ...props.devices, video: vi.fn() };
    const renderVideo = vi.spyOn(deviceVideo, "renderDeviceVideo").mockRejectedValue(new DeviceVideoEmptyStream());
    vi.stubGlobal("VideoDecoder", class {});
    vi.stubGlobal("EncodedVideoChunk", class {});
    vi.useFakeTimers();
    try {
      render(<DeviceScreen {...props} device={device} devices={devices} androidVideo />);
      await act(() => vi.advanceTimersByTimeAsync(5000));
      expect(renderVideo).toHaveBeenCalledOnce();
      fireEvent.load(screen.getByAltText(base.name));
      await act(() => vi.advanceTimersByTimeAsync(2999));
      expect(renderVideo).toHaveBeenCalledOnce();
      await act(() => vi.advanceTimersByTimeAsync(1));
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(renderVideo).toHaveBeenCalledTimes(2);
      await act(() => vi.advanceTimersByTimeAsync(90_000));
      expect(renderVideo).toHaveBeenCalledTimes(2);
      expect(screen.getByAltText(base.name).getAttribute("data-input")).toBe("true");
      expect(props.perform).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("keeps the preview after an unrelated timeout before the first video frame", async () => {
    const { props } = setup(true);
    const device = { ...props.device, id: "android:3:emulator-5554", avd: "Demo" };
    const devices = { ...props.devices, video: vi.fn() };
    const renderVideo = vi
      .spyOn(deviceVideo, "renderDeviceVideo")
      .mockRejectedValue(new DOMException("request", "TimeoutError"));
    vi.stubGlobal("VideoDecoder", class {});
    vi.stubGlobal("EncodedVideoChunk", class {});
    vi.useFakeTimers();
    try {
      render(<DeviceScreen {...props} device={device} devices={devices} androidVideo />);
      await act(() => vi.advanceTimersByTimeAsync(0));
      fireEvent.load(screen.getByAltText(base.name));
      await act(() => vi.advanceTimersByTimeAsync(6000));
      expect(renderVideo).toHaveBeenCalledOnce();
      expect(screen.getByAltText(base.name).getAttribute("data-input")).toBe("true");
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("restores recovery after sustained playback without replaying input", async () => {
    const { props, signals } = setup(true);
    const device = { ...props.device, id: "android:3:emulator-5554", avd: "Demo" };
    const devices = { ...props.devices, video: vi.fn() };
    vi.stubGlobal("VideoDecoder", class {});
    vi.stubGlobal("EncodedVideoChunk", class {});
    const draws: (() => void)[] = [];
    const drops: (() => void)[] = [];
    const renderVideo = vi
      .spyOn(deviceVideo, "renderDeviceVideo")
      .mockImplementation(async (_canvas, _open, signal, ready) => {
        draws.push(() => ready(1080, 2400));
        await new Promise<void>((end) => {
          drops.push(end);
          signal.addEventListener("abort", () => end(), { once: true });
        });
      });
    vi.useFakeTimers();
    const advance = (ms: number) =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    try {
      const view = render(<DeviceScreen {...props} device={device} devices={devices} androidVideo />);
      await advance(0);
      await act(async () => draws[0]?.());
      await act(async () => drops[0]?.());
      await advance(0);
      const image = screen.getByAltText(base.name);
      expect(image.getAttribute("data-input")).toBe("false");
      fireEvent.load(image);
      await advance(1000);
      fireEvent.click(screen.getByLabelText("mobileTools.pause"));
      await advance(6000);
      expect(renderVideo).toHaveBeenCalledOnce();
      expect(signals[0]?.aborted).toBe(true);
      fireEvent.click(screen.getByLabelText("mobileTools.resume"));
      await advance(0);
      expect(renderVideo).toHaveBeenCalledTimes(2);
      await act(async () => draws[1]?.());
      await act(async () => drops[1]?.());
      await advance(0);
      fireEvent.load(screen.getByAltText(base.name));
      await advance(3000);
      expect(renderVideo).toHaveBeenCalledTimes(3);
      expect(signals.at(-1)?.aborted).toBe(false);
      expect(screen.getByAltText(base.name).getAttribute("data-input")).toBe("true");
      expect(view.container.querySelector("canvas")?.getAttribute("data-input")).toBe("false");
      await act(async () => draws[2]?.());
      expect(signals.at(-1)?.aborted).toBe(true);
      expect(screen.queryByAltText(base.name)).toBeNull();
      expect(view.container.querySelector("canvas")?.getAttribute("data-input")).toBe("true");
      await act(async () => drops[2]?.());
      await advance(0);
      fireEvent.load(screen.getByAltText(base.name));
      await advance(29_999);
      expect(renderVideo).toHaveBeenCalledTimes(3);
      await advance(1);
      expect(renderVideo).toHaveBeenCalledTimes(4);
      expect(view.container.querySelector("canvas")?.getAttribute("data-input")).toBe("false");
      await act(async () => draws[3]?.());
      await advance(60_000);
      expect(renderVideo).toHaveBeenCalledTimes(4);
      expect(view.container.querySelector("canvas")?.getAttribute("data-input")).toBe("true");
      await act(async () => drops[3]?.());
      await advance(0);
      fireEvent.load(screen.getByAltText(base.name));
      await advance(3000);
      expect(renderVideo).toHaveBeenCalledTimes(5);
      expect(props.perform).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("never probes a legacy Host by opening a stream", async () => {
    const { props } = setup();
    render(<DeviceScreen {...props} androidPreview={false} />);
    await screen.findByAltText(base.name);
    expect(props.devices.screen).toHaveBeenCalled();
    expect(props.devices.preview).not.toHaveBeenCalled();
  });
});

it("starts live typing next task and batches subsequent keys behind the first receipt", async () => {
  vi.useFakeTimers();
  try {
    const device = { ...base, kind: "android", id: "android:7:emulator-5554" } as const;
    let confirmFirst: () => void;
    const first = new Promise<void>((resolve) => {
      confirmFirst = resolve;
    });
    const perform = vi.fn(async (_action: unknown, confirmed?: () => void) => {
      await first;
      confirmed?.();
    });
    render(<DeviceKeyboard input={{ current: null }} device={device} extended ready video perform={perform} />);
    const field = screen.getByLabelText("mobileTools.keyboardInput");
    field.focus();
    const type = (value: string) => fireEvent.input(field, { target: { value } });
    type("a");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(perform).toHaveBeenCalledOnce();
    type("b");
    type("c");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(perform).toHaveBeenCalledOnce();
    await act(async () => {
      confirmFirst();
    });
    expect(perform.mock.calls.map(([action]) => action)).toEqual([
      { kind: "text", id: device.id, text: "a" },
      { kind: "text", id: device.id, text: "bc" },
    ]);
    type("d");
    field.blur();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(perform).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it("sends one committed Chinese phrase, skips a canceled composition and accepts an explicit paste", async () => {
  const device = { ...base, kind: "android", id: "android:7:emulator-5554", androidIme: "adbKeyboard" } as const;
  const { perform } = await mount(device, false, true);
  const field = screen.getByLabelText("mobileTools.keyboardInput");
  field.focus();
  fireEvent.compositionStart(field);
  fireEvent.input(field, { target: { value: "ni" }, isComposing: true });
  fireEvent.compositionEnd(field, { data: "", target: { value: "" } });
  fireEvent.compositionStart(field);
  fireEvent.input(field, { target: { value: "nihao" }, isComposing: true });
  expect(perform).not.toHaveBeenCalled();
  fireEvent.compositionEnd(field, { data: "你好", target: { value: "你好" } });
  fireEvent.input(field, { inputType: "insertFromComposition", target: { value: "你好" } });
  await waitFor(() => expect(perform).toHaveBeenCalledOnce());
  expect(perform.mock.calls[0]?.[0]).toEqual({ kind: "text", id: device.id, text: "你好" });
  fireEvent.paste(field, { clipboardData: { getData: () => "工作台" } });
  await waitFor(() => expect(perform).toHaveBeenCalledTimes(2));
  expect(perform.mock.calls[1]?.[0]).toEqual({ kind: "text", id: device.id, text: "工作台" });
});
