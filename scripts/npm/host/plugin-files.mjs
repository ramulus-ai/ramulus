import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync } from "node:fs";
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
