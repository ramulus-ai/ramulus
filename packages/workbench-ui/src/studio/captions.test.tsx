// @vitest-environment happy-dom
import { type StudioPictureWindow, type StudioProject, type StudioRequest, studioDuration } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n.tsx";
import type { ShellApi } from "../shell/api.ts";
import { ShellContext } from "../shell/context.ts";
import { StudioEditor } from "./StudioEditor.tsx";

const speech = {
  take: "t",
  startMs: 0,
  endMs: 1000,
  text: "Save 保存",
  words: [
    { text: "Save", startMs: 0, endMs: 500 },
    { text: "保存", startMs: 500, endMs: 1000 },
  ],
};
const clip = { id: "one", take: "t", startMs: 0, endMs: 1000, rate: 1, caption: speech.text };
const project: StudioProject = {
  id: "p",
  version: 1,
  workspaceId: "w",
  title: "Sample",
  updatedAt: 1,
  status: "ready",
  warnings: [],
  markers: [],
  speech: [
    speech,
    { take: "t", startMs: 6000, endMs: 6800, text: "Um" },
    { take: "t", startMs: 8200, endMs: 9000, text: "Do not remove 3" },
  ],
  takes: [{ id: "t", markers: [], durationMs: 9000, screen: "demo.mp4", width: 640, height: 360, hasAudio: true }],
  timeline: {
    aspect: "source",
    fps: 30,
    clips: [
      clip,
      { id: "wait", take: "t", rate: 1, startMs: 1000, endMs: 6000 },
      { ...clip, id: "filler", startMs: 6000, endMs: 6800, caption: "Um" },
      { id: "pause", take: "t", rate: 1, startMs: 6800, endMs: 8200 },
      { ...clip, id: "end", startMs: 8200, endMs: 9000, caption: "Do not remove 3", locked: true },
    ],
  },
};
const button = (name: string) => screen.getByRole("button", { name });
function mount(timelineV2 = true, p = project, locale: "en" | "zh-CN" = "en", pictures = false) {
  const save = vi.fn(async (_req: StudioRequest) => {});
  const client = {
    createFileStreamTicket: vi.fn(async (_ws: string, path: string) => ({ url: `blob:${path}` })),
    studio: vi.fn(async (): Promise<{ pictureWindows?: StudioPictureWindow[] }> => ({})),
  };
  const api = { host: { client } } as unknown as ShellApi;
  const view = render(
    <I18nProvider i18n={createI18n(locale)}>
      <ShellContext.Provider value={api}>
        <StudioEditor
          workspace="w"
          project={p}
          timelineV2={timelineV2}
          pictureWindows={pictures}
          busy={false}
          picker={null}
          agentId={undefined}
          onRequest={save}
        />
      </ShellContext.Provider>
    </I18nProvider>,
  );
  fireEvent.click(button(locale === "en" ? "Subtitles" : "字幕"));
  return { view, save, client };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("preserves old-host captions and keeps the new controls out of the legacy panel", () => {
  mount(false);
  expect(screen.getByLabelText("Clip caption")).toBeTruthy();
  expect(screen.queryByText("Highlight spoken words")).toBeNull();
  expect(screen.queryByText("Suggested edits for this take")).toBeNull();
});

it("clips the preview, lane and saved words on split, then restores them with undo and re-extension", () => {
  const p = { ...project, speech: [speech], timeline: { ...project.timeline, clips: [clip] } };
  const { view, save } = mount(true, p);
  const preview = () => view.container.querySelector(".vse-caption")?.textContent;
  const saved = () => {
    fireEvent.click(button("Save"));
    const request = save.mock.calls.at(-1)?.[0];
    if (request?.action !== "save") throw Error("missing save");
    return request.timeline.clips.map((c) => c.caption);
  };
  fireEvent.change(view.container.querySelector(".vse-scrubber")!, { target: { value: "500" } });
  fireEvent.click(button("Split"));
  expect(preview()).toBe("保存");
  expect((screen.getByLabelText("Clip caption") as HTMLTextAreaElement).value).toBe("保存");
  expect(Array.from(view.container.querySelectorAll(".vse-lane-caption .vse-track"), (el) => el.textContent)).toEqual([
    "Save",
    "保存",
  ]);
  expect(saved()).toEqual(["Save", "保存"]);
  fireEvent.click(button("Undo"));
  expect(preview()).toBe(speech.text);
  fireEvent.click(button("Clip properties"));
  const changeStart = (value: number) => {
    const input = screen.getByRole("spinbutton", { name: "In (ms)" });
    fireEvent.change(input, { target: { value: String(value) } });
    fireEvent.keyDown(input, { key: "Enter" });
  };
  changeStart(500);
  expect(preview()).toBe("保存");
  expect(saved()).toEqual(["保存"]);
  changeStart(0);
  expect(preview()).toBe(speech.text);
  expect(saved()).toEqual([speech.text]);
  expect(clip.caption).toBe(speech.text);
});

it("restores words after trimming into silence unless the caption was explicitly cleared", () => {
  const cue = { ...speech, words: [{ text: "Save", startMs: 200, endMs: 500 }, speech.words[1]!] };
  const { view } = mount(true, { ...project, speech: [cue], timeline: { ...project.timeline, clips: [clip] } });
  const changeEnd = (value: string) => {
    fireEvent.change(screen.getByRole("slider", { name: "Out (ms)" }), { target: { value } });
    return view.container.querySelector(".vse-caption")?.textContent;
  };
  fireEvent.click(button("Clip properties"));
  expect(changeEnd("100")).toBeUndefined();
  expect(changeEnd("1000")).toBe(speech.text);
  fireEvent.click(button("Subtitles"));
  fireEvent.change(screen.getByLabelText("Clip caption"), { target: { value: "" } });
  fireEvent.click(button("Clip properties"));
  expect(changeEnd("100")).toBeUndefined();
  expect(changeEnd("1000")).toBeUndefined();
});

it("clips a dragged edge in the live preview and leaves a replacement caption untouched", () => {
  const p = { ...project, speech: [speech], timeline: { ...project.timeline, clips: [clip] } };
  const { view, save } = mount(true, p);
  const ruler = view.container.querySelector<HTMLElement>(".vse-surface")!;
  vi.spyOn(ruler, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 600, 100));
  Object.defineProperty(ruler, "setPointerCapture", { value: vi.fn() });
  const pointer = { pointerId: 4, button: 0, isPrimary: true };
  const trim = () => {
    fireEvent.click(button("Clip properties"));
    fireEvent.pointerDown(ruler.querySelector(".vse-lane-clip [data-part=right]")!, { ...pointer, clientX: 600 });
    fireEvent.pointerMove(ruler, { ...pointer, clientX: 300 });
    const text = view.container.querySelector(".vse-caption")?.textContent;
    fireEvent.pointerUp(ruler, pointer);
    fireEvent.click(button("Save"));
    return text;
  };
  expect(trim()).toBe("Save");
  expect(save.mock.calls.at(-1)?.[0]).toMatchObject({ timeline: { clips: [{ endMs: 500, caption: "Save" }] } });
  fireEvent.click(button("Undo"));
  fireEvent.click(button("Subtitles"));
  fireEvent.change(screen.getByLabelText("Clip caption"), { target: { value: "Manual text" } });
  expect(trim()).toBe("Manual text");
  expect(save.mock.calls.at(-1)?.[0]).toMatchObject({ timeline: { clips: [{ endMs: 500, caption: "Manual text" }] } });
});

