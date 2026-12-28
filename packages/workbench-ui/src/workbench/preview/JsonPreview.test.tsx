// @vitest-environment happy-dom
import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n.tsx";
import type { ShellApi } from "../../shell/api.ts";
import { ShellContext } from "../../shell/context.ts";
import JsonPreview from "./JsonPreview.tsx";
import { JSON_TEXT_CHUNK } from "./json-keys.ts";
import * as tree from "./json-tree.ts";
import { JSON_INLINE_LENGTH } from "./json-tree-text.ts";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("cancels retyping, selects and pages a long scalar and preserves copy, handoff and scroll", async () => {
  const value = `${"x".repeat(2_000_000)}İ𐐀END`;
  const text = JSON.stringify({ note: "start", payload: value });
  const search = vi.spyOn(tree, "searchJson");
  const dialog = vi.fn<ShellApi["overlays"]["dialog"]>();
  const shell = { overlays: { dialog, toast: vi.fn() } } as unknown as ShellApi;
  const send = vi.fn();
  const writeText = vi.fn(async (_s: string) => {});
  const original = navigator.clipboard;
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  const i18n = createI18n("en");
  const mount = (children: ReactNode) =>
    render(
      <I18nProvider i18n={i18n}>
        <ShellContext.Provider value={shell}>{children}</ShellContext.Provider>
      </I18nProvider>,
    );
  try {
    mount(<JsonPreview text={text} onSendNode={send} />);
    const list = screen.getByRole("tree");
    await waitFor(() => expect(list.hasAttribute("aria-busy")).toBe(false));
    expect(list.textContent?.length).toBeLessThan(JSON_INLINE_LENGTH + 200);
    fireEvent.click(screen.getByText('"start"'));
    list.scrollTop = 31;
    const input = screen.getByRole("textbox", { name: "Filter keys or values…" });
    fireEvent.change(input, { target: { value: "end" } });
    fireEvent.change(input, { target: { value: "missing" } });
    fireEvent.change(input, { target: { value: "𐐨end" } });
    expect(search.mock.calls.slice(0, 2).map((args) => args[2].aborted)).toEqual([true, true]);
    await waitFor(() => expect(list.hasAttribute("aria-busy")).toBe(false));
    const row = list.querySelector('[data-match="active"]')!;
    expect(row.id).toBe(list.getAttribute("aria-activedescendant"));
    expect(row.getAttribute("aria-selected")).toBe("true");
    expect(row.querySelector(".json-val")?.textContent).toBe('"…𐐀END"');
    expect(row.querySelector(".json-val")?.getAttribute("title")).toBe('"…𐐀END"');
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    const reader = mount(dialog.mock.calls[0]?.[0](vi.fn()));
    const body = reader.container.querySelector("pre")!;
    expect(body.querySelector("mark")?.textContent).toBe("𐐀END");
    expect(body.textContent?.length).toBeLessThanOrEqual(JSON_TEXT_CHUNK);
    fireEvent.keyDown(body, { key: "ArrowLeft" });
    expect(body.textContent).toBe("x".repeat(JSON_TEXT_CHUNK));
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(body.querySelector("mark")?.textContent).toBe("𐐀END");
    fireEvent.click(reader.container.querySelector(".json-reader-controls .btn")!);
    expect(writeText.mock.calls[0]?.[0] === value).toBe(true);
    reader.unmount();
    fireEvent.click(row.querySelector(".json-acts button")!);
    expect(send.mock.calls[0]?.[0]).toBe("$.payload");
    expect(send.mock.calls[0]?.[1] === value).toBe(true);
    fireEvent.keyDown(input, { key: "Escape" });
    expect(list.scrollTop).toBe(31);
    expect(list.querySelector('[aria-selected="true"]')?.textContent).toContain('"start"');
  } finally {
    Object.defineProperty(navigator, "clipboard", { value: original, configurable: true });
  }
});
