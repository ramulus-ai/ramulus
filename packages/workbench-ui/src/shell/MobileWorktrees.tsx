import type { Agent, Project } from "@ramulus/core";
import { type ReactNode, useMemo } from "react";
import { useHostLabels } from "../host/display-names.ts";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import type { WorktreeForestNode } from "../model/tree.ts";
import { Collapsible } from "../ui/Collapsible.tsx";
import { EntityAvatar, ProjectAvatar, WorkspaceAvatar } from "../ui/EntityAvatar.tsx";
import type { MenuItem } from "../ui/overlays.tsx";
import { projectMenuItems, workspaceMenuItems } from "../workbench/actions.tsx";
import { sameCrumbName } from "../workbench/model/crumb.ts";
import {
  type SharedConversation,
  type SharedProject,
  teamProjectActions,
  teamWorkspaceActions,
} from "../workbench/teams/navigation.ts";
import { HostMark } from "../workbench/teams/TeamMarks.tsx";
import { useShell } from "./context.ts";
import { triggerHaptic } from "./environment.ts";
import { MobileProjectHeading, MobileWorkspaceHeading } from "./MobileConversationRow.tsx";

export interface MobileProjectFamily {
  project: Project;
  entries: WorktreeForestNode[];
}

interface Branch {
  key: string;
  name: string;
  mark: ReactNode;
  menu: () => MenuItem[];
  detail?: string | undefined;
  singleHome?: boolean | undefined;
  connect?: (() => void) | undefined;
  workspaces: {
    key: string;
    id: string;
    name: string;
    label: string;
    mark: ReactNode;
    detail?: ReactNode;
    menu: () => MenuItem[];
    create: (() => void) | undefined;
    rows: readonly (Agent | SharedConversation)[];
  }[];
}

