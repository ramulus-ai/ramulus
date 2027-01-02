import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PluginCommands, pluginRuntimePolicy, Routes } from "@ramulus/core";
import { parseNightlyVersionCode } from "../src/build-metadata.ts";

// One Capacitor Web build is used for both stores. The native build selects
// its own channel and updater. This receipt is for packaging checks only.
export const pluginPolicyFile = "plugin-distribution.json";
export function remotePluginVersion(env: NodeJS.ProcessEnv) {
  if (env.RAMULUS_DIRECT_APK !== "1") return;
  // An inherited Host channel alone does not select the Nightly Web build.
  if (!env.VITE_RAMULUS_DISTRIBUTION && !env.RAMULUS_RELEASE_VERSION) return;
  if (env.RAMULUS_DISTRIBUTION !== "nightly" && env.VITE_RAMULUS_DISTRIBUTION !== "nightly") return;
  const version = env.RAMULUS_RELEASE_VERSION;
  if (
    env.RAMULUS_DISTRIBUTION !== "nightly" ||
    env.VITE_RAMULUS_DISTRIBUTION !== "nightly" ||
    !version ||
    version !== env.VITE_RAMULUS_RELEASE_VERSION
  )
    throw new Error("Nightly APK assets require matching native and Web channels and versions.");
  parseNightlyVersionCode(version);
  return version;
}

export function mobilePluginPolicy(direct: boolean, nightlyVersion?: string) {
  const ids = direct ? (["apk"] as const) : (["play", "app-store", "testflight"] as const);
  return {
    format: 1,
    updates: direct ? "direct" : "store",
    ...(direct && nightlyVersion ? { remoteViews: { channel: "nightly", version: nightlyVersion } } : {}),
    profiles: ids.map((id) => pluginRuntimePolicy(id)),
  };
}
export function mobilePluginBuild(direct: boolean, nightlyVersion?: string) {
  return {
    __RAMULUS_DIRECT_APK__: JSON.stringify(direct),
    // A remote view adds no local script or management capabilities.
    __RAMULUS_STORE_BUILD__: "true",
    __RAMULUS_REMOTE_PLUGINS__: JSON.stringify(direct && !!nightlyVersion),
  };
}

// Derive the deny list from the full Host protocol. A new command needs an
// explicit mobile admission before it can appear in a shipped chunk.
const builtinCommands = new Set([
  "plugin.selection",
  "plugin.invoke",
  "plugin.input",
  "plugin.view.release",
  "plugin.cancel",
]);
// Static routes come from the same unrestricted protocol as the Host.
// Parameterized paths below use their literal prefix before interpolation.
const builtinRoutes = new Set<string>([Routes.pluginCapabilities, Routes.pluginInstallations, Routes.pluginChanges]);
const blockedPluginMarkers = [
  ...PluginCommands.map((schema) => schema.shape.type.value).filter((type) => !builtinCommands.has(type)),
  ...Object.values(Routes).flatMap((route) =>
    typeof route === "string" && route.startsWith("/api/plugins/") && !builtinRoutes.has(route) ? [route] : [],
  ),
  "/api/plugins/installations/",
  "/api/plugins/sources/",
  "/api/plugins/proposals",
  "/api/library/plugins/",
  "/editing",
  "runTrace",
  "draft-agent-copy",
  "plugin-edit-attachment",
  "ramulus-plugin-page-v1",
  "web-graphics",
  "web-program",
  "ramulus-page-worker-v1",
  "plugin-drawing",
  "renderDetail={",
  "schedule-success-v1",
  "turn-end-v1",
  // Target the feature gates and integration code. Shared schemas and
  // translations can legitimately mention host.full and ramulus-plugins.
  "registry-contribution",
  "static-registry",
  "private-source-bundle",
  "private-directory",
  "github-source",
  "personal-github",
  "ramulus-ai/community-plugins",
  "/user/repos?visibility=private&affiliation=owner",
  "mutation Plugins($input:CreateCommitOnBranchInput!",
  "trusted-host",
  "defineHost(",
  "defineHost=(description,factory)",
  "Bun.version===params.version",
  "BUN_RUNTIME_TRANSPILER_CACHE_PATH",
  "github.com/oven-sh/bun/releases/",
  "plugin-bun",
  "quickjs-wasm-v1",
  "defineRecipe(",
  "defineAction(",
  "quickjs-emscripten-core",
  "@jitl/quickjs-wasmfile-release-sync",
  "plugin.workspace.root.open",
  "plugin.workspace.batch.preview",
];
const updateBridges = ["RamulusApkUpdate", "RamulusFrontend"];
const directOnly = [
  "android.permission.REQUEST_INSTALL_PACKAGES",
  ...updateBridges,
  "ramulus.mobile.nightlyPrefetch",
  "-android.apk",
];

