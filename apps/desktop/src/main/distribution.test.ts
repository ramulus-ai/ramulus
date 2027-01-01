import { normalize } from "node:path";
import { describe, expect, it } from "vitest";
import {
  compareNightlyVersions,
  desktopRuntimeIdentity,
  isNightlyReleaseVersion,
  pluginPreviewRuntime,
  resolveDesktopDistribution,
  resolveDesktopRuntimeEnvironment,
  resolveDesktopUpdateTarget,
} from "./distribution.ts";

describe("Desktop distribution identity", () => {
  it("reserves the plugin runtime for the separately named local ARM64 Mac app", () => {
    const mac = { packaged: true, mas: false, platform: "darwin", arch: "arm64", name: "Ramulus Plugins" };
    const inherited = {
      RAMULUS_HOME: "/user/.ramulus",
      RAMULUS_HOST_URL: "http://127.0.0.1:4317",
      RAMULUS_HOST_ENTRY: "/other/main.mjs",
      RAMULUS_PERSONAL_DIR: "/user/Ramulus/Personal",
      RAMULUS_SPACES_DIR: "/user/Ramulus",
      RAMULUS_LOCAL_PREVIEW: "1",
      npm_node_execpath: "/other/node",
    };
    const runtime = (build: typeof mac) => pluginPreviewRuntime(build, "/Resources", "/user", inherited);
    for (const variation of [
      { name: "Ramulus" },
      { name: "Ramulus Nightly" },
      { packaged: false },
      { mas: true },
      { platform: "linux" },
      { arch: "x64" },
    ])
      expect(runtime({ ...mac, ...variation })).toBeUndefined();
    expect(runtime(mac)).toMatchObject({
      node: normalize("/Resources/plugin-runtime/node"),
      environment: {
        RAMULUS_HOME: normalize("/user/.ramulus-plugins"),
        RAMULUS_SPACES_DIR: normalize("/user/.ramulus-plugins/spaces"),
        RAMULUS_PERSONAL_DIR: normalize("/user/.ramulus-plugins/spaces/Personal"),
        RAMULUS_HOST_ENTRY: normalize("/Resources/host/main.mjs"),
        RAMULUS_HOST_LISTEN: "127.0.0.1",
        RAMULUS_HOST_URL: "http://127.0.0.1:15323",
        RAMULUS_LOCAL_PREVIEW: "1",
        RAMULUS_PLUGIN_PREVIEW: "1",
      },
    });
    const custom = pluginPreviewRuntime(mac, "/Resources", "/user", { RAMULUS_PLUGINS_HOME: "/test/private" });
    expect(custom?.environment.RAMULUS_SPACES_DIR).toBe(normalize("/test/private/spaces"));
  });

  it("derives packaged identity from the installed version and ignores environment overrides", () => {
    expect(
      resolveDesktopDistribution({ isPackaged: true, version: "1.2.3-nightly.18", environmentDistribution: "stable" }),
    ).toBe("nightly");
    expect(
      resolveDesktopDistribution({ isPackaged: true, version: "1.2.3-beta.2", environmentDistribution: "nightly" }),
    ).toBe("beta");
    expect(resolveDesktopDistribution({ isPackaged: true, version: "1.2.3", environmentDistribution: "nightly" })).toBe(
      "stable",
    );
    expect(
      resolveDesktopDistribution({ isPackaged: false, version: "0.0.0", environmentDistribution: "nightly" }),
    ).toBe("nightly");
    expect(isNightlyReleaseVersion("1.2.3-nightly.18")).toBe(true);
    expect(isNightlyReleaseVersion("1.2.3-nightly.018")).toBe(false);
    expect(isNightlyReleaseVersion("1.2.3-nightly.0")).toBe(false);
    expect(isNightlyReleaseVersion("1.2.3-nightly.4+build")).toBe(false);
  });

  it("resolves distinct Nightly app, protocol, command, and default home identity", () => {
    const nightly = desktopRuntimeIdentity("nightly");
    expect(nightly).toEqual({
      distribution: "nightly",
      appId: "dev.ramulus.desktop.nightly",
      appName: "Ramulus Nightly",
      bonjourService: "_ramulus-nightly._tcp",
      protocolScheme: "ramulus-nightly",
      cliCommand: "ramulus-nightly",
      homeName: ".ramulus-nightly",
    });
    expect(resolveDesktopRuntimeEnvironment({ PATH: "/usr/bin" }, nightly, "/users/tester")).toEqual({
      PATH: "/usr/bin",
      RAMULUS_DISTRIBUTION: "nightly",
      RAMULUS_HOME: normalize("/users/tester/.ramulus-nightly"),
    });
    expect(
      resolveDesktopRuntimeEnvironment(
        { RAMULUS_HOME: "/tmp/isolated", RAMULUS_DISTRIBUTION: "stable" },
        nightly,
        "/home/tester",
      ),
    ).toEqual({ RAMULUS_HOME: "/tmp/isolated", RAMULUS_DISTRIBUTION: "nightly" });
    expect(desktopRuntimeIdentity("beta").appId).toBe("dev.ramulus.desktop");
  });

  it("compares Nightly versions in release order and rejects unsupported targets", () => {
    expect(compareNightlyVersions("1.2.3-nightly.7", "1.2.3-nightly.8")).toBe(-1);
    expect(compareNightlyVersions("1.3.0-nightly.100", "1.2.9-nightly.99")).toBe(1);
    expect(compareNightlyVersions("1.2.9-nightly.99", "1.3.0-nightly.8")).toBeNull();
    expect(compareNightlyVersions("1.2.9-nightly.99", "1.3.0-nightly.99")).toBeNull();
    expect(compareNightlyVersions("1.2.3-beta.1", "1.2.3-nightly.8")).toBeNull();
    expect(resolveDesktopUpdateTarget("darwin", "arm64")).toBe("darwin-arm64");
    expect(resolveDesktopUpdateTarget("win32", "arm64")).toBeNull();
    expect(resolveDesktopUpdateTarget("win32", "x64")).toBe("win32-x64");
    expect(resolveDesktopUpdateTarget("linux", "x64")).toBe("linux-x64-gnu");
    expect(resolveDesktopUpdateTarget("linux", "arm64")).toBeNull();
    expect(resolveDesktopUpdateTarget("linux", "x64", false)).toBeNull();
  });
});
