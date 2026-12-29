// @vitest-environment happy-dom
import {
  type StudioEffect,
  type StudioProject,
  type StudioRequest,
  type StudioResult,
  StudioTimeline,
  studioEffectSpans,
  studioFrameAt,
  studioPictureTimeline,
} from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { I18nProvider } from "../i18n.tsx";
import type { ShellApi } from "../shell/api.ts";
import { ShellContext } from "../shell/context.ts";
import { StudioEditor } from "./StudioEditor.tsx";
import { useScreenPaint } from "./use-screen-paint.ts";

const clip = { id: "c", take: "t", startMs: 0, endMs: 6000, rate: 1 };
const cover: StudioEffect = {
  kind: "cover",
  origin: "manual",
  extent: "range",
  id: "m",
  x: 0.25,
  y: 0.25,
  width: 0.25,
  height: 0.25,
  parts: [{ clipId: "c", fromMs: 2000, toMs: 4000 }],
};
const zoom: StudioEffect = {
  kind: "zoom",
  origin: "manual",
  id: "z",
  x: 0.25,
  y: 0.25,
  scale: 2,
  style: "loupe",
  parts: [{ clipId: "c", fromMs: 1000, toMs: 4000 }],
};
const fixture: StudioProject = {
  id: "p",
  workspaceId: "w",
  title: "Garden",
  updatedAt: 1,
  version: 4,
  status: "ready",
  speech: [],
  markers: [],
  warnings: [],
  timeline: { fps: 30, aspect: "16:9", clips: [clip] },
  takes: [{ id: "t", screen: "sample.mp4", hasAudio: false, durationMs: 6500, width: 1280, height: 720, markers: [] }],
};
const pointer = { pointerId: 4, isPrimary: true, button: 0 };
const button = (name: string) => screen.getByRole("button", { name });
const click = (name: string) => fireEvent.click(button(name));
const number = (name: string, value: string) => {
  const input = screen.getByRole("spinbutton", { name });
  fireEvent.change(input, { target: { value } });
  fireEvent.keyDown(input, { key: "Enter" });
};
function mount(
  effects?: StudioEffect[],
  language: "en" | "zh-CN" = "en",
  pictures = false,
  recorded = false,
  base = fixture,
) {
  const request = vi.fn(async (_req: StudioRequest) => {});
  const confirm = vi.fn(async (_input: { body: string }) => false);
  const client = {
    readFilePreview: vi.fn(async () => new Blob()),
    createFileStreamTicket: vi.fn(async () => ({ url: "blob:sample" })),
    studio: vi.fn(async (): Promise<Pick<StudioResult, "projects" | "pictureWindows">> => ({ projects: [fixture] })),
  };
  const source = recorded
    ? { ...base, takes: [{ ...base.takes[0]!, events: "cursor.jsonl", cursorEmbedded: false }] }
    : base;
  const project = effects
    ? { ...source, timeline: { ...source.timeline, schemaVersion: 2 as const, effects } }
    : source;
  const api = { host: { client }, overlays: { confirm } } as unknown as ShellApi;
  const { container } = render(
    <I18nProvider i18n={createI18n(language)}>
      <ShellContext.Provider value={api}>
        <div className="vs-studio">
          <StudioEditor
            project={project}
            timelineV2
            pictureWindows={pictures}
            workspace="w"
            onRequest={request}
            busy={false}
            picker={null}
            agentId={undefined}
          />
        </div>
      </ShellContext.Provider>
    </I18nProvider>,
  );
  const get = (selector: string) => container.querySelector<HTMLElement>(selector)!;
  const all = (selector: string) => Array.from(container.querySelectorAll<HTMLElement>(selector));
  const ruler = get(".vse-surface");
  const seek = (ms: number) => fireEvent.change(get(".vse-scrubber"), { target: { value: String(ms) } });
  const at = () => get(".vse-transport time").textContent;
  const save = () => {
    click("Save");
    const input = request.mock.calls.at(-1)?.[0];
    if (input?.action !== "save") throw Error("Save missing");
    return StudioTimeline.parse(input.timeline);
  };
  vi.spyOn(ruler, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 600, 100));
  vi.spyOn(get(".vse-source"), "getBoundingClientRect").mockReturnValue(new DOMRect(40, 20, 400, 200));
  Object.defineProperty(ruler, "setPointerCapture", { value: vi.fn() });
  return { container, get, all, seek, at, save, ruler, confirm, request, client };
}
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("carries one ripple across the camera switches and keeps the lens covered over a masked press", async () => {
  const camera = { layout: "split" as const, size: 0.2, x: 1, y: 1 };
  const switched = { ...clip, cameraCues: [{ id: "swap", fromMs: 1000, toMs: 1100, camera }] };
  const { client, get, all, seek } = mount(
    [
      { ...zoom, parts: [{ clipId: clip.id, fromMs: 0, toMs: 4000 }] },
      { ...cover, parts: [{ clipId: clip.id, fromMs: 1001, toMs: 1070 }] },
    ],
    "en",
    true,
    true,
    {
      ...fixture,
      takes: [{ ...fixture.takes[0]!, camera: "face.mp4" }],
      timeline: { ...fixture.timeline, clips: [switched], clickEffect: "ripple" },
    },
  );
  const events = [
    { ms: 990, kind: "down" },
    { ms: 1010, kind: "up" },
    { ms: 1050, kind: "down" },
  ];
  client.readFilePreview.mockResolvedValue(
    new Blob([events.map((e) => JSON.stringify({ ...e, x: 0.3, y: 0.3 })).join("\n")]),
  );
  client.studio.mockResolvedValue({
    projects: [],
    pictureWindows: [1001, 1070].map((ms) => ({ ms, before: ms, after: ms })),
  });
  await waitFor(() => expect(get(".vse-mask.cover")).toBeNull());
  seek(980);
  expect(all(".vse-pointer-track > circle")).toHaveLength(0);
  seek(1000);
  expect(get(".vse-camera").style.width).toBe("34%");
  expect(all(".vse-pointer-track > circle")).toHaveLength(2);
  const mask = get(".vse-lens .vse-pointer-track > path:last-child");
  expect(mask.getAttribute("fill")).toBe("black");
  expect(mask.getAttribute("d")).toBe("M319 179H641V361H319Z");
  seek(1100);
  expect(get(".vse-camera").style.width).not.toBe("34%");
  expect(get(".vse-lens .vse-pointer-track > path")).toBeNull();
  expect(all(".vse-pointer-track > circle")).toHaveLength(2);
  expect(Number(get(".vse-lens circle").getAttribute("opacity"))).toBeCloseTo(0.90625);
  seek(1400);
  expect(all(".vse-pointer-track > circle")).toHaveLength(0);
  expect(client.readFilePreview).toHaveBeenCalledOnce();
});

