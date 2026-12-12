import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";

const [mode, ...options] = process.argv.slice(2);
const filter = mode === "--changed" ? changedPackages() : [];
const require = createRequire(import.meta.url);
const result = spawnSync(
  process.execPath,
  [
    require.resolve("turbo/bin/turbo"),
    "run",
    "check",
    "typecheck",
    "test",
    "--continue=dependencies-successful",
    ...filter,
    ...(mode === "--changed" ? options : process.argv.slice(2)),
  ],
  { stdio: "inherit" },
);
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;

function changedPackages(): string[] {
  const configuredBase = process.env.TURBO_SCM_BASE;
  for (const ref of configuredBase ? [configuredBase] : ["origin/main", "main"]) {
    const base = spawnSync("git", ["merge-base", "--", "HEAD", ref], { encoding: "utf8" });
    if (base.status === 0) {
      const commit = base.stdout.trim();
      console.error(`Verifying changes since ${ref} (${commit.slice(0, 12)}).`);
      // Retain the root Biome check even when only a leaf package or no package changed.
      return ["--filter=./", `--filter=...[${commit}]`];
    }
  }
  console.error("No verification merge base found. Verifying the full workspace.");
  return [];
}
