import { spawn } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import type { NativeDevice, NativeDeviceAction, NativeInventory, NativeRead, NativeResult } from "@ramulus/core";
import { nativeBinary, nativeRun } from "./native-tools.ts";

const validAvd = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/;
const validSerial = /^[a-zA-Z0-9_[\].:][a-zA-Z0-9_[\].:%-]{0,159}$/;
const emulatorSerial = /^emulator-\d+$/;
type Env = NodeJS.ProcessEnv;
type State = NativeResult["state"];

export function androidDevices(text: string): NativeDevice[] {
  const devices: NativeDevice[] = [];
  for (const line of text.split(/\r?\n/)) {
    const [serial, status, ...info] = line.trim().split(/\s+/);
    const transport = info.find((item) => /^transport_id:\d{1,12}$/.test(item))?.split(":")[1];
    if (
      !serial ||
      !validSerial.test(serial) ||
      !status ||
      !["device", "unauthorized", "offline", "no"].includes(status)
    )
      continue;
    const model = info
      .find((item) => item.startsWith("model:"))
      ?.slice(6)
      .replaceAll("_", " ");
    devices.push({
      id: `android:${transport ?? "none"}:${serial}`,
      kind: "android",
      name: (model || serial).slice(0, 160),
      detail: serial,
      state:
        status === "unauthorized" || status === "no"
          ? "unauthorized"
          : status === "device" && transport
            ? "ready"
            : "offline",
    });
  }
  return devices;
}

function androidTarget(device: NativeDevice) {
  const tid = device.id.split(":")[1];
  if (device.kind !== "android" || !tid || !/^\d+$/.test(tid)) throw new Error("unavailable");
  return ["-t", tid];
}

async function adbList(env: Env, adb: string, signal?: AbortSignal, details = true) {
  const rows = androidDevices((await nativeRun(env, adb, ["devices", "-l"], { signal })).toString());
  if (!details) return rows;
  // Query only emulator consoles. A USB or wireless phone is never read by discovery.
  for (const row of rows) {
    if (row.state !== "ready" || !emulatorSerial.test(row.detail)) continue;
    const target = androidTarget(row);
    // The emulator console ignores -t. It requires an explicit serial when
    // two virtual devices are present. Keep -t for all device transport calls.
    const [name, boot] = await Promise.all([
      nativeRun(env, adb, ["-s", row.detail, "emu", "avd", "name"], { signal, timeout: 1800 }).catch(() => null),
      nativeRun(env, adb, [...target, "shell", "getprop", "sys.boot_completed"], { signal, timeout: 1800 }).catch(
        () => null,
      ),
    ]);
    const avd = name?.toString().split(/\r?\n/)[0]?.trim();
    if (avd && validAvd.test(avd)) {
      row.avd = avd;
      row.name = avd;
    }
    if (boot?.toString().trim() !== "1") row.state = "starting";
  }
  return rows;
}

async function avds(env: Env, emulator: string, signal?: AbortSignal): Promise<NativeDevice[]> {
  const root =
    env.ANDROID_AVD_HOME ||
    join(env.ANDROID_USER_HOME || join(env.HOME || env.USERPROFILE || homedir(), ".android"), "avd");
  const names = (await nativeRun(env, emulator, ["-list-avds"], { signal }))
    .toString()
    .split(/\r?\n/)
    .filter((n) => validAvd.test(n));
  return Promise.all(
    names.map(async (name): Promise<NativeDevice> => {
      const ini = await readFile(join(root, `${name}.ini`), "utf8").catch(() => "");
      const path = ini.match(/^path=(.+)$/m)?.[1]?.trim();
      const broken =
        !!path &&
        isAbsolute(path) &&
        !(await stat(join(path, "config.ini"))
          .then((s) => s.isFile())
          .catch(() => false));
      return {
        id: `avd:${name}`,
        kind: "avd",
        name,
        detail:
          ini
            .match(/^target=(.+)$/m)?.[1]
            ?.trim()
            .slice(0, 180) || "Android",
        state: broken ? "broken" : "stopped",
      };
    }),
  );
}

export async function androidInventory(env: Env, signal?: AbortSignal) {
  const adb = nativeBinary("adb", env);
  const emulator = nativeBinary("emulator", env);
  const issues: NativeInventory["issues"] = [];
  const fallback = (id: "adb" | "emulator") => {
    issues.push(id);
    return [];
  };

  const [running, saved] = await Promise.all([
    adb ? adbList(env, adb.file, signal).catch(() => fallback("adb")) : fallback("adb"),
    emulator ? avds(env, emulator.file, signal).catch(() => fallback("emulator")) : fallback("emulator"),
  ]);
  // Reuse saved targets for running AVDs without probing attached phones.
  const targets = new Map(saved.map((d) => [d.name, d.detail]));
  for (const row of running) {
    if (!row.avd) continue;
    let api = targets.get(row.avd)?.match(/^android-([1-9]\d{0,2})$/)?.[1];
    // An emulator started in a different AVD home has no saved target here.
    // An exact, verified emulator console name is required before this read.
    if (!api && adb && row.state === "ready") {
      const result = await nativeRun(
        env,
        adb.file,
        [...androidTarget(row), "shell", "getprop", "ro.build.version.sdk"],
        { signal, timeout: 1200 },
      ).catch(() => null);
      api = result
        ?.toString()
        .trim()
        .match(/^([1-9]\d{0,2})$/)?.[1];
    }
    if (api) row.androidApi = Number(api);
  }
  const active = new Set(running.map((d) => d.avd));
  return { running, saved: saved.filter((d) => !active.has(d.name)), issues };
}

