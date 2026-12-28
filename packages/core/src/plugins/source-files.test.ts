import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { decodePluginBundle, pluginDirectorySource, pluginSingleSource, verifyPluginBundle } from "./source-bundle.ts";
import {
  pluginFileTitle,
  pluginSourceChanges,
  pluginSourceEntry,
  pluginSourceLimits,
  validPluginPaths,
} from "./source-files.ts";

const hash = async (value: string) => createHash("sha256").update(value).digest("hex");
const files = [
  { path: "plugin.ts", source: 'import { n } from "./n.js";' },
  { path: "n.js", source: "export const n = 1;" },
  { path: "plugin.lock.json", source: "{}" },
  { path: "vendor/helpers/text.ts", source: "export const text = '你好';" },
  ...Array.from({ length: 28 }, (_, i) => ({ path: `locales/${i}.json`, source: "{}" })),
];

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
