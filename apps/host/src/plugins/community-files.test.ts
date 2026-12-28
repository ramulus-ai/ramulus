import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeRegistry, type PluginRegistryEntry, pluginSingleSource } from "@ramulus/core";
import { afterEach, expect, it, vi } from "vitest";
import { digestOf } from "../application/plugins/build.ts";
import { buildRegistryCommand, parseRegistryBuildArgs } from "./build-registry.ts";
import { defaultRegistryRoot, installRegistry, parseSnapshotArgs } from "./install-registry.ts";
import { StaticRegistry } from "./registry.ts";
import { buildRegistry, localSnapshot, writeRegistry } from "./registry-build.ts";

const directories: string[] = [];
function root() {
  const name = mkdtempSync(join(tmpdir(), "ramulus-registry-"));
  directories.push(name);
  return name;
}
afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const source = { repositoryId: 765, ownerId: 321, commit: "a".repeat(40), revision: 1 };
const credit = { summary: "One example", license: "Apache-2.0", attribution: "Authors" };
const script = `import {defineAction,schema} from "ramulus";
export const meta={title:"Word",uses:[]};
export const echo=defineAction({id:"echo",uses:[],input:schema.string(),output:schema.string(),run(_ctx,s){return s}});`;

it("keeps offline snapshots local and requires a complete identity for online publication", () => {
  expect(parseRegistryBuildArgs(["community", "snapshot"]).source).toEqual(localSnapshot);
  expect(
    parseRegistryBuildArgs([
      "community",
      "snapshot",
      "--repository-id=15",
      "--owner-id=7",
      `--commit=${"a".repeat(40)}`,
      "--revision=3",
    ]).source,
  ).toEqual({ repositoryId: 15, ownerId: 7, commit: "a".repeat(40), revision: 3 });
  for (const args of [
    ["community", "snapshot", "--repository-id=15"],
    ["community", "snapshot", "--owner-id=7", "--commit=a", "--revision=1"],
    ["community", "snapshot", "--repository-id=0", "--owner-id=7", `--commit=${"a".repeat(40)}`, "--revision=1"],
    ["community", "snapshot", "--unknown=value"],
    ["community", "snapshot", "--revision=1", "--revision=2"],
    ["community", "snapshot", "--repository-id=15", "--owner-id=7", `--commit=${"a".repeat(40)}`, "--revision=0"],
  ])
    expect(() => parseRegistryBuildArgs(args)).toThrow();
});

it("builds a registry command atomically and derives an offline snapshot pin", async () => {
  const directory = root();
  const input = join(directory, "community");
  const output = join(directory, "registry");
  mkdirSync(join(input, "plugins"), { recursive: true });
  writeFileSync(join(input, "plugins", "word.ts"), script);
  writeFileSync(join(input, "catalog.json"), JSON.stringify({ word: credit }));

  const built = await buildRegistryCommand([input, output]);
  expect(built).toMatchObject({ output, entries: 1, revision: 0, commit: null });
  expect(built.digest).toMatch(/^[a-f0-9]{64}$/);
  const index = decodeRegistry(readFileSync(join(output, "registry.json"), "utf8"));
  expect(built.digest).toBe(digestOf(readFileSync(join(output, "registry.json"), "utf8")));
  expect(readdirSync(join(output, "sources"))).toEqual([`${index.entries[0]!.bundleDigest}.json`]);
  expect(index.revision).toBe(0);
  await expect(buildRegistryCommand([input, output])).rejects.toThrow("output_exists");

  const parsed = parseSnapshotArgs([output, `--root=${join(directory, "installed")}`, `--pin=${built.digest}`]);
  expect(parsed).toEqual({ input: output, root: join(directory, "installed"), pin: built.digest });
  expect(parseSnapshotArgs([output])).toEqual({ input: output, root: defaultRegistryRoot() });
  expect(() => parseSnapshotArgs([output, "--pin=bad"])).toThrow("invalid_pin");
  expect(() => parseSnapshotArgs([output, "--unknown=x"])).toThrow("usage");
});

it("does not leave a registry staging directory when compilation fails", async () => {
  const directory = root();
  const input = join(directory, "community");
  const output = join(directory, "registry");
  mkdirSync(join(input, "plugins"), { recursive: true });
  writeFileSync(join(input, "plugins", "broken.ts"), "export const = ;");
  writeFileSync(join(input, "catalog.json"), JSON.stringify({ broken: credit }));
  await expect(buildRegistryCommand([input, output])).rejects.toThrow();
  expect(readdirSync(directory).filter((name) => name.startsWith(".plugin-registry-"))).toEqual([]);
  expect(() => readFileSync(join(output, "registry.json"))).toThrow();
});

