import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ComputerSession, ComputerSettings, type ComputerTarget } from "@ramulus/core";
import { afterEach, expect, it, vi } from "vitest";
import { ComputerCoordinator, type StudioRecordingMonitor } from "./coordinator.ts";
import type { AgentToolResult, PersistentIpcClient } from "./ipc-client.ts";

const actor = { kind: "local-operator" as const, actorId: "operator" };
const target: ComputerTarget = {
  id: "window:4",
  kind: "window",
  label: "Sample",
  detail: null,
  appName: "Sample",
  windowId: 4,
  pid: 5,
  displayId: 1,
  geometryEpoch: 3,
  pixelScale: 2,
  bounds: { x: -1600, y: 10, width: 1600, height: 1200 },
  spaceId: null,
  onCurrentSpace: true,
  backgroundCapable: true,
};
const audio = {
  microphone: false,
  system_audio: false,
  application_audio: true,
  cursor_events: false,
  hide_cursor: false,
};
const outputPath = join(tmpdir(), "synthetic-take");
let coordinator: ComputerCoordinator;
afterEach(async () => {
  vi.useRealTimers();
  await coordinator.shutdown();
});

async function setup(selected = target, studioRecording = true) {
  let settings = ComputerSettings.parse({});
  const sessions = new Map<string, ComputerSession>();
  const repo = {
    computerSession: (id: string) => sessions.get(id),
    computerSessions: () => [...sessions.values()],
    saveComputerSession: (session: ComputerSession) => sessions.set(session.id, session),
    saveComputerAuditEvent: vi.fn(),
    computerSettings: () => settings,
    saveComputerSettings: (next: ComputerSettings) => {
      settings = next;
    },
    write: <T>(fn: () => T) => fn(),
  };
  const agentTool = vi.fn(
    async ({ name }: { name: string; session: string; args: Record<string, unknown> }): Promise<AgentToolResult> => ({
      structuredContent: {
        recording: name === "start_recording" || name === "get_recording_state",
        video_active: true,
        output_dir: outputPath,
        studio_generation: 14,
      },
    }),
  );
  const ipc = Object.assign(new EventEmitter(), {
    isConnected: () => true,
    helloInfo: () => ({
      capabilities: {
        targetedRecording: true,
        protectedRecording: true,
        studioRecording,
        studioApplicationAudio: true,
        studioDisplayGeometry: true,
      },
    }),
    listTargets: async () => ({ targets: [selected] }),
    privacyBlackoutSync: vi.fn(async (): Promise<{ ok?: boolean }> => ({ ok: true })),
    close: vi.fn(),
    configure: async () => ({}),
    agentTool,
  });
  coordinator = new ComputerCoordinator({
    repo: repo as never,
    ipc: ipc as unknown as PersistentIpcClient,
    dataDir: null,
    liveCredentialsEnv: {},
    liveCredentialsEnvFilePath: null,
  });
  const session = await coordinator.openSession({ targetId: selected.id, lifecycle: "task" }, actor);
  const start = (studio = audio) =>
    coordinator.record(session.id, { action: "start", studio, studioTarget: selected, outputPath }, actor);
  return { session, ipc, start, sessions };
}

it.each([{ ok: false }, {}])("withholds application audio without a positive policy receipt %j", async (reply) => {
  const { ipc, start } = await setup();
  ipc.privacyBlackoutSync.mockResolvedValue(reply);
  await expect(start()).rejects.toMatchObject({ code: "privacy_sync_failed" });
  expect(ipc.agentTool).not.toHaveBeenCalled();
});

it("never replays an uncertain start or stops another session", async () => {
  const { ipc, start, session, sessions } = await setup();
  ipc.agentTool.mockRejectedValueOnce(new Error("lost start response"));
  await expect(start()).rejects.toThrow();
  expect(ipc.agentTool.mock.calls.map(([{ name, session }]) => [name, session])).toEqual([
    ["start_recording", session.id],
    ["end_session", session.id],
  ]);
  expect(sessions.get(session.id)?.recordingPath).toBeNull();
});

