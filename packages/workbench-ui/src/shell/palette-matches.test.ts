import { renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { usePaletteMatches } from "./Palette.tsx";
import type { PaletteItem } from "./types.ts";

it("keeps file order and reuses a 5000-file query through twenty selection changes", () => {
  const score = vi.fn((i: number) => (i === 4999 ? "last" : "other"));
  const items: PaletteItem[] = Array.from({ length: 5000 }, (_, i) => ({
    group: "palette.groupFiles",
    label: `file${i}`,
    get sub() {
      return score(i);
    },
    run: vi.fn(),
  }));
  const { result, rerender, unmount } = renderHook(({ files, query }) => usePaletteMatches(files, query), {
    initialProps: { files: items, query: "last", selection: 0 },
  });
  const initial = result.current;
  expect(initial[0]).toBe(items.at(-1));
  score.mockClear();
  for (let i = 1; i <= 20; i++) rerender({ files: items, query: "last", selection: i });
  expect(result.current).toBe(initial);
  expect(score).not.toHaveBeenCalled();
  rerender({ files: items, query: "file", selection: 0 });
  expect(score).toHaveBeenCalledTimes(60);
  expect(result.current[59]).toBe(items[59]);
  rerender({ files: items.slice(0, 3), query: "last", selection: 0 });
  expect(result.current).toEqual([]);
  rerender({ files: [], query: "file", selection: 0 });
  expect(result.current).toEqual([]);
  unmount();
});