// A private UI can survive minification without its route, command or label.
// Check the modules contributing actual code, including lazy chunks. Shared
// catalog entries, type imports and fully tree-shaken modules are harmless.
const builtinWorkbench = new Set([
  "channel.ts",
  "change-routes.ts",
  "connection.ts",
  "PanelLinks.tsx",
  "PinnedChangeView.tsx",
  "PluginDiff.tsx",
  "PluginView.tsx",
  "problem.ts",
  "sample-snapshot.ts",
  "view-owner.ts",
  "WorkspacePlugins.tsx",
]);
export function checkMobilePluginModules(modules: Readonly<Record<string, { renderedLength: number }>>, file: string) {
  for (const [id, module] of Object.entries(modules)) {
    if (module.renderedLength === 0) continue;
    const name = /(?:^|\/)packages\/workbench-ui\/src\/plugins\/(.+)$/.exec(id.replaceAll("\\", "/"))?.[1];
    if (name && !builtinWorkbench.has(name)) throw new Error(`Disallowed mobile plugin module ${name} in ${file}`);
  }
}

// Keep the Vite gate and the verifier for native packages in sync.
export const mobileWebCode = /\.(?:html?|[cm]?js|wasm)$/i;

// A runtime or snapshot copied as a native resource may never enter a Vite
// chunk, executable, or DEX file. Inspect all bundle members, including splits.
const privateAsset =
  /(?:^|[/\\])(?:plugin-(?:bun|runtimes?|registry)|plugin-directory\.json|bun(?:\.exe|\.framework|-(?:darwin|linux|windows)-(?:aarch64|x64)(?:\.zip)?)?|bunfig\.toml|libbun\.(?:so|dylib))(?:[/\\]|$)/i;
export function checkMobilePluginAssets(entries: readonly string[]) {
  for (const file of entries) if (privateAsset.test(file)) throw new Error(`Disallowed mobile plugin asset ${file}`);
}

const remoteMarker = "remoteViews";
export function checkMobileCode(bytes: Buffer, file: string, direct: boolean, remote = false) {
  const markers = direct ? blockedPluginMarkers : [...blockedPluginMarkers, ...directOnly];
  // Android dependencies already use remoteViews as a DEX variable name.
  // Match its query form there and keep the bare JS property check elsewhere.
  const query = file.endsWith(".dex") ? `${remoteMarker}=` : remoteMarker;
  for (const marker of direct && remote ? markers : [...markers, query]) {
    if (bytes.includes(marker) || bytes.includes(Buffer.from(marker, "utf16le")))
      throw new Error(`Disallowed mobile marker ${marker} in ${file}`);
  }
}

// Multiple DEX or JS chunks may supply the required references. Manifests
// and channel receipts cannot supply code markers for either layer.
export function createMobileCodeCheck(direct: boolean, layer: "web" | "native", nightlyVersion?: string) {
  const missing = new Set(direct ? updateBridges : []);
  const remote = direct && layer === "web" && !!nightlyVersion;
  if (remote) missing.add(remoteMarker);
  const executable = layer === "web" ? /\.[cm]?js$/i : /\.dex$/;
  return {
    scan(bytes: Buffer, file: string) {
      checkMobileCode(bytes, file, direct, remote);
      if (executable.test(file)) {
        for (const marker of missing) if (bytes.includes(marker)) missing.delete(marker);
      }
    },
    finish() {
      if (missing.size) throw new Error(`Missing direct APK ${layer} bridge: ${[...missing].join(", ")}`);
    },
  };
}

// Xcode can put the application or extension code in a sibling debug dylib
// and leave only a launcher in CFBundleExecutable. Check both layouts.
export function checkAppleCode(bundle: string, executable: unknown) {
  const entries = readdirSync(bundle, { withFileTypes: true });
  if (!entries.some((entry) => entry.name === executable && entry.isFile()))
    throw new Error(`Missing Apple executable in ${bundle}`);
  for (const entry of entries) {
    if (entry.name !== executable && !entry.name.endsWith(".dylib")) continue;
    const file = join(bundle, entry.name);
    if (!entry.isFile()) throw new Error(`Invalid Apple code file ${file}`);
    const bytes = readFileSync(file);
    if (!bytes.length) throw new Error(`Empty Apple code file ${file}`);
    checkMobileCode(bytes, file, false);
  }
}
