import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Terminal } from "@xterm/xterm";
import { expect, it, onTestFinished, vi } from "vitest";
import { fitTerminalViewport, terminalPixelScaleMatches } from "./terminal-viewport.ts";

let term: Terminal;

it("allows fractional pixel rounding but detects a clipped or oversized WebGL canvas", () => {
  const css = { inlineSize: 700.4, blockSize: 400.2 };
  expect(terminalPixelScaleMatches(css, undefined, 2)).toBe(true);
  expect(terminalPixelScaleMatches(css, { inlineSize: 1401, blockSize: 800 }, 2)).toBe(true);
  expect(terminalPixelScaleMatches(css, { inlineSize: 560, blockSize: 320 }, 1)).toBe(false);
  expect(terminalPixelScaleMatches(css, { inlineSize: 875, blockSize: 500 }, 1)).toBe(false);
  expect(terminalPixelScaleMatches(css, css, 3)).toBe(false);
});

async function write(data: string) {
  await new Promise<void>((resolve) => term.write(data, resolve));
}

async function populate(scrollback = 1000) {
  term = new Terminal({ allowProposedApi: true, cols: 40, rows: 10, scrollback });
  onTestFinished(() => term.dispose());
  await write(Array.from({ length: 100 }, (_, i) => `line-${i} 终端 abcdefghijklmnop\r\n`).join(""));
}

function resize(cols: number, rows: number) {
  fitTerminalViewport(term, { cols, rows });
}

function topLine() {
  const b = term.buffer.active;
  return b.getLine(b.viewportY)?.translateToString(true);
}

it("keeps the same history entry through wrapping, height changes and more output", async () => {
  await populate();
  term.scrollToLine(42);
  resize(20, 7);
  expect(topLine()).toMatch(/^line-42 /);
  await write("more\r\n");
  resize(20, 16);
  expect(topLine()).toMatch(/^line-42 /);
  term.scrollLines(1);
  expect(term.buffer.active.getLine(term.buffer.active.viewportY)?.isWrapped).toBe(true);
  resize(40, 10);
  expect(topLine()).toMatch(/^line-42 /);
  expect(term.markers).toHaveLength(0);
});

it("stays at the start of available history when reflow trims the entry", async () => {
  await populate(100);
  term.scrollToLine(5);
  resize(20, 10);
  expect(term.buffer.active.viewportY).toBe(0);
  expect(term.markers).toHaveLength(0);
});

it("keeps a surviving entry when narrowing a full scrollback trims older entries", async () => {
  await populate(60);
  term.scrollToLine(45);
  expect(topLine()).toMatch(/^line-76 /);
  resize(16, 8);
  expect(topLine()).toMatch(/^line-76 /);
  resize(40, 10);
  expect(topLine()).toMatch(/^line-76 /);
});

it("keeps the active search hit when a wide glyph wraps to the next row", async () => {
  await populate();
  term.scrollToLine(42);
  // At 9 columns, the first wide glyph after "line-42 " cannot fit.
  vi.spyOn(term, "getSelectionPosition").mockReturnValue({ start: { x: 13, y: 42 }, end: { x: 16, y: 42 } });
  const select = vi.spyOn(term, "select").mockImplementation(() => {});
  fitTerminalViewport(term, { cols: 9, rows: 8 }, true);
  const row = term.buffer.active.viewportY + 1;
  expect(term.buffer.active.getLine(row)?.translateToString(true)).toMatch(/^终端 abc/);
  expect(select).toHaveBeenCalledWith(5, row, 3);
});

it("tracks a wrapped viewport and a search match without reading history on height-only fits", async () => {
  await populate();
  resize(16, 10);
  term.scrollToLine(43);
  expect(term.buffer.active.getLine(43)?.isWrapped).toBe(true);
  const top = topLine();
  vi.spyOn(term, "getSelectionPosition").mockReturnValue({ start: { x: 1, y: 44 }, end: { x: 6, y: 44 } });
  const select = vi.spyOn(term, "select").mockImplementation(() => {});
  const getLine = vi.spyOn(term.buffer.active, "getLine");
  for (const rows of [5, 20, 10]) fitTerminalViewport(term, { cols: 16, rows }, true);
  expect(getLine).not.toHaveBeenCalled();
  expect(select).toHaveBeenCalledTimes(3);
  expect(select).toHaveBeenLastCalledWith(1, 44, 5);
  expect(topLine()).toBe(top);
});