// A transport can change while the serial stays the same. Revalidate the pair
// for every read and gesture without probing other devices for emulator details.
async function resolveAndroid(env: Env, id: string, signal?: AbortSignal) {
  const adb = nativeBinary("adb", env);
  if (!adb) throw new Error("unavailable");
  const list = await adbList(env, adb.file, signal, false);
  const device = list.find((d) => d.id === id && d.state === "ready");
  if (!device) throw new Error("unavailable");
  return { adb: adb.file, target: androidTarget(device) };
}

export async function readAndroidDevice(env: Env, input: NativeRead, signal?: AbortSignal) {
  const { adb, target } = await resolveAndroid(env, input.id, signal);
  const screen = input.kind === "screen";
  const args = screen ? ["exec-out", "screencap", "-p"] : ["logcat", "-d", "-t", "180", "-v", "time"];
  const output = await nativeRun(env, adb, [...target, ...args], {
    signal,
    limit: screen ? 24 * 1024 * 1024 : 4 * 1024 * 1024,
    timeout: 12000,
  });
  if (!screen) return { text: output.toString().slice(-128 * 1024) };
  if (output.readUInt32BE(0) !== 0x89504e47) throw new Error("invalid");
  return { bytes: output, mime: "image/png" };
}

async function launch(env: Env, device: NativeDevice, adb: string): Promise<State> {
  const exe = nativeBinary("emulator", env);
  if (!exe) return "unavailable";
  // Use the same headless Metal path as the mobile harness on Apple Silicon.
  const mac = process.platform === "darwin" && process.arch === "arm64";
  const child = spawn(
    exe.file,
    [
      "-avd",
      device.name,
      "-no-window",
      "-no-audio",
      "-no-boot-anim",
      ...(mac ? ["-gpu", "host", "-feature", "-ModemSimulator"] : []),
    ],
    {
      env,
      cwd: homedir(),
      windowsHide: true,
      detached: true,
      stdio: "ignore",
    },
  );
  let exited = false;
  child.once("error", () => {
    exited = true;
  });
  child.once("exit", () => {
    exited = true;
  });
  child.unref();
  const until = Date.now() + 180000;
  while (Date.now() < until) {
    await wait(1500);
    const devices = await adbList(env, adb).catch(() => []);
    if (devices.some((d) => d.avd === device.name && d.state === "ready")) return "ok";
    if (exited) return "failed";
  }
  return "unknown";
}

export async function controlAndroidDevice(env: Env, input: NativeDeviceAction): Promise<State> {
  if (input.kind === "start" || input.kind === "stop") {
    const { running, saved, issues } = await androidInventory(env);
    const adb = nativeBinary("adb", env);
    if (!adb || issues.includes("adb")) return "unavailable";
    if (input.kind === "start") {
      const device = saved.find((d) => d.id === input.id && d.state === "stopped");
      return device ? launch(env, device, adb.file) : "unavailable";
    }
    const device = running.find((d) => d.id === input.id && d.state === "ready");
    if (!device?.avd || !emulatorSerial.test(device.detail)) return "unavailable";
    // An emulator can close its console before adb receives the acknowledgement.
    // Confirm disappearance of this serial independently. A failed inventory
    // read is never evidence of shutdown and must not cause a second kill.
    await nativeRun(env, adb.file, ["-s", device.detail, "emu", "kill"]).catch(() => undefined);
    const until = Date.now() + 25000;
    while (Date.now() < until) {
      await wait(400);
      const rows = await adbList(env, adb.file, undefined, false).catch(() => null);
      if (rows && !rows.some((d) => d.detail === device.detail)) return "ok";
    }
    return "unknown";
  }
  const { adb, target } = await resolveAndroid(env, input.id);
  const action =
    input.kind === "key"
      ? ["keyevent", { back: "4", home: "3", recent: "187" }[input.key]]
      : input.kind === "tap"
        ? ["tap", String(input.x), String(input.y)]
        : ["swipe", input.x, input.y, input.endX, input.endY, input.duration].map(String);
  await nativeRun(env, adb, [...target, "shell", "input", ...action]);
  return "ok";
}
