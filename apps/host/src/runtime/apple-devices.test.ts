import { randomUUID } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { NativeRequest } from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { appleDevices, appleInventory, controlApple, readApple } from "./apple-devices.ts";
import { createSimulator } from "./native-devices.ts";
import * as tools from "./native-tools.ts";

const identifier = randomUUID();
const id = `apple:${identifier}`;
const ipad = {
  identifier,
  hardwareProperties: { deviceType: "iPad", reality: "physical", marketingName: "iPad Air", udid: "hidden" },
  deviceProperties: { name: "Test Tablet", osVersionNumber: "26.5", developerModeStatus: "enabled" },
  connectionProperties: {
    pairingState: "paired",
    tunnelState: "connected",
    transportType: "wired",
    hostname: "private",
  },
};
const paths: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const path of paths.splice(0)) expect(existsSync(path)).toBe(false);
});
function fixture(rows: unknown[]) {
  return vi.spyOn(tools, "nativeRun").mockImplementation(async (_, file, args) => {
    expect(file).toBe("/usr/bin/xcrun");
    expect(args[0]).toBe("devicectl");
    if (args.includes("--json-output")) {
      const path = args[args.indexOf("--json-output") + 1]!;
      paths.push(path);
      const result = args.includes("apps")
        ? {
            apps: [
              { bundleIdentifier: "dev.example.test", name: "Sample", version: "1.1" },
              { bundleIdentifier: "com.apple.Settings" },
              { bundleIdentifier: "dev.not.mine", isDeveloperApp: false },
              { bundleIdentifier: "../invalid" },
            ],
          }
        : { devices: rows };
      writeFileSync(path, JSON.stringify({ info: { outcome: "success" }, result }));
    }
    if (args.includes("screenshot") && !args.includes("help")) {
      const path = args[args.indexOf("--destination") + 1]!;
      paths.push(path);
      writeFileSync(path, Buffer.from("89504e470d0a1a0a", "hex"));
    }
    return Buffer.alloc(0);
  });
}

