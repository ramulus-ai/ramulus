// Lint debt ratchet: prevents regressions in high-value rules that still carry legacy baseline counts
// while keeping `pnpm check` strictly zero-error / zero-warning (`--error-on-warnings`).
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const BIOME_BIN = resolve(dirname(require.resolve("@biomejs/biome/package.json")), "bin/biome");

interface RatchetTarget {
  id: string;
  rule: string;
  paths: readonly string[];
  excludeTests: boolean;
  maxCount: number;
}

const TARGETS: readonly RatchetTarget[] = [
  {
    id: "react-exhaustive-deps",
    rule: "correctness/useExhaustiveDependencies",
    paths: ["packages/workbench-ui/src", "apps/web/src", "apps/desktop/src/renderer", "apps/mobile/src"],
    excludeTests: false,
    maxCount: 0,
  },
  {
    id: "react-array-index-key",
    rule: "suspicious/noArrayIndexKey",
    paths: ["packages/workbench-ui/src", "apps/web/src", "apps/desktop/src/renderer", "apps/mobile/src"],
    excludeTests: false,
    maxCount: 0,
  },
  {
    id: "prod-non-null-assertion",
    rule: "style/noNonNullAssertion",
    paths: ["apps", "packages", "scripts"],
    excludeTests: true,
    maxCount: 0,
  },
];

interface BiomeJsonOutput {
  diagnostics?: Array<{
    category?: string;
    location?: {
      path?: string | { file?: string };
    };
  }>;
}

function diagnosticPath(diag: NonNullable<BiomeJsonOutput["diagnostics"]>[number]): string {
  const raw = diag.location?.path;
  if (typeof raw === "string") return raw;
  return raw?.file ?? "";
}

function runBiomeRule(target: RatchetTarget): Promise<number> {
  return new Promise((resolveCount, reject) => {
    execFile(
      process.execPath,
      [BIOME_BIN, "lint", `--only=${target.rule}`, "--reporter=json", "--max-diagnostics=5000", ...target.paths],
      { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => {
        // Biome exits non-zero when lint diagnostics are reported; only reject on real spawn/empty errors.
        const trimmed = stdout.trim();
        if (!trimmed) {
          reject(error ?? new Error(`Biome returned empty JSON output for ${target.rule}: ${stderr}`));
          return;
        }
        try {
          const parsed = JSON.parse(trimmed) as BiomeJsonOutput;
          const expectedCategory = `lint/${target.rule}`;
          let count = 0;
          for (const diag of parsed.diagnostics ?? []) {
            if (diag.category !== expectedCategory) continue;
            if (target.excludeTests && /\.test\.tsx?$/.test(diagnosticPath(diag))) continue;
            count += 1;
          }
          resolveCount(count);
        } catch (parseErr) {
          reject(parseErr);
        }
      },
    );
  });
}

async function main(): Promise<void> {
  const counts = await Promise.all(TARGETS.map((target) => runBiomeRule(target)));
  let failed = false;
  const summary: string[] = [];

  for (let i = 0; i < TARGETS.length; i += 1) {
    const target = TARGETS[i];
    const actual = counts[i];
    if (!target || actual === undefined) continue;
    summary.push(`${target.id}=${actual}/${target.maxCount}`);
    if (actual > target.maxCount) {
      failed = true;
      console.error(
        `[lint-ratchet] FAIL ${target.id} (${target.rule}): ${actual} > baseline ${target.maxCount} (+${actual - target.maxCount} new violation${actual - target.maxCount === 1 ? "" : "s"}). Fix the new violations instead of raising the baseline.`,
      );
    } else if (actual < target.maxCount) {
      console.log(
        `[lint-ratchet] TIP ${target.id} (${target.rule}) improved to ${actual} (baseline ${target.maxCount}) — lower maxCount in scripts/check-lint-ratchet.ts!`,
      );
    }
  }

  if (failed) {
    process.exitCode = 1;
    return;
  }
  console.log(`[lint-ratchet] PASS (${summary.join(", ")}).`);
}

void main();