it("adds two independent zooms to one clip, keeps 4100 ms and edits only the second focus and endpoint", async () => {
  const { get, ruler, all, at, save, client } = mount();
  expect(get(".vse-lane-zoom .vse-lane-hint").textContent).toBe("Click to add a zoom");
  expect(get(".vse-lane-mask .vse-lane-hint").textContent).toBe("Drag to select a mask range");
  click("Add zoom");
  expect(all(".vse-lane-zoom .vse-lane-hint")).toHaveLength(0);
  number("Scale", "2");
  fireEvent.pointerDown(get("[data-effect-lane=zoom]"), { ...pointer, clientX: 410 });
  fireEvent.pointerUp(ruler, pointer);
  number("Scale", "2");
  expect(at()).toBe("00:04.10");
  fireEvent.click(get(".vse-hit"), { clientX: 340, clientY: 120, detail: 1 });
  click("End");
  number("Y", "0.65");
  fireEvent.click(within(screen.getByRole("group", { name: "Zoom style" })).getByRole("button", { name: "Instant" }));
  const snapshot = save();
  expect(snapshot.clips).toEqual([clip]);
  expect(snapshot.effects).toMatchObject([
    { kind: "zoom", scale: 2, x: 0.5, y: 0.5, parts: [{ fromMs: 0, toMs: 1800 }] },
    { kind: "zoom", scale: 2, x: 0.75, y: 0.5, toY: 0.65, style: "instant", parts: [{ fromMs: 3650, toMs: 5900 }] },
  ]);
  expect(all(".vse-track[data-effect]")).toHaveLength(2);
  fireEvent.click(get(".vse-tools [aria-label='Add zoom']"));
  expect(all(".vse-track[data-effect]")).toHaveLength(2);
  expect(at()).toBe("00:04.10");
  expect(fixture.timeline).toEqual({ fps: 30, aspect: "16:9", clips: [clip] });
  await waitFor(() => expect(client.createFileStreamTicket).toHaveBeenCalledTimes(1));
});

