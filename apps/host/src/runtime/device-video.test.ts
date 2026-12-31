import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { emulatorDisplay } from "./device-video.ts";
import { controlDevice, SimulatorScreens } from "./native-devices.ts";

const portrait =
  "Viewport INTERNAL: displayId=0, orientation=0, logicalFrame=[0, 0, 1080, 2400], deviceSize=[1080, 2400]";
it("validates default display geometry before mapping pixels into input space", () => {
  expect(emulatorDisplay(portrait)).toEqual({ rotation: 0, width: 1080, height: 2400 });
  expect(
    emulatorDisplay(portrait.replace("orientation=0", "orientation=3").replaceAll("1080, 2400", "2400, 1080")),
  ).toEqual({ rotation: 3, width: 1080, height: 2400 });
  for (const bad of [
    "",
    portrait.replace("Id=0", "Id=1"),
    portrait.replace("orientation=0", "orientation=4"),
    portrait.replace("1080", "720"),
  ])
    expect(() => emulatorDisplay(bad)).toThrow();
});
it.runIf(process.platform !== "win32")(
  "checks identity and shares the producer without stopping another owner's capture",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "device-video-"));
    const adb = join(dir, "adb"),
      binary = join(dir, "encoder"),
      log = join(dir, "calls");
    const screens = new SimulatorScreens();
    const streams = screens.videos;
    const target = {
      id: "android:7:emulator-5554",
      avd: "Phone",
      serial: "emulator-5554",
      transport: ["-t", "7"],
      adb,
      binary,
      env: { PATH: `${dir}:${process.env.PATH}`, LOG: log, EGL: "emulation" },
    };
    const request = new AbortController();
    const clock = vi.spyOn(performance, "now");
    try {
      writeFileSync(
        adb,
        `#!/bin/sh
echo "$*" >> "$LOG"
case "$*" in
"-s emulator-5554 emu avd name") echo Phone;;
"-s emulator-5554 emu screenrecord webrtc start 60") echo videmulator5554;;
"-s emulator-5554 emu screenrecord webrtc stop") echo OK;;
"-t 7 shell getprop ro.hardware.egl && dumpsys input"*) echo "$EGL"; echo '${portrait}';;
"-t 7 shell dumpsys input"*) echo '${portrait}';;
"-t 7 shell -T "*)
  echo ready
  while read -r seq action; do
    echo "record $action" >> "$LOG"
    echo "$seq"
  done;;
*) exit 2;;
esac`,
        { mode: 0o755 },
      );
      writeFileSync(
        binary,
        `#!/usr/bin/env node
require("node:fs").appendFileSync(process.env.LOG,"encoder "+process.argv.slice(2).join(" ")+"\\n")
if(process.env.MISSING && !require("node:fs").readFileSync(process.env.LOG,"utf8").includes("webrtc start")) process.exit(3)
function key(){process.stdout.write(Buffer.from("0000000401000000000000000000000100000165","hex"))}
key();process.stdin.on("data", chunk => {
  require("node:fs").appendFileSync(process.env.LOG,"keys "+chunk.toString()+"\\n")
  key()
});
`,
        { mode: 0o755 },
      );
      await expect(streams.open({ ...target, avd: "Wrong" }, request.signal)).rejects.toThrow();
      for (const egl of ["angle", "", "unknown"]) {
        const unsupported = { ...target, env: { ...target.env, EGL: egl, MISSING: "1" } };
        const inactive = (await streams.open(unsupported, request.signal)).getReader();
        expect((await inactive.read()).done).toBe(true);
      }
      expect(readFileSync(log, "utf8")).not.toMatch(/encoder |screenrecord|shell -T/);
      // Join just after an IDR. The static producer emits no further data
      // until explicitly requested. Two late readers share one request.
      clock.mockReturnValue(50);
      const a = (await streams.open(target, request.signal)).getReader();
      expect((await a.read()).value?.[4]).toBe(1);
      // A reader can close again before the throttle expires. The
      // remaining viewer already has the picture and needs no refresh.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const canceled = (await streams.open(target, request.signal)).getReader();
        await canceled.cancel();
        clock.mockReturnValue(251);
        await vi.advanceTimersByTimeAsync(201);
      } finally {
        vi.useRealTimers();
      }
      clock.mockReturnValue(50);
      const b = (await streams.open(target, request.signal)).getReader();
      const c = (await streams.open(target, request.signal)).getReader();
      clock.mockRestore();
      await a.cancel();
      const deadline = setTimeout(() => request.abort(), 1500);
      try {
        const bFrame = (await b.read()).value;
        const cFrame = (await c.read()).value;
        expect(bFrame?.[4]).toBe(1);
        expect(cFrame?.[4]).toBe(1);
        expect(bFrame).not.toBe(cFrame);
        expect(bFrame?.buffer).not.toBe(cFrame?.buffer);
        if (bFrame && cFrame) {
          structuredClone(bFrame.buffer, { transfer: [bFrame.buffer] });
          expect(bFrame.byteLength).toBe(0);
          expect(cFrame.byteLength).toBeGreaterThan(16);
        }
      } finally {
        clearTimeout(deadline);
      }
      await c.cancel();
      const args = ["tap", "1", "2"];
      await vi.waitFor(async () => {
        const ready = streams.input(target.env, target.id, adb, args, 1000);
        expect(ready).toBeDefined();
        await ready;
      });
      expect(streams.input(target.env, "android:8:emulator-5554", adb, args, 1000)).toBeUndefined();
      expect(streams.input(target.env, target.id, binary, args, 1000)).toBeUndefined();
      expect(streams.input({ ...target.env, ADB_SERVER_SOCKET: "other" }, target.id, adb, args, 1000)).toBeUndefined();
      expect(await controlDevice(target.env, { kind: "key", id: target.id, key: "home" }, screens)).toBe("ok");
      request.abort();
      expect(streams.input(target.env, target.id, adb, args, 1000)).toBeUndefined();
      expect((await b.read()).done).toBe(true);
      await b.closed;
      const calls = readFileSync(log, "utf8");
      expect(calls.match(/^keys .*$/gm)).toEqual(["keys K"]);
      expect(calls.match(/^record .*$/gm)).toEqual([
        "record check",
        "record tap 1 2",
        "record check",
        "record keyevent 3",
      ]);
      expect(calls.match(/encoder --android-emulator-video 5554 1080 2400/g)).toHaveLength(1);
      expect(calls.match(/getprop ro\.hardware\.egl/g)).toHaveLength(4);
      expect(calls).not.toContain("screenrecord");

      const owner = new AbortController();
      const created = { ...target, env: { ...target.env, MISSING: "1" } };
      const reader = (await streams.open(created, owner.signal)).getReader();
      expect((await reader.read()).value?.[4]).toBe(1);
      await reader.cancel();
      await vi.waitFor(() => expect(readFileSync(log, "utf8")).toContain("webrtc stop"), { timeout: 3000 });
      const final = readFileSync(log, "utf8");
      expect(final.match(/webrtc start 60/g)).toHaveLength(1);
      expect(final.match(/webrtc stop/g)).toHaveLength(1);
    } finally {
      clock.mockRestore();
      request.abort();
      rmSync(dir, { recursive: true, force: true });
    }
  },
  10000,
);
