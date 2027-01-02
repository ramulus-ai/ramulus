import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { Routes } from "@ramulus/core";
import { describe, expect, it } from "vitest";
import {
  checkAppleCode,
  checkMobileCode,
  checkMobilePluginAssets,
  checkMobilePluginModules,
  createMobileCodeCheck,
  mobilePluginBuild,
  mobilePluginPolicy,
  mobileWebCode,
  remotePluginVersion,
} from "../scripts/plugin-distribution.ts";

const read = (path: string) => readFileSync(resolve(process.cwd(), path), "utf8");

describe("mobile plugin channels", () => {
  const nightly = {
    RAMULUS_DIRECT_APK: "1",
    RAMULUS_DISTRIBUTION: "nightly",
    VITE_RAMULUS_DISTRIBUTION: "nightly",
    RAMULUS_RELEASE_VERSION: "1.2.3-nightly.42",
    VITE_RAMULUS_RELEASE_VERSION: "1.2.3-nightly.42",
  };
  it("enables remote views only for paired direct Nightly assets without changing the local runtime", () => {
    const version = remotePluginVersion(nightly);
    expect(version).toBe(nightly.RAMULUS_RELEASE_VERSION);
    expect(mobilePluginBuild(true, version)).toEqual({
      __RAMULUS_DIRECT_APK__: "true",
      __RAMULUS_STORE_BUILD__: "true",
      __RAMULUS_REMOTE_PLUGINS__: "true",
    });
    const native = JSON.parse(read("android/app/src/nightly/assets/plugin-channel.json"));
    expect(native).toEqual({ distributionId: "apk", policyVersion: 1, channel: "nightly" });
    expect(mobilePluginPolicy(true, version)).toEqual({
      ...mobilePluginPolicy(true),
      remoteViews: { channel: native.channel, version },
    });
    expect(remotePluginVersion({ ...nightly, RAMULUS_DIRECT_APK: "0" })).toBeUndefined();
    expect(remotePluginVersion({ RAMULUS_DIRECT_APK: "1", RAMULUS_DISTRIBUTION: "nightly" })).toBeUndefined();
    expect(mobilePluginBuild(false, version).__RAMULUS_REMOTE_PLUGINS__).toBe("false");
    expect(mobilePluginPolicy(false, version)).not.toHaveProperty("remoteViews");
    for (const channel of [undefined, "beta", "stable"]) {
      expect(
        remotePluginVersion({ ...nightly, RAMULUS_DISTRIBUTION: channel, VITE_RAMULUS_DISTRIBUTION: channel }),
      ).toBeUndefined();
    }
  });
  it("rejects mismatched or malformed direct Nightly build metadata", () => {
    for (const invalid of [
      { VITE_RAMULUS_DISTRIBUTION: "beta" },
      { RAMULUS_DISTRIBUTION: undefined },
      { RAMULUS_RELEASE_VERSION: undefined },
      { VITE_RAMULUS_RELEASE_VERSION: "1.2.3-nightly.41" },
      ...["1.2.3-beta.42", "1.2.3", "1.2.3-nightly.0", "1.2.3-nightly.2100000001"].map((version) => ({
        RAMULUS_RELEASE_VERSION: version,
        VITE_RAMULUS_RELEASE_VERSION: version,
      })),
    ])
      expect(() => remotePluginVersion({ ...nightly, ...invalid })).toThrow();
  });
  it("requires the remote query marker in Nightly JS alongside both direct update bridges", () => {
    const web = createMobileCodeCheck(true, "web", nightly.RAMULUS_RELEASE_VERSION);
    web.scan(Buffer.from("remoteViews"), "index.html");
    web.scan(Buffer.from("RamulusApkUpdate"), "main.js");
    expect(() => web.finish()).toThrow("remoteViews");
    web.scan(Buffer.from("remoteViews"), "client.js");
    expect(() => web.finish()).toThrow("RamulusFrontend");
    web.scan(Buffer.from("RamulusFrontend"), "updates.js");
    expect(() => web.finish()).not.toThrow();
    expect(() => web.scan(Buffer.from("plugin.draft.import"), "lazy.js")).toThrow("plugin.draft.import");
  });
  it.each([false, true])("distinguishes Android DEX variable names from a remote query for direct %s", (direct) => {
    const native = createMobileCodeCheck(direct, "native", nightly.RAMULUS_RELEASE_VERSION);
    native.scan(Buffer.from("remoteViews\0"), "classes.dex");
    for (const encoding of ["utf8", "utf16le"] as const) {
      expect(() => native.scan(Buffer.from("?remoteViews=1", encoding), "classes2.dex")).toThrow("remoteViews=");
    }
  });
  it.each(["utf8", "utf16le"] as const)("scans both APK channels for private plugin code in %s", (encoding) => {
    const scan = (marker: string, direct: boolean) => checkMobileCode(Buffer.from(marker, encoding), "lazy.js", direct);
    for (const direct of [true, false]) {
      for (const marker of [
        "remoteViews",
        "plugin.draft.create",
        "plugin.draft.import",
        "plugin.draft.checkpoint",
        "plugin.draft.applyCopy",
        "draft-agent-copy",
        "plugin-edit-attachment",
        "plugin.sync",
        "personal-github",
        "github-source",
        "private-directory",
        "private-source-bundle",
        "static-registry",
        "registry-contribution",
        "/user/repos?visibility=private&affiliation=owner&per_page=100&sort=updated&page=2",
        "mutation Plugins($input:CreateCommitOnBranchInput!){createCommitOnBranch(input:$input){commit{oid}}}",
        "/api/plugins/sources/github",
        "/api/plugins/sources/compare",
        "/api/plugins/sources/registry",
        "ramulus-ai/community-plugins",
        "renderDetail={(row, index) => <>",
        "plugin.workspace.batch.apply",
        "plugin.git.push",
        "/api/plugins/measure-targets",
        "/api/plugins/push-target",
        "/api/plugins/push-review",
        "plugin.service.reconcile",
        "plugin.service.start",
        "plugin.operation.run",
        "plugin.model.process",
        "plugin.model.send",
        "plugin.host.trust",
        "/api/plugins/model-review",
        "ramulus-plugin-page-v1",
        "web-graphics",
        "web-program",
        "ramulus-page-worker-v1",
        "plugin-drawing",
        "/api/plugins/tools",
        "defineHost(",
        "trusted-host",
        "export const defineHost=(description,factory)=>({description,factory})",
        "Bun.version===params.version",
        "BUN_RUNTIME_TRANSPILER_CACHE_PATH",
        "https://github.com/oven-sh/bun/releases/download/bun-v1.4.2/bun-darwin-aarch64.zip",
        "plugin-bun",
      ])
        expect(() => scan(marker, direct)).toThrow("lazy.js");
      expect(() => scan("plugin.invoke", direct)).not.toThrow();
      expect(() =>
        scan('{"plugins.offlineReport":"Test coverage","plugins.contribute":"Contribute"}', direct),
      ).not.toThrow();
      expect(() => scan('{"plugins.systemAccess":"host.full","plugins.sync":"ramulus-plugins"}', direct)).not.toThrow();
    }
    expect(() => scan("RamulusApkUpdate", false)).toThrow();
    expect(() => scan("RamulusApkUpdate", true)).not.toThrow();
  });
  it.each(["RamulusApkUpdate", "RamulusFrontend"])("requires %s in direct Web JavaScript", (missing) => {
    const web = createMobileCodeCheck(true, "web");
    web.scan(Buffer.from(missing === "RamulusFrontend" ? "RamulusApkUpdate" : "RamulusFrontend"), "main.js");
    web.scan(Buffer.from(missing), "index.html");
    web.scan(Buffer.from(missing), "runtime.wasm");
    expect(() => web.finish()).toThrow(missing);
  });
  it("accepts separate update chunks and checks native bridges independently", () => {
    const web = createMobileCodeCheck(true, "web");
    web.scan(Buffer.from("RamulusApkUpdate"), "assets/main.mjs");
    web.scan(Buffer.from("RamulusFrontend"), "assets/lazy.js");
    expect(() => web.finish()).not.toThrow();
    const native = createMobileCodeCheck(true, "native");
    native.scan(Buffer.from("RamulusApkUpdate"), "classes.dex");
    native.scan(Buffer.from("RamulusFrontend"), "AndroidManifest.xml");
    expect(() => native.finish()).toThrow("RamulusFrontend");
    native.scan(Buffer.from("RamulusFrontend"), "classes2.dex");
    expect(() => native.finish()).not.toThrow();
  });
  it("does not require direct update bridges for stores and still rejects their presence", () => {
    const web = createMobileCodeCheck(false, "web");
    web.scan(Buffer.from("plugin.invoke"), "main.js");
    expect(() => web.finish()).not.toThrow();
    for (const marker of ["RamulusApkUpdate", "RamulusFrontend"]) {
      expect(() => web.scan(Buffer.from(marker), "lazy.js")).toThrow(marker);
    }
  });
  it("checks the actual Host plugin routes and admits only the built-in reads", () => {
    const allowed = new Set([
      "pluginCapabilities",
      "pluginInstallations",
      "pluginRun",
      "pluginChanges",
      "libraryPlugins",
    ]);
    for (const [name, route] of Object.entries(Routes)) {
      if (!/^(?:plugin|libraryPlugin)/.test(name)) continue;
      const path = typeof route === "string" ? route : (route as (...args: string[]) => string)("example", "run");
      expect(path, name).toMatch(/^\/api\/(?:library\/)?plugins\b/);
      for (const direct of [false, true]) {
        const scan = () => checkMobileCode(Buffer.from(path), "client.js", direct);
        if (allowed.has(name)) expect(scan, name).not.toThrow();
        else expect(scan, name).toThrow("client.js");
      }
    }
  });
  it("rejects runtime binaries, installers and plugin catalogs outside the Web payload", () => {
    for (const name of [
      "base/assets/plugin-runtime/bun",
      "dynamic/lib/arm64-v8a/libbun.so",
      "assets/helpers/bun",
      "assets/bun-darwin-aarch64.zip",
      "Frameworks/Bun.framework/Info.plist",
      "PlugIns/ShareExtension.appex/plugin-directory.json",
      "public/plugin-registry/hash/registry.json",
      "other/assets/plugin-bun/digest/runtime",
    ]) {
      expect(() => checkMobilePluginAssets([name])).toThrow(name);
      expect(() => checkMobilePluginAssets([name.replaceAll("/", "\\")])).toThrow();
    }
    expect(() =>
      checkMobilePluginAssets([
        "assets/plugin-channel.json",
        "public/plugin-distribution.json",
        "public/assets/bundle.js",
      ]),
    ).not.toThrow();
  });
  it("admits only the built-in Workbench plugin surface, including lazy chunks on Windows", () => {
    const path = "/repo/packages/workbench-ui/src/plugins/";
    const check = (id: string, renderedLength = 1) => checkMobilePluginModules({ [id]: { renderedLength } }, "lazy.js");
    for (const name of [
      "PluginPage.tsx",
      "PluginTab.tsx",
      "tab.ts",
      "PluginThemes.tsx",
      "theme.ts",
      "ProviderSetup.tsx",
      "plugin-page.html?raw",
      "templates.ts",
      "author-completion.ts",
      "Contribution.tsx",
      "RegistryPicker.tsx",
      "registry-review.ts",
      "PluginDrafts.tsx",
      "AgentChanges.tsx",
      "DraftSource.tsx",
      "DraftFiles.tsx",
      "source-project.ts",
      "SourceTransfer.tsx",
      "GithubPicker.tsx",
      "PersonalSync.tsx",
      "new-feature/View.tsx",
    ]) {
      const id = path + name;
      expect(() => check(id)).toThrow(name);
      expect(() => check(id.replaceAll("/", "\\"))).toThrow("lazy.js");
      expect(() => check(id, 0)).not.toThrow();
    }
    expect(() => check(`${path}PluginView.tsx`)).not.toThrow();
    expect(() => check("/repo/packages/i18n/src/catalogs/en.ts")).not.toThrow();
  });
  it("checks executable web assets even when emitted outside a JavaScript chunk", () => {
    for (const name of ["index.html", "data.HTM", "page.js", "lazy.mjs", "loader.cjs", "runtime.wasm"]) {
      expect(mobileWebCode.test(name)).toBe(true);
    }
    expect(mobileWebCode.test("manifest.json")).toBe(false);
  });
  it.each(["App", "ShareExtension"])("checks the Apple launcher and debug library for %s", (name) => {
    const bundle = mkdtempSync(resolve(tmpdir(), "plugin-apple-"));
    const file = resolve(bundle, name);
    const library = `${file}.debug.dylib`;
    try {
      writeFileSync(file, "plugin.invoke");
      expect(() => checkAppleCode(bundle, name)).not.toThrow();
      expect(() => checkAppleCode(bundle, `../${name}`)).toThrow("Missing Apple executable");
      writeFileSync(library, "plugin.model.send", "utf16le");
      expect(() => checkAppleCode(bundle, name)).toThrow(`plugin.model.send in ${library}`);
      writeFileSync(library, "plugin.input");
      writeFileSync(file, "RamulusApkUpdate");
      expect(() => checkAppleCode(bundle, name)).toThrow(`RamulusApkUpdate in ${file}`);
    } finally {
      rmSync(bundle, { recursive: true, force: true });
    }
  });
  it.each([false, true])("pairs the web and Android policies for direct delivery %s", (direct) => {
    const mode = direct ? "direct" : "store";
    const id = direct ? "apk" : "play";
    const native = JSON.parse(read(`android/app/src/${mode}/assets/plugin-channel.json`));
    const web = mobilePluginPolicy(direct);
    expect(web.updates).toBe(mode);
    expect(web.profiles.find((channel) => channel.distributionId === id)).toMatchObject(native);
    expect(web.profiles.map((profile) => profile.distributionId)).toEqual(
      direct ? ["apk"] : ["play", "app-store", "testflight"],
    );
    expect(mobilePluginBuild(direct)).toEqual({
      __RAMULUS_DIRECT_APK__: String(direct),
      __RAMULUS_STORE_BUILD__: "true",
      __RAMULUS_REMOTE_PLUGINS__: "false",
    });
    for (const channel of web.profiles) {
      expect(channel.compiledFeatures).toEqual(["builtin"]);
      expect(channel.capabilities).toEqual(["workspace.changes.read"]);
    }
  });
  it("uses one Apple store policy for both distribution stages", () => {
    const apple = read("ios/App/App/Info.plist");
    expect(apple).toMatch(/<key>RamulusPluginDistribution<\/key>\s*<string>app-store<\/string>/);
    const [, store, test] = mobilePluginPolicy(false).profiles;
    expect({ ...store, distributionId: "testflight" }).toEqual(test);
  });
});
