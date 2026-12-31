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
const animate = vi.fn(
  (_frames: Keyframe[], _options: KeyframeAnimationOptions) => ({ cancel }) as unknown as Animation,
);

function track(element: Element | null) {
  const index = animate.mock.contexts.indexOf(element);
  const call = animate.mock.calls[index];
  const result = animate.mock.results[index];
  if (!call || result?.type !== "return") throw new Error("Missing animation");
  return { frames: call[0], timing: call[1], motion: result.value };
}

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
  const summary = (
    <div key="summary" className="turn-group" data-find-entry="work:a" style={{ marginBottom: 6 }}>
      <button className="work-head" type="button">
        Summary
      </button>
    </div>
  );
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
        {!windowed && (
          <div key="earlier" className={virtual ? "thread-vrow" : undefined}>
            Earlier message
          </div>
        )}
        {done ? (
          virtual ? (
            <div key="row" className="thread-vrow">
              {summary}
            </div>
          ) : (
            summary
          )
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
  expect(container.querySelector(".work-exit-rows[data-pinned]")).toBeNull();
  expect(container.querySelector(".work-exit")?.getAttribute("aria-hidden")).toBe("true");
  expect(container.querySelector(".work-exit [data-find-entry]")).toBeNull();
  expect(getByText("Answer")).toBe(answer);
  rerender(view(true));
  expect(animate).toHaveBeenCalledTimes(1);
  const { motion } = track(container.querySelector(".work-exit"));
  motion.onfinish?.call(motion, new Event("finish") as AnimationPlaybackEvent);
  expect(container.querySelector(".work-exit")).toBeNull();
  expect(cancel).toHaveBeenCalledTimes(1);
});

it.each(["Context compacted", "Checkpoint saved"])(
  "animates the work around %s with a single scroll adjustment",
  (text) => {
    const merged = text === "Context compacted";
    const checkpoint: Item = {
      id: "note",
      agentId: "agent",
      turnId: "a",
      order: 2,
      createdAt: 2600,
      kind: "note",
      text,
    };
    const timeline = buildEntries(
      [turn],
      [
        ...items.slice(0, 2),
        checkpoint,
        ...items.map((item, index) => ({ ...item, id: `next-${item.id}`, order: index + 3 })),
      ],
    );
    const summaries = collapseCompletedWork(timeline);
    const scroller = { current: null as HTMLDivElement | null };
    const view = (done: boolean) => {
      const entries = done ? summaries : timeline;
      return (
        <div ref={scroller} data-pin="latest">
          <div className="col">
            <CompletedWorkMotion
              entries={entries}
              freshIds={new Set(done ? summaries.filter((e) => e.k === "process").map((e) => e.id) : [])}
              scroller={scroller}
              agentId="agent"
              hidden={false}
            />
            {entries.map((e) => (
              <div
                key={e.id}
                className={e.k === "process" ? "turn-group" : undefined}
                data-find-entry={e.id}
                style={{ marginBottom: 6 }}
              >
                {e.id}
              </div>
            ))}
          </div>
        </div>
      );
    };
    const tops = new Map([
      ["progress", 40],
      ["note", 180],
      ["next-progress", 220],
      ["next-answer", 360],
    ]);
    vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockImplementation(function (this: HTMLElement) {
      return new DOMRect(0, tops.get(this.dataset.findEntry ?? "") ?? 0, 600, 400);
    });
    const { container, rerender, getByText, unmount } = render(view(false));
    const note = getByText("note");
    const answer = getByText("next-answer");
    if (!scroller.current) throw new Error("Missing thread viewport");
    Object.defineProperty(scroller.current, "clientHeight", { value: 400 });
    scroller.current.scrollTop = 120;
    rerender(view(true));
    const exits = [...container.querySelectorAll(".work-exit")];
    expect(exits.map((exit) => track(exit).frames[0]?.height)).toEqual(merged ? ["162px"] : ["0px", "84px"]);
    expect(exits.map((exit) => exit.textContent)).toEqual(
      merged ? ["progressstepnotenext-progressnext-step"] : ["progressstep", "next-progressnext-step"],
    );
    expect(getByText("note").closest(".work-exit") !== null).toBe(merged);
    expect(getByText("note")).toBe(note);
    expect(getByText("next-answer")).toBe(answer);
    unmount();
    expect(cancel).toHaveBeenCalledTimes(animate.mock.calls.length);
  },
);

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

