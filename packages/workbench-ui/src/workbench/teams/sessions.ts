import { createResourceCache, createTeamConnection, HostRequestError, type TeamConnection } from "@ramulus/client";
import type { AttachmentRef, ChangeArea, TeamHostEntry, TeamSelection, TeamSnapshot, TeamThread } from "@ramulus/core";
import { useEffect } from "react";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import type { ShellApi } from "../../shell/api.ts";
import { useShell } from "../../shell/context.ts";
import { type DraftMaterial, revokeDraftMaterialUrls } from "../../state/draft-store.ts";
import type { MenuItem } from "../../ui/overlays.tsx";
import type { OptimisticSend } from "../model/entries.ts";
import { clearFileSession } from "../model/file-sessions.ts";
import { mediaUrlPool } from "../rich/media-pool.ts";
import type { LocalTeam } from "./device.ts";

import { teamTab, teamTarget } from "./keys.ts";

export { teamTab, teamTarget };

export function recentThreads(view: TeamSnapshot, workspace: string) {
  const updated = (th: TeamThread) => th.turns.at(-1)?.at ?? th.createdAt;
  return view.threads.filter((th) => th.workspaceId === workspace).sort((a, b) => updated(b) - updated(a));
}

export function defaultTab(source: TeamSource, workspace = source.session?.view.workspaces[0]?.id) {
  const thread = workspace && source.session ? recentThreads(source.session.view, workspace)[0] : undefined;
  return teamTab(source.id, workspace, thread?.threadId);
}

export type Draft = {
  text: string;
  opening?: OptimisticSend | undefined;
  materials?: DraftMaterial[];
  busy?: boolean;
  error?: unknown;
  unknown?: {
    id: string;
    sent: string | undefined;
    withdrawn?: string | undefined;
    refs?: AttachmentRef[] | undefined;
  };
};
// Keep private paths, directory listings and drafts alive only for the current grant.
export function createTeamViewState() {
  return {
    mediaScope: `team:${crypto.randomUUID()}`,
    lifetime: new AbortController(),
    uploads: new Map<string, File>(),
    resources: createResourceCache({ maxEntries: 128, defaultStaleTimeMs: 10_000 }),
    paths: new Map<string, string>(),
    refs: new Map<string, string>(),
    diffs: new Map<string, ChangeArea>(),
    selections: createStore<Record<string, TeamSelection | undefined>>(() => ({})),
    lastDraft: new Map<string, string>(),
    drafts: createStore<Record<string, Draft>>(() => ({})),
  };
}

export type TeamSession = ReturnType<typeof createTeamViewState> & {
  connection: TeamConnection;
  view: TeamSnapshot;
};
function releaseSession(session: TeamSession | undefined) {
  if (!session) return;
  session.lifetime.abort();
  for (const key of session.paths.keys()) clearFileSession(key);
  for (const draft of Object.values(session.drafts.getState())) revokeDraftMaterialUrls(draft.materials);
  // An in-flight command or a menu can still hold the retired grant.
  session.drafts.setState({}, true);
  session.selections.setState({}, true);
  session.lastDraft.clear();
  session.paths.clear();
  session.refs.clear();
  session.diffs.clear();
  session.uploads.clear();
  mediaUrlPool.purgeScope(session.mediaScope);
  session.resources.clear();
}

export type TeamSource = {
  id: string;
  host: TeamHostEntry;
  scope: string;
  team: string;
  session?: TeamSession;
  connecting?: boolean;
  offline?: boolean;
  error?: unknown;
};
type Binding = { local: LocalTeam; host: TeamHostEntry };

