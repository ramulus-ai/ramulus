import type { ComputerStreamConnection } from "@ramulus/client";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { type GuideUpdate, useViewerAnnotations, ViewerAnnotations } from "./ViewerAnnotations.tsx";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it("draws all six guide marks at fitted coordinates and never loads external SVG paints", () => {
  const marks = (["circle", "rect", "highlight", "arrow", "label", "confirm_ring"] as const).map((kind) => ({
    id: kind,
    kind,
    nx: 0.3,
    ny: 0.5,
    color: "url(https://example.invalid)",
    label: "Open",
  }));
  const { container, getByText } = render(<ViewerAnnotations marks={marks} width={800} height={400} />);
  const circle = container.querySelector("circle");
  expect(circle?.getAttribute("cx")).toBe("240");
  expect(circle?.getAttribute("cy")).toBe("200");
  expect(container.querySelectorAll("rect")).toHaveLength(3);
  expect(container.querySelectorAll("line")).toHaveLength(1);
  expect(container.querySelectorAll(".comp-guide-countdown")).toHaveLength(1);
  expect(getByText("Open")).toBeTruthy();
  expect(container.innerHTML).not.toContain("url(");
});

it("limits guides to the visible stream, expires each mark, clears IDs and discards stale geometry", () => {
  vi.useFakeTimers();
  const sendControl = vi.fn(async () => {});
  const stream = { current: { sendControl } as unknown as ComputerStreamConnection };
  const receive = { current: null as ((update: GuideUpdate) => void) | null };
  function View({ epoch }: { epoch: number }) {
    const marks = useViewerAnnotations(stream, receive, "shown", epoch);
    return <ViewerAnnotations marks={marks} width={800} height={400} />;
  }
  const { container, rerender, unmount } = render(<View epoch={1} />);
  const draw = (id: string, ttlMs: number, replace = false) =>
    act(() =>
      receive.current?.({
        type: "overlay.annotations.upsert",
        annotations: [{ id, kind: "circle", nx: 0.5, ny: 0.4, ttlMs, geometryEpoch: 1 }],
        replace,
      }),
    );
  const count = () => container.querySelectorAll("circle").length;
  expect(sendControl).toHaveBeenCalledWith({ type: "overlay.viewer", geometryEpoch: 1, active: true });
  draw("a", 50);
  draw("b", 0);
  draw("b", 0);
  expect(count()).toBe(2);
  act(() => {
    vi.advanceTimersByTime(51);
  });
  expect(count()).toBe(1);
  act(() => receive.current?.({ type: "overlay.annotations.clear", ids: ["b"] }));
  expect(count()).toBe(0);
  draw("a", 0);
  draw("b", 0, true);
  expect(count()).toBe(1);
  act(() => {
    vi.advanceTimersByTime(5000);
  });
  expect(count()).toBe(0);
  draw("a", 0);
  rerender(<View epoch={2} />);
  draw("stale", 100);
  expect(count()).toBe(0);
  unmount();
  expect(receive.current).toBeNull();
  expect(sendControl).toHaveBeenLastCalledWith({ type: "overlay.viewer", geometryEpoch: 2, active: false });
});
