import type { NativeDevice } from "@ramulus/core";
import { createI18n, translate } from "@ramulus/i18n";
import { describe, expect, it } from "vitest";
import type { T } from "../i18n.tsx";
import { deviceHostKey, devicePlatform, deviceType, selectedDevice } from "./device-selection.ts";

const avd: NativeDevice = { id: "avd:A", name: "A", detail: "android-36", state: "stopped", kind: "avd" };
const phone: NativeDevice = { id: "android:4:ABC", name: "A", detail: "ABC", state: "ready", kind: "android" };
const live: NativeDevice = { ...phone, id: "android:2:emulator-5554", detail: "emulator-5554", avd: "A" };

describe("selected device", () => {
  it("labels transports without assuming an offline emulator or network endpoint is a USB phone", () => {
    const i18n = createI18n("zh-CN");
    const t: T = (key, values) => translate(i18n, key, values);
    expect(deviceType(phone, t)).toBe("Android 真机");
    expect(deviceType({ ...phone, state: "offline", detail: live.detail }, t)).toBe("Android 模拟器");
    expect(deviceType({ ...live, androidApi: 36 }, t)).toBe(deviceType(avd, t));
    expect(deviceType(avd, t)).toMatch(/Android 模拟器 · API\s36/);
    for (const detail of ["192.0.2.4:3950", "[2001:db8::1]:5555", "adb-test._adb-tls-connect._tcp"])
      expect(deviceType({ ...phone, detail }, t)).toBe("Android 网络设备");
    expect(deviceType({ ...phone, kind: "simulator", name: "iPad", detail: "iOS 26" }, t)).toBe("iPadOS 26 模拟器");
  });
  it("keeps the host key across ephemeral tabs and preserves serials separately from the platform", () => {
    expect(deviceHostKey("devices:tab/d1152/remote:peer")).toBe("remote:peer");
    expect(deviceHostKey("devices:local")).toBe("local");
    expect(devicePlatform(avd)).toBe("Android API\u00a036");
    expect(devicePlatform({ ...live, androidApi: 36 })).toBe(devicePlatform(avd));
    expect(devicePlatform(phone)).toBe("Android · ABC");
    expect(devicePlatform({ ...phone, name: phone.detail, state: "offline" })).toBe("Android");
    expect(devicePlatform({ ...phone, kind: "simulator", name: "iPad Air", detail: "iOS 26.5" })).toBe("iPadOS 26.5");
  });
  it("uses the simulator family for custom names and keeps physical tablets separate", () => {
    const tablet = {
      ...phone,
      id: "sim:1",
      kind: "simulator",
      name: "Lab",
      detail: "iOS 26.5",
      simulatorFamily: "iPad",
    } as const;
    const physical = {
      ...tablet,
      id: "apple:1",
      kind: "apple",
      detail: "iPadOS 26.5",
      apple: { family: "iPad", capture: false },
    } as const;
    const i18n = createI18n("zh-CN");
    const t: T = (key, values) => translate(i18n, key, values);
    expect(deviceType(tablet, t)).toBe("iPadOS 26.5 模拟器");
    expect(deviceType(physical, t)).toBe("iPadOS 26.5 真机");
    expect(selectedDevice(physical, [tablet])).toBeNull();
  });
  it("follows the saved AVD across start and shutdown", () => {
    expect(selectedDevice(avd, [phone, live])).toBe(live);
    expect(selectedDevice(live, [phone, avd])).toBe(avd);
    expect(selectedDevice(avd, [phone])).toBeNull();
  });
  it("does not redirect to a different transport or a reused console", () => {
    expect(selectedDevice(phone, [{ ...phone, id: "android:22:ABC" }, avd])).toBeNull();
    expect(selectedDevice(live, [{ ...live, avd: "B" }])).toBeNull();
    expect(selectedDevice(live, [])).toBeNull();
    expect(selectedDevice(null, [phone])).toBeNull();
  });
});
