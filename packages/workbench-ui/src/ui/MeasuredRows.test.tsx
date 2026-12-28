import { cleanup, fireEvent, render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MeasuredRows, rowWindow } from "./MeasuredRows.tsx";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function List({ count, target, gap }: { count: number; target?: string; gap?: "text" | "empty" | "flex" }) {
  const parent = useRef<HTMLDivElement>(null);
  return (
    <div style={{ overflowY: "auto" }} data-scroll="">
      <div ref={parent} style={gap === "flex" ? { display: "flex", flexDirection: "column", rowGap: 2 } : undefined}>
        <MeasuredRows
          parent={parent}
          items={Array.from({ length: count }, (_, i) => String(i))}
          estimate={40}
          rowKey={(id) => id}
          target={target}
          render={(id, i) =>
            gap === "empty" && i === 1 ? null : gap === "text" && i > 2 && i < count - 2 ? (
              <span>{id}</span>
            ) : (
              <button type="button" style={gap === "flex" ? { margin: i % 2 ? "4px 0 6px" : "0 0 18px" } : undefined}>
                {id}
              </button>
            )
          }
        />
      </div>
    </div>
  );
}
describe("nested row windows", () => {
  it("keeps flex margins and gaps in spacers after measured prose and plans leave the viewport", () => {
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(400);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const top = -(this.parentElement?.scrollTop ?? 0);
      return new DOMRect(0, top, 400, this.tagName === "BUTTON" ? 40 : 200);
    });
    const view = render(<List count={100} gap="flex" />);
    const scroller = view.container.querySelector<HTMLElement>("[data-scroll]")!;
    scroller.scrollTop = 800;
    fireEvent.scroll(scroller);
    const spacer = scroller.querySelector<HTMLElement>("[data-row-spacer]")!;
    // Row zero stays mounted for Tab. Omitted rows alternate between
    // a nested plan and prose and the following gap is provided by flex.
    const end = Number(spacer.nextElementSibling?.textContent);
    expect(end).toBeGreaterThan(2);
    let height = -2;
    for (let i = 1; i < end; i++) height += 40 + (i % 2 ? 10 : 18) + 2;
    expect(spacer.style.height).toBe(`${height}px`);
  });
  it.each([100, 1000])("keeps the same visible and overscan budget for %i variable rows", (count) => {
    const offsets = [0];
    for (let i = 0; i < count; i++) offsets.push(offsets[i]! + (i % 2 ? 60 : 40));
    expect(rowWindow(offsets, 1000, 400)).toEqual({ start: 11, end: 36 });
    expect(rowWindow(offsets, offsets[count]! - 400, 400).end).toBe(count);
  });
  it("keeps a keyboard entry point at both ends after scrolling away", () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return new DOMRect(0, this.hasAttribute("data-scroll") ? 0 : -(this.parentElement?.scrollTop ?? 0), 400, 400);
    });
    const view = render(<List count={1000} target="998" />);
    const scroller = view.container.querySelector<HTMLElement>("[data-scroll]")!;
    scroller.scrollTop = 20_000;
    fireEvent.scroll(scroller);
    const buttons = view.container.querySelectorAll("button");
    expect(buttons[0]?.textContent).toBe("0");
    expect(buttons[buttons.length - 1]?.textContent).toBe("999");
    expect(buttons.length).toBeLessThan(40);
  });

  it("keeps a cross-list selection mounted through scrolling and releases it on collapse", () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return new DOMRect(0, this.hasAttribute("data-scroll") ? 0 : -(this.parentElement?.scrollTop ?? 0), 400, 400);
    });
    const view = render(
      <>
        <List count={100} />
        <List count={100} />
        <span>outside</span>
      </>,
    );
    const selection = document.getSelection()!;
    const range = document.createRange();
    range.setStart(view.getAllByText("3")[0]!.firstChild!, 0);
    range.setEnd(view.getByText("outside").firstChild!, 3);
    try {
      selection.removeAllRanges();
      selection.addRange(range);
      fireEvent(document, new Event("selectionchange"));
      expect(view.getAllByText("74")).toHaveLength(2);
      const scroller = view.container.querySelector<HTMLElement>("[data-scroll]")!;
      scroller.scrollTop = 2000;
      fireEvent.scroll(scroller);
      expect(view.getAllByText("3")).toHaveLength(2);
      expect(view.getAllByText("74")).toHaveLength(2);
    } finally {
      selection.removeAllRanges();
      fireEvent(document, new Event("selectionchange"));
    }
    expect(view.queryAllByText("74")).toHaveLength(0);
    expect(view.container.querySelectorAll("button").length).toBeLessThan(75);
  });

  it("materializes a gap of noninteractive rows before default Tab in either direction", () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, 0, 400, 400));
    const view = render(<List count={100} gap="text" />);
    const from = view.getByText("2");
    from.focus();
    expect(view.queryByText("98")).toBeNull();
    expect(fireEvent.keyDown(from, { key: "Tab" })).toBe(true);
    const next = view.getByText("98");
    fireEvent.focusOut(from, { relatedTarget: next });
    expect(next.isConnected).toBe(true);
    next.focus();
    fireEvent(document, new Event("selectionchange"));
    expect(document.activeElement).toBe(next);
    expect(view.queryByText("58")).toBeNull();
    expect(fireEvent.keyDown(next, { key: "Tab", shiftKey: true })).toBe(true);
    expect(view.getByText("58")).toBeTruthy();
  });

  it("limits select-all expansion to visible lists outside editing controls", () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, 0, 400, 400));
    const view = render(
      <>
        <List count={100} />
        <div aria-hidden="true">
          <List count={100} />
        </div>
      </>,
    );
    const row = view.getAllByText("3")[0]!;
    row.setAttribute("contenteditable", "plaintext-only");
    fireEvent.keyDown(row, { key: "a", metaKey: true });
    expect(view.queryByText("74")).toBeNull();
    row.removeAttribute("contenteditable");
    fireEvent.keyDown(document.body, { key: "a", ctrlKey: true });
    expect(view.getAllByText("74")).toHaveLength(1);
    fireEvent(document, new Event("selectionchange"));
    expect(view.queryByText("74")).toBeNull();
  });

  it("releases an offscreen arrival when its marker expires without another scroll", () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return new DOMRect(0, this.hasAttribute("data-scroll") ? 0 : -(this.parentElement?.scrollTop ?? 0), 400, 400);
    });
    const items = Array.from({ length: 1000 }, (_, i) => String(i));
    const rowKey = (id: string) => id;
    function Group({ fresh }: { fresh: Set<string> }) {
      const parent = useRef<HTMLDivElement>(null);
      return (
        <div style={{ overflowY: "auto" }} data-scroll="">
          <div ref={parent}>
            <MeasuredRows
              parent={parent}
              items={items}
              rowKey={rowKey}
              estimate={40}
              freshIds={fresh}
              render={(id) => <div data-fresh={fresh.has(id) || undefined}>{id}</div>}
            />
          </div>
        </div>
      );
    }
    const view = render(<Group fresh={new Set(["3"])} />);
    const scroller = view.container.querySelector<HTMLElement>("[data-scroll]")!;
    const row = view.getByText("3");
    scroller.scrollTop = 20_000;
    fireEvent.scroll(scroller);
    expect(view.getByText("3")).toBe(row);
    view.rerender(<Group fresh={new Set()} />);
    expect(view.queryByText("3")).toBeNull();
    expect(view.getByText("500")).toBeTruthy();
  });

  it("retains focus when a sibling renders no element", () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return new DOMRect(0, this.hasAttribute("data-scroll") ? 0 : -(this.parentElement?.scrollTop ?? 0), 400, 400);
    });
    const view = render(<List count={100} gap="empty" />);
    const scroller = view.container.querySelector<HTMLElement>("[data-scroll]")!;
    const focus = view.getByText("3");
    focus.focus();
    scroller.scrollTop = 2000;
    fireEvent.scroll(scroller);
    expect(document.activeElement).toBe(focus);
    expect(view.container.querySelectorAll("button").length).toBeLessThan(40);
    focus.blur();
    fireEvent.scroll(scroller);
    expect(view.queryByText("3")).toBeNull();
  });

  it("keeps a remote find target and focused row through scrolling and drops retired keys", () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return new DOMRect(0, this.hasAttribute("data-scroll") ? 0 : -(this.parentElement?.scrollTop ?? 0), 400, 400);
    });
    const view = render(<List count={1000} target="998" />);
    const scroller = view.container.querySelector<HTMLElement>("[data-scroll]")!;
    const focus = view.getByText("3");
    focus.focus();
    const target = view.getByText("998");
    const loaded = view.getByText("7");
    loaded.setAttribute("data-retain-row", "");
    scroller.scrollTop = 20_000;
    fireEvent.scroll(scroller);
    expect(view.getByText("500")).toBeTruthy();
    expect(view.getByText("998")).toBe(target);
    expect(view.getByText("7")).toBe(loaded);
    expect(document.activeElement).toBe(focus);
    expect(view.container.querySelectorAll("button").length).toBeLessThan(40);
    view.rerender(<List count={10} />);
    expect(view.queryByText("998")).toBeNull();
    expect(view.container.querySelectorAll("button")).toHaveLength(10);
    expect(view.container.querySelector("[data-row-spacer]")).toBeNull();
  });
});
