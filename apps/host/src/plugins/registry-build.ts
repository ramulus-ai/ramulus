import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  decodePluginJson,
  decodeRegistry,
  PluginCredits,
  type PluginRegistry,
  pluginBundleBytes,
  pluginDirectorySource,
  pluginRegistryLimit,
  pluginSingleSource,
  pluginSourceEntry,
  pluginSourceLimits,
  pluginSourceTitle,
} from "@ramulus/core";
import { digestOf } from "../application/plugins/build.ts";
import { compilePlugin } from "./portable-builder.ts";
import { safePluginText, verifyPluginSource } from "./source-policy.ts";

const hash = async (text: string) => digestOf(text);
function read(root: string, folder: boolean, filename: string) {
  const paths: string[] = [];
  let bytes = 0;
  function collect(name: string) {
    const full = join(root, name);
    const st = lstatSync(full);
    if (st.isDirectory() && folder) {
      if (name.length > 256) throw Error("invalid_source");
      const children = readdirSync(full);
      if (!children.length) throw Error("invalid_source");
      for (const child of children) collect(name ? `${name}/${child}` : child);
      return;
    }
    if (
      !st.isFile() ||
      st.nlink !== 1 ||
      st.size > pluginSourceLimits.fileBytes ||
      paths.length >= pluginSourceLimits.files
    )
      throw Error("invalid_source");
    bytes += st.size;
    if (bytes > pluginSourceLimits.bytes) throw Error("quota_exceeded");
    paths.push(name);
  }
  collect(folder ? "" : filename);
  if (!pluginSourceEntry(paths, folder)) throw Error("invalid_source");
  const decode = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  return paths.map((path) => ({ path, source: decode.decode(readFileSync(join(root, path))) }));
}

const distinct = (items: string[]) => [...new Set(items)].sort();
export type RegistrySource = Pick<PluginRegistry, "revision" | "commit" | "repositoryId" | "ownerId">;
export const localSnapshot: RegistrySource = { revision: 0, commit: null, repositoryId: null, ownerId: null };
/** Run the pinned Host compiler with no evaluation of contributed code. */
export async function buildRegistry(root: string, source: RegistrySource) {
  const directory = join(root, "plugins");
  const manifest = join(root, "catalog.json");
  const stat = lstatSync(manifest);
  if (
    !stat.isFile() ||
    stat.nlink !== 1 ||
    stat.size > pluginRegistryLimit ||
    !(lstatSync(directory, { throwIfNoEntry: false })?.isDirectory() ?? true)
  )
    throw Error("invalid_source");
  const credits = decodePluginJson(
    new TextDecoder("utf8", { fatal: true }).decode(readFileSync(manifest)),
    PluginCredits,
    pluginRegistryLimit,
  );
  const entries: PluginRegistry["entries"] = [];
  const bundles = new Map<string, string>();
  const ids = new Set<string>();
  const children = lstatSync(directory, { throwIfNoEntry: false })
    ? readdirSync(directory, { withFileTypes: true })
    : [];
  if (children.length > 4096 || Object.keys(credits).length !== children.length) throw Error("invalid_metadata");
  for (const entry of children) {
    const { name: path } = entry;
    const folder = entry.isDirectory();
    const id = folder ? path : path.replace(/\.tsx?$/, "");
    const meta = credits[id];
    if (
      !meta ||
      (!folder && !entry.isFile()) ||
      !pluginSourceTitle(id) ||
      ids.has(id) ||
      !safePluginText(meta.attribution) ||
      !safePluginText(meta.summary)
    )
      throw Error("invalid_metadata");
    ids.add(id);
    const files = read(folder ? join(directory, path) : directory, folder, path);
    const bundle = folder
      ? await pluginDirectorySource(id, files, hash)
      : await pluginSingleSource(path, files[0]?.source ?? "", hash);
    verifyPluginSource(bundle);
    const result = await compilePlugin(
      new Map(bundle.files.map((f) => [f.path, f.source])),
      AbortSignal.timeout(15000),
    );
    if (!result.ok) throw Error(JSON.stringify({ id, diagnostic: result.diagnostic }));
    const { script } = result;
    const raw = JSON.stringify(bundle);
    if (Buffer.byteLength(raw) > pluginBundleBytes) throw Error("quota_exceeded");
    const bundleDigest = digestOf(raw);
    bundles.set(bundleDigest, raw);
    entries.push({
      ...meta,
      id,
      path,
      title: bundle.title,
      files: files.length,
      bytes: files.reduce((n, f) => n + Buffer.byteLength(f.source), 0),
      sourceDigest: bundle.sourceDigest,
      bundleDigest,
      actions: distinct([
        ...script.views,
        ...script.actions.map((a) => a.id),
        ...(script.operations?.map((op) => op.id) ?? []),
        ...(script.host?.tools.map((a) => a.id) ?? []),
      ]),
      features: distinct([
        ...(script.modules.length ? ["script"] : []),
        ...(script.host ? ["host"] : []),
        ...(script.views.length ? ["view"] : []),
      ]),
      risks: distinct(script.meta.uses),
    });
  }
  entries.sort((a, b) => (a.id < b.id ? -1 : 1));
  const registry = decodeRegistry(JSON.stringify({ format: "ramulus.plugins.registry.v1", ...source, entries }));
  const index = JSON.stringify(registry);
  return { index, bundles, digest: digestOf(index) };
}
export function writeRegistry(snapshot: Awaited<ReturnType<typeof buildRegistry>>, output: string) {
  mkdirSync(output, { recursive: false });
  mkdirSync(join(output, "sources"));
  for (const [key, data] of snapshot.bundles)
    writeFileSync(join(output, "sources", `${key}.json`), data, { flag: "wx" });
  writeFileSync(join(output, "registry.json"), snapshot.index, { flag: "wx" });
}
