import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { NativeDevice, NativeDeviceAction, NativeInventory, NativeRead, NativeResult } from "@ramulus/core";
import { androidCapabilities, androidInventory, controlAndroidDevice, readAndroidDevice } from "./android-devices.ts";
import { manageApp, simulatorApps } from "./device-apps.ts";
import { DeviceContacts } from "./device-contacts.ts";
import { DevicePreviews } from "./device-preview.ts";
import { DeviceVideos } from "./device-video.ts";
import { nativeBinary, nativeRun } from "./native-tools.ts";
import { sendSimulatorInput, simulatorInput, verifyAxe } from "./simulator-input.ts";
import { readSimulatorFrame, SimulatorSessions } from "./simulator-session.ts";

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const xcrun = "/usr/bin/xcrun";
type Env = NodeJS.ProcessEnv;
type State = NativeResult["state"];

function simArgs(env: Env, ...args: string[]) {
  const dir = env.SIMULATOR_DEVICE_SET_PATH;
  return ["simctl", ...(dir && isAbsolute(dir) ? ["--set", dir] : []), ...args];
}

export function simulators(text: string): NativeDevice[] {
  const parsed = JSON.parse(text);
  const result: NativeDevice[] = [];
  for (const [key, items] of Object.entries(parsed.devices)) {
    const version = key.match(/\.iOS-([\d-]+)$/)?.[1];
    if (!version || !Array.isArray(items)) continue;
    for (const item of items) {
      if (item?.isAvailable === false || !uuid.test(item?.udid) || typeof item.name !== "string") continue;
      result.push({
        id: `sim:${item.udid}`,
        kind: "simulator",
        name: item.name.slice(0, 160),
        detail: `iOS ${version.replaceAll("-", ".")}`,
        state:
          item.state === "Booted"
            ? "ready"
            : item.state === "Shutdown"
              ? "stopped"
              : item.state === "Booting"
                ? "starting"
                : "offline",
      });
    }
  }
  return result;
}

async function iosList(env: Env, signal?: AbortSignal) {
  const result = await nativeRun(env, xcrun, simArgs(env, "list", "devices", "available", "--json"), {
    signal,
    timeout: 10000,
  });
  return simulators(result.toString());
}

export async function inventory(env: Env, instance: string, signal?: AbortSignal): Promise<NativeInventory> {
  const [android, ios] = await Promise.all([
    androidInventory(env, signal),
    process.platform === "darwin" ? iosList(env, signal).catch(() => null) : [],
  ]);
  const { running, saved, issues } = android;
  if (!ios) issues.push("simctl");
  if (ios?.some((device) => device.state === "ready")) {
    const input = await simulatorInput(env);
    for (const device of ios) if (device.state === "ready") device.simulatorInput = input;
  }
  return {
    instance,
    ...(await androidCapabilities(env, android)),
    devices: [...running, ...(ios ?? []), ...saved],
    issues,
  };
}

// A screen poll needs the exact booted iOS UDID, not a full enumeration every
// frame. Remember only one recent iOS inventory per Host. simctl io itself
// requires that UDID to be live. Input and logs always re-resolve the target.
export class SimulatorScreens {
  readonly sessions = new SimulatorSessions();
  readonly previews = new DevicePreviews();
  readonly videos = new DeviceVideos();
  readonly contacts = new DeviceContacts();
  private set?: string | undefined;
  private developer?: string | undefined;
  private expires = 0;
  private devices: NativeDevice[] = [];

  remember(env: Env, devices: NativeDevice[]) {
    for (const previous of this.devices) {
      if (
        this.set !== env.SIMULATOR_DEVICE_SET_PATH ||
        this.developer !== env.DEVELOPER_DIR ||
        !devices.some((d) => d.id === previous.id && d.state === "ready")
      )
        this.sessions.stop(previous.id.slice(4));
    }
    this.set = env.SIMULATOR_DEVICE_SET_PATH;
    this.developer = env.DEVELOPER_DIR;
    this.devices = devices.filter((d) => d.kind === "simulator" && d.state === "ready");
    this.expires = Date.now() + 30000;
  }

  find(env: Env, id: string) {
    if (
      Date.now() >= this.expires ||
      this.set !== env.SIMULATOR_DEVICE_SET_PATH ||
      this.developer !== env.DEVELOPER_DIR
    )
      return undefined;
    return this.devices.find((d) => d.id === id);
  }
}

