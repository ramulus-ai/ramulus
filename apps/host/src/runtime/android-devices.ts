import { spawn } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import {
  androidInputText,
  NATIVE_FRAME_MAX_BYTES,
  type NativeDevice,
  type NativeDeviceAction,
  type NativeInventory,
  type NativeRead,
  type NativeResult,
  unidentifiedEmulator,
} from "@ramulus/core";
import { androidApps, apkInspector, installPackage, manageApp } from "./device-apps.ts";
import { appIcon, snapshotImage } from "./device-artwork.ts";
import { avdTools, inspectAvdProfile } from "./device-avds.ts";
import type { DeviceContacts } from "./device-contacts.ts";
import { type DeviceFileCommand, downloadFile, downloadsPrefix, listFiles } from "./device-files.ts";
import type { DevicePreviews } from "./device-preview.ts";
import { changeSnapshot, parseSnapshots } from "./device-snapshots.ts";
import { type DeviceVideos, videoBinary } from "./device-video.ts";
import { nativeBinary, nativeRun } from "./native-tools.ts";

const validAvd = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/;
const validSerial = /^[a-zA-Z0-9_[\].:][a-zA-Z0-9_[\].:%-]{0,159}$/;
const emulatorSerial = /^emulator-\d+$/;
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
type Env = NodeJS.ProcessEnv;
type State = NativeResult["state"];

type AndroidScreens = { previews: DevicePreviews; videos: DeviceVideos; contacts: DeviceContacts };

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

// Only use the operator's already-selected emulator IME. Never install or
// switch a keyboard, read clipboard contents or probe a connected phone.
async function adbKeyboard(env: Env, adb: string, target: string[], signal?: AbortSignal) {
  const selected = await nativeRun(
    env,
    adb,
    [...target, "shell", "settings", "--user", "current", "get", "secure", "default_input_method"],
    { signal, timeout: 1800, limit: 1024 },
  ).catch(() => null);
  return selected?.toString().trim() === "com.android.adbkeyboard/.AdbIME";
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
    const [name, boot, keyboard] = await Promise.all([
      nativeRun(env, adb, ["-s", row.detail, "emu", "avd", "name"], { signal, timeout: 1800 }).catch(() => null),
      nativeRun(env, adb, [...target, "shell", "getprop", "sys.boot_completed"], { signal, timeout: 1800 }).catch(
        () => null,
      ),
      adbKeyboard(env, adb, target, signal),
    ]);
    const avd = name?.toString().split(/\r?\n/)[0]?.trim();
    if (avd && validAvd.test(avd)) {
      row.avd = avd;
      row.name = avd;
    }
    if (boot?.toString().trim() !== "1") row.state = "starting";
    else if (keyboard && row.avd) row.androidIme = "adbKeyboard";
  }
  return rows;
}

