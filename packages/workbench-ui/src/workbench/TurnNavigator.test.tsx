import { type ConversationState, createResourceCache, type HostStore } from "@ramulus/client";
import type { Item, Turn } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HostContext } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import type { ShellApi } from "../shell/api.ts";
import { ShellContext } from "../shell/context.ts";
import { turnPreview } from "./model/turn-navigation.ts";
import { TurnNavigator } from "./TurnNavigator.tsx";

const agentId = "reader";
function page(...indices: number[]): ConversationState {
  const turns = indices.map(
    (index): Turn => ({
      id: `turn-${index}`,
      index,
      agentId,
      status: "completed",
      startedAt: 1,
      endedAt: 2,
      message: null,
    }),
  );
  const items = turns.flatMap(({ id: turnId, index }): Item[] => {
    const base = { turnId, agentId, createdAt: 1 };
    return [
      { ...base, id: `q-${index}`, kind: "user_message", text: `Question ${index}`, order: 0, mentions: [] },
      { ...base, id: `a-${index}`, kind: "agent_message", text: `**Answer ${index}**`, order: 1, streaming: false },
    ];
  });
  return { status: "ready", turns, items, error: null };
}

function setup(conversation = page(1, 2, 3), live = true, scope = "host:a") {
  const read = vi.fn(async (_id: string, options: { aroundTurn: number }) => page(options.aroundTurn));
  const host = {
    client: { conversation: read },
    resources: createResourceCache(),
    getConversation: () => conversation,
    subscribe: () => () => {},
  } as unknown as HostStore;
  const toast = vi.fn();
  const shell = { overlays: { toast } } as unknown as ShellApi;
  const onJump = vi.fn();
  const i18n = createI18n("en");
  const view = (data: ConversationState) => (
    <HostContext.Provider value={host}>
      <ShellContext.Provider value={shell}>
        <I18nProvider i18n={i18n}>
          <TurnNavigator agentId={agentId} scope={scope} conversation={data} reading={2} live={live} onJump={onJump} />
        </I18nProvider>
      </ShellContext.Provider>
    </HostContext.Provider>
  );
  const { container, unmount, rerender } = render(view(conversation));
  const tick = (n: number) => container.querySelector<HTMLButtonElement>(`.turn-tick[data-index="${n}"]`)!;
  const hover = (n: number) => fireEvent.pointerOver(tick(n), { pointerType: "mouse" });
  return {
    container,
    read,
    toast,
    onJump,
    tick,
    hover,
    unmount,
    update: (data: ConversationState) => rerender(view(data)),
  };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("conversation turn navigator", () => {
  it("uses only the opening prompt and last public reply, ignoring steers, reasoning and nested output", () => {
    const { turns, items } = page(1, 2);
    const base = { turnId: "turn-1", agentId, createdAt: 1, order: 2 };
    items.push(
      { ...base, id: "steer", kind: "user_message", text: "Another user input", mentions: [] },
      { ...base, id: "answer", kind: "agent_message", text: "## Final\n\n- **One**\n- Two\n- Three", streaming: false },
      { ...base, id: "nested", kind: "agent_message", text: "Nested output", subagentId: "sub", streaming: false },
      { ...base, id: "private", kind: "reasoning", text: "Private", streaming: false },
    );
    expect(turnPreview(turns[0]!, items)).toMatchObject({ question: "Question 1", answer: "Final\nOne\nTwo" });
  });

  it("previews locally, persists only the turn reference, and removes the dot when unbookmarked", () => {
    const first = setup();
    first.hover(1);
    expect(first.tick(2).getAttribute("aria-current")).toBe("location");
    expect(screen.getByText("Answer 1")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Bookmark this turn" }));
    expect(first.tick(1).hasAttribute("data-saved")).toBe(true);
    expect(first.read).not.toHaveBeenCalled();
    expect(first.onJump).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem("ramulus.turn-bookmarks.v1:host:a")!)).toEqual([[1, "turn-1"]]);
    first.unmount();
    const other = setup(undefined, true, "host:b");
    expect(other.tick(1).hasAttribute("data-saved")).toBe(false);
    other.unmount();
    const reopened = setup();
    expect(reopened.tick(1).hasAttribute("data-saved")).toBe(true);
    reopened.hover(1);
    fireEvent.click(screen.getByRole("button", { name: "Remove bookmark" }));
    expect(reopened.tick(1).hasAttribute("data-saved")).toBe(false);
    expect(localStorage.getItem("ramulus.turn-bookmarks.v1:host:a")).toBeNull();
  });

  it("keeps the reader usable when a bookmark cannot be written", () => {
    localStorage.setItem("ramulus.turn-bookmarks.v1:host:a", "invalid");
    const { hover, tick, toast, onJump } = setup();
    hover(3);
    vi.stubGlobal("localStorage", {
      getItem: () => null,
      setItem: () => {
        throw new Error("Quota");
      },
    });
    fireEvent.click(screen.getByRole("button", { name: "Bookmark this turn" }));
    expect(toast).toHaveBeenCalledOnce();
    expect(tick(3).hasAttribute("data-saved")).toBe(false);
    fireEvent.click(tick(3));
    expect(onJump).toHaveBeenCalledWith(3);
  });

  it("shows the known question above a skeleton until a reply arrives", () => {
    const running = page(1, 2);
    running.turns[1]!.status = "running";
    running.items.pop();
    const { hover, container, update, read } = setup(running);
    hover(2);
    expect(screen.getByText("Question 2")).toBeTruthy();
    expect(container.querySelectorAll(".skel")).toHaveLength(3);
    update(page(1, 2));
    expect(container.querySelector(".skel")).toBeNull();
    expect(screen.getByText("Answer 2")).toBeTruthy();
    expect(read).not.toHaveBeenCalled();
  });

  it("replaces a running placeholder with the current stream and stops waiting when offline", () => {
    const running = page(1, 2);
    running.turns[1]!.status = "running";
    const reply = running.items.at(-1)!;
    if (reply.kind !== "agent_message") throw new Error("Expected an agent message");
    reply.text = "";
    reply.streaming = true;
    const offline = setup(running, false);
    offline.hover(2);
    expect(screen.getByText("Disconnected")).toBeTruthy();
    expect(offline.container.querySelector(".skel")).toBeNull();
    offline.unmount();
    const reader = setup(running);
    reader.hover(2);
    expect(reader.container.querySelectorAll(".skel")).toHaveLength(3);
    running.items = [...running.items.slice(0, -1), { ...reply, text: "**Streaming**" }];
    reader.update({ ...running });
    expect(screen.getByText("Streaming")).toBeTruthy();
    expect(reader.read).not.toHaveBeenCalled();
  });

  it("defers cold reads, cancels a sweep and reuses a warm excerpt without moving the thread", async () => {
    vi.useFakeTimers();
    const { hover, container, read, onJump } = setup(page(4, 5));
    hover(1);
    expect(container.querySelectorAll(".skel")).toHaveLength(4);
    hover(4);
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(read).not.toHaveBeenCalled();
    hover(2);
    await act(() => vi.advanceTimersByTimeAsync(160));
    expect(read).toHaveBeenCalledWith(agentId, expect.objectContaining({ aroundTurn: 2, limit: 1, compact: true }));
    expect(screen.getByText("Answer 2")).toBeTruthy();
    hover(4);
    hover(2);
    expect(screen.getByText("Question 2")).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(160));
    expect(read).toHaveBeenCalledOnce();
    expect(onJump).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Answer 2"));
    expect(onJump).toHaveBeenCalledWith(2);
  });

  it("recovers from an unavailable historical preview when reopened", async () => {
    const { read, hover } = setup(page(3));
    read.mockRejectedValueOnce(new Error("No page"));
    hover(1);
    expect(await screen.findByText("Preview unavailable")).toBeTruthy();
    hover(3);
    hover(1);
    expect(await screen.findByText("Answer 1")).toBeTruthy();
  });

  it("disables missing turns offline and still navigates loaded turns", () => {
    const { hover, tick, read, onJump } = setup(page(3, 4), false);
    hover(1);
    expect(tick(1).getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(tick(1));
    expect(onJump).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    fireEvent.click(tick(3));
    expect(onJump).toHaveBeenCalledWith(3);
  });

  it("supports roving keyboard focus, Escape and touch navigation at both ends", () => {
    const { container, tick, onJump } = setup();
    act(() => tick(2).focus());
    fireEvent.keyDown(tick(2), { key: "Home" });
    expect(document.activeElement).toBe(tick(1));
    fireEvent.keyDown(tick(1), { key: "ArrowDown" });
    expect(document.activeElement).toBe(tick(2));
    fireEvent.keyDown(tick(2), { key: "End" });
    expect(document.activeElement).toBe(tick(3));
    fireEvent.keyDown(tick(3), { key: "Escape" });
    expect(screen.getByRole("navigation").dataset.open).toBe("false");
    fireEvent.keyDown(tick(3), { key: "ArrowUp" });
    expect(document.activeElement).toBe(tick(2));
    fireEvent.keyDown(tick(2), { key: "Escape" });
    fireEvent.click(container.querySelector(".turn-handle")!);
    const prev = screen.getByRole("button", { name: "Previous turn" }) as HTMLButtonElement;
    const next = screen.getByRole("button", { name: "Next turn" }) as HTMLButtonElement;
    fireEvent.click(prev);
    fireEvent.blur(prev, { relatedTarget: null });
    expect(prev.disabled).toBe(true);
    expect(screen.getByText("Question 1")).toBeTruthy();
    fireEvent.click(next);
    fireEvent.click(next);
    expect(next.disabled).toBe(true);
    fireEvent.click(screen.getByText("Answer 3"));
    expect(onJump).toHaveBeenCalledWith(3);
  });

  it("opens the touch preview from the handle with a keyboard and leaves the slider keys native", () => {
    const { container, onJump } = setup();
    const handle = container.querySelector<HTMLButtonElement>(".turn-handle")!;
    act(() => handle.focus());
    fireEvent.keyDown(handle, { key: "ArrowUp" });
    expect(handle.getAttribute("aria-expanded")).toBe("true");
    const range = screen.getByRole("slider") as HTMLInputElement;
    expect(range.value).toBe("1");
    act(() => range.focus());
    expect(fireEvent.keyDown(range, { key: "End" })).toBe(true);
    fireEvent.keyDown(range, { key: "Escape" });
    expect(document.activeElement).toBe(handle);
    expect(handle.getAttribute("aria-expanded")).toBe("false");
    expect(onJump).not.toHaveBeenCalled();
  });

  it("previews on a vertical pull, holds on release and ignores a synthetic click", () => {
    const { container, onJump, read } = setup(page(1, 2, 3, 4));
    const handle = container.querySelector(".turn-handle")!;
    const pointer = { pointerId: 8, pointerType: "touch", isPrimary: true, button: 0 };
    fireEvent.pointerDown(handle, { ...pointer, clientY: 320 });
    fireEvent.pointerMove(handle, { ...pointer, clientY: 316 });
    expect(handle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.pointerMove(handle, { ...pointer, clientY: 290 });
    expect(screen.getByText("Answer 1")).toBeTruthy();
    fireEvent.pointerMove(handle, { ...pointer, clientY: 232 });
    fireEvent.pointerMove(handle, { ...pointer, clientY: 280 });
    expect(screen.getByText("Answer 3")).toBeTruthy();
    fireEvent.pointerUp(handle, pointer);
    fireEvent.lostPointerCapture(handle, pointer);
    fireEvent.click(handle, { detail: 1 });
    expect(screen.getByText("Question 3")).toBeTruthy();
    expect(onJump).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Answer 3"));
    expect(onJump).toHaveBeenCalledWith(3);
  });

  it("restores the original preview on cancellation and leaves the subsequent tap usable", () => {
    const { container, onJump } = setup();
    const handle = container.querySelector(".turn-handle")!;
    const pointer = { pointerId: 9, pointerType: "touch", isPrimary: true, button: 0 };
    const pull = () => {
      fireEvent.pointerDown(handle, { ...pointer, clientY: 180 });
      fireEvent.pointerMove(handle, { ...pointer, clientY: 152 });
      expect(screen.getByText("Question 1")).toBeTruthy();
    };
    pull();
    fireEvent.pointerCancel(handle, pointer);
    expect(handle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(handle);
    pull();
    fireEvent.lostPointerCapture(handle, pointer);
    expect(screen.getByText("Question 2")).toBeTruthy();
    expect(onJump).not.toHaveBeenCalled();
    fireEvent.click(handle);
    expect(handle.getAttribute("aria-expanded")).toBe("false");
  });

  it("distinguishes a tap on a grouped bookmark from precise dragging through the same tick", () => {
    localStorage.setItem("ramulus.turn-bookmarks.v1:host:a", JSON.stringify([[12, "turn-12"]]));
    const { container, onJump } = setup(page(1, 2, 12, 13, 42));
    fireEvent.click(container.querySelector(".turn-handle")!);
    const range = screen.getByRole("slider", { name: "Conversation navigation" }) as HTMLInputElement;
    vi.spyOn(container.querySelector(".turn-ruler")!, "getBoundingClientRect").mockReturnValue(
      new DOMRect(43, 420, 256, 20),
    );
    const pointer = { pointerId: 10, isPrimary: true, clientX: 115, clientY: 430 };
    fireEvent.pointerDown(range, pointer);
    fireEvent.change(range, { target: { value: "13" } });
    fireEvent.pointerUp(range, pointer);
    expect(range.value).toBe("12");
    expect(range.getAttribute("aria-valuetext")).toContain("Bookmarked");
    fireEvent.pointerDown(range, { ...pointer, clientX: 180 });
    fireEvent.pointerMove(range, pointer);
    fireEvent.change(range, { target: { value: "13" } });
    fireEvent.pointerUp(range, pointer);
    expect(range.value).toBe("13");
    expect(screen.getByText("Answer 13")).toBeTruthy();
    expect(onJump).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Next turn" }));
    expect(range.value).toBe("14");
    // The dot is inside the thumb, so the browser does not emit a change.
    fireEvent.pointerDown(range, pointer);
    fireEvent.pointerUp(range, pointer);
    expect(range.value).toBe("12");
  });

  it("only reads the settled historical preview when scrubbing a long conversation", async () => {
    vi.useFakeTimers();
    const { container, read, onJump } = setup(page(2, 10000));
    fireEvent.click(container.querySelector(".turn-handle")!);
    const range = screen.getByRole("slider") as HTMLInputElement;
    expect(range.max).toBe("10000");
    expect(container.querySelectorAll(".turn-ruler i").length).toBeLessThan(40);
    for (const target of [19, 310, 7200, 978]) {
      fireEvent.change(range, { target: { value: String(target) } });
      await act(() => vi.advanceTimersByTimeAsync(40));
    }
    expect(read).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(140));
    expect(read).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledWith(agentId, expect.objectContaining({ aroundTurn: 978 }));
    expect(screen.getByText("Answer 978")).toBeTruthy();
    expect(onJump).not.toHaveBeenCalled();
  });

  it("bounds the number of mounted ticks in a long conversation", () => {
    const { container, update } = setup(page(10000));
    expect(container.querySelectorAll(".turn-tick").length).toBeLessThan(30);
    update({ ...page(1, 2), hasNewer: true });
    expect(container.querySelectorAll(".turn-tick").length).toBeGreaterThan(2);
  });
});