it("rebuilds identical bytes with the Host compiler and reads a pinned offline snapshot without network access", async () => {
  const directory = root(),
    input = join(directory, "plugins");
  mkdirSync(input);
  writeFileSync(join(input, "word.ts"), script);
  writeFileSync(join(directory, "catalog.json"), JSON.stringify({ word: credit }));
  const snapshot = await buildRegistry(directory, localSnapshot);
  expect(await buildRegistry(directory, localSnapshot)).toEqual(snapshot);
  const seed = join(directory, "snapshot");
  writeRegistry(snapshot, seed);
  expect(readFileSync(join(seed, "registry.json"), "utf8")).toEqual(snapshot.index);
  const request = vi.fn();
  const config = { directory: seed, digest: snapshot.digest, cache: join(directory, "cache"), request };
  const reader = new StaticRegistry(config);
  const page = await reader.list("refresh");
  expect(page).toMatchObject({
    online: false,
    status: "bundled",
    registry: { entries: [{ id: "word", actions: ["echo"], risks: [] }] },
  });
  const entry = page.registry.entries[0]!;
  const ref = { id: entry.id, bundleDigest: entry.bundleDigest, revision: 0 };
  const loaded = await reader.load(ref, "account", AbortSignal.timeout(5000));
  expect(loaded.bundle.files[0]?.source).toBe(script);
  expect(loaded.origin).toBeUndefined();
  writeFileSync(join(seed, "sources", `${entry.bundleDigest}.json`), "{}");
  await expect(reader.load(ref, "account", AbortSignal.timeout(5000))).rejects.toThrow("digest_mismatch");
  await expect(new StaticRegistry({ ...config, digest: "e".repeat(64) }).list("local")).rejects.toThrow(
    "digest_mismatch",
  );
  expect(request).not.toHaveBeenCalled();
}, 30000);

it("rejects symlinks, missing metadata and non-source inputs before executing any module", async () => {
  const directory = root(),
    input = join(directory, "plugins");
  mkdirSync(input);
  writeFileSync(join(directory, "catalog.json"), JSON.stringify({ word: credit }));
  symlinkSync(join(directory, "catalog.json"), join(input, "word.ts"));
  await expect(buildRegistry(directory, source)).rejects.toThrow();
  rmSync(join(input, "word.ts"));
  writeFileSync(join(input, "extra.ts"), script);
  await expect(buildRegistry(directory, source)).rejects.toThrow();
  writeFileSync(join(directory, "catalog.json"), JSON.stringify({ extra: { ...credit, license: "unverified" } }));
  await expect(buildRegistry(directory, source)).rejects.toThrow();
});

