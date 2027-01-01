import type { ChangeArea, FileEntry } from "@ramulus/core";
import { useEffect, useMemo, useState } from "react";
import { useT } from "../../i18n.tsx";
import { useHostResource } from "../../model/use-host-resource.ts";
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
    const line = [draft.text, token].filter(Boolean).join(/\s$/.test(draft.text) ? "" : " ");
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
  const { connection, paths, refs, diffs, resources } = session ?? {};
  const indexed = !!session?.view.capabilities?.tree;
  const changes = !!session?.view.capabilities?.changes;
  const gitDiff = !!session?.view.capabilities?.gitDiff;
  return useMemo(
    () =>
      connection && paths && refs && diffs && resources
        ? {
            resources,
            connection,
            workspace,
            scope: teamTab(id, workspace),
            indexed,
            changes,
            gitDiff,
            tabKey(path: string, area?: ChangeArea) {
              const key = JSON.stringify([workspace, path, area]);
              const existing = refs.get(key);
              if (existing) return existing;
              const ref = teamTab(id, workspace, `~${crypto.randomUUID()}`);
              paths.set(ref, path);
              refs.set(key, ref);
              if (area) diffs.set(ref, area);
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
    [connection, paths, refs, diffs, resources, id, workspace, indexed, changes, gitDiff],
  );
}

export type SharedChanges = {
  access: TeamFileAccess;
  live: boolean;
  read: ReturnType<typeof useTeamChanges>;
  add: ReturnType<typeof teamFileHandoff>;
  activePath: string | null;
};

export type TeamFileAccess = NonNullable<ReturnType<typeof useTeamFiles>>;

export function useTeamIndex(access: TeamFileAccess | undefined, enabled: boolean, live: boolean) {
  const t = useT();
  const result = useHostResource(
    access,
    access?.indexed ? `tree:${access.workspace}` : null,
    async (signal) => {
      if (!access) throw new Error(t("team.disconnected"));
      return access.connection.workspaceFiles(access.workspace, signal);
    },
    { enabled: enabled && live, formatError: (reason) => errorText(t, reason) },
  );
  return {
    files: result.data?.files ?? null,
    limited: !!result.data?.limited,
    refreshing: result.refreshing,
    live,
    error: result.error ?? (!result.data && !live ? t("team.disconnected") : null),
    retry: () => result.refresh(),
  };
}

export function useTeamChanges(access: TeamFileAccess | undefined, enabled: boolean, live: boolean) {
  const t = useT();
  return useHostResource(
    access,
    access?.changes ? `changes:${access.workspace}` : null,
    async (signal) => {
      if (!access) throw new Error(t("team.disconnected"));
      return access.connection.workspaceChanges(access.workspace, signal);
    },
    { enabled: enabled && live, formatError: (reason) => errorText(t, reason) },
  );
}

// Older Hosts only support directory reads.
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
  const index = useTeamIndex(ready ? access : undefined, ready, live);
  const [attempt, retry] = useState(0);
  useEffect(() => {
    if (!ready || !access || access.indexed) {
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
  if (ready && access?.indexed) return { ...index, access };
  const current = ready && result?.access === access ? result : undefined;
  return {
    files: current?.files ?? null,
    error: current?.error ?? null,
    live,
    retry: () => retry((n) => n + 1),
    access: ready ? access : undefined,
  };
}
