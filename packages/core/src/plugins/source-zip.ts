import {
  type PluginSourceBundle,
  pluginBundleBytes,
  pluginDirectorySource,
  pluginSingleSource,
} from "./source-bundle.ts";
import { pluginSourceEntry, pluginSourceLimits, pluginSourceTitle } from "./source-files.ts";

// The CLI and Workbench supply their own lazy-loaded fflate module.
type SourceZip = {
  unzipSync(
    bytes: Uint8Array,
    options: { filter(entry: { name: string; compression: number; size: number; originalSize: number }): boolean },
  ): Record<string, Uint8Array>;
  zipSync(entries: Record<string, Uint8Array>, options: { level: 0; mtime: Date }): Uint8Array;
};

// Downloads and extracted folders may have a copy number. The archive name
// supplies a title hint only. The selected bytes always determine the digest.
const archiveFolder = /^(ramulus-source-(?:([a-z][a-z0-9-]{0,47})-)?[a-f0-9]{12})(?: \([1-9]\d*\)| [1-9]\d*)?$/;
export function pluginSourceFolderSlug(root: string) {
  const archive = archiveFolder.exec(root);
  return archive?.[2] ?? archive?.[1] ?? root;
}

/** Only accept stored, deterministic Ramulus source ZIPs. The filter runs
 * before fflate inflates or copies an entry, including duplicates. */
export async function readPluginSourceZip(
  bytes: Uint8Array,
  filename: string,
  hash: (value: string) => Promise<string>,
  zip: SourceZip,
): Promise<PluginSourceBundle> {
  if (bytes.length > pluginBundleBytes) throw Error("quota_exceeded");
  let total = 0;
  const paths: string[] = [];
  const entries = zip.unzipSync(bytes, {
    filter({ name, compression, size, originalSize }) {
      if (compression !== 0 || size !== originalSize) throw Error("invalid_source");
      total += size;
      if (
        paths.length >= pluginSourceLimits.files ||
        size > pluginSourceLimits.fileBytes ||
        total > pluginSourceLimits.bytes
      )
        throw Error("quota_exceeded");
      paths.push(name);
      return true;
    },
  });
  const entry = pluginSourceEntry(paths);
  if (!entry) throw Error("invalid_source");
  // unzipSync alone does not verify CRCs or agreement between the local
  // headers and directory. Rebuild this bounded archive to check both.
  const expected = zip.zipSync(entries, { level: 0, mtime: new Date(2000, 0, 1) });
  if (bytes.length !== expected.length || bytes.some((byte, i) => byte !== expected[i])) throw Error("invalid_source");
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  if (entry !== "plugin.ts" && entry !== "plugin.tsx")
    return pluginSingleSource(entry, decoder.decode(entries[entry]), hash);
  const inputs = Object.entries(entries).map(([path, data]) => ({ path, source: decoder.decode(data) }));
  // A desktop Save As name such as "Line Tools.zip" is also a useful
  // title hint. Apply the same name rules as an imported source folder.
  const slug = pluginSourceFolderSlug(filename.replace(/\.zip$/i, ""))
    .trim()
    .toLowerCase()
    .replace(/ +/g, "-");
  return pluginDirectorySource(pluginSourceTitle(slug) ? slug : "plugin", inputs, hash);
}
