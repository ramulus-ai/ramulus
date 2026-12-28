import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import DOMPurify from "dompurify";
import { Lexer, type Tokens } from "marked";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n.tsx";
import { lexMarkdownBlocks, Markdown, stabilizeStreamingMarkdownWithMeta } from "../../markdown.tsx";
import { TabVisibilityContext } from "../../shell/context.ts";
import { RichTable } from "./RichTable.tsx";
import { tablePages } from "./table-rows.ts";

afterEach(cleanup);
const header = "| A | B | C | D | E |\n|---|---|---|---|---|\n";
describe("streamed GFM tables", () => {
  it("keeps completed non-math cells mounted and sanitized once across the final commit", () => {
    const i18n = createI18n("en");
    const view = (streaming: boolean) => (
      <TabVisibilityContext.Provider value={true}>
        <I18nProvider i18n={i18n}>
          <Markdown text={"Field | Label\n--- | ---\n`row-identifier` | **label**\n"} streaming={streaming} />
        </I18nProvider>
      </TabVisibilityContext.Provider>
    );
    const { container, rerender } = render(view(true));
    const cell = container.querySelector("td code");
    expect(cell?.textContent).toBe("row-identifier");
    const sanitize = vi.spyOn(DOMPurify, "sanitize");
    try {
      rerender(view(false));
      expect(container.querySelector("td code")).toBe(cell);
      expect(sanitize.mock.calls.some(([raw]) => String(raw).includes("row-identifier"))).toBe(false);
    } finally {
      sanitize.mockRestore();
    }
  });

  it("hydrates only real math, resolves late references and preserves code in a mixed table", async () => {
    const i18n = createI18n("en");
    const table = "A | B | C\n--- | :---: | ---\n`$literal$` | **$a*b$** | [ref][n]\n";
    const final = `${table}\n[n]: https://example.org/path\n`;
    const view = (text: string, streaming: boolean) => (
      <TabVisibilityContext.Provider value={true}>
        <I18nProvider i18n={i18n}>
          <Markdown text={text} streaming={streaming} />
        </I18nProvider>
      </TabVisibilityContext.Provider>
    );
    const streamed = render(view(table, true));
    expect(streamed.container.querySelector("td code")?.textContent).toBe("$literal$");
    streamed.rerender(view(final, false));
    await waitFor(() => expect(streamed.container.querySelectorAll("td strong .math-inline")).toHaveLength(1));
    const fresh = render(view(final, false));
    expect(streamed.container.querySelector("td a")?.getAttribute("href")).toBe("https://example.org/path");
    expect(streamed.container.querySelector("table")?.innerHTML).toBe(
      fresh.container.querySelector("table")?.innerHTML,
    );
  });

  it("updates an unchanged reference cell when a colon moves from the URL into the title", () => {
    const i18n = createI18n("en");
    const view = (definition: string, streaming: boolean) => (
      <TabVisibilityContext.Provider value={true}>
        <I18nProvider i18n={i18n}>
          <Markdown text={`A | B\n--- | ---\n[link][r] | value\n\n[r]: ${definition}`} streaming={streaming} />
        </I18nProvider>
      </TabVisibilityContext.Provider>
    );
    const { container, rerender } = render(view("https://example.org/a:b", true));
    const cell = container.querySelector("td");
    expect(cell?.querySelector("a")?.getAttribute("href")).toBe("https://example.org/a:b");
    rerender(view('https://example.org/a "b:"', false));
    expect(container.querySelector("td")).toBe(cell);
    expect(cell?.querySelector("a")?.getAttribute("href")).toBe("https://example.org/a");
    expect(cell?.querySelector("a")?.getAttribute("title")).toBe("b:");
  });

  it.each([true, false])("updates autolinks in both directions across edits and remounts (references: %s)", (refs) => {
    const i18n = createI18n("en");
    const definition = refs ? "\n[ref]: https://example.org/final\n" : "";
    const view = (open: boolean) => {
      const anchor = open ? '<a href="https://example.org/">' : "";
      const text = `Title | Website\n--- | ---\n${anchor}Label | www.example.org\n${definition}`;
      return (
        <I18nProvider i18n={i18n}>
          <Markdown text={text} />
        </I18nProvider>
      );
    };
    const check = (container: HTMLElement, linked: boolean) => {
      const cell = container.querySelector("tbody td:nth-child(2)");
      expect(cell?.textContent).toBe("www.example.org");
      const link = cell?.querySelector("a");
      if (linked) expect(link?.getAttribute("href")).toBe("http://www.example.org");
      else expect(link).toBeNull();
      return cell;
    };
    const mounted = render(view(true));
    const cell = check(mounted.container, false);
    mounted.rerender(view(false));
    expect(check(mounted.container, true)).toBe(cell);
    mounted.rerender(view(true));
    expect(check(mounted.container, false)).toBe(cell);
    mounted.unmount();

    const linked = render(view(false));
    check(linked.container, true);
    linked.unmount();
    check(render(view(true)).container, false);
  });

  it("refreshes an unchanged table when an earlier block changes the link state inside emphasis", () => {
    const i18n = createI18n("en");
    const view = (before: string) => (
      <I18nProvider i18n={i18n}>
        <Markdown text={`${before}\n\nName | Website\n--- | ---\nLabel | **www.example.net**\n`} />
      </I18nProvider>
    );
    const { container, rerender } = render(view("Before"));
    const cell = container.querySelector("td strong");
    expect(cell?.querySelector("a")?.getAttribute("href")).toBe("http://www.example.net");
    rerender(view('Before <a href="/open">'));
    expect(container.querySelector("td strong")?.textContent).toBe("www.example.net");
    expect(container.querySelector("td strong a")).toBeNull();
    rerender(view("Before"));
    expect(container.querySelector("td strong a")?.getAttribute("href")).toBe("http://www.example.net");
  });

  it("keeps unfinished markup inside the current GFM cell with or without outer pipes", () => {
    const start = "Name | Value\n--- | ---\n";
    const body = "unclosed **bold | plain\n";
    const previous = lexMarkdownBlocks(start + body).blocks[0]!.token as Tokens.Table;
    for (const [suffix, closer] of [
      ["", ""],
      ["next | text", ""],
      ["next | **active", "**"],
      ["`partial | value", ""],
      ["next | **escaped \\| value", "**"],
      ["**paired \\\\| other", ""],
      ["| **paired \\\\| other", ""],
      ["first | last\nnew | ~~partial", "~~"],
    ] as const) {
      const text = start + body + suffix;
      expect(stabilizeStreamingMarkdownWithMeta(text).text).toBe(text + closer);
      expect(stabilizeStreamingMarkdownWithMeta(text, undefined, previous).text).toBe(text + closer);
    }
    for (const text of [
      "Name | Value\n---\n**soft | wrap",
      "Name | Value\n--- | --- | ---\n**soft | wrap",
      `${start}${body}\n**soft | wrap`,
      `${start}${body}# **heading | wrap`,
      `${start}${body}> **quote | wrap`,
      `${start}${body}~~~\n**code | wrap`,
    ]) {
      const fresh = stabilizeStreamingMarkdownWithMeta(text);
      expect(fresh.text).toBe(text + (text.includes("~~~") ? "\n~~~" : "**"));
      expect(stabilizeStreamingMarkdownWithMeta(text, undefined, previous)).toEqual(fresh);
    }
  });

  it("stabilizes 100 rich appends without re-lexing completed body cells or spilling an open delimiter", () => {
    const prefix = { source: "", blocks: [] };
    const scan = { current: null };
    let text = "A | B | C | D | E\n--- | --- | --- | --- | ---\n";
    let previous: Tokens.Table | undefined;
    const inline = vi.spyOn(Lexer.prototype, "inline");
    try {
      for (let i = 0; i < 100; i++) {
        text += `Field \`${i}\` | **open | $a*b$ | [ref][id] | \`type\`\n`;
        const frame = stabilizeStreamingMarkdownWithMeta(text, scan, previous);
        expect(frame.text).toBe(text);
        const table = lexMarkdownBlocks(frame.text, prefix).blocks[0]!.token as Tokens.Table;
        expect(table.rows).toHaveLength(i + 1);
        if (previous) expect(table.rows[0]).toBe(previous.rows[0]);
        previous = table;
      }
      expect(inline.mock.calls.filter(([cell]) => cell.startsWith("Field "))).toHaveLength(100);
    } finally {
      inline.mockRestore();
    }
    expect(previous).toEqual(lexMarkdownBlocks(text).blocks[0]!.token);
  });

  it("queues each completed body cell once for comparisons, autolinks, inline HTML and literal reference punctuation", () => {
    const prefix = { source: "", blocks: [] };
    let text = header;
    let first: Tokens.Table | undefined;
    let latest: ReturnType<typeof lexMarkdownBlocks> | undefined;
    // Marked queues each header and body cell for inline lexing. Row identity
    // alone wouldn't detect parsing a whole table before reconciling its rows.
    const inline = vi.spyOn(Lexer.prototype, "inline");
    try {
      for (let i = 0; i < 100; i++) {
        text += `| **${i}** < 10 | <https://example.org/${i}> | \`Box<T>\` | <em>中文</em> | [n]: ${i} |\n`;
        latest = lexMarkdownBlocks(text, prefix);
        const table = latest.blocks[0]?.token as Tokens.Table;
        first ??= table;
        expect(table.rows[0]).toBe(first.rows[0]);
        expect(table.rows).toHaveLength(i + 1);
      }
      // One header and 100 body rows, with no header work on an append.
      expect(inline).toHaveBeenCalledTimes(101 * 5);
    } finally {
      inline.mockRestore();
    }
    expect(latest).toEqual(lexMarkdownBlocks(text));
    for (const suffix of ["| x < y | <im", "| x < y | <img onerror=alert(1)> |", "\n[n]: https://example.org/"]) {
      const next = text + suffix;
      expect(lexMarkdownBlocks(next, prefix)).toEqual(lexMarkdownBlocks(next));
    }
  });

  it("queues each cell once across 100 appends to a table immediately after a heading", () => {
    const prefix = { source: "", blocks: [] };
    const heading = "## Results\n";
    let text = `${heading}A | B | C | D | E\n--- | --- | --- | --- | ---\n`;
    const inline = vi.spyOn(Lexer.prototype, "inline");
    try {
      for (let i = 0; i < 100; i++) {
        text += `**${i}** | [link][r] | $x$ | 中文 | \`code\`\n`;
        lexMarkdownBlocks(text, prefix);
      }
      // One heading, five header cells and five cells per row.
      expect(inline).toHaveBeenCalledTimes(1 + 5 + 100 * 5);
    } finally {
      inline.mockRestore();
    }
    for (const next of [text, `${heading}\n${header}`, text.replace("Results", "Revised"), `${text}\n[r]: /resolved`]) {
      expect(lexMarkdownBlocks(next, { ...prefix })).toEqual(lexMarkdownBlocks(next));
    }
  });

  it("reuses the header, partial row cells and the last complete table when the stream ends", () => {
    const prefix = { source: "", blocks: [] };
    const initial = lexMarkdownBlocks(header, prefix).blocks[0]!.token as Tokens.Table;
    const partial = `${header}field | **value** | \`code\` | 中文 | par`;
    const done = `${partial}tial\n`;
    const fresh = lexMarkdownBlocks(done);
    const inline = vi.spyOn(Lexer.prototype, "inline");
    try {
      const first = lexMarkdownBlocks(partial, prefix).blocks[0]!.token as Tokens.Table;
      const last = lexMarkdownBlocks(done, prefix).blocks[0]!.token as Tokens.Table;
      const settled = lexMarkdownBlocks(done, prefix, false, false);
      expect(inline.mock.calls.map(([cell]) => cell)).toEqual([
        "field",
        "**value**",
        "`code`",
        "中文",
        "par",
        "partial",
      ]);
      expect(initial.header).toBe(first.header);
      expect(last.rows[0]?.[1]?.tokens).toBe(first.rows[0]?.[1]?.tokens);
      expect(settled.blocks[0]!.token).toBe(last);
      expect(settled).toEqual(fresh);
    } finally {
      inline.mockRestore();
    }
  });

  it("checks corrections, column boundaries and link state before reusing a streamed cell", () => {
    const prefix = { source: "", blocks: [] };
    for (const text of [
      `${header}first | *value* | [name][n] | $a$ | next`,
      `${header}first | *other* | [name][n] | $a$ | next\n`,
      `${header}first \\| *other* | [name][n] | $a$ | next\n`,
      `${header}first | <a href='/x'> | https://example.org | $a$ | next\n`,
      `${header}first | plain | https://example.org | $a$ | next\n`,
      `${header}first | plain | [name][n] | $a$ | next\n\n[n]: /resolved\n`,
    ]) {
      expect(lexMarkdownBlocks(text, prefix)).toEqual(lexMarkdownBlocks(text));
    }
  });

  it("matches fresh parsing at packet boundaries, including cell rewrites and GFM block endings", () => {
    for (const suffix of [
      "a | 中文**粗体** | $x+y$ | a\\|b | `pipe\\|code`\n a | b\n   \n# next",
      "| <code> | www.example.org | </code> | <a href='/a'> | </a> |\n",
      "f | [link][id] | emphasis *a* |  | last | extra\n\n[id]: /target",
      "  \t\n\n> quote\n",
      "a | b | c\n~~~js\nconst a = 1;\n~~~",
    ]) {
      const prefix = { source: "", blocks: [] };
      for (let i = 0; i <= suffix.length; i++) {
        const text = header + suffix.slice(0, i);
        const fresh = lexMarkdownBlocks(text);
        expect(lexMarkdownBlocks(text, prefix), text).toEqual(fresh);
        expect(lexMarkdownBlocks(text, { ...prefix }, false, false), text).toEqual(fresh);
      }
    }
  });

  it("does not lose link state across a row or a block when a raw anchor stays open", () => {
    for (const start of [
      `${header}| <A href="/path"> | 1 | 2 | 3 | 4 |\n`,
      `before <a href="/path">\n\n${header}| 0 | 1 | 2 | 3 | 4 |\n`,
    ]) {
      const prefix = { source: "", blocks: [] };
      lexMarkdownBlocks(start, prefix);
      const src = `${start}| www.example.org | </a> | www.example.org | 3 | 4 |\n`;
      expect(lexMarkdownBlocks(src, prefix)).toEqual(lexMarkdownBlocks(src));
    }
  });

  it("keeps the streamed table sanitized and matches a one-shot render after a partial tag and a late definition", () => {
    const i18n = createI18n("en");
    const copy = vi.fn();
    // Hidden tabs consume each supplied stream frame immediately.
    const view = (text: string, streaming: boolean) => (
      <TabVisibilityContext.Provider value={true}>
        <I18nProvider i18n={i18n}>
          <Markdown text={text} streaming={streaming} onCopy={copy} />
        </I18nProvider>
      </TabVisibilityContext.Provider>
    );
    const start = `${header}| 3 < 7 | **bold** | \`x<y\` | [safe][ref] | <em>中</em> |\n`;
    const { container, rerender } = render(view(start, true));
    const first = container.querySelector("td");
    expect(first?.textContent).toBe("3 < 7");
    const partial = `${start}| <img onerror=alert(1)`;
    rerender(view(partial, true));
    const table = `${partial}> | [bad](javascript:evil) | a | b | c |\n`;
    rerender(view(table, true));
    expect(container.querySelector("td")).toBe(first);
    expect(container.querySelector("[onerror], [href^=javascript]")).toBeNull();
    fireEvent.click(container.querySelector(".rich-table-head button")!);
    expect(copy).toHaveBeenCalledWith(table.trim());
    const final = `${table}\n[ref]: https://example.org/\n`;
    rerender(view(final, false));
    const fresh = render(view(final, false));
    expect(container.querySelector("td a")?.textContent).toBe("safe");
    expect(container.querySelector("[onerror], [href^=javascript]")).toBeNull();
    expect(container.querySelector("table")?.innerHTML).toBe(fresh.container.querySelector("table")?.innerHTML);
  });

  it("retains closed rows during 100 appends and validates corrections and completion against a fresh lexer", () => {
    const prefix = { source: "", blocks: [] };
    let text = header;
    let prior: Tokens.Table | undefined;
    for (let i = 0; i < 100; i++) {
      text += `| **${i}** | [x][ref] | $x$ | 中文 | \`code\` |\n`;
      const next = lexMarkdownBlocks(text, prefix).blocks[0]?.token as Tokens.Table;
      if (prior && i > 1) expect(next.rows[i - 2]).toBe(prior.rows[i - 2]);
      expect(next.rows.length).toBe(i + 1);
      prior = next;
    }
    for (const src of [
      text,
      `${text}| **part`,
      `${text}| **part** |`,
      text.replace("---", ":---:"),
      `${text}\n[ref]: /a`,
      `${text}\n[ref]: /b`,
      `${text}\n\nOther`,
    ]) {
      expect(lexMarkdownBlocks(src, prefix)).toEqual(lexMarkdownBlocks(src));
    }
    expect(lexMarkdownBlocks(text, prefix, false, false)).toEqual(lexMarkdownBlocks(text));
  });

  it("retains completed GFM rows without outer pipes and stops at block boundaries", () => {
    const prefix = { source: "", blocks: [] };
    const start = "Name | Value\n--- | ---\n**first** | 1\n";
    const first = lexMarkdownBlocks(start, prefix).blocks[0]?.token as Tokens.Table;
    const text = `${start}second | 2\n`;
    const next = lexMarkdownBlocks(text, prefix);
    const table = next.blocks[0]?.token as Tokens.Table;
    expect(table.rows[0]).toBe(first.rows[0]);
    expect(next).toEqual(lexMarkdownBlocks(text));
    for (const suffix of ["# Heading\n", "\nthird | 3\n", "> quote\n", "partial", "unclosed | **bold"]) {
      lexMarkdownBlocks(text, prefix);
      expect(lexMarkdownBlocks(text + suffix, prefix)).toEqual(lexMarkdownBlocks(text + suffix));
    }
  });

  it("keeps the last completed row when a partial line starts with whitespace", () => {
    const prefix = { source: "", blocks: [] };
    const start = "Name | Value\n--- | ---\nfirst | 1\nsecond | 2 < 3\n";
    const first = lexMarkdownBlocks(start, prefix).blocks[0]?.token as Tokens.Table;
    for (const suffix of [" ", "   ", "   third", "   third | 3\n"]) {
      const text = start + suffix;
      const next = lexMarkdownBlocks(text, prefix);
      const table = next.blocks[0]!.token as Tokens.Table;
      expect(table.rows[1]).toBe(first.rows[1]);
      expect(next).toEqual(lexMarkdownBlocks(text));
    }
    for (const suffix of ["\t", "\t\n", "   \nnext block"]) {
      const text = start + suffix;
      expect(lexMarkdownBlocks(text, prefix)).toEqual(lexMarkdownBlocks(text));
    }
  });

  it("shares only closed pages across appends, partial row edits and corrections", () => {
    const prefix = { source: "", blocks: [] };
    const parse = (text: string) => {
      const token = lexMarkdownBlocks(text, prefix).blocks[0]!.token as Tokens.Table;
      const pages = tablePages(token.rows);
      expect(pages.flat()).toEqual(token.rows);
      return pages;
    };
    const start = header + Array.from({ length: 255 }, (_, i) => `| 第 ${i} 行 | b | c | d | e |\n`).join("");
    const partial = parse(`${start}| 255 | unfin`);
    const sealed = `${start}| 255 | finished | c | d | e |\n`;
    const complete = parse(sealed);
    expect(complete[0]).toBe(partial[0]);
    expect(complete[1]).not.toBe(partial[1]);
    expect(complete[1]?.at(-1)?.[1]?.text).toBe("finished");
    const appended = parse(`${sealed}| 256 | b | c | d | e |\n`);
    expect(appended[0]).toBe(complete[0]);
    expect(appended[1]).toBe(complete[1]);
    expect(appended[2]).toHaveLength(1);
    const corrected = parse(sealed.replace("第 67 行", "更正行"));
    expect(corrected[0]).not.toBe(complete[0]);
    expect(corrected[0]?.[67]?.[0]?.text).toBe("更正行");
    expect(complete[0]?.[67]?.[0]?.text).toBe("第 67 行");
    expect(corrected).toHaveLength(2);
  });

  it("retains table rows across page boundaries and refreshes a corrected middle cell, alignment and renderer", () => {
    const i18n = createI18n("en");
    const cell = vi.fn((text: string) => text);
    const prefix = { source: "", blocks: [] };
    const view = (text: string, renderCellHtml: (text: string) => string = cell) => (
      <I18nProvider i18n={i18n}>
        <RichTable
          token={lexMarkdownBlocks(text, prefix).blocks[0]?.token as Tokens.Table}
          renderCellHtml={renderCellHtml}
        />
      </I18nProvider>
    );
    let text = header + Array.from({ length: 128 }, (_, i) => `| ${i} | b | c | **d** | \`e\` |\n`).join("");
    const { container, rerender } = render(view(text));
    const table = container.querySelector("table")!;
    const rows = () => table.querySelectorAll("tbody tr");
    const original = rows();
    const target = original[21]!.querySelectorAll("td")[2]!;
    cell.mockClear();
    text += "| 128 | b | c | d | [site][s] |\n";
    rerender(view(text));
    expect(cell).toHaveBeenCalledTimes(5);
    expect(table.querySelectorAll("tbody")).toHaveLength(1);
    expect(rows()).toHaveLength(129);
    cell.mockClear();
    text += "\n[s]: https://example.org/\n";
    rerender(view(text));
    expect(cell.mock.calls.map(([raw]) => raw)).toEqual(["[site][s]"]);
    cell.mockClear();
    text = text.replace("21 | b | c", "21 | b | updated");
    rerender(view(text));
    expect(cell).toHaveBeenCalledTimes(1);
    expect(target.textContent).toBe("updated");
    text = text.replace("---|---|---|", "---|---|---:|");
    rerender(view(text));
    expect(target.style.textAlign).toBe("right");
    rerender(view(text, (raw) => raw.toUpperCase()));
    expect(target.textContent).toBe("UPDATED");
    const updated = rows();
    for (const [index, row] of original.entries()) expect(updated[index]).toBe(row);
    rerender(view(`${header}| first | b | c | d | e |\n`));
    expect(rows()).toHaveLength(1);
    expect(rows()[0]?.firstElementChild?.textContent).toBe("first");
  });
  it("updates just the changed cell and copies the current source and TSV", () => {
    const i18n = createI18n("en");
    const cell = vi.fn((raw: string) => raw);
    const copy = vi.fn();
    const view = (body: string) => (
      <I18nProvider i18n={i18n}>
        <RichTable
          token={lexMarkdownBlocks(header + body).blocks[0]?.token as Tokens.Table}
          renderCellHtml={cell}
          onCopy={copy}
        />
      </I18nProvider>
    );
    const { container, rerender } = render(view("| x | x | x | x | y |"));
    const first = container.querySelector("td");
    cell.mockClear();
    const row = "| x | x | x | x | changed |";
    rerender(view(row));
    expect(cell).toHaveBeenCalledTimes(1);
    expect(container.querySelector("td")).toBe(first);
    const buttons = container.querySelectorAll("button");
    fireEvent.click(buttons[0]!);
    fireEvent.click(buttons[1]!);
    expect(copy.mock.calls).toEqual([[header + row], ["A\tB\tC\tD\tE\nx\tx\tx\tx\tchanged"]]);
  });
  it("resolves reference definitions and still sanitizes unsafe cells", () => {
    const { container } = render(
      <I18nProvider i18n={createI18n("en")}>
        <Markdown
          text={
            header +
            "| [safe][ref] | [bad](javascript:evil) | <img onerror=alert(1)> | b | c |\n\n[ref]: https://example.com/"
          }
        />
      </I18nProvider>,
    );
    expect(container.querySelector("td a")?.textContent).toBe("safe");
    expect(container.querySelector("[onerror], [href^=javascript]")).toBeNull();
  });
});
