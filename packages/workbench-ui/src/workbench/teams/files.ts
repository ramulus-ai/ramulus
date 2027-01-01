import type { FileEntry } from "@ramulus/core";
import { useEffect, useMemo, useState } from "react";
import { useT } from "../../i18n.tsx";
import type { ShellApi } from "../../shell/api.ts";
import { focusComposerForTarget } from "../actions.tsx";
import { appendQuote } from "../message-draft.ts";
import { fileMentionToken } from "../model/mentions.ts";
import { formatSelectionCopyRef } from "../model/selection-handoff.ts";
import type { SourceSelection } from "../preview/SourcePreview.tsx";
import { errorText } from "./error.ts";
import { teamTab, teamTarget } from "./keys.ts";
import { type TeamSession, writableTeamDraft } from "./sessions.ts";

// A file has no personal workspace identity. Resolve only a draft in this
// workspace, and recheck its grant when a delayed menu or drop actually runs.
export function teamFileHandoff(api: ShellApi, key: string, session: TeamSession) {
  if (session.view.level !== "collaborate") return undefined;
  const { id, workspace, file } = teamTarget(key);
  const target = file ? (session.lastDraft.get(workspace) ?? teamTab(id, workspace)) : key;
  return (path: string, selection?: SourceSelection) => {
    const draft = writableTeamDraft(api, target, session);
    if (!draft) {
      api.overlays.toast(api.t("team.denied"), { kind: "err" });
      return;
    }
    const token = fileMentionToken(selection ? formatSelectionCopyRef({ path, ...selection }) : path);
    const line = [draft.text, token].filter(Boolean).join(draft.text.endsWith("\n") ? "" : " ");
    const text = selection && !selection.referenceOnly ? appendQuote(line, selection.text) : `${line} `;
    if (text.trim().length > 32000) {
      api.overlays.toast(api.t("team.tooLong"), { kind: "err" });
      return;
    }
    session.drafts.setState({ [target]: { ...draft, text } });
    api.openTab(target, { dest: "workbench" });
    focusComposerForTarget(api, target);
  };
}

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
export function useTeamFileSearch(
  target: string | null,
  session: TeamSession | undefined,
  enabled: boolean,
  live: boolean,
) {
  const { id, workspace } = teamTarget(target);
  const access = useTeamFiles(id, workspace, session);
  const prefix = `dir:${teamTab(id, workspace)}:`;
  const t = useT();
  const [result, setResult] = useState<{ access: typeof access; files: FileEntry[] | null; error: string | null }>();
  const ready = enabled && !!workspace && !!session?.view.workspaces.some((ws) => ws.id === workspace);
  const [attempt, retry] = useState(0);
  useEffect(() => {
    if (!ready || !access) {
      setResult(undefined);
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
      setResult({ access, files: matches, error: null });
    };
    const unsubscribe = resources.subscribe(prefix, refresh);
    if (resources.peek(prefix)) refresh();
    else setResult({ access, files: null, error: live ? null : t("team.disconnected") });
    if (live) {
      void resources
        .read(prefix, (signal) => list("", signal), {
          signal: controller.signal,
          force: attempt > 0 && !resources.peek(prefix),
        })
        .catch((reason: unknown) => {
          if (!controller.signal.aborted) setResult({ access, files: null, error: errorText(t, reason) });
        });
    }
    return () => {
      unsubscribe();
      controller.abort();
    };
  }, [ready, access, prefix, live, attempt, t]);
  const current = ready && result?.access === access ? result : undefined;
  return {
    files: current?.files ?? null,
    error: current?.error ?? null,
    live,
    retry: () => retry((n) => n + 1),
    access: ready ? access : undefined,
  };
}
