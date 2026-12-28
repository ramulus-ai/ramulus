import { describe, expect, it, vi } from "vitest";
import { JSON_TEXT_CHUNK, jsonKeySource } from "./json-keys.ts";
import { jsonNodeClipboardText, jsonNodeText } from "./json-model.ts";
import {
  browseJson,
  collapsedSummary,
  indexJsonPage,
  indexJsonSearch,
  MAX_FLAT_ROWS,
  SEARCH_PAGE_SIZE,
  searchJson,
} from "./json-tree.ts";
import { JSON_INLINE_LENGTH, jsonStringExcerpt, jsonStringPage } from "./json-tree-text.ts";

const signal = new AbortController().signal;
const pause = async () => {};

async function browse(root: unknown, depth: number, overrides: Map<string, boolean>, text?: string) {
  const initial = browseJson(root, depth, overrides, jsonKeySource(root, text));
  return (await initial.finish?.(signal, pause)) ?? initial;
}

describe("JSON preview search", () => {
  it.each([
    ["value", "z", "!"],
    ["value", "z", ""],
    ["value", "missing", "!"],
    ["value", "missing", ""],
    ["key", "z", "!"],
    ["key", "z", ""],
    ["key", "missing", "!"],
    ["key", "missing", ""],
    ["key and value", "z", ""],
    ["key and value", "missing", ""],
  ])("charges each %s at a fixed clock when searching for %s with suffix '%s'", async (field, query, suffix) => {
    const token = `${"A".repeat(JSON_TEXT_CHUNK - 1)}Z${suffix}`;
    const values = Array<string>(256).fill(token);
    const split = field === "key" ? token.length : JSON_TEXT_CHUNK / 2;
    const data =
      field === "value"
        ? values
        : Object.fromEntries(
            values.map((s, i) => [`${String(i).padStart(3, "0")}${s.slice(3, split)}`, s.slice(split)]),
          );
    let reads = 0;
    const root = new Proxy(data, {
      get(target, name, receiver) {
        if (name !== "length") reads++;
        return Reflect.get(target, name, receiver);
      },
    });
    const source = jsonKeySource(root, JSON.stringify(data));
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    try {
      // Warm the source directory and long key segments before timing the matcher.
      if (field !== "value") await searchJson(root, "z", signal, pause, source);
      reads = 0;
      const old = new AbortController();
      const stop = vi.fn(async () => old.abort());
      expect(await searchJson(root, query, old.signal, stop, source)).toBeUndefined();
      expect(stop).toHaveBeenCalledOnce();
      expect(reads).toBe((128 * 1024) / JSON_TEXT_CHUNK);
      expect((await searchJson(root, query, signal, pause, source))?.count).toBe(query === "z" ? values.length : 0);
    } finally {
      now.mockRestore();
    }
  });

  it("skips impossible queries and shares bounded prefix blocks across fallback matches", async () => {
    const sizes: number[] = [];
    vi.stubGlobal(
      "Uint32Array",
      new Proxy(Uint32Array, {
        construct(target, args) {
          sizes.push(args[0]);
          return Reflect.construct(target, args);
        },
      }),
    );
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    try {
      const text = "A".repeat(JSON_TEXT_CHUNK + 1);
      const source = jsonKeySource(text, JSON.stringify(text));
      const wait = vi.fn(pause);
      const miss = await searchJson(text, "a".repeat(4 * 1024 * 1024), signal, wait, source);
      expect(miss?.count).toBe(0);
      expect(wait).not.toHaveBeenCalled();
      expect(sizes).toEqual([]);
      expect(await miss?.readPage(0, signal)).toBe(miss?.page);
      expect(await miss?.readPage(1, signal)).toBeUndefined();
      expect(await miss?.readPage(0, AbortSignal.abort())).toBeUndefined();

      const query = `${"a".repeat(2 * JSON_TEXT_CHUNK + 7)}b`;
      const rows = Array<string>(8).fill(`A${query}`);
      const found = await searchJson(rows, query, signal, pause);
      expect(found?.count).toBe(rows.length);
      expect(sizes).toEqual([JSON_TEXT_CHUNK, JSON_TEXT_CHUNK, JSON_TEXT_CHUNK]);
    } finally {
      now.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("maps folded hits to decoded UTF-16 offsets across chunks, expansions and resumed pages", async () => {
    const prefix = "İ".repeat(JSON_TEXT_CHUNK - 1);
    const value = `${prefix}𐐀END\n"tail`;
    const root = [...Array<string>(SEARCH_PAGE_SIZE).fill("end"), value];
    const search = await searchJson(root, "end", signal, pause);
    const row = (await search?.readPage(1, signal))?.rows.at(-1);
    expect(row?.valueMatch).toEqual({ start: prefix.length + 2, end: prefix.length + 5 });
    expect(jsonStringExcerpt(value, row?.valueMatch)).toBe(JSON.stringify('…END\n"tail'));
    expect(jsonNodeClipboardText(row?.value)).toBe(value);
    const queries = [
      ["\u0307𐐨", prefix.length - 1, prefix.length + 2],
      ["𐐨end", prefix.length, prefix.length + 5],
      ["\udc28", prefix.length + 1, prefix.length + 2],
      [`${prefix.toLowerCase()}𐐨e`, 0, prefix.length + 3],
    ] as const;
    for (const [query, start, end] of queries) {
      const hit = (await searchJson(value, query, signal, pause))?.page.rows[0];
      expect(hit?.valueMatch).toEqual({ start, end });
      expect(jsonStringPage(value, hit?.valueMatch).hit).toBeTruthy();
      const parts = [1, 2].map((n) => jsonStringPage(value, hit?.valueMatch, n));
      expect(parts.map((p) => p.before + p.hit + p.after).join("")).toBe(value);
      expect(parts[1]?.hit.startsWith("𐐀")).toBe(true);
    }
    const key = await searchJson({ end: value }, "end", signal, pause);
    expect(key?.count).toBe(1);
    expect(key?.page.rows.at(-1)?.valueMatch).toBeUndefined();
  });

  it("bounds quoting before escaping, even after cancelling a near-limit hit", async () => {
    const value = `${"x".repeat(2_000_000)}END${"\u0000".repeat(3000)}`;
    const source = jsonKeySource(value, JSON.stringify(value));
    const stop = new AbortController();
    expect(await searchJson(value, "end", stop.signal, async () => stop.abort(), source)).toBeUndefined();
    const row = (await searchJson(value, "end", signal, pause, source))?.page.rows[0];
    expect(row?.valueMatch).toEqual({ start: 2_000_000, end: 2_000_003 });
    const quote = vi.spyOn(JSON, "stringify");
    try {
      const prefix = jsonStringExcerpt(value);
      const snippet = jsonStringExcerpt(value, row?.valueMatch);
      const lengths = quote.mock.calls.map(([s]) => String(s).length);
      expect(lengths).toEqual([JSON_INLINE_LENGTH + 1, JSON_INLINE_LENGTH + 2]);
      expect(prefix).toBe(`"${"x".repeat(JSON_INLINE_LENGTH)}…"`);
      expect(snippet.startsWith('"…END\\u0000')).toBe(true);
      expect(jsonStringExcerpt(`${"a".repeat(JSON_INLINE_LENGTH - 1)}𐐀`)).toBe(
        `"${"a".repeat(JSON_INLINE_LENGTH - 1)}…"`,
      );
    } finally {
      quote.mockRestore();
    }
  });

  it("interrupts a single near-limit value and a resumed page even when the clock does not advance", async () => {
    const value = `${"İ".repeat(1_030_000)}END`;
    const root = [...Array<string>(SEARCH_PAGE_SIZE + 1).fill("end"), value];
    const source = jsonKeySource(root, JSON.stringify(root));
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    try {
      const old = new AbortController();
      const stop = vi.fn(async () => old.abort());
      expect(await searchJson(root, "missing", old.signal, stop, source)).toBeUndefined();
      expect(stop).toHaveBeenCalledOnce();

      const page = new AbortController();
      let cancelPage = false;
      const found = await searchJson(
        root,
        "end",
        signal,
        async () => {
          if (cancelPage) page.abort();
        },
        source,
      );
      expect(found?.count).toBe(SEARCH_PAGE_SIZE + 2);
      cancelPage = true;
      expect(await found?.readPage(1, page.signal)).toBeUndefined();
      expect(page.signal.aborted).toBe(true);
      cancelPage = false;
      const last = await found?.readPage(1, signal);
      expect(last?.rows.at(-1)?.value).toBe(value);
      expect(last?.rows.at(-1)?.path).toBe(`$[${SEARCH_PAGE_SIZE + 1}]`);
    } finally {
      now.mockRestore();
    }
  });

  it("stops partway through a near-limit escaped name and can cancel matching the cached key", async () => {
    const fields = Array.from({ length: 600 }, (_, i) => `"field${i}":0`);
    const text = `{"${"\\u0041".repeat(345_000)}Tail":{"leaf":1},${fields.join(",")}}`;
    const value = JSON.parse(text);
    const source = jsonKeySource(value, text);
    const old = new AbortController();
    const parse = vi.spyOn(JSON, "parse");
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    try {
      const cancelled = await searchJson(
        value,
        "absent",
        old.signal,
        async () => {
          // Ignore yields in the token scan. Stop while decoding the name of
          // the nested object, before the directory or a result can be published.
          if (parse.mock.calls.length) old.abort();
        },
        source,
      );
      expect(cancelled).toBeUndefined();
      expect(old.signal.aborted).toBe(true);
      const decodedBeforeStop = parse.mock.calls.length;
      expect(decodedBeforeStop).toBeGreaterThan(0);
      const found = await searchJson(value, "tail", signal, pause, source);
      expect(found?.count).toBe(1);
      expect(found?.visited).toBe(603);
      expect(found?.page.rows.at(-1)?.path).toBe(`$.${"A".repeat(345_000)}Tail`);
      expect(parse.mock.calls.length).toBeGreaterThan(decodedBeforeStop);
      expect(parse.mock.calls.every(([part]) => part.length <= JSON_TEXT_CHUNK + 7)).toBe(true);

      parse.mockClear();
      const warmed = new AbortController();
      const stop = vi.fn(async () => warmed.abort());
      expect(await searchJson(value, "absent", warmed.signal, stop, source)).toBeUndefined();
      expect(stop).toHaveBeenCalledOnce();
      expect(parse).not.toHaveBeenCalled();
      expect((await searchJson(value, "absent", signal, pause, source))?.count).toBe(0);
    } finally {
      now.mockRestore();
      parse.mockRestore();
    }
  });

  it("distinguishes long sibling path prefixes and keeps their quoted spelling canonical", async () => {
    const name = "a".repeat(JSON_TEXT_CHUNK + 1);
    const root = { [name]: 1, [`${name}b`]: [true], [`${name}.b`]: 3 };
    const view = await browse(root, 2, new Map(), JSON.stringify(root));
    const paths = ["$", `$.${name}`, `$.${name}b`, `$.${name}b[0]`, `$["${name}.b"]`];
    for (const [index, path] of paths.entries()) {
      expect(view.at(index)?.path).toBe(path);
      expect(view.indexOfPath(path)).toBe(index);
    }
    expect(view.indexOfPath(`$.${name}.b`)).toBeUndefined();
    expect(view.indexOfPath(`$["${name}b"]`)).toBeUndefined();
    expect(view.indexOfPath(`$.${name}bb`)).toBeUndefined();
  });

  it("matches whole-string Unicode lowercasing and UTF-16 substring semantics across blocks", async () => {
    const pad = "a".repeat(JSON_TEXT_CHUNK - 1);
    const marks = "\u0301".repeat(2 * JSON_TEXT_CHUNK);
    const examples: [string, string[]][] = [
      [`${pad}𐐀B`, ["a𐐨b", "𐐀", "\udc28b", "a\ud801"]],
      [`${pad}\ud800A\udc00`, ["a\ud800a\udc00", "aaa\udc00"]],
      [`${pad}İİ`, ["ai\u0307i\u0307", "aii"]],
      ["İ".repeat(JSON_TEXT_CHUNK + 1), ["i\u0307".repeat(JSON_TEXT_CHUNK + 1)]],
      [`${pad}Σ${marks}B`, ["aσ", "aς"]],
      [`${pad}Σ${marks}!`, ["aσ", "aς"]],
      [`𐐀${marks}Σ!`, ["σ!", "ς!"]],
      [`!${marks}Σ!`, ["σ!", "ς!"]],
      [`${pad}ABABABAC`, ["ababac", "aababab", "abababae"]],
      [`${pad}${pad}X${pad}${pad}B`, [`${pad}aab`, `${pad}aac`, `${pad}${pad}x`]],
    ];
    for (const [value, queries] of examples) {
      for (const query of queries) {
        const found = await searchJson(value, query, signal, pause);
        expect(found?.count).toBe(Number(value.toLowerCase().includes(query)));
      }
    }
  });

  it("keeps decoded duplicates, exact paths, folding and copy across split escapes and surrogate pairs", async () => {
    const pad = "a".repeat(JSON_TEXT_CHUNK - 1);
    const raw = String.raw`${pad}\ud801\udc00\u0130\"\\\n${pad}\ud800`;
    const key: string = JSON.parse(`"${raw}"`);
    const path = `$[${JSON.stringify(key)}]`;
    const fields = Array.from({ length: 2000 }, (_, i) => `"item_${i}":null`);
    const text = `{"5":5,"${raw}":0,${fields.join(",")},"2":2,${JSON.stringify(key)}:{"leaf":"hit"}}`;
    const root = JSON.parse(text);
    const source = jsonKeySource(root, text);
    const found = await searchJson(root, "a𐐨i\u0307", signal, pause, source);
    expect(found?.count).toBe(1);
    expect(found?.page.rows.at(-1)?.path).toBe(path);
    expect(found?.page.rows.at(-1)?.value).toEqual({ leaf: "hit" });
    const page = (await searchJson(root, "hit", signal, pause, source))!.page;
    const folded = indexJsonSearch(page, new Set([path]));
    expect(folded.rows.length).toBe(2);
    const revealed = indexJsonSearch(page, folded.reveal(page.matchIndices[0]!));
    expect(revealed.rows.at(2)?.parentPath).toBe(path);
    expect(revealed.rows.indexOfPath(`${path}.leaf`)).toBe(2);
    const initial = browseJson(root, 2, new Map(), source);
    const view = (await initial.finish?.(signal, pause)) ?? initial;
    expect(view.indexOfPath(path)).toBe(3);
    expect(view.at(3)?.label).toBe(key);
    expect(view.indexOfPath(`${path}.leaf`)).toBe(4);
    expect(view.at(0)?.childCount).toBe(fields.length + 3);
    expect(jsonNodeClipboardText(root)).toBe(JSON.stringify(root, null, 2));
  });

  it("opens only the folded ancestors of the next hit across a search page boundary", async () => {
    const signal = new AbortController().signal;
    const root = { a: { b: Array(SEARCH_PAGE_SIZE + 1).fill("hit") }, c: { d: "hit" } };
    const search = await searchJson(root, "hit", signal);
    const page = (await search?.readPage(1, signal))!;
    const collapsed = new Set(["$.a", "$.a.b", "$.c"]);
    const folded = indexJsonSearch(page, collapsed);
    expect(folded.rows.length).toBe(3);
    expect(folded.rows.at(1)?.expanded).toBe(false);
    expect(folded.rows.indexOfPath("$.c")).toBe(2);
    expect(folded.rows.indexOfPath("$.a.b")).toBeUndefined();
    const first = page.matchIndices[0]!;
    expect(folded.visibleIndex(first)).toBeUndefined();
    const revealed = indexJsonSearch(page, folded.reveal(first));
    expect(revealed.rows.at(revealed.visibleIndex(first)!)?.path).toBe(`$.a.b[${SEARCH_PAGE_SIZE}]`);
    expect(revealed.rows.at(4)?.expanded).toBe(false);
    expect(folded.rows.itemKey(2)).toBe(revealed.rows.itemKey(4));
    expect(search?.count).toBe(SEARCH_PAGE_SIZE + 2);
    expect(collapsed.size).toBe(3);
    expect(search?.page.rows[1]?.expanded).toBe(true);
  });

  it("addresses flat arrays by position without retaining offscreen rows or exposing invalid paths", async () => {
    const input = Array(MAX_FLAT_ROWS + 1).fill(0);
    input.splice(0, 4, false, null, "name", 19);
    const view = await browse(input, 2, new Map());
    expect(view.length).toBe(MAX_FLAT_ROWS);
    expect(view.truncated).toBe(true);
    expect(view.indexOfPath("$")).toBe(0);
    expect(view.indexOfPath("$[0]")).toBe(1);
    expect(view.indexOfPath("$[99998]")).toBe(MAX_FLAT_ROWS - 1);
    for (const path of ["$[00]", "$[-1]", "$[99999]", "$[9].x", '$["0"]', "$[0][0]"]) {
      expect(view.indexOfPath(path)).toBeUndefined();
    }
    expect(view.at(-1)).toBeUndefined();
    expect(view.at(view.length)).toBeUndefined();
    expect(view.at(0)).toMatchObject({ path: "$", expanded: true, childCount: input.length });
    expect(view.at(2)).toMatchObject({ path: "$[1]", parentPath: "$", kind: "null", value: null });
    expect(view.at(MAX_FLAT_ROWS - 1)?.path).toBe("$[99998]");
    expect(view.itemKey(MAX_FLAT_ROWS - 1)).toBe(MAX_FLAT_ROWS - 1);
    const collapsed = await browse(input, 2, new Map([["$", false]]));
    expect(collapsed.length).toBe(1);
    expect(collapsed.truncated).toBe(false);
    expect(collapsed.indexOfPath("$[0]")).toBeUndefined();
  });

  it("preserves mixed paths, child positions and parent navigation across nested runs", async () => {
    const root = [1, { id: 3, "a.b": 0 }, [false, null], { "a.b": [4] }, "tail"];
    const view = await browse(root, 2, new Map());
    const paths = [
      "$",
      "$[0]",
      "$[1]",
      "$[1].id",
      '$[1]["a.b"]',
      "$[2]",
      "$[2][0]",
      "$[2][1]",
      "$[3]",
      '$[3]["a.b"]',
      "$[4]",
    ];
    expect(view.length).toBe(paths.length);
    for (const [i, path] of paths.entries()) {
      expect(view.at(i)?.path).toBe(path);
      expect(view.indexOfPath(path)).toBe(i);
    }
    expect(view.at(2)).toMatchObject({ childCount: 2, expanded: true, value: root[1] });
    expect(view.at(9)).toMatchObject({ parentPath: "$[3]", childCount: 1, expanded: false });
    expect(view.indexOfPath('$[3]["a.b"][0]')).toBeUndefined();
    const folded = await browse(root, 2, new Map([["$[1]", false]]));
    expect(folded.indexOfPath("$[1].id")).toBeUndefined();
    expect(folded.indexOfPath("$[2][0]")).toBe(4);
    expect((await browse(null, 2, new Map())).at(0)).toMatchObject({ kind: "null", value: null });
    expect((await browse([], 2, new Map())).length).toBe(1);
  });

  it("indexes wide dictionaries without ownKeys or offscreen value reads, even beyond the browse limit", async () => {
    const n = MAX_FLAT_ROWS + 7;
    const text = `{${Array.from({ length: n }, (_, i) => `"field_${i}":${i}`).join(",")},"late.key":"tail"}`;
    const read = vi.fn();
    const root = new Proxy(JSON.parse(text) as Record<string, unknown>, {
      ownKeys() {
        throw new Error("must not snapshot every key");
      },
      get(target, name, receiver) {
        if (name === "field_99998") read();
        return Reflect.get(target, name, receiver);
      },
    });
    const source = jsonKeySource(root, text);
    const initial = browseJson(root, 2, new Map(), source);
    expect(initial.length).toBeLessThan(MAX_FLAT_ROWS);
    const abort = new AbortController();
    const stop = vi.fn(async () => abort.abort());
    expect(await initial.finish?.(abort.signal, stop)).toBeUndefined();
    expect(stop).toHaveBeenCalledOnce();
    const resume = vi.fn(pause);
    const view = await initial.finish?.(signal, resume);
    expect(resume.mock.calls.length).toBeGreaterThan(1);
    expect(view?.length).toBe(MAX_FLAT_ROWS);
    expect(view?.truncated).toBe(true);
    expect(view?.at(0)?.childCount).toBe(n + 1);
    expect(view?.indexOfPath("$.field_99998")).toBe(MAX_FLAT_ROWS - 1);
    expect(view?.indexOfPath("$.field_99999")).toBeUndefined();
    expect(jsonNodeText(root, 24_000)).toMatchObject({ truncated: true });
    expect(read).not.toHaveBeenCalled();
    expect(view?.at(MAX_FLAT_ROWS - 1)?.value).toBe(99998);
    expect(read).toHaveBeenCalledOnce();

    const folded = browseJson(root, 2, new Map([["$", false]]), source);
    expect(folded.length).toBe(1);
    expect(collapsedSummary(root, undefined, source)).toEqual({
      count: n + 1,
      text: "{ field_0: 0, field_1: 1, field_2: 2, … }",
    });
    const miss = await searchJson(root, "absent", signal, pause, source);
    expect(miss?.visited).toBe(n + 2);
    expect(miss?.count).toBe(0);
    const hit = await searchJson(root, "tail", signal, pause, source);
    expect(hit?.page.rows.at(-1)?.path).toBe('$["late.key"]');
    expect(hit?.page.rows.at(-1)?.value).toBe("tail");
  });

  it("preserves own-key order, decoded duplicates, escaped quotes and nested values across key blocks", async () => {
    const fields = Array.from({ length: 3200 }, (_, i) => `"${i * 2 + 1}":${i},"key_${i}":"{},[]"`).reverse();
    const text = String.raw`{"items":[{"a.b":1,"__proto__":null,"":true,"12":33,"q\"[]":"{x}","01":0,"4294967295":42,${fields.join(",")},"\u0061.b":"last","12":"replaced","x":[{"y":3}]}]}`;
    const value = JSON.parse(text);
    const expected = Object.keys(value.items[0]);
    const source = jsonKeySource(value, text);
    const pending = browseJson(value, 4, new Map(), source);
    const view = (await pending.finish?.(signal, pause)) ?? pending;
    expect(view.at(2)?.childCount).toBe(expected.length);
    expect(Array.from({ length: expected.length }, (_, i) => view.at(i + 3)?.label)).toEqual(expected);
    for (const label of ["1", "12", "6399", "a.b", "__proto__", "", 'q"[]', "01", "4294967295", "key_0", "x"]) {
      const i = expected.indexOf(label) + 3;
      expect(view.indexOfPath(view.at(i)!.path)).toBe(i);
      expect(view.at(i)?.value).toEqual(value.items[0][label]);
    }
    expect(view.indexOfPath("$.items[0][12]")).toBeUndefined();
    expect(view.at(view.length - 1)?.path).toBe("$.items[0].x[0]");
    const result = await searchJson(value, "last", signal, pause, source);
    expect(result?.count).toBe(1);
    expect(result?.page.rows.at(-1)?.path).toBe('$.items[0]["a.b"]');
    expect(result?.visited).toBe(expected.length + 5);
  });

  it("resumes the source scan after a cancelled query and reveals hidden matches on later pages", async () => {
    const raw = JSON.stringify({
      section: Object.fromEntries(Array.from({ length: 18_000 }, (_, i) => [`entry_${i}`, "needle"])),
    });
    const value = JSON.parse(raw);
    const source = jsonKeySource(value, raw);
    const old = new AbortController();
    const stop = vi.fn(async () => old.abort());
    expect(await searchJson(value, "missing", old.signal, stop, source)).toBeUndefined();
    expect(stop).toHaveBeenCalledOnce();
    const found = await searchJson(value, "needle", signal, pause, source);
    expect(found?.count).toBe(18_000);
    const last = await found?.readPage(8, signal);
    if (!last) throw new Error("Missing last page");
    const hidden = indexJsonSearch(last, new Set(["$.section"]));
    expect(hidden.rows.length).toBe(2);
    const target = last.matchIndices.at(-1)!;
    expect(hidden.visibleIndex(target)).toBeUndefined();
    const shown = indexJsonSearch(last, hidden.reveal(target));
    expect(shown.rows.at(shown.visibleIndex(target)!)?.path).toBe("$.section.entry_17999");
    expect((await found?.readPage(0, signal))?.rows[2]?.path).toBe("$.section.entry_0");
  });

  it("cancels expansion through variable-size branches without reading every child or losing the selected path", async () => {
    const rows = Array.from({ length: 12_000 }, (_, i) => ({ id: i, detail: [i] }));
    const raw = JSON.stringify({ rows });
    const value = JSON.parse(raw);
    const source = jsonKeySource(value, raw);
    const first = browseJson(value, 2, new Map(), source);
    const closed = (await first.finish?.(signal, pause)) ?? first;
    expect(closed.indexOfPath("$.rows[11999]")).toBe(12_001);
    const read = vi.fn(() => 11999);
    Object.defineProperty(value.rows[11999], "id", { enumerable: true, get: read });
    const open = browseJson(value, 4, new Map(), source);
    const cancelled = new AbortController();
    expect(await open.finish?.(cancelled.signal, async () => cancelled.abort())).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    const view = await open.finish?.(signal, pause);
    expect(view?.indexOfPath("$.rows[11999]")).toBe(2 + 11999 * 4);
    expect(view?.at((view?.length ?? 0) - 1)?.path).toBe("$.rows[11999].detail[0]");
    expect(closed.indexOfPath("$.rows[11999]")).toBe(12_001);
    expect(closed.indexOfPath("$.rows[11999].id")).toBeUndefined();
  });

  it("bounds the native key prefix while counting and paging through a validation-only object", async () => {
    const root = Object.fromEntries(Array.from({ length: MAX_FLAT_ROWS + 4 }, (_, i) => [`hit_${i}`, i]));
    const result = await searchJson(root, "hit", signal, pause);
    expect(result?.count).toBe(MAX_FLAT_ROWS + 4);
    expect(result?.visited).toBe(MAX_FLAT_ROWS + 5);
    const page = await result?.readPage(Math.floor(MAX_FLAT_ROWS / SEARCH_PAGE_SIZE), signal);
    expect(page?.rows.at(-1)?.path).toBe(`$.hit_${MAX_FLAT_ROWS + 3}`);
  });

  it("finishes a two-million-byte miss only after visiting every value in bounded tasks", async () => {
    const text = `[${"0,".repeat(999_999)}0]`;
    expect(text.length).toBe(2_000_001);
    const pause = vi.fn(async () => {});
    const result = await searchJson(JSON.parse(text), "absent", new AbortController().signal, pause);
    expect(pause.mock.calls.length).toBeGreaterThan(50);
    expect(result).toMatchObject({ visited: 1_000_001, count: 0, page: { rows: [], truncated: false } });
  });

  it("cancels a superseded traversal before publishing and keeps deeply nested paths", async () => {
    const old = new AbortController();
    const pause = vi.fn(async () => old.abort());
    expect(await searchJson(Array(75_000).fill("before"), "before", old.signal, pause)).toBeUndefined();
    expect(pause).toHaveBeenCalledOnce();
    let tree: unknown = { "quoted.key": "after" };
    for (let i = 0; i < 80; ++i) tree = [tree];
    const result = await searchJson(tree, "after", new AbortController().signal);
    expect(result?.page.matchIndices).toEqual([81]);
    expect(result?.page.rows.at(-1)?.path).toBe(`$${"[0]".repeat(80)}["quoted.key"]`);
  });

  it("shares deep dense prefixes and indexes a late page without materializing every path", async () => {
    const depth = SEARCH_PAGE_SIZE * 10 + 3;
    let tree: unknown = 0;
    for (let n = 0; n < depth; n++) tree = { a: tree };
    const signal = new AbortController().signal;
    const cancelled = new AbortController();
    let abortOnYield = false;
    const found = await searchJson(tree, "a", signal, async () => {
      if (abortOnYield) cancelled.abort();
    });
    expect(found?.visited).toBe(depth + 1);
    expect(found?.count).toBe(depth);
    expect(found?.page.rows.length).toBe(SEARCH_PAGE_SIZE + 1);
    // Just three remaining hits, but a long prefix must still be interruptible.
    abortOnYield = true;
    expect(await found?.readPage(10, cancelled.signal)).toBeUndefined();
    expect(cancelled.signal.aborted).toBe(true);
    abortOnYield = false;
    const last = await found?.readPage(10, signal);
    if (!last) throw new Error("Expected final JSON page");
    expect(last.matchIndices).toEqual([depth - 2, depth - 1, depth]);
    expect(last.rows[SEARCH_PAGE_SIZE]).toBe(found?.page.rows[SEARCH_PAGE_SIZE]);
    expect(last.rows.length).toBe(depth + 1);
    const readPath = vi.fn(() => "$");
    Object.defineProperty(last.rows[1]!, "path", { get: readPath, configurable: true });
    const view = indexJsonPage(last);
    expect(view.itemKey(1)).not.toBe(view.itemKey(depth));
    expect(readPath).not.toHaveBeenCalled();
    const leaf = `$${".a".repeat(depth)}`;
    expect(view.at(depth)?.path).toBe(leaf);
    expect(view.indexOfPath(leaf)).toBe(depth);
    expect(view.indexOfPath(`${leaf.slice(0, -1)}b`)).toBeUndefined();
    expect((await found?.readPage(1, signal))?.matchIndices[0]).toBe(SEARCH_PAGE_SIZE + 1);
    expect((await found?.readPage(10, signal))?.rows.at(-1)?.path).toBe(leaf);
  });

  it("bounds displayed ancestors without dropping a deep hit or its following sibling", async () => {
    let tree: unknown = "hit";
    for (let i = 0; i < MAX_FLAT_ROWS; ++i) tree = [tree];
    const result = await searchJson([tree, "hit"], "hit", new AbortController().signal, async () => {});
    const page = result?.page;
    if (!page) throw new Error("Expected deep matches");
    expect(result?.visited).toBe(MAX_FLAT_ROWS + 3);
    expect(page.truncated).toBe(true);
    expect(page.rows.length).toBeLessThanOrEqual(MAX_FLAT_ROWS);
    expect(page.matchIndices.map((i) => page.rows[i]?.path)).toEqual([`$${"[0]".repeat(MAX_FLAT_ROWS + 1)}`, "$[1]"]);
  });

  it("resumes directly on a sparse next hit and keeps equal-length sibling paths distinct", async () => {
    const prefix = Array(SEARCH_PAGE_SIZE).fill("hit");
    const gap = Array(30_000).fill(0);
    const root = [prefix, gap, { "a.b": ["hit"], "c.d": ["hit"], e: { f: "hit" } }];
    const pause = vi.fn(async () => {});
    const signal = new AbortController().signal;
    const found = await searchJson(root, "hit", signal, pause);
    expect(found?.count).toBe(SEARCH_PAGE_SIZE + 3);
    const readGap = vi.fn(() => 0);
    Object.defineProperty(gap, 1, { get: readGap });
    const next = await found?.readPage(1, signal);
    if (!next) throw new Error("Expected more matches");
    expect(readGap).not.toHaveBeenCalled();
    expect(next.rows.map((r) => r.path)).toEqual([
      "$",
      "$[2]",
      '$[2]["a.b"]',
      '$[2]["a.b"][0]',
      '$[2]["c.d"]',
      '$[2]["c.d"][0]',
      "$[2].e",
      "$[2].e.f",
    ]);
    expect(next.matchIndices).toEqual([3, 5, 7]);
    const view = indexJsonPage(next);
    for (const [i, row] of next.rows.entries()) expect(view.indexOfPath(row.path)).toBe(i);
  });

  it("navigates dense pages in both directions, including a checkpoint at the end of a branch", async () => {
    const rows = [Array(SEARCH_PAGE_SIZE).fill("needle"), [{ needle: "needle" }, "NEEDLE"]];
    const signal = new AbortController().signal;
    const found = await searchJson(rows, "needle", signal);
    expect(found?.count).toBe(SEARCH_PAGE_SIZE + 2);
    expect(found?.page.matchIndices).toHaveLength(SEARCH_PAGE_SIZE);
    const page = await found?.readPage(1, signal);
    expect(page?.matchIndices.map((i) => page.rows[i]?.path)).toEqual(["$[1][0].needle", "$[1][1]"]);
    expect(await found?.readPage(0, signal)).toBe(found?.page);
    const folded = await browse(rows, 2, new Map([["$[0]", false]]));
    expect(Array.from({ length: folded.length }, (_, i) => folded.at(i)?.path)).toEqual([
      "$",
      "$[0]",
      "$[1]",
      "$[1][0]",
      "$[1][1]",
    ]);
  });
});
