import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { pluginContributionCreate, pluginContributionUpdate } from "./contribution-update.ts";
import type { PluginDraft } from "./protocol.ts";
import { PluginContribution, pluginContributionCatalog, pluginContributionFiles } from "./registry.ts";
import {
  decodePluginBundle,
  pluginDirectorySource,
  pluginSingleSource,
  pluginSourceArchiveFiles,
  verifyPluginBundle,
} from "./source-bundle.ts";
import {
  overwrittenPluginEdits,
  pluginFileTitle,
  pluginGuidePath,
  pluginSourceChanges,
  pluginSourceEntry,
  pluginSourceLimits,
  validPluginPaths,
} from "./source-files.ts";

const hash = async (value: string) => createHash("sha256").update(value).digest("hex");

it("accepts one optional package guide only alongside a plugin entry", () => {
  expect(validPluginPaths(["plugin.ts", pluginGuidePath])).toBe(true);
  expect(pluginSourceEntry([pluginGuidePath])).toBeUndefined();
  expect(pluginSourceEntry(["plugin.ts", pluginGuidePath])).toBe("plugin.ts");
  expect(validPluginPaths(["plugin.ts", "skill.md"])).toBe(false);
  expect(validPluginPaths(["plugin.ts", "SKILL.md", "skill.md"])).toBe(false);
});

it("identifies only local edits a whole-tree update would discard", () => {
  const refs = (items: Record<string, string>) => Object.entries(items).map(([path, blobId]) => ({ path, blobId }));
  const original = refs({ "a.ts": "1", "gone.ts": "1", "both.ts": "1", "same.ts": "1", "old.ts": "1" });
  const local = refs({ "a.ts": "2", "new.ts": "1", "both.ts": "2", "same.ts": "2", "old.ts": "1" });
  const incoming = refs({ "a.ts": "1", "gone.ts": "1", "both.ts": "3", "same.ts": "2", "extra.ts": "1" });
  expect(overwrittenPluginEdits(original, local, incoming)).toEqual(["a.ts", "both.ts", "gone.ts", "new.ts"]);
  expect(overwrittenPluginEdits(original, local, local)).toEqual([]);
  expect(overwrittenPluginEdits(original, original, incoming)).toEqual([]);
});
const files = [
  { path: "plugin.ts", source: 'import { n } from "./n.js";' },
  { path: "n.js", source: "export const n = 1;" },
  { path: "plugin.lock.json", source: "{}" },
  { path: "vendor/helpers/text.ts", source: "export const text = '你好';" },
  ...Array.from({ length: 28 }, (_, i) => ({ path: `locales/${i}.json`, source: "{}" })),
];

it("round-trips the complete 32-file source tree without contribution or draft metadata", async () => {
  const bundle = await pluginDirectorySource("my-tool", files, hash);
  const archive = await pluginSourceArchiveFiles({ ...bundle, files: [...bundle.files].reverse() }, hash);
  expect(Object.keys(archive)).toEqual(bundle.files.map((file) => file.path));
  const inputs = Object.entries(archive).map(([path, bytes]) => ({ path, source: new TextDecoder().decode(bytes) }));
  const copy = await pluginDirectorySource("another-name", inputs, hash);
  expect(copy.sourceDigest).toBe(bundle.sourceDigest);
  expect(copy.files).toEqual(bundle.files);
  await expect(pluginSourceArchiveFiles({ ...bundle, sourceDigest: await hash("stale") }, hash)).rejects.toThrow(
    "digest_mismatch",
  );
  const escaped = bundle.files.map((f, i) => (i ? f : { ...f, path: "../outside.ts" }));
  await expect(pluginSourceArchiveFiles({ ...bundle, files: escaped }, hash)).rejects.toThrow();
});

