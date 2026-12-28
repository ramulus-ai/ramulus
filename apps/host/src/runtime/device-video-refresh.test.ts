import { channel } from "node:diagnostics_channel";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { DeviceVideos } from "./device-video.ts";

const { spawn, dispatch, run } = vi.hoisted(() => ({ spawn: vi.fn(), dispatch: vi.fn(), run: vi.fn() }));
vi.mock("node:child_process", async (load) => ({ ...(await load<typeof import("node:child_process")>()), spawn }));
vi.mock("./native-tools.ts", () => ({ nativeRun: run }));
vi.mock("./device-input.ts", () => ({ openDeviceInput: () => dispatch }));

const portrait =
  "Viewport INTERNAL: displayId=0, orientation=0, logicalFrame=[0, 0, 1080, 2400], deviceSize=[1080, 2400]";
const target = {
  id: "android:7:emulator-5554",
  avd: "Phone",
  serial: "emulator-5554",
  transport: ["-t", "7"],
  adb: "adb",
  binary: "encoder",
  env: {},
};
const diagnostics = channel("ramulus.device.video");
const events = vi.fn();
let request: AbortController;
afterEach(() => {
  request?.abort();
  diagnostics.unsubscribe(events);
  vi.useRealTimers();
  vi.resetAllMocks();
});

async function start() {
  vi.useFakeTimers();
  diagnostics.subscribe(events);
  request = new AbortController();
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stdin: new PassThrough(),
    exitCode: null,
    signalCode: null as NodeJS.Signals | null,
    kill: vi.fn(() => {
      child.signalCode = "SIGKILL";
      child.stdout.end();
      child.emit("close", null, child.signalCode);
    }),
  });
  spawn.mockReturnValue(child);
  dispatch.mockResolvedValue(undefined);
  let finish: (next: string) => void;
  run
    .mockResolvedValueOnce(Buffer.from("Phone"))
    .mockResolvedValueOnce(Buffer.from(`emulation\n${portrait}`))
    .mockImplementation(
      (_env, _file, _args, { timeout, signal }) =>
        new Promise<Buffer>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("interrupted")), timeout);
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              reject(new Error("interrupted"));
            },
            { once: true },
          );
          finish = (next) => {
            clearTimeout(timer);
            resolve(Buffer.from(next));
          };
        }),
    );
  const videos = new DeviceVideos();
  const reader = (await videos.open(target, request.signal)).getReader();
  const send = async (key: boolean) => {
    const packet = Buffer.from("0000000401000000000000000000000100000165", "hex");
    packet[4] = key ? 1 : 0;
    child.stdout.write(packet);
    await vi.advanceTimersByTimeAsync(0);
  };
  await send(true);
  expect((await reader.read()).value?.[4]).toBe(1);
  const input = (...args: string[]) => videos.input(target.env, target.id, target.adb, args, 1000);
  return {
    videos,
    child,
    reader,
    send,
    input,
    finish: async (next: string) => {
      finish(next);
      await vi.advanceTimersByTimeAsync(0);
    },
  };
}

it("holds frames during a slow display check and resumes both readers at the rotated keyframe", async () => {
  const { videos, child, reader, send, input, finish } = await start();
  await vi.advanceTimersByTimeAsync(3299);
  await send(false);
  expect((await reader.read()).value?.[4]).toBe(0);
  await input("tap", "20", "100");
  expect(dispatch).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect(events.mock.calls.map(([event]) => event)).toEqual([{ event: "display-late" }]);
  videos.rotate(target.id);
  expect(run).toHaveBeenCalledTimes(3);
  expect(run.mock.calls[2]?.[2].slice(0, 3)).toEqual(["-t", "7", "shell"]);
  run.mockResolvedValueOnce(Buffer.from("Phone"));
  const other = (await videos.open(target, request.signal)).getReader();
  await send(false);
  await send(true);
  expect(child.stdin.read()).toBeNull();
  await expect(input("tap", "20", "100")).rejects.toThrow("unavailable");
  await expect(input("motionevent", "MOVE", "20", "100")).rejects.toThrow("unavailable");
  await input("motionevent", "CANCEL", "20", "100");
  expect(dispatch).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(350);
  await finish(portrait.replace("orientation=0", "orientation=3").replaceAll("1080, 2400", "2400, 1080"));
  expect(child.stdin.read()?.toString()).toBe("K");
  await send(false);
  await expect(input("swipe", "2", "2", "1", "1", "300")).rejects.toThrow("unavailable");
  await send(true);
  for (const viewer of [reader, other]) expect((await viewer.read()).value?.[4]).toBe(7);
  expect(events.mock.calls.at(-1)?.[0]).toEqual({ event: "display-resumed" });
  await input("tap", "20", "100");
  expect(dispatch).toHaveBeenCalledTimes(3);
  expect(spawn).toHaveBeenCalledOnce();
  expect(child.kill).not.toHaveBeenCalled();
});

it("requests a new reference even with unchanged geometry and a previously outstanding request", async () => {
  const { videos, child, reader, send, input, finish } = await start();
  await vi.advanceTimersByTimeAsync(3250);
  run.mockResolvedValueOnce(Buffer.from("Phone"));
  const other = (await videos.open(target, request.signal)).getReader();
  await vi.advanceTimersByTimeAsync(50);
  expect(child.stdin.read()?.toString()).toBe("K");
  await send(true);
  await finish(portrait);
  expect(child.stdin.read()?.toString()).toBe("K");
  await send(false);
  await expect(input("tap", "0", "0")).rejects.toThrow("unavailable");
  await send(true);
  for (const viewer of [reader, other]) expect((await viewer.read()).value?.[4]).toBe(1);
  await send(false);
  expect((await reader.read()).value?.[4]).toBe(0);
  expect(spawn).toHaveBeenCalledOnce();
});

it.each(["timeout", "invalid", "resized", "cancel"] as const)(
  "ends the stream on %s during a slow display check",
  async (reason) => {
    const { reader, child, finish } = await start();
    await vi.advanceTimersByTimeAsync(3300);
    if (reason === "timeout") await vi.advanceTimersByTimeAsync(1200);
    else if (reason === "cancel") request.abort();
    else await finish(reason === "invalid" ? "" : portrait.replaceAll("1080", "720"));
    expect((await reader.read()).done).toBe(true);
    expect(child.kill).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(child.stdin.read()).toBeNull();
    const stopped = {
      timeout: "display-timeout",
      invalid: "display-check",
      resized: "display-changed",
      cancel: "no-readers",
    };
    expect(events.mock.calls.map(([e]) => e)).toEqual([
      { event: "display-late" },
      { event: "stopped", reason: stopped[reason] },
    ]);
  },
);
