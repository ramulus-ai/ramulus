import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NativeAvdName, NativeInventory, NativeRequest } from "@ramulus/core";
import { expect, it, vi } from "vitest";
import { androidInventory } from "./android-devices.ts";
import { avdTools, manageAvd } from "./device-avds.ts";

it("rejects unsafe virtual device names and arbitrary image packages", () => {
  for (const name of ["../demo", "a\nb", "-unsafe", "CON", "a.", "", "a b"])
    expect(NativeAvdName.safeParse(name).success).toBe(false);
  expect(
    NativeRequest.safeParse({
      instance: crypto.randomUUID(),
      commandId: `c-${crypto.randomUUID()}`,
      action: { kind: "avdImage", id: "avd:image", image: "platform-tools" },
    }).success,
  ).toBe(false);
});
it.skipIf(process.platform === "win32")(
  "requires a stopped AVD and typed name, and blocks image installs outside the offered package",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "native-avds-"));
    try {
      const env = { ANDROID_HOME: root, ANDROID_AVD_HOME: root, PATH: root, HOME: root };
      const home = join(root, "home");
      symlinkSync(root, home, "dir");
      env.ANDROID_AVD_HOME = home;
      const profile = join(home, "Phone.avd");
      mkdirSync(profile);
      writeFileSync(join(root, "Phone.ini"), `path=${profile}\ntarget=android-36`);
      writeFileSync(join(profile, "config.ini"), "hw.device.name=pixel_6");
      for (const name of ["avdmanager", "sdkmanager"])
        writeFileSync(
          join(root, name),
          `#!/bin/sh\nif read -r answer; then exit 1; fi\necho "$@" >> "${root}/calls"\n`,
          { mode: 0o755 },
        );
      const before: NativeInventory = {
        instance: "test",
        devices: [{ kind: "avd", id: "avd:Phone", name: "Phone", state: "stopped", detail: "android-36" }],
        issues: [],
      };
      const discover = vi.fn(async () => before);
      writeFileSync(join(root, "emulator"), "#!/bin/sh\necho Phone\n", { mode: 0o755 });
      const inspect = async () => {
        const { saved } = await androidInventory(env);
        return NativeInventory.parse({ ...before, devices: saved }).devices[0];
      };
      expect(await inspect()).toEqual(before.devices[0]);
      const remove = { kind: "avdDelete", id: "avd:Phone", confirmName: "Phone" } as const;
      expect(await manageAvd(env, home, { ...remove, confirmName: "phone" }, discover)).toBe("unavailable");
      discover.mockResolvedValueOnce({
        ...before,
        devices: [
          {
            kind: "android",
            avd: "Phone",
            id: "android:2:emulator-5554",
            name: "Phone",
            detail: "emulator-5554",
            state: "ready",
          },
        ],
      });
      expect(await manageAvd(env, home, remove, discover)).toBe("unavailable");
      discover.mockResolvedValueOnce({ ...before, issues: ["adb"] });
      expect(await manageAvd(env, home, remove, discover)).toBe("unavailable");
      discover.mockResolvedValueOnce({
        ...before,
        devices: [
          ...before.devices,
          { kind: "android", id: "android:2:emulator-5554", name: "Demo", detail: "emulator-5554", state: "offline" },
        ],
      });
      expect(await manageAvd(env, home, remove, discover)).toBe("unavailable");
      expect(
        await manageAvd(
          env,
          home,
          { kind: "avdImage", id: "avd:image", image: "system-images;android-30;default;x86_64" },
          discover,
        ),
      ).toBe("unavailable");
      const alias = join(root, "Redirect.avd");
      symlinkSync(profile, alias, "dir");
      writeFileSync(join(root, "Phone.ini"), `path=${alias}\ntarget=android-36`);
      expect(await inspect()).toEqual({ ...before.devices[0], avdProfileIssue: "external" });
      expect(await manageAvd(env, home, remove, discover)).toBe("unavailable");
      writeFileSync(join(root, "Phone.ini"), `path=${profile}\ntarget=android-36`);
      const lock = join(profile, "hardware-qemu.ini.lock");
      writeFileSync(lock, "");
      expect(await inspect()).toEqual({ ...before.devices[0], avdProfileIssue: "locked" });
      expect(await manageAvd(env, home, remove, discover)).toBe("unavailable");
      rmSync(lock);
      expect(await inspect()).toEqual(before.devices[0]);
      const image = (await avdTools(env))!.install!;
      expect(await manageAvd(env, home, { kind: "avdImage", id: "avd:image", image }, discover)).toBe("manual");
      discover.mockResolvedValueOnce(before).mockResolvedValueOnce({ ...before, devices: [] });
      expect(await manageAvd(env, home, remove, discover)).toBe("ok");
      expect(readFileSync(join(root, "calls"), "utf8").trim().split("\n")).toEqual([
        `--sdk_root=${root} --install ${image}`,
        "delete avd -n Phone",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