it("prepares one deterministic new contribution against the exact selected catalog and preview", async () => {
  const bundle = await pluginDirectorySource(
    "private-title",
    [...files.slice(0, -1), { path: "lib/extra.ts", source: "\uFEFFexport const extra = 1;\r\n" }],
    hash,
  );
  const draft = {
    draftId: "private-id",
    workspaceId: "private-workspace",
    title: bundle.title,
    status: "ready",
    revision: 2,
    previewRevision: 2,
    previewDigest: await hash("preview"),
    sourceDigest: bundle.sourceDigest,
    files: bundle.files,
  } satisfies PluginDraft;
  const credit = { slug: "review", summary: "Reviewed source", license: "MIT", attribution: "Team" } as const;
  const catalog = '\uFEFF{\r\n  "first": {"summary":"First", "license":"ISC", "attribution":"Other"}\r\n}';
  const created = await pluginContributionCreate(draft, bundle, credit, catalog, hash);
  const reordered = { ...bundle, files: bundle.files.toReversed() };
  expect(await pluginContributionCreate(draft, reordered, credit, catalog, hash)).toEqual(created);
  expect(created.contribution).toEqual(credit);
  expect(created.changes).toEqual([
    { path: "catalog.json", kind: "modified" },
    ...bundle.files.map(({ path }) => ({ path: `plugins/review/${path}`, kind: "added" })),
  ]);
  expect(created.patch).toContain(`-${catalog.replaceAll("\n", "\n-")}\n\\ No newline at end of file\n`);
  expect(created.patch).toContain("+\uFEFF{\r\n");
  expect(created.patch).toContain('+  "review": {\r\n');
  expect(created.patch).toContain("+\uFEFFexport const extra = 1;\r\n");
  expect(created.patch).not.toMatch(/catalog\.entry|private-id|private-workspace|Private Title/);
  const create = (text: string) => pluginContributionCreate(draft, bundle, credit, text, hash);
  await expect(create(catalog.replace("first", "review"))).rejects.toThrow("catalog_conflict");
  await expect(create(catalog.replace("First", "password=example"))).rejects.toThrow("invalid_metadata");
  await expect(
    pluginContributionCreate({ ...draft, previewRevision: 1 }, bundle, credit, catalog, hash),
  ).rejects.toThrow("draft_conflict");
});

it("prepares only one plugin update, including a file-to-folder transition at the 32-file limit", async () => {
  const bundle = await pluginDirectorySource("local-name", files, hash);
  const draft = {
    draftId: "local",
    workspaceId: "home",
    title: bundle.title,
    status: "ready",
    revision: 3,
    previewRevision: 3,
    previewDigest: await hash("preview"),
    sourceDigest: bundle.sourceDigest,
    files: bundle.files,
  } satisfies PluginDraft;
  const base = { name: "review.tsx", bundle: await pluginSingleSource("review.tsx", "export default 1;\r\n", hash) };
  const credit = { summary: "Review", license: "MIT", attribution: "Original team" };
  const catalog = JSON.stringify({ review: credit, other: { ...credit, summary: "Unrelated" } });
  const update = await pluginContributionUpdate(draft, bundle, catalog, base, hash);
  expect(update.contribution).toEqual({ slug: "review", ...credit });
  const reordered = { ...bundle, files: [...bundle.files].reverse() };
  expect(await pluginContributionUpdate(draft, reordered, catalog, base, hash)).toEqual(update);
  expect(update.changes).toHaveLength(33);
  expect(update.changes[0]).toEqual({ path: "plugins/review.tsx", kind: "removed" });
  expect(update.changes.slice(1)).toEqual(
    bundle.files.map((f) => ({ path: `plugins/review/${f.path}`, kind: "added" })),
  );
  expect(update.patch).toContain("-export default 1;\r\n");
  expect(update.patch).toContain("\\ No newline at end of file");
  expect(update.patch).not.toMatch(/catalog\.json|Unrelated|Original team|local-name/);
  const folder = { name: "review", bundle: await pluginDirectorySource("review", files, hash) };
  expect((await pluginContributionUpdate(draft, bundle, catalog, folder, hash)).patch).toBe("");
  await expect(pluginContributionUpdate(draft, bundle, "{}", base, hash)).rejects.toThrow("catalog_missing");
  await expect(
    pluginContributionUpdate(draft, bundle, catalog, { ...base, name: "other.tsx" }, hash),
  ).rejects.toThrow();
  await expect(pluginContributionUpdate(draft, bundle, catalog, { ...base, name: "review" }, hash)).rejects.toThrow();
  await expect(pluginContributionUpdate({ ...draft, previewRevision: 2 }, bundle, catalog, base, hash)).rejects.toThrow(
    "draft_conflict",
  );
  const changed = structuredClone(base);
  changed.bundle.files[0]!.source = "export default 2;";
  await expect(pluginContributionUpdate(draft, bundle, catalog, changed, hash)).rejects.toThrow("digest_mismatch");
  const unsafe = await pluginSingleSource("review.tsx", "password=example", hash);
  await expect(pluginContributionUpdate(draft, bundle, catalog, { ...base, bundle: unsafe }, hash)).rejects.toThrow(
    "invalid_source",
  );
});

