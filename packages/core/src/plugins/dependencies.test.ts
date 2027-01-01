import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { PluginDependencySummary, pluginLockPath, readPluginDependencies, validatePluginLock } from "./dependencies.ts";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const file = (path: string, source: string) => ({ path, source, blobId: hash(source) });
const main = file("plugin.ts", 'import "@demo/format";');
const index = file("vendor/@demo/format/index.ts", 'export * from "./helper";');
const helper = file("vendor/@demo/format/helper.ts", 'export const text = "你好";');
const pkg = {
  name: "@demo/format",
  version: "1.0.0",
  license: "MIT",
  source: "bundle",
  entry: "index.ts",
  files: [
    { path: "index.ts", sha256: index.blobId },
    { path: "helper.ts", sha256: helper.blobId },
  ],
};
const lock = (...packages: (typeof pkg)[]) =>
  file(pluginLockPath, JSON.stringify({ format: 1, sdkMajor: 1, compiler: "6.0.3", target: "ES2022", packages }));

const read = (...files: ReturnType<typeof file>[]) => readPluginDependencies(files, async (text) => hash(text));

it("uses the same package digest for a verified bundle and Host hashes regardless of member order", async () => {
  const libs = [main, index, helper];
  const packages = await read(...libs, lock(pkg));
  const blobs = new Map(libs.map((f) => [f.path, f.blobId]));
  const reversed = lock({ ...pkg, files: [...pkg.files].reverse() });
  const { name, version, license, entry } = pkg;
  const refs = [
    ["helper.ts", helper.blobId],
    ["index.ts", index.blobId],
  ];
  const descriptor = JSON.stringify([name, version, license, entry, refs]);
  expect(validatePluginLock(reversed.source, blobs)).toEqual({
    entries: [[pkg.name, index.path]],
    packages: [{ name, version, license, descriptor }],
  });
  expect(packages).toEqual([PluginDependencySummary.parse({ name, version, license, digest: hash(descriptor) })]);
  expect(await read(reversed, helper, index, main)).toEqual(packages);
});

it("detects a changed non-entry file at the same name and version as well as license, entry and version changes", async () => {
  const digest = async (dep: typeof pkg, member = helper) => (await read(main, index, member, lock(dep)))[0]?.digest;
  const original = await digest(pkg);
  const changed = file(helper.path, "export const text = 'hello';");
  const files = pkg.files.map((f) => (f.path === "helper.ts" ? { ...f, sha256: changed.blobId } : f));
  expect(await digest({ ...pkg, files }, changed)).not.toBe(original);
  expect(await digest({ ...pkg, entry: "helper.ts" })).not.toBe(original);
  expect(await digest({ ...pkg, license: "ISC" })).not.toBe(original);
  expect(await digest({ ...pkg, version: "1.0.1" })).not.toBe(original);
  await expect(digest(pkg, changed)).rejects.toThrow("digest_mismatch");
});

it("requires an exact lock for every vendored file and accepts dependency-free source", async () => {
  expect(await read(main)).toEqual([]);
  expect(await read(main, lock())).toEqual([]);
  await expect(read(main, index)).rejects.toThrow("dependency_unsupported");
  await expect(read(main, lock(pkg), index)).rejects.toThrow("digest_mismatch");
  const extra = file("vendor/@demo/format/extra.ts", "export {}");
  await expect(read(main, lock(pkg), index, helper, extra)).rejects.toThrow("dependency_unsupported");
});

it("rejects malformed locks, unsupported packages and duplicate names or files", async () => {
  for (const invalid of [
    file(pluginLockPath, "{"),
    file(pluginLockPath, lock(pkg).source.replace('"format":1', '"format":1,"format":1')),
    lock({ ...pkg, license: "unknown" }),
    lock({ ...pkg, source: "remote" }),
    lock({ ...pkg, version: "latest" }),
    lock({ ...pkg, entry: "missing.ts" }),
    lock({ ...pkg, files: [...pkg.files, ...pkg.files] }),
    lock(pkg, pkg),
  ]) {
    await expect(read(main, index, helper, invalid)).rejects.toThrow();
  }
});