it.each([false, true])("slides the history at full opacity above a pinned answer (virtual %s)", (virtual) => {
  const { container, getByText, rerender, view, scroller } = setup(virtual);
  const viewport = scroller.current!;
  const answer = getByText("Answer");
  viewport.scrollTop = 260;
  rerender(view(true));
  const history = track(getByText("Earlier message"));
  const exit = track(container.querySelector(".work-exit"));
  const ink = track(container.querySelector(".work-exit-rows"));
  const title = track(getByText("Summary"));
  expect(history.frames).toEqual([{ translate: "0 -102px" }, { translate: "0 0" }]);
  expect(history.timing).toEqual({ ...exit.timing, composite: "add" });
  expect(ink.timing).toEqual(exit.timing);
  expect(title.timing).toEqual(exit.timing);
  expect(ink.frames).toEqual([{ maskPosition: "0 -140px" }, { maskPosition: "0 0" }]);
  expect(exit.frames[0]?.height).toBe("0px");
  expect(exit.frames[1]).toMatchObject({ opacity: 0, offset: title.frames[1]?.offset });
  expect(title.frames[1]?.opacity).toBe(0);
  expect(title.frames.at(-1)?.opacity).toBe(1);
  expect(animate.mock.contexts).not.toContain(answer);
  expect(getByText("Answer")).toBe(answer);
  exit.motion.onfinish?.call(exit.motion, new Event("finish") as AnimationPlaybackEvent);
  expect(cancel).toHaveBeenCalledTimes(4);
  expect(container.querySelector(".work-exit")).toBeNull();
});

it("settles the scroll range first and moves the answer only the remaining distance", () => {
  const { container, rerender, view, scroller } = setup(false);
  const viewport = scroller.current;
  if (!viewport) throw new Error("Missing thread viewport");
  viewport.scrollTop = 60;
  rerender(view(true));
  const { frames } = track(container.querySelector(".work-exit"));
  expect(frames.at(0)?.height).toBe("42px");
  expect(frames.at(-1)?.height).toBe("0px");
  expect(track(container.querySelector(".col > :first-child")).frames[0]?.translate).toBe("0 -60px");
  expect(container.querySelector<HTMLElement>(".work-exit-rows")?.style.top).toBe("-60px");
  rerender(view(true, true, true));
  expect(cancel).toHaveBeenCalledTimes(4);
  expect(container.querySelector(".work-exit")).toBeNull();
});

it("keeps the shrinking space without reconnecting embedded media", () => {
  const { container, getByText, rerender, view } = setup(false);
  const video = document.createElement("video");
  getByText("progress").append(video);
  rerender(view(true));
  expect(container.querySelector(".work-exit")).not.toBeNull();
  expect(video.isConnected).toBe(false);
});

it("limits the sweep to one screen when only the end of a tall virtual run is mounted", () => {
  const { container, rerender, view, scroller } = setup(true, true);
  const viewport = scroller.current;
  if (!viewport) throw new Error("Missing thread viewport");
  viewport.scrollTop = 500;
  rerender(view(true));
  const { frames, motion } = track(container.querySelector(".work-exit"));
  expect(frames.at(0)?.height).toBe("0px");
  const outgoing = container.querySelector<HTMLElement>(".work-exit-rows");
  expect(outgoing?.textContent).toBe("step");
  expect(outgoing?.style.top).toBe("-102px");
  expect(track(outgoing).frames[0]?.maskPosition).toBe("0 -118px");
  expect(outgoing?.style.getPropertyValue("--work-cover")).toBe("140px");
  motion.onfinish?.call(motion, new Event("finish") as AnimationPlaybackEvent);
  expect(container.querySelector(".work-exit")).toBeNull();
  expect(cancel).toHaveBeenCalledTimes(3);
});
