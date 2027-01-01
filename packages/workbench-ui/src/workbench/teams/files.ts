import type { FileEntry } from "@ramulus/core";
import { useEffect, useMemo, useState } from "react";
import { useT } from "../../i18n.tsx";
import { errorText } from "./error.ts";
import { teamTab, teamTarget } from "./keys.ts";
import type { TeamSession } from "./sessions.ts";

// Shared paths only live in the grant's in-memory map. Dragging or restoring
// a tab can expose an opaque reference, never a path or a personal file key.
export function useTeamFiles(id: string, workspace: string, session: TeamSession | undefined) {
  const { connection, paths, resources } = session ?? {};
  return useMemo(
    () =>
      connection && paths && resources
        ? {
            resources,
            tabKey(path: string) {
              for (const [key, value] of paths)
                if (value === path && teamTarget(key).workspace === workspace) return key;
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
          }
        : undefined,
    [connection, paths, resources, id, workspace],
  );
}

// Use the same directory keys and single-flight reads as the inspector. Only
// descend into cached folders that are still reachable from the current root.
export function useTeamMentions(target: string, session: TeamSession, enabled: boolean, live: boolean) {
  const { id, workspace } = teamTarget(target);
  const access = useTeamFiles(id, workspace, session);
  const prefix = `dir:${teamTab(id, workspace)}:`;
  const t = useT();
  const [files, setFiles] = useState<FileEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, retry] = useState(0);
  useEffect(() => {
    if (!enabled || !access) {
      setFiles(null);
      setError(null);
      return;
    }
    const { resources, list } = access;
    const controller = new AbortController();
    const refresh = () => {
      const root = resources.peek<FileEntry[]>(prefix);
      if (!root) return;
      const matches: FileEntry[] = [];
      const directories = [root.data];
      for (const entries of directories) {
        for (const entry of entries) {
          if (entry.kind === "file") matches.push(entry);
          else {
            const child = resources.peek<FileEntry[]>(prefix + entry.path);
            if (child) directories.push(child.data);
          }
        }
      }
      setFiles(matches);
      setError(null);
    };
    const unsubscribe = resources.subscribe(prefix, refresh);
    if (resources.peek(prefix)) refresh();
    else setError(live ? null : t("team.disconnected"));
    if (live) {
      void resources
        .read(prefix, (signal) => list("", signal), {
          signal: controller.signal,
          force: attempt > 0 && !resources.peek(prefix),
        })
        .catch((reason: unknown) => {
          if (!controller.signal.aborted) setError(errorText(t, reason));
        });
    }
    return () => {
      unsubscribe();
      controller.abort();
    };
  }, [enabled, access, prefix, live, attempt, t]);
  return { files, error, retry: () => retry((n) => n + 1) };
}
