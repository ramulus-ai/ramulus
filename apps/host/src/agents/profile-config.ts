import { constants } from "node:fs";
import { lstat, mkdir, open, opendir, realpath, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type AgentManifestEntry, profileConfigText } from "@ramulus/agents";

// Optional setup must stay bounded even if a skill contains a dependency tree.
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_TOTAL_BYTES = 16 * MAX_FILE_BYTES;
const MAX_ENTRIES = 2048;
const MAX_DEPTH = 16;
const PRIVATE_FILE =
  /^(?:\.env(?:\..*)?|\.git|\.npmrc|\.netrc|\.ssh|\.aws|node_modules|\.?(?:auth|credentials?|oauth|tokens?|secrets?)(?:\..*)?)$|\.(?:db|sqlite3?)(?:-.*)?$|\.(?:lock|pem|key|p12|pfx|jsonl)$/i;

// Inspect every component of nested entries like .cline/data/settings. A
// directory link (including a Windows junction) can bypass leaf-only checks.
async function plainDirectory(root: string, parts: string[]) {
  let path = root;
  for (const part of parts) {
    path = join(path, part);
    if (!(await lstat(path).catch(() => null))?.isDirectory()) return null;
  }
  return path;
}

export async function copyProfilePreferences(
  manifest: AgentManifestEntry,
  home: string,
  target: string,
  signal?: AbortSignal,
  nativeDirectory?: string,
) {
  const spec = manifest.profile;
  let source: string | null = null;
  if (nativeDirectory) {
    if ((await lstat(nativeDirectory))?.isDirectory()) source = nativeDirectory;
  } else {
    for (const path of spec.defaultHomeRelPaths) {
      source = await plainDirectory(home, path.split("/"));
      if (source) break;
    }
  }
  if (!source) return false;
  const root = await realpath(source);
  const destination = join(target, spec.configSubpath ?? "");
  const excluded = new Set(spec.cloneExclude.map((p) => p.replaceAll("\\", "/").toLowerCase()));
  let remaining = MAX_TOTAL_BYTES;
  let entries = MAX_ENTRIES;
  let copied = false;

  async function visit(parts: string[]): Promise<void> {
    if (signal?.aborted || parts.length > MAX_DEPTH || --entries < 0 || remaining <= 0) return;
    const name = parts.at(-1);
    if (!name) return;
    if (PRIVATE_FILE.test(name) || excluded.has(name.toLowerCase()) || excluded.has(parts.join("/").toLowerCase()))
      return;
    const path = join(root, ...parts);
    try {
      const info = await lstat(path);
      if (info.isDirectory()) {
        const directory = await opendir(path);
        for await (const child of directory) {
          if (signal?.aborted || entries <= 0 || remaining <= 0) break;
          await visit([...parts, child.name]);
        }
        return;
      }
      if (!info.isFile() || info.nlink !== 1 || info.size > Math.min(remaining, MAX_FILE_BYTES)) return;
      const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      let data: Buffer | string;
      try {
        const current = await handle.stat();
        if (
          !current.isFile() ||
          current.nlink !== 1 ||
          current.ino !== info.ino ||
          current.dev !== info.dev ||
          current.size !== info.size
        )
          return;
        remaining -= current.size;
        // Bound the read even if the source is appended to after stat().
        data = Buffer.alloc(current.size);
        let offset = 0;
        while (offset < data.length) {
          if (signal?.aborted) return;
          const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
          if (!bytesRead) return;
          offset += bytesRead;
        }
        if ((await handle.stat()).size !== current.size) return;
      } finally {
        await handle.close();
      }
      if (signal?.aborted) return;
      if (/\.(?:jsonc?|ya?ml|toml)$/i.test(name)) {
        const cleaned = profileConfigText(name, data.toString("utf8"), manifest.id);
        if (cleaned === null) return;
        data = cleaned;
      }
      const output = join(destination, ...parts);
      await mkdir(dirname(output), { recursive: true, mode: 0o700 });
      await writeFile(output, data, { flag: "wx", mode: info.mode & 0o100 ? 0o700 : 0o600 });
      copied = true;
    } catch {
      // An unreadable or concurrently changed preference must not prevent sign-in.
    }
  }

  for (const item of spec.cloneInclude) {
    if (signal?.aborted || entries <= 0 || remaining <= 0) break;
    const parts = item.split("/");
    if (await plainDirectory(root, parts.slice(0, -1))) await visit(parts);
  }
  return copied;
}
