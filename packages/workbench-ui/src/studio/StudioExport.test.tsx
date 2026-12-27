// @vitest-environment happy-dom
import type { StudioOutputCapabilities, StudioProject, StudioRequest } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { translate } from "@ramulus/i18n/runtime";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Profiler } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { HostProvider } from "../host.tsx";
import { I18nProvider, type T } from "../i18n.tsx";
import type { ShellApi } from "../shell/api.ts";
import { ShellContext } from "../shell/context.ts";
import { RecordingCheckpoint } from "./CameraRecovery.tsx";
import { useStudioOutlet } from "./float.ts";
import { openStudioDialog } from "./StudioDialog.tsx";
import { StudioEditor } from "./StudioEditor.tsx";
import { currentOutputs, preflight, projectPhase } from "./StudioExport.tsx";

const project: StudioProject = {
  id: "p",
  workspaceId: "w",
  version: 3,
  status: "ready",
  updatedAt: 1,
  title: "Garden",
  speech: [],
  warnings: [],
  markers: [],
  timeline: {
    aspect: "source",
    fps: 60,
    normalize: false,
    clips: [{ id: "c", take: "t", startMs: 0, endMs: 6000, rate: 1, caption: "Intro" }],
  },
  takes: [{ id: "t", width: 1280, height: 720, screen: "F1.mp4", durationMs: 6000, markers: [], hasAudio: false }],
};
const caps: StudioOutputCapabilities = {
  formats: ["mp4", "gif"],
  resolutions: ["720p", "1080p", "4k"],
  qualities: ["compact", "balanced", "high"],
  gifSizes: [480, 800],
  maxPixelsPerSecond: 3840 * 2160 * 120,
};
const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
it("reports saved screen time and the missing camera tail on the take clock", () => {
  const item = {
    ...project,
    takes: [{ ...project.takes[0]!, camera: "face.mp4", cameraDurationMs: 1500, cameraOffsetMs: 500 }],
  };
  const notice = (p: StudioProject, code: string) => (
    <I18nProvider i18n={createI18n("en")}>
      <RecordingCheckpoint project={p} code={code} />
    </I18nProvider>
  );
  const view = render(notice(item, "studio_camera_partial"));
  expect(view.container.textContent).toContain("Take 1 · Missing camera footage from 0:02.000 to 0:06.000");
  view.rerender(notice(item, "studio_recording_interrupted"));
  expect(view.container.textContent).toContain("Take 1 · Screen saved through 0:06.000");
  view.rerender(notice({ ...item, pendingRecording: "pending.mp4" }, "studio_recording_interrupted"));
  expect(view.container.textContent).toBe("");
});

it("distinguishes recovered edits from finished exports and unresolved interruptions", () => {
  const i18n = createI18n("en");
  const t: T = (key, values) => translate(i18n, key, values);
  const recovered = { ...project, warnings: ["studio_recording_interrupted"] };
  expect(projectPhase(recovered, t)).toBe("Recovered");
  expect(projectPhase({ ...project, warnings: ["studio_camera_partial"] }, t)).toBe("Recovered");
  expect(projectPhase(project, t)).toBe(t("studio.ready"));
  expect(projectPhase({ ...recovered, status: "failed", error: "studio_disk_space" }, t)).toBe("Free up space");
  expect(projectPhase({ ...recovered, status: "paused" }, t)).toBe(t("studio.paused"));
  expect(projectPhase({ ...recovered, status: "failed" }, t)).toBe(t("studio.failed"));
  expect(projectPhase({ ...recovered, status: "review" }, t)).toBe(t("studio.review"));
});

