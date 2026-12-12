import type { HostStore } from "@ramulus/client";
import { act, render } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { TabVisibilityContext } from "../shell/context.ts";
import { useObserveAgent } from "./use-observed-agents.ts";

it("publishes one focus set for visible split panes and keeps a shared Agent until its last pane hides", async () => {
  const focus = vi.fn();
  const store = { setObservedAgents: focus } as unknown as HostStore;
  function Panel({ id }: { id: string }) {
    useObserveAgent(store, id);
    return null;
  }
  function panes(ids: string[], hidden: boolean[]) {
    return ids.map((id, i) => (
      <TabVisibilityContext.Provider key={String(i)} value={hidden[i] ?? false}>
        <Panel id={id} />
      </TabVisibilityContext.Provider>
    ));
  }
  const view = render(panes(["a", "a", "b"], [false, false, true]));
  await act(async () => {});
  await act(async () => view.rerender(panes(["a", "a", "b"], [true, false, false])));
  await act(async () => view.rerender(panes(["a", "a", "b"], [true, true, false])));
  await act(async () => view.unmount());
  expect(focus.mock.calls.map(([ids]) => ids)).toEqual([["a"], ["a", "b"], ["b"], []]);
});
