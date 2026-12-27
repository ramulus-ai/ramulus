// @vitest-environment happy-dom
import { type StudioProject, type StudioRequest, StudioTimeline, studioAudio, studioAudioPlan } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n.tsx";
import type { ShellApi } from "../shell/api.ts";
import { ShellContext } from "../shell/context.ts";
import { audioRows } from "./AudioTrack.tsx";
import { createMixMonitor, StudioMixer } from "./audio-mixer.ts";
import { StudioEditor } from "./StudioEditor.tsx";
import { segments } from "./timeline.ts";
import { useMicPreview } from "./use-mic-preview.ts";

const clip = { id: "a", take: "t", startMs: 0, endMs: 6000, rate: 1 };
const take = {
  id: "t",
  height: 720,
  width: 1280,
  screen: "v.mp4",
  mic: "mic.wav",
  system: "system.wav",
  durationMs: 6000,
  hasAudio: true,
  markers: [],
};
const path = ".ramulus-studio/library/sa-00000000-0000-0000-0000-000000000000/test.wav";
const project: StudioProject = {
  id: "p",
  title: "Demo",
  workspaceId: "w",
  version: 1,
  status: "ready",
  updatedAt: 0,
  warnings: [],
  markers: [],
  takes: [take],
  speech: [],
  timeline: { fps: 30, aspect: "source", clips: [clip] },
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
function mount(enabled = true, locale: "en" | "zh-CN" = "en", fixture?: StudioProject) {
  const onRequest = vi.fn(async (_r: StudioRequest) => {});
  const client = {
    createFileStreamTicket: vi.fn(async (_ws: string, source: string) => ({ url: `blob:${source}` })),
    studioImportAsset: vi.fn(async () => ({ path, kind: "audio", hasAudio: true, durationMs: 4000 })),
  };
  const api = { host: { client } } as unknown as ShellApi;
  const view = render(
    <I18nProvider i18n={createI18n(locale)}>
      <ShellContext.Provider value={api}>
        <div className="vs-studio">
          <StudioEditor
            workspace="w"
            project={fixture ?? project}
            timelineV2={!!fixture}
            busy={false}
            picker={null}
            agentId={undefined}
            mixEditing={enabled}
            onRequest={onRequest}
          />
        </div>
      </ShellContext.Provider>
    </I18nProvider>,
  );
  const rail = within(view.container.querySelector(".vse-rail") as HTMLElement);
  fireEvent.click(
    rail.getByRole("button", { name: locale === "en" ? "Sound" : createI18n(locale).t("studio.edit.audio") }),
  );
  return { view, onRequest, client };
}
it("stores absolute gains and mute but keeps solo local and allows a one-step reset undo", async () => {
  const { onRequest, client } = mount();
  const button = (name: string) => screen.getByRole("button", { name });
  fireEvent.click(button("Equal"));
  const system = within(screen.getByRole("region", { name: "System or app audio" }));
  const primary = within(screen.getByRole("region", { name: "Main audio" }));
  fireEvent.change(system.getByRole("slider"), { target: { value: "-6" } });
  fireEvent.click(primary.getByRole("button", { name: "Mute" }));
  fireEvent.click(system.getByRole("button", { name: "Solo" }));
  fireEvent.click(system.getByRole("button", { name: "Reset" }));
  fireEvent.click(button("Undo"));
  fireEvent.click(button("Save"));
  const request = onRequest.mock.calls[0]?.[0];
  if (request?.action !== "save") throw Error("save");
  expect(StudioTimeline.parse(request.timeline).mix).toEqual({
    mode: "custom",
    primaryDb: 0,
    systemDb: -6,
    primaryMuted: true,
  });
  await waitFor(() => expect(client.createFileStreamTicket).toHaveBeenCalledTimes(3));
});
it("imports only the chosen asset, edits fades and ducking, and offers relinking", async () => {
  const { view, onRequest, client } = mount();
  const file = new File(["test"], "test.wav", { type: "audio/wav" });
  const input = view.container.querySelector('.vse-channel input[type="file"]') as HTMLInputElement;
  fireEvent.change(input, { target: { files: [file] } });
  await screen.findByText("Relink background audio");
  expect(client.studioImportAsset).toHaveBeenCalledWith("w", file, file.name, expect.any(AbortSignal));
  fireEvent.change(screen.getByRole("slider", { name: "Fade in (ms)" }), { target: { value: "1100" } });
  fireEvent.click(screen.getByRole("switch", { name: "Lower background during speech" }));
  fireEvent.click(screen.getByRole("button", { name: "Render" }));
  expect(onRequest.mock.calls[0]?.[0]).toMatchObject({
    action: "render",
    timeline: { mix: { mode: "legacy", ducking: true, background: { path, inMs: 0, outMs: 4000, fadeInMs: 1100 } } },
  });
});
it("keeps the background in point and warns when relinking shorter audio", async () => {
  const { view, client, onRequest } = mount();
  const input = view.container.querySelector('.vse-channel input[type="file"]') as HTMLInputElement;
  const choose = (durationMs: number) => {
    client.studioImportAsset.mockResolvedValueOnce({ path, kind: "audio", hasAudio: true, durationMs });
    fireEvent.change(input, { target: { files: [new File(["audio"], "bed.wav")] } });
  };
  choose(4000);
  fireEvent.change(await screen.findByRole("slider", { name: "Source in (ms)" }), { target: { value: "1000" } });
  choose(800);
  await screen.findByText(/ends before the selected audio starts/);
  expect((screen.getByRole("slider", { name: "Source out (ms)" }) as HTMLInputElement).value).toBe("4000");
  choose(1800);
  await screen.findByText(/source out point moved to 00:01\.800/);
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(onRequest.mock.calls[0]?.[0]).toMatchObject({
    timeline: { mix: { background: { path, inMs: 1000, outMs: 1800, durationMs: 1800 } } },
  });
});
it("does not reuse a disconnected voiceover input or hide permission denial", async () => {
  const devices = Object.assign(new EventTarget(), {
    enumerateDevices: vi.fn(async () => [{ kind: "audioinput", deviceId: "removed", label: "Old microphone" }]),
    getUserMedia: vi.fn(async () => {
      throw new DOMException("blocked", "NotAllowedError");
    }),
  });
  vi.stubGlobal("navigator", { mediaDevices: devices });
  mount();
  await screen.findByRole("option", { name: "Old microphone" });
  fireEvent.change(screen.getByRole("combobox", { name: /Microphone input/ }), { target: { value: "removed" } });
  devices.enumerateDevices.mockResolvedValue([]);
  act(() => {
    devices.dispatchEvent(new Event("devicechange"));
  });
  await screen.findByText(/Microphone unavailable/);
  expect(screen.getByRole("button", { name: "Record at playhead" }).hasAttribute("disabled")).toBe(true);
  expect(devices.getUserMedia).not.toHaveBeenCalled();
  fireEvent.change(screen.getByRole("combobox", { name: /Microphone input/ }), { target: { value: "" } });
  fireEvent.click(screen.getByRole("button", { name: "Record at playhead" }));
  await screen.findByText(/Microphone access was denied/);
  expect(devices.getUserMedia).toHaveBeenCalledWith(
    expect.objectContaining({ audio: expect.not.objectContaining({ deviceId: expect.anything() }) }),
  );
});
it.each(["ended", "unusable", "missing"])(
  "requires a new choice after losing the default voiceover input (%s)",
  async (cause) => {
    const track = Object.assign(new EventTarget(), {
      readyState: cause === "unusable" ? "ended" : "live",
      stop: vi.fn(),
    });
    const devices = Object.assign(new EventTarget(), {
      enumerateDevices: async () => [{ kind: "audioinput", deviceId: "next", label: "Other microphone" }],
      getUserMedia: vi.fn(async () => {
        if (cause === "missing") throw new DOMException("missing", "NotFoundError");
        return { getTracks: () => [track], getAudioTracks: () => [track] };
      }),
    });
    vi.stubGlobal("navigator", { mediaDevices: devices });
    vi.stubGlobal(
      "MediaRecorder",
      class {
        state = "inactive";
        start() {
          this.state = "recording";
        }
        stop() {
          this.state = "inactive";
        }
      },
    );
    mount();
    await screen.findByRole("option", { name: "Other microphone" });
    const record = () => screen.getByRole("button", { name: "Record at playhead" });
    fireEvent.click(record());
    if (cause === "ended") {
      await screen.findByRole("button", { name: "Stop and listen" });
      act(() => {
        track.dispatchEvent(new Event("ended"));
      });
    }
    await screen.findByText(/Microphone unavailable/);
    expect(record().hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("option", { name: "Choose a microphone" })).toBeTruthy();
    expect(devices.getUserMedia).toHaveBeenCalledOnce();
    if (cause !== "missing") expect(track.stop).toHaveBeenCalledOnce();
    const rail = within(document.querySelector(".vse-rail") as HTMLElement);
    fireEvent.click(rail.getByRole("button", { name: "Subtitles" }));
    fireEvent.click(rail.getByRole("button", { name: "Sound" }));
    await screen.findByRole("option", { name: "Other microphone" });
    expect(record().hasAttribute("disabled")).toBe(true);
    expect(screen.getByText(/Microphone unavailable/)).toBeTruthy();
    expect(devices.getUserMedia).toHaveBeenCalledOnce();
    fireEvent.change(screen.getByRole("combobox", { name: /Microphone input/ }), { target: { value: "next" } });
    expect(record().hasAttribute("disabled")).toBe(false);
  },
);

it("does not offer edits to a legacy Host and localizes the limitation", () => {
  mount(false, "zh-CN");
  expect(screen.getByText(createI18n("zh-CN").t("studio.mix.upgrade"))).toBeTruthy();
  expect(screen.queryAllByRole("slider", { name: /dB/ })).toHaveLength(0);
});
it("names the failed source and clip, then requests only the affected ticket again", async () => {
  const { view, client } = mount();
  await waitFor(() => expect(view.container.querySelectorAll(".vse-viewport audio")).toHaveLength(2));
  const element = view.container.querySelector('.vse-viewport audio[src="blob:mic.wav"]') as HTMLAudioElement;
  fireEvent.error(element);
  const retry = await screen.findByRole("alert");
  expect(retry.textContent).toContain("Clip 1 · Microphone");
  fireEvent.click(within(retry).getByRole("button"));
  await waitFor(() =>
    expect(
      client.createFileStreamTicket.mock.calls.map(([, path]) => path).filter((p) => p === "mic.wav"),
    ).toHaveLength(2),
  );
  expect(client.createFileStreamTicket).toHaveBeenCalledTimes(4);
});
it("auditions only the trimmed voiceover locally and uploads just the confirmed interval", async () => {
  const track = Object.assign(new EventTarget(), { readyState: "live", stop: vi.fn() });
  const inputs = Object.assign(new EventTarget(), {
    enumerateDevices: vi.fn(async () => [{ kind: "audioinput", deviceId: "test", label: "Test microphone" }]),
    getUserMedia: vi.fn(async () => ({ getTracks: () => [track], getAudioTracks: () => [track] })),
  });
  vi.stubGlobal("navigator", { mediaDevices: inputs });
  vi.stubGlobal(
    "MediaRecorder",
    class {
      state = "inactive";
      ondataavailable?: (event: { data: Blob }) => void;
      onstop?: () => void;
      start() {
        this.state = "recording";
      }
      stop() {
        this.state = "inactive";
        this.ondataavailable?.({ data: new Blob(["synthetic"]) });
        this.onstop?.();
      }
    },
  );
  vi.stubGlobal(
    "OfflineAudioContext",
    class {
      async decodeAudioData() {
        return { sampleRate: 48000, duration: 1, getChannelData: () => new Float32Array(48000).fill(0.12, 0, 12000) };
      }
    },
  );
  const preview = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:audition");
  const { view, onRequest, client } = mount();
  const button = (name: string) => screen.getByRole("button", { name });
  await screen.findByRole("option", { name: "Test microphone" });
  fireEvent.change(screen.getByRole("combobox", { name: /Microphone input/ }), { target: { value: "test" } });
  expect(inputs.getUserMedia).not.toHaveBeenCalled();
  fireEvent.click(button("Record at playhead"));
  fireEvent.click(await screen.findByRole("button", { name: "Stop and listen" }));
  expect(inputs.getUserMedia).toHaveBeenCalledWith(
    expect.objectContaining({ audio: expect.objectContaining({ deviceId: { exact: "test" } }) }),
  );
  const trim = await screen.findByRole("slider", { name: "Source in (ms)" });
  await waitFor(() => expect(button("Replace interval").hasAttribute("disabled")).toBe(false));
  expect(screen.queryByText("No audible sound detected.")).toBeNull();
  fireEvent.change(trim, { target: { value: "250" } });
  fireEvent.change(screen.getByRole("slider", { name: "Source out (ms)" }), { target: { value: "253" } });
  fireEvent.change(screen.getByRole("slider", { name: "Timeline start (ms)" }), { target: { value: "1001" } });
  expect(screen.getByText(/00:01\.001 to 00:01\.004/)).toBeTruthy();
  fireEvent.change(screen.getByRole("slider", { name: "Source out (ms)" }), { target: { value: "750" } });
  fireEvent.change(screen.getByRole("slider", { name: "Timeline start (ms)" }), { target: { value: "1300" } });
  await waitFor(() => expect(button("Replace interval").hasAttribute("disabled")).toBe(false));
  expect(view.container.querySelector(".vse-channel audio")?.getAttribute("src")).toBe("blob:audition");
  expect(track.stop).toHaveBeenCalledOnce();
  expect(client.studioImportAsset).not.toHaveBeenCalled();
  expect(screen.getByText("No audible sound detected.")).toBeTruthy();
  const chosen = preview.mock.calls.at(-1)?.[0];
  expect(chosen).toMatchObject({ size: 48044, type: "audio/wav" });
  client.studioImportAsset.mockResolvedValueOnce({ path, kind: "audio", hasAudio: true, durationMs: 500 });
  fireEvent.click(button("Replace interval"));
  await waitFor(() => expect(screen.queryByText("Replace interval")).toBeNull());
  expect(client.studioImportAsset).toHaveBeenCalledWith("w", chosen, "voiceover.wav", expect.any(AbortSignal));
  fireEvent.click(button("Save"));
  expect(onRequest.mock.calls[0]?.[0]).toMatchObject({
    action: "save",
    timeline: { mix: { voiceovers: [{ path, startMs: 1300, inMs: 0, outMs: 500 }] } },
  });
  fireEvent.click(button("Undo"));
  expect(button("Save").hasAttribute("disabled")).toBe(true);
});
it("keeps supplied microphone IDs local and ends the trial if that device is unplugged", async () => {
  const devices = Object.assign(new EventTarget(), {
    enumerateDevices: vi.fn(async () => [{ kind: "audioinput", deviceId: "browser-id", label: "USB Mic" }]),
    getUserMedia: vi.fn(),
  });
  const track = Object.assign(new EventTarget(), { label: "USB Mic", readyState: "live", stop: vi.fn() });
  devices.getUserMedia.mockResolvedValue({ getTracks: () => [track], getAudioTracks: () => [track] });
  vi.stubGlobal("ramulusStudio", { local: true });
  vi.stubGlobal("navigator", { mediaDevices: devices });
  vi.stubGlobal(
    "AudioContext",
    class {
      createAnalyser() {
        return { fftSize: 1024 };
      }
      createMediaStreamSource() {
        return { connect: vi.fn(), disconnect: vi.fn() };
      }
      close() {
        return Promise.resolve();
      }
    },
  );
  const lost = vi.fn();
  const { result } = renderHook(() => useMicPreview(lost, true));
  expect(devices.enumerateDevices).not.toHaveBeenCalled();
  await act(async () => result.current.toggle(true, "browser-id"));
  expect(result.current.label).toBe("USB Mic");
  expect(devices.getUserMedia).toHaveBeenCalledWith({ audio: { deviceId: { exact: "browser-id" } }, video: false });
  act(() => {
    track.dispatchEvent(new Event("ended"));
  });
  expect(lost).toHaveBeenCalledOnce();
  expect(result.current.enabled).toBe(false);
  expect(track.stop).toHaveBeenCalledOnce();
});

it.each([0, 1])("replaces failed dynamics processor %i on retry without re-registering the module", async (index) => {
  const node = () => ({ connect: vi.fn((next: unknown) => next), disconnect: vi.fn(), gain: { value: 1 } });
  const ac = {
    state: "running",
    createGain: node,
    createAnalyser: node,
    close: vi.fn(),
    audioWorklet: { addModule: vi.fn(async () => {}) },
  };
  const processors: FakeProcessor[] = [];
  class FakeProcessor {
    connect = vi.fn();
    disconnect = vi.fn();
    onprocessorerror: (() => void) | null = null;
    port = { close: vi.fn() };
    constructor() {
      processors.push(this);
    }
  }
  vi.stubGlobal("AudioWorkletNode", FakeProcessor);
  const mixer = new StudioMixer(ac as unknown as AudioContext, createMixMonitor());
  const plan = { ...studioAudioPlan({}, take, clip, 0), denoise: true, ducking: true };
  const fail = vi.fn();
  await mixer.prepare(plan, fail);
  mixer.schedule(plan, [], 0);
  const broken = processors[index]!;
  const late = broken.onprocessorerror!;
  late();
  expect(fail).toHaveBeenCalledOnce();
  await mixer.prepare(plan, fail);
  mixer.schedule(plan, [], 0);
  expect(ac.audioWorklet.addModule).toHaveBeenCalledOnce();
  expect(processors).toHaveLength(3);
  expect(broken.port.close).toHaveBeenCalledOnce();
  expect(broken.onprocessorerror).toBeNull();
  expect(processors[2]!.connect).toHaveBeenCalledOnce();
  late();
  expect(fail).toHaveBeenCalledOnce();
  mixer.dispose();
  for (const processor of processors) {
    expect(processor.onprocessorerror).toBeNull();
    expect(processor.port.close).toHaveBeenCalledOnce();
  }
});

it("routes each decoder once, schedules clipped taps on resume, and measures downstream of gain", () => {
  const node = () => ({
    connect: vi.fn(),
    disconnect: vi.fn(),
    gain: { value: 1, cancelScheduledValues: vi.fn(), setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn() },
    getFloatTimeDomainData: (out: Float32Array) => out.fill(1.25),
    start: vi.fn(),
    stop: vi.fn(),
  });
  const ac = {
    destination: node(),
    currentTime: 10,
    createGain: vi.fn(node),
    createAnalyser: vi.fn(node),
    createMediaElementSource: vi.fn(node),
    createBufferSource: vi.fn(node),
    createBuffer: () => ({ getChannelData: () => new Float32Array(1920) }),
    close: vi.fn(),
  };
  const monitor = createMixMonitor();
  const mixer = new StudioMixer(ac as unknown as AudioContext, monitor);
  const routes = [
    { bus: "primary" as const, element: document.createElement("audio") },
    { bus: "system" as const, element: document.createElement("audio") },
  ];
  const plan = studioAudioPlan({ clickSound: true }, take, clip, 0, [{ ms: 100 }, { ms: 1600 }]);
  mixer.schedule(plan, routes, 1000);
  const tap = ac.createBufferSource.mock.results[0]?.value;
  expect(ac.createBufferSource).toHaveBeenCalledOnce();
  expect(tap.start).toHaveBeenCalledWith(10.6);
  expect(ac.createGain.mock.results.map((r) => r.value.gain.value)).toContain(studioAudio.secondary);
  mixer.sample();
  expect(monitor.read().output).toBe(1.25);
  mixer.pause();
  expect(tap.stop).toHaveBeenCalledTimes(2);
  expect(monitor.read().output).toBe(0);
  mixer.schedule(plan, routes, 1500, "primary");
  expect(ac.createMediaElementSource).toHaveBeenCalledTimes(2);
  expect(ac.createBufferSource).toHaveBeenCalledOnce();
  mixer.dispose();
});

const soundMix = {
  mode: "legacy" as const,
  voiceovers: [{ path, startMs: 1500, inMs: 250, outMs: 2250 }],
  background: { path, startMs: 900, inMs: 500, outMs: 6500 },
};
const soundFixture: StudioProject = {
  ...project,
  timeline: {
    ...project.timeline,
    mix: soundMix,
    clips: [
      { ...clip, endMs: 2000 },
      { ...clip, id: "b", startMs: 2000 },
    ],
  },
};
it("maps replacement and background audio to output time, retaining edit boundaries that affect playback", () => {
  const { spans } = segments([
    { ...clip, startMs: 1000, endMs: 5000, rate: 2 },
    { ...clip, id: "b", endMs: 1000 },
    { ...clip, id: "c", startMs: 4000, muted: true, locked: true },
  ]);
  const [main, system, background] = audioRows(spans, new Map([[take.id, take]]), { ...soundMix, systemMuted: true });
  expect(main?.blocks).toMatchObject([
    { source: "mic", startMs: 0, endMs: 1500, muted: false },
    { source: "voice", target: "voice-1500", startMs: 1500, endMs: 3000, locked: false, muted: false },
    { source: "voice", target: "voice-1500", startMs: 3000, endMs: 3500, locked: true, muted: true },
    { source: "mic", startMs: 3500, endMs: 5000, locked: true, muted: true },
  ]);
  expect(system?.blocks.map((b) => [b.startMs, b.endMs, b.muted])).toEqual([
    [0, 2000, true],
    [2000, 3000, true],
    [3000, 5000, true],
  ]);
  expect(background?.blocks).toMatchObject([
    { startMs: 900, endMs: 3000, muted: false },
    { startMs: 3000, endMs: 5000, muted: true },
  ]);
});
it("only draws available sound sources and preserves silence around a voiceover", () => {
  const { spans } = segments([clip]);
  const { mic: _mic, system: _system, ...screen } = take;
  const silent = { ...screen, hasAudio: false };
  expect(audioRows(spans, new Map([["t", silent]]), undefined)).toEqual([]);
  expect(audioRows(spans, new Map([["t", { ...silent, system: "s.wav" }]]), undefined)).toMatchObject([
    { bus: "system" },
  ]);
  expect(audioRows(spans, new Map([["t", { ...screen, system: screen.screen }]]), undefined)).toMatchObject([
    { bus: "primary", blocks: [{ source: "embedded" }] },
  ]);
  expect(audioRows(spans, new Map([["t", silent]]), { mode: "legacy", voiceovers: soundMix.voiceovers })).toMatchObject(
    [{ bus: "primary", blocks: [{ source: "voice", startMs: 1500, endMs: 3500 }] }],
  );
});
it("selects the exact take by keyboard, cycles channels without seeking and undoes a voice edit without deleting video", () => {
  const { view } = mount(true, "en", soundFixture);
  const get = (s: string) => view.container.querySelector(s) as HTMLElement;
  const voice = get('[data-source="voice"]');
  const ruler = get(".vse-surface");
  expect(voice.getAttribute("aria-label")).toContain("00:01.500 – 00:03.500");
  fireEvent.click(voice, { detail: 0 });
  const at = () => (screen.getByLabelText("Playhead (ms)") as HTMLInputElement).value;
  expect(at()).toBe("1500");
  expect(voice.getAttribute("aria-pressed")).toBe("true");
  const controls = get(".vse-voice-1500");
  expect(controls.hasAttribute("open")).toBe(true);
  fireEvent.keyDown(ruler, { key: "ArrowDown" });
  expect(get(".vse-lane.vse-audio-system").dataset.focused).toBe("true");
  expect(at()).toBe("1500");
  expect(get(".vse-audio-time").textContent).toBe("00:00.000 – 00:02.000 · 2s");
  fireEvent.keyDown(ruler, { key: "Delete" });
  fireEvent.keyDown(ruler, { key: "Backspace" });
  expect(view.container.querySelectorAll(".vse-lane-clip button")).toHaveLength(2);
  fireEvent.click(within(controls).getByRole("button", { name: "Restore original audio" }));
  expect(get('[data-source="voice"]')).toBeNull();
  fireEvent.keyDown(ruler, { key: "z", ctrlKey: true });
  expect(get('[data-source="voice"]')).toBeTruthy();
});
it("opens audio controls at the pointer time and cancels a cross-cut scrub cleanly", () => {
  const { view } = mount(true, "en", soundFixture);
  const get = (s: string) => view.container.querySelector(s) as HTMLElement;
  const ruler = get(".vse-surface");
  vi.spyOn(ruler, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 600, 100));
  Object.defineProperty(ruler, "setPointerCapture", { value: vi.fn() });
  const pointer = { pointerId: 4, isPrimary: true, button: 0 };
  const at = () => (screen.getByLabelText("Playhead (ms)") as HTMLInputElement).value;
  const background = get('[data-source="background"]');
  const scroll = vi.fn();
  Object.defineProperty(get('[data-mix-control="material"]'), "scrollIntoView", { value: scroll });
  fireEvent.pointerDown(background, { ...pointer, clientX: 411 });
  fireEvent.pointerUp(ruler, pointer);
  expect(at()).toBe("4110");
  expect(scroll).toHaveBeenCalledTimes(1);
  fireEvent.pointerDown(get('[data-source="voice"]'), { ...pointer, clientX: 160 });
  fireEvent.pointerMove(ruler, { ...pointer, clientX: 25 });
  expect(at()).toBe("250");
  fireEvent.pointerCancel(ruler, pointer);
  expect(at()).toBe("4110");
  expect(get(".vse-voice-1500").hasAttribute("open")).toBe(false);
  expect(background.getAttribute("aria-pressed")).toBe("true");
});
