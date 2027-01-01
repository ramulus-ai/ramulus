import type {
  Agent,
  CompanionMatter,
  CompanionSummary,
  CompanionWorkerSession,
  Project,
  Workspace,
} from "@ramulus/core";
import { Fragment, useMemo, useRef, useState } from "react";
import { useT } from "../i18n.tsx";
import { AgentMark, Icon } from "../icons.tsx";
import { agentForList } from "../model/tree.ts";
import { keyType } from "../shell/api.ts";
import { useShell } from "../shell/context.ts";
import { type AncestorGuide, buildRowRails } from "../shell/rails.ts";
import { SidebarCollapse } from "../shell/SidebarPrimitives.tsx";
import { SubagentList } from "../shell/SubagentList.tsx";
import { SidebarFilter, TreeRow, treeKeyDown } from "../shell/TreeRow.tsx";
import { useUi } from "../state/ui-store.ts";
import { ProjectAvatar, WorkspaceAvatar } from "../ui/EntityAvatar.tsx";
import { agentKey, wsAndRest } from "../workbench/keys.ts";
import { useAgentLabel } from "../workbench/labels.ts";
import { CompanionWorkAvatar } from "./CompanionWorkAvatar.tsx";
import { workerDestination } from "./CompanionWorkerWorkspace.tsx";
import type { CompanionWorkspaceEntry, CompanionWorkspacesModel } from "./companion-workspaces-model.ts";
import { workerDisplayStatus } from "./display-status.ts";
import { companionTabKeyForView, companionWorkspaceKey } from "./keys.ts";

type Item = {
  key: string;
  children: Item[];
  active: boolean;
  matches: boolean;
} & (
  | { kind: "project"; project: Project; count: number }
  | { kind: "workspace"; entry: CompanionWorkspaceEntry }
  | { kind: "worker"; worker: CompanionWorkerSession; matter: CompanionMatter | undefined }
  | { kind: "agent"; agent: Agent; workspace: Workspace }
);

// Use the Workbench's parent and ownership projections. Filter the finished
// tree so a matching branch or child Agent always keeps its ancestors.
function projectTree(
  model: CompanionWorkspacesModel,
  companionId: string,
  activeKey: string | null,
  query: string,
  matters: readonly CompanionMatter[],
  preview: string | null | undefined,
): Item[] {
  const matterIndex = new Map(matters.map((matter) => [matter.matterId, matter]));
  const needle = query.trim().toLowerCase();
  const matches = (value: string) => value.toLowerCase().includes(needle);
  const focused =
    activeKey && ["file", "diff", "new"].includes(keyType(activeKey))
      ? companionWorkspaceKey(companionId, wsAndRest(activeKey).ws)
      : activeKey;
  const buildAgent = (agent: Agent, workspace: Workspace): Item => ({
    workspace,
    kind: "agent",
    agent,
    key: agentKey(agent.id),
    active: false,
    matches: matches(agent.title),
    children: (model.agentIndex.kids.get(agent.id) ?? []).map((child) => buildAgent(child, workspace)),
  });
  const projects: Item[] = [];
  for (const group of model.groups) {
    for (const { project, workspaces } of group.projects) {
      const root: Item = {
        kind: "project",
        project,
        key: `project:${project.id}`,
        children: [],
        count: workspaces.length,
        active: false,
        matches: matches(project.name),
      };
      const parents = new Map<string, Item>();
      for (const entry of workspaces) {
        const { ws } = entry;
        const node: Item = {
          kind: "workspace",
          entry,
          key: companionWorkspaceKey(companionId, ws.id),
          children: [
            ...entry.workers.map((worker): Item => {
              const matter = worker.matterId ? matterIndex.get(worker.matterId) : undefined;
              return {
                kind: "worker",
                worker,
                matter,
                key: `worker:${worker.workerId}`,
                active: !!preview && (worker.matterId === preview || matter?.slug === preview),
                children: [],
                matches: matches(worker.title) || matches(matter?.title ?? ""),
              };
            }),
            ...(model.agentIndex.roots.get(ws.id) ?? []).map((agent) => buildAgent(agent, ws)),
          ],
          active: false,
          matches: matches(ws.name) || matches(ws.branch ?? "") || matches(ws.path),
        };
        parents.set(ws.id, node);
        const parent = entry.parentWsId && parents.get(entry.parentWsId);
        (parent || root).children.push(node);
      }
      projects.push(root);
    }
  }
  function visit(item: Item, include: boolean): boolean {
    const keep = include || item.matches;
    item.children = item.children.filter((child) => visit(child, keep));
    item.active = item.active || item.key === focused || item.children.some((child) => child.active);
    return keep || item.children.length > 0;
  }
  return projects.filter((item) => visit(item, false));
}