it("preserves a complete source tree for a contribution, excluding private state and other catalog entries", async () => {
  const bundle = await pluginDirectorySource("folder-tools", files, hash);
  const credit = { slug: "my-plugin", summary: "An example", license: "MIT", attribution: "Example" } as const;
  const draft = {
    draftId: "local",
    workspaceId: "here",
    title: bundle.title,
    status: "ready",
    revision: 2,
    previewRevision: 2,
    previewDigest: await hash("build"),
    sourceDigest: bundle.sourceDigest,
    files: bundle.files,
  } satisfies PluginDraft;
  const output = await pluginContributionFiles(draft, bundle, credit, hash);
  expect(Object.keys(output).sort()).toEqual(
    ["catalog.entry.json", ...files.map((f) => `plugins/my-plugin/${f.path}`)].sort(),
  );
  for (const f of files) expect(new TextDecoder().decode(output[`plugins/my-plugin/${f.path}`])).toBe(f.source);
  const first = '{"summary":"First", "license":"0BSD", "attribution":"Someone"}';
  const original = `{\r\n  "first": ${first}\r\n}\r\n`;
  const merged = await pluginContributionFiles(draft, bundle, credit, hash, original);
  expect(merged["catalog.entry.json"]).toBeUndefined();
  const catalog = new TextDecoder().decode(merged["catalog.json"]);
  expect(catalog).toContain(`${first},\r\n  "my-plugin"`);
  expect(JSON.parse(catalog)).toEqual({
    first: JSON.parse(first),
    "my-plugin": { summary: credit.summary, license: credit.license, attribution: credit.attribution },
  });
  expect(() => pluginContributionCatalog(credit, catalog)).toThrow("catalog_conflict");
  expect(JSON.parse(new TextDecoder().decode(pluginContributionCatalog(credit, "{}")))).toEqual(
    JSON.parse(new TextDecoder().decode(output["catalog.entry.json"])),
  );
  for (const invalid of [
    original.replace("First", "password=example"),
    `{"first":${first},"first":${first}}`,
    `{"first":${first},"\\u0066irst":${first}}`,
    original.replace("0BSD", "other"),
    "[]",
    "",
    "x".repeat(2 * 1024 * 1024 + 1),
  ])
    expect(() => pluginContributionCatalog(credit, invalid)).toThrow();
  for (const change of [
    { previewRevision: 1 },
    { sourceOrigin: {} },
    { provenance: { kind: "sync", sourceDigest: bundle.sourceDigest } },
    { provenance: { kind: "directory", name: "Team", id: "example", sourceDigest: bundle.sourceDigest } },
    { status: "failed" },
    { files: bundle.files.slice(1) },
  ])
    await expect(
      pluginContributionFiles({ ...draft, ...change } as PluginDraft, bundle, credit, hash),
    ).rejects.toThrow();
  for (const bad of [
    { slug: "../other" },
    { slug: "CON" },
    { slug: "constructor" },
    { slug: "prototype" },
    { license: "" },
    { attribution: "a\nb" },
    { summary: "password=example" },
  ])
    expect(PluginContribution.safeParse({ ...credit, ...bad }).success).toBe(false);
  const damaged = structuredClone(bundle);
  damaged.files[0]!.source += " ";
  await expect(pluginContributionFiles(draft, damaged, credit, hash)).rejects.toThrow("digest_mismatch");
});
it("binds all 32 files including locks, modules and fixtures to one deterministic revision", async () => {
  const bundle = await pluginDirectorySource("folder-tools", files, hash);
  expect(bundle.title).toBe("Folder Tools");
  expect(bundle.files).toHaveLength(32);
  expect(await pluginDirectorySource("folder-tools", files.toReversed(), hash)).toEqual(bundle);
  expect(decodePluginBundle(JSON.stringify(bundle))).toEqual(bundle);
  await verifyPluginBundle(bundle, hash);
  const renamed = await pluginDirectorySource(
    "folder-tools",
    [...files.slice(0, -1), { path: "locales/other.json", source: "{}" }],
    hash,
  );
  expect(renamed.sourceDigest).not.toBe(bundle.sourceDigest);
  expect(pluginSourceChanges(bundle.files, renamed.files)).toEqual({
    files: [{ path: "locales/other.json", blobId: await hash("{}") }],
    deletes: ["locales/27.json"],
  });
  const more = [...files, { path: "extra.ts", source: "export {}" }];
  await expect(pluginDirectorySource("folder-tools", more, hash)).rejects.toThrow();
  expect(() =>
    decodePluginBundle(
      JSON.stringify({ ...bundle, files: [...bundle.files, { path: "x.ts", source: "", blobId: "a".repeat(64) }] }),
    ),
  ).toThrow();
});