it("rounds the playhead readout without quantizing the decoder clock", async () => {
  const { get, ruler } = mount();
  const video = get(".vse-source video") as HTMLVideoElement;
  await waitFor(() => expect(video.src).toContain("sample"));
  expect(screen.queryByRole("spinbutton", { name: "Playhead (ms)" })).toBeNull();
  const trigger = screen.getByRole("button", { name: /Jump to time/ });
  fireEvent.click(trigger);
  const field = screen.getByRole("spinbutton", { name: "Playhead (ms)" }) as HTMLInputElement;
  expect(document.activeElement).toBe(field);
  fireEvent.keyDown(ruler, { key: "ArrowRight" });
  expect(field.value).toBe("33");
  expect(video.currentTime).toBeCloseTo(1 / 30, 7);
  fireEvent.keyDown(ruler, { key: "ArrowRight" });
  expect(field.value).toBe("67");
  expect(video.currentTime).toBeCloseTo(2 / 30, 7);
  number("Playhead (ms)", "3120.00011");
  expect(document.activeElement).toBe(trigger);
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(trigger);
  const next = screen.getByRole("spinbutton", { name: "Playhead (ms)" }) as HTMLInputElement;
  expect(next.value).toBe("3120");
  fireEvent.change(next, { target: { value: "1200" } });
  fireEvent.keyDown(next, { key: "Escape" });
  expect(trigger.textContent).toBe("00:03.12");
  expect(document.activeElement).toBe(trigger);
});

it("reports timing conflicts, snaps a multi-move drag once and restores selection on keyboard undo and redo", () => {
  const { get, ruler, all, save } = mount();
  click("Add zoom");
  fireEvent.click(get(".vse-current-time button"));
  number("Playhead (ms)", "4100");
  fireEvent.click(get(".vse-tools [aria-label='Add zoom']"));
  number("In (ms)", "1350");
  expect(screen.getByRole("alert").textContent).toMatch(/overlap.*1,800/);
  const move = get(".vse-lane-zoom [aria-pressed=true] [data-part=move]");
  fireEvent.pointerDown(move, { ...pointer, clientX: 410 });
  fireEvent.pointerMove(ruler, { ...pointer, clientX: 300 });
  fireEvent.pointerMove(ruler, { ...pointer, clientX: 80 });
  fireEvent.pointerUp(ruler, pointer);
  const moved = save().effects![1]!;
  expect(moved.parts).toEqual([{ clipId: "c", fromMs: 1800, toMs: 4050 }]);
  fireEvent.keyDown(ruler, { key: "z", metaKey: true });
  expect(save().effects![1]!.parts[0]?.fromMs).toBe(3650);
  fireEvent.keyDown(ruler, { key: "z", ctrlKey: true, shiftKey: true });
  expect(save().effects![1]).toEqual(moved);
  fireEvent.keyDown(ruler, { key: "ArrowUp" });
  fireEvent.keyDown(ruler, { key: "Delete", isComposing: true });
  expect(all(".vse-track[data-effect]")).toHaveLength(2);
  fireEvent.keyDown(ruler, { key: "Delete" });
  expect(save().effects).toEqual([moved]);
  click("Undo");
  expect(all(".vse-track[data-effect]")[0]?.getAttribute("aria-pressed")).toBe("true");
});

it("keeps each trim slider and precise field in sync without repeating its label", () => {
  const { request } = mount([]);
  click("Clip properties");
  const label = "In (ms)";
  const field = () => screen.getByRole("spinbutton", { name: label }) as HTMLInputElement;
  const slider = () => screen.getByRole("slider", { name: label }) as HTMLInputElement;
  expect(screen.getAllByText(label)).toHaveLength(1);
  expect(field().closest(".vse-slider")?.contains(slider())).toBe(true);
  fireEvent.change(slider(), { target: { value: "310" } });
  expect(field().value).toBe("310");
  number(label, "762");
  expect(slider().value).toBe("762");
  expect(field().value).toBe("762");
  expect(request).not.toHaveBeenCalled();
});

