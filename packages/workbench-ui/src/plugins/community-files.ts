import {
  decodePluginBundle,
  pluginBundleBytes,
  pluginDirectorySource,
  pluginSingleSource,
  pluginSourceEntry,
  pluginSourceFolderSlug,
  pluginSourceLimits,
  pluginSourceTitle,
  readPluginSourceZip,
  verifyPluginBundle,
} from "@ramulus/core";
import { sha256Hex } from "../workbench/rich/image-processor.ts";
import { storeBuild } from "./channel.ts";

export const hashSource = (value: string) => sha256Hex(new TextEncoder().encode(value).buffer);
async function sourceText(file: File) {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await file.arrayBuffer());
}

export async function readPluginFile(file: File) {
  if (storeBuild || file.size > pluginBundleBytes) throw Error("invalid_source");
  if (/\.zip$/i.test(file.name)) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.length !== file.size) throw Error("invalid_source");
    return readPluginSourceZip(bytes, file.name, hashSource, await import("fflate"));
  }
  if (file.name.endsWith(".json")) {
    const bundle = decodePluginBundle(await sourceText(file));
    await verifyPluginBundle(bundle, hashSource);
    return bundle;
  }
  if (file.size > pluginSourceLimits.fileBytes) throw Error("quota_exceeded");
  return pluginSingleSource(file.name, await sourceText(file), hashSource);
}

export function sourceZipName(title: string, sourceDigest: string) {
  const slug = title.toLowerCase().replaceAll(" ", "-");
  const prefix = pluginSourceTitle(slug) === title ? `${slug}-` : "";
  return `ramulus-source-${prefix}${sourceDigest.slice(0, 12)}.zip`;
}

/** Accept a single, explicitly selected directory. Never strip unknown files,
 * merge roots or read any contents before checking all names and sizes. */
export async function readPluginDirectory(files: readonly File[]) {
  if (storeBuild || !files.length || files.length > pluginSourceLimits.files) throw Error("invalid_source");
  const root = files[0]?.webkitRelativePath.split("/")[0];
  if (!root) throw Error("invalid_source");
  const slug = pluginSourceFolderSlug(root);
  if (!pluginSourceTitle(slug)) throw Error("invalid_source");
  let bytes = 0;
  const paths = files.map((file) => {
    const name = file.webkitRelativePath;
    bytes += file.size;
    if (
      !name.startsWith(`${root}/`) ||
      !name.endsWith(`/${file.name}`) ||
      file.size > pluginSourceLimits.fileBytes ||
      bytes > pluginSourceLimits.bytes
    )
      throw Error("invalid_source");
    return name.slice(root.length + 1);
  });
  if (!pluginSourceEntry(paths, true)) throw Error("invalid_source");
  const data = await Promise.all(
    files.map(async (file) => ({
      path: file.webkitRelativePath.slice(root.length + 1),
      source: await sourceText(file),
    })),
  );
  return pluginDirectorySource(slug, data, hashSource);
}
