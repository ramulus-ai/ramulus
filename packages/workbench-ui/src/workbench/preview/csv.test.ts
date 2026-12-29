import { describe, expect, it } from "vitest";
import { csvPageText, editCsv, parseCsvSync } from "./csv.ts";
import { MAX_TABLE_ROWS } from "./table.ts";

describe("delimited preview pages", () => {
  it("keeps quoted empty records distinct from blank lines while editing", () => {
    const sparse = 'a\n""\n\nb';
    const parsed = parseCsvSync(sparse, "one.csv", ",");
    expect(parsed.sheet.rows).toEqual([["a"], [""], ["b"]]);
    expect(editCsv(sparse, parsed, { kind: "cell", row: 2, col: 0, value: "x" })).toBe('a\n""\n\nx');
  });

  it.each([",", ";", "\t"])("indexes complete records across CRLF, blank lines and %j delimiters", (delimiter) => {
    const path = delimiter === "\t" ? "data.tsv" : "data.csv";
    const header = `\ufeffid${delimiter}name\r\n`;
    const first = `${header + `1${delimiter}one\r\n`.repeat(MAX_TABLE_ROWS - 2)}2${delimiter}"boundary\r\ncontinued"\r\n`;
    const tail = `\r\n3${delimiter}"new\r\npage"\r\n4${delimiter}last`;
    const text = first + tail;
    const parsed = parseCsvSync(text, path, delimiter === "\t" ? delimiter : "");
    expect(parsed.index).toEqual({ starts: [0, first.length], headerEnd: header.length, delimiter });
    expect(parsed.sheet.rows).toHaveLength(MAX_TABLE_ROWS);
    expect(parsed.sheet.rows.at(-1)).toEqual(["2", "boundary\r\ncontinued"]);
    expect(parsed.hasQuoteWarning).toBe(false);
    expect(csvPageText(text, parsed.index, 0)).toBe(first);
    const second = parseCsvSync(csvPageText(text, parsed.index, 1), path, parsed.index.delimiter);
    expect(second.sheet.rows).toEqual([
      ["id", "name"],
      ["3", "new\r\npage"],
      ["4", "last"],
    ]);
    expect(second.hasQuoteWarning).toBe(false);
  });

  it("adds pages only for real rows and reports unterminated quotes on the affected page", () => {
    const first = "0,1\n".repeat(MAX_TABLE_ROWS);
    expect(parseCsvSync(first, "p.csv", ",").index.starts).toEqual([0]);
    const text = `${first + "2,3\n".repeat(MAX_TABLE_ROWS - 1)}4,"broken`;
    const parsed = parseCsvSync(text, "p.csv", ",");
    expect(parsed.index.starts).toHaveLength(3);
    expect(parsed.hasQuoteWarning).toBe(false);
    const last = parseCsvSync(csvPageText(text, parsed.index, 2), "p.csv", ",");
    expect(last.sheet.rows).toEqual([
      ["0", "1"],
      ["4", "broken"],
    ]);
    expect(last.hasQuoteWarning).toBe(true);
  });
});
