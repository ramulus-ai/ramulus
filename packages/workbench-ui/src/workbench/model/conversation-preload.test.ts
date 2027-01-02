import type { HostStore } from "@ramulus/client";
import type { Agent } from "@ramulus/core";
import { afterEach, expect, it, vi } from "vitest";
import { Conversation } from "../lazy-surfaces.ts";
import { observeConversationRows } from "./conversation-preload.ts";

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it.each([true, false])("keeps scrolling local and warms only settled, visible rows (phone %s)", (mobile) => {
  vi.useFakeTimers();
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  vi.spyOn(Conversation, "preload").mockResolvedValue();
  const load = vi.fn<HostStore["loadConversation"]>().mockResolvedValue();
  const host = { loadConversation: load } as unknown as HostStore;
  const root = document.createElement("div");
  document.body.append(root);
  vi.spyOn(root, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 200, 500));
  const agents = new Map<string, Agent>();
  const rows = Array.from({ length: 12 }, (_, i) => {
    const id = String(i);
    agents.set(id, { id, archived: i === 1, unread: i === 6 } as Agent);
    const row = document.createElement("div");
    if (mobile) row.dataset.mobileAgentId = id;
    else {
      row.className = "row";
      row.dataset.node = `a:${id}`;
    }
    if (i === 2) row.setAttribute("aria-current", "true");
    if (i === 3) row.setAttribute("inert", "");
    vi.spyOn(row, "getBoundingClientRect").mockReturnValue(new DOMRect(0, i * 70 - 70, 200, 60));
    root.append(row);
    return row;
  });
  let enter!: () => void;
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(callback: IntersectionObserverCallback) {
        enter = () =>
          callback(
            rows.map((target) => ({
              target,
              isIntersecting: true,
              intersectionRatio: 1,
              rootBounds: root.getBoundingClientRect(),
              boundingClientRect: target.getBoundingClientRect(),
              intersectionRect: target.getBoundingClientRect(),
              time: performance.now(),
            })),
            this as unknown as IntersectionObserver,
          );
      }
      observe() {}
      disconnect() {}
    },
  );
  const ids = (intent: string) => load.mock.calls.filter(([, opts]) => opts?.intent === intent).map(([id]) => id);
  const stop = observeConversationRows(host, root, agents, mobile);
  enter();
  expect(ids("viewport")).toEqual(["0", "4", "5", "6", "7", "8", "9", "10"]);
  for (let i = 0; i < 4; i++) {
    vi.advanceTimersByTime(100);
    root.dispatchEvent(new Event("scroll"));
  }
  expect(ids("hover")).toEqual([]);
  vi.advanceTimersByTime(160);
  expect(ids("hover")).toEqual(mobile ? ["6", "4", "5"] : ["6", "4"]);
  load.mockClear();
  root.dispatchEvent(new Event("scroll"));
  hidden.mockReturnValue(true);
  vi.advanceTimersByTime(200);
  expect(load).not.toHaveBeenCalled();
  hidden.mockReturnValue(false);
  vi.stubGlobal("navigator", { connection: { saveData: true } });
  enter();
  vi.advanceTimersByTime(200);
  expect(ids("hover")).toEqual([]);
  vi.unstubAllGlobals();
  root.dispatchEvent(new Event("scroll"));
  stop();
  vi.advanceTimersByTime(200);
  expect(ids("hover")).toEqual([]);
});
