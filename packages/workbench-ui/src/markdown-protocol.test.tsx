// @vitest-environment happy-dom
import { createI18n } from "@ramulus/i18n";
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "./i18n.tsx";
import { Markdown } from "./markdown.tsx";
import { TabVisibilityContext } from "./shell/context.ts";

const i18n = createI18n("en");

function message(text: string, streaming: boolean, hidden = false) {
  return (
    <I18nProvider i18n={i18n}>
      <TabVisibilityContext.Provider value={hidden}>
        <Markdown text={text} streaming={streaming} renderVisualizations />
      </TabVisibilityContext.Provider>
    </I18nProvider>
  );
}

beforeEach(() => {
  // Expose each supplied stream frame without waiting for the reveal animation.
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === "(prefers-reduced-motion: reduce)",
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("retains task state across streaming and completion without allowing form controls", () => {
  const source = '- [x] Sent\n- [ ] Pending\n- Plain\n\n<input type="checkbox" checked>';
  const view = render(message(source, true));
  for (const streaming of [true, false]) {
    view.rerender(message(source, streaming));
    expect(Array.from(view.container.querySelectorAll(".md-task-mark"), (node) => node.textContent)).toEqual([
      "[x]",
      "[ ]",
    ]);
    expect(view.container.querySelector("input")).toBeNull();
    expect(view.container.querySelectorAll("li")).toHaveLength(3);
  }
});

describe("Codex web citations", () => {
  const citation = "\uE200cite\uE202turn123456view2\uE202turn789view0\uE202turn789view1\uE201";

  it("keeps even a split citation out of the reply and the reopened conversation", () => {
    const intro = "| Platform | Login |\n| --- | --- |\n| Codex | Default |\n\n登录方式。";
    const view = render(message(intro, true));
    const table = view.container.querySelector("table");
    expect(table).not.toBeNull();
    const initial = view.container.textContent;
    expect(initial).toContain("登录方式。");
    for (let end = 1; end <= citation.length; end++) {
      view.rerender(message(intro + citation.slice(0, end), true));
      expect(view.container.textContent).toBe(initial);
    }
    const done = `${intro}${citation}\n\n**Next** [guide](https://example.org/guide)${citation}`;
    view.rerender(message(done, false));
    expect(view.container.querySelector("table")).toBe(table);
    const fresh = render(message(done, false));
    for (const { container } of [view, fresh]) {
      expect(container.textContent).toBe(`${initial}Next guide\n`);
      expect(container.querySelector("a")?.getAttribute("href")).toBe("https://example.org/guide");
    }
  });

  it("preserves literal source examples and keeps ordinary identifiers visible", () => {
    const text = `cite turn3search7 \`${citation}\`\n\n~~~text\n${citation}\n~~~\n\nLast${citation}`;
    const { container } = render(message(text, false));
    expect(container.textContent).toContain("cite turn3search7");
    expect(container.textContent?.split(citation)).toHaveLength(3);
    expect(container.textContent?.trim()).toMatch(/Last$/);
  });
});

describe("streamed Markdown protocol envelopes", () => {
  const first = `<ramulus-env-reminder>\n\n${"B".repeat(80)}`;
  const done = `${first}\n\n</ramulus-env-reminder>\n\nFinal`;

  it.each(["chunked", "character", "resume"])("matches a fresh render after %s delivery", (mode) => {
    const view = render(message(mode === "character" ? "" : first, true));
    if (mode === "character") {
      for (let end = 1; end < done.length; end++) view.rerender(message(done.slice(0, end), true));
    }
    if (mode === "resume") view.rerender(message(first, true, true));
    view.rerender(message(done, true));
    expect(view.container.textContent?.trim()).toBe("Final");
    view.rerender(message(done, false));
    const fresh = render(message(done, false));
    expect(view.container.textContent).toBe(fresh.container.textContent);
    expect(view.container.textContent?.trim()).toBe("Final");
  });

  it("recovers from a replaced prefix and preserves long disclosures and human notes", () => {
    const body = "details ".repeat(40).trim();
    const start = `Intro\r\n\r\n<system-reminder>\r\n\r\n${body}\r\n</system-rem`;
    const end = `${start}inder>\r\n<!-- ramulus:human:start:ops -->\r\n${body}\r\n<!-- ramulus:human:end -->\r\nFinal`;
    const view = render(message(first, true));
    view.rerender(message(start, true));
    view.rerender(message(end, true));
    expect(view.container.querySelector(".rm-envelope-body")?.textContent).toBe(body);
    expect(view.container.querySelector(".rm-envelope-callout-body")?.textContent?.trim()).toBe(body);
    view.rerender(message(end, false));
    expect(view.container.textContent).toBe(render(message(end, false)).container.textContent);
  });

  it("keeps a literal example inside a fence when a real hidden block closes outside it", () => {
    const start = `~~~~text\n${first}`;
    const end = `${start}\n</ramulus-env-reminder>\n~~~~\n\n<INSTRUCTIONS>hidden</INSTRUCTIONS>\nFinal`;
    const view = render(message(start, true));
    view.rerender(message(end, true));
    view.rerender(message(end, false));
    expect(view.container.textContent).toContain("B".repeat(80));
    expect(view.container.textContent).not.toContain("hidden");
    expect(view.container.textContent).toContain("Final");
  });
});
