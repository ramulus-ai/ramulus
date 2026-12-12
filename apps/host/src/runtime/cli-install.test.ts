import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProfileCatalog } from "@ramulus/profile";
import { afterEach, describe, expect, it } from "vitest";
import { CLI_SHIM_MARKER, inspectCliInstallStatus, installCliToPath, uninstallCliFromPath } from "./cli-install.ts";

describe("CLI PATH installation service", () => {
  const dirs: string[] = [];
  const makeTmp = (prefix: string) => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  };

  afterEach(() => {
    while (dirs.length) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it("installs clean managed ramulus and ramulus-computer shims, reports installed, and cleanly uninstalls", () => {
    const root = makeTmp("ramulus-cli-install-");
    const home = join(root, "home");
    const dataDir = join(root, "data");
    const installDir = join(home, ".local", "bin");
    const fakeCliEntry = join(root, "cli", "main.mjs");
    const fakeComputerBin = join(root, "bin", "ramulus-computer");
    mkdirSync(join(root, "cli"), { recursive: true });
    mkdirSync(join(root, "bin"), { recursive: true });
    writeFileSync(fakeCliEntry, "console.log('ok');\n");
    writeFileSync(fakeComputerBin, "#!/bin/sh\necho 'ramulus-computer 0.1.0'\n");
    chmodSync(fakeComputerBin, 0o755);

    const env: NodeJS.ProcessEnv = { HOME: home, PATH: `${installDir}:/usr/bin:/bin` };
    const catalog = new ProfileCatalog();
    const opts = {
      dataDir,
      home,
      env,
      platform: "darwin" as const,
      nodeBin: "/usr/local/bin/node",
      cliEntry: fakeCliEntry,
      profileCatalog: catalog,
      computerCandidates: [fakeComputerBin],
    };

    const initial = inspectCliInstallStatus(opts);
    expect(initial.installDir).toBe(installDir);
    expect(initial.installDirOnPath).toBe(true);
    expect(initial.pathHint).toBeNull();
    expect(initial.ramulus.status).toBe("missing");
    expect(initial.computer.status).toBe("missing");
    expect(initial.builtins.skills).toBeGreaterThanOrEqual(12);

    const installed = installCliToPath(opts);
    expect(installed.ok).toBe(true);
    expect(installed.status.ramulus.status).toBe("installed");
    expect(installed.status.ramulus.managedByRamulus).toBe(true);
    expect(installed.status.computer.status).toBe("installed");
    expect(installed.status.computer.managedByRamulus).toBe(true);

    const shimText = readFileSync(installed.status.ramulus.targetPath, "utf8");
    expect(shimText).toContain(CLI_SHIM_MARKER);
    expect(shimText).toContain(fakeCliEntry);
    expect(shimText).not.toContain("pnpm --dir");
    expect(lstatSync(installed.status.computer.targetPath).isSymbolicLink()).toBe(true);
    expect(readlinkSync(installed.status.computer.targetPath)).toBe(fakeComputerBin);

    const removed = uninstallCliFromPath(opts);
    expect(removed.ok).toBe(true);
    expect(existsSync(installed.status.ramulus.targetPath)).toBe(false);
    expect(existsSync(installed.status.computer.targetPath)).toBe(false);
    expect(removed.status.ramulus.status).toBe("missing");
  });

  it("detects legacy pnpm wrappers as outdated and refuses to overwrite foreign binaries without force", () => {
    const root = makeTmp("ramulus-cli-conflict-");
    const home = join(root, "home");
    const dataDir = join(root, "data");
    const installDir = join(home, ".local", "bin");
    const fakeCliEntry = join(root, "cli", "main.mjs");
    mkdirSync(installDir, { recursive: true });
    mkdirSync(join(root, "cli"), { recursive: true });
    writeFileSync(fakeCliEntry, "console.log('ok');\n");

    const env: NodeJS.ProcessEnv = { HOME: home, PATH: "/usr/bin:/bin" };
    const opts = {
      dataDir,
      home,
      env,
      platform: "linux" as const,
      nodeBin: "/usr/bin/node",
      cliEntry: fakeCliEntry,
      computerCandidates: [],
    };

    // 1. Legacy pnpm wrapper -> outdated + managedByRamulus
    writeFileSync(join(installDir, "ramulus"), '#!/bin/sh\nexec pnpm --dir "$HOME/dev/ramulus" ramulus "$@"\n');
    chmodSync(join(installDir, "ramulus"), 0o755);
    const legacy = inspectCliInstallStatus(opts);
    expect(legacy.ramulus.status).toBe("outdated");
    expect(legacy.ramulus.managedByRamulus).toBe(true);
    expect(legacy.installDirOnPath).toBe(false);
    expect(legacy.pathHint).toContain('export PATH="$HOME/.local/bin:$PATH"');

    // 2. Foreign non-Ramulus script -> conflict, refuses without force, preserves file on uninstall
    writeFileSync(join(installDir, "ramulus"), "#!/bin/sh\necho 'unrelated tool'\n");
    const conflict = inspectCliInstallStatus(opts);
    expect(conflict.ramulus.status).toBe("conflict");
    expect(conflict.ramulus.managedByRamulus).toBe(false);

    const refused = installCliToPath(opts);
    expect(refused.ok).toBe(false);
    expect(readFileSync(join(installDir, "ramulus"), "utf8")).toContain("unrelated tool");

    uninstallCliFromPath(opts);
    expect(readFileSync(join(installDir, "ramulus"), "utf8")).toContain("unrelated tool");

    // 3. Explicit force replaces conflict cleanly
    const forced = installCliToPath(opts, { force: true });
    expect(forced.ok).toBe(true);
    expect(forced.status.ramulus.status).toBe("installed");
    expect(forced.status.ramulus.onPath).toBe(false);
  });

  it("detects PATH shadowing when an earlier directory contains another ramulus executable", () => {
    const root = makeTmp("ramulus-cli-shadow-");
    const home = join(root, "home");
    const dataDir = join(root, "data");
    const earlierBin = join(root, "earlier-bin");
    const installDir = join(home, ".local", "bin");
    const fakeCliEntry = join(root, "cli", "main.mjs");
    mkdirSync(earlierBin, { recursive: true });
    mkdirSync(join(root, "cli"), { recursive: true });
    writeFileSync(fakeCliEntry, "console.log('ok');\n");
    writeFileSync(join(earlierBin, "ramulus"), "#!/bin/sh\necho old\n");
    chmodSync(join(earlierBin, "ramulus"), 0o755);

    const env: NodeJS.ProcessEnv = { HOME: home, PATH: `${earlierBin}:${installDir}:/usr/bin` };
    const opts = {
      dataDir,
      home,
      env,
      platform: "darwin" as const,
      nodeBin: "/usr/bin/node",
      cliEntry: fakeCliEntry,
      computerCandidates: [],
    };

    const res = installCliToPath(opts);
    expect(res.ok).toBe(true);
    expect(res.status.ramulus.status).toBe("shadowed");
    expect(res.status.ramulus.resolvedPath).toBe(join(earlierBin, "ramulus"));
  });

  it("flags legacy hardcoded-Node shims as outdated with clear guidance and remains installed across Node upgrades", () => {
    const root = makeTmp("ramulus-cli-node-upgrade-");
    const home = join(root, "home");
    const dataDir = join(root, "data");
    const installDir = join(home, ".local", "bin");
    const fakeCliEntry = join(root, "cli", "main.mjs");
    mkdirSync(installDir, { recursive: true });
    mkdirSync(join(root, "cli"), { recursive: true });
    writeFileSync(fakeCliEntry, "console.log('ok');\n");

    const env: NodeJS.ProcessEnv = { HOME: home, PATH: `${installDir}:/usr/bin:/bin` };
    const baseOpts = {
      dataDir,
      home,
      env,
      platform: "darwin" as const,
      cliEntry: fakeCliEntry,
      computerCandidates: [],
    };

    // 1. Existing managed shim hardcoding an old Homebrew Cellar Node path -> flagged outdated with clear guidance
    writeFileSync(
      join(installDir, "ramulus"),
      `#!/bin/sh\n# ${CLI_SHIM_MARKER}\nexec '/opt/homebrew/Cellar/node/24.1.0/bin/node' '${fakeCliEntry}' "$@"\n`,
    );
    chmodSync(join(installDir, "ramulus"), 0o755);

    const beforeRepair = inspectCliInstallStatus({
      ...baseOpts,
      nodeBin: "/opt/homebrew/Cellar/node/24.2.0/bin/node",
    });
    expect(beforeRepair.ramulus.status).toBe("outdated");
    expect(beforeRepair.ramulus.managedByRamulus).toBe(true);
    expect(beforeRepair.ramulus.detail).toContain("dynamic Node resolution");

    // 2. Repair upgrades to dynamic shim with zero versioned path
    const repaired = installCliToPath({
      ...baseOpts,
      nodeBin: "/opt/homebrew/Cellar/node/24.2.0/bin/node",
    });
    expect(repaired.ok).toBe(true);
    expect(repaired.status.ramulus.status).toBe("installed");
    const shimText = readFileSync(repaired.status.ramulus.targetPath, "utf8");
    expect(shimText).not.toContain("/Cellar/node/24.2.0");
    expect(shimText).toContain("command -v node");

    // 3. Subsequent Node version upgrade does NOT cause the shim to go outdated or break
    const afterUpgrade = inspectCliInstallStatus({
      ...baseOpts,
      nodeBin: "/opt/homebrew/Cellar/node/25.0.0/bin/node",
    });
    expect(afterUpgrade.ramulus.status).toBe("installed");
  });
});