it("reports an unknown outcome when owner cleanup cannot be confirmed", async () => {
  const { ipc, start } = await setup();
  ipc.agentTool.mockRejectedValue(new Error("IPC disconnected"));
  await expect(start()).rejects.toMatchObject({ code: "outcome_unknown" });
  expect(ipc.agentTool).toHaveBeenCalledTimes(2);
});

it("rejects a session target changed between selection and recording", async () => {
  const { ipc, start, session, sessions } = await setup();
  sessions.set(session.id, { ...session, target: { ...target, pid: 77 } });
  await expect(start()).rejects.toMatchObject({ code: "studio_input_unavailable" });
  expect(ipc.agentTool).not.toHaveBeenCalled();
});

it.each([true, false])(
  "blocks a screen-only Studio window take with a display mask (Studio driver %s)",
  async (studioDriver) => {
    const { session, ipc } = await setup(target, studioDriver);
    const settings = coordinator.getSettings();
    for (const displayId of [1, 2]) {
      coordinator.updateSettings(
        {
          ...settings,
          live: {
            ...settings.live,
            customRedactedRects: [{ id: "private", displayId, nx: 0, ny: 0, nw: 0.3, nh: 0.3 }],
          },
        },
        actor,
      );
      await expect(
        coordinator.record(
          session.id,
          {
            action: "start",
            studioTarget: target,
            outputPath,
            ...(studioDriver && { studio: { ...audio, application_audio: false } }),
          },
          actor,
        ),
      ).rejects.toMatchObject({ code: "studio_window_protected" });
    }
    expect(ipc.agentTool).not.toHaveBeenCalled();
  },
);