it("adjusts surviving matches and drops trimmed ones when fewer rows fit a full history", async () => {
  await populate(60);
  term.scrollToLine(5);
  const top = topLine();
  const selection = vi.spyOn(term, "getSelectionPosition");
  selection.mockReturnValue({ start: { x: 2, y: 6 }, end: { x: 7, y: 6 } });
  const select = vi.spyOn(term, "select").mockImplementation(() => {});
  const clear = vi.spyOn(term, "clearSelection").mockImplementation(() => {});
  fitTerminalViewport(term, { cols: 40, rows: 6 }, true);
  expect(topLine()).toBe(top);
  expect(select).toHaveBeenCalledWith(2, 2, 5);
  selection.mockReturnValue({ start: { x: 2, y: 2 }, end: { x: 7, y: 2 } });
  fitTerminalViewport(term, { cols: 40, rows: 3 }, true);
  expect(term.buffer.active.viewportY).toBe(0);
  expect(clear).toHaveBeenCalledOnce();
});

it("does not scan history or resize on repeated focus at the same dimensions", async () => {
  await populate();
  term.scrollToTop();
  const getLine = vi.spyOn(term.buffer.active, "getLine");
  const applySize = vi.spyOn(term, "resize");
  resize(40, 10);
  expect(getLine).not.toHaveBeenCalled();
  expect(applySize).not.toHaveBeenCalled();
});

it("keeps the same entry when its old row exceeds the new scroll range", async () => {
  await populate();
  resize(10, 10);
  term.scrollToLine(180);
  expect(topLine()).toMatch(/^line-60 /);
  resize(40, 10);
  expect(topLine()).toMatch(/^line-60 /);
  term.scrollLines(-1);
  expect(topLine()).toMatch(/^line-59 /);
});

it("leaves tail following and the alternate screen under xterm control", async () => {
  await populate();
  const register = vi.spyOn(term, "registerMarker");
  resize(20, 8);
  await write("next\r\n");
  expect(term.buffer.active.viewportY).toBe(term.buffer.active.baseY);
  await write("\x1b[?1049h");
  resize(40, 10);
  expect(term.buffer.active.type).toBe("alternate");
  expect(term.cols).toBe(40);
  expect(register).not.toHaveBeenCalled();
});

it("tints the active terminal pane once, with an opaque reference for xterm", () => {
  const stylesheet = (name: string) => readFileSync(resolve(import.meta.dirname, "../../styles", name), "utf8");
  const base = stylesheet("base.css");
  const fills = Array.from(base.matchAll(/--terminal-fill:\s*([^;]+)/g), (m) => m[1]);
  expect(fills.length).toBeGreaterThan(0);
  for (const fill of fills) expect(fill).toMatch(/^var\(--(surface|inset)\)( !important)?$/);
  const tint = base.match(/--terminal-glass:\s*([^;]+)/)?.[1];
  expect(tint).toContain("var(--reading-floor,");
  expect(tint).not.toMatch(/--(?:stage-tl|stage-opacity|draft-density)/);
  const css = stylesheet("workbench.css");
  expect(css).toMatch(
    /\[data-tab-panel\^="term:"\]:not\(\[data-inactive\]\)[^{]*\{[^}]*background:\s*var\(--terminal-glass,/,
  );
  expect(css).not.toMatch(/\.term-shell\s*\{[^}]*background:/);
  expect(css).not.toContain(".xterm-host::before");
  expect(css).not.toContain(".term-split-bar");
  expect(css).toMatch(/\.xterm-host \.xterm-scrollable-element\s*\{[^}]*background-color:\s*transparent/);
});
