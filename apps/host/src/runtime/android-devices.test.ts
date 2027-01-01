import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { androidDevices } from "./android-devices.ts";
import { controlDevice, inventory, readDevice } from "./native-devices.ts";
import { installNative } from "./native-installer.ts";

function temporary() {
  const root = mkdtempSync(join(tmpdir(), "android-devices-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

describe("Android devices", () => {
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

  it.runIf(process.platform !== "win32")("rechecks the selected transport before each frame and gesture", async () => {
    const root = temporary();
    const env = { HOME: root, PATH: root };
    const id = "android:7:Phone";
    const devices = join(root, "devices");
    writeFileSync(devices, "Tablet device transport_id:4\nPhone device transport_id:7\n");
    writeFileSync(
      join(root, "adb"),
      `#!/bin/sh
echo "$@" >> "$HOME/calls"
case "$*" in
"devices -l") /bin/cat "$HOME/devices";;
"-t 7 exec-out screencap -p") printf '\\211PNG\\r\\n\\032\\n';;
"-t 7 shell input swipe 10 30 80 90 200"|"-t 7 shell input keyevent 4") exit 0;;
*) exit 1;;
esac`,
      { mode: 0o755 },
    );

    expect(await readDevice(env, { id, kind: "screen" })).toEqual({
      bytes: Buffer.from("89504e470d0a1a0a", "hex"),
      mime: "image/png",
    });
    expect(await controlDevice(env, { id, kind: "swipe", x: 10, y: 30, endX: 80, endY: 90, duration: 200 })).toBe("ok");
    expect(await controlDevice(env, { id, kind: "key", key: "back" })).toBe("ok");

    writeFileSync(devices, "Tablet device transport_id:7\nPhone device transport_id:8\n");
    await expect(controlDevice(env, { id, kind: "tap", x: 1, y: 2 })).rejects.toThrow("unavailable");
    await expect(readDevice(env, { id, kind: "screen" })).rejects.toThrow("unavailable");
    expect(readFileSync(join(root, "calls"), "utf8").trim().split("\n")).toEqual([
      "devices -l",
      "-t 7 exec-out screencap -p",
      "devices -l",
      "-t 7 shell input swipe 10 30 80 90 200",
      "devices -l",
      "-t 7 shell input keyevent 4",
      "devices -l",
      "devices -l",
    ]);
  });

  it.runIf(process.platform !== "win32")("keeps saved AVDs visible but never boots one when ADB fails", async () => {
    const root = temporary();
    const env = { HOME: root, PATH: root, DEVELOPER_DIR: root };
    writeFileSync(join(root, "adb"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    writeFileSync(
      join(root, "emulator"),
      `#!/bin/sh
echo "$@" >> "$HOME/calls"
[ "$1" = "-list-avds" ] && echo TestPhone`,
      { mode: 0o755 },
    );
    const snapshot = await inventory(env, "test");
    expect(snapshot.issues).toContain("adb");
    expect(snapshot.devices).toContainEqual(expect.objectContaining({ id: "avd:TestPhone", state: "stopped" }));
    expect(await controlDevice(env, { id: "avd:TestPhone", kind: "start" })).toBe("unavailable");
    expect(readFileSync(join(root, "calls"), "utf8").trim().split("\n")).toEqual(["-list-avds", "-list-avds"]);
  });
});
