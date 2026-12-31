import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PluginCommands, pluginRuntimePolicy, Routes } from "@ramulus/core";

// One Capacitor Web build is used for both stores. The native build selects
// its own channel and updater. This receipt is for packaging checks only.
export const pluginPolicyFile = "plugin-distribution.json";
export function mobilePluginPolicy(direct: boolean) {
  const ids = direct ? (["apk"] as const) : (["play", "app-store", "testflight"] as const);
  return {
    format: 1,
    updates: direct ? "direct" : "store",
    profiles: ids.map((id) => pluginRuntimePolicy(id)),
  };
}
export function mobilePluginBuild(direct: boolean) {
  return {
    __RAMULUS_DIRECT_APK__: JSON.stringify(direct),
    // APK delivery changes the updater only. All current mobile profiles
    // ship exactly the same built-in plugin surface.
    __RAMULUS_STORE_BUILD__: "true",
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

export function checkMobileCode(bytes: Buffer, file: string, direct: boolean) {
  for (const marker of direct ? blockedPluginMarkers : [...blockedPluginMarkers, ...directOnly]) {
    if (bytes.includes(marker) || bytes.includes(Buffer.from(marker, "utf16le")))
      throw new Error(`Disallowed mobile marker ${marker} in ${file}`);
  }
}

// Check each layer independently. Multiple DEX or JS chunks can supply the
// two references, but a manifest or a channel receipt cannot supply either.
export function createMobileCodeCheck(direct: boolean, layer: "web" | "native") {
  const missing = new Set(direct ? updateBridges : []);
  const executable = layer === "web" ? /\.[cm]?js$/i : /\.dex$/;
  return {
    scan(bytes: Buffer, file: string) {
      checkMobileCode(bytes, file, direct);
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