export async function readDevice(
  env: Env,
  input: Exclude<NativeRead, { kind: "preview" | "video" }>,
  signal?: AbortSignal,
  screens?: SimulatorScreens,
) {
  if (input.id.startsWith("android:")) return readAndroidDevice(env, input, signal);
  if (process.platform !== "darwin" || !input.id.startsWith("sim:")) throw new Error("unavailable");
  if (input.kind !== "apps" && input.kind !== "logs" && input.kind !== "screen") throw new Error("unavailable");
  let device = input.kind === "screen" ? screens?.find(env, input.id) : undefined;
  if (!device) {
    const list = await iosList(env, signal);
    screens?.remember(env, list);
    device = list.find((d) => d.id === input.id && d.state === "ready");
    if (!device) throw new Error("unavailable");
  }
  const udid = device.id.slice(4);
  if (input.kind === "apps") {
    return simulatorApps(
      env,
      (args) => nativeRun(env, xcrun, simArgs(env, ...args), { signal, limit: 4 * 1024 * 1024, timeout: 12000 }),
      udid,
      signal,
    );
  }
  // Xcode releases differ on "-" and /dev/stdout. Never write to cwd.
  if (input.kind === "screen") {
    const dir = await mkdtemp(join(tmpdir(), "ramulus-sim-"));
    try {
      const axe = screens && nativeBinary("axe", env);
      if (axe && screens) {
        const binary = await verifyAxe(env, axe.file, "use").catch(() => null);
        signal?.throwIfAborted();
        if (binary) {
          const png = join(dir, "screen.png");
          const pipe = await screens.sessions.acquire(env, binary.path, binary.identity, udid, true).catch(() => null);
          if (pipe) {
            signal?.throwIfAborted();
            try {
              const bytes = await readSimulatorFrame(pipe, udid, png, signal);
              return { bytes, mime: "image/png" };
            } catch {
              // Only reads can fall back. Never retry an interrupted gesture.
              signal?.throwIfAborted();
            }
          }
        }
      }
      signal?.throwIfAborted();
      const path = join(dir, "screen.jpg");
      await nativeRun(env, xcrun, simArgs(env, "io", udid, "screenshot", "--type=jpeg", path), {
        signal,
        timeout: 12000,
      });
      if ((await stat(path)).size > 24 * 1024 * 1024) throw new Error("invalid");
      const bytes = await readFile(path, { signal });
      if (bytes.readUInt16BE(0) !== 0xffd8) throw new Error("invalid");
      return { bytes, mime: "image/jpeg" };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  const args = simArgs(
    env,
    "spawn",
    udid,
    "log",
    "show",
    "--style",
    "compact",
    "--last",
    "8s",
    "--predicate",
    "messageType == error OR messageType == fault",
  );
  const output = await nativeRun(env, xcrun, args, { signal, limit: 4 * 1024 * 1024, timeout: 12000 });
  return { text: output.toString().slice(-128 * 1024) };
}

export async function controlDevice(env: Env, input: NativeDeviceAction, screens?: SimulatorScreens): Promise<State> {
  if (input.id.startsWith("android:") || input.id.startsWith("avd:")) return controlAndroidDevice(env, input, screens);
  if (process.platform !== "darwin" || !input.id.startsWith("sim:")) return "unavailable";
  const udid = input.id.slice(4);
  if (input.kind === "button" || input.kind === "contact" || input.kind === "snapshot" || input.kind === "coldBoot")
    return "unavailable";
  if (
    input.kind !== "start" &&
    input.kind !== "stop" &&
    input.kind !== "restart" &&
    input.kind !== "erase" &&
    input.kind !== "app"
  ) {
    const binary = nativeBinary("axe", env);
    if (!binary || !uuid.test(udid)) return "unavailable";
    const exe = await verifyAxe(env, binary.file, "use").catch(() => null);
    if (!exe) return "unavailable";
    const session = await screens?.sessions.acquire(env, exe.path, exe.identity, udid, false);
    return sendSimulatorInput(
      env,
      exe.path,
      udid,
      input,
      async () => (await iosList(env)).some((d) => d.id === input.id && d.state === "ready"),
      nativeRun,
      session,
    );
  }
  const device = (await iosList(env).catch(() => [])).find((d) => d.id === input.id);
  if (!device) return "unavailable";
  if (input.kind === "app") {
    if (device.state !== "ready") return "unavailable";
    return manageApp(
      env,
      (args) => nativeRun(env, xcrun, simArgs(env, ...args), { timeout: 20000, limit: 4 * 1024 * 1024 }),
      input,
      udid,
    );
  }
  if (input.kind === "erase" && device.state === "stopped" && device.name === input.confirmName) {
    await nativeRun(env, xcrun, simArgs(env, "erase", udid), { timeout: 120000 });
    return "ok";
  }
  if ((input.kind === "stop" || input.kind === "restart") && device.state === "ready") {
    screens?.sessions.stop(udid);
    await nativeRun(env, xcrun, simArgs(env, "shutdown", udid), { timeout: 30000 });
  } else if (input.kind !== "start" || device.state !== "stopped") return "unavailable";
  if (input.kind !== "stop") {
    await nativeRun(env, xcrun, simArgs(env, "bootstatus", udid, "-b"), { timeout: 180000 });
  }
  const expected = input.kind === "stop" ? "stopped" : "ready";
  return (await iosList(env)).some((d) => d.id === device.id && d.state === expected) ? "ok" : "unknown";
}