function mount(p = project, locale: "en" | "zh-CN" = "en", delegate?: boolean) {
  const request = vi.fn(async (_input: StudioRequest) => {});
  const refresh = vi.fn();
  const stream = vi.fn(async (_ws: string, path: string) => ({ url: `blob:${path}` }));
  const confirm = vi.fn(async () => true);
  const shell = { overlays: { confirm }, host: { client: { createFileStreamTicket: stream } } } as unknown as ShellApi;
  const i18n = createI18n(locale);
  const element = (output: StudioOutputCapabilities | undefined, fps120: boolean) => (
    <I18nProvider i18n={i18n}>
      <ShellContext.Provider value={shell}>
        <StudioEditor
          project={p}
          workspace="w"
          busy={false}
          picker={null}
          agentId={delegate === undefined ? undefined : "editor"}
          editOperations={delegate === true}
          markerReview={delegate === true}
          timelineV2={delegate === true}
          onRequest={request}
          fps120={fps120}
          outputCapabilities={output}
          refreshOutput={refresh}
        />
      </ShellContext.Provider>
    </I18nProvider>
  );
  const view = render(element(caps, true));
  return {
    request,
    confirm,
    stream,
    refresh,
    view,
    switchHost: (output: StudioOutputCapabilities | undefined, fps120: boolean) =>
      view.rerender(element(output, fps120)),
  };
}
afterEach(() => {
  cleanup();
  localStorage.removeItem("ramulus.studio.output.v1");
});

it("preflights added audio on the output clock and respects channel and clip mutes", () => {
  const path = ".ramulus-studio/library/sa-00000000-0000-0000-0000-000000000000/audio.wav";
  const region = { path, startMs: 3000, inMs: 0, outMs: 500 };
  const clips = [
    { id: "a", take: "t", startMs: 0, endMs: 6000, rate: 2, muted: true },
    { id: "b", take: "t", startMs: 0, endMs: 1000, rate: 1 },
  ];
  const check = (mix: StudioProject["timeline"]["mix"], p = project) =>
    preflight(p, { ...project.timeline, clips, mix }, caps, true);
  expect(check({ mode: "legacy", voiceovers: [region] }).audible).toBe(true);
  expect(check({ mode: "legacy", background: region }).audible).toBe(true);
  expect(check({ mode: "legacy", background: { ...region, startMs: 2500 } }).audible).toBe(false);
  expect(check({ mode: "legacy", background: { ...region, startMs: 4000 } }).hasSource).toBe(false);
  expect(check({ mode: "legacy", background: region, backgroundMuted: true }).audible).toBe(false);
  const recorded = { ...project, takes: project.takes.map((t) => ({ ...t, mic: "mic.wav", system: "system.wav" })) };
  expect(check({ mode: "legacy", primaryMuted: true }, recorded).audible).toBe(true);
  expect(check({ mode: "legacy", primaryMuted: true, systemMuted: true }, recorded)).toMatchObject({
    audible: false,
    hasSource: true,
    muted: false,
  });
});

it("returns to the last tool without submitting or losing the export draft", () => {
  const { request } = mount();
  fireEvent.click(button("Clip properties"));
  fireEvent.click(button("Export settings"));
  fireEvent.click(button("GIF"));
  fireEvent.click(button("Back to editor"));
  expect(button("Clip properties").getAttribute("aria-pressed")).toBe("true");
  expect(document.activeElement).toBe(button("Export settings"));
  fireEvent.click(button("Export settings"));
  expect(button("GIF").getAttribute("aria-pressed")).toBe("true");
  expect(request).not.toHaveBeenCalled();
});