/** Group the Hub's already filtered roots. Linked conversations belong to their display tree only. */
export function MobileWorktrees({
  families,
  shared,
  flat,
  agents,
  displayWorktrees,
  filtering,
  open,
  onToggle,
  onCreate,
  renderCard,
}: {
  families: readonly MobileProjectFamily[];
  shared: readonly SharedProject[];
  flat: boolean;
  agents: readonly Agent[];
  displayWorktrees: ReadonlyMap<string, string>;
  filtering: boolean;
  open: Record<string, boolean>;
  onToggle: (key: string) => void;
  onCreate: (id: string) => void;
  renderCard: (agent: Agent | SharedConversation) => ReactNode;
}) {
  const api = useShell();
  const labels = useHostLabels();
  const t = useT();
  const byWorkspace = useMemo(() => {
    const map = new Map<string, Agent[]>();
    for (const agent of agents) {
      const id = displayWorktrees.get(agent.id) ?? agent.workspaceId;
      const group = map.get(id);
      if (group) group.push(agent);
      else map.set(id, [agent]);
    }
    return map;
  }, [agents, displayWorktrees]);
  const toggle = (key: string) => {
    triggerHaptic(api.platform, api.ui, "selection");
    onToggle(key);
  };
  const branches: Branch[] = [];
  for (const project of shared) {
    // The flat list already includes every conversation. Retain entry points
    // for disconnected Hosts and workspaces that have no conversations yet.
    const spaces = flat ? project.spaces.filter((ws) => !ws.rows.length) : project.spaces;
    if (flat && project.rows.length && !spaces.length) continue;
    const { source, key, name, access } = project;
    const { menu, open } = teamProjectActions(api, project.source);
    branches.push({
      key,
      name,
      detail: access,
      menu,
      connect: source.session ? undefined : open,
      mark: <HostMark host={source.host} size="xs" />,
      workspaces: spaces.map((ws) => {
        const { menu, create } = teamWorkspaceActions(api, source, ws.id);
        return {
          key: ws.key,
          id: ws.key,
          name: ws.name,
          label: ws.name,
          menu,
          create,
          rows: ws.rows,
          mark: <EntityAvatar name={ws.name} seed={ws.key} size="xs" />,
        };
      }),
    });
  }
  for (const { project, entries } of families) {
    const visible = filtering ? entries.filter(({ ws }) => byWorkspace.has(ws.id)) : entries;
    if (!visible.length) continue;
    const source = api.host.directory?.sourceForProject(project.id);
    const name = labels.personal(project, source) ?? project.name;
    const singleHome = project.personal && visible.length === 1 && visible[0]?.ws.role === "home";
    branches.push({
      key: `mobile:p:${project.id}`,
      name,
      singleHome,
      menu: () => projectMenuItems(api, project),
      mark: <ProjectAvatar project={project} size="xs" />,
      detail: source && labels.multiple && !project.personal ? labels.name(source) : undefined,
      workspaces: visible.map(({ ws, depth, parentBranch }) => {
        const title =
          (singleHome && labels.personal(project, source)) ||
          (ws.branch && sameCrumbName(name, ws.name) ? ws.branch : labels.workspace(ws));
        const branch = ws.branch && !sameCrumbName(title, ws.branch) ? ws.branch : null;
        return {
          key: `mobile:w:${ws.id}`,
          id: ws.id,
          name: title,
          label: branch ? `${title} · ${branch}` : title,
          rows: byWorkspace.get(ws.id) ?? [],
          menu: () => workspaceMenuItems(api, ws),
          create: () => onCreate(ws.id),
          mark: ws.branch === title ? <Icon name="branch" cls="sm" /> : <WorkspaceAvatar workspace={ws} size="xs" />,
          detail: (
            <>
              {branch ? (
                <span className="mob-tree-branch">
                  <Icon name="branch" cls="xs" /> <span className="ell">{branch}</span>
                </span>
              ) : null}
              {ws.unavailable || (depth > 1 && parentBranch) ? (
                <small className="ell">{ws.unavailable ?? t("wt.lineageFrom", { branch: parentBranch ?? "" })}</small>
              ) : null}
            </>
          ),
        };
      }),
    });
  }
  if (!branches.length) return null;
  return (
    <div className="mob-worktrees">
      {branches.map(({ key, name, mark, detail, singleHome, connect, menu, workspaces }) => {
        const expanded = !connect && open[key] !== false;
        return (
          <section className="mob-tree-project" key={key} aria-label={name}>
            {!singleHome && (
              <MobileProjectHeading
                menu={menu}
                aria-expanded={expanded}
                onClick={connect ?? (() => toggle(key))}
                mark={mark}
                name={name}
                detail={detail}
              />
            )}
            <Collapsible open={singleHome || expanded} innerClassName="mob-tree-branches">
              {workspaces.map((ws) => {
                const { rows, menu, label } = ws;
                const shown = rows.length > 0 && open[ws.key] !== false;
                const showMenu = (anchor: HTMLElement) => api.overlays.menu(anchor, menu(), { align: "end" });
                return (
                  <div key={ws.key} className="mob-tree-group" data-workspace={ws.id}>
                    <div className="mob-tree-head">
                      <MobileWorkspaceHeading
                        name={ws.name}
                        count={rows.length}
                        needs={rows.some((row) => !!row.attention)}
                        mark={ws.mark}
                        menu={menu}
                        aria-expanded={rows.length ? shown : undefined}
                        aria-haspopup={rows.length ? undefined : "menu"}
                        onClick={(event) => (rows.length ? toggle(ws.key) : showMenu(event.currentTarget))}
                      >
                        {ws.detail}
                      </MobileWorkspaceHeading>
                      {ws.create && (
                        <button
                          type="button"
                          className="mob-ibtn"
                          data-act="new-in-worktree"
                          aria-label={t("ws.newAgentIn", { name: label })}
                          onClick={ws.create}
                        >
                          <Icon name="plus" cls="sm" />
                        </button>
                      )}
                      <button
                        type="button"
                        className="mob-ibtn"
                        aria-label={`${t("ws.actions")} · ${label}`}
                        aria-haspopup="menu"
                        onClick={(event) => showMenu(event.currentTarget)}
                      >
                        <Icon name="more" cls="sm" />
                      </button>
                    </div>
                    <Collapsible open={shown} innerClassName="mob-tree-rows">
                      {rows.map(renderCard)}
                    </Collapsible>
                  </div>
                );
              })}
            </Collapsible>
          </section>
        );
      })}
    </div>
  );
}
