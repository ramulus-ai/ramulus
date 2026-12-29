// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { compileReactArtifact, MICRO_REACT_RUNTIME_JS } from "./react-sandbox.ts";

// Use a private runtime scope so preview globals never replace the test runner's React.
function mountPreview(children: string) {
  const compiled = compileReactArtifact(`
    function Field({ name }) {
      const [value, setValue] = React.useState("");
      React.useEffect(() => {
        events.push("mount " + name);
        return () => events.push("cleanup " + name);
      }, []);
      return <input name={name} value={value} onChange={e => setValue(e.target.value)} />;
    }
    export default function App() {
      const [show, setShow] = React.useState(false);
      return <div><button onClick={() => setShow(!show)}>Toggle</button>${children}</div>;
    }
  `);
  const runtime = {};
  new Function("window", MICRO_REACT_RUNTIME_JS)(runtime);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const events: string[] = [];
  const root = new Function(
    "runtime",
    "container",
    "events",
    `const { React, Fragment, h, createRoot } = runtime;
     ${compiled.code}
     const root = createRoot(container);
     root.render(h(${compiled.rootExpr}, null));
     return root;`,
  )(runtime, container, events) as { unmount(): void };
  return {
    container,
    events,
    async toggle() {
      container.querySelector("button")!.click();
      await Promise.resolve();
    },
    unmount() {
      root.unmount();
      container.remove();
    },
  };
}

async function typeIn(input: HTMLInputElement, value: string) {
  input.focus();
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await Promise.resolve();
}

describe("JSX preview reconciliation", () => {
  it.each([
    ["false", '{show && <Field name="A" />}<Field name="B" />'],
    ["null inside nested fragments", '<><>{show ? <Field name="A" /> : null}<Field name="B" /></></><i />'],
    ["undefined", '{show ? <Field name="A" /> : undefined}<Field name="B" />'],
    ["nested list", '{(show ? ["A"] : []).map(name => <Field name={name} />)}<Field name="B" />'],
    ["explicit keys", '{show && <Field key="a" name="A" />}<Field key="b" name="B" />'],
  ])("keeps an existing field in its own slot across repeated toggles with %s", async (_, children) => {
    const { container, events, toggle, unmount } = mountPreview(children);
    const fields = () => Array.from(container.querySelectorAll("input"));
    try {
      const b = fields()[0]!;
      await typeIn(b, "draft B");
      for (let i = 0; i < 2; i++) {
        b.focus();
        b.setSelectionRange(1, 4);
        await toggle();
        expect(fields().map((input) => [input.name, input.value])).toEqual([
          ["A", ""],
          ["B", "draft B"],
        ]);
        expect(fields()[1]).toBe(b);
        expect(document.activeElement).toBe(b);
        expect([b.selectionStart, b.selectionEnd]).toEqual([1, 4]);
        await typeIn(fields()[0]!, "draft A");
        await toggle();
        expect(fields()).toHaveLength(1);
        expect(fields()[0]).toBe(b);
        expect(b.value).toBe("draft B");
      }
      expect(events).toEqual(["mount B", "mount A", "cleanup A", "mount A", "cleanup A"]);
    } finally {
      unmount();
    }
    expect(events.at(-1)).toBe("cleanup B");
  });

  it("preserves keyed sibling state across reordering and cleans up only removed elements", async () => {
    const { container, events, toggle, unmount } = mountPreview(
      '{(show ? ["B", "A"] : ["A", "B"]).map(name => <Field key={name} name={name} />)}',
    );
    try {
      const b = container.querySelector<HTMLInputElement>('[name="B"]')!;
      await typeIn(b, "saved");
      await toggle();
      expect(container.querySelector("input")).toBe(b);
      expect(b.value).toBe("saved");
      expect(events).toEqual(["mount A", "mount B"]);
    } finally {
      unmount();
    }
    expect(events.slice(2)).toEqual(["cleanup B", "cleanup A"]);
  });
});
