// @vitest-environment happy-dom

import { compileGenuiDsl } from "@ramulus/core";
import { describe, expect, it } from "vitest";

function mount(source: string, initial: Record<string, unknown> = {}) {
  const { html } = compileGenuiDsl(source);
  const store = new Map<string, unknown>(Object.entries(initial));
  const state = {
    get: (k: string, fallback?: unknown) => (store.has(k) ? store.get(k) : fallback),
    set: (k: string, v: unknown) => void store.set(k, v),
    remove: (k: string) => void store.delete(k),
    clear: () => store.clear(),
    all: () => Object.fromEntries(store),
  };
  (window as unknown as { ramulus?: unknown }).ramulus = { state };
  const host = document.createElement("div");
  // Test-only: mount the compiler's own trusted output, the same way the sandboxed iframe does.
  host.innerHTML = html.replace(/<script>[\s\S]*<\/script>/, "");
  document.body.appendChild(host);
  const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1];
  if (script) new Function(script)();
  return { host, store };
}

describe("genui:dsl fixed runtime", () => {
  it("checklist toggles, persists, and marks the count badge when all are checked", () => {
    const { host, store } = mount('<Checklist title="Tasks" items="A|B" state="tasks" />');
    const boxes = [...host.querySelectorAll<HTMLInputElement>("[data-rm-dsl-check]")];
    const count = host.querySelector("[data-rm-dsl-count]")!;
    expect(count.textContent).toBe("0/2");
    boxes[0]!.click();
    expect(count.textContent).toBe("1/2");
    expect(store.get("dsl.tasks")).toEqual([0]);
    boxes[1]!.click();
    expect(count.textContent).toBe("2/2");
    expect(count.className).toContain("is-ok");
    expect(store.get("dsl.tasks")).toEqual([0, 1]);
  });

  it("checklist restores a saved selection", () => {
    const { host } = mount('<Checklist items="A|B|C" state="tasks" />', { "dsl.tasks": [1] });
    const boxes = [...host.querySelectorAll<HTMLInputElement>("[data-rm-dsl-check]")];
    expect(boxes.map((b) => b.checked)).toEqual([false, true, false]);
    expect(host.querySelector("[data-rm-dsl-count]")!.textContent).toBe("1/3");
  });

  it("slider restores saved value, writes on input, and keeps the unit in the readout", () => {
    const { host, store } = mount('<Slider label="S" min="1" max="8" value="4" state="servings" unit="份" />');
    const input = host.querySelector<HTMLInputElement>("input.rm-range")!;
    const out = host.querySelector("[data-rm-dsl-out]")!;
    expect(out.textContent).toBe("4份");
    expect(host.querySelector("[data-rm-dsl-unit]")?.getAttribute("data-rm-dsl-unit")).toBe("份");
    input.value = "6";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(store.get("dsl.servings")).toBe("6");
    expect(out.textContent).toBe("6份");
    const restored = mount('<Slider label="S" min="1" max="8" value="4" state="servings" unit="份" />', {
      "dsl.servings": "6",
    });
    expect(restored.host.querySelector<HTMLInputElement>("input.rm-range")!.value).toBe("6");
    expect(restored.host.querySelector("[data-rm-dsl-out]")!.textContent).toBe("6份");
  });

  it("segmented ignores an unknown saved value and click updates state", () => {
    const stale = mount('<Segmented label="View" options="Day|Week" value="Day" state="view" />', {
      "dsl.view": "Nope",
    });
    const staleButtons = [...stale.host.querySelectorAll<HTMLButtonElement>("button[data-rm-dsl-seg-opt]")];
    expect(staleButtons.map((b) => b.getAttribute("aria-pressed"))).toEqual(["true", "false"]);
    staleButtons[1]!.click();
    expect(stale.store.get("dsl.view")).toBe("Week");
    expect(staleButtons.map((b) => b.getAttribute("aria-pressed"))).toEqual(["false", "true"]);
  });
});