it("changes real preview styling, falls back after a correction, then undoes and saves the styled timeline", () => {
  const { view, save } = mount();
  fireEvent.click(button("Top"));
  fireEvent.click(button("Light"));
  fireEvent.click(button("Large"));
  fireEvent.click(screen.getByRole("switch", { name: "Highlight spoken words" }));
  const caption = view.container.querySelector(".vse-caption");
  expect(caption?.getAttribute("data-position")).toBe("top");
  expect(caption?.querySelector("mark")?.textContent).toBe("Save");
  fireEvent.change(screen.getByLabelText("Clip caption"), { target: { value: "Corrected" } });
  expect(screen.getByText(/word times are missing/)).toBeTruthy();
  expect(caption?.querySelector("mark")).toBeNull();
  fireEvent.click(button("Undo"));
  expect(caption?.querySelector("mark")?.textContent).toBe("Save");
  fireEvent.click(button("Save"));
  expect(save.mock.calls[0]?.[0]).toMatchObject({
    action: "save",
    timeline: {
      schemaVersion: 2,
      effects: [],
      captionStyle: {
        position: "top",
        theme: "light",
        size: "large",
        emphasis: true,
      },
    },
  });
});

it("plays original and edited gaps without saving, allows rejection, then accepts and undoes in one step", async () => {
  const { view, save } = mount();
  const source = await waitFor(() => {
    const video = view.container.querySelector("video");
    if (!video?.src) throw Error("media pending");
    return video;
  });
  // Exercise the embedded-audio path in happy-dom, which has no mixer.
  vi.stubGlobal(
    "AudioContext",
    class {
      state = "running";
      createGain() {
        return { connect: vi.fn(), disconnect: vi.fn() };
      }
      createAnalyser() {
        return this.createGain();
      }
      close() {}
    },
  );
  const play = vi.spyOn(source, "play").mockResolvedValue();
  const gap = () => within(screen.getByRole("region", { name: /Long gap/ }));
  fireEvent.click(gap().getByRole("button", { name: "Play original" }));
  await waitFor(() => expect(play).toHaveBeenCalled());
  expect(source.playbackRate).toBe(1);
  fireEvent.click(gap().getByRole("button", { name: "Preview edit" }));
  fireEvent.ended(source);
  fireEvent.ended(source);
  expect(source.playbackRate).toBe(2);
  expect((button("Save") as HTMLButtonElement).disabled).toBe(true);
  expect(save).not.toHaveBeenCalled();
  fireEvent.click(gap().getByRole("button", { name: "Keep original" }));
  expect(screen.queryByRole("region", { name: /Long gap/ })).toBeNull();
  fireEvent.click(button("Undo"));
  fireEvent.click(gap().getByRole("button", { name: "Apply 2×" }));
  fireEvent.click(button("Save"));
  const req = save.mock.calls[0]?.[0];
  if (req?.action !== "save") throw Error("missing save");
  expect(studioDuration(req.timeline)).toBe(6660);
  expect(req.timeline.clips.at(-1)).toEqual(project.timeline.clips.at(-1));
  fireEvent.click(button("Undo"));
  expect(gap().getByText("Long gap between captions · 2×")).toBeTruthy();
  fireEvent.click(within(screen.getByRole("region", { name: /Shorten pause/ })).getByText("Accept cut"));
  fireEvent.click(button("Undo"));
  expect(screen.getByRole("region", { name: /Shorten pause/ })).toBeTruthy();
  fireEvent.click(within(screen.getByRole("region", { name: /Cut filler/ })).getByText("Accept cut"));
  fireEvent.click(button("Save"));
  const cut = save.mock.calls.at(-1)?.[0];
  if (cut?.action !== "save") throw Error("missing cut");
  expect(cut.timeline.clips.some((c) => c.caption === "Um")).toBe(false);
  expect(cut.timeline.clips.at(-1)).toEqual(project.timeline.clips.at(-1));
});

