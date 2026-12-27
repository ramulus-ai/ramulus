// @vitest-environment happy-dom
import { type StudioProject, type StudioRequest, studioDuration } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
function mount(timelineV2 = true, p = project, locale: "en" | "zh-CN" = "en") {
  const save = vi.fn(async (_req: StudioRequest) => {});
  const client = { createFileStreamTicket: vi.fn(async (_ws: string, path: string) => ({ url: `blob:${path}` })) };
  const api = { host: { client } } as unknown as ShellApi;
  const view = render(
    <I18nProvider i18n={createI18n(locale)}>
      <ShellContext.Provider value={api}>
        <StudioEditor
          workspace="w"
          project={p}
          timelineV2={timelineV2}
          busy={false}
          picker={null}
          agentId={undefined}
          onRequest={save}
        />
      </ShellContext.Provider>
    </I18nProvider>,
  );
  fireEvent.click(button(locale === "en" ? "Subtitles" : "字幕"));
  return { view, save };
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
