import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { findScrollArea, scrollToFindMatch, useThreadHighlights } from "./thread-find.ts";
import { threadScrollScale } from "./use-thread-scroll.ts";

it("coalesces live query and scroll changes into one visible highlight publication per frame", () => {
  const frames = new Map<number, FrameRequestCallback>();
  const set = vi.fn();
  const remove = vi.fn();
  let id = 0;
  vi.stubGlobal("requestAnimationFrame", (frame: FrameRequestCallback) => {
    frames.set(++id, frame);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (key: number) => frames.delete(key));
  vi.stubGlobal("CSS", { highlights: { set, delete: remove } });
  vi.stubGlobal(
    "Highlight",
    class {
      ranges: AbstractRange[];
      constructor(...ranges: AbstractRange[]) {
        this.ranges = ranges;
      }
    },
  );
  const scroller = document.createElement("div");
  scroller.getBoundingClientRect = () => new DOMRect(0, 0, 400, 200);
  for (const top of [20, 800]) {
    const child = document.createElement("div");
    child.dataset.findEntry = String(top);
    child.getBoundingClientRect = () => new DOMRect(0, top, 300, 20);
    child.textContent = "updated text";
    scroller.appendChild(child);
  }
  document.body.appendChild(scroller);
  const ref = { current: scroller };
  const { rerender, unmount } = renderHook(({ query, hidden }) => useThreadHighlights(ref, [query], null, hidden), {
    initialProps: { query: "absent", hidden: false },
  });
  try {
    rerender({ query: "updated", hidden: false });
    for (let i = 0; i < 60; i++) scroller.dispatchEvent(new Event("scroll"));
    expect(set).not.toHaveBeenCalled();
    expect(frames.size).toBe(1);
    const callbacks = [...frames.values()];
    frames.clear();
    act(() => {
      for (const frame of callbacks) frame(0);
    });
    expect(set).toHaveBeenCalledTimes(1);
    expect(set.mock.calls[0]?.[0]).toBe("ramulus-find");
    expect(set.mock.calls[0]?.[1].ranges).toHaveLength(1);
    scroller.dispatchEvent(new Event("scroll"));
    rerender({ query: "updated", hidden: true });
    expect(frames.size).toBe(0);
    expect(remove).toHaveBeenCalledWith("ramulus-find");
  } finally {
    unmount();
    scroller.remove();
    vi.unstubAllGlobals();
  }
});

it("centers the whole hit between the find bar and the incoming jump button in a short pane", () => {
  const stage = document.createElement("div");
  stage.innerHTML =
    '<div class="conv-findbar"></div><div class="scroll"><div class="jump-dock">needle</div></div><div class="jump-dock" data-visible="false"></div>';
  const [bar, scroller, dock] = Array.from(stage.children) as [HTMLElement, HTMLElement, HTMLElement];
  const entry = scroller.firstElementChild as HTMLElement;
  const nestedRead = vi.spyOn(entry, "getBoundingClientRect");
  const bounds = (top: number, height: number) => new DOMRect(0, top, 400, height);
  scroller.getBoundingClientRect = () => bounds(90, 150);
  Object.defineProperty(scroller, "offsetHeight", { value: 150, configurable: true });
  bar.getBoundingClientRect = () => bounds(100, 70);
  dock.getBoundingClientRect = () => bounds(192, 44);
  const scroll = vi.fn();
  scroller.scrollTo = scroll;
  const range = document.createRange();
  range.getBoundingClientRect = () => bounds(300, 14);
  const create = vi.spyOn(document, "createRange").mockReturnValue(range);
  try {
    expect(findScrollArea(scroller)).toMatchObject({ top: 170, bottom: 192, height: 150 });
    expect(scrollToFindMatch(scroller, entry, ["needle"])).toBe(true);
    expect(scroll).toHaveBeenLastCalledWith({ top: 126, behavior: "auto" });
    expect(nestedRead).not.toHaveBeenCalled();
    dock.getBoundingClientRect = () => bounds(0, 0);
    expect(scrollToFindMatch(scroller, entry, ["needle"])).toBe(true);
    expect(scroll).toHaveBeenLastCalledWith({ top: 102, behavior: "auto" });
    scroller.getBoundingClientRect = () => bounds(90, 600);
    Object.defineProperty(scroller, "offsetHeight", { value: 600 });
    dock.getBoundingClientRect = () => bounds(642, 44);
    expect(scrollToFindMatch(scroller, entry, ["needle"])).toBe(true);
    expect(scroll).toHaveBeenLastCalledWith({ top: -123, behavior: "auto" });
  } finally {
    create.mockRestore();
    nestedRead.mockRestore();
  }
});

it("distinguishes rounded pane heights from CSS zoom and a scaled surface", () => {
  const scroller = document.createElement("div");
  Object.defineProperty(scroller, "offsetHeight", { value: 107 });
  expect(threadScrollScale(scroller, 106.734375)).toBe(1);
  Object.defineProperty(scroller, "currentCSSZoom", { value: 1.25 });
  expect(threadScrollScale(scroller, 133.42)).toBe(1.25);
  expect(threadScrollScale(scroller, 160.5)).toBe(1.5);
  expect(threadScrollScale(scroller, 0)).toBe(1);
});

it("targets the resting line while a disclosure opens in a fractional-height pane", () => {
  const stage = document.createElement("div");
  stage.innerHTML =
    '<div class="conv-findbar"></div><div class="scroll"><div class="rm-disc-body"><pre>needle</pre></div></div><div class="jump-dock"></div>';
  const [bar, scroller, dock] = Array.from(stage.children) as [HTMLElement, HTMLElement, HTMLElement];
  const body = scroller.firstElementChild as HTMLElement;
  body.style.transform = "matrix(1, 0, 0, 1, 0, -3)";
  scroller.getBoundingClientRect = () => new DOMRect(0, 132, 552, 106.734375);
  Object.defineProperty(scroller, "offsetHeight", { value: 107 });
  bar.getBoundingClientRect = () => new DOMRect(0, 97, 400, 78);
  dock.getBoundingClientRect = () => new DOMRect(0, 190.734375, 552, 44);
  scroller.scrollTop = 3666;
  const scroll = vi.fn();
  scroller.scrollTo = scroll;
  const range = document.createRange();
  range.getBoundingClientRect = () => new DOMRect(0, -1480.9375, 80, 14);
  const create = vi.spyOn(document, "createRange").mockReturnValue(range);
  document.body.append(stage);
  try {
    expect(scrollToFindMatch(scroller, body, ["needle"])).toBe(true);
    expect(scroll).toHaveBeenCalledTimes(1);
    expect(scroll).toHaveBeenCalledWith({ top: 2012.1953125, behavior: "auto" });
  } finally {
    stage.remove();
    create.mockRestore();
  }
});