it("rechecks display masks when starting a fresh take after pause", async () => {
  const { start, session, ipc } = await setup();
  const screenOnly = { ...audio, application_audio: false };
  const dir = await mkdtemp(join(tmpdir(), "studio-pause-"));
  try {
    const video = join(dir, "recording.mp4");
    await writeFile(video, "test");
    ipc.agentTool
      .mockResolvedValueOnce({ structuredContent: { recording: true, video_active: true, output_dir: dir } })
      .mockResolvedValueOnce({ structuredContent: { recording: false, last_video_path: video } });
    await coordinator.record(
      session.id,
      { action: "start", studioTarget: target, studio: screenOnly, outputPath: dir },
      actor,
    );
    await coordinator.record(session.id, { action: "stop" }, actor);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  const settings = coordinator.getSettings();
  coordinator.updateSettings(
    {
      ...settings,
      live: {
        ...settings.live,
        customRedactedRects: [{ id: "private", displayId: 1, nx: 0, ny: 0, nw: 0.3, nh: 0.3 }],
      },
    },
    actor,
  );
  await expect(start(screenOnly)).rejects.toMatchObject({ code: "studio_window_protected" });
  expect(ipc.agentTool.mock.calls.map(([call]) => call.name)).toEqual(["start_recording", "stop_recording"]);
});

it.each([false, true])(
  "stops only the confirmed take when a window title becomes protected (moved %s)",
  async (moved) => {
    const { start, session, sessions, ipc } = await setup();
    await start({ ...audio, application_audio: false });
    const change = (label: string) =>
      ipc.emit("targets.changed", { targets: [{ ...target, label }], geometryEpoch: 3 });
    change("Ordinary document");
    expect(ipc.agentTool).toHaveBeenCalledOnce();
    ipc.emit("targets.changed", {
      targets: [
        {
          ...target,
          label: "Private document — KEYCHAIN ACCESS",
          ...(moved && { bounds: { ...target.bounds, x: -1500 } }),
        },
      ],
      geometryEpoch: 3,
    });
    await vi.waitFor(() => expect(sessions.get(session.id)?.recordingPath).toBeNull());
    expect(ipc.agentTool.mock.calls[1]?.[0]).toEqual({
      name: "stop_recording",
      session: session.id,
      args: { studio_generation: 14 },
    });
    expect(sessions.get(session.id)?.target.label).toBe(target.label);
  },
);

it("ends a pending Studio start when a title becomes protected before the receipt", async () => {
  const { start, session, ipc } = await setup();
  ipc.agentTool.mockImplementationOnce(async () => {
    ipc.emit("targets.changed", { targets: [{ ...target, label: "Bitwarden vault" }], geometryEpoch: 3 });
    return {
      structuredContent: { recording: true, video_active: true, output_dir: outputPath, studio_generation: 14 },
    };
  });
  await expect(start({ ...audio, application_audio: false })).rejects.toMatchObject({
    code: "studio_window_protected",
  });
  expect(ipc.agentTool.mock.calls[1]?.[0]).toMatchObject({ name: "end_session", session: session.id });
});

it("binds crop coordinates to the selected negative-origin display", async () => {
  const display = { ...target, kind: "display" as const, id: "primary", windowId: null, pid: null };
  const { ipc, start } = await setup(display);
  const region = { x: 400, y: 300, width: 800, height: 600 };
  const studio = { ...audio, application_audio: false, region };
  await start(studio);
  expect(ipc.agentTool.mock.calls[0]?.[0].args).toMatchObject({
    video_options: {
      target: { kind: "display", display_id: 1 },
      studio: { region, expected_display: { ...target.bounds, pixel_scale: 2 } },
    },
  });
});

it("ends application audio when policy changes during native start", async () => {
  const { ipc, start, session } = await setup();
  ipc.agentTool.mockImplementationOnce(async () => {
    const settings = coordinator.getSettings();
    coordinator.updateSettings({ ...settings, live: { ...settings.live, blackoutMode: "off" } }, actor);
    return { structuredContent: { recording: true, video_active: true, output_dir: outputPath } };
  });
  await expect(start()).rejects.toMatchObject({ code: "recording_unavailable" });
  expect(ipc.agentTool.mock.calls[1]?.[0]).toMatchObject({ name: "end_session", session: session.id });
});

it("stops the confirmed generation if a changed policy cannot reach the daemon", async () => {
  const { ipc, start, session, sessions } = await setup();
  await start();
  ipc.privacyBlackoutSync.mockResolvedValue({ ok: false });
  const settings = coordinator.getSettings();
  coordinator.updateSettings(
    { ...settings, safety: { ...settings.safety, sensitiveAppBlocklist: ["com.example.restricted"] } },
    actor,
  );
  await vi.waitFor(() => expect(sessions.get(session.id)?.recordingPath).toBeNull());
  expect(ipc.agentTool.mock.calls[1]?.[0]).toEqual({
    name: "stop_recording",
    session: session.id,
    args: { studio_generation: 14 },
  });
  await expect(start()).rejects.toMatchObject({ code: "privacy_sync_failed" });
  expect(ipc.agentTool).toHaveBeenCalledTimes(2);
});

it("does not adopt a receipt from another output directory", async () => {
  const { ipc, start, session } = await setup();
  ipc.agentTool.mockResolvedValueOnce({
    structuredContent: { recording: true, video_active: true, output_dir: "other" },
  });
  await expect(start()).rejects.toMatchObject({ code: "recording_unavailable" });
  expect(ipc.agentTool.mock.calls[1]?.[0]).toMatchObject({ name: "end_session", session: session.id });
});

it("preserves the native geometry error and withholds private diagnostics", async () => {
  const display = { ...target, kind: "display" as const, id: "primary", windowId: null, pid: null };
  const { ipc, start } = await setup(display);
  const studio = { ...audio, application_audio: false, region: { x: 1, y: 1, width: 40, height: 32 } };
  ipc.agentTool.mockResolvedValueOnce({
    isError: true,
    content: [{ type: "text", text: "private window name" }],
    structuredContent: { started: false, code: "studio_region_changed" },
  });
  await expect(start(studio)).rejects.toMatchObject({
    code: "studio_region_changed",
    message: "studio_region_changed",
    status: 409,
  });
  expect(ipc.agentTool).toHaveBeenCalledOnce();
});

it.each(["studio", "targeted-only"])("keeps an idle %s take alive across both native 300s sweeps", async (mode) => {
  vi.useFakeTimers();
  const { start, session, ipc } = await setup(target, mode === "studio");
  let runtimeActivity = Date.now();
  let ownerActivity = runtimeActivity;
  ipc.agentTool.mockImplementation(async ({ session: owner }) => {
    runtimeActivity = Date.now();
    if (owner === session.id) ownerActivity = runtimeActivity;
    return { structuredContent: { recording: true, video_active: true, output_dir: outputPath } };
  });
  if (mode === "studio") await start();
  else {
    await coordinator.record(session.id, { action: "start", studioTarget: target, outputPath }, actor);
    expect(ipc.agentTool.mock.calls[0]?.[0].args.video_options).not.toHaveProperty("studio");
  }
  // DriverRuntime sweeps the owner and runtime independently every 30 seconds.
  for (let sweep = 1; sweep <= 120; sweep++) {
    await vi.advanceTimersByTimeAsync(30_000);
    expect(Date.now() - ownerActivity, `owner idle at ${sweep * 30}s`).toBeLessThan(300_000);
    expect(Date.now() - runtimeActivity).toBeLessThan(300_000);
  }
  expect(await coordinator.sweepIdleSessions({ taskCloseAfterMs: 1 })).toEqual({ closed: 0 });
  expect(ipc.agentTool).toHaveBeenCalledTimes(121);
  for (const [query] of ipc.agentTool.mock.calls.slice(1)) {
    expect(query).toEqual({ name: "get_recording_state", session: session.id, args: {} });
  }
  ipc.emit("disconnected");
  const calls = ipc.agentTool.mock.calls.length;
  await vi.advanceTimersByTimeAsync(360_000);
  expect(ipc.agentTool).toHaveBeenCalledTimes(calls);
});

it.each([
  { change: {}, valid: true },
  { change: { studio_generation: 15 }, valid: false },
  { change: { studio_generation: undefined }, valid: false },
  { change: { owner: "other" }, valid: false },
  { change: { video_active: true }, valid: false },
  { change: { studio_interruption: "private diagnostic" }, valid: false },
  { change: { output_dir: "elsewhere" }, valid: false },
])("only accepts an interrupted writer bound to the exact active Studio take ($change)", async ({ change, valid }) => {
  vi.useFakeTimers();
  const { ipc, session, sessions } = await setup();
  const studioMonitor = {};
  const receipt = {
    recording: true,
    video_active: true,
    output_dir: outputPath,
    owner: "original",
    studio_generation: 14,
  };
  ipc.agentTool.mockResolvedValueOnce({ structuredContent: receipt });
  await coordinator.record(
    session.id,
    { action: "start", studio: audio, studioTarget: target, studioMonitor, outputPath },
    actor,
  );
  expect(ipc.agentTool.mock.calls[0]?.[0].args).not.toHaveProperty("studioMonitor");
  ipc.agentTool.mockResolvedValueOnce({
    structuredContent: { ...receipt, video_active: false, studio_interruption: "microphone", ...change },
  });
  await vi.advanceTimersByTimeAsync(30_000);
  expect(studioMonitor).toEqual(valid ? { interruption: "microphone" } : {});
  if (valid) {
    await vi.advanceTimersByTimeAsync(300_000);
    expect(ipc.agentTool).toHaveBeenCalledTimes(2);
    expect(sessions.get(session.id)?.recordingPath).toBe(outputPath);
    ipc.agentTool.mockResolvedValueOnce({ isError: true, structuredContent: { recording: false } });
    await expect(coordinator.record(session.id, { action: "stop" }, actor)).rejects.toThrow();
    expect(ipc.agentTool.mock.calls.at(-1)?.[0]).toEqual({
      name: "stop_recording",
      session: session.id,
      args: { studio_generation: 14 },
    });
    expect(sessions.get(session.id)?.recordingPath).toBeNull();
  }
});

it("rejects a late Studio stop even when a new take reuses the same session and path", async () => {
  const { ipc, session, sessions } = await setup();
  const monitor = {};
  const start = (studioMonitor: StudioRecordingMonitor) =>
    coordinator.record(
      session.id,
      { action: "start", studio: audio, studioTarget: target, studioMonitor, outputPath },
      actor,
    );
  await start(monitor);
  await expect(coordinator.record(session.id, { action: "stop" }, actor)).rejects.toMatchObject({
    code: "recording_unavailable",
  });
  await start({});
  await expect(coordinator.record(session.id, { action: "stop", studioMonitor: monitor }, actor)).rejects.toMatchObject(
    { code: "recording_not_active" },
  );
  expect(ipc.agentTool.mock.calls.map(([{ name }]) => name)).toEqual([
    "start_recording",
    "stop_recording",
    "start_recording",
  ]);
  expect(sessions.get(session.id)?.recordingPath).toBe(outputPath);
});

it("leaves ordinary Computer recording idle safety intact", async () => {
  vi.useFakeTimers();
  const { ipc, session } = await setup();
  await coordinator.record(session.id, { action: "start", outputPath }, actor);
  await vi.advanceTimersByTimeAsync(360_000);
  expect(ipc.agentTool).toHaveBeenCalledOnce();
});

it("ignores a late idle check after stop and replacement", async () => {
  vi.useFakeTimers();
  const { ipc, start, session, sessions } = await setup();
  await start();
  let reply!: (result: AgentToolResult) => void;
  ipc.agentTool.mockImplementationOnce(
    () =>
      new Promise<AgentToolResult>((resolve) => {
        reply = resolve;
      }),
  );
  await vi.advanceTimersByTimeAsync(30_000);
  expect(ipc.agentTool.mock.calls.at(-1)?.[0].name).toBe("get_recording_state");
  // No synthetic MP4 exists, but the daemon confirms the recorder stopped.
  await expect(coordinator.record(session.id, { action: "stop" }, actor)).rejects.toMatchObject({
    code: "recording_unavailable",
  });
  await start();
  reply({ structuredContent: { recording: false } });
  await vi.advanceTimersByTimeAsync(30_000);
  expect(sessions.get(session.id)?.recordingPath).toBe(outputPath);
  expect(ipc.agentTool.mock.calls.map(([{ name }]) => name)).toEqual([
    "start_recording",
    "get_recording_state",
    "stop_recording",
    "start_recording",
    "get_recording_state",
  ]);
});

it.each([{ recording: false }, { recording: true, output_dir: "elsewhere" }, { recording: true, owner: "other" }])(
  "retires only the original Studio take when native state changes %j",
  async (changed) => {
    vi.useFakeTimers();
    const { ipc, start, session, sessions } = await setup();
    const receipt = { recording: true, video_active: true, output_dir: outputPath, owner: "original" };
    ipc.agentTool.mockResolvedValueOnce({ structuredContent: receipt });
    await start();
    ipc.agentTool.mockResolvedValueOnce({ structuredContent: { ...receipt, ...changed } });
    await vi.advanceTimersByTimeAsync(360_000);
    expect(ipc.agentTool.mock.calls.map(([{ name }]) => name)).toEqual(["start_recording", "get_recording_state"]);
    expect(sessions.get(session.id)?.recordingPath).toBeNull();
  },
);

it("bounds failed state checks without claiming a stop or sending a new argument to old drivers", async () => {
  vi.useFakeTimers();
  const { ipc, start, session, sessions } = await setup();
  ipc.agentTool.mockResolvedValueOnce({
    structuredContent: { recording: true, video_active: true, output_dir: outputPath },
  });
  await start();
  ipc.agentTool.mockRejectedValueOnce(new Error("lost state")).mockResolvedValueOnce({ isError: true });
  await vi.advanceTimersByTimeAsync(360_000);
  expect(ipc.agentTool).toHaveBeenCalledTimes(3);
  expect(sessions.get(session.id)?.recordingPath).toBe(outputPath);
  await expect(coordinator.record(session.id, { action: "stop" }, actor)).rejects.toMatchObject({
    code: "recording_unavailable",
  });
  expect(ipc.agentTool.mock.calls.at(-1)?.[0]).toEqual({ name: "stop_recording", session: session.id, args: {} });
});
