// Compare local artwork with reviewed records. Optional extracted source trees
// repeat the upstream comparison offline. See scripts/README.md for their layout.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const design = join(root, "design/assets");
const workbench = join(root, "packages/workbench-ui/src/assets");
const upstream = process.argv[2];
assert.ok(process.argv.length <= 3, "Usage: node scripts/integration-icons.ts [source-directory]");

function read(file: string): string {
  return readFileSync(file, "utf8").replaceAll("\r\n", "\n");
}

function files(dir: string): string[] {
  return readdirSync(dir)
    .filter((name) => name !== ".DS_Store")
    .sort();
}

// Compare against the same-named icons/ files of material-icon-theme@5.41.0.
// The digest covers sorted filenames and complete upstream SVGs, separated by NUL.
const canonical = join(design, "file-icons");
const bundled = join(workbench, "file-icons");
const names = files(canonical);
assert.deepEqual(files(bundled), names, "File icon sets differ");
const digest = createHash("sha256");
for (const name of names) {
  const svg = read(join(canonical, name)).trim();
  assert.equal(read(join(bundled, name)).trim(), svg, `File icon mismatch: ${name}`);
  const original = svg.replace(/^<svg aria-hidden="true" focusable="false" /, "<svg ");
  if (upstream) {
    assert.equal(original, read(join(upstream, "material", name)).trim(), `Source mismatch: ${name}`);
  }
  digest.update(`${name}\0${original}\0`);
}
assert.equal(
  digest.digest("hex"),
  "6796b28c41bb99cec2f6333acda3871fbe8e0466e467cbd407c21d07b0f6a0fb",
  "Check file icons against material-icon-theme@5.41.0",
);

