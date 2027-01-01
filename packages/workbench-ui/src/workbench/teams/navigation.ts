import { type TeamSnapshot, type TeamThread, titleFromText } from "@ramulus/core";
import { useMemo } from "react";
import { useT } from "../../i18n.tsx";
import { agentStatusFilter, type ConversationSummary, compareAgents } from "../../model/tree.ts";
import type { ShellApi } from "../../shell/api.ts";
import type { AgentSort, StatusFilter } from "../../state/ui-store.ts";
import { foldSubmenu, type MenuItem } from "../../ui/overlays.tsx";
import { openBesideMenuItem, openListedTab } from "../actions.tsx";
import {
  defaultTab,
  newTeamTab,
  openTeamHost,
  type TeamSource,
  teamHostMenu,
  teamTab,
  useTeamSources,
} from "./sessions.ts";

export interface SharedInspector {
  rows: SharedConversation[];
  current: string | undefined;
  source: TeamSource;
  workspace: string;
}

export function sharedRun(row: SharedConversation) {
  return row.thread.turns.find((turn) => turn.status === "running" || turn.status === "stopping");
}

export function sharedRuntimeLabel(row: SharedConversation) {
  const turn = sharedRun(row) ?? row.thread.turns.at(-1);
  const runtime = row.source.session?.view.runtime;
  return [
    runtime?.executor ?? row.source.host.name,
    turn?.selection?.model ?? runtime?.model,
    turn?.selection?.effort,
  ].filter((v): v is string => !!v);
}

export interface SharedConversation extends ConversationSummary {
  thread: TeamThread;
  source: TeamSource;
  workspace: string;
  workspaceName: string;
  author: string;
  authorId: string;
}

function activity(thread: TeamThread, view: TeamSnapshot): Pick<ConversationSummary, "state" | "attention"> {
  const request =
    view.level === "collaborate" &&
    thread.turns.find((turn) => turn.startedByMemberId === view.memberId && turn.requests.length)?.requests[0];
  if (request) return { state: "waiting", attention: request.kind === "permission" ? "approval" : "question" };
  const running = thread.turns.some(
    (turn) => turn.status === "running" || turn.status === "queued" || turn.status === "stopping",
  );
  const last = thread.turns.at(-1)?.status;
  return { state: running ? "running" : last === "failed" || last === "unknown" ? last : "done", attention: null };
}

export function teamConversation(
  source: TeamSource,
  view: TeamSnapshot,
  ws: TeamSnapshot["workspaces"][number],
  thread: TeamThread,
  author: string,
  fallbackTitle: string,
): SharedConversation {
  const first = thread.turns[0]?.text;
  return {
    id: teamTab(source.id, ws.id, thread.threadId),
    thread,
    title: first ? titleFromText(first) : fallbackTitle,
    workspace: ws.id,
    workspaceName: ws.name,
    source,
    author,
    authorId: thread.createdByMemberId,
    createdAt: thread.createdAt,
    updatedAt: thread.turns.at(-1)?.at ?? thread.createdAt,
    ...activity(thread, view),
  };
}

// Project only authorized list metadata. Never put a team identifier into the
// personal workspace index, Agent prefetch queue or persisted Agent ordering.
export function useTeamNavigation(query = "", enabled = true) {
  const sources = useTeamSources();
  const t = useT();
  return useMemo(() => {
    const conversations: SharedConversation[] = [];
    const projects = (enabled ? sources : []).flatMap((source) => {
      const { id, session } = source;
      const view = session?.view;
      const name = [source.team, source.host.name].join(" · ");
      const match = name.toLowerCase().includes(query);
      const members = new Map(view?.members.map((member) => [member.memberId, member.name]));
      const bySpace = new Map<string, TeamThread[]>();
      for (const thread of view?.threads ?? []) {
        const group = bySpace.get(thread.workspaceId);
        if (group) group.push(thread);
        else bySpace.set(thread.workspaceId, [thread]);
      }
      const spaces =
        view?.workspaces.flatMap((ws) => {
          const all = match || ws.name.toLowerCase().includes(query);
          const rows: SharedConversation[] = [];
          for (const thread of bySpace.get(ws.id) ?? []) {
            const first = thread.turns[0]?.text;
            const author = members.get(thread.createdByMemberId) ?? t("team.former");
            if (!all && !first?.toLowerCase().includes(query) && !author.toLowerCase().includes(query)) continue;
            const row = teamConversation(source, view, ws, thread, author, t("team.thread"));
            rows.push(row);
            conversations.push(row);
          }
          return all || rows.length ? [{ key: teamTab(id, ws.id), id: ws.id, name: ws.name, rows }] : [];
        }) ?? [];
      const access = source.connecting
        ? t("team.loading")
        : source.offline
          ? t("team.disconnected")
          : view
            ? t(`team.${view.level}`)
            : t("team.open");
      return match || spaces.length ? [{ key: teamTab(id), source, name, access, spaces }] : [];
    });
    return { conversations, projects };
  }, [sources, query, enabled, t]);
}

