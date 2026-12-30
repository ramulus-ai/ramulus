import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  NativeAppId,
  NativeApps,
  type NativeDevice,
  type NativeDeviceAction,
  type NativeInventory,
  type NativeResult,
} from "@ramulus/core";
import { nativeRun } from "./native-tools.ts";

type Env = NodeJS.ProcessEnv;
type Discovery = NonNullable<NativeInventory["apple"]>["discovery"];
type Row = Record<string, unknown>;
const xcrun = "/usr/bin/xcrun";
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
function fields(value: unknown): Row {
  return value && typeof value === "object" ? (value as Row) : {};
}
function text(value: unknown, max = 100) {
  return typeof value === "string" && value.trim() && value.length <= max && !/[\p{Cc}\p{Cf}]/u.test(value)
    ? value.trim()
    : undefined;
}

// Keep only the CoreDevice identifier, never the hardware UDID, pairing keys,
// network addresses or other devices in the Xcode report.
export function appleDevices(rows: unknown, capture: boolean): NativeDevice[] {
  if (!Array.isArray(rows)) throw new Error("unavailable");
  const devices: NativeDevice[] = [];
  for (const raw of rows) {
    const row = fields(raw);
    const id = text(row.identifier);
    const properties = fields(row.properties);
    // Xcode 27 emits both the properties dictionary and the earlier keys.
    const hardware = fields(row.hardwareProperties ?? properties.hardware);
    const device = fields(row.deviceProperties ?? properties.device);
    const connection = fields(row.connectionProperties ?? properties.connection);
    const family = hardware.deviceType;
    if (!id || !uuid.test(id) || hardware.reality !== "physical" || (family !== "iPad" && family !== "iPhone"))
      continue;
    const os = text(device.osVersionNumber, 32);
    const model = text(hardware.marketingName) ?? text(hardware.marketName);
    const developerMode =
      device.developerModeStatus === "enabled" ? true : device.developerModeStatus === "disabled" ? false : undefined;
    const paired = connection.pairingState === "paired";
    const reachable =
      connection.tunnelState === "connected" ||
      connection.tunnelState === "available" ||
      fields(properties.state).availability === "available";
    const transport =
      connection.transportType === "wired" ? "usb" : connection.transportType === "localNetwork" ? "wifi" : undefined;
    devices.push({
      id: `apple:${id}`,
      kind: "apple",
      name: text(device.name, 160) ?? model ?? family,
      detail: [family === "iPad" ? "iPadOS" : "iOS", os].filter(Boolean).join(" "),
      state: !paired ? "unauthorized" : !reachable ? "offline" : developerMode === false ? "unauthorized" : "ready",
      apple: { family, model, transport, developerMode: paired ? developerMode : undefined, capture },
    });
  }
  return devices;
}

// A private file works with both older Xcode releases and versions that
// support --json-output -. Never rely on terminal formatting or diagnostics.
async function report(env: Env, args: string[], key: "devices" | "apps", signal?: AbortSignal) {
  const dir = await mkdtemp(join(tmpdir(), "ramulus-apple-"));
  try {
    const path = join(dir, "result.json");
    await nativeRun(env, xcrun, ["devicectl", ...args, "--quiet", "--json-output", path], {
      signal,
      timeout: key === "devices" ? 6500 : 16000,
    });
    if ((await stat(path)).size > 8 * 1024 * 1024) throw new Error("invalid");
    const doc = JSON.parse(await readFile(path, { encoding: "utf8", signal }));
    if (doc.info?.outcome !== "success" || !Array.isArray(doc.result?.[key])) throw new Error("unavailable");
    return doc.result[key] as unknown[];
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function appleInventory(
  env: Env,
  signal?: AbortSignal,
): Promise<{ devices: NativeDevice[]; discovery: Discovery }> {
  const [rows, capture] = await Promise.all([
    report(env, ["list", "devices"], "devices", signal).catch(() => null),
    nativeRun(env, xcrun, ["devicectl", "help", "device", "capture", "screenshot"], { signal, timeout: 3000 }).then(
      () => true,
      () => false,
    ),
  ]);
  signal?.throwIfAborted();
  if (!rows) {
    const installed = await nativeRun(env, xcrun, ["--find", "devicectl"], { signal, timeout: 2000 }).catch(() => null);
    return { devices: [], discovery: installed ? "unavailable" : "setup" };
  }
  return { devices: appleDevices(rows, capture), discovery: "available" };
}

async function target(env: Env, id: string, signal?: AbortSignal) {
  const identifier = id.slice(6);
  if (!id.startsWith("apple:") || !uuid.test(identifier)) throw new Error("unavailable");
  const devices = appleDevices(await report(env, ["list", "devices"], "devices", signal), false);
  if (!devices.some((d) => d.id === id && d.state === "ready")) throw new Error("unavailable");
  return identifier;
}

async function developerApps(env: Env, identifier: string, signal?: AbortSignal) {
  const rows = await report(
    env,
    ["device", "info", "apps", "--device", identifier, "--no-include-default-apps"],
    "apps",
    signal,
  );
  const details = rows.flatMap((item) => {
    const app = fields(item);
    const id = NativeAppId.safeParse(app.bundleIdentifier);
    if (!id.success || id.data.startsWith("com.apple.") || app.isDeveloperApp === false || app.isSystemApp === true)
      return [];
    return [{ id: id.data, label: text(app.name, 120), version: text(app.version, 48) ?? text(app.bundleVersion, 48) }];
  });
  return NativeApps.parse({ apps: details.map((app) => app.id), details });
}

export async function readApple(env: Env, id: string, kind: string, signal?: AbortSignal) {
  if (kind !== "apps" && kind !== "screen") throw new Error("unavailable");
  const identifier = await target(env, id, signal);
  if (kind === "apps") return developerApps(env, identifier, signal);
  const dir = await mkdtemp(join(tmpdir(), "ramulus-capture-"));
  try {
    const path = join(dir, "screen.png");
    await nativeRun(
      env,
      xcrun,
      ["devicectl", "device", "capture", "screenshot", "--device", identifier, "--destination", path],
      { signal, timeout: 16000 },
    );
    if ((await stat(path)).size > 24 * 1024 * 1024) throw new Error("invalid");
    const bytes = await readFile(path, { signal });
    if (bytes.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") throw new Error("invalid");
    return { bytes, mime: "image/png" };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function controlApple(env: Env, input: NativeDeviceAction): Promise<NativeResult["state"]> {
  if (input.kind !== "app" || (input.operation !== "launch" && input.operation !== "uninstall")) return "unavailable";
  const identifier = await target(env, input.id);
  const apps = await developerApps(env, identifier);
  if (!apps.apps.includes(input.appId)) return "unavailable";
  const command = input.operation === "launch" ? ["process", "launch"] : ["uninstall", "app"];
  await nativeRun(env, xcrun, ["devicectl", "device", ...command, "--device", identifier, input.appId], {
    timeout: 25000,
  });
  return "ok";
}