async function scenario() {
  const directory = root(),
    cache = join(directory, "cache");
  const bundle = await pluginSingleSource("word.ts", script, async (text) => digestOf(text));
  const raw = JSON.stringify(bundle);
  const bundleDigest = digestOf(raw);
  const entry: PluginRegistryEntry = {
    ...credit,
    license: "Apache-2.0",
    id: "word",
    title: bundle.title,
    path: "word.ts",
    features: ["script"],
    actions: ["echo"],
    risks: [],
    files: 1,
    bytes: Buffer.byteLength(script),
    sourceDigest: bundle.sourceDigest,
    bundleDigest,
  };
  const index = { format: "ramulus.plugins.registry.v1", ...source, entries: [entry] };
  const seed = JSON.stringify(index);
  writeFileSync(join(directory, "registry.json"), seed);
  const download = vi.fn<typeof fetch>();
  const now = vi.fn(() => 100000000);
  const open = () => new StaticRegistry({ cache, directory, digest: digestOf(seed), request: download, now });
  const signal = AbortSignal.timeout(5000);
  return { open, download, index, now, entry, raw, bundleDigest, signal };
}
it("coalesces refreshes, honors ETags, retains the highest index across restart and never resurrects removals", async () => {
  const { open, download, index, now, entry, bundleDigest, signal } = await scenario();
  const reader = open();
  expect((await reader.list("local")).status).toBe("bundled");
  expect(download).not.toHaveBeenCalled();
  const removed = { ...index, revision: 3, entries: [] };
  download.mockResolvedValueOnce(Response.json(removed, { headers: { etag: '"v3"' } }));
  const pages = await Promise.all([reader.list("automatic"), reader.list("refresh")]);
  expect(pages.map((p) => p.registry.entries.length)).toEqual([0, 0]);
  expect(download).toHaveBeenCalledOnce();
  expect((await reader.list("bundled")).registry.entries).toEqual([]);
  await expect(reader.load({ id: entry.id, revision: 1, bundleDigest }, "w", signal)).rejects.toThrow();
  const restarted = open();
  expect((await restarted.list("automatic")).status).toBe("cached");
  now.mockReturnValue(100000000 + 6 * 3600000);
  download.mockResolvedValueOnce(new Response(null, { status: 304 }));
  expect((await restarted.list("automatic")).status).toBe("current");
  expect(download.mock.calls.at(-1)?.[1]).toMatchObject({
    redirect: "error",
    credentials: "omit",
    headers: { "if-none-match": '"v3"' },
  });
  for (const bad of [
    index,
    { ...index, revision: 3 },
    { ...index, revision: 4, ownerId: 4 },
    { ...index, revision: 4, entries: [entry, entry] },
    { ...index, revision: 4, url: "https://example.org" },
    { ...index, revision: 4, entries: [{ ...entry, files: 33 }] },
  ]) {
    download.mockResolvedValueOnce(Response.json(bad));
    expect(await restarted.list("refresh")).toMatchObject({ status: "offline", registry: removed });
  }
  download.mockResolvedValueOnce(new Response(null, { status: 429, headers: { "retry-after": "10" } }));
  expect((await restarted.list("refresh")).status).toBe("limited");
  download.mockClear();
  expect((await restarted.list("refresh")).status).toBe("limited");
  expect(download).not.toHaveBeenCalled();
});
it("reads one verified package on selection, scopes the cache and refuses a version removed during download", async () => {
  const { open, download, index, raw, entry, bundleDigest, signal } = await scenario();
  const reader = open();
  const next = { ...index, revision: 2 };
  const ref = { id: entry.id, revision: 2, bundleDigest };
  // A different seed bundle forces a real request to the fixed path.
  const updated = await pluginSingleSource("word.ts", `${script}\n`, async (text) => digestOf(text));
  const payload = JSON.stringify(updated);
  next.entries = [
    { ...entry, bundleDigest: digestOf(payload), sourceDigest: updated.sourceDigest, bytes: entry.bytes + 1 },
  ];
  ref.bundleDigest = digestOf(payload);
  download.mockResolvedValueOnce(Response.json(next));
  await reader.list("refresh");
  expect(download).toHaveBeenCalledOnce();
  download.mockResolvedValueOnce(new Response(raw));
  await expect(reader.load(ref, "a", signal)).rejects.toThrow("digest_mismatch");
  download.mockResolvedValueOnce(new Response(payload));
  expect((await reader.load(ref, "a", signal)).origin).toMatchObject({
    kind: "registry",
    repositoryId: source.repositoryId,
    path: entry.id,
  });
  expect(download.mock.calls.at(-1)?.[0]).toBe(
    `https://raw.githubusercontent.com/ramulus-ai/community-plugins/dist/sources/${ref.bundleDigest}.json`,
  );
  await reader.load(ref, "a", signal);
  expect(download).toHaveBeenCalledTimes(3);
  let finish: (response: Response) => void = () => {};
  download.mockImplementationOnce(
    () =>
      new Promise((r) => {
        finish = r;
      }),
  );
  const other = reader.load(ref, "b", signal);
  await vi.waitFor(() => expect(download).toHaveBeenCalledTimes(4));
  download.mockResolvedValueOnce(Response.json({ ...index, revision: 3, entries: [] }));
  await reader.list("refresh");
  finish(new Response(payload));
  await expect(other).rejects.toThrow("scope_changed");
  await expect(reader.load(ref, "a", signal)).rejects.toThrow("registry_conflict");
  expect(() => decodeRegistry(JSON.stringify({ ...next, entries: [{ ...entry, id: "../outside" }] }))).toThrow();
});

it("atomically installs only a complete pinned snapshot, preserves earlier generations and allows an empty dist", async () => {
  const output = root(),
    input = root();
  const { index, raw, bundleDigest } = await scenario();
  const seed = JSON.stringify(index),
    pin = digestOf(seed);
  const path = join(input, "sources", `${bundleDigest}.json`);
  mkdirSync(join(input, "sources"));
  writeFileSync(join(input, "registry.json"), seed);
  writeFileSync(path, "{}");
  await expect(installRegistry(input, output, pin)).rejects.toThrow("digest_mismatch");
  expect(readdirSync(output)).toEqual([]);
  writeFileSync(path, raw);
  expect(await installRegistry(input, output, pin)).toBe(1);
  expect(await installRegistry(input, output, pin)).toBe(1);
  const cleared = root();
  writeFileSync(join(cleared, "catalog.json"), "{}");
  const blank = await buildRegistry(cleared, { ...source, revision: 2 });
  writeFileSync(join(cleared, "registry.json"), blank.index);
  await expect(installRegistry(cleared, output, pin)).rejects.toThrow("digest_mismatch");
  expect(await installRegistry(cleared, output, blank.digest)).toBe(0);
  expect(readFileSync(join(output, pin, "sources", `${bundleDigest}.json`), "utf8")).toBe(raw);
  expect(readdirSync(output).sort()).toEqual([pin, blank.digest].sort());
});
