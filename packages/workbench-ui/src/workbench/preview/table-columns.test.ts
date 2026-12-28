import { renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { sortTableRows, useColumnStats } from "./TablePreview.tsx";
import type { TableCell } from "./table.ts";

it("reuses stats through 100 same-column navigation steps and refreshes after column and sheet changes", () => {
  const read = vi.fn((i: number) => String(i));
  const data = Array.from({ length: 10_000 }, (_, i) => {
    const cells: TableCell[] = ["", 1];
    Object.defineProperty(cells, 0, { get: () => read(i) });
    return { origRow: i, cells };
  });
  const { result, rerender, unmount } = renderHook(({ rows, col }) => useColumnStats(rows, col), {
    initialProps: { rows: data, col: 0, selected: 0 },
  });
  const stats = result.current;
  expect(stats).toMatchObject({ count: 10_000, sum: 49_995_000 });
  read.mockClear();
  for (let selected = 1; selected <= 100; selected++) rerender({ rows: data, col: 0, selected });
  expect(read).not.toHaveBeenCalled();
  expect(result.current).toBe(stats);
  rerender({ rows: data, col: 1, selected: 0 });
  expect(result.current?.sum).toBe(10_000);
  rerender({ rows: data.slice(0, 2), col: 0, selected: 0 });
  expect(result.current?.sum).toBe(1);
  unmount();
});

it.each(["en", "zh-CN"])("creates one stable mixed key per row in %s", (locale) => {
  const collator = new Intl.Collator(locale, { numeric: true, sensitivity: "base" });
  const values = ["香蕉", "苹果", "item10", "item2", null, "1,200", "20%", 20, "10", 10];
  const read = vi.fn((i: number) => values[(i * 7) % values.length]);
  const rows = Array.from({ length: 10_000 }, (_, origRow) => {
    const cells: TableCell[] = [];
    Object.defineProperty(cells, 0, { get: () => read(origRow) });
    return { origRow, cells };
  });
  const sorted = sortTableRows(rows, { col: 0, dir: "asc" }, collator);
  expect(read).toHaveBeenCalledTimes(rows.length);
  const first = (value: TableCell) => sorted.findIndex((row) => row.cells[0] === value);
  expect(first(null)).toBe(0);
  expect(first("item2")).toBeLessThan(first("item10"));
  expect(Math.sign(first("香蕉") - first("苹果"))).toBe(Math.sign(collator.compare("香蕉", "苹果")));
  expect(first(10)).toBeLessThan(first("20%"));
  expect(first(20)).toBeLessThan(first("1,200"));
  const tied = sorted.filter(({ cells }) => cells[0] === 10 || cells[0] === "10").map(({ origRow }) => origRow);
  expect(tied).toEqual([...tied].sort((a, b) => a - b));
});

it.each(["en", "zh-CN"])("orders mixed numeric and text keys consistently across permutations in %s", (locale) => {
  const collator = new Intl.Collator(locale, { numeric: true, sensitivity: "base" });
  const values = [20, "1,200", "3x"];
  for (const first of values) {
    const rest = values.filter((value) => value !== first);
    for (const pair of [rest, [...rest].reverse()]) {
      const rows = [first, ...pair, null, "", "20%"].map((value, origRow) => ({ origRow, cells: [value] }));
      const sort = (dir: "asc" | "desc") => sortTableRows(rows, { col: 0, dir }, collator).map((row) => row.cells[0]);
      expect(sort("asc")).toEqual([null, "", 20, "20%", "1,200", "3x"]);
      expect(sort("desc")).toEqual(["3x", "1,200", 20, "20%", null, ""]);
    }
  }
});
