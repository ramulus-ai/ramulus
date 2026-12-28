import type { Item, Turn } from "@ramulus/core";
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CompletedWorkMotion } from "./CompletedWorkMotion.tsx";
import { buildEntries, collapseCompletedWork } from "./model/entries.ts";

const turn: Turn = {
  id: "a",
  agentId: "agent",
  index: 1,
  status: "completed",
  startedAt: 1000,
  endedAt: 4000,
  message: null,
};
const items: Item[] = ["progress", "step", "answer"].map((id, order) => ({
  id,
  order,
  turnId: turn.id,
  agentId: turn.agentId,
  createdAt: 1500 + order * 1000,
  kind: id === "step" ? "reasoning" : "agent_message",
  text: id,
  streaming: false,
}));
const raw = buildEntries([turn], items);
const folded = collapseCompletedWork(raw);
const originalAnimate = Element.prototype.animate;
const cancel = vi.fn();
const motion = { cancel } as unknown as Animation;
const animate = vi.fn((_frames: Keyframe[], _options: KeyframeAnimationOptions) => motion);

beforeEach(() => {
  Element.prototype.animate = animate;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return new DOMRect(0, this.dataset.msgEntryId ? 180 : 40, 600, 400);
  });
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("turn-group") ? 32 : 400;
  });
});
afterEach(() => {
  cleanup();
  Element.prototype.animate = originalAnimate;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

function setup(virtual: boolean, windowed = false) {
  const scroller = { current: null as HTMLDivElement | null };
  const view = (done: boolean, fresh = done, hidden = false) => (
    <div ref={scroller} data-pin="latest">
      <div className="col">
        <CompletedWorkMotion
          entries={done ? folded : raw}
          freshIds={new Set(fresh ? ["work:a"] : [])}
          scroller={scroller}
          agentId="agent"
          hidden={hidden}
        />
        {done ? (
          <div key="summary" className="turn-group" data-find-entry="work:a" style={{ marginBottom: 6 }}>
            <button type="button">Summary</button>
          </div>
        ) : (
          (windowed ? ["step"] : ["progress", "step"]).map((id) => (
            <div key={id} className={virtual ? "thread-vrow" : undefined}>
              <div data-find-entry={id}>{id}</div>
            </div>
          ))
        )}
        <div key="answer" className={virtual ? "thread-vrow" : undefined} data-msg-entry-id="answer">
          Answer
        </div>
      </div>
    </div>
  );
  const result = render(view(false));
  Object.defineProperty(scroller.current, "clientHeight", { value: windowed ? 80 : 400 });
  return { ...result, view, scroller };
}

it.each([false, true])("releases the old height once and keeps the answer mounted (virtual %s)", (virtual) => {
  const { container, rerender, view, getByText } = setup(virtual);
  const answer = getByText("Answer");
  rerender(view(true));
  expect(animate).toHaveBeenCalledTimes(1);
  expect(animate.mock.calls[0]?.[1]?.fill).toBe("both");
  expect(animate.mock.calls[0]?.[0].at(0)).toMatchObject({ height: "102px", opacity: 1 });
  expect(animate.mock.calls[0]?.[0].at(-1)).toMatchObject({ height: "0px", opacity: 0 });
  expect(container.querySelector("[data-work-reveal]")).toBeNull();
  expect(container.querySelector(".work-exit")?.getAttribute("aria-hidden")).toBe("true");
  expect(container.querySelector(".work-exit [data-find-entry]")).toBeNull();
  expect(getByText("Answer")).toBe(answer);
  rerender(view(true));
  expect(animate).toHaveBeenCalledTimes(1);
  motion.onfinish?.call(motion, new Event("finish") as AnimationPlaybackEvent);
  expect(container.querySelector(".work-exit")).toBeNull();
  expect(cancel).toHaveBeenCalledTimes(1);
});

it("hands the remaining height to a disclosure opened mid-fold before paint", async () => {
  const { container, rerender, view, getByText } = setup(true);
  rerender(view(true));
  const group = getByText("Summary").parentElement!;
  const exit = group.querySelector<HTMLElement>(".work-exit")!;
  Object.defineProperty(exit, "offsetHeight", { value: 50 });
  const body = document.createElement("div");
  const inner = document.createElement("div");
  Object.defineProperty(inner, "scrollHeight", { value: 200 });
  body.append(inner);
  body.className = "act-collapse";
  body.dataset.open = "true";
  let start: string | undefined;
  Object.defineProperty(body, "offsetHeight", {
    get: () => {
      start = body.style.gridTemplateRows;
      return 50;
    },
  });
  group.dataset.open = "true";
  group.append(body);
  await Promise.resolve();
  expect(start).toBe("0.25fr");
  expect(body.style.gridTemplateRows).toBe("");
  expect(body.style.transition).toBe("");
  expect(container.querySelector(".work-exit")).toBeNull();
  expect(cancel).toHaveBeenCalledTimes(1);
});

it("does not replay a fold on history load or when returning to a tab", () => {
  const { rerender, view } = setup(false);
  rerender(view(true, false));
  rerender(view(false));
  rerender(view(true, true, true));
  rerender(view(true));
  expect(animate).not.toHaveBeenCalled();
});

it("skips the outgoing track with reduced motion", () => {
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  const { rerender, view } = setup(false);
  rerender(view(true));
  expect(animate).not.toHaveBeenCalled();
});

it.each([true, false])(
  "only restores a browser scroll clamp while following the latest reply (pinned %s)",
  async (pinned) => {
    const { rerender, view, scroller } = setup(true);
    const viewport = scroller.current;
    if (!viewport) throw new Error("Missing thread viewport");
    viewport.scrollTop = 120;
    rerender(view(true));
    viewport.scrollTop = 5;
    if (!pinned) delete viewport.dataset.pin;
    await Promise.resolve();
    expect(viewport.scrollTop).toBe(pinned ? 18 : 5);
  },
);

it("settles the scroll range first and moves the answer only the remaining distance", () => {
  const { container, rerender, view, scroller } = setup(false);
  const viewport = scroller.current;
  if (!viewport) throw new Error("Missing thread viewport");
  viewport.scrollTop = 60;
  rerender(view(true));
  expect(animate.mock.calls[0]?.[0].at(0)?.height).toBe("42px");
  expect(animate.mock.calls[0]?.[0].at(-1)?.height).toBe("0px");
  expect(container.querySelector<HTMLElement>(".work-exit-rows")?.style.top).toBe("-60px");
  rerender(view(true, true, true));
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(container.querySelector(".work-exit, [data-work-reveal], [data-work-fold]")).toBeNull();
});

it("keeps the shrinking space without reconnecting embedded media", () => {
  const { container, getByText, rerender, view } = setup(false);
  const video = document.createElement("video");
  getByText("progress").append(video);
  rerender(view(true));
  expect(container.querySelector(".work-exit")).not.toBeNull();
  expect(video.isConnected).toBe(false);
});

it("dissolves just the mounted end of a tall virtual run without moving the summary or reply", () => {
  const { container, rerender, view, scroller } = setup(true, true);
  const viewport = scroller.current;
  if (!viewport) throw new Error("Missing thread viewport");
  viewport.scrollTop = 500;
  rerender(view(true));
  expect(animate.mock.calls[0]?.[0].at(0)?.height).toBe("0px");
  const outgoing = container.querySelector<HTMLElement>(".work-exit-rows");
  expect(outgoing?.textContent).toBe("step");
  expect(outgoing?.style.top).toBe("-102px");
  expect(container.querySelector("[data-work-fold] > [data-work-reveal]")).not.toBeNull();
  motion.onfinish?.call(motion, new Event("finish") as AnimationPlaybackEvent);
  expect(container.querySelector(".work-exit, [data-work-reveal], [data-work-fold]")).toBeNull();
  expect(container.querySelector<HTMLElement>(".col")?.style.getPropertyValue("--work-previous-y")).toBe("");
});