export function CompanionProjectTree({
  companion,
  overlay,
  matters,
  model,
  workspaces,
  activeKey,
  onOpenTab,
  onSelectWs,
  onOpenWsMenu,
  onOpenAgentMenu,
}: {
  companion: CompanionSummary;
  overlay: boolean;
  matters: readonly CompanionMatter[];
  model: CompanionWorkspacesModel;
  workspaces: readonly Workspace[];
  activeKey: string | null;
  onOpenTab: (key: string) => void;
  onSelectWs: (id: string) => void;
  onOpenWsMenu: (anchor: HTMLElement, entry: CompanionWorkspaceEntry, point?: { x: number; y: number }) => void;
  onOpenAgentMenu: (anchor: HTMLElement, agent: Agent, workspace: Workspace, point?: { x: number; y: number }) => void;
}) {
  const { companionId } = companion;
  const t = useT();
  const api = useShell();
  const label = useAgentLabel();
  const results = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const [folds, setFolds] = useState<Record<string, boolean>>({});
  const filtering = !!query.trim();
  const preview = useUi((s) =>
    activeKey === companionTabKeyForView(companionId, "matters") ? s.matterPreview[companionId] : null,
  );
  const roots = useMemo(
    () => projectTree(model, companionId, activeKey, query, matters, preview),
    [model, companionId, activeKey, query, matters, preview],
  );
  const allFolded = roots.every((root) => folds[root.key] === false);
  const foldLabel = t(allFolded ? "wb.expandProjects" : "wb.foldProjects");

  function rows(items: Item[], d: number, ancestors: AncestorGuide[], parentAgent?: Agent): React.ReactNode {
    const activeIndex = items.findIndex((item) => item.active);
    function renderItem(item: Item, index: number, hasNextSibling: boolean, displayTitle?: string) {
      const { children, key } = item;
      const initial =
        item.kind === "project" ||
        (item.kind === "workspace" &&
          (item.entry.ws.primary ||
            item.entry.workers.length > 0 ||
            children.some((child) => child.kind === "workspace"))) ||
        item.active;
      const open = children.length > 0 && (filtering || (folds[key] ?? initial));
      const branchActive = item.active && key !== activeKey;
      const hasToggle = children.length > 0 && !filtering;
      const toggle = () => setFolds((current) => ({ ...current, [key]: !open }));
      const common = {
        d,
        node: key,
        tabKey: key,
        dragOrigin: "right-sheet" as const,
        expandable: hasToggle,
        chevron: hasToggle,
        open,
        onToggle: toggle,
        position: index + 1,
        total: items.length,
        current: key === activeKey,
        branchActive,
        rails: buildRowRails({
          d,
          ancestors,
          hasNextSibling,
          hasExpandedChildren: open,
          isSelfOnPath: item.active,
          isAboveActiveSibling: index < activeIndex,
          childrenContainActive: branchActive,
        }),
      };
      const openTab = () => onOpenTab(key);
      let row: React.ReactNode;
      if (item.kind === "project") {
        row = (
          <TreeRow
            {...common}
            cls="proj"
            title={item.project.name}
            leaf={item.matches}
            id={<ProjectAvatar project={item.project} workspaces={workspaces} size="xs" />}
            meta={item.count}
            metaCls="ws-count"
            onOpen={openTab}
            tip={`${item.project.name} · ${t("project.detail")}`}
          />
        );
      } else if (item.kind === "workspace") {
        const { ws, agentCount, changedFilesCount } = item.entry;
        const tip = [
          ws.name,
          ws.branch !== ws.name ? ws.branch : "",
          ws.path,
          changedFilesCount && t("companion.ws.changesCount", { n: changedFilesCount }),
        ]
          .filter(Boolean)
          .join(" · ");
        row = (
          <TreeRow
            {...common}
            cls={`ws companion-ws-row${ws.worktree ? " is-wt-child" : ""}${ws.unavailable ? " unav" : ""}`}
            title={ws.name}
            tip={tip}
            leaf={item.matches}
            two={
              <span className="ws-two">
                <span className="l1">
                  <span className="wim">
                    <WorkspaceAvatar workspace={ws} size="sm" />
                  </span>
                  <span className="n">{ws.name}</span>
                  {ws.unavailable ? (
                    <span className="tag">{t("ws.unavailableTag")}</span>
                  ) : ws.primary && ws.name !== t("ws.primary") ? (
                    <span className="tag">{t("ws.primary")}</span>
                  ) : ws.worktree && ws.branch && ws.name !== ws.branch ? (
                    <span className="tag mono">{ws.branch}</span>
                  ) : null}
                </span>
              </span>
            }
            meta={agentCount || null}
            metaCls="ws-count"
            onOpen={() => onSelectWs(ws.id)}
            onLongPress={(point, anchor) => onOpenWsMenu(anchor, item.entry, point)}
            onContextMenu={(e) => {
              e.preventDefault();
              onOpenWsMenu(e.currentTarget, item.entry, { x: e.clientX, y: e.clientY });
            }}
            hov={
              <button
                type="button"
                className="ibtn"
                aria-haspopup="menu"
                aria-label={t("common.more")}
                onClick={(e) => onOpenWsMenu(e.currentTarget, item.entry)}
              >
                <Icon name="more" />
              </button>
            }
          />
        );
      } else if (item.kind === "worker") {
        const { worker } = item;
        const { open, tabKey } = workerDestination(api, worker, overlay);
        const status = workerDisplayStatus(worker);
        const label = t(`companion.worker.status.${status}`);
        const description = [
          worker.title,
          t("companion.worker.title"),
          label,
          t("companion.worker.readonlyWorkspace"),
          item.matter?.title !== worker.title && item.matter?.title,
        ]
          .filter(Boolean)
          .join(" · ");
        row = (
          <TreeRow
            {...common}
            cls="ag companion-project-worker"
            tabKey={tabKey}
            title={worker.title}
            aria={description}
            tip={description}
            id={<CompanionWorkAvatar companion={companion} status={status} showMark={false} size={21} />}
            leaf={item.matches}
            meta={label}
            metaCls="companion-worker-state"
            onOpen={open}
          />
        );
      } else {
        const agent = agentForList(item.agent);
        row = (
          <TreeRow
            {...common}
            cls="ag"
            title={agent.title}
            displayTitle={displayTitle}
            tip={`${agent.title} · ${label.state(agent)}`}
            leaf={item.matches}
            id={<AgentMark agent={agent} label={label.mark(agent)} stateLabel={label.state(agent)} />}
            onOpen={openTab}
            onLongPress={(point, anchor) => onOpenAgentMenu(anchor, item.agent, item.workspace, point)}
            onContextMenu={(e) => {
              e.preventDefault();
              onOpenAgentMenu(e.currentTarget, item.agent, item.workspace, { x: e.clientX, y: e.clientY });
            }}
            hov={
              <button
                type="button"
                className="ibtn"
                aria-haspopup="menu"
                aria-label={t("common.more")}
                onClick={(e) => onOpenAgentMenu(e.currentTarget, item.agent, item.workspace)}
              >
                <Icon name="more" />
              </button>
            }
          />
        );
      }
      return (
        <Fragment key={key}>
          {row}
          {children.length > 0 && (
            <SidebarCollapse open={open} instant={filtering}>
              {() =>
                rows(
                  children,
                  d + 1,
                  d >= 2 && hasNextSibling ? [...ancestors, { g: d, path: index < activeIndex }] : ancestors,
                  item.kind === "agent" ? item.agent : undefined,
                )
              }
            </SidebarCollapse>
          )}
        </Fragment>
      );
    }
    if (parentAgent && !filtering) {
      return (
        <SubagentList
          agents={model.agentIndex.kids.get(parentAgent.id) ?? []}
          keepVisible={(_, i) => i === activeIndex || !!items[i]?.children.length}
          tree={{
            node: `subagents:${parentAgent.id}`,
            d,
            rails: buildRowRails({
              d,
              ancestors,
              hasNextSibling: false,
              isSelfOnPath: false,
              isAboveActiveSibling: false,
              hasExpandedChildren: false,
              childrenContainActive: false,
            }),
          }}
          renderAgent={(agent, i, hasNext, title) => {
            const item = items[i];
            return item?.kind === "agent" && item.agent.id === agent.id ? renderItem(item, i, hasNext, title) : null;
          }}
        />
      );
    }
    return items.map((item, i) => renderItem(item, i, i + 1 < items.length));
  }

  return (
    <section className="companion-ws-group" aria-label={t("companion.panel.workspaces")}>
      <div className="companion-project-tools">
        <SidebarFilter
          resultsRef={results}
          label={t("companion.ws.filterPlaceholder")}
          value={query}
          onChange={setQuery}
        />
        {!filtering && (
          <button
            type="button"
            className="ibtn"
            aria-label={foldLabel}
            data-tip={foldLabel}
            onClick={() =>
              setFolds((current) => ({ ...current, ...Object.fromEntries(roots.map((root) => [root.key, allFolded])) }))
            }
          >
            <Icon name={allFolded ? "down" : "collapseAll"} cls="sm" />
          </button>
        )}
        <button
          type="button"
          className="ibtn"
          aria-label={t("companion.ws.addWorkspace")}
          data-tip={t("companion.ws.addWorkspace")}
          onClick={() => api.actions.addWorkspace()}
        >
          <Icon name="plus" cls="sm" />
        </button>
      </div>
      {roots.length ? (
        <div
          className="sbb companion-project-tree"
          data-tree="rails"
          role="tree"
          aria-label={t("companion.panel.workspaces")}
          ref={results}
          tabIndex={0}
          onFocus={(e) => {
            if (e.target === e.currentTarget) e.currentTarget.querySelector<HTMLElement>(".row")?.focus();
          }}
          onKeyDown={(e) => treeKeyDown(e, ".companion-project-tools input")}
        >
          {rows(roots, 0, [])}
        </div>
      ) : (
        <div ref={results} className="companion-ws-no-match" role="status">
          <p className="companion-quiet-note">{t("companion.ws.noFilterMatches")}</p>
          <button type="button" className="btn xs ghost" onClick={() => setQuery("")}>
            {t("wb.clearFilter")}
          </button>
        </div>
      )}
    </section>
  );
}