it("preflights before submission, displays a silent looping GIF and restores the original MP4 settings", () => {
  const { request } = mount();
  const settings = button("Export settings");
  expect(settings.textContent).toBe("Export");
  fireEvent.click(settings);
  expect(settings.getAttribute("aria-expanded")).toBe("true");
  expect(button("Back to editor")).toBe(settings);
  fireEvent.keyDown(screen.getByRole("complementary", { name: "Export settings" }), { key: "Escape" });
  expect(document.activeElement).toBe(settings);
  expect(settings.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(settings);
  fireEvent.click(settings);
  expect(screen.queryByRole("button", { name: "Export MP4" })).toBeNull();
  fireEvent.click(settings);
  expect(request).not.toHaveBeenCalled();
  const summary = screen.getByText("MP4 · 1280 × 720 · 60 fps").closest("summary")!;
  expect(summary).toBeTruthy();
  expect(summary.closest("details")!.open).toBe(false);
  fireEvent.click(summary);
  expect(summary.closest("details")!.open).toBe(true);
  expect(screen.getByText("No sound source · Silent AAC track")).toBeTruthy();
  fireEvent.click(button("GIF"));
  expect(screen.getByText("GIF · 800 × 450 · 12 fps")).toBeTruthy();
  expect(screen.getByText(/72 frames/)).toBeTruthy();
  expect(screen.getByText("Loops forever · No audio")).toBeTruthy();
  expect(screen.queryByRole("group", { name: "Frame rate" })).toBeNull();
  expect(screen.queryByText("Normalize loudness")).toBeNull();
  expect(screen.queryByText("MP4 quality")).toBeNull();
  fireEvent.click(button("Export GIF"));
  expect(request.mock.calls[0]?.[0]).toMatchObject({
    action: "render",
    timeline: { ...project.timeline, format: "gif" },
  });
  fireEvent.click(button("MP4"));
  expect(button("60").getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(button("Export MP4"));
  expect(request.mock.calls[1]?.[0]).toMatchObject({
    action: "render",
    timeline: { ...project.timeline, format: "mp4" },
  });
});

it("retains unsupported settings across a capability downgrade, permits draft saves and supports recovery", () => {
  const { request, switchHost, refresh } = mount();
  fireEvent.click(button("Export settings"));
  fireEvent.click(button("4K"));
  fireEvent.click(button("120"));
  fireEvent.click(button("High"));
  expect(screen.getByText(/Output exceeds/)).toBeTruthy();
  switchHost({ ...caps, resolutions: ["720p", "1080p"] }, false);
  expect(button("120").getAttribute("aria-pressed")).toBe("true");
  expect(button("120").disabled).toBe(true);
  expect(button("4K").disabled).toBe(true);
  expect(screen.getByText(/cannot render 120 fps/)).toBeTruthy();
  expect(button("Export MP4").disabled).toBe(true);
  fireEvent.click(button("Save"));
  expect(request.mock.calls[0]?.[0]).toMatchObject({
    action: "save",
    timeline: { fps: 120, output: { resolution: "4k", quality: "high" } },
  });
  fireEvent.click(button("30"));
  expect(button("Export MP4").disabled).toBe(true);
  fireEvent.click(button("Check Host again"));
  expect(refresh).toHaveBeenCalledOnce();
  switchHost(undefined, false);
  expect(button("Render").disabled).toBe(true);
  fireEvent.click(button("Reset export settings"));
  expect(button("Render").disabled).toBe(false);
});

it("saves a non-sensitive combination locally and validates it again before applying", () => {
  const { request, switchHost } = mount();
  fireEvent.click(button("Export settings"));
  const before = screen.getByText(/^Estimated /).textContent;
  fireEvent.click(button("Share · 720p"));
  expect(button("Share · 720p").getAttribute("aria-pressed")).toBe("true");
  expect(button("Present · 1080p").getAttribute("aria-pressed")).toBe("false");
  expect(screen.getByText(/^Estimated /).textContent).not.toBe(before);
  fireEvent.click(button("Save these settings"));
  expect(JSON.parse(localStorage.getItem("ramulus.studio.output.v1")!)).toEqual({
    aspect: "source",
    fps: 60,
    format: "mp4",
    output: { resolution: "720p", quality: "compact" },
  });
  fireEvent.click(button("Present · 1080p"));
  switchHost({ ...caps, qualities: ["balanced"] }, true);
  expect(button("Use saved settings").disabled).toBe(true);
  switchHost(caps, true);
  fireEvent.click(button("Use saved settings"));
  fireEvent.click(button("Export MP4"));
  expect(request.mock.calls[0]?.[0]).toMatchObject({
    timeline: { output: { resolution: "720p", quality: "compact" } },
  });
});

it("renders the final GIF, measured bytes and report, hiding the proxy and any stale draft result", async () => {
  const delivery = {
    version: 3,
    format: "gif" as const,
    width: 800,
    height: 450,
    fps: 12,
    frames: 72,
    durationMs: 6000,
    audio: false,
    loop: true,
    bytes: 24000,
  };
  const outputs = { master: "final.gif", preview: "intermediate.mp4", report: "review.json", delivery };
  const ready = {
    ...project,
    status: "review" as const,
    outputs,
    timeline: { ...project.timeline, format: "gif" as const },
  };
  const { stream, view } = mount(ready);
  fireEvent.click(button("View export"));
  await waitFor(() =>
    expect(view.container.querySelector("img.vs-master")?.getAttribute("src")).toBe("blob:final.gif"),
  );
  expect(stream.mock.calls.some(([, path]) => path === "intermediate.mp4")).toBe(false);
  expect(screen.getByText("Verified revision 3 · 24,000 bytes")).toBeTruthy();
  expect(button("Review report")).toBeTruthy();
  fireEvent.click(button("Edit"));
  fireEvent.click(button("Export settings"));
  fireEvent.click(button("480"));
  expect(screen.queryByRole("button", { name: "View export" })).toBeNull();
  expect(currentOutputs({ ...ready, status: "failed" })).toBeUndefined();
  expect(currentOutputs({ ...ready, version: 4 })).toBeUndefined();
});

it("blocks private markers, missing takes and unsupported GIF encoding, with a localized recovery path", () => {
  expect(preflight({ ...project, warnings: ["studio_marker_private"] }, project.timeline, caps, true).problem).toBe(
    "studio_marker_private",
  );
  expect(preflight({ ...project, takes: [] }, project.timeline, caps, true).problem).toBe("studio_unknown_take");
  const { switchHost } = mount(project, "zh-CN");
  const opener = button("导出设置");
  fireEvent.click(opener);
  fireEvent.click(button("GIF"));
  expect(screen.getByText("无限循环 · 无声")).toBeTruthy();
  switchHost({ ...caps, formats: ["mp4"] }, false);
  expect(screen.getByText(/缺少该格式的编码/)).toBeTruthy();
  expect(button("导出 GIF").disabled).toBe(true);
  fireEvent.click(button("MP4"));
  expect(screen.getByText(/静音 AAC 音轨/)).toBeTruthy();
});

it.each(["immediate", "later"])("uses one status read after a lost render response on %s reconnect", async (timing) => {
  const state = { agents: [], workspaces: [{ id: "w", name: "Demo" }] };
  let queued = false;
  const studio = vi.fn(async (_workspace: string, input: StudioRequest) => {
    if (input.action === "render") {
      queued = true;
      throw new TypeError("Connection dropped");
    }
    const item = queued ? { ...project, version: 4, status: "processing", progress: "checking" } : project;
    return { projects: [item], capabilities: { output: caps } };
  });
  const api = {
    host: {
      client: { studio, createFileStreamTicket: async () => ({ url: "blob:F1" }) },
      subscribe: () => () => {},
      getState: () => state,
    },
    overlays: { toast: vi.fn() },
  } as unknown as ShellApi;
  function Outlet() {
    return useStudioOutlet(api);
  }
  let sent = false;
  const reconnect = () => {
    if (sent || !screen.queryByText(/Connection dropped before confirmation/)) return;
    sent = true;
    expect(button("Export MP4").disabled).toBe(true);
    window.dispatchEvent(new Event("online"));
  };
  render(
    <I18nProvider i18n={createI18n("en")}>
      <HostProvider store={api.host}>
        <ShellContext.Provider value={api}>
          {timing === "immediate" ? (
            <Profiler id="export" onRender={reconnect}>
              <Outlet />
            </Profiler>
          ) : (
            <Outlet />
          )}
        </ShellContext.Provider>
      </HostProvider>
    </I18nProvider>,
  );
  act(() => openStudioDialog(api, "w", null, project.id));
  fireEvent.click(await screen.findByRole("button", { name: "Export settings" }));
  fireEvent.click(button("Export MP4"));
  if (timing === "later") {
    await screen.findByText(/Connection dropped before confirmation/);
    act(reconnect);
  }
  await screen.findByText("Checking the final file");
  expect(sent).toBe(true);
  expect(studio.mock.calls.map(([, input]) => input.action)).toEqual(["list", "render", "get"]);
  expect(studio.mock.calls.at(-1)?.[1]).toEqual({ action: "get", id: project.id });
});

it("keeps a local edit across a job version bump and isolates a later conflict", async () => {
  const onRequest = vi.fn(async (_: StudioRequest) => {});
  const api = {
    host: { client: { createFileStreamTicket: async () => ({ url: "blob:screen" }) } },
    overlays: { confirm: vi.fn(async () => true) },
  } as unknown as ShellApi;
  const i18n = createI18n("en");
  const ui = (p: StudioProject) => (
    <I18nProvider i18n={i18n}>
      <ShellContext.Provider value={api}>
        <StudioEditor
          key={p.version}
          project={p}
          workspace="w"
          busy={false}
          picker={null}
          agentId={undefined}
          onRequest={onRequest}
          outputCapabilities={caps}
          timelineV2
          fps120
        />
      </ShellContext.Provider>
    </I18nProvider>
  );
  const view = render(ui({ ...project, status: "processing", progress: "checking" }));
  fireEvent.click(button("Export settings"));
  fireEvent.click(button("GIF"));
  expect(button("Save").disabled).toBe(true);
  expect(screen.getByText(/edit locally/)).toBeTruthy();
  view.rerender(ui({ ...project, version: 4 }));
  fireEvent.click(button("Save"));
  expect(onRequest).toHaveBeenCalledWith(
    expect.objectContaining({ action: "save", version: 4, timeline: expect.objectContaining({ format: "gif" }) }),
  );
  expect(view.container.querySelector(".vse-source video")).toBeTruthy();
  view.rerender(
    ui({
      ...project,
      version: 5,
      timeline: {
        ...project.timeline,
        schemaVersion: 2,
        effects: [
          {
            id: "cover",
            origin: "manual",
            kind: "cover",
            extent: "range",
            parts: [{ clipId: "c", fromMs: 1000, toMs: 4000 }],
            x: 0.1,
            y: 0.1,
            width: 0.3,
            height: 0.2,
          },
        ],
      },
    }),
  );
  expect(screen.getByText(/Preview paused to protect/)).toBeTruthy();
  expect(view.container.querySelector("video, audio, .vse-timebar, .vse-source")).toBeNull();
  expect(screen.getByText(/draft is based on v4/)).toBeTruthy();
  expect(button("Save draft JSON")).toBeTruthy();
  expect(button("Save").disabled).toBe(true);
  expect(button("Export settings").disabled).toBe(true);
  fireEvent.click(button("Edit latest version"));
  await waitFor(() => expect(screen.queryByText(/draft is based/)).toBeNull());
  expect(view.container.querySelector(".vse-source video")).toBeTruthy();
  expect(button("Undo").disabled).toBe(true);
  expect(button("Save").disabled).toBe(true);
  expect(onRequest).toHaveBeenCalledTimes(1);
});

it("waits for reconnection after SDK recovery cannot confirm a V2 write", async () => {
  const state = { agents: [], workspaces: [{ id: "w", name: "Demo" }] };
  let saved: StudioProject | undefined;
  const studio = vi.fn(async (_ws: string, r: StudioRequest) => {
    if (r.action === "save") {
      if (!r.operationId) throw Error("missing operation");
      saved = {
        ...project,
        version: 4,
        timeline: r.timeline,
        lastOperation: { id: r.operationId, request: "0".repeat(64) },
      };
      throw Object.assign(new Error("receipt unavailable"), { code: "outcome_unknown" });
    }
    return { projects: [saved ?? project], capabilities: { timelineV2: true, editOperations: true, output: caps } };
  });
  const api = {
    host: {
      client: { studio, createFileStreamTicket: async () => ({ url: "blob:F1" }) },
      subscribe: () => () => {},
      getState: () => state,
    },
    overlays: { toast: vi.fn(), confirm: vi.fn(async () => true) },
  } as unknown as ShellApi;
  function Outlet() {
    return useStudioOutlet(api);
  }
  render(
    <I18nProvider i18n={createI18n("en")}>
      <HostProvider store={api.host}>
        <ShellContext.Provider value={api}>
          <Outlet />
        </ShellContext.Provider>
      </HostProvider>
    </I18nProvider>,
  );
  act(() => openStudioDialog(api, "w", null, project.id));
  fireEvent.click(await screen.findByRole("button", { name: "Add zoom" }));
  fireEvent.click(button("Save"));
  await screen.findByText(/before confirmation/);
  expect(studio.mock.calls.map(([, v]) => v.action)).toEqual(["list", "save"]);
  expect(button("Save").disabled).toBe(true);
  fireEvent(window, new Event("online"));
  await waitFor(() => expect(studio.mock.calls.map(([, v]) => v.action)).toEqual(["list", "save", "get"]));
  await waitFor(() => expect(button("Save").disabled).toBe(true));
  expect(saved?.timeline.effects).toHaveLength(1);
  expect(screen.queryByText(/before confirmation/)).toBeNull();
});

it("keeps privacy checks separate from a delegated edit and requires acknowledgement after loss", async () => {
  const pending = { ...project, spokenMarkers: true, warnings: ["studio_audio_missing", "studio_marker_review"] };
  const { request, confirm } = mount(pending, "en", true);
  expect(preflight(pending, pending.timeline, caps, true).problem).toBe("studio_marker_review");
  expect(screen.queryByRole("button", { name: "Render" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Auto edit" })).toBeNull();
  confirm.mockResolvedValueOnce(false);
  await act(async () => {
    fireEvent.click(button("Check markers"));
  });
  expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ ok: "I reviewed the video" }));
  expect(request).not.toHaveBeenCalled();
  await act(async () => {
    fireEvent.click(button("Check markers"));
  });
  expect(request).toHaveBeenCalledExactlyOnceWith({
    action: "reviewMarkers",
    id: project.id,
    version: 3,
    acknowledgeMissingAudio: true,
  });
});

it("requires saving a local draft before a marker check and keeps a failed scan retriable", async () => {
  const pending = {
    ...project,
    takes: [{ ...project.takes[0]!, mic: "mic.wav", screenStartedAtMs: 1 }],
    spokenMarkers: true,
    warnings: ["studio_transcription_unavailable"],
  };
  const { request } = mount(pending, "en", true);
  expect(preflight(pending, pending.timeline, caps, true).problem).toBe("studio_transcription_unavailable");
  fireEvent.click(button("Add zoom"));
  expect(button("Check markers").disabled).toBe(true);
  fireEvent.click(button("Undo"));
  await act(async () => {
    fireEvent.click(button("Check markers"));
  });
  expect(request).toHaveBeenCalledExactlyOnceWith({ action: "reviewMarkers", id: project.id, version: 3 });
});

it("does not offer a privacy bypass for private speech, an older Host, or a pending camera", () => {
  const pending = { ...project, spokenMarkers: true, warnings: ["studio_marker_review"] };
  for (const [warning, available] of [
    ["studio_marker_private", true],
    ["studio_camera_pending", true],
    ["studio_audio_missing", false],
  ] as const) {
    const { view } = mount({ ...pending, warnings: [...pending.warnings, warning] }, "en", available);
    expect(screen.queryByRole("button", { name: "Check markers" })).toBeNull();
    fireEvent.click(button("Export settings"));
    expect(button("Export MP4").disabled).toBe(true);
    view.unmount();
  }
  const scanned = { ...pending, speech: [{ take: "t", text: "demo", startMs: 0, endMs: 1000 }] };
  expect(preflight(scanned, scanned.timeline, caps, true).problem).toBeUndefined();
});

it("binds delegated edits to the saved version, selected clip and visible grants", () => {
  const { request } = mount(project, "en", true);
  fireEvent.click(button("Auto edit"));
  fireEvent.click(button("Current clip"));
  fireEvent.click(screen.getAllByRole("button", { name: "Save" }).at(-1)!);
  expect(screen.queryByText("Upgrade the timeline format")).toBeNull();
  fireEvent.click(button("Analyze and edit"));
  expect(request).toHaveBeenCalledWith({
    action: "analyze",
    id: project.id,
    version: project.version,
    agentId: "editor",
    editScope: { action: "save", clipIds: ["c"], areas: ["cuts", "captions", "zoom", "framing"] },
  });
});

it("explains why legacy Hosts cannot enforce an assignment", () => {
  const { request } = mount(project, "en", false);
  fireEvent.click(button("Auto edit"));
  expect(screen.getByText(/cannot enforce an editing scope/)).toBeTruthy();
  expect(request).not.toHaveBeenCalled();
});