it("distinguishes rejoining a cut from restoring source frames after trimming", () => {
  const { seek, all, confirm } = mount([cover]);
  const notice = createI18n("en").t("studio.effect.reviewAdded");
  seek(2500);
  click("Split");
  expect(all(".vse-lane-clip button")).toHaveLength(2);
  click("Undo");
  expect(all(".vse-lane-clip button")).toHaveLength(1);
  expect(screen.queryByText(notice)).toBeNull();
  click("Redo");
  click("Undo");
  expect(screen.queryByText(notice)).toBeNull();
  expect(confirm).not.toHaveBeenCalled();
  click("Clip properties");
  number("Out (ms)", "4600");
  click("Undo");
  expect(screen.getByText(notice)).toBeTruthy();
  number("Out (ms)", "6300");
  expect(screen.getByText(notice)).toBeTruthy();
});

it("keeps effects continuous through a split and retimes the right portion of the selected instance", () => {
  const { seek, save, get } = mount([zoom, cover]);
  seek(2500);
  click("Split");
  const cut = save();
  expect(cut.clips).toHaveLength(2);
  expect(cut.effects?.map((e) => e.parts.length)).toEqual([2, 2]);
  expect(get(".vse-mask.cover")).toBeTruthy();
  click("Clip properties");
  click("2×");
  const updated = save();
  expect(studioEffectSpans(updated)[0]).toMatchObject({ startMs: 1000, endMs: 3250 });
  expect(studioFrameAt(updated, 2750)?.ms).toBe(3000);
  click("Duplicate");
  const doubled = save();
  expect(doubled.clips).toHaveLength(3);
  expect(new Set(doubled.effects?.map((e) => e.id)).size).toBe(4);
  click("Move clip earlier");
  expect(save().clips[1]?.id).toBe(doubled.clips[2]?.id);
});

it("selects a time range, draws in source coordinates and protects exactly output frames 60–119", async () => {
  const { get, ruler, save, seek, at, client } = mount(undefined, "en", true);
  const exact = { projects: [], pictureWindows: [2000, 4000].map((ms) => ({ ms, before: ms, after: ms })) };
  client.studio.mockResolvedValueOnce(exact);
  fireEvent.pointerDown(get("[data-effect-lane=mask]"), { ...pointer, clientX: 200 });
  fireEvent.pointerMove(ruler, { ...pointer, clientX: 400 });
  fireEvent.pointerUp(ruler, pointer);
  expect(at()).toBe("00:02.00");
  const canvas = get(".vse-box-editor");
  Object.defineProperty(canvas, "setPointerCapture", { value: vi.fn() });
  fireEvent.pointerDown(canvas, { ...pointer, clientX: 140, clientY: 70 });
  fireEvent.pointerMove(canvas, { ...pointer, clientX: 240, clientY: 120 });
  fireEvent.pointerUp(canvas, pointer);
  expect(save().effects).toMatchObject([{ ...cover, id: expect.any(String) }]);
  expect(get(".vse-source video").style.visibility).toBe("hidden");
  // Until the source timestamps arrive, even the preceding frame is protected.
  seek(1000);
  expect(get(".vse-mask.cover")).toBeTruthy();
  await waitFor(() => expect(get(".vse-mask.cover")).toBeNull());
  expect(client.studio).toHaveBeenCalledWith(
    "w",
    expect.objectContaining({ action: "pictureWindows", points: [2000, 4000] }),
    expect.any(AbortSignal),
  );
  for (const n of [59, 60, 119, 120]) {
    seek((n * 1000) / 30);
    expect(!!get(".vse-mask.cover")).toBe(n >= 60 && n < 120);
  }
  expect(get(".vse-source video").style.visibility).toBe("hidden");
});

