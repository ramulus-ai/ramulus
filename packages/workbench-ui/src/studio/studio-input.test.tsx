// @vitest-environment happy-dom
import type { ComputerTarget, StudioProject, StudioResult } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n.tsx";
import type { ShellApi } from "../shell/api.ts";
import { ShellContext } from "../shell/context.ts";
import { CaptureSetup } from "./CaptureSetup.tsx";
import { StudioEditor } from "./StudioEditor.tsx";

afterEach(cleanup);
const display = {
  kind: "display",
  label: "F5 screen",
  id: "display:4",
  displayId: 4,
  bounds: { x: -1600, y: 0, width: 1600, height: 1200 },
  pixelScale: 2,
  geometryEpoch: 1,
} as ComputerTarget;
const win = { ...display, kind: "window" as const, label: "F5 window", id: "window:7", pid: 8, windowId: 7 };
const i18n = createI18n("en");
function setup(target: ComputerTarget, inputs: Partial<StudioResult["capabilities"]>) {
  const start = vi.fn();
  const api = { host: { client: { computer: { listTargets: async () => [target] } } } } as unknown as ShellApi;
  render(
    <I18nProvider i18n={i18n}>
      <ShellContext.Provider value={api}>
        <CaptureSetup
          caps={{ recording: true, microphone: false, camera: false, systemAudio: false, region: true, ...inputs }}
          previous={undefined}
          busy={false}
          hasCamera={false}
          onCamera={vi.fn()}
          fps={60}
          setFps={vi.fn()}
          onStart={start}
        />
      </ShellContext.Provider>
    </I18nProvider>,
  );
  return start;
}
const cursor = () => screen.getByRole("switch", { name: "Separate cursor" });
const shortcuts = () => screen.getByRole("switch", { name: "Record shortcut hints" });
const record = () => {
  fireEvent.change(screen.getByRole("combobox", { name: /Countdown/ }), { target: { value: "0" } });
  fireEvent.click(screen.getByRole("button", { name: "Start recording" }));
};
it("resets cursor consent when the display changes to a crop and forwards only the confirmed area", async () => {
  const start = setup(display, { separateCursorTargets: ["display", "region"], shortcutHints: true });
  fireEvent.click(await screen.findByRole("radio", { name: /F5 screen/ }));
  expect(cursor().getAttribute("aria-checked")).toBe("false");
  expect(screen.queryByRole("switch", { name: "Record shortcut hints" })).toBeNull();
  fireEvent.click(cursor());
  expect(cursor().getAttribute("aria-checked")).toBe("true");
  fireEvent.click(screen.getByRole("switch", { name: "Selected area" }));
  expect(cursor().getAttribute("aria-checked")).toBe("false");
  fireEvent.click(cursor());
  record();
  await waitFor(() => expect(start).toHaveBeenCalledOnce());
  expect(start.mock.calls[0]?.[0]).toMatchObject({
    targetId: display.id,
    separateCursor: true,
    region: { x: 0.1, y: 0.1, width: 0.8, height: 0.8 },
  });
  expect(start.mock.calls[0]?.[0]).not.toHaveProperty("shortcutHints");
});
it("keeps the embedded pointer for a legacy display", async () => {
  const start = setup(display, { cursorEvents: true });
  fireEvent.click(await screen.findByRole("radio", { name: /F5 screen/ }));
  expect((cursor() as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByText(/only supports an embedded pointer/)).toBeTruthy();
  record();
  await waitFor(() => expect(start).toHaveBeenCalledOnce());
  expect(start.mock.calls[0]?.[0]).not.toHaveProperty("separateCursor");
});
it("requires separate explicit authorization for window shortcuts", async () => {
  const start = setup(win, { cursorEvents: true, shortcutHints: true });
  fireEvent.click(await screen.findByRole("radio", { name: /F5 window/ }));
  expect(shortcuts().getAttribute("aria-checked")).toBe("false");
  fireEvent.click(shortcuts());
  record();
  await waitFor(() => expect(start).toHaveBeenCalledOnce());
  expect(start.mock.calls[0]?.[0]).toMatchObject({ targetId: win.id, shortcutHints: true });
  expect(start.mock.calls[0]?.[0]).not.toHaveProperty("separateCursor");
});
const alt = { ...win, label: "Other app", id: "window:19", pid: 91, windowId: 19 };
async function resumeSetup() {
  const start = vi.fn();
  const listTargets = vi.fn(async () => [win, alt]);
  const api = { host: { client: { computer: { listTargets } } } } as unknown as ShellApi;
  const setup = (camera: boolean, allowed = true) => (
    <I18nProvider i18n={i18n}>
      <ShellContext.Provider value={api}>
        <CaptureSetup
          caps={{
            recording: true,
            region: true,
            microphone: false,
            camera: true,
            systemAudio: false,
            shortcutHints: allowed,
            separateCursorTargets: allowed ? ["window"] : [],
            applicationAudio: allowed,
          }}
          previous={{ targetId: win.id, fps: 60, microphone: false, systemAudio: false, camera }}
          busy={false}
          hasCamera={camera}
          onCamera={vi.fn()}
          fps={60}
          setFps={vi.fn()}
          onStart={start}
        />
      </ShellContext.Provider>
    </I18nProvider>
  );
  const view = render(setup(true));
  fireEvent.click(await screen.findByRole("button", { name: /F5 window/ }));
  fireEvent.click(screen.getByRole("radio", { name: /Other app/ }));
  fireEvent.click(shortcuts());
  fireEvent.click(cursor());
  const app = () => screen.getByRole("switch", { name: "Application audio" });
  fireEvent.click(app());
  return {
    start,
    listTargets,
    app,
    change: (camera: boolean, allowed = true) => view.rerender(setup(camera, allowed)),
  };
}

it("keeps the chosen window and cancels a resume countdown when the camera disconnects", async () => {
  const { change, start, listTargets } = await resumeSetup();
  fireEvent.click(screen.getByRole("button", { name: "Resume" }));
  change(false);
  await waitFor(() => expect(screen.queryByRole("button", { name: "Resume" })).toBeTruthy());
  expect(screen.getByRole("button", { name: /Other app/ })).toBeTruthy();
  expect(listTargets).toHaveBeenCalledOnce();
  expect(start).not.toHaveBeenCalled();
  fireEvent.change(screen.getByRole("combobox", { name: /Countdown/ }), { target: { value: "0" } });
  fireEvent.click(screen.getByRole("button", { name: "Resume" }));
  await waitFor(() => expect(start).toHaveBeenCalledOnce());
  expect(start.mock.calls[0]?.[0]).toMatchObject({
    targetId: alt.id,
    shortcutHints: true,
    separateCursor: true,
    applicationAudio: true,
    camera: false,
  });
});

it("ignores the result of a pending target check after losing the camera", async () => {
  const { change, start, listTargets } = await resumeSetup();
  let resolve!: (targets: (typeof win)[]) => void;
  const targets = new Promise<(typeof win)[]>((done) => {
    resolve = done;
  });
  listTargets.mockReturnValueOnce(targets);
  fireEvent.change(screen.getByRole("combobox", { name: /Countdown/ }), { target: { value: "0" } });
  fireEvent.click(screen.getByRole("button", { name: "Resume" }));
  await waitFor(() => expect(listTargets).toHaveBeenCalledTimes(2));
  change(false);
  resolve([win, alt]);
  await targets;
  expect(start).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Resume" }).hasAttribute("disabled")).toBe(false);
});

it("does not reactivate window input or audio after the Host revokes and restores capabilities", async () => {
  const { app, change } = await resumeSetup();
  change(true, false);
  change(true);
  for (const toggle of [app(), cursor(), shortcuts()]) expect(toggle.getAttribute("aria-checked")).toBe("false");
});

it("previews a verified action only on enabled clips and undoes the edit", async () => {
  const p: StudioProject = {
    id: "p",
    workspaceId: "w",
    title: "F5",
    updatedAt: 1,
    status: "ready",
    version: 1,
    markers: [],
    warnings: [],
    speech: [],
    timeline: { fps: 30, aspect: "source", clips: [{ id: "one", take: "t", startMs: 0, endMs: 1000, rate: 1 }] },
    takes: [
      {
        id: "t",
        screen: "a.mp4",
        width: 800,
        height: 600,
        durationMs: 1000,
        markers: [],
        hasAudio: false,
        shortcuts: [{ ms: 0, endMs: 800, action: "save" }],
      },
    ],
  };
  const api = {
    host: { client: { createFileStreamTicket: async () => ({ url: "blob:asset" }) } },
  } as unknown as ShellApi;
  const { container } = render(
    <I18nProvider i18n={i18n}>
      <ShellContext.Provider value={api}>
        <StudioEditor
          shortcutDisplay
          workspace="w"
          project={p}
          busy={false}
          picker={null}
          agentId={undefined}
          onRequest={vi.fn()}
        />
      </ShellContext.Provider>
    </I18nProvider>,
  );
  await waitFor(() => expect(container.querySelector("video")?.getAttribute("src")).toBe("blob:asset"));
  fireEvent.click(screen.getByRole("button", { name: "Clip properties" }));
  expect(container.querySelector("kbd")).toBeNull();
  fireEvent.click(screen.getByRole("switch", { name: "Show shortcuts in this clip" }));
  expect(container.querySelector("kbd")?.textContent).toBe("⌘S");
  fireEvent.click(screen.getByRole("button", { name: "Undo" }));
  expect(container.querySelector("kbd")).toBeNull();
});

it("binds a display crop without enabling either input track", async () => {
  const start = setup(display, { captureOperations: true });
  fireEvent.click(await screen.findByRole("radio", { name: /F5 screen/ }));
  fireEvent.click(screen.getByRole("switch", { name: "Selected area" }));
  record();
  await waitFor(() => expect(start).toHaveBeenCalledOnce());
  expect(start.mock.calls[0]?.[0]).toMatchObject({
    targetId: display.id,
    region: { x: 0.1, y: 0.1, width: 0.8, height: 0.8 },
    inputSource: { displayId: 4, geometryEpoch: 1, pixelScale: 2, ...display.bounds },
  });
  expect(start.mock.calls[0]?.[0]).not.toHaveProperty("separateCursor");
  expect(start.mock.calls[0]?.[0]).not.toHaveProperty("shortcutHints");
});
