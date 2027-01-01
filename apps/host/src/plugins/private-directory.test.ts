import { linkSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PluginDirectoryQuery } from "@ramulus/core";
import { afterEach, expect, it } from "vitest";
import { privateDirectory, readDirectoryConfig } from "./private-directory.ts";

const cleanup: string[] = [];
afterEach(() => {
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});
function source() {
  const base = mkdtempSync(join(tmpdir(), "ramulus-source-"));
  cleanup.push(base);
  const root = join(base, "store");
  mkdirSync(root);
  const config = { sourceId: "eng", name: "Tools", root };
  const file = join(base, "it.json");
  writeFileSync(file, JSON.stringify(config));
  return {
    root,
    base,
    file,
    dir: privateDirectory(config),
    signal: AbortSignal.timeout(5000),
    ref: { id: "word", sourceId: "eng" },
  };
}
it("lists candidates by slug, paginates without paths and leaves unrelated entries untouched", async () => {
  const { root, base, file, signal } = source();
  const directory = await readDirectoryConfig(file);
  for (let i = 10; i < 44; i++) writeFileSync(join(root, `file${i}.ts`), "export {}");
  mkdirSync(join(root, "file11"));
  symlinkSync(base, join(root, "outside"));
  writeFileSync(join(root, "unknown.js"), "nothing");
  const before = readdirSync(root);
  const page = await directory.list(undefined, signal);
  expect(JSON.stringify(page)).not.toContain(root);
  expect(page.entries).toHaveLength(32);
  expect(page.entries.map((e) => e.id)).not.toContain("file11");
  expect((await directory.list(page.next, signal)).entries).toEqual([{ id: "file43", folder: false }]);
  expect((await directory.read({ sourceId: "eng", id: "file43" }, signal)).files[0]?.path).toBe("file43.ts");
  expect(readdirSync(root)).toEqual(before);
  expect(PluginDirectoryQuery.safeParse({ sourceId: "eng", id: "file43", path: "../it.json" }).success).toBe(false);
  await expect(directory.read({ sourceId: "other", id: "file43" }, signal)).rejects.toThrow();
});
it("accepts an OS path alias above the source but refuses a linked root or config file", async () => {
  const { root, base, file, signal, ref } = source();
  const alias = join(base, "alias");
  symlinkSync(base, alias);
  writeFileSync(join(root, "word.ts"), "export {}");
  const store = (path: string) => privateDirectory({ sourceId: "eng", root: path, name: "Tools" });
  expect((await store(join(alias, "store")).read(ref, signal)).title).toBe("Word");
  const linkedRoot = join(base, "linked");
  symlinkSync(root, linkedRoot);
  await expect(store(linkedRoot).list(undefined, signal)).rejects.toThrow();
  const linkedConfig = join(base, "linked.json");
  symlinkSync(file, linkedConfig);
  await expect(readDirectoryConfig(linkedConfig)).rejects.toThrow();
});
it("rejects linked files, aliases and a 33rd file without hiding the neighboring plugin", async () => {
  const { root, dir, ref, signal, file } = source();
  const folder = join(root, "word");
  const path = join(folder, "test.ts");
  mkdirSync(folder);
  writeFileSync(join(folder, "plugin.ts"), "export {}");
  writeFileSync(join(root, "other.ts"), "export {}");
  symlinkSync(file, path);
  await expect(dir.read(ref, signal)).rejects.toThrow();
  rmSync(path);
  linkSync(file, path);
  await expect(dir.read(ref, signal)).rejects.toThrow();
  rmSync(path);
  for (let i = 0; i < 31; i++) writeFileSync(join(folder, `file${i}.ts`), "export {}");
  expect((await dir.read(ref, signal)).files).toHaveLength(32);
  writeFileSync(path, "export {}");
  await expect(dir.read(ref, signal)).rejects.toThrow();
  expect((await dir.read({ ...ref, id: "other" }, signal)).title).toBe("Other");
  await expect(dir.list(undefined, AbortSignal.abort())).rejects.toThrow();
});