it("keeps the baseline on lost capture, Escape, rejected moves and undo until protection is explicitly reduced", async () => {
  const { get, save, confirm, request } = mount([cover]);
  fireEvent.click(get(".vse-track[data-effect=m]"));
  const canvas = get(".vse-box-editor");
  Object.defineProperty(canvas, "setPointerCapture", { value: vi.fn() });
  for (const cancel of ["lost", "escape", "pointer", "reject"]) {
    fireEvent.pointerDown(canvas, { ...pointer, clientX: 190, clientY: 95 });
    fireEvent.pointerMove(canvas, { ...pointer, clientX: 270, clientY: 95 });
    expect(get(".vse-box").dataset.cover).toBe("true");
    expect(get(".vse-mask.cover").style.left).toBe("25%");
    if (cancel === "lost") fireEvent.lostPointerCapture(canvas, pointer);
    if (cancel === "escape") fireEvent.keyDown(canvas, { key: "Escape" });
    if (cancel === "pointer") fireEvent.pointerCancel(canvas, pointer);
    fireEvent.pointerUp(canvas, pointer);
  }
  await waitFor(() => expect(get(".vse-box")).toBeTruthy());
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(confirm.mock.calls[0]?.[0].body).toMatch(/Clip 1.*00:02.00.*00:04.00/);
  expect(get(".vse-mask.cover").style.left).toBe("25%");
  expect(request).not.toHaveBeenCalled();
  confirm.mockResolvedValue(true);
  await act(async () => {
    number("Width", "0.15");
  });
  expect(save().effects?.[0]).toMatchObject({ id: "m", width: 0.15 });
  click("Undo");
  expect(get(".vse-mask.cover").style.width).toBe("25%");
  confirm.mockResolvedValue(false);
  await act(async () => {
    click("Redo");
  });
  expect(get(".vse-mask.cover").style.width).toBe("25%");
  expect(confirm).toHaveBeenCalledTimes(3);
});

it("keeps overlapping masks in distinct rows, provides all grips and jumps from delivery review", () => {
  const { get, all, save } = mount();
  click("Masks and highlights");
  click("Cover area");
  expect(all("[data-grip]")).toHaveLength(8);
  click("Highlight");
  expect(all(".vse-lane-mask .vse-effect-row")).toHaveLength(2);
  expect(all(".vse-mask").at(-1)?.classList.contains("cover")).toBe(true);
  click("Export settings");
  fireEvent.click(within(get(".vse-effect-list")).getByRole("button", { name: /Cover area/ }));
  expect(get("[data-kind=cover]").getAttribute("aria-pressed")).toBe("true");
  expect(save().effects?.[0]).toMatchObject({ extent: "clip", parts: [{ fromMs: 0, toMs: 6000 }] });
});

it("reserves disabled zooms, obeys locks, ignores shortcuts in inputs and never creates an end-point effect", () => {
  const { get, all, seek, save, at } = mount([zoom]);
  fireEvent.click(get(".vse-track[data-effect=z]"));
  fireEvent.click(screen.getByRole("switch", { name: "Enabled" }));
  expect(save().effects?.[0]).toMatchObject({ id: "z", enabled: false });
  fireEvent.click(
    get(".vse-content [aria-label=Lock]") ?? within(get(".vse-content")).getByRole("button", { name: "Lock" }),
  );
  expect(get("[data-effect=z]").getAttribute("aria-label")).toContain("Locked");
  seek(2500);
  fireEvent.click(get(".vse-tools [aria-label='Add zoom']"));
  expect(all("[data-effect]")).toHaveLength(1);
  click("Split");
  expect(screen.getByRole("alert").textContent).toContain("Unlock");
  seek(6000);
  fireEvent.click(get(".vse-tools [aria-label='Add zoom']"));
  expect(screen.getByRole("alert").textContent).toContain("inside a clip");
  fireEvent.click(get(".vse-current-time button"));
  fireEvent.keyDown(screen.getByRole("spinbutton", { name: "Playhead (ms)" }), { key: "ArrowLeft" });
  expect(at()).toBe("00:06.00");
});

it("keeps protected source frames hidden on drawing failures and only retries from the current revision", async () => {
  const { get, seek } = mount([zoom, cover]);
  const video = get(".vse-source video") as HTMLVideoElement;
  await waitFor(() => expect(video.src).toContain("sample"));
  const paint = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  Object.defineProperties(video, {
    readyState: { value: 2 },
    seeking: { value: false },
    videoWidth: { value: 1280 },
    videoHeight: { value: 720 },
  });
  seek(2500);
  fireEvent.seeked(video);
  expect(paint).toHaveBeenCalled();
  expect(screen.getByRole("alert").textContent).toContain("protected frame");
  expect(video.style.visibility).toBe("hidden");
  expect(get(".vse-protected").style.visibility).toBe("hidden");
  expect(get(".vse-lens canvas").style.visibility).toBe("hidden");
  const context = { drawImage: vi.fn(), fillRect: vi.fn(), clearRect: vi.fn() };
  paint.mockReturnValue(context as unknown as CanvasRenderingContext2D);
  click("Retry");
  expect(get(".vse-protected").style.visibility).toBe("visible");
  expect(context.fillRect).toHaveBeenCalled();
  seek(100);
  expect(get(".vse-protected").style.visibility).toBe("hidden");
  video.currentTime = 2.5;
  fireEvent.seeked(video);
  expect(get(".vse-protected").style.visibility).toBe("hidden");
});

