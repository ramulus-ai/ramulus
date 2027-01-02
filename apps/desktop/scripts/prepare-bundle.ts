// Unified cross-platform pre-packaging staging script invoked before electron-builder.
// Builds @ramulus/web and @ramulus/desktop (unless --skip-build), then stages ramulus-computer
// (+ ramulus-computer-uia.exe on Windows), bundled Host/CLI, builtins, managed runtimes,
// and brand icons into apps/desktop/resources/ by delegating to bundle-computer.ts.
import { existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { buildMacPermissionGuide } from "./build-permission-guide.ts";
import {
  bundleHostRuntime,
  nightlyDesktopPlugins,
  runPnpm,
  type StageManagedRuntimesOptions,
  stageBrandIcons,
  stageComputerBinaries,
} from "./bundle-computer.ts";
import { verifyPackagedResources, verifySelfContainedElectronEntries } from "./verify-packaged-host.mjs";

const desktopRoot = resolve(import.meta.dirname, "..");
const repoRoot = resolve(desktopRoot, "../..");

export interface PrepareBundleOptions {
  skipBuild?: boolean | undefined;
  skipCargo?: boolean | undefined;
  skipComputer?: boolean | undefined;
  resourcesDir?: string | undefined;
  platform?: NodeJS.Platform | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  managedRuntimes?: StageManagedRuntimesOptions | undefined;
}

export interface PrepareBundleResult {
  resourcesDir: string;
  computerBinary: string | null;
  computerUiaBinary: string | null;
  hostEntry: string;
  brandIcons: string[];
}

export async function prepareDesktopBundle(options: PrepareBundleOptions = {}): Promise<PrepareBundleResult> {
  const resourcesDir = options.resourcesDir ? resolve(options.resourcesDir) : resolve(desktopRoot, "resources");

  if (!options.skipBuild) {
    console.log("[prepare-bundle] building @ramulus/web and @ramulus/desktop...");
    runPnpm(["--filter", "@ramulus/web", "build"], repoRoot);
    runPnpm(["--filter", "@ramulus/desktop", "build"], repoRoot);
  }

  const desktopOutDir = resolve(desktopRoot, "out");
  if (existsSync(desktopOutDir)) {
    verifySelfContainedElectronEntries(desktopOutDir);
  }

  mkdirSync(resourcesDir, { recursive: true });

  let computerBinary: string | null = null;
  let computerUiaBinary: string | null = null;
  if (!options.skipComputer) {
    const staged = stageComputerBinaries({
      resourcesDir,
      skipCargo: options.skipCargo,
      platform: options.platform,
      env: options.env,
    });
    computerBinary = staged.primary;
    computerUiaBinary = staged.uia;
  }

  const platform = options.managedRuntimes?.platform ?? options.platform ?? process.platform;
  const arch = options.managedRuntimes?.arch ?? process.arch;
  const experimentalPlugins = nightlyDesktopPlugins(process.env.RAMULUS_RELEASE_VERSION ?? "", platform, arch);
  const hostEntry = bundleHostRuntime(resourcesDir, {
    distribution: "desktop",
    managedRuntimes: {
      ...(options.platform ? { platform: options.platform } : {}),
      ...(options.env ? { env: options.env } : {}),
      ...options.managedRuntimes,
    },
  });
  if (experimentalPlugins) {
    const { stageNightlyDesktopPluginFiles } = await import("../../../scripts/npm/host/plugin-files.mjs");
    await stageNightlyDesktopPluginFiles(repoRoot, resourcesDir, (options.env ?? process.env).RAMULUS_STAGE_PLUGIN_BUN);
  }
  const brandIcons = stageBrandIcons(resourcesDir);
  if (platform === "darwin") {
    buildMacPermissionGuide({ resourcesDir, arch, platform });
  }
  verifyPackagedResources(resourcesDir, {
    platform,
    arch,
    requireComputer: !options.skipComputer,
    requireRuntimes: Boolean(
      options.managedRuntimes?.requireBundled ?? (options.env ?? process.env).RAMULUS_REQUIRE_BUNDLED_RUNTIMES === "1",
    ),
    requireWeb: existsSync(resolve(repoRoot, "apps/web/dist/index.html")),
    requireCli: true,
    requireSupervisor: true,
    requireBuiltins: true,
    allowScriptRuntimes: options.managedRuntimes?.allowScriptBinaries,
  });

  console.log(`[prepare-bundle] desktop resources staged at ${resourcesDir}`);
  return {
    resourcesDir,
    computerBinary,
    computerUiaBinary,
    hostEntry,
    brandIcons,
  };
}

function parseCliArgs(argv: readonly string[]): PrepareBundleOptions {
  const options: PrepareBundleOptions = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--skip-build") {
      options.skipBuild = true;
    } else if (arg === "--skip-cargo") {
      options.skipCargo = true;
    } else if (arg === "--skip-computer") {
      options.skipComputer = true;
    } else if (arg === "--resources-dir" && argv[i + 1]) {
      options.resourcesDir = argv[i + 1];
      i += 1;
    } else if (arg?.startsWith("--resources-dir=")) {
      options.resourcesDir = arg.slice("--resources-dir=".length);
    }
  }
  return options;
}

if (import.meta.main) {
  await prepareDesktopBundle(parseCliArgs(process.argv.slice(2)));
}
