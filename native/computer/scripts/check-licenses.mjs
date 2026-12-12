#!/usr/bin/env node
// Automated SPDX permissive-license gate for native/computer/.
// Fails non-zero if any crate in the Cargo dependency graph uses a copyleft,
// source-available, font-restricted, or unknown license.
import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { isExpressionAllowed } from "../../../scripts/license-policy.mjs";

// Keep synchronized 1:1 with `native/computer/deny.toml` `[licenses].allow`.
const ALLOWED = new Set([
  "MIT",
  "MIT-0",
  "Apache-2.0",
  "Apache-2.0 WITH LLVM-exception",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "ISC",
  "Zlib",
  "BSL-1.0",
  "0BSD",
  "Unicode-3.0",
  "Unlicense",
]);

const manifest = resolve(dirname(fileURLToPath(import.meta.url)), "../Cargo.toml");
const raw = execFileSync("cargo", ["metadata", "--locked", "--manifest-path", manifest, "--format-version", "1"], {
  encoding: "utf8",
  maxBuffer: 64 * 1024 * 1024,
});
const meta = JSON.parse(raw);

const flagged = [];
for (const pkg of meta.packages) {
  const lic = pkg.license;
  if (!lic) {
    flagged.push(`${pkg.name}@${pkg.version}: missing SPDX license (license_file=${pkg.license_file ?? "none"})`);
    continue;
  }
  if (!isExpressionAllowed(lic, ALLOWED)) flagged.push(`${pkg.name}@${pkg.version}: ${lic}`);
}

console.log(`Audited ${meta.packages.length} Cargo packages in native/computer.`);
if (flagged.length > 0) {
  console.error("Non-permissive or unknown licenses found:");
  for (const item of flagged) console.error(`  - ${item}`);
  process.exit(1);
}
console.log("PASS: 0 non-permissive or unknown licenses.");