async function bindingId({ local, host }: Binding) {
  // An opaque layout reference, scoped even when two issuers choose the same identifiers.
  const value = JSON.stringify([
    local.id,
    local.deviceId,
    local.key.publicKey.x,
    host.signer.x,
    host.enrollmentId,
    host.hostId,
    host.dataEpoch,
    host.origin,
    host.publicKey,
    host.routes,
  ]);
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

// One authenticated stream per explicitly opened Host in this window. Team IDs are
// never registered as personal Host, Workspace or Agent identifiers.
export function createTeamDirectory(connect = createTeamConnection) {
  const store = createStore<TeamSource[]>(() => []);
  let bindings = new Map<string, Binding>();
  const streams = new Map<string, () => void>();
  let revision = 0;
  function update(id: string, change: (previous: TeamSource) => TeamSource) {
    store.setState((rows) => rows.map((row) => (row.id === id ? change(row) : row)), true);
  }
  function disconnect(id: string, error?: unknown) {
    streams.get(id)?.();
    streams.delete(id);
    update(id, ({ host, team, scope }) => ({ id, host, team, scope, error }));
  }
  function open(id: string) {
    const binding = bindings.get(id);
    if (!binding || streams.has(id)) return;
    const { local, host } = binding;
    const connection = connect(host, local.deviceId, local.key);
    let timer: ReturnType<typeof setTimeout>, expiry: ReturnType<typeof setTimeout>;
    const stop = () => {
      clearTimeout(timer);
      clearTimeout(expiry);
      releaseSession(store.getState().find((row) => row.id === id)?.session);
      connection.close();
    };
    streams.set(id, stop);
    update(id, (row) => ({ ...row, connecting: true, error: undefined }));
    const poll = async (after?: string) => {
      try {
        const view = await connection.snapshot(after);
        if (streams.get(id) !== stop) return;
        if (view.memberId !== local.memberId || view.level === "none")
          throw new HostRequestError(403, "team_denied", "team_denied");
        const remaining = view.expiresAt - Date.now();
        const expire = () => disconnect(id, new HostRequestError(403, "team_policy_expired", "team_policy_expired"));
        if (remaining <= 0) return expire();
        clearTimeout(expiry);
        expiry = setTimeout(expire, remaining);
        update(id, (row) => {
          const prev = row.session;
          const retain =
            prev &&
            prev.view.authorityId === view.authorityId &&
            prev.view.sharingRevision === view.sharingRevision &&
            prev.view.level === view.level;
          if (!retain) releaseSession(prev);
          else
            for (const space of view.workspaces) {
              if (prev.view.workspaces.find((w) => w.id === space.id)?.fileRevision === space.fileRevision) continue;
              const ws = teamTab(id, space.id);
              prev.resources.invalidateWhere(
                (key, tags) =>
                  key.startsWith(`file:${ws}`) || key === `changes:${space.id}` || tags.has(`changes:${ws}`),
              );
            }
          const session = retain
            ? { ...prev, view }
            : {
                connection,
                view,
                ...createTeamViewState(),
              };
          return { ...row, connecting: false, offline: false, session };
        });
        timer = setTimeout(() => void poll(view.version), 100);
      } catch (error) {
        if (streams.get(id) !== stop) return;
        if (error instanceof HostRequestError || !after) return disconnect(id, error);
        update(id, (row) => ({ ...row, offline: true }));
        timer = setTimeout(() => void poll(after), 3000);
      }
    };
    void poll();
  }
  async function sync(saved: LocalTeam[]) {
    const seq = ++revision;
    const entries = await Promise.all(
      saved.flatMap((local) =>
        local.hosts.map(async (host) => {
          const binding = { local, host };
          return [await bindingId(binding), binding] as const;
        }),
      ),
    );
    if (seq !== revision) return;
    const next = new Map(entries);
    for (const id of streams.keys()) {
      if (!next.has(id) || next.get(id)?.host.level !== bindings.get(id)?.host.level) disconnect(id);
    }
    bindings = next;
    const previous = new Map(store.getState().map((row) => [row.id, row]));
    store.setState(
      entries.map(([id, { local, host }]) => ({
        ...previous.get(id),
        id,
        host,
        team: local.name,
        scope: local.id,
      })),
      true,
    );
  }
  function dispose() {
    revision++;
    for (const stop of streams.values()) stop();
    streams.clear();
    bindings.clear();
    store.setState([], true);
  }
  return { store, sync, open, disconnect, dispose };
}

const directories = new WeakMap<ShellApi["ui"], ReturnType<typeof createTeamDirectory>>();
export function teamDirectoryFor(api: Pick<ShellApi, "ui">) {
  let directory = directories.get(api.ui);
  if (!directory) {
    directory = createTeamDirectory();
    directories.set(api.ui, directory);
  }
  return directory;
}
// Menu callbacks can outlive the grant that created them. Snapshot refreshes
// retain the draft store, but disconnects and authorization changes replace it.
export function currentTeamGrant(api: ShellApi, id: string, session: TeamSession) {
  const live = teamDirectoryFor(api)
    .store.getState()
    .find((row) => row.id === id)?.session;
  return !session.lifetime.signal.aborted && live?.drafts === session.drafts && live.view.expiresAt > Date.now()
    ? live
    : undefined;
}

export function writableTeamDraft(api: ShellApi, key: string, session: TeamSession) {
  const { id, workspace, item, file } = teamTarget(key);
  const live = currentTeamGrant(api, id, session);
  if (file || live?.view.level !== "collaborate" || !live.view.workspaces.some((ws) => ws.id === workspace)) return;
  if (item) {
    const thread = live.view.threads.find((th) => th.threadId === item && th.workspaceId === workspace);
    if (!thread || thread.turns.some((turn) => turn.status === "unknown")) return;
  }
  const draft = live.drafts.getState()[key] ?? { text: "" };
  if (!draft.busy && !draft.unknown) return draft;
}

// The shell and its sibling overlay layer (including the phone tab switcher)
// resolve the same directory through the window's UI store.
export const useTeamDirectory = () => teamDirectoryFor(useShell());
export const useTeamSources = () => useStore(useTeamDirectory().store, (rows) => rows);
export function useTeamSource(key: string | null) {
  const { id } = teamTarget(key);
  return useStore(useTeamDirectory().store, (rows) => (id ? rows.find((row) => row.id === id) : undefined));
}
export function useTeamDevices(api: ShellApi) {
  const directory = teamDirectoryFor(api);
  useEffect(() => {
    if (api.platform.distribution !== "nightly" || api.synthetic || typeof indexedDB === "undefined") return;
    let current = 0;
    async function load() {
      const seq = ++current;
      try {
        if (indexedDB.databases && !(await indexedDB.databases()).some((db) => db.name === "ramulus.teams.v1")) return;
        const { savedTeams } = await import("./device.ts");
        const saved = await savedTeams();
        if (current === seq) await directory.sync(saved);
      } catch {
        /* Settings reports unavailable device storage. */
      }
    }
    void load();
    const changed = (event: StorageEvent) => {
      if (event.key === "ramulus.teams.changed") void load();
    };
    window.addEventListener("storage", changed);
    return () => {
      current++;
      window.removeEventListener("storage", changed);
      directory.dispose();
    };
  }, [directory, api.platform.distribution, api.synthetic]);
}
export function teamHostMenu(api: ShellApi, source?: TeamSource): MenuItem[] {
  const items: MenuItem[] = [{ label: api.t("team.manage"), icon: "sliders", run: () => api.openSettings("teams") }];
  if (source?.session)
    items.push({ label: api.t("team.disconnect"), icon: "x", run: () => teamDirectoryFor(api).disconnect(source.id) });
  return items;
}
export function openTeamHost(api: ShellApi, source: TeamSource) {
  teamDirectoryFor(api).open(source.id);
  api.openTab(defaultTab(source), { dest: "workbench" });
}
export function canStartThread(source: TeamSource | undefined, key: string | null) {
  const view = source?.session?.view;
  const { workspace } = teamTarget(key);
  return view?.level === "collaborate" && view.workspaces.some((w) => w.id === workspace);
}
export function newTeamTab(api: ShellApi, key: string | null, paneId?: string) {
  if (!key?.startsWith("team:")) return false;
  const { id, workspace } = teamTarget(key);
  const row = teamDirectoryFor(api)
    .store.getState()
    .find((r) => r.id === id);
  const view = row?.session?.view;
  if (canStartThread(row, key)) {
    api.openTab(teamTab(id, workspace), { dest: "workbench", ...(paneId ? { paneId } : {}) });
  } else api.overlays.toast(api.t(view?.level === "read" ? "team.readHint" : "team.denied"), { kind: "info" });
  return true;
}