it("localizes the tools and precise controls in Simplified Chinese", () => {
  mount([], "zh-CN");
  click("添加运镜");
  expect(screen.getByRole("spinbutton", { name: "时长（毫秒）" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "下一个效果" })).toBeTruthy();
});

it("extends coverage over a held picture, stays safe on failure and never queries per seek", async () => {
  const { get, seek, client } = mount([{ ...cover, parts: [{ clipId: "c", fromMs: 304, toMs: 308 }] }], "en", true);
  client.studio.mockRejectedValueOnce(new Error("offline"));
  seek(150);
  await screen.findByText(/Frame timing is unavailable/);
  expect(get(".vse-mask.cover")).toBeTruthy();
  const response = { projects: [], pictureWindows: [304, 308].map((ms) => ({ ms, before: 100, after: 800 })) };
  client.studio.mockResolvedValueOnce(response);
  click("Retry");
  await waitFor(() => expect(screen.queryByText(/Frame timing is unavailable/)).toBeNull());
  seek(50);
  await waitFor(() => expect(get(".vse-mask.cover")).toBeNull());
  for (const time of [150, 250, 650]) {
    seek(time);
    expect(get(".vse-mask.cover")).toBeTruthy();
  }
  seek(900);
  expect(get(".vse-mask.cover")).toBeNull();
  expect(client.studio).toHaveBeenCalledTimes(2);
});

it("repaints an already presented VFR picture across pure cuts without waiting for another decoder callback", () => {
  const windows = [304, 308].map((ms) => ({ ms, before: 100, after: 800 }));
  const timeline = studioPictureTimeline(
    {
      ...fixture.timeline,
      schemaVersion: 2,
      clips: [
        { ...clip, endMs: 200 },
        { ...clip, id: "middle", startMs: 200, endMs: 400 },
        { ...clip, id: "last", startMs: 400 },
      ],
      effects: [{ ...cover, parts: [{ clipId: "middle", fromMs: 304, toMs: 308 }] }],
    },
    clip.take,
    windows,
  );
  const context = { drawImage: vi.fn(), fillRect: vi.fn() };
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context as unknown as CanvasRenderingContext2D);
  const video = { current: document.createElement("video") };
  let callback: VideoFrameRequestCallback | undefined;
  Object.defineProperties(video.current, {
    readyState: { value: 2 },
    seeking: { value: false },
    videoWidth: { value: 1280 },
    videoHeight: { value: 720 },
    requestVideoFrameCallback: {
      value: (next: VideoFrameRequestCallback) => {
        callback = next;
        return 1;
      },
    },
    cancelVideoFrameCallback: { value: vi.fn() },
  });
  function Playback({ at, verified }: { at: number; verified: boolean }) {
    const current = studioFrameAt(timeline, at)!.clip;
    const { screen } = useScreenPaint({
      video,
      timeline,
      pictureWindows: verified ? windows : undefined,
      clip: current,
      current,
      take: fixture.takes[0]!,
      url: "blob:held",
      frame: at,
      outputStart: current.startMs,
      playing: true,
      loupe: undefined,
    });
    return <canvas ref={screen} />;
  }
  video.current.currentTime = 0.15;
  const view = render(<Playback at={150} verified />);
  const canvas = view.container.querySelector("canvas")!;
  act(() => callback?.(0, { mediaTime: 0.1 } as VideoFrameCallbackMetadata));
  expect(canvas.style.visibility).toBe("visible");
  for (const ms of [250, 475]) {
    context.fillRect.mockClear();
    video.current.currentTime = ms / 1000;
    view.rerender(<Playback at={ms} verified />);
    expect(canvas.style.visibility).toBe("visible");
    expect(context.fillRect).toHaveBeenCalled();
  }
  video.current.currentTime = 0.275;
  view.rerender(<Playback at={275} verified={false} />);
  expect(canvas.style.visibility).toBe("hidden");
  video.current.currentTime = 0.85;
  view.rerender(<Playback at={850} verified />);
  expect(canvas.style.visibility).toBe("hidden");
});