export function avdHome(env: Env) {
  return (
    env.ANDROID_AVD_HOME ||
    join(env.ANDROID_USER_HOME || join(env.HOME || env.USERPROFILE || homedir(), ".android"), "avd")
  );
}
async function avds(env: Env, emulator: string, signal?: AbortSignal): Promise<NativeDevice[]> {
  const root = avdHome(env);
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
      const profile = broken
        ? null
        : await inspectAvdProfile(root, name, ini).catch(() => ({ issue: "unavailable" as const }));
      return {
        id: `avd:${name}`,
        kind: "avd",
        ...(profile && "issue" in profile ? { avdProfileIssue: profile.issue } : {}),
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
  return { running, saved: saved.filter((d) => !active.has(d.name)), issues, adb, emulator };
}

export async function androidCapabilities(
  env: Env,
  { adb, emulator, running }: Awaited<ReturnType<typeof androidInventory>>,
) {
  const avdManager = adb && emulator ? await avdTools(env) : undefined;
  return {
    management: true,
    androidKeyboard: true,
    androidSnapshots: true,
    androidPreview: !!adb,
    ...(adb && videoBinary(env) ? { androidVideo: true } : {}),
    androidContact: !!adb,
    androidArtwork: !!adb,
    androidFiles: !!adb,
    ...(avdManager ? { avdManager } : {}),
    apkLaunch: !!adb && running.some((d) => d.state === "ready") && !!(await apkInspector(env)),
  };
}

// A transport can change while the serial stays the same. Revalidate the pair
// for every read and gesture without probing other devices for emulator details.
async function resolveAndroid(env: Env, id: string, signal?: AbortSignal) {
  const adb = nativeBinary("adb", env);
  if (!adb) throw new Error("unavailable");
  const list = await adbList(env, adb.file, signal, false);
  const device = list.find((d) => d.id === id && d.state === "ready");
  if (!device) throw new Error("unavailable");
  return { adb: adb.file, device };
}

// Emulator console commands ignore -t. Check both the transport and the
// console name before dispatch. Loading can legitimately replace the transport.
async function snapshotConsole(env: Env, id: string, avd: string, signal?: AbortSignal) {
  if (!id.startsWith("android:")) throw new Error("unavailable");
  const { device, adb } = await resolveAndroid(env, id, signal);
  if (!emulatorSerial.test(device.detail)) throw new Error("unavailable");
  const run = async (args: string[], timeout: number) =>
    (
      await nativeRun(env, adb, ["-s", device.detail, "emu", "avd", ...args], { signal, timeout, limit: 256 * 1024 })
    ).toString();
  return async (...args: string[]) => {
    const mutation = args.length > 1;
    if (mutation) await resolveAndroid(env, id, signal);
    if ((await run(["name"], 2000)).split(/\r?\n/)[0]?.trim() !== avd) throw new Error("unavailable");
    return run(["snapshot", ...args], mutation ? 90000 : 10000);
  };
}

export async function videoDevice(
  env: Env,
  input: Extract<NativeRead, { kind: "video" }>,
  signal: AbortSignal,
  screens: AndroidScreens,
) {
  const binary = videoBinary(env);
  if (!binary || !input.id.startsWith("android:")) throw new Error("unavailable");
  const { device, adb } = await resolveAndroid(env, input.id, signal);
  if (!emulatorSerial.test(device.detail)) throw new Error("unavailable");
  return screens.videos.open(
    {
      id: device.id,
      avd: input.avd,
      serial: device.detail,
      transport: androidTarget(device),
      adb,
      env,
      binary,
    },
    signal,
  );
}

export async function previewDevice(env: Env, id: string, signal: AbortSignal, screens: AndroidScreens) {
  if (!id.startsWith("android:")) throw new Error("unavailable");
  const { device, adb } = await resolveAndroid(env, id, signal);
  const args = [...androidTarget(device), "exec-out", "screencap"];
  return screens.previews.open(
    id,
    (lossless, cancel) =>
      nativeRun(env, adb, [...args, lossless ? "-p" : "-j"], {
        signal: cancel,
        limit: NATIVE_FRAME_MAX_BYTES,
      }),
    signal,
  );
}

export async function deviceFiles(env: Env, id: string, avd: string, signal: AbortSignal): Promise<DeviceFileCommand> {
  if (!id.startsWith("android:")) throw new Error("unavailable");
  const { device, adb } = await resolveAndroid(env, id, signal);
  if (!emulatorSerial.test(device.detail)) throw new Error("unavailable");
  const name = await nativeRun(env, adb, ["-s", device.detail, "emu", "avd", "name"], { signal, timeout: 2000 });
  if (name.toString().split(/\r?\n/)[0]?.trim() !== avd) throw new Error("unavailable");
  const target = androidTarget(device);
  return (script, options) =>
    nativeRun(env, adb, [...target, "shell", "-T", downloadsPrefix + script], { timeout: 45000, ...options });
}

export async function readAndroidDevice(
  env: Env,
  input: Exclude<NativeRead, { kind: "preview" | "video" }>,
  signal?: AbortSignal,
) {
  if (input.kind === "files" || input.kind === "download") {
    const active = signal ?? new AbortController().signal;
    const run = await deviceFiles(env, input.id, input.avd, active);
    return input.kind === "files" ? listFiles(run, active) : downloadFile(run, input.name, active);
  }
  if (input.kind === "snapshots" || input.kind === "snapshotImage") {
    const command = await snapshotConsole(env, input.id, input.avd, signal);
    const result = parseSnapshots(await command("list"));
    if (input.kind === "snapshots") return result;
    if (!result.snapshots.some((row) => row.name === input.name && row.savedAt === input.savedAt))
      throw new Error("unavailable");
    return (
      (await snapshotImage(avdHome(env), input.avd, input.name, signal ?? new AbortController().signal).catch(
        () => undefined,
      )) ?? { missingArtwork: true }
    );
  }
  const { device, adb: file } = await resolveAndroid(env, input.id, signal);
  const target = androidTarget(device);
  if (input.kind === "appIcon") {
    return (
      (await appIcon(input.appId, (args, limit) =>
        nativeRun(env, file, [...target, ...args], { limit, signal, timeout: 3500 }),
      ).catch(() => undefined)) ?? { missingArtwork: true }
    );
  }
  if (input.kind === "apps") {
    return androidApps(
      (args) => nativeRun(env, file, [...target, ...args], { signal, limit: 4 * 1024 * 1024, timeout: 12000 }),
      true,
    );
  }
  const screen = input.kind === "screen";
  const args = [...target, ...(screen ? ["exec-out", "screencap", "-p"] : ["logcat", "-d", "-t", "180", "-v", "time"])];
  const output = await nativeRun(env, file, args, {
    signal,
    limit: screen ? NATIVE_FRAME_MAX_BYTES : 4 * 1024 * 1024,
    timeout: 12000,
  });
  if (!screen) return { text: output.toString().slice(-128 * 1024) };
  if (output.readUInt32BE(0) !== 0x89504e47) throw new Error("invalid");
  return { bytes: output, mime: "image/png" };
}

export async function installApk(env: Env, id: string, bytes: Buffer, launch?: NativeResult): Promise<State> {
  if (!id.startsWith("android:")) return "unavailable";
  return installPackage(env, bytes, launch, async (args) => {
    const { device, adb } = await resolveAndroid(env, id);
    return nativeRun(env, adb, [...androidTarget(device), ...args], { timeout: 120000 });
  });
}

async function launch(
  env: Env,
  device: NativeDevice,
  adb: string,
  mode: "start" | "coldBoot" | "erase",
): Promise<State> {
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
      ...(mode === "start" ? [] : ["-no-snapshot-load"]),
      ...(mode === "erase" ? ["-wipe-data"] : []),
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
    if (exited) return mode === "erase" ? "unknown" : "failed";
  }
  return "unknown";
}

