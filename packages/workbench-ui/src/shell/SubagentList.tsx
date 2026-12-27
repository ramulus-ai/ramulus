import type { Agent } from "@ramulus/core";
import { formatNumber } from "@ramulus/i18n/runtime";
import { type ReactNode, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { agentStatusFilter } from "../model/tree.ts";
import { FlipList, SidebarPresenceList } from "./SidebarPrimitives.tsx";
import { TreeRow, type TreeRowProps } from "./TreeRow.tsx";

const PAGE_SIZE = 5;

// A batch often shares a long introduction. Compare the whole sibling set
// before paging so opening another page never changes the visible labels.
const MIN_INTRO = 12;
function siblingTitles(agents: readonly Agent[], locale: ReturnType<typeof useLocale>) {
  const groups = new Map<string, Agent[]>();
  const labels = new Map<string, string>();
  for (const agent of agents) {
    if (!agent.nativeSubagent || agent.titleSource === "user") continue;
    const key = agent.title.slice(0, MIN_INTRO);
    const group = groups.get(key);
    if (group) group.push(agent);
    else groups.set(key, [agent]);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    let prefix = group[0]?.title ?? "";
    const byTitle = new Map<string, Agent[]>();
    for (const agent of group) {
      const { title } = agent;
      const existing = byTitle.get(title);
      if (existing) {
        existing.push(agent);
        continue;
      }
      byTitle.set(title, [agent]);
      let i = 0;
      while (i < prefix.length && title[i] === prefix[i]) i++;
      prefix = prefix.slice(0, i);
    }
    // Stop at a separator so a shared partial word, path or #number stays intact.
    let cut = prefix.length;
    while (cut >= MIN_INTRO && !/[\s\uFF0C\u3002\uFF01\uFF1F\uFF1A\uFF1B,;!?]/u.test(prefix.charAt(cut - 1))) cut--;
    const trim = byTitle.size > 1 && cut >= MIN_INTRO && group.every(({ title }) => title.slice(cut).trim());
    for (const [title, siblings] of byTitle) {
      const label = trim ? title.slice(cut).trim() : title;
      if (siblings.length > 1) {
        // Truncated briefs can be identical. Keep numbers tied to dispatch
        // order even when a status change moves a row to the top of the list.
        siblings.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
        for (const [i, { id }] of siblings.entries()) labels.set(id, `${formatNumber(i + 1, locale)} · ${label}`);
      } else if (trim) {
        for (const { id } of siblings) labels.set(id, label.replace(/^(#\d+)。\s*/u, "$1 "));
      }
    }
  }
  return labels;
}

export function SubagentList({
  agents,
  keepVisible,
  tree,
  renderAgent,
}: {
  agents: readonly Agent[];
  keepVisible: (agent: Agent, index: number) => boolean;
  tree?: Pick<TreeRowProps, "d" | "rails" | "node">;
  renderAgent: (agent: Agent, index: number, hasNext: boolean, displayTitle?: string) => ReactNode;
}) {
  const t = useT();
  const locale = useLocale();
  const [limit, setLimit] = useState(PAGE_SIZE);
  const titles = siblingTitles(agents, locale);
  let nativeCount = 0;
  let remaining = 0;
  let nextLimit = limit;
  let canCollapse = false;
  const visible: { agent: Agent; index: number }[] = [];
  agents.forEach((agent, index) => {
    if (agent.nativeSubagent && ++nativeCount > PAGE_SIZE) {
      const status = agentStatusFilter(agent);
      if (!agent.pinned && status !== "needs" && status !== "progress" && !keepVisible(agent, index)) {
        if (nativeCount > limit) {
          remaining++;
          if (remaining <= PAGE_SIZE) nextLimit = nativeCount;
          return;
        }
        canCollapse = true;
      }
    }
    visible.push({ agent, index });
  });
  if (!remaining && !canCollapse) {
    const rows = agents.map((agent, index) =>
      renderAgent(agent, index, index < agents.length - 1, titles.get(agent.id)),
    );
    return tree ? <FlipList orderKey={agents.map((agent) => agent.id).join("|")}>{rows}</FlipList> : rows;
  }

  const collapse = t("tree.collapse").trim();
  const title = remaining ? t("tree.showMore") : collapse;
  const label = remaining ? `${title} · ${t("mobile.subAgents", { n: remaining })}` : title;
  const count = remaining ? <span className="subagent-remaining">{formatNumber(remaining, locale)}</span> : null;
  const icon = <Icon name="chev" cls={`xs subagent-chevron${remaining ? "" : " up"}`} />;
  const toggle = () => setLimit(remaining ? nextLimit : PAGE_SIZE);
  const reset =
    canCollapse && remaining ? (
      <button
        type="button"
        className="subagent-reset"
        aria-label={collapse}
        data-tip={collapse}
        onClick={(event) => {
          event.stopPropagation();
          const button = event.currentTarget;
          const primary = button.closest<HTMLElement>(".row") ?? button.parentElement?.querySelector("button");
          primary?.focus({ preventScroll: true });
          setLimit(PAGE_SIZE);
        }}
      >
        <span>{collapse}</span>
        <Icon name="chev" cls="xs" />
      </button>
    ) : null;
  return (
    <>
      <SidebarPresenceList
        items={visible}
        getKey={({ agent }) => agent.id}
        renderItem={({ item }) => renderAgent(item.agent, item.index, true, titles.get(item.agent.id))}
      />
      {tree ? (
        <TreeRow
          {...tree}
          cls="sb-subagent-pager"
          id={icon}
          title={title}
          aria={label}
          sub={count}
          meta={reset}
          onOpen={toggle}
        />
      ) : (
        <div className="mob-subagent-pager">
          <button type="button" onClick={toggle} aria-label={label}>
            {icon}
            {title}
            {count}
          </button>
          {reset}
        </div>
      )}
    </>
  );
}
