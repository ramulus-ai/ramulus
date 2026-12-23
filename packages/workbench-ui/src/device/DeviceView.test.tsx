import { createHostClient } from "@ramulus/client";
import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n.tsx";
import { DeviceView } from "./DeviceView.tsx";
import { ANDROID_KEYCODE } from "./device-api.ts";

const PNG_BYTES = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

function makeDevicesResponse(overrides?: Partial<{ adbAvailable: boolean; devices: unknown[] }>) {
  return new Response(
    JSON.stringify({
      adbAvailable: overrides?.adbAvailable ?? true,
      adbPath: overrides?.adbAvailable === false ? null : "/usr/bin/adb",
      devices: overrides?.devices ?? [
        {
          serial: "ABC123",
          state: "device",
          model: "BRP-NX1",
          manufacturer: "HONOR",
          product: "BRP",
          width: 1080,
          height: 2400,
          brightness: 120,
        },
      ],
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

beforeEach(() => {
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:mock-frame");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function renderDevice(props: Parameters<typeof DeviceView>[0]) {
  return render(
    <I18nProvider i18n={createI18n("en")}>
      <DeviceView {...props} />
    </I18nProvider>,
  );
}

describe("DeviceView", () => {
  it("loads devices, renders screen frame, and dispatches tap and side rail actions", async () => {
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/adb")) return makeDevicesResponse();
      if (url.includes("/api/adb/ABC123/frame")) {
        return new Response(PNG_BYTES, { status: 200, headers: { "content-type": "image/png" } });
      }
      if (url.endsWith("/api/adb/ABC123/action")) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`Unexpected fetch: ${url} (${init?.method ?? "GET"})`);
    });

    const onClose = vi.fn();
    const onPopOut = vi.fn();
    renderDevice({
      mode: "rail",
      onClose,
      onPopOut,
      adb: createHostClient({ baseUrl: "http://127.0.0.1:4321", fetch: fetchFn as unknown as typeof fetch }).adb,
    });

    expect(await screen.findByText("HONOR BRP-NX1")).toBeTruthy();
    const img = await screen.findByAltText("HONOR BRP-NX1 screen");
    vi.spyOn(img, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      right: 200,
      bottom: 400,
      width: 200,
      height: 400,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    // Tap sends normalized coordinates (0.5, 0.25)
    fireEvent.pointerDown(img, { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
    fireEvent.pointerUp(img, { button: 0, pointerId: 1, clientX: 100, clientY: 100 });

    await waitFor(() => {
      const actionCall = fetchFn.mock.calls.find(([u]) => String(u).endsWith("/action"));
      expect(actionCall).toBeTruthy();
      expect(JSON.parse(String(actionCall?.[1]?.body))).toEqual({ type: "tap", x: 0.5, y: 0.25 });
    });

    // Home button sends keycode 3
    fireEvent.click(screen.getByRole("button", { name: "Home" }));
    await waitFor(() => {
      const bodies = fetchFn.mock.calls
        .filter(([u]) => String(u).endsWith("/action"))
        .map(([, init]) => JSON.parse(String(init?.body)));
      expect(bodies).toContainEqual({ type: "key", keycode: ANDROID_KEYCODE.HOME });
    });

    // Rotate button sends rotate action
    fireEvent.click(screen.getByRole("button", { name: "Rotate" }));
    await waitFor(() => {
      const bodies = fetchFn.mock.calls
        .filter(([u]) => String(u).endsWith("/action"))
        .map(([, init]) => JSON.parse(String(init?.body)));
      expect(bodies).toContainEqual({ type: "rotate" });
    });

    // Text popover sends text action
    fireEvent.click(screen.getByRole("button", { name: "Type text" }));
    const textInput = screen.getByPlaceholderText("Text to send…");
    fireEvent.change(textInput, { target: { value: "hello world" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => {
      const bodies = fetchFn.mock.calls
        .filter(([u]) => String(u).endsWith("/action"))
        .map(([, init]) => JSON.parse(String(init?.body)));
      expect(bodies).toContainEqual({ type: "text", text: "hello world" });
    });

    // Back & pop-out callbacks
    fireEvent.click(screen.getByRole("button", { name: "Back to sessions" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Open in tab" }));
    expect(onPopOut).toHaveBeenCalledWith("ABC123");
  });

  it("shows swipe action on pointer drag past threshold", async () => {
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/api/adb")) return makeDevicesResponse();
      if (url.includes("/frame")) return new Response(PNG_BYTES, { status: 200 });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    renderDevice({
      mode: "stage",
      adb: createHostClient({ baseUrl: "http://127.0.0.1:4321", fetch: fetchFn as unknown as typeof fetch }).adb,
    });

    const img = await screen.findByAltText("HONOR BRP-NX1 screen");
    vi.spyOn(img, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      right: 200,
      bottom: 400,
      width: 200,
      height: 400,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    fireEvent.pointerDown(img, { button: 0, pointerId: 2, clientX: 100, clientY: 300 });
    fireEvent.pointerUp(img, { button: 0, pointerId: 2, clientX: 100, clientY: 100 });

    await waitFor(() => {
      const actionCall = fetchFn.mock.calls.find(([u]) => String(u).endsWith("/action"));
      expect(actionCall).toBeTruthy();
      const body = JSON.parse(String((actionCall as [URL | RequestInfo, RequestInit?] | undefined)?.[1]?.body));
      expect(body.type).toBe("swipe");
      expect(body.x1).toBe(0.5);
      expect(body.y1).toBe(0.75);
      expect(body.x2).toBe(0.5);
      expect(body.y2).toBe(0.25);
    });
  });

  it("shows ADB unavailable empty state when adbAvailable is false", async () => {
    const fetchFn = vi.fn(async () => makeDevicesResponse({ adbAvailable: false, devices: [] }));
    renderDevice({
      mode: "rail",
      adb: createHostClient({ baseUrl: "http://127.0.0.1:4321", fetch: fetchFn as unknown as typeof fetch }).adb,
    });

    expect(await screen.findByText("ADB not available")).toBeTruthy();
  });

  it("shows no devices connected empty state when devices list is empty", async () => {
    const fetchFn = vi.fn(async () => makeDevicesResponse({ adbAvailable: true, devices: [] }));
    renderDevice({
      mode: "rail",
      adb: createHostClient({ baseUrl: "http://127.0.0.1:4321", fetch: fetchFn as unknown as typeof fetch }).adb,
    });

    expect(await screen.findByText("No devices connected")).toBeTruthy();
  });

  it("shows offline state when device is unauthorized", async () => {
    const fetchFn = vi.fn(async () =>
      makeDevicesResponse({
        devices: [{ serial: "XYZ", state: "unauthorized", model: "Pixel 9", manufacturer: "Google", product: "tokay" }],
      }),
    );
    renderDevice({
      mode: "rail",
      adb: createHostClient({ baseUrl: "http://127.0.0.1:4321", fetch: fetchFn as unknown as typeof fetch }).adb,
    });

    expect(await screen.findByText("Device unauthorized")).toBeTruthy();
  });
});

it("clears the old screen on discovery failure and can recover on refresh", async () => {
  let requests = 0;
  const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
    if (String(input).includes("/frame")) return new Response(PNG_BYTES);
    requests++;
    if (requests === 1) return makeDevicesResponse();
    if (requests === 2) return new Response(null, { status: 503 });
    return makeDevicesResponse({ devices: [] });
  });
  renderDevice({
    mode: "stage",
    adb: createHostClient({ baseUrl: "http://127.0.0.1:4321", fetch: fetchFn as unknown as typeof fetch }).adb,
  });
  await screen.findByAltText("HONOR BRP-NX1 screen");
  fireEvent.click(screen.getByRole("button", { name: "Refresh devices" }));
  expect(await screen.findByText("Couldn't load devices")).toBeTruthy();
  expect(screen.queryByAltText("HONOR BRP-NX1 screen")).toBeNull();
  expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:mock-frame");
  fireEvent.click(screen.getByText("Refresh devices"));
  expect(await screen.findByText("No devices connected")).toBeTruthy();
  expect(requests).toBe(3);
});
