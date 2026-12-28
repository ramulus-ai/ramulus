import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NativeRequest } from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { androidApps } from "./device-apps.ts";
import { changeSnapshot, parseSnapshots } from "./device-snapshots.ts";
import * as deviceReads from "./native-devices.ts";
import {
  androidDevices,
  controlDevice,
  inventory,
  readDevice,
  SimulatorScreens,
  simulators,
} from "./native-devices.ts";
import { installNative, installPlans } from "./native-installer.ts";
import { NativeOperations } from "./native-operations.ts";

const roots: string[] = [];
function temporary() {
  const root = mkdtempSync(join(tmpdir(), "native-devices-"));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
describe("native device contracts", () => {
  it("verifies named snapshots, never overwrites an existing one and never replays a restore", async () => {
    const rows = (...names: string[]) =>
      [
        "List of snapshots present on all disks:",
        "ID   TAG    VM SIZE   DATE   VM CLOCK",
        ...names.map((name) => `--  ${name}     68M 2026-12-27 22:09:47   00:00:58.383`),
        "OK",
      ].join("\r\n");
    expect(parseSnapshots(rows("Demo", "default_boot", "invalid name", "../outside"))).toEqual({
      snapshots: [{ name: "Demo", savedAt: Date.parse("2026-12-27T22:09:47") }],
    });
    expect(() => parseSnapshots("KO: unavailable")).toThrow();
    const action = {
      id: "android:4:emulator-5586",
      kind: "snapshot",
      avd: "Phone",
      name: "Demo",
      operation: "save",
    } as const;
    const command = vi.fn().mockResolvedValueOnce(rows("Demo"));
    expect(await changeSnapshot(action, command)).toBe("unavailable");
    expect(command).toHaveBeenCalledTimes(1);
    command
      .mockResolvedValueOnce("There is no snapshot available.\nOK")
      .mockResolvedValueOnce("OK")
      .mockResolvedValueOnce(rows("Demo"));
    expect(await changeSnapshot(action, command)).toBe("ok");
    command.mockResolvedValueOnce(rows("Demo")).mockResolvedValueOnce("OK").mockResolvedValueOnce("Other\nOK");
    expect(await changeSnapshot({ ...action, operation: "load" }, command)).toBe("unknown");
    expect(command.mock.calls.filter(([kind]) => kind === "load")).toHaveLength(1);
    command.mockResolvedValueOnce(rows("Demo")).mockResolvedValueOnce("OK").mockResolvedValueOnce(rows());
    expect(await changeSnapshot({ ...action, operation: "delete" }, command)).toBe("ok");
    for (const name of ["../x", "default_boot", "bad\nname", "-all", "a b"])
      expect(
        NativeRequest.safeParse({ instance: randomUUID(), commandId: `c-${randomUUID()}`, action: { ...action, name } })
          .success,
      ).toBe(false);
  });
  it.runIf(process.platform !== "win32")(
    "restricts snapshot reads to the verified emulator and transport",
    async () => {
      const dir = temporary();
      const env = { PATH: dir, HOME: dir, DEVELOPER_DIR: dir };
      writeFileSync(
        join(dir, "adb"),
        `#!/bin/sh
case "$*" in
"devices -l") echo "emulator-5554 device transport_id:2"; echo "phone device transport_id:3";;
"-s emulator-5554 emu avd name") echo "Demo"; echo "OK";;
"-s emulator-5554 emu avd snapshot list") echo "There is no snapshot available."; echo "OK";;
*) exit 1;;
esac`,
        { mode: 0o755 },
      );
      const read = (id: string, avd: string) => readDevice(env, { kind: "snapshots", id, avd });
      await expect(read("android:2:emulator-5554", "Demo")).resolves.toEqual({ snapshots: [] });
      await expect(read("android:2:emulator-5554", "Other")).rejects.toThrow("unavailable");
      await expect(read("android:5:emulator-5554", "Demo")).rejects.toThrow("unavailable");
      await expect(read("android:3:phone", "Demo")).rejects.toThrow("unavailable");
    },
  );
  it("distinguishes transports, real connection states and missing permissions", () => {
    const rows = androidDevices(
      [
        "List of devices attached",
        "emulator-5554 device product:sdk model:Pixel_Tablet transport_id:2",
        "192.0.2.1:5555 offline transport_id:9",
        "B unauthorized transport_id:7",
        "C device",
        "-option device transport_id:3",
        "?? no permissions",
      ].join("\n"),
    );
    expect(rows.map((d) => d.state)).toEqual(["ready", "offline", "unauthorized", "offline"]);
    expect(rows[0]).toMatchObject({ id: "android:2:emulator-5554", name: "Pixel Tablet" });
  });
  it("finishes fast input with a single request", async () => {
    const ops = new NativeOperations(async () => "ok");
    const request = {
      instance: ops.instance,
      commandId: `c-${randomUUID()}`,
      action: { kind: "key", key: "home", id: "abc" },
    } as const;
    expect((await ops.submit(request)).state).toBe("ok");
  });
  it.runIf(process.platform !== "win32")("uses -s for console names even with multiple running AVDs", async () => {
    const dir = temporary();
    writeFileSync(
      join(dir, "adb"),
      `#!/bin/sh
case "$*" in
"devices -l") echo "emulator-5554 device transport_id:2"
 echo "emulator-5556 device transport_id:4";;
"-s emulator-5554 emu avd name") printf 'RamulusA\\r\\nOK\\r\\n';;
"-s emulator-5556 emu avd name") printf 'RamulusB\\r\\nOK\\r\\n';;
"-t 2 shell getprop sys.boot_completed"|"-t 4 shell getprop sys.boot_completed") echo 1;;
*) exit 1;;
esac`,
      { mode: 0o755 },
    );
    const snapshot = await inventory({ PATH: dir, HOME: dir, DEVELOPER_DIR: dir }, "test");
    expect(snapshot.devices.filter((d) => d.kind === "android").map((d) => d.avd)).toEqual(["RamulusA", "RamulusB"]);
  });
  it.runIf(process.platform !== "win32")(
    "matches a booted AVD and verifies shutdown even if the console closes first",
    async () => {
      const root = temporary();
      const env = { HOME: root, PATH: root, DEVELOPER_DIR: root };
      writeFileSync(
        join(root, "emulator"),
        `#!/bin/sh
if [ "$1" = "-list-avds" ]; then echo TestPhone; exit; fi
echo "$*" >> "$HOME/launches"
[ "$1 $2" = "-avd TestPhone" ] && echo "ready" > "$HOME/state"`,
        { mode: 0o755 },
      );
      writeFileSync(
        join(root, "adb"),
        `#!/bin/sh
echo "$@" >> "$HOME/calls"
case "$*" in
"devices -l")
  if [ -f "$HOME/state" ]; then
    read state < "$HOME/state"
    case "$state" in
      ready) echo "emulator-5554 device transport_id:6";;
      closing) echo offline > "$HOME/state"; exit 1;;
      offline) echo "emulator-5554 offline transport_id:7"; echo stopped > "$HOME/state";;
    esac
  fi
  echo "emulator-5556 device transport_id:2";;
"-s emulator-5554 emu avd name") echo TestPhone;;
"-s emulator-5556 emu avd name") echo TestTablet;;
"-t 2 shell getprop ro.build.version.sdk") echo 36;;
"-t 6 shell getprop sys.boot_completed"|"-t 2 shell getprop sys.boot_completed") echo 1;;
"-s emulator-5554 emu kill") echo closing > "$HOME/state"; exit 1;;
*) exit 1;;
esac`,
        { mode: 0o755 },
      );
      const id = "avd:TestPhone";
      const erase = { kind: "erase", id, confirmName: "TestPhone" } as const;
      expect(await controlDevice(env, { ...erase, confirmName: "TestTablet" })).toBe("unavailable");
      expect(await controlDevice(env, { kind: "start", id })).toBe("ok");
      expect(await controlDevice(env, erase)).toBe("unavailable");
      expect(await controlDevice(env, { kind: "stop", id: "android:6:emulator-5554" })).toBe("ok");
      expect(readFileSync(join(root, "state"), "utf8").trim()).toBe("stopped");
      expect(
        readFileSync(join(root, "calls"), "utf8")
          .split("\n")
          .filter((c) => c.endsWith("emu kill")),
      ).toEqual(["-s emulator-5554 emu kill"]);
      const after = await inventory(env, "test");
      expect(after.devices).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: "TestPhone", state: "stopped" }),
          expect.objectContaining({ name: "TestTablet", state: "ready", androidApi: 36 }),
        ]),
      );
      expect(await controlDevice(env, { kind: "coldBoot", id })).toBe("ok");
      writeFileSync(join(root, "state"), "stopped");
      expect(await controlDevice(env, erase)).toBe("ok");
      const launches = readFileSync(join(root, "launches"), "utf8").trim().split("\n");
      expect(launches).toHaveLength(3);
      expect(launches[0]).not.toMatch(/no-snapshot-load|wipe-data/);
      expect(launches[1]).toContain("-no-snapshot-load");
      expect(launches[1]).not.toContain("-wipe-data");
      expect(launches[2]).toContain("-no-snapshot-load -wipe-data");
    },
    25000,
  );

  it.runIf(process.platform !== "win32")(
    "targets the current Android transport and checks the app allowlist before mutations",
    async () => {
      const root = temporary();
      const env = { HOME: root, PATH: root, ANDROID_HOME: root, DEVELOPER_DIR: root };
      const id = "android:8:Demo";
      writeFileSync(
        join(root, "adb"),
        `#!/bin/sh
echo "$*" >> "$HOME/calls"
case "$*" in
"devices -l") echo "Demo device transport_id:8";;
"-t 8 shell pm list packages -3 --user current") printf 'package:dev.ramulus.sample\\npackage:bad;name\\n';;
"-t 8 shell cmd package resolve-activity --brief --user current "*"-p dev.ramulus.sample") /bin/cat "$HOME/component";;
"-t 8 shell am start --user current "*"-n dev.ramulus.sample/.Main") echo Starting;;
"-t 8 shell pm clear --user current dev.ramulus.sample") echo Success;;
"-t 8 shell wm user-rotation lock 1"|"-t 8 shell input text hello%sworld"|"-t 8 shell input keyevent 24") exit 0;;
"-t 8 install -r --user current "*) [ -s "$7" ] || exit 1; echo Success;;
*) exit 1;;
esac`,
        { mode: 0o755 },
      );
      expect(await readDevice(env, { kind: "apps", id })).toEqual({ apps: ["dev.ramulus.sample"] });
      const launch = { kind: "app", id, operation: "launch", appId: "dev.ramulus.sample" } as const;
      for (const component of ["com.other/.Main", "dev.ramulus.sample/.Main;whoami", "No activity found"]) {
        writeFileSync(join(root, "component"), component);
        expect(await controlDevice(env, launch)).toBe("unavailable");
      }
      writeFileSync(join(root, "component"), "priority=0\ndev.ramulus.sample/.Main\n");
      expect(await controlDevice(env, launch)).toBe("ok");
      expect(await controlDevice(env, { kind: "app", id, operation: "clear", appId: "dev.ramulus.sample" })).toBe("ok");
      expect(await controlDevice(env, { kind: "app", id, operation: "uninstall", appId: "com.android.settings" })).toBe(
        "unavailable",
      );
      expect(await controlDevice(env, { kind: "rotate", id, direction: "left" })).toBe("ok");
      expect(await controlDevice(env, { kind: "button", id, button: "volumeUp" })).toBe("ok");
      expect(await controlDevice(env, { kind: "text", id, text: "hello world" })).toBe("ok");
      expect(await controlDevice(env, { kind: "text", id, text: "x;whoami" })).toBe("unavailable");
      expect(await controlDevice(env, { kind: "restart", id })).toBe("unavailable");
      await expect(
        controlDevice(env, { kind: "app", id: "android:7:Demo", operation: "clear", appId: "dev.ramulus.sample" }),
      ).rejects.toThrow("unavailable");
      const ops = new NativeOperations(async () => "ok");
      const key = { id, instance: ops.instance, commandId: `c-${randomUUID()}` };
      const apk = Buffer.from("test");
      const tools = join(root, "build-tools", "35.0.0");
      mkdirSync(tools, { recursive: true });
      writeFileSync(join(tools, "aapt2"), "#!/bin/sh\necho dev.ramulus.sample\n", { mode: 0o755 });
      const result = ops.apk(key, apk, env);
      expect(ops.apk(key, apk, env)).toBe(result);
      expect(ops.apk(key, Buffer.from("other"), env).state).toBe("conflict");
      await vi.waitFor(() => expect(result.state).toBe("ok"), { timeout: 6000 });
      expect(ops.apk({ ...key, open: true }, apk, env).state).toBe("conflict");
      const open = { ...key, commandId: `c-${randomUUID()}`, open: true as const };
      const opened = ops.apk(open, apk, env);
      await vi.waitFor(() => expect(opened).toMatchObject({ state: "ok", opened: true }), { timeout: 6000 });
      expect(ops.result(open)).toBe(opened);
      expect(ops.apk(open, apk, env)).toBe(opened);
      writeFileSync(join(root, "component"), "No activity found");
      const partial = ops.apk({ ...open, commandId: `c-${randomUUID()}` }, apk, env);
      await vi.waitFor(() => expect(partial).toMatchObject({ state: "ok", opened: false }), { timeout: 6000 });
      const calls = readFileSync(join(root, "calls"), "utf8");
      expect(calls).not.toMatch(/uninstall|whoami|reboot|-t 7 /);
      expect(calls.match(/-t 8 shell am start/g)).toHaveLength(2);
      expect(calls.match(/-t 8 install/g)).toHaveLength(3);
    },
    15000,
  );
  it("joins Android launcher names once and excludes system apps and raw launcher details", async () => {
    const run = vi
      .fn()
      .mockResolvedValueOnce(Buffer.from("package:dev.example versionCode:27\npackage:dev.hidden versionCode:1\n"))
      .mockResolvedValueOnce(
        Buffer.from(
          [
            "2 activities found:",
            "  Activity #0:",
            "    ApplicationInfo:",
            "      packageName=dev.example",
            "      labelRes=0x0 nonLocalizedLabel=Sample App icon=0x0 banner=0x0",
            "      sourceDir=/private",
            "  Activity #1:",
            "    ApplicationInfo:",
            "      packageName=com.android.settings",
            "      labelRes=0x0 nonLocalizedLabel=Settings icon=0x0 banner=0x0",
          ].join("\n"),
        ),
      );
    expect(await androidApps(run, true)).toEqual({
      apps: ["dev.example", "dev.hidden"],
      details: [
        { id: "dev.example", version: "27", label: "Sample App" },
        { id: "dev.hidden", version: "1" },
      ],
    });
    expect(run).toHaveBeenCalledTimes(2);
  });
  it("uses only available iOS devices with exact UDIDs", () => {
    const sim = { name: "iPhone", state: "Shutdown", udid: randomUUID() };
    const result = simulators(
      JSON.stringify({
        devices: {
          "com.apple.CoreSimulator.SimRuntime.iOS-26-5": [
            sim,
            { ...sim, isAvailable: false },
            { ...sim, udid: "booted" },
          ],
          "com.apple.CoreSimulator.SimRuntime.tvOS-26-5": [sim],
        },
      }),
    );
    expect(result).toEqual([
      { id: `sim:${sim.udid}`, name: "iPhone", state: "stopped", kind: "simulator", detail: "iOS 26.5" },
    ]);
  });
  it("limits screenshot reuse to recent booted simulators in the same Host device set and Xcode", () => {
    const env = { SIMULATOR_DEVICE_SET_PATH: "/set", DEVELOPER_DIR: "/developer" };
    const screens = new SimulatorScreens();
    const device = {
      id: `sim:${randomUUID()}`,
      kind: "simulator",
      state: "ready",
      name: "Phone",
      detail: "iOS",
    } as const;
    vi.useFakeTimers();
    try {
      screens.remember(env, [
        device,
        { ...device, id: "two", state: "stopped" },
        { ...device, id: "three", kind: "android" },
      ]);
      expect(screens.find(env, device.id)).toBe(device);
      expect(screens.find(env, "two")).toBeUndefined();
      expect(screens.find(env, "three")).toBeUndefined();
      expect(screens.find({ ...env, SIMULATOR_DEVICE_SET_PATH: "/another" }, device.id)).toBeUndefined();
      expect(screens.find({ ...env, DEVELOPER_DIR: "/other" }, device.id)).toBeUndefined();
      vi.advanceTimersByTime(30001);
      expect(screens.find(env, device.id)).toBeUndefined();
      screens.remember(env, [device]);
      screens.remember(env, []);
      expect(screens.find(env, device.id)).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
  it("rejects unknown package ids, command flags, invalid gestures and injected shell strings", () => {
    const key = { instance: randomUUID(), commandId: `c-${randomUUID()}` };
    for (const action of [
      { kind: "erase", id: "avd:demo" },
      { kind: "text", id: "android:3:X", text: "hello\nworld" },
      { kind: "text", id: "android:3:X", text: "日".repeat(90) },
      { kind: "app", id: "usb", appId: "foo;whoami", operation: "clear" },
      { kind: "rotate", id: "usb", direction: "1;whoami" },
      { kind: "apk", id: "usb", path: "/tmp/other.apk" },
      { kind: "install", id: "foo" },
      { kind: "install", id: "gh", args: ["--force"] },
      { kind: "tap", x: -1, y: 0, id: "a" },
      { kind: "key", id: "a", key: "back;whoami" },
      { kind: "swipe", id: "a", x: 0, y: 0, endX: 2, endY: 3, duration: 9999 },
    ]) {
      expect(NativeRequest.safeParse({ ...key, action }).success).toBe(false);
    }
  });
  it("prevents a late upload after cancellation without changing unrelated or completed receipts", async ({
    onTestFinished,
  }) => {
    const bind = vi.spyOn(deviceReads, "deviceFiles").mockRejectedValue(new Error("offline"));
    onTestFinished(() => {
      bind.mockRestore();
    });
    const ops = new NativeOperations(async () => "ok");
    const key = { instance: ops.instance, commandId: `c-${randomUUID()}` };
    const input = { ...key, id: "android:2:emulator-5554", avd: "Demo", name: "late.bin", digest: "0".repeat(64) };
    const other = { ...key, commandId: `c-${randomUUID()}` };
    expect(ops.cancelUpload(key).state).toBe("unknown");
    expect(ops.result(other).state).toBe("unknown");
    expect(ops.upload(input, Buffer.alloc(1), {}).transfer).toBe("cancelled");
    await Promise.resolve();
    const expected = { ...key, state: "failed", transfer: "cancelled" };
    expect(ops.result(key)).toEqual(expected);
    expect(ops.upload(input, Buffer.alloc(1), {})).toEqual(expected);
    expect(ops.upload(input, Buffer.alloc(2), {}).state).toBe("conflict");
    expect(bind).not.toHaveBeenCalled();
    expect(ops.upload({ ...input, ...other }, Buffer.alloc(1), {}).state).toBe("running");
    await vi.waitFor(() => expect(ops.result(other).state).toBe("failed"));
    expect(bind).toHaveBeenCalledOnce();
    expect(ops.cancelUpload(other)).toEqual({ ...other, state: "failed" });
    expect(ops.cancelUpload({ ...key, instance: randomUUID() }).state).toBe("unknown");
  });

  it("shares an in-flight receipt and rejects conflicts and stale Host instances", async () => {
    const execute = vi.fn(async () => "ok" as const);
    const ops = new NativeOperations(execute);
    const req = {
      instance: ops.instance,
      commandId: `c-${randomUUID()}`,
      action: { kind: "install", id: "androidKit" },
    } as const;
    expect(ops.perform(req).state).toBe("running");
    expect(ops.installation()?.installing).toBe("androidKit");
    expect(ops.perform(req).state).toBe("running");
    expect(ops.perform({ ...req, action: { kind: "install", id: "gh" } }).state).toBe("conflict");
    expect(ops.perform({ ...req, commandId: "other" }).state).toBe("busy");
    expect(ops.perform({ ...req, instance: randomUUID() }).state).toBe("unknown");
    await Promise.resolve();
    expect(ops.result(req).state).toBe("ok");
    expect(ops.perform(req).state).toBe("ok");
    expect(execute).toHaveBeenCalledTimes(1);
  });
  it.runIf(process.platform !== "win32")(
    "checks the kit one component at a time without bringing up QEMU or accepting licenses",
    async () => {
      const root = temporary();
      const env = { HOME: root, PATH: root, ANDROID_HOME: join(root, "sdk") };
      writeFileSync(
        join(root, "android"),
        `#!/bin/sh
echo "$@" >> "$HOME/calls"
case "$*" in
*"sdk install --no-downgrade platform-tools") /bin/cp "$HOME/check" "$HOME/adb";;
*"sdk install --no-downgrade emulator") /bin/cp "$HOME/check" "$HOME/emulator";;
*) exit 2;;
esac`,
        { mode: 0o755 },
      );
      writeFileSync(
        join(root, "check"),
        `#!/bin/sh
echo "$@" >> "$HOME/calls"
[ "$*" = version ] || [ "$*" = "-list-avds" ]`,
        { mode: 0o755 },
      );
      const progress: string[] = [];
      expect(await installNative("androidKit", env, root, (id) => progress.push(id))).toBe("ok");
      expect(progress).toEqual(["adb", "emulator"]);
      expect(readFileSync(join(root, "calls"), "utf8").trim().split("\n")).toEqual([
        `--no-metrics --sdk=${env.ANDROID_HOME} sdk install --no-downgrade platform-tools`,
        "version",
        `--no-metrics --sdk=${env.ANDROID_HOME} sdk install --no-downgrade emulator`,
        "-list-avds",
      ]);
    },
  );
  it("offers the Windows Android bundle through WinGet with explicit prerequisites", () => {
    const root = temporary();
    writeFileSync(join(root, "winget.exe"), "fixture");
    const plans = installPlans({ Path: root, PATHEXT: ".EXE", USERPROFILE: root }, "win32", "x64");
    expect(plans).toContainEqual({ id: "androidKit", method: "winget", packages: ["android", "adb", "emulator"] });
    expect(plans).toContainEqual({ id: "adb", method: "winget", packages: ["android", "adb"] });
    expect(plans).toContainEqual({ id: "gh", method: "winget", packages: ["gh"] });
  });
  it.runIf(process.platform !== "win32")("skips existing tools and selects only supported installers", () => {
    const root = temporary();
    const env = { HOME: root, PATH: root };
    expect(installPlans(env, "darwin", "arm64").find((p) => p.id === "androidKit")?.packages).toEqual([
      "android",
      "adb",
      "emulator",
    ]);
    expect(installPlans(env, "linux", "arm64")).toEqual([]);
    writeFileSync(join(root, "brew"), "", { mode: 0o755 });
    for (const name of ["android", "emulator"]) writeFileSync(join(root, name), "", { mode: 0o755 });
    mkdirSync(join(root, "sdk", "platform-tools"), { recursive: true });
    writeFileSync(join(root, "sdk", "platform-tools", "adb"), "", { mode: 0o755 });
    expect(installPlans({ ...env, ANDROID_HOME: join(root, "sdk") }, "darwin", "arm64")).toEqual([
      { id: "gh", method: "brew", packages: ["gh"] },
      { id: "axe", method: "axe", packages: ["axe"] },
    ]);
  });
  it.runIf(process.platform !== "win32")(
    "verifies SDK setup, targets the exact transport, and refuses stale or unauthorized devices",
    async () => {
      const root = temporary();
      const env = { HOME: root, PATH: root, ANDROID_HOME: join(root, "sdk") };
      const command = (file: string, body: string) =>
        writeFileSync(join(root, file), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      command("sdkmanager", 'echo "$@" >> "$HOME/packages"\n/bin/cp "$HOME/template" "$HOME/adb"');
      command(
        "template",
        `echo "$@" >> "$HOME/argv"
if [ "$1" = devices ]; then
 echo "ABC device transport_id:12"
 echo "def unauthorized transport_id:15"
elif [ "$3" = logcat ]; then
 echo "test"
fi`,
      );
      expect(await installNative("adb", env, root)).toBe("ok");
      expect(await installNative("adb", env, root)).toBe("unavailable");
      expect(readFileSync(join(root, "packages"), "utf8")).toBe(
        `--sdk_root=${env.ANDROID_HOME} --install platform-tools\n`,
      );
      await expect(readDevice(env, { id: "android:13:ABC", kind: "screen" })).rejects.toThrow("unavailable");
      await expect(readDevice(env, { id: "android:15:def", kind: "logs" })).rejects.toThrow("unavailable");
      const id = "android:12:ABC";
      expect(await readDevice(env, { id, kind: "logs" })).toEqual({ text: "test\n" });
      expect(await controlDevice(env, { kind: "tap", id, x: 12, y: 34 })).toBe("ok");
      expect(readFileSync(join(root, "argv"), "utf8")).toContain("-t 12 shell input tap 12 34");
    },
  );
});

it.runIf(process.platform !== "win32")(
  "restricts committed Unicode input to an active ADB Keyboard on the selected emulator",
  async () => {
    const root = temporary();
    const env = { HOME: root, PATH: root, DEVELOPER_DIR: root };
    const ime = join(root, "ime");
    writeFileSync(ime, "com.android.adbkeyboard/.AdbIME");
    writeFileSync(
      join(root, "adb"),
      `#!/bin/sh
case "$*" in
"devices -l") echo "emulator-5554 device transport_id:7"; echo "USB device transport_id:10";;
"-s emulator-5554 emu avd name") printf 'Demo\\r\\nOK\\r\\n';;
"-t 7 shell getprop sys.boot_completed") echo 1;;
"-t 7 shell settings --user current get secure default_input_method") /bin/cat "$HOME/ime";;
*"am broadcast"*) echo "$*" >> "$HOME/events"; echo 'Broadcast completed: result=0';;
*) exit 1;;
esac`,
      { mode: 0o755 },
    );
    const target = { id: "android:7:emulator-5554", kind: "text", text: "你好" } as const;
    const report = await inventory(env, "test");
    expect(report.devices.find((d) => d.id === target.id)?.androidIme).toBe("adbKeyboard");
    expect(await controlDevice(env, target)).toBe("ok");
    expect(await controlDevice(env, { ...target, id: "android:10:USB" })).toBe("unavailable");
    writeFileSync(ime, "com.android.inputmethod.latin/.LatinIME");
    expect(await controlDevice(env, target)).toBe("unavailable");
    expect(readFileSync(join(root, "events"), "utf8")).toBe(
      "-t 7 shell am broadcast --user current -a ADB_INPUT_B64 -p com.android.adbkeyboard --es msg 5L2g5aW9\n",
    );
  },
);
