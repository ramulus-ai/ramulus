// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { type DeviceBaseline, DeviceReview } from "./DeviceReview.tsx";
import { cropPixels, entireScreen, regionBetween } from "./device-crop.ts";
import { sendVisualContextToAgent } from "./visual-context.ts";

vi.mock("../shell/context.ts", () => ({ useShell: () => ({}) }));
vi.mock("../i18n.tsx", () => ({ useT: () => (key: string) => key, useLocale: () => "en" }));
vi.mock("./visual-context.ts", () => ({ sendVisualContextToAgent: vi.fn(async () => ({ deliveredTo: "draft" })) }));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it("maps reversed cropped corners to bounded device pixels", () => {
  const region = regionBetween({ x: 1.2, y: 0.75 }, { x: 0.25, y: -1 });
  expect(cropPixels(region, 1080, 2400)).toEqual({ x: 270, y: 0, width: 810, height: 1800 });
  expect(cropPixels(entireScreen, 2400, 1080)).toEqual({ x: 0, y: 0, width: 2400, height: 1080 });
});
function setup(previous: DeviceBaseline | null = null) {
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:review");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const logs = vi.fn(async () => ({ text: Array.from({ length: 30 }, (_, i) => `line-${i}`).join("\n") }));
  const close = vi.fn();
  const devices = { list: vi.fn(), perform: vi.fn(), screen: vi.fn(), logs, result: vi.fn() };
  const { unmount } = render(
    <DeviceReview
      capture={{ blob: new Blob(), width: 800, height: 1200 }}
      previous={previous}
      device={{
        id: "android:1:emulator-5554",
        kind: "android",
        name: "Phone",
        detail: "emulator-5554",
        state: "ready",
      }}
      devices={devices}
      paneId="p1"
      workspace="w"
      close={close}
    />,
  );
  const image = screen.getByAltText("Phone");
  Object.defineProperties(image, { naturalWidth: { value: 800 }, naturalHeight: { value: 1200 } });
  fireEvent.load(image);
  return { logs, close, unmount, devices };
}
it("keeps logs optional and clears their preview when deselected", async () => {
  const { logs, close, unmount } = setup();
  expect(logs).not.toHaveBeenCalled();
  const toggle = screen.getByRole("switch", { name: "mobileTools.includeLogs" });
  fireEvent.click(toggle);
  await waitFor(() => expect(document.querySelector("pre")?.textContent).toContain("line-29"));
  expect(document.querySelector("pre")?.textContent).not.toContain("line-9\n");
  fireEvent.click(toggle);
  expect(document.querySelector("pre")).toBeNull();
  fireEvent.click(screen.getByText("common.cancel"));
  expect(close).toHaveBeenCalledOnce();
  expect(sendVisualContextToAgent).not.toHaveBeenCalled();
  unmount();
  expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:review");
});
it("sends only the explicit crop to a draft with no diagnostics by default", async () => {
  const { devices, close } = setup();
  const drawImage = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    drawImage,
  } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/png;base64,AAAA");
  const button = screen.getByRole("button", { name: "mobileTools.crop" });
  fireEvent.keyDown(button, { key: "ArrowLeft", shiftKey: true });
  fireEvent.click(screen.getByText("mobileTools.toDraft"));
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(drawImage.mock.calls[0]?.slice(1, 5)).toEqual([0, 0, 776, 1200]);
  expect(sendVisualContextToAgent).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ title: "mobileTools.reviewPrompt", notes: "", imageWidth: 776, imageHeight: 1200 }),
    { workspaceId: "w", paneId: "p1" },
  );
  expect(devices.logs).not.toHaveBeenCalled();
  expect(devices.perform).not.toHaveBeenCalled();
});

it("compares the pinned region while preserving a different draft selection on return", () => {
  setup({ portrait: true, image: "before", region: { x: 0.25, y: 0.25, width: 0.5, height: 0.5 } });
  const drawImage = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    drawImage,
  } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/jpeg;base64,AAAA");
  fireEvent.click(screen.getByText("mobileTools.fullImage"));
  fireEvent.click(screen.getByText("mobileTools.compare"));
  expect(drawImage.mock.calls[0]?.slice(1, 5)).toEqual([200, 300, 400, 600]);
  expect(screen.getByText("400 × 600")).toBeTruthy();
  fireEvent.click(screen.getByText("mobileTools.crop"));
  expect(screen.getByText("800 × 1200")).toBeTruthy();
});

it("keeps the selection open when the browser cannot encode a comparison image", () => {
  const { close } = setup();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  fireEvent.click(screen.getByText("mobileTools.baseline"));
  expect(screen.getByRole("alert").textContent).toBe("mobileTools.failed");
  expect(close).not.toHaveBeenCalled();
  expect(sendVisualContextToAgent).not.toHaveBeenCalled();
});
