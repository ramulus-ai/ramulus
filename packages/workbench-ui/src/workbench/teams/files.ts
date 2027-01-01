import type { TeamConnection } from "@ramulus/client";
import type { FileEntry } from "@ramulus/core";
import { errorText } from "./error.ts";
import { teamTab, teamTarget } from "./keys.ts";

// Shared paths only live in the grant's in-memory map. Dragging or restoring
// a tab can expose an opaque reference, never a path or a personal file key.
export function teamFiles(id: string, workspace: string, connection: TeamConnection, paths: Map<string, string>) {
  return {
    tabKey(path: string) {
      for (const [key, value] of paths) if (value === path && teamTarget(key).workspace === workspace) return key;
      const ref = teamTab(id, workspace, `~${crypto.randomUUID()}`);
      paths.set(ref, path);
      return ref;
    },
    async list(path: string, signal: AbortSignal): Promise<FileEntry[]> {
      const { entries } = await connection.files(workspace, path, signal);
      return entries.map(({ name, directory }) => ({
        kind: directory ? "dir" : "file",
        name,
        size: null,
        path: path ? `${path}/${name}` : name,
      }));
    },
    errorText,
  };
}