export function visibleTeamProjects(
  navigation: ReturnType<typeof useTeamNavigation>,
  status: StatusFilter,
  sort: AgentSort,
  tree: boolean,
  timestamps?: ReadonlyMap<string, number>,
) {
  const compare = (a: SharedConversation, b: SharedConversation) => compareAgents(a, b, sort, undefined, timestamps);
  return navigation.projects.flatMap((project) => {
    const spaces = project.spaces.flatMap((ws) => {
      const rows = ws.rows.filter((row) => status === "all" || agentStatusFilter(row) === status);
      if (tree) rows.sort(compare);
      return status === "all" || rows.length ? [{ ...ws, rows }] : [];
    });
    if (status !== "all" && !spaces.length) return [];
    const rows = spaces.flatMap((ws) => ws.rows);
    if (!tree) rows.sort(compare);
    return [{ ...project, spaces, rows }];
  });
}

export type SharedProject = ReturnType<typeof visibleTeamProjects>[number];

export function teamWorkspaceActions(api: ShellApi, source: TeamSource, workspace: string) {
  const key = teamTab(source.id, workspace);
  const open = () => openListedTab(api, defaultTab(source, workspace));
  const create =
    source.session?.view.level === "collaborate"
      ? () => {
          newTeamTab(api, key);
        }
      : undefined;
  const menu = (): MenuItem[] => [
    { label: api.t("project.openWorkspace"), icon: "folder", run: open },
    ...(create ? [{ label: api.t("wb.view.start"), icon: "plus" as const, run: create }] : []),
    ...teamHostMenu(api, source),
  ];
  return { open, create, menu };
}

export function teamConversationMenu(
  api: ShellApi,
  row: Pick<SharedConversation, "id" | "source" | "workspace">,
): MenuItem[] {
  const beside = openBesideMenuItem(api, row.id);
  const { create } = teamWorkspaceActions(api, row.source, row.workspace);
  return [
    { label: api.t("hover.openSession"), icon: "agent", run: () => openListedTab(api, row.id) },
    ...(beside ? [beside] : []),
    ...(create ? [{ label: api.t("wb.view.start"), icon: "plus" as const, run: create }] : []),
    ...teamHostMenu(api, row.source),
  ];
}

export function teamProjectActions(api: ShellApi, source: TeamSource) {
  const spaces = source.session?.view.workspaces ?? [];
  const open = () => openTeamHost(api, source);
  const menu = (): MenuItem[] => [
    ...foldSubmenu(
      api.t("project.openWorkspace"),
      "folder",
      spaces.map((ws) => ({
        label: ws.name,
        icon: "folder",
        run: teamWorkspaceActions(api, source, ws.id).open,
      })),
    ),
    ...teamHostMenu(api, source),
  ];
  const create =
    source.session?.view.level === "collaborate" && spaces.length
      ? (anchor: HTMLElement) => {
          const start = (key: string) => {
            newTeamTab(api, key);
          };
          if (spaces.length === 1 && spaces[0]) return start(teamTab(source.id, spaces[0].id));
          api.overlays.menu(
            anchor,
            spaces.map((ws) => ({ label: ws.name, icon: "folder", run: () => start(teamTab(source.id, ws.id)) })),
          );
        }
      : undefined;
  return { open, menu, create };
}