async function mountProtectedVideo(pictures = false) {
  let callback: VideoFrameRequestCallback | undefined;
  Object.defineProperties(HTMLVideoElement.prototype, {
    requestVideoFrameCallback: {
      configurable: true,
      value: (next: VideoFrameRequestCallback) => {
        callback = next;
        return 42;
      },
    },
    cancelVideoFrameCallback: { configurable: true, value: vi.fn() },
  });
  onTestFinished(() => {
    Reflect.deleteProperty(HTMLVideoElement.prototype, "requestVideoFrameCallback");
    Reflect.deleteProperty(HTMLVideoElement.prototype, "cancelVideoFrameCallback");
  });
  const editor = mount([cover], "en", pictures);
  const { get } = editor;
  const video = get(".vse-source video") as HTMLVideoElement;
  await waitFor(() => expect(callback).toBeDefined());
  Object.defineProperties(video, {
    readyState: { value: 2 },
    seeking: { value: false },
    videoWidth: { value: 1280 },
    videoHeight: { value: 720 },
  });
  const context = { drawImage: vi.fn(), fillRect: vi.fn() };
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context as unknown as CanvasRenderingContext2D);
  const present = (mediaTime: number) => act(() => callback?.(0, { mediaTime } as VideoFrameCallbackMetadata));
  return { ...editor, video, context, present };
}

it("waits for a verified picture at a precise in point between presentations", async () => {
  const { get, client, video, present, seek } = await mountProtectedVideo(true);
  const points = [250, 2000, 4000];
  client.studio.mockResolvedValue({
    projects: [],
    pictureWindows: points.map((ms) =>
      ms === 250 ? { ms, before: 700 / 3, after: 800 / 3 } : { ms, before: ms, after: ms },
    ),
  });
  click("Clip properties");
  number("In (ms)", "250");
  const canvas = get(".vse-protected");
  expect(video.currentTime).toBe(0.25);
  present(0.233333);
  expect(canvas.style.visibility).toBe("hidden");
  await waitFor(() => expect(canvas.style.visibility).toBe("visible"));
  expect(client.studio).toHaveBeenCalledWith(
    "w",
    expect.objectContaining({ action: "pictureWindows", points }),
    expect.any(AbortSignal),
  );
  const count = client.studio.mock.calls.length;
  seek(2500);
  present(0.233333);
  expect(canvas.style.visibility).toBe("hidden");
  expect(video.style.visibility).toBe("hidden");
  present(2.75);
  expect(canvas.style.visibility).toBe("visible");
  expect(get(".vse-mask.cover")).toBeTruthy();
  expect(client.studio.mock.calls).toHaveLength(count);
});

it("rejects stale presentation callbacks and invalidates the safe canvas immediately when a draft adds protection", async () => {
  const { get, video, context, present, seek } = await mountProtectedVideo();
  seek(2500);
  present(2.5);
  const canvas = get(".vse-protected");
  expect(canvas.style.visibility).toBe("visible");
  expect(context.fillRect).toHaveBeenCalledTimes(1);
  seek(5000);
  fireEvent.seeked(video);
  present(2.5);
  expect(canvas.style.visibility).toBe("hidden");
  expect(video.style.visibility).toBe("hidden");
  present(5);
  expect(canvas.style.visibility).toBe("visible");
  click("Masks and highlights");
  context.fillRect.mockImplementation(() => {
    throw Error("paint failed");
  });
  click("Cover area");
  expect(canvas.style.visibility).toBe("hidden");
  expect(video.style.visibility).toBe("hidden");
});

it("cancels pending additions before the first move and restores the prior selection after interruption", () => {
  const { get, ruler, all, at, request } = mount([zoom, cover]);
  fireEvent.click(get("[data-effect=m]"));
  const cancel = () => {
    fireEvent.keyDown(ruler, { key: "Escape" });
    fireEvent.pointerUp(ruler, pointer);
    expect(at()).toBe("00:02.00");
    expect(get("[data-effect=m]").getAttribute("aria-pressed")).toBe("true");
    expect(all(".vse-track[data-effect]")).toHaveLength(2);
  };
  fireEvent.pointerDown(get("[data-effect-lane=zoom]"), { ...pointer, clientX: 500 });
  cancel();
  fireEvent.pointerDown(get("[data-effect=z]"), { ...pointer, clientX: 300 });
  fireEvent.pointerMove(ruler, { ...pointer, clientX: 400 });
  cancel();
  expect(request).not.toHaveBeenCalled();
});

