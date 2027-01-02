import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { installRegistry } from "../../../apps/host/src/plugins/install-registry.ts";
import { bundledRegistryDigest } from "../../../apps/host/src/plugins/registry-release.ts";
import { declarationPackages } from "../../../apps/host/src/plugins/system-declarations.ts";

// Keep the upstream code signatures intact. The desktop signer re-signs
// managed tools and native addons, so neither executable belongs there.
export async function stageDesktopPluginFiles(root, resources) {
  const { localBun, verify } = await import("../../../apps/host/src/plugins/bun-install.ts");
  const { verifyLauncher } = await import("../../../apps/host/src/plugins/quickjs-runner.ts");
  await verifyLauncher(AbortSignal.timeout(5000));
  const destination = join(resources, "plugin-runtime");
  mkdirSync(destination);
  copyFileSync(process.execPath, join(destination, "node"));
  copyFileSync(join(dirname(process.execPath), "../LICENSE"), join(destination, "NODE-LICENSE"));
  copyFileSync(localBun(), join(destination, "bun"));
  await verify(join(destination, "bun"));
  await stagePluginFiles(root, resources);
}

// Both Desktop and standalone Nightly use the native runner's verified Node
// distribution and the same pinned Bun. The Host qualifies isolation at use.
export async function stageNightlyDesktopPluginFiles(root, resources, bunSource = "download") {
  const { pluginNodeRelease } = await import("../../../apps/host/src/plugins/node-release.ts");
  const { installBun, release } = await import("../../../apps/host/src/plugins/bun-install.ts");
  if (!pluginNodeRelease.digest || process.versions.node !== pluginNodeRelease.version)
    throw Error("Use the pinned Node release for this Nightly plugin target");
  const destination = join(resources, "host", "plugin-runtime");
  mkdirSync(destination);
  const windows = process.platform === "win32";
  const node = join(destination, windows ? "node.exe" : "node");
  copyFileSync(process.execPath, node);
  if (!windows) chmodSync(node, 0o755);
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(node)) hash.update(bytes);
  if (hash.digest("hex") !== pluginNodeRelease.digest) throw Error("Unexpected Nightly plugin Node binary");
  if (process.platform === "darwin")
    execFileSync("/usr/bin/codesign", ["--verify", "--strict", "-R", pluginNodeRelease.requirement, node], {
      env: {},
      timeout: 15000,
    });
  copyFileSync(join(dirname(process.execPath), windows ? "LICENSE" : "../LICENSE"), join(destination, "NODE-LICENSE"));
  copyFileSync(join(root, "scripts/licenses", `bun-${release.version}.txt`), join(destination, "BUN-LICENSE"));
  if (!windows) {
    chmodSync(join(destination, "NODE-LICENSE"), 0o644);
    chmodSync(join(destination, "BUN-LICENSE"), 0o644);
  }

  // Reuse the same archive, digest and signing-team checks for downloads
  // and offline packaging. Keep the temporary install out of user data.
  const staging = mkdtempSync(join(destination, ".bun-"));
  const bun = join(destination, release.binary);
  try {
    const binary = await installBun(staging, bunSource);
    if (!windows) chmodSync(binary, 0o755);
    renameSync(binary, bun);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  // Packaging runs on each native target. Catch incompatible executables here,
  // before signing a build that would silently lose its plugin runtime.
  for (const [path, version] of [
    [node, `v${pluginNodeRelease.version}`],
    [bun, release.version],
  ]) {
    const actual = execFileSync(path, ["--version"], { encoding: "utf8", timeout: 15000, windowsHide: true });
    if (actual.trim() !== version) throw Error(`Unexpected plugin runtime version from ${path}`);
  }
  await stagePluginFiles(root, resources, { includeSnapshot: false });
}

// Guests and the compiler resolve these files at runtime. Stage their exact
// inputs, without package installers, executable shims or a developer's cache.
export async function stagePluginFiles(root, dir, { includeSnapshot = true } = {}) {
  const load = createRequire(join(root, "apps/host/package.json"));
  const host = join(dir, "host");
  const copy = (name, source, files) => {
    for (const file of ["package.json", ...files]) {
      const from = join(source, file);
      if (!lstatSync(from).isFile()) throw Error(`Expected a regular plugin runtime file: ${name}/${file}`);
      const destination = join(host, "node_modules", name, file);
      mkdirSync(dirname(destination), { recursive: true });
      copyFileSync(from, destination);
    }
  };
  const compiler = dirname(load.resolve("typescript"));
  copy("typescript", dirname(compiler), [
    "lib/typescript.js",
    ...readdirSync(compiler)
      .filter((name) => /^lib\.[a-z0-9.]+\.d\.ts$/.test(name))
      .map((name) => `lib/${name}`),
  ]);
  const core = load.resolve("quickjs-emscripten-core");
  const ffi = createRequire(core).resolve("@jitl/quickjs-ffi-types");
  const variant = load.resolve("@jitl/quickjs-wasmfile-release-sync");
  copy("quickjs-emscripten-core", dirname(dirname(core)), ["dist/index.js"]);
  copy("@jitl/quickjs-ffi-types", dirname(dirname(ffi)), ["dist/index.js"]);
  copy("@jitl/quickjs-wasmfile-release-sync", dirname(dirname(variant)), [
    "dist/index.js",
    "dist/ffi.mjs",
    "dist/emscripten-module.mjs",
    "dist/emscripten-module.wasm",
  ]);
  for await (const { name, root: source, paths } of declarationPackages()) copy(name, source, paths);
  const snapshot = join(root, "dist/plugin-registry", bundledRegistryDigest);
  if (includeSnapshot && existsSync(snapshot))
    await installRegistry(snapshot, join(host, "plugin-registry"), bundledRegistryDigest);
}
