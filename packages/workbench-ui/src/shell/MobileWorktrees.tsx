import type { Agent, Project } from "@ramulus/core";
import { type ReactNode, useMemo } from "react";
import { useHostLabels } from "../host/display-names.ts";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import type { WorktreeForestNode } from "../model/tree.ts";
import { Collapsible } from "../ui/Collapsible.tsx";
import { ProjectAvatar, WorkspaceAvatar } from "../ui/EntityAvatar.tsx";
import { projectMenuItems, workspaceMenuItems } from "../workbench/actions.tsx";
import { sameCrumbName } from "../workbench/model/crumb.ts";
import { useShell } from "./context.ts";
import { triggerHaptic } from "./environment.ts";
import { MobileProjectHeading, MobileWorkspaceHeading } from "./MobileConversationRow.tsx";

export interface MobileProjectFamily {
  project: Project;
  entries: WorktreeForestNode[];
}

/** Group the Hub's already filtered roots. Linked conversations belong to their display tree only. */
export function MobileWorktrees({
  families,
  agents,
  displayWorktrees,
  filtering,
  open,
  onToggle,
  onCreate,
  renderCard,
}: {
  families: readonly MobileProjectFamily[];
  agents: readonly Agent[];
  displayWorktrees: ReadonlyMap<string, string>;
  filtering: boolean;
  open: Record<string, boolean>;
  onToggle: (key: string) => void;
  onCreate: (id: string) => void;
  renderCard: (agent: Agent) => ReactNode;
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
  return (
    <div className="mob-worktrees">
      {families.map(({ project, entries }) => {
        const visible = filtering ? entries.filter(({ ws }) => byWorkspace.has(ws.id)) : entries;
        if (!visible.length) return null;
        const source = api.host.directory?.sourceForProject(project.id);
        const name = labels.personal(project, source) ?? project.name;
        const key = `mobile:p:${project.id}`;
        const expanded = open[key] !== false;
        const singleHome = project.personal && visible.length === 1 && visible[0]?.ws.role === "home";
        return (
          <section className="mob-tree-project" key={project.id} aria-label={name}>
            {!singleHome ? (
              <MobileProjectHeading
                menu={() => projectMenuItems(api, project)}
                aria-expanded={expanded}
                onClick={() => toggle(key)}
                mark={<ProjectAvatar project={project} size="xs" />}
                name={name}
                detail={source && labels.multiple && !project.personal ? labels.name(source) : undefined}
              />
            ) : null}
            <Collapsible open={singleHome || expanded} innerClassName="mob-tree-branches">
              {visible.map(({ ws, depth, parentBranch }) => {
                const rows = byWorkspace.get(ws.id) ?? [];
                const wsKey = `mobile:w:${ws.id}`;
                const shown = rows.length > 0 && open[wsKey] !== false;
                const title =
                  (singleHome && labels.personal(project, source)) ||
                  (ws.branch && sameCrumbName(name, ws.name) ? ws.branch : labels.workspace(ws));
                const branch = ws.branch && !sameCrumbName(title, ws.branch) ? ws.branch : null;
                const label = branch ? `${title} · ${branch}` : title;
                const needs = rows.some((agent) => agent.attention !== null);
                return (
                  <div key={ws.id} className="mob-tree-group" data-workspace={ws.id}>
                    <div className="mob-tree-head">
                      <MobileWorkspaceHeading
                        name={title}
                        count={rows.length}
                        needs={needs}
                        mark={
                          ws.branch === title ? (
                            <Icon name="branch" cls="sm" />
                          ) : (
                            <WorkspaceAvatar workspace={ws} size="xs" />
                          )
                        }
                        menu={() => workspaceMenuItems(api, ws)}
                        aria-expanded={rows.length ? shown : undefined}
                        aria-haspopup={rows.length ? undefined : "menu"}
                        onClick={(event) => {
                          if (rows.length) toggle(wsKey);
                          else api.overlays.menu(event.currentTarget, workspaceMenuItems(api, ws), { align: "end" });
                        }}
                      >
                        {branch ? (
                          <span className="mob-tree-branch">
                            <Icon name="branch" cls="xs" /> <span className="ell">{branch}</span>
                          </span>
                        ) : null}
                        {ws.unavailable || (depth > 1 && parentBranch) ? (
                          <small className="ell">
                            {ws.unavailable ?? t("wt.lineageFrom", { branch: parentBranch ?? "" })}
                          </small>
                        ) : null}
                      </MobileWorkspaceHeading>
                      <button
                        type="button"
                        className="mob-ibtn"
                        data-act="new-in-worktree"
                        aria-label={t("ws.newAgentIn", { name: label })}
                        onClick={() => onCreate(ws.id)}
                      >
                        <Icon name="plus" cls="sm" />
                      </button>
                      <button
                        type="button"
                        className="mob-ibtn"
                        aria-label={`${t("ws.actions")} · ${label}`}
                        aria-haspopup="menu"
                        onClick={(event) =>
                          api.overlays.menu(event.currentTarget, workspaceMenuItems(api, ws), { align: "end" })
                        }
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
