import { fireEvent } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { dispatchNativeKeyboardEvent } from "../shell/keyboard.ts";
import { observeThreadTouch } from "./thread-touch.ts";

it("accumulates a slow vertical drag without treating a tap, sideways pan or pinch as scrolling", () => {
  const scroll = document.createElement("div");
  const onUp = vi.fn();
  const onDown = vi.fn();
  const stop = observeThreadTouch(scroll, { dismissKeyboard: () => false, onUp, onDown });
  const start = () => fireEvent.touchStart(scroll, { touches: [{ clientX: 0, clientY: 0 }] });
  const move = (clientX: number, clientY: number) => fireEvent.touchMove(scroll, { touches: [{ clientX, clientY }] });
  start();
  move(1, 4);
  start();
  move(60, 3);
  move(60, 13);
  start();
  fireEvent.touchStart(scroll, {
    touches: [
      { clientX: 0, clientY: 10 },
      { clientX: 30, clientY: 10 },
    ],
  });
  move(0, 50);
  expect(onUp).not.toHaveBeenCalled();
  start();
  for (let y = 1; y <= 10; y++) move(0, y);
  expect(onUp).toHaveBeenCalledOnce();
  expect(onDown).not.toHaveBeenCalled();
  for (let y = 9; y >= 0; y--) move(0, y);
  expect(onDown).toHaveBeenCalledOnce();
  stop();
});

it("leaves a tool output in control until the swipe reaches its edge", () => {
  const scroll = document.createElement("div");
  const output = document.createElement("div");
  output.style.overflowY = "auto";
  scroll.append(output);
  document.body.append(scroll);
  Object.defineProperties(output, { clientHeight: { value: 100 }, scrollHeight: { value: 320 } });
  const onDown = vi.fn();
  const stop = observeThreadTouch(scroll, { dismissKeyboard: () => false, onDown });
  try {
    fireEvent.touchStart(output, { touches: [{ clientX: 0, clientY: 100 }] });
    fireEvent.touchMove(output, { touches: [{ clientX: 0, clientY: 80 }] });
    expect(onDown).not.toHaveBeenCalled();
    output.scrollTop = 220;
    fireEvent.touchMove(output, { touches: [{ clientX: 0, clientY: 60 }] });
    expect(onDown).toHaveBeenCalledOnce();
  } finally {
    stop();
    scroll.remove();
  }
});

it.each(["conv", "companion-talk-stage"])("only dismisses the %s keyboard for an enabled downward swipe", (stage) => {
  const root = document.createElement("div");
  root.className = stage;
  root.innerHTML = '<div class="scroll"><div style="overflow-y: auto"></div></div><textarea></textarea>';
  document.body.append(root);
  const scroll = root.querySelector<HTMLElement>(".scroll")!;
  const nested = scroll.firstElementChild as HTMLElement;
  const field = root.querySelector("textarea")!;
  const onUp = vi.fn();
  let enabled = false;
  const stop = observeThreadTouch(scroll, { dismissKeyboard: () => enabled, onUp });
  const swipe = (clientX: number, clientY: number) => {
    fireEvent.touchStart(nested, { touches: [{ clientX: 0, clientY: 0 }] });
    fireEvent.touchMove(nested, { touches: [{ clientX, clientY }] });
    fireEvent.touchEnd(nested);
  };
  try {
    field.focus();
    dispatchNativeKeyboardEvent({ height: 320, durationMs: 0, phase: "open" });
    swipe(0, 60);
    expect(onUp).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(field);
    enabled = true;
    swipe(90, 40);
    Object.defineProperties(nested, { clientHeight: { value: 100 }, scrollHeight: { value: 320 } });
    nested.scrollTop = 120;
    swipe(0, 60);
    expect(onUp).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(field);
    nested.scrollTop = 0;
    swipe(0, 60);
    expect(document.activeElement).not.toBe(field);
    expect(onUp).toHaveBeenCalledTimes(2);
  } finally {
    stop();
    dispatchNativeKeyboardEvent({ height: 0, durationMs: 0, phase: "closed" });
    root.remove();
  }
});