describe("physical Apple devices", () => {
  it("recognizes only physical phones and tablets and separates trust, reachability and developer mode", () => {
    const rows = appleDevices(
      [
        ipad,
        {
          ...ipad,
          identifier: randomUUID(),
          hardwareProperties: { deviceType: "iPhone", reality: "physical" },
          connectionProperties: { pairingState: "unpaired" },
        },
        {
          ...ipad,
          identifier: randomUUID(),
          connectionProperties: { pairingState: "paired", tunnelState: "unavailable" },
        },
        { ...ipad, identifier: randomUUID(), deviceProperties: { developerModeStatus: "disabled" } },
        { ...ipad, hardwareProperties: { deviceType: "AppleTV", reality: "physical" } },
        { ...ipad, hardwareProperties: { deviceType: "iPhone", reality: "simulated" } },
        { ...ipad, identifier: "named phone" },
      ],
      true,
    );
    expect(rows.map((d) => d.state)).toEqual(["ready", "unauthorized", "offline", "unauthorized"]);
    expect(rows[0]).toMatchObject({
      id,
      kind: "apple",
      detail: "iPadOS 26.5",
      apple: { family: "iPad", transport: "usb", capture: true },
    });
    expect(JSON.stringify(rows)).not.toMatch(/hidden|private/);
  });

  it("handles property dictionaries without legacy keys and retains the Wi-Fi connection", () => {
    const properties = {
      hardware: ipad.hardwareProperties,
      device: ipad.deviceProperties,
      connection: { pairingState: "paired", transportType: "localNetwork" },
      state: { availability: "available" },
    };
    expect(appleDevices([{ identifier, properties }], false)).toMatchObject([
      { id, state: "ready", apple: { family: "iPad", capture: false, transport: "wifi" } },
    ]);
  });

  it("discovers without reading apps or pixels and rechecks the exact pairing for each screenshot", async () => {
    const rows = [ipad];
    const run = fixture(rows);
    expect((await appleInventory({})).devices[0]?.id).toBe(id);
    expect(run.mock.calls.every(([, , args]) => args[1] === "list" || args[1] === "help")).toBe(true);
    expect(await readApple({}, id, "screen")).toMatchObject({ mime: "image/png" });
    expect(run.mock.calls.at(-1)?.[2]).toContain(identifier);
    rows[0] = { ...ipad, identifier: randomUUID() };
    await expect(readApple({}, id, "screen")).rejects.toThrow("unavailable");
    rows[0] = { ...ipad, connectionProperties: { ...ipad.connectionProperties, pairingState: "unpaired" } };
    await expect(readApple({}, id, "apps")).rejects.toThrow("unavailable");
    expect(run.mock.calls.filter(([, , a]) => a[1] === "device")).toHaveLength(1);
  });

  it("only acts on current developer apps and never accepts simulator controls or arbitrary targets", async () => {
    const run = fixture([ipad]);
    const action = { kind: "app", id, operation: "launch", appId: "dev.example.test" } as const;
    expect(await readApple({}, id, "apps")).toMatchObject({ apps: [action.appId] });
    expect(await controlApple({}, action)).toBe("ok");
    expect(run.mock.calls.at(-1)?.[2]).toEqual([
      "devicectl",
      "device",
      "process",
      "launch",
      "--device",
      identifier,
      action.appId,
    ]);
    expect(await controlApple({}, { ...action, appId: "com.apple.Settings", operation: "uninstall" })).toBe(
      "unavailable",
    );
    expect(await controlApple({}, { ...action, operation: "terminate" })).toBe("unavailable");
    expect(await controlApple({}, { kind: "tap", id, x: 1, y: 2 })).toBe("unavailable");
    await expect(readApple({}, "apple:Test Tablet", "screen")).rejects.toThrow("unavailable");
    expect(run.mock.calls.some(([, , a]) => a.includes("uninstall") || a.includes("Test Tablet"))).toBe(false);
    expect(await controlApple({}, { ...action, operation: "uninstall" })).toBe("ok");
    expect(run.mock.calls.at(-1)?.[2]).toEqual([
      "devicectl",
      "device",
      "uninstall",
      "app",
      "--device",
      identifier,
      action.appId,
    ]);
  });
  it("treats missing device tools separately from a failed inventory", async () => {
    const run = vi.spyOn(tools, "nativeRun").mockRejectedValue(new Error("not installed"));
    expect(await appleInventory({})).toEqual({ devices: [], discovery: "setup" });
    run.mockResolvedValue(Buffer.from("invalid"));
    expect(await appleInventory({})).toEqual({ devices: [], discovery: "unavailable" });
  });
});
describe("iOS simulator creation", () => {
  const runtime = "com.apple.CoreSimulator.SimRuntime.iOS-26-5";
  const model = "com.apple.CoreSimulator.SimDeviceType.iPad-Pro";
  const action = { kind: "simCreate", id: "sim:create", name: "Tablet Lab", runtime, model } as const;
  it("rejects paths, flags and an arbitrary creation lock", () => {
    const valid = (extra: object) =>
      NativeRequest.safeParse({
        commandId: `c-${randomUUID()}`,
        instance: randomUUID(),
        action: { ...action, ...extra },
      }).success;
    expect(valid({})).toBe(true);
    for (const change of [
      { id: "sim:other" },
      { model: "-flag" },
      { runtime: "/tmp/custom" },
      { name: "../Test" },
      { name: "--set" },
    ])
      expect(valid(change)).toBe(false);
  });
  it.runIf(process.platform === "darwin")(
    "checks the current model and confirms the returned UDID without booting",
    async () => {
      const devices: Record<string, unknown[]> = { [runtime]: [] };
      const run = vi.spyOn(tools, "nativeRun").mockImplementation(async (_, __, args) => {
        if (args.includes("create")) {
          devices[runtime] = [{ name: action.name, udid: identifier, state: "Shutdown" }];
          return Buffer.from(identifier);
        }
        return Buffer.from(
          JSON.stringify({
            devices,
            runtimes: [
              {
                identifier: runtime,
                isAvailable: true,
                version: "26.5",
                supportedDeviceTypes: [{ identifier: model, name: "iPad Pro" }],
              },
            ],
          }),
        );
      });
      expect(await createSimulator({}, { ...action, model: `${model}-missing` })).toBe("unavailable");
      expect(await createSimulator({}, action)).toBe("ok");
      expect(await createSimulator({}, action)).toBe("conflict");
      expect(run.mock.calls.filter(([, , a]) => a.includes("create"))).toHaveLength(1);
      expect(run.mock.calls.some(([, , a]) => a.includes("boot"))).toBe(false);
    },
  );
});