const protectedProject: StudioProject = {
  ...project,
  takes: [{ ...project.takes[0]!, hasAudio: false }],
  speech: [
    {
      ...speech,
      endMs: 2000,
      text: "Save um 保存",
      words: [
        { text: "Save", startMs: 0, endMs: 950 },
        { text: "um", startMs: 1000, endMs: 1200 },
        { text: "保存", startMs: 1250, endMs: 2000 },
      ],
    },
  ],
  timeline: {
    ...project.timeline,
    schemaVersion: 2,
    clips: [{ ...clip, endMs: 2000, caption: "Save um 保存" }],
    effects: [
      {
        id: "cover",
        kind: "cover",
        origin: "manual",
        extent: "range",
        x: 0.25,
        y: 0.25,
        width: 0.25,
        height: 0.25,
        parts: [{ clipId: clip.id, fromMs: 300, toMs: 600 }],
      },
    ],
  },
};

it("paints the held picture under the cover on entry to either audition and on return to the draft", async () => {
  const { view, client, save } = mount(true, protectedProject, "en", true);
  const windows = [300, 600].map((ms) => ({ ms, before: 100, after: 800 }));
  client.studio.mockResolvedValueOnce({ pictureWindows: windows });
  const video = view.container.querySelector("video")!;
  const canvas = view.container.querySelector<HTMLCanvasElement>(".vse-protected")!;
  let callback: VideoFrameRequestCallback | undefined;
  Object.defineProperties(video, {
    readyState: { value: 2 },
    seeking: { value: false },
    videoWidth: { value: 640 },
    videoHeight: { value: 360 },
    requestVideoFrameCallback: {
      value: (fn: VideoFrameRequestCallback) => {
        callback = fn;
        return 1;
      },
    },
    cancelVideoFrameCallback: { value: vi.fn() },
  });
  vi.spyOn(video, "play").mockResolvedValue();
  const context = { drawImage: vi.fn(), fillRect: vi.fn() };
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context as unknown as CanvasRenderingContext2D);
  const covered = () => view.container.querySelector(".vse-mask.cover");
  const present = (mediaTime = 0.1) => {
    context.fillRect.mockClear();
    act(() => callback?.(0, { mediaTime } as VideoFrameCallbackMetadata));
    expect(video.style.visibility).toBe("hidden");
    expect(canvas.style.visibility).toBe("visible");
    expect(context.fillRect).toHaveBeenCalledWith(159, 89, 162, 92);
    expect(context.fillRect.mock.invocationCallOrder[0]).toBeLessThan(
      context.drawImage.mock.invocationCallOrder.at(-1)!,
    );
  };
  await waitFor(() => expect(callback).toBeDefined());
  await waitFor(() => expect(covered()).toBeNull());
  const seek = (value: number) =>
    fireEvent.change(view.container.querySelector(".vse-scrubber")!, { target: { value: String(value) } });
  seek(800);
  expect(covered()).toBeNull();
  seek(799);
  expect(covered()).toBeTruthy();
  seek(100);
  present();
  fireEvent.click(button("Play original"));
  present();
  expect(client.studio).toHaveBeenCalledTimes(1);
  // The edited cut adds an in-point. Its new lookup must fail closed
  // immediately, including a missing payload, an offline retry and recovery.
  fireEvent.click(button("Preview edit"));
  present();
  await screen.findByText(/Frame timing is unavailable/);
  expect(client.studio).toHaveBeenLastCalledWith(
    "w",
    expect.objectContaining({ points: [300, 600, 1200] }),
    expect.any(AbortSignal),
  );
  present();
  client.studio.mockRejectedValueOnce(Error("offline"));
  fireEvent.click(button("Retry"));
  await screen.findByText(/Frame timing is unavailable/);
  present();
  // Even the first picture after the removed word can be the same hold.
  fireEvent.ended(video);
  expect(video.currentTime).toBeCloseTo(1.2);
  present(1.2);
  client.studio.mockResolvedValueOnce({
    pictureWindows: [300, 600, 1200].map((ms) => ({ ms, before: 100, after: 1400 })),
  });
  fireEvent.click(button("Retry"));
  await waitFor(() => expect(client.studio).toHaveBeenCalledTimes(4));
  present();
  client.studio.mockResolvedValueOnce({ pictureWindows: windows });
  fireEvent.click(within(screen.getByRole("region", { name: /Cut filler/ })).getByRole("button", { name: "Pause" }));
  expect(video.currentTime).toBeCloseTo(0.1);
  present();
  await waitFor(() => expect(client.studio).toHaveBeenCalledTimes(5));
  present();
  expect(save).not.toHaveBeenCalled();
  expect(protectedProject.timeline.effects?.[0]?.parts).toEqual([{ clipId: clip.id, fromMs: 300, toMs: 600 }]);
});

