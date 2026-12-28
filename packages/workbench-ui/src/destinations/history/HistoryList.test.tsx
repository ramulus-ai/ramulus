import { createHostStore } from "@ramulus/client";
import type { HistorySessionSummary } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createFixtureClient } from "../../fixtures/fixture-client.ts";
import { HostProvider } from "../../host.tsx";
import { I18nProvider } from "../../i18n.tsx";
import type { ShellApi } from "../../shell/api.ts";
import { ShellContext } from "../../shell/context.ts";
import { createUiStore, UiContext } from "../../state/ui-store.ts";
import { OverlayProvider } from "../../ui/overlays.tsx";
import { createHistorySelection, HistoryList, type HistorySessionActions } from "./HistoryList.tsx";
import { createHistoryRows, EMPTY_HISTORY_ROWS, type HistoryRows } from "./history-rows.ts";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function session(i: number) {
  return {
    key: `k${i}`,
    agentId: `a${i}`,
    origin: "ramulus",
    executor: "codex",
    title: `Session ${i}`,
    updatedAt: 1,
    turnCount: 1,
    modifiedFiles: [] as string[],
  } as HistorySessionSummary;
}

it("resolves only newly appended selection keys and preserves command order across filters", () => {
  const append = createHistoryRows();
  const keys = Array.from({ length: 1000 }, (_, i) => `k${999 - i}`);
  const selection = createHistorySelection(["ramulus:other", ...keys]);
  let entries = append({ items: [] });
  for (let page = 0; page < 25; page++) {
    const items = Array.from({ length: 40 }, (_, i) => session(page * 40 + i));
    entries = append({ items: [...items, items[0]!] });
    const get = vi.spyOn(entries, "get");
    expect(selection.count(entries)).toBe(entries.length + 1);
    expect(selection.count(entries)).toBe(entries.length + 1);
    expect(get.mock.calls.map(([key]) => key)).toEqual(items.map((s) => s.key));
  }
  const other = createHistoryRows()({ items: [session(5)] });
  expect(selection.count(other)).toBe(2);
  expect(selection.count(entries)).toBe(1001);
  expect([...selection.resolve(entries).values()]).toEqual(["other", ...keys.map((key) => `a${key.slice(1)}`)]);
  expect(createHistorySelection([]).count(entries)).toBe(0);
});

it("pins the saved card until its inset is restored, only for the same browse collection", () => {
  vi.useFakeTimers();
  const client = createFixtureClient({ script: false, latencyMs: 0 });
  const host = createHostStore(client);
  const ui = createUiStore(null);
  const i18n = createI18n("en");
  const items = Array.from({ length: 1000 }, (_, i) => session(i));
  const browse = createHistoryRows()({ items });
  const filtered = createHistoryRows()({ items: [items[0]!] });
  let shift = 0;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.classList.contains("hist-scroll")) return new DOMRect(0, 0, 600, 400);
    const scrollTop = this.closest(".hist-scroll")?.scrollTop ?? 0;
    const index = Number(this.getAttribute("aria-posinset")) - 1;
    return new DOMRect(0, shift - scrollTop + Math.max(0, index) * 128, 600, 128);
  });
  const view = (entries: HistoryRows) => (
    <I18nProvider i18n={i18n}>
      <HostProvider store={host}>
        <UiContext.Provider value={ui}>
          <ShellContext.Provider value={{ ui, host } as ShellApi}>
            <OverlayProvider>
              <div className="hist-scroll" style={{ overflowY: "auto" }}>
                <HistoryList
                  entries={entries}
                  isSearchMode={false}
                  loading={entries.length === 0}
                  error={null}
                  hasSearchHint={false}
                  loadingMore={false}
                  nextCursor={null}
                  hasAnyFilter={false}
                  onLoadMore={vi.fn()}
                  actions={{} as HistorySessionActions}
                />
              </div>
            </OverlayProvider>
          </ShellContext.Provider>
        </UiContext.Provider>
      </HostProvider>
    </I18nProvider>
  );
  const { container, rerender, unmount } = render(view(browse));
  try {
    const pane = container.querySelector<HTMLElement>(".hist-scroll")!;
    Object.defineProperty(pane, "clientHeight", { value: 400 });
    const card = () => pane.querySelector('[aria-posinset="501"]');
    const top = 500 * 128 + 20;
    pane.scrollTop = top;
    fireEvent.scroll(pane);
    act(() => vi.advanceTimersToNextFrame());
    expect(card()?.getBoundingClientRect().top).toBe(-20);
    rerender(view(filtered));
    rerender(view(EMPTY_HISTORY_ROWS));
    pane.scrollTop = 0;
    shift = 4096;
    rerender(view(browse));
    expect(card()).toBeTruthy();
    pane.scrollTop = top; // HistoryPage's pixel fallback runs after the child layout effect.
    act(() => vi.advanceTimersToNextFrame());
    expect(pane.scrollTop).toBe(top + shift);
    fireEvent.scroll(pane);
    act(() => vi.advanceTimersToNextFrame());
    expect(card()?.getBoundingClientRect().top).toBe(-20);
    rerender(view(filtered));
    rerender(view(EMPTY_HISTORY_ROWS));
    pane.scrollTop = 0;
    rerender(view(createHistoryRows()({ items })));
    act(() => vi.advanceTimersToNextFrame());
    expect(pane.scrollTop).toBe(0);
    expect(card()).toBeNull();
    rerender(view(EMPTY_HISTORY_ROWS));
    rerender(view(browse));
    expect(card()).toBeTruthy();
    pane.scrollTop = 320;
    fireEvent.wheel(pane, { deltaY: -20 });
    act(() => vi.advanceTimersToNextFrame());
    expect(pane.scrollTop).toBe(320);
  } finally {
    unmount();
    host.stop();
    client.dispose();
  }
});
