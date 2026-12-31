import { readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, sep } from "node:path";
import { promisify } from "node:util";
import { deflateRaw } from "node:zlib";
import { digestOf } from "../application/plugins/build.ts";

const compress = promisify(deflateRaw);
const load = createRequire(import.meta.url);
export const typeDigest = "e10b8fa67265f3ba25a9dce1cc42e929250aef5c5c3bd20f90f987458c92d060";
let cached: Promise<string> | undefined;

// Packaging and compilation must agree on the complete, ordered type tree.
export async function* declarationPackages() {
  const node = load.resolve("@types/node/package.json");
  const packages = [
    ["@types/node", node],
    ["bun-types", load.resolve("bun-types/package.json")],
    ["undici-types", createRequire(node).resolve("undici-types/package.json")],
  ] as const;
  for (const [name, manifest] of packages) {
    const root = dirname(manifest);
    const paths = (await readdir(root, { recursive: true }))
      .map((p) => p.split(sep).join("/"))
      .filter((p) => p.endsWith(".d.ts") && !/^(ts[0-9]|docs\/)/.test(p))
      .sort();
    yield { name, root, paths };
  }
}

// The compiler receives bytes only. It has no access to the user's node_modules.
async function snapshot() {
  const files: [string, string][] = [];
  for await (const { name, root, paths } of declarationPackages()) {
    for (const path of paths) files.push([`/node_modules/${name}/${path}`, await readFile(join(root, path), "utf8")]);
  }
  const data = JSON.stringify(files);
  if (digestOf(data) !== typeDigest) throw Error("digest_mismatch");
  return (await compress(data, { level: 1 })).toString("base64");
}

export function systemDeclarations() {
  cached ??= snapshot().catch((error) => {
    cached = undefined;
    throw error;
  });
  return cached;
}
