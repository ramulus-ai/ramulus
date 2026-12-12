import { describe, expect, it } from "vitest";
import { resolveBundledBuiltinsDir, resolveBundledRuntimesDir, resolveLocalHostEntry } from "./host-entry.ts";

describe("resolveLocalHostEntry", () => {
  it("prefers bundled Resources/host/main.mjs when packaged", () => {
    const entry = resolveLocalHostEntry({
      isPackaged: true,
      appPath: "/Applications/Ramulus.app/Contents/Resources/app",
      resourcesPath: "/Applications/Ramulus.app/Contents/Resources",
      env: {},
      exists: (p) => p === "/Applications/Ramulus.app/Contents/Resources/host/main.mjs",
    });
    expect(entry).toBe("/Applications/Ramulus.app/Contents/Resources/host/main.mjs");
  });

  it("uses monorepo apps/host/src/main.ts when unpackaged", () => {
    const entry = resolveLocalHostEntry({
      isPackaged: false,
      appPath: "/Users/dev/ramulus/apps/desktop",
      resourcesPath: "/Users/dev/ramulus/node_modules/electron/dist/Electron.app/Contents/Resources",
      env: {},
      exists: (p) => p === "/Users/dev/ramulus/apps/host/src/main.ts",
    });
    expect(entry).toBe("/Users/dev/ramulus/apps/host/src/main.ts");
  });

  it("honors explicit RAMULUS_HOST_ENTRY override", () => {
    const entry = resolveLocalHostEntry({
      isPackaged: true,
      appPath: "/Applications/Ramulus.app/Contents/Resources/app",
      resourcesPath: "/Applications/Ramulus.app/Contents/Resources",
      env: { RAMULUS_HOST_ENTRY: "/custom/host/main.mjs" },
      exists: () => false,
    });
    expect(entry).toBe("/custom/host/main.mjs");
  });
});

describe("resolveBundledRuntimesDir", () => {
  it("resolves Resources/runtimes/bin when packaged", () => {
    expect(
      resolveBundledRuntimesDir({
        isPackaged: true,
        resourcesPath: "/Applications/Ramulus.app/Contents/Resources",
        env: {},
      }),
    ).toBe("/Applications/Ramulus.app/Contents/Resources/runtimes/bin");
  });

  it("honors RAMULUS_BUNDLED_RUNTIMES_DIR override and returns null unpackaged unless staged", () => {
    expect(
      resolveBundledRuntimesDir({
        isPackaged: false,
        resourcesPath: "/dev/resources",
        env: { RAMULUS_BUNDLED_RUNTIMES_DIR: "/custom/runtimes/bin" },
        exists: () => false,
      }),
    ).toBe("/custom/runtimes/bin");

    expect(
      resolveBundledRuntimesDir({
        isPackaged: false,
        resourcesPath: "/dev/resources",
        env: {},
        exists: () => false,
      }),
    ).toBeNull();

    expect(
      resolveBundledRuntimesDir({
        isPackaged: false,
        resourcesPath: "/dev/resources",
        env: {},
        exists: (p) => p === "/dev/resources/runtimes/bin",
      }),
    ).toBe("/dev/resources/runtimes/bin");
  });
});

describe("resolveBundledBuiltinsDir", () => {
  it("resolves Resources/builtins when packaged and honors RAMULUS_BUILTINS_DIR override", () => {
    expect(
      resolveBundledBuiltinsDir({
        isPackaged: true,
        resourcesPath: "/Applications/Ramulus.app/Contents/Resources",
        env: {},
      }),
    ).toBe("/Applications/Ramulus.app/Contents/Resources/builtins");

    expect(
      resolveBundledBuiltinsDir({
        isPackaged: true,
        resourcesPath: "/Applications/Ramulus.app/Contents/Resources",
        env: { RAMULUS_BUILTINS_DIR: "/custom/builtins" },
      }),
    ).toBe("/custom/builtins");

    expect(
      resolveBundledBuiltinsDir({
        isPackaged: false,
        resourcesPath: "/dev/resources",
        env: {},
        exists: () => false,
      }),
    ).toBeNull();

    expect(
      resolveBundledBuiltinsDir({
        isPackaged: false,
        resourcesPath: "/dev/resources",
        env: {},
        exists: (p) => p === "/dev/resources/builtins/skills",
      }),
    ).toBe("/dev/resources/builtins");
  });
});