function normalizedSvg(svg: string) {
  return svg
    .trim()
    .replace(/^<svg [^>]+>/, (tag) => tag.replaceAll(/ (width|height|focusable|aria-hidden|style)="[^"]+"/g, ""))
    .replace(/<title>[^<]*<\/title>/, "")
    .replaceAll("&#x03b4;", "δ")
    .replaceAll(/>\s+</g, "><")
    .replaceAll(/\s+/g, " ");
}

function paths(svg: string) {
  return Array.from(svg.matchAll(/\sd="([^"]+)"/g), (match) => match[1]);
}

// The Pi site serves an unversioned SVG. Pin its exact contents before comparing
// each colored shape on the local 24-unit canvas. Each node is on a 4x4 grid.
function comparePi(svg: string, original: string) {
  assert.equal(
    createHash("sha256").update(original).digest("hex"),
    "abd66e7868b2d24f0f0895f9237ee8a6dcb22337583b0dc54aeb595acecb4d6b",
    "Pi website artwork changed. Review the new asset before updating its reference.",
  );
  const grid = ["165.29", "282.65", "400", "517.36", "634.72"];
  const shapes = (text: string) =>
    Array.from(text.matchAll(/<path fill="(#[\dA-F]+)" d="([^"]+)"/g), ([, fill, d]) => ({ fill, d }));
  const expected = shapes(original).map(({ fill, d }) => ({
    fill,
    d: d?.replace(/[\d.]+/g, (value) => {
      const index = grid.indexOf(value);
      assert.ok(index >= 0, `Unknown Pi coordinate: ${value}`);
      return String(1 + 5.5 * index);
    }),
  }));
  assert.equal(expected.length, 3);
  assert.deepEqual(shapes(svg), expected, "Pi path or color mismatch");
}

function compare(svg: string, original: string): string {
  if (normalizedSvg(svg) === normalizedSvg(original)) return "svg";
  const bundledPaths = paths(svg);
  const sourcePaths = paths(original);
  if (bundledPaths.length > 0) {
    if (bundledPaths.join("\n") === sourcePaths.join("\n")) return "paths";
    if (bundledPaths.every((path) => sourcePaths.includes(path))) return "subset";
  }
  return "unverified";
}

const records = read(join(import.meta.dirname, "integration-icons.tsv"))
  .trimEnd()
  .split("\n");
assert.equal(records.shift(), "location\tfile\tsha256\tupstream\tmatch");
const inventory = new Map<string, string>();
for (const [location, dir] of Object.entries({ design, workbench })) {
  for (const kind of ["agents", "providers"]) {
    for (const name of files(join(dir, kind))) {
      inventory.set(`${location}/${kind}/${name}`, join(dir, kind, name));
    }
  }
}

const pending: string[] = [];
for (const row of records) {
  const fields = row.split("\t");
  assert.equal(fields.length, 5, row);
  const [location, file, hash, source, match] = fields;
  const id = `${location}/${file}`;
  const path = inventory.get(id);
  assert.ok(path && source && match, `Unexpected, incomplete or duplicate icon record: ${id}`);
  inventory.delete(id);
  const svg = read(path);
  assert.equal(createHash("sha256").update(svg).digest("hex"), hash, `Review changed icon: ${id}`);
  if (match === "unverified") {
    assert.equal(source, "-", id);
    pending.push(id);
    continue;
  }
  if (source === "pi/logo-on-light.svg") {
    assert.equal(file, "agents/pi.svg");
    assert.equal(match, "rescaled");
    if (upstream) comparePi(svg, read(join(upstream, source)));
    continue;
  }
  if (id === "workbench/providers/magpie.svg") {
    assert.equal(source, "magpie/site/public/img/magpie.svg");
    assert.equal(match, "svg");
  } else if (source.startsWith("paseo/")) {
    if (file === "agents/omp.svg") {
      assert.equal(source, "paseo/packages/app/src/components/icons/omp-icon.tsx");
      assert.equal(match, "paths");
    } else {
      assert.match(file, /^agents\/(codewhale|gjc|hoplite)\.svg$/);
      assert.equal(source, `paseo/packages/app/src/assets/acp-provider-icons/${file.slice("agents/".length)}`);
      assert.equal(match, "svg");
    }
  } else {
    assert.match(source, /^(?:lobe(?:-qwen)?\/[a-z0-9-]+|acp\/[a-z0-9-]+\/icon)\.svg$/, id);
  }
  assert.ok(["svg", "paths", "subset"].includes(match), id);
  if (upstream) assert.equal(compare(svg, read(join(upstream, source))), match, `Source mismatch: ${id}`);
}
assert.equal(inventory.size, 0, `Missing icon records: ${[...inventory.keys()].join(", ")}`);

const notices = read(join(root, "THIRD_PARTY_NOTICES.md"));
for (const line of [
  "material-icon-theme/v/5.41.0",
  "Copyright (c) 2025 Material Extensions",
  "Copyright (c) 2023 LobeHub",
  "@lobehub/icons-static-svg/v/1.107.0",
  "@lobehub/icons-static-svg/v/1.80.0",
  "agentclientprotocol/registry/tree/04610330fb6ad51d21f1ada2366ba0ef7bc9f9c7",
  "getpaseo/paseo/blob/06cd31178e1c36ac8ec71663a2bbc9d765df5a86/LICENSE",
  "Copyright (c) 2025-present Mohamed Boudra",
  "https://pi.dev/logo-on-light.svg",
  "Copyright (c) 2026 Earendil Inc.",
  "yetone/magpie/blob/df03aeb35157271e6fb4e6d1087c91763a5a013e/site/public/img/magpie.svg",
  "Copyright (c) 2026 yetone",
  "Permission is hereby granted, free of charge",
]) {
  assert.ok(notices.includes(line), `Missing icon notice: ${line}`);
}
console.log(
  `Checked ${names.length} file icons and ${records.length} integration SVGs. ${pending.length} files have unverified sources. Trademark permissions require separate review.`,
);
if (pending.length) console.log(`Unverified: ${pending.join(", ")}`);