it("saves a released slider exactly once and drops cancelled slider edits and save shortcuts during a drag", () => {
  const { ruler, request, save } = mount();
  click("Add zoom");
  const scale = screen.getByRole("slider", { name: "Scale" });
  const change = (value: string) => fireEvent.change(scale, { target: { value } });
  fireEvent.pointerDown(scale, pointer);
  change("3");
  change("2.5");
  fireEvent.keyDown(ruler, { key: "s", ctrlKey: true });
  expect(request).not.toHaveBeenCalled();
  fireEvent.pointerCancel(scale, pointer);
  expect(save().effects?.[0]).toMatchObject({ scale: 1.5 });
  fireEvent.pointerDown(scale, pointer);
  change("2");
  change("3");
  fireEvent.pointerUp(scale, pointer);
  expect(save().effects?.[0]).toMatchObject({ scale: 3 });
  click("Undo");
  expect(save().effects?.[0]).toMatchObject({ scale: 1.5 });
});

it("applies the draft guard to JSON and history restores while retaining rejected edits and the original cover", async () => {
  const { get, confirm, seek, request } = mount([cover]);
  seek(2500);
  click("Version history & JSON");
  fireEvent.click(get(".vse-content summary"));
  const input = get("textarea");
  fireEvent.change(input, { target: { value: JSON.stringify(fixture.timeline) } });
  await act(async () => {
    click("Confirm");
  });
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(get(".vse-mask.cover")).toBeTruthy();
  expect((input as HTMLTextAreaElement).value).toBe(JSON.stringify(fixture.timeline));
  await act(async () => {
    click("Load version");
  });
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(get(".vse-mask.cover")).toBeTruthy();
  expect(request).not.toHaveBeenCalled();
});

it("keeps the covered right half on screen when an unsplit history restore is declined", async () => {
  const { get, confirm, seek, request } = mount([{ ...cover, parts: [{ clipId: "c", fromMs: 3200, toMs: 4000 }] }]);
  seek(3000);
  click("Split");
  seek(3500);
  expect(get(".vse-mask.cover")).toBeTruthy();
  click("Version history & JSON");
  await act(async () => {
    click("Load version");
  });
  expect(confirm).toHaveBeenCalledOnce();
  expect(get(".vse-mask.cover")).toBeTruthy();
  expect(request).not.toHaveBeenCalled();
});

it("allows a second box inside a cover and cycles on a tap without moving either box", () => {
  const { get, save, confirm } = mount([cover]);
  fireEvent.click(get("[data-effect=m]"));
  click("Draw another box");
  const canvas = get(".vse-box-editor");
  Object.defineProperty(canvas, "setPointerCapture", { value: vi.fn() });
  const tap = { ...pointer, clientX: 160, clientY: 80 };
  fireEvent.pointerDown(canvas, tap);
  fireEvent.pointerMove(canvas, { ...pointer, clientX: 200, clientY: 100 });
  fireEvent.pointerUp(canvas, pointer);
  const snapshot = save();
  expect(snapshot.effects).toHaveLength(2);
  expect(snapshot.effects?.[0]).toEqual(cover);
  fireEvent.pointerDown(canvas, tap);
  fireEvent.pointerUp(canvas, pointer);
  expect(get("[data-effect=m]").getAttribute("aria-pressed")).toBe("true");
  expect(confirm).not.toHaveBeenCalled();
});

it.each([true, false])("asks before automatic zooms can upgrade an existing recording (legacy %s)", async (legacy) => {
  const { confirm, request, get } = mount(legacy ? undefined : [], "en", false, true);
  click("Auto edit");
  const submit = get(".vse-inspector button.btn.primary");
  fireEvent.click(submit);
  if (legacy) {
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm.mock.calls[0]?.[0].body).toMatch(/Automatic zooms.*original version.*Older clients/);
    expect(request).not.toHaveBeenCalled();
    confirm.mockResolvedValueOnce(true);
    fireEvent.click(submit);
  } else expect(confirm).not.toHaveBeenCalled();
  await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
  expect(request.mock.calls[0]?.[0]).toMatchObject({ action: "analyze", id: fixture.id });
});
