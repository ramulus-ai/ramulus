#!/usr/bin/env node
// Automated SPDX dependency license gate for the Ramulus pnpm workspace.
// Verifies that every workspace package declares Apache-2.0 and that all resolved
// npm dependencies in node_modules/.pnpm use an approved permissive/weak-copyleft
// license or an explicitly documented exception in THIRD_PARTY_NOTICES.md.
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { isExpressionAllowed, reviewedException } from "./license-policy.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const ALLOWED_LICENSES = new Set([
  "MIT",
  "MIT-0",
  "Apache-2.0",
  "BSD",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "ISC",
  "0BSD",
  "Zlib",
  "Unlicense",
  "BlueOak-1.0.0",
  "CC-BY-4.0",
  "CC0-1.0",
  "OFL-1.1",
  "MPL-2.0",
  "Python-2.0",
  "WTFPL",
]);

interface PackageManifest {
  name?: string;
  version?: string;
  license?: string | { type?: string };
  licenses?: Array<{ type?: string }>;
}

function readJson(filePath: string): PackageManifest {
  return JSON.parse(readFileSync(filePath, "utf8")) as PackageManifest;
}

function extractLicense(pkg: PackageManifest): string | null {
  if (typeof pkg.license === "string" && pkg.license.trim()) {
    return pkg.license.trim();
  }
  if (
    pkg.license &&
    typeof pkg.license === "object" &&
    typeof pkg.license.type === "string" &&
    pkg.license.type.trim()
  ) {
    return pkg.license.type.trim();
  }
  if (Array.isArray(pkg.licenses) && pkg.licenses.length > 0) {
    const types = pkg.licenses
      .map((entry) => (typeof entry?.type === "string" ? entry.type.trim() : ""))
      .filter(Boolean);
    if (types.length > 0) return types.join(" OR ");
  }
  return null;
}

function checkWorkspaceManifests(): string[] {
  const errors: string[] = [];
  const manifestPaths: string[] = [join(REPO_ROOT, "package.json")];

  for (const dirName of ["apps", "packages"]) {
    const base = join(REPO_ROOT, dirName);
    if (!existsSync(base)) continue;
    for (const entry of readdirSync(base)) {
      const pj = join(base, entry, "package.json");
      if (existsSync(pj)) manifestPaths.push(pj);
    }
  }

  for (const pj of manifestPaths) {
    const pkg = readJson(pj);
    if (pkg.license !== "Apache-2.0") {
      errors.push(
        `${pj.slice(REPO_ROOT.length + 1)}: expected license "Apache-2.0", got ${JSON.stringify(pkg.license)}`,
      );
    }
  }
  return errors;
}

function auditPnpmStore(): { total: number; flagged: string[]; excepted: string[] } {
  const storeRoot = join(REPO_ROOT, "node_modules/.pnpm");
  if (!existsSync(storeRoot)) {
    throw new Error(`Missing pnpm store at ${storeRoot}. Run pnpm install first.`);
  }

  const seen = new Set<string>();
  const flagged: string[] = [];
  const excepted: string[] = [];

  for (const entry of readdirSync(storeRoot)) {
    if (entry === "node_modules" || entry === "lock.yaml") continue;
    const nmDir = join(storeRoot, entry, "node_modules");
    if (!existsSync(nmDir)) continue;

    for (const item of readdirSync(nmDir)) {
      const candidateDirs = item.startsWith("@")
        ? readdirSync(join(nmDir, item)).map((sub) => join(nmDir, item, sub))
        : [join(nmDir, item)];

      for (const dir of candidateDirs) {
        if (!existsSync(dir) || lstatSync(dir).isSymbolicLink()) continue;
        const pj = join(dir, "package.json");
        if (!existsSync(pj)) continue;

        const pkg = readJson(pj);
        const name = pkg.name ?? "(unnamed)";
        const version = pkg.version ?? "0.0.0";
        const key = `${name}@${version}`;
        if (seen.has(key)) continue;
        seen.add(key);

        const license = extractLicense(pkg);
        if (license && isExpressionAllowed(license, ALLOWED_LICENSES)) continue;

        const exceptionReason = reviewedException(key, license);
        if (exceptionReason) {
          excepted.push(`${key} [${license ?? "MISSING"}]: ${exceptionReason}`);
          continue;
        }

        flagged.push(`${key}: ${license ?? "missing SPDX license"}`);
      }
    }
  }

  return { total: seen.size, flagged, excepted };
}

const workspaceErrors = checkWorkspaceManifests();
const { total, flagged, excepted } = auditPnpmStore();

console.log(`Audited ${total} npm packages in pnpm workspace (${excepted.length} documented exceptions).`);
for (const note of excepted) {
  console.log(`  [exception] ${note}`);
}

if (workspaceErrors.length > 0 || flagged.length > 0) {
  if (workspaceErrors.length > 0) {
    console.error("Workspace package license mismatches:");
    for (const err of workspaceErrors) console.error(`  - ${err}`);
  }
  if (flagged.length > 0) {
    console.error("Disallowed or unknown dependency licenses found:");
    for (const item of flagged) console.error(`  - ${item}`);
  }
  process.exit(1);
}

console.log("PASS: all workspace manifests and npm dependencies comply with the license policy.");