async function sendAndroidInput(
  env: Env,
  id: string,
  screens: AndroidScreens | undefined,
  args: string[],
  timeout = 6500,
) {
  if (!id.startsWith("android:")) throw new Error("unavailable");
  const file = nativeBinary("adb", env)?.file;
  const pinned = file && screens?.videos.input(env, id, file, args, timeout);
  if (pinned) return pinned;
  // No live transport. Re-enumerate before dispatching a one-shot command.
  const { device, adb } = await resolveAndroid(env, id);
  if (args[0] === "motionevent" && !emulatorSerial.test(device.detail)) throw new Error("unavailable");
  const output = await nativeRun(env, adb, [...androidTarget(device), "shell", "input", ...args], { timeout });
  if (args[0] === "motionevent" && output.toString().trim()) throw new Error("unavailable");
}

export async function controlAndroidDevice(
  env: Env,
  input: NativeDeviceAction,
  screens?: AndroidScreens,
): Promise<State> {
  if (input.kind === "contact") {
    if (!screens || !input.id.startsWith("android:")) return "unavailable";
    screens.previews.wake(input.id);
    await screens.contacts.send(input, (phase, x, y) =>
      sendAndroidInput(env, input.id, screens, ["motionevent", phase.toUpperCase(), String(x), String(y)], 2500),
    );
    return "ok";
  }
  if (input.kind === "snapshot") return changeSnapshot(input, await snapshotConsole(env, input.id, input.avd));
  if (input.kind === "app") {
    const { device, adb } = await resolveAndroid(env, input.id);
    const target = androidTarget(device);
    return manageApp(
      env,
      (args) => nativeRun(env, adb, [...target, ...args], { timeout: 20000, limit: 4 * 1024 * 1024 }),
      input,
    );
  }
  const lifecycle =
    input.kind === "start" ||
    input.kind === "stop" ||
    input.kind === "coldBoot" ||
    input.kind === "erase" ||
    input.kind === "restart";
  if (
    input.kind === "key" ||
    input.kind === "tap" ||
    input.kind === "button" ||
    input.kind === "swipe" ||
    (input.kind === "text" && androidInputText(input.text))
  ) {
    screens?.previews.wake(input.id);
    let args: string[];
    switch (input.kind) {
      case "button": {
        const key = {
          volumeUp: "24",
          volumeDown: "25",
          power: "26",
          enter: "66",
          backspace: "67",
          up: "19",
          down: "20",
          left: "21",
          right: "22",
          delete: "112",
          paste: "279",
        }[input.button];

        args = ["keyevent", key];
        break;
      }
      case "key":
        args = ["keyevent", { back: "4", home: "3", recent: "187" }[input.key]];
        break;
      case "tap":
        args = ["tap", String(input.x), String(input.y)];
        break;
      case "text":
        args = ["text", input.text.replaceAll(" ", "%s")];
        break;
      case "swipe":
        args = ["swipe", input.x, input.y, input.endX, input.endY, input.duration].map(String);
        break;
    }
    await sendAndroidInput(env, input.id, screens, args, input.kind === "text" ? 15000 : 6500);
    return "ok";
  }
  const snapshot = lifecycle ? await androidInventory(env) : null;
  const device = snapshot
    ? [...snapshot.running, ...snapshot.saved].find((d) => d.id === input.id)
    : (await resolveAndroid(env, input.id)).device;
  if (!device) return "unavailable";
  const adb = nativeBinary("adb", env);
  if (!adb || snapshot?.issues.includes("adb")) return "unavailable";
  if (input.kind === "start" || input.kind === "coldBoot" || input.kind === "erase") {
    if (device.kind !== "avd" || device.state !== "stopped") return "unavailable";
    if (input.kind === "erase" && (device.name !== input.confirmName || unidentifiedEmulator(snapshot?.running ?? [])))
      return "unavailable";
    return launch(env, device, adb.file, input.kind);
  }
  if (device.kind !== "android" || device.state !== "ready") return "unavailable";
  const target = androidTarget(device);
  if (input.kind === "restart") {
    if (!device.avd || !emulatorSerial.test(device.detail)) return "unavailable";
    const bootId = async (d: NativeDevice) =>
      (await nativeRun(env, adb.file, [...androidTarget(d), "shell", "cat", "/proc/sys/kernel/random/boot_id"]))
        .toString()
        .trim();
    const previous = await bootId(device);
    if (!uuid.test(previous)) return "unavailable";
    await nativeRun(env, adb.file, [...target, "reboot"]);
    const deadline = Date.now() + 180000;
    while (Date.now() < deadline) {
      await wait(1500);
      const match = (await adbList(env, adb.file).catch(() => [])).find(
        (d) => d.detail === device.detail && d.avd === device.avd && d.state === "ready",
      );
      if (!match) continue;
      const next = await bootId(match).catch(() => "");
      if (uuid.test(next) && previous !== next) return "ok";
    }
    return "unknown";
  }
  if (input.kind === "stop") {
    if (!device.avd || !emulatorSerial.test(device.detail)) return "unavailable";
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
  screens?.previews.wake(device.id);
  if (input.kind === "text") {
    if (!emulatorSerial.test(device.detail) || !(await adbKeyboard(env, adb.file, target))) return "unavailable";
    // Bind the broadcast to the current user and IME package. No raw
    // composing text, user-controlled shell tokens or clipboard writes.
    const response = await nativeRun(
      env,
      adb.file,
      [
        ...target,
        "shell",
        "am",
        "broadcast",
        "--user",
        "current",
        "-a",
        "ADB_INPUT_B64",
        "-p",
        "com.android.adbkeyboard",
        "--es",
        "msg",
        Buffer.from(input.text).toString("base64"),
      ],
      { timeout: 10000, limit: 8192 },
    );
    return /^Broadcast completed: result=0\s*$/m.test(response.toString()) ? "ok" : "unknown";
  }
  if (input.kind === "rotate") {
    const flags =
      input.direction === "auto" ? ["free"] : ["lock", { natural: "0", left: "1", right: "3" }[input.direction]];
    const out = await nativeRun(env, adb.file, [...target, "shell", "wm", "user-rotation", ...flags]);
    screens?.videos.rotate(device.id);
    return /error|unknown command/i.test(out.toString()) ? "failed" : "ok";
  }
  return "unavailable";
}
