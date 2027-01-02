import type { HostStore } from "@ramulus/client";
import type { Agent } from "@ramulus/core";
import { prefetchConversation, warmConversationCache } from "../lazy-surfaces.ts";
import { isDataSaverEnabled } from "./file-preload.ts";

const LOCAL_ROWS = 8;
const SETTLE_MS = 150;

/** A moving list only touches local storage. After scrolling settles, rank
 * currently visible rows, including those that never crossed an observer
 * threshold during the gesture. Recheck visibility before every Host read. */
export function observeConversationRows(
  host: HostStore,
  root: HTMLElement,
  agents: ReadonlyMap<string, Agent>,
  mobile: boolean,
) {
  const selector = mobile ? "[data-mobile-agent-id]" : '.row[data-node^="a:"]';
  const nearby = new Set<HTMLElement>();
  const candidate = (row: HTMLElement) => {
    const id = mobile ? row.dataset.mobileAgentId : row.dataset.node?.slice(2);
    const agent = id && agents.get(id);
    return agent && !agent.archived && row.isConnected && !row.hasAttribute("aria-current") && !row.closest("[inert]")
      ? agent
      : null;
  };
  let timer: number | undefined;
  const settle = () => {
    clearTimeout(timer);
    if (document.hidden || isDataSaverEnabled()) return;
    timer = window.setTimeout(() => {
      if (!root.isConnected || document.hidden || isDataSaverEnabled()) return;
      const bounds = root.getBoundingClientRect();
      if (!bounds.height || !bounds.width) return;
      const visible = [];
      for (const row of nearby) {
        const agent = candidate(row);
        if (!agent) continue;
        const rect = row.getBoundingClientRect();
        if (!rect.height || !rect.width || rect.bottom <= bounds.top || rect.top >= bounds.bottom) continue;
        visible.push({ agent, top: rect.top });
      }
      visible.sort((a, b) => Number(!!b.agent.unread) - Number(!!a.agent.unread) || a.top - b.top);
      const ids = new Set(visible.map(({ agent }) => agent.id));
      for (const id of [...ids].slice(0, mobile ? 3 : 2)) void prefetchConversation(host, id, "hover");
    }, SETTLE_MS);
  };
  const prepare = (rows: HTMLElement[]) => {
    if (document.hidden) return;
    const ids = new Set<string>();
    for (const row of rows) {
      const agent = candidate(row);
      if (agent) ids.add(agent.id);
      if (ids.size === LOCAL_ROWS) break;
    }
    for (const id of ids) void warmConversationCache(host, id);
    settle();
  };
  const observer =
    typeof IntersectionObserver === "undefined"
      ? null
      : new IntersectionObserver(
          (entries) => {
            const entering: HTMLElement[] = [];
            for (const entry of entries) {
              const row = entry.target as HTMLElement;
              if (entry.isIntersecting) {
                nearby.add(row);
                entering.push(row);
              } else nearby.delete(row);
            }
            prepare(entering);
          },
          { root, rootMargin: mobile ? "420px 0px" : "240px 0px" },
        );
  const watch = (row: HTMLElement) => {
    if (observer) observer.observe(row);
    else if (nearby.size < LOCAL_ROWS && candidate(row)) nearby.add(row);
  };
  const visit = (node: Node, fn: (row: HTMLElement) => void) => {
    if (!(node instanceof HTMLElement)) return;
    if (node.matches(selector)) fn(node);
    for (const row of node.querySelectorAll<HTMLElement>(selector)) fn(row);
  };
  const unwatch = (row: HTMLElement) => {
    observer?.unobserve(row);
    nearby.delete(row);
  };
  const refresh = () => prepare([...nearby]);
  visit(root, watch);
  // Engines without IntersectionObserver only prepare the first page.
  if (!observer) refresh();
  const mutations = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.removedNodes) visit(node, unwatch);
      for (const node of record.addedNodes) visit(node, watch);
    }
  });
  mutations.observe(root, { childList: true, subtree: true });
  root.addEventListener("scroll", settle, { passive: true });
  document.addEventListener("visibilitychange", refresh);
  return () => {
    clearTimeout(timer);
    observer?.disconnect();
    mutations.disconnect();
    root.removeEventListener("scroll", settle);
    document.removeEventListener("visibilitychange", refresh);
  };
}
