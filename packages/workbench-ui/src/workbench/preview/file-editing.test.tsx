// @vitest-environment happy-dom
import { EditorView } from "@codemirror/view";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n.tsx";
import type { ShellApi } from "../../shell/api.ts";
import { ShellContext } from "../../shell/context.ts";
import { editCsv, parseCsvSync } from "./csv.ts";
import { formatParsedJson, validateJson } from "./json-model.ts";
import SourcePreview from "./SourcePreview.tsx";
import { CsvPreview } from "./TablePreview.tsx";
import { MAX_TABLE_ROWS } from "./table.ts";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("CSV source integrity", () => {
  it.each([",", "\t"])("counts complete records with %j and keeps skipped lines", (delimiter) => {
    const tsv = delimiter === "\t";
    const name = tsv ? "orders.tsv" : "orders.csv";
    const head = `id${delimiter}value\n\n\n`;
    const source = head + `1${delimiter}a\n`.repeat(MAX_TABLE_ROWS - 1);
    const parsed = parseCsvSync(source, name, delimiter);
    expect(parsed.sheet.rows).toHaveLength(MAX_TABLE_ROWS);
    expect(parsed.sheet.limited).toBe(false);
    const edit = { kind: "cell", row: 1, col: 1, value: "EDIT" } as const;
    expect(editCsv(source, parsed, edit)).toBe(source.replace("a\n", "EDIT\n"));
    for (const tail of [`END${delimiter}LAST`, `"multi\nline"${delimiter}LAST\n`]) {
      const large = source + tail;
      const preview = parseCsvSync(large, name, delimiter);
      expect(preview.index.starts).toEqual([0, source.length]);
      expect(editCsv(large, preview, edit)).toBe(large);
      expect(editCsv(large, preview, { kind: "delete", row: 2 })).toBe(large);
    }
  });

  it("preserves BOM, quoting, multiline fields, empty records and the final line ending", () => {
    const head = "\uFEFFid;memo;value\r\n\r\n";
    const row = '"1";"hello ""world"";\r\nnext";x';
    const tail = '\r\n\r\n"2";y;z';
    const text = head + row + tail;
    const parsed = parseCsvSync(text, "data.csv", "");
    expect(parsed.index.delimiter).toBe(";");
    expect(editCsv(text, parsed, { kind: "cell", row: 1, col: 2, value: "a;b" })).toBe(
      `${head + row.slice(0, -1)}"a;b"${tail}`,
    );
    expect(editCsv(text, parsed, { kind: "delete", row: 1 })).toBe(head + tail.slice(2));
    expect(editCsv(text, parsed, { kind: "add" })).toBe(`${text}\r\n;;`);
    expect(editCsv(text, parsed, { kind: "cell", row: 2, col: 0, value: "changed" })).toBe(
      text.replace('"2"', "changed"),
    );
  });

  it("leaves invalid quotes and over-wide records read only", () => {
    for (const text of ['a,b\n1,"unclosed', `a,b\n${"x,".repeat(128)}x`]) {
      const parsed = parseCsvSync(text, "a.csv", "");
      expect(editCsv(text, parsed, { kind: "cell", row: 1, col: 1, value: "new" })).toBe(text);
    }
  });

  it("disables edits while another version is parsing and on a partial preview", async () => {
    const finish: Array<() => void> = [];
    class Worker {
      onmessage?: (event: { data: unknown }) => void;
      postMessage({ id, text }: { id: number; text: string }) {
        finish.push(() =>
          this.onmessage?.({ data: { id, ok: true, op: "parseCsv", result: parseCsvSync(text, "large.csv", "") } }),
        );
      }
      terminate() {}
    }
    vi.stubGlobal("Worker", Worker);
    const change = vi.fn();
    const shell = { overlays: { menu: vi.fn() } } as unknown as ShellApi;
    const renderSheet = (text: string) => (
      <I18nProvider i18n={createI18n("en")}>
        <ShellContext.Provider value={shell}>
          <CsvPreview editable onChange={change} text={text} path="large.csv" />
        </ShellContext.Provider>
      </I18nProvider>
    );
    const source = `id,value\n\n${"1,abcdefg\n".repeat(8000)}`;
    const { container, rerender } = render(renderSheet(source));
    await act(async () => finish.shift()!());
    const select = () => fireEvent.click(container.querySelector(".preview-cell-btn")!);
    select();
    expect(container.querySelector(".preview-cell-input")).toBeTruthy();
    rerender(renderSheet(source + "2,more\n".repeat(2001)));
    expect(container.querySelector(".preview-cell-input")).toBeNull();
    await act(async () => finish.shift()!());
    select();
    expect(container.querySelector(".preview-cell-input")).toBeNull();
    expect(container.querySelector(".preview-page-number")?.getAttribute("max")).toBe("2");
    expect(change).not.toHaveBeenCalled();
  });
});

it("changes only whitespace in validated JSON, even with lossy JS representations", () => {
  const input = '{"id":9007199254740993,"n":1e400,"n":-0,"v":"a, \\"{}\\"\\u003a","a":[{},[],null]}';
  const formatted = formatParsedJson(validateJson(input))!;
  expect(formatted).toContain('"id": 9007199254740993');
  expect(formatted).toContain('"n": 1e400,\n  "n": -0');
  expect(formatParsedJson(validateJson(formatted), true)).toBe(`${input}\n`);
  expect(formatParsedJson(validateJson('{\r\n "a": true\r\n}'))).toBe('{\r\n  "a": true\r\n}\r\n');
});

describe("source editor line endings", () => {
  it.each(["\r\n", "\r", "\n", "mixed"])("does not dirty untouched text on blur or unmount (%j)", (line) => {
    const text = line === "mixed" ? "one\r\ntwo\nthree\r" : ["one", "two", ""].join(line);
    const onChange = vi.fn();
    const { container, unmount } = render(
      <I18nProvider i18n={createI18n("en")}>
        <SourcePreview path="e.txt" text={text} editable onChange={onChange} />
      </I18nProvider>,
    );
    fireEvent.focusOut(container.querySelector(".cm-content")!);
    unmount();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("preserves CRLF on typing, flushes pending edits once and follows external reloads", async () => {
    const onChange = vi.fn();
    const renderEditor = (text: string, syncSeq: number) => (
      <I18nProvider i18n={createI18n("en")}>
        <SourcePreview path="e.txt" text={text} editable onChange={onChange} syncSeq={syncSeq} />
      </I18nProvider>
    );
    const text = `one\r\ntwo\r\n${"x".repeat(2100)}`;
    const { container, rerender, unmount } = render(renderEditor(text, 1));
    const editor = container.querySelector<HTMLElement>(".cm-content")!;
    const view = EditorView.findFromDOM(editor)!;
    act(() => view.dispatch({ changes: { from: 0, insert: "!" } }));
    expect(onChange).toHaveBeenLastCalledWith(`!${text}`);
    act(() => view.dispatch({ changes: { from: 0, insert: "?\n" } }));
    fireEvent.focusOut(editor);
    expect(onChange).toHaveBeenLastCalledWith(`?\r\n!${text}`);
    rerender(renderEditor("a\nb\n", 2));
    await waitFor(() => expect(view.state.doc.toString()).toBe("a\nb\n"));
    act(() => view.dispatch({ changes: { from: 0, insert: "!" } }));
    expect(onChange).toHaveBeenLastCalledWith("!a\nb\n");
    unmount();
    expect(onChange).toHaveBeenCalledTimes(3);
  });
});