it("accepts only one named TS or TSX file or one plugin.ts(x) at the directory root", async () => {
  expect(pluginFileTitle("folder-tools.tsx")).toBe("Folder Tools");
  expect(pluginSourceEntry(["custom.ts"])).toBe("custom.ts");
  expect(pluginSourceEntry(["custom.ts"], true)).toBeUndefined();
  expect(pluginSourceEntry(["plugin.tsx", "data.json", "src/a.js"])).toBe("plugin.tsx");
  for (const path of ["index.js", "a.json", "sub/f.ts", "token.ts", "CON.ts", "x.d.ts", "x-.tsx", "Mixed.ts"]) {
    await expect(pluginSingleSource(path, "export {}", hash)).rejects.toThrow();
  }
  for (const paths of [["plugin.ts", "plugin.tsx"], ["x.ts", "y.js"], ["src/plugin.ts"], ["plugin.js", "src/a.ts"]])
    expect(pluginSourceEntry(paths)).toBeUndefined();
});

it("detects aliases across the whole tree and counts UTF-8 bytes before hashing", async () => {
  for (const paths of [
    ["Lib/a.js", "lib/b.ts"],
    ["x.ts", "X.ts"],
    ["x.ts", "x.ts/n.js"],
    [".env.ts"],
    ["../x.js"],
    ["e\u0301.ts"],
    ["private/token.json"],
    ["vendor/aux.ts"],
    ["package.json"],
    ["a?x.ts"],
    ["a\u202e.ts"],
    [".git/a.js"],
    ["a\\b.js"],
  ])
    expect(validPluginPaths(paths), paths.join(",")).toBe(false);
  const large = "🌱".repeat(pluginSourceLimits.fileBytes / 4);
  const limit = Array.from({ length: 8 }, (_, i) => ({ path: i ? `unit${i}.js` : "plugin.ts", source: large }));
  const bundle = await pluginDirectorySource("tool", limit, hash);
  await verifyPluginBundle(bundle, hash);
  await expect(pluginDirectorySource("tool", [...limit, { path: "add.ts", source: "x" }], hash)).rejects.toThrow(
    "quota_exceeded",
  );
  await expect(pluginDirectorySource("tool", [{ path: "plugin.ts", source: `${large}x` }], hash)).rejects.toThrow(
    "quota_exceeded",
  );
});