it("keeps both auditions covered on a Host without picture timing", () => {
  const { view, client } = mount(true, protectedProject);
  vi.spyOn(view.container.querySelector("video")!, "play").mockResolvedValue();
  for (const label of ["Play original", "Preview edit"]) {
    fireEvent.click(button(label));
    expect(view.container.querySelector(".vse-mask.cover")).toBeTruthy();
    expect(view.container.querySelector("video")?.style.visibility).toBe("hidden");
  }
  expect(client.studio).not.toHaveBeenCalled();
});

it("offers only surviving transcript fragments after a word cut and undoes a manual sentence cut", () => {
  const cue = {
    ...speech,
    text: "Save um 保存",
    words: [
      { text: "Save", startMs: 0, endMs: 300 },
      { text: "um", startMs: 320, endMs: 500 },
      { text: "保存", startMs: 520, endMs: 1000 },
    ],
  };
  const p = { ...project, speech: [cue], timeline: { ...project.timeline, clips: [{ ...clip, caption: cue.text }] } };
  const { view, save } = mount(true, p);
  expect(view.container.querySelector("del")?.textContent).toBe("um");
  fireEvent.click(within(screen.getByRole("region", { name: /Cut filler/ })).getByText("Accept cut"));
  expect(view.container.querySelector(".vse-sentence")?.textContent).not.toContain("um");
  expect((screen.getByLabelText("Clip caption") as HTMLTextAreaElement).value).toBe("保存");
  fireEvent.click(button("Cut sentence"));
  fireEvent.click(button("Save"));
  const req = save.mock.calls[0]?.[0];
  if (req?.action !== "save") throw Error("missing cut");
  expect(req.timeline.clips).toMatchObject([{ caption: "Save", startMs: 0, endMs: 320 }]);
  fireEvent.click(button("Undo"));
  fireEvent.click(button("Undo"));
  expect((screen.getByLabelText("Clip caption") as HTMLTextAreaElement).value).toBe(cue.text);
});

it("explains sentence-only timing in Chinese and exposes the locked clip without offering a direct cut", () => {
  const p = {
    ...project,
    speech: [{ ...speech, words: undefined }],
    timeline: { ...project.timeline, clips: [{ ...clip, locked: true }] },
  };
  mount(true, p, "zh-CN");
  expect(screen.getByText(/缺少逐字时间/)).toBeTruthy();
  expect(screen.getByText("逐字强调")).toBeTruthy();
  expect(screen.getByLabelText("片段字幕").closest("fieldset")?.disabled).toBe(true);
});
