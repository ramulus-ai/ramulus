import { runInNewContext } from "node:vm";
import type { PluginFrame } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { Window as TestWindow } from "happy-dom";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n.tsx";
import * as platform from "../platform-io.ts";
import { connectPage } from "./PluginPage.tsx";
import { PluginView } from "./PluginView.tsx";
import type { PageLoader, PageProgram } from "./page-program.ts";
import template from "./plugin-page.html?raw";

const i18n = createI18n("en");

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function frame(program?: PageProgram) {
  const element = document.createElement("div");
  document.body.appendChild(element);
  const post = vi.fn();
  Object.defineProperty(element, "contentWindow", { value: { postMessage: post } });
  const controller = new AbortController();
  const send = vi.fn(),
    close = vi.fn();
  const port = Object.assign(new EventTarget(), {
    postMessage: send,
    close,
    onmessage: null as null | ((message: { data: unknown }) => void),
  });
  vi.stubGlobal(
    "MessageChannel",
    class {
      port1 = port;
      port2 = { close: vi.fn() };
    },
  );
  const hooks = { ready: vi.fn(), propose: vi.fn(), failed: vi.fn(), program };
  const cancel = connectPage(
    element as unknown as HTMLIFrameElement,
    controller.signal,
    "unique",
    program ? { locale: "en" } : { rows: [["private"]] },
    hooks,
  );
  expect(post.mock.calls[0]?.slice(0, 2)).toEqual(["ramulus-plugin-page-v1", "*"]);
  const receive = (data: unknown) => port.onmessage?.({ data });
  return {
    element,
    port,
    controller,
    send,
    close,
    hooks,
    receive,
    dispose() {
      cancel();
      element.remove();
    },
  };
}

function programFixture(load: PageLoader = async () => ({ code: "private-code" })) {
  const worker = {
    postMessage: vi.fn(),
    terminate: vi.fn(),
    onmessage: null as null | ((message: { data: unknown }) => void),
  };
  const data = { columns: ["Column"], rows: [["sample-row"]], locale: "en" };
  const program = {
    load: vi.fn(load),
    createWorker: vi.fn(() => worker as unknown as Worker),
    data,
  };
  const emit = (child: object) =>
    worker.onmessage?.({
      data: JSON.stringify({ kind: "panel", title: "Overview", key: "private-panel", children: [child] }),
    });
  return { worker, program, emit };
}

const control = { kind: "button", key: "private-control", label: "Next", event: "3" };

it("requires the first validated frame before accepting readiness or an action proposal", async () => {
  const { program, worker } = programFixture();
  const test = frame(program);
  try {
    test.receive("unique");
    await Promise.resolve();
    test.receive("ready");
    test.receive("propose");
    expect(test.hooks.failed).toHaveBeenCalledOnce();
    expect(test.hooks.ready).not.toHaveBeenCalled();
    expect(test.hooks.propose).not.toHaveBeenCalled();
    expect(worker.terminate).toHaveBeenCalledOnce();
  } finally {
    test.dispose();
  }
});

it("binds local program controls to one validated redraw and never forwards code, rows or keys to the port", async () => {
  const { program, worker, emit } = programFixture();
  const test = frame(program);
  try {
    expect(program.load).not.toHaveBeenCalled();
    test.receive("unique");
    await Promise.resolve();
    expect(worker.postMessage.mock.calls).toEqual([
      [{ type: "ramulus-page-worker-v1", code: "private-code", data: program.data }],
    ]);
    expect(test.send).not.toHaveBeenCalled();
    emit(control);
    expect(test.send.mock.calls[0]?.[0].program).toEqual({
      revision: 1,
      root: { kind: "panel", title: "Overview", children: [{ kind: "button", event: "3", label: "Next" }] },
    });
    test.receive("ready");
    test.receive("press:1:3");
    expect(worker.postMessage).toHaveBeenLastCalledWith({ revision: 1, event: 3 });
    emit({ ...control, event: "7", label: "Back" });
    expect(test.send.mock.calls[1]?.[0]).toMatchObject({ program: { revision: 2 } });
    expect(JSON.stringify(test.send.mock.calls)).not.toMatch(/private-|sample-row/);
    expect(test.hooks.propose).not.toHaveBeenCalled();
    expect(test.hooks.failed).not.toHaveBeenCalled();
    test.controller.abort();
    expect(program.load.mock.calls[0]?.[0].aborted).toBe(true);
    expect(worker.terminate).toHaveBeenCalledOnce();
    emit(control);
    test.receive("press:2:7");
    expect(test.send).toHaveBeenCalledTimes(2);
    expect(worker.postMessage).toHaveBeenCalledTimes(2);
  } finally {
    test.dispose();
  }
});

it.each(["press:0:3", "press:1:4", "press:1:3:payload", "press:1:03"])(
  "fails closed on invalid program control %s",
  async (message) => {
    const { program, worker, emit } = programFixture();
    const test = frame(program);
    try {
      test.receive("unique");
      await Promise.resolve();
      emit(control);
      test.receive("ready");
      test.receive(message);
      expect(test.hooks.failed).toHaveBeenCalledOnce();
      expect(worker.postMessage).toHaveBeenCalledOnce();
      expect(worker.terminate).toHaveBeenCalledOnce();
    } finally {
      test.dispose();
    }
  },
);

it("does not load for a stale nonce or start a worker after a cancelled read completes", async () => {
  let finish!: (value: { code: string }) => void;
  const { program } = programFixture(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const stale = frame(program);
  try {
    stale.receive("expired");
    stale.receive("unique");
    expect(stale.hooks.failed).toHaveBeenCalledOnce();
    expect(program.load).not.toHaveBeenCalled();
  } finally {
    stale.dispose();
  }
  const current = frame(program);
  current.receive("unique");
  current.dispose();
  expect(program.load.mock.calls[0]?.[0].aborted).toBe(true);
  finish({ code: "obsolete" });
  await Promise.resolve();
  expect(program.createWorker).not.toHaveBeenCalled();
  expect(current.hooks.failed).not.toHaveBeenCalled();
});

it("falls back and terminates a worker that stalls after an accepted control", async () => {
  vi.useFakeTimers();
  const { program, worker, emit } = programFixture();
  const test = frame(program);
  try {
    test.receive("unique");
    await Promise.resolve();
    emit(control);
    test.receive("ready");
    test.receive("press:1:3");
    vi.advanceTimersByTime(1500);
    expect(test.hooks.failed).toHaveBeenCalledOnce();
    expect(worker.terminate).toHaveBeenCalledOnce();
  } finally {
    test.dispose();
    vi.useRealTimers();
  }
});

it("binds the window before projecting rows and closes on session revocation", () => {
  const test = frame();
  try {
    expect(test.send).not.toHaveBeenCalled();
    test.receive("unique");
    expect(test.send).toHaveBeenCalledWith(expect.objectContaining({ rows: [["private"]] }));
    test.receive("ready");
    test.receive("propose");
    expect(test.hooks.propose).toHaveBeenCalledWith();
    test.controller.abort();
    test.receive("propose");
    expect(test.close).toHaveBeenCalledOnce();
    expect(test.hooks.propose).toHaveBeenCalledOnce();
  } finally {
    test.dispose();
  }
});

it("drops foreign, oversized, early, replayed and fast repeated page messages", () => {
  for (const messages of [
    ["bad"],
    ["x".repeat(65)],
    ["unique", "propose"],
    ["unique", "unique"],
    ["unique", "ready", { actionId: "other" }],
    ["unique", "ready", "propose", "propose"],
  ]) {
    const test = frame();
    try {
      for (const data of messages) test.receive(data);
      expect(test.hooks.failed).toHaveBeenCalledOnce();
      expect(test.close).toHaveBeenCalledOnce();
      expect(test.hooks.propose).toHaveBeenCalledTimes(messages.length === 4 ? 1 : 0);
      expect(test.send).toHaveBeenCalledTimes(messages[0] === "unique" ? 1 : 0);
    } finally {
      test.dispose();
    }
  }
});

it("falls back immediately when the renderer closes its port", () => {
  const test = frame();
  try {
    test.receive("unique");
    test.receive("ready");
    test.port.dispatchEvent(new Event("close"));
    test.port.dispatchEvent(new Event("close"));
    expect(test.hooks.failed).toHaveBeenCalledOnce();
    expect(test.close).toHaveBeenCalledOnce();
  } finally {
    test.dispose();
  }
});

it("bounds silent renderer failure and pauses checks while hidden or suspended", () => {
  vi.useFakeTimers();
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const test = frame();
  try {
    test.receive("unique");
    test.receive("ready");
    test.send.mockClear();
    vi.advanceTimersByTime(1000);
    expect(test.send.mock.calls).toEqual([["ping"]]);
    hidden.mockReturnValue(true);
    document.dispatchEvent(new Event("visibilitychange"));
    vi.advanceTimersByTime(60000);
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event("visibilitychange"));
    vi.advanceTimersByTime(900);
    expect(test.send).toHaveBeenCalledOnce();
    test.receive("pong");
    vi.advanceTimersByTime(1000);
    expect(test.send).toHaveBeenCalledTimes(2);
    vi.setSystemTime(Date.now() + 60000);
    vi.advanceTimersByTime(1200);
    expect(test.hooks.failed).not.toHaveBeenCalled();
    test.receive("pong");
    vi.advanceTimersByTime(1999);
    expect(test.hooks.failed).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(test.hooks.failed).toHaveBeenCalledOnce();
    expect(test.close).toHaveBeenCalledOnce();
    document.dispatchEvent(new Event("visibilitychange"));
    vi.advanceTimersByTime(5000);
    expect(test.send).toHaveBeenCalledTimes(3);
  } finally {
    test.dispose();
    vi.useRealTimers();
  }
});

function isolatedPage(window: TestWindow) {
  const { document } = window;
  // Exercise only the fixed, bundled document script. Data arrives separately
  // over its fake port. This DOM test does not emulate browser CSP or origins.
  document.write(template);
  document.close();
  const script = document.querySelector("script")!;
  Object.defineProperty(document, "currentScript", { value: { nonce: "test" } });
  runInNewContext(script.textContent, { window, document, parent: window });
  const port = {
    postMessage: vi.fn(),
    close: vi.fn(),
    onmessage: null as null | ((message: { data: unknown }) => void),
  };
  const join = new window.MessageEvent("message", { source: window, data: "ramulus-plugin-page-v1" });
  Object.defineProperty(join, "ports", { value: [port] });
  window.dispatchEvent(join);
  return port;
}

it("keeps expansion and detail search local to the original row after sorting identical labels", () => {
  const window = new TestWindow();
  try {
    const { document } = window;
    const port = isolatedPage(window);
    const literal = "<img src=x>";
    port.onmessage?.({
      data: {
        columns: ["File", "Hits"],
        rows: [
          ["index", 7],
          ["index", 2],
          ["index", 2],
        ],
        chartColumn: 1,
        details: [
          [
            { kind: "text", text: literal },
            { kind: "meter", label: "Coverage", value: 10, max: 100 },
          ],
          [{ kind: "badge", label: "Pending", tone: "warning" }],
          [{ kind: "notice", text: "Approved", tone: "success" }],
        ],
        locale: "en",
      },
    });
    const first = () => document.querySelector("tbody")!.querySelector("button")!;
    first().click();
    expect(first().getAttribute("aria-expanded")).toBe("true");
    expect(document.querySelector(".detail")?.textContent).toContain(literal);
    expect(document.querySelector(".detail")?.textContent).toContain("Coverage · 10 / 100");
    expect(document.querySelector("img")).toBeNull();
    document.querySelector("thead")!.querySelectorAll("button")[1]!.click();
    expect(first().getAttribute("aria-expanded")).toBe("false");
    expect(document.querySelectorAll("tbody button")[2]?.getAttribute("aria-expanded")).toBe("true");
    const input = document.querySelector("input")!;
    input.value = "approved";
    input.dispatchEvent(new window.Event("input"));
    expect(document.querySelector("#count")?.textContent).toBe("1 / 3");
    expect(document.querySelector(".notice")?.textContent).toBe("Approved");
    first().click();
    expect(first().getAttribute("aria-expanded")).toBe("false");
    expect(port.postMessage.mock.calls).toEqual([["test"], ["ready"]]);
  } finally {
    window.close();
  }
});

it("keeps the table available when a page worker is unavailable or attempts to render a free-text input", async () => {
  const { program, worker, emit } = programFixture();
  const port = Object.assign(new EventTarget(), {
    postMessage: vi.fn(),
    close: vi.fn(),
    onmessage: null as null | ((message: { data: unknown }) => void),
  });
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal(
    "MessageChannel",
    class {
      port1 = port;
      port2 = { close: vi.fn() };
    },
  );
  vi.spyOn(HTMLIFrameElement.prototype, "contentWindow", "get").mockReturnValue({
    postMessage: vi.fn(),
  } as unknown as Window);
  const active = vi
    .spyOn(platform, "getActivePlatform")
    .mockReturnValue({ kind: "web" } as ReturnType<typeof platform.getActivePlatform>);
  const session = new AbortController();
  const frame: PluginFrame = {
    protocol: 1,
    instance: "view",
    generation: 1,
    revision: 1,
    offlinePage: true,
    root: {
      kind: "webView",
      key: "page",
      program: "page.tsx",
      title: "Records",
      columns: ["Column"],
      rows: [["sample-row"]],
    },
  };
  const view = () => (
    <I18nProvider i18n={i18n}>
      <PluginView
        frame={frame}
        builtin={false}
        disabled={false}
        onInput={() => {}}
        pageSession={session.signal}
        loadProgram={program.load}
      />
    </I18nProvider>
  );
  const page = render(view());
  expect(page.getByText("sample-row")).toBeTruthy();
  expect(page.queryByText("Explore data")).toBeNull();
  active.mockReturnValue({ kind: "web", createPluginPageWorker: program.createWorker } as unknown as ReturnType<
    typeof platform.getActivePlatform
  >);
  page.rerender(view());
  fireEvent.click(page.getByText("Explore data"));
  await waitFor(() => expect(page.container.querySelector("iframe")).toBeTruthy());
  const iframe = page.container.querySelector("iframe")!;
  if (!port.onmessage) fireEvent.load(iframe);
  expect(iframe.srcdoc).not.toMatch(/sample-row|private-code/);
  expect(program.load).not.toHaveBeenCalled();
  const nonce = /script-src 'nonce-([^']+)'/.exec(iframe.srcdoc)?.[1];
  await act(async () => {
    port.onmessage?.({ data: nonce });
  });
  expect(worker.postMessage).toHaveBeenCalledOnce();
  act(() => emit({ kind: "input", key: "i", label: "Name", event: "0", value: "" }));
  expect(port.postMessage).not.toHaveBeenCalled();
  expect(worker.terminate).toHaveBeenCalled();
  expect(page.container.querySelector("iframe, input")).toBeNull();
  expect(page.getByText("sample-row")).toBeTruthy();
  expect(page.getByText("Explore data")).toBeTruthy();
});

it("keeps author markup inert, tears down on a new revision and renders inline without an approved session", async () => {
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal(
    "MessageChannel",
    class {
      port1 = Object.assign(new EventTarget(), { close: vi.fn() });
      port2 = { close: vi.fn() };
    },
  );
  vi.spyOn(HTMLIFrameElement.prototype, "contentWindow", "get").mockReturnValue({
    postMessage: vi.fn(),
  } as unknown as Window);
  vi.spyOn(platform, "getActivePlatform").mockReturnValue({ kind: "web" } as ReturnType<
    typeof platform.getActivePlatform
  >);
  const session = new AbortController().signal;
  const text = '<img src="https://example.invalid/" onerror="alert(1)">';
  const view = (revision: number, active: boolean) => {
    const frame: PluginFrame = {
      protocol: 1,
      instance: "view",
      generation: 1,
      revision,
      // A follow-up sample may contain user text and lose its eligibility.
      ...(revision === 1 ? { offlinePage: true as const } : {}),
      root: {
        kind: "webView",
        key: "web",
        title: "Activity",
        columns: ["Item", "Count"],
        rows: [[text, 9]],
        details: [[{ kind: "notice", key: "note", text: "Offline <script>", tone: "warning" }]],
        chartColumn: 1,
      },
    };
    return (
      <I18nProvider i18n={i18n}>
        <PluginView
          frame={frame}
          onInput={() => {}}
          builtin={false}
          disabled={false}
          pageSession={active ? session : undefined}
        />
      </I18nProvider>
    );
  };
  const page = render(view(1, false));
  expect(page.getByText(text)).toBeTruthy();
  expect(page.getByText("Offline <script>")).toBeTruthy();
  expect(page.queryByText("Explore data")).toBeNull();
  expect(page.container.querySelector("img")).toBeNull();
  page.rerender(view(1, true));
  fireEvent.click(page.getByText("Explore data"));
  await waitFor(() => expect(page.container.querySelector("iframe")).toBeTruthy());
  const window = page.container.querySelector("iframe")!;
  expect(window.getAttribute("sandbox")).toBe("allow-scripts");
  expect(window.srcdoc).not.toContain("example.invalid");
  expect(window.srcdoc).not.toContain("Offline <script>");
  expect(window.srcdoc).toContain("default-src 'none'");
  expect(window.srcdoc).not.toContain("innerHTML");
  // A second load is an unexpected navigation and closes the original port.
  fireEvent.load(window);
  fireEvent.load(window);
  expect(page.getByText("Offline <script>")).toBeTruthy();
  fireEvent.click(page.getByText("Explore data"));
  await waitFor(() => expect(page.container.querySelector("iframe")).toBeTruthy());
  const reopened = page.container.querySelector("iframe")!;
  page.rerender(view(2, true));
  expect(reopened.isConnected).toBe(false);
  expect(page.queryByText("Explore data")).toBeNull();
  expect(page.getByText(text)).toBeTruthy();
});

const drawing = {
  kind: "svg" as const,
  key: "private-graphic-key",
  "aria-label": "<b>Editor</b> · 64%, 79%",
  width: 100,
  height: 30,
  shapes: [
    { kind: "rect" as const, x: 0, y: 0, width: 10, height: 12, rx: 1 },
    { kind: "line" as const, x1: 1, y1: 16, x2: 90, y2: 3, strokeWidth: 1.5 },
    { kind: "circle" as const, cx: 90, cy: 3, r: 2, fill: "success" as const },
  ],
};
it("renders a grid in built-in controls when a page has private input or no Web capability", () => {
  const frame: PluginFrame = {
    protocol: 1,
    instance: "one",
    generation: 2,
    revision: 1,
    root: {
      kind: "panel",
      title: "Coverage",
      key: "p",
      children: [
        {
          kind: "webView",
          layout: "grid",
          title: "Trends",
          key: "w",
          sections: [{ kind: "panel", key: "editor", title: "Editor", children: [drawing] }],
        },
      ],
    },
  };
  const page = render(
    <I18nProvider i18n={i18n}>
      <PluginView
        frame={frame}
        disabled={false}
        builtin={false}
        pageSession={new AbortController().signal}
        onInput={() => {}}
      />
    </I18nProvider>,
  );
  expect(page.queryByText("Explore data")).toBeNull();
  const plot = page.getByRole("img", { name: drawing["aria-label"] });
  expect(plot.closest("section")?.textContent).toContain("Editor");
  expect(plot.querySelector("line")?.getAttribute("stroke-width")).toBe("1.5");
  expect(plot.querySelector("circle")?.getAttribute("data-tone")).toBe("success");
  expect(plot.querySelector("rect")?.getAttribute("fill")).toBe("currentColor");
  expect(page.container.querySelector("iframe, b")).toBeNull();
});

it("draws only numeric marks in offline cards and searches their descriptions locally", () => {
  const window = new TestWindow();
  try {
    const { document } = window;
    const port = isolatedPage(window);
    port.onmessage?.({
      data: {
        layout: "grid",
        locale: "en",
        filterLabel: "Search",
        emptyLabel: "No matches",
        sections: [
          { title: "Coverage", children: [drawing] },
          { title: "Coverage", children: [{ kind: "text", text: "Search" }] },
        ],
      },
    });
    const plot = document.querySelector("svg")!;
    expect(plot.getAttribute("aria-label")).toBe(drawing["aria-label"]);
    expect(plot.getAttribute("viewBox")).toBe("0 0 100 30");
    expect(plot.querySelector("line")?.getAttribute("stroke-width")).toBe("1.5");
    expect(plot.querySelector("circle")?.getAttribute("data-tone")).toBe("success");
    expect(plot.querySelector("rect")?.getAttribute("fill")).toBe("currentColor");
    expect(document.querySelector("b, table, [role=tablist]")).toBeNull();
    const cards = document.querySelectorAll("section");
    const filter = document.querySelector("input")!;
    const search = (value: string) => {
      filter.value = value;
      filter.dispatchEvent(new window.Event("input"));
      return Array.from(cards, (card) => card.hidden);
    };
    expect(search("79%")).toEqual([false, true]);
    expect(search("absent")).toEqual([true, true]);
    expect(document.querySelector("#empty")?.hasAttribute("hidden")).toBe(false);
    expect(search("")).toEqual([false, false]);
    expect(port.postMessage.mock.calls).toEqual([["test"], ["ready"]]);
  } finally {
    window.close();
  }
});

it("navigates duplicate section titles by keyboard, filters localized leaves and keeps page data inert", () => {
  const window = new TestWindow();
  try {
    const { document } = window;
    const port = isolatedPage(window);
    const literal = "<img src=x> & <script>";
    port.onmessage?.({
      data: {
        sections: [
          { title: "Project", children: [{ kind: "text", text: literal }] },
          {
            title: "Project",
            children: [
              { kind: "badge", label: "Passing", tone: "success" },
              { kind: "meter", area: "staged", label: "Coverage", value: 1250, max: 2000 },
            ],
          },
          { title: "Next", children: [{ kind: "notice", text: "Pending review", tone: "warning" }] },
        ],
        areaLabels: { staged: "Staged" },
        sectionLabel: "Summary",
        filterLabel: "Search",
        emptyLabel: "No matches",
        actionLabel: "Inspect",
        locale: "en",
      },
    });
    expect(document.querySelector("table")).toBeNull();
    const input = document.querySelector("input")!;
    const filter = (value: string) => {
      input.value = value;
      input.dispatchEvent(new window.Event("input"));
    };
    const chosen = () => document.querySelector('button[aria-selected="true"]')!;
    const panel = () => document.querySelector("section:not([hidden])")!;
    const navigate = (key: string) => {
      chosen().dispatchEvent(new window.KeyboardEvent("keydown", { key }));
      expect(document.activeElement).toBe(chosen());
      expect(chosen().getAttribute("aria-controls")).toBe(panel().id);
      expect(panel().getAttribute("aria-labelledby")).toBe(chosen().id);
      expect(document.querySelectorAll('[role="tab"][tabindex="0"]')).toHaveLength(1);
    };
    expect(input.getAttribute("aria-label")).toBe("Search");
    expect(panel().textContent).toBe(literal);
    expect(document.querySelector("img")).toBeNull();
    navigate("ArrowRight");
    expect(panel().querySelector(".badge")?.textContent).toBe("Passing");
    expect(panel().textContent).toContain("Coverage · Staged · 1,250 / 2,000");
    expect(panel().querySelector("progress")?.value).toBe(1250);
    navigate("End");
    expect(panel().querySelector(".notice")?.textContent).toBe("Pending review");
    navigate("ArrowRight");
    expect(panel().textContent).toBe(literal);
    navigate("ArrowLeft");
    expect(chosen().textContent).toBe("Next");
    navigate("Home");
    expect(chosen().textContent).toBe("Project");
    filter("PROJECT");
    expect(document.querySelector("#count")?.textContent).toBe("2 / 3");
    navigate("ArrowLeft");
    expect(panel().textContent).toContain("Passing");
    filter("staged");
    expect(document.querySelector("#count")?.textContent).toBe("1 / 3");
    filter("other");
    expect(document.querySelector("#count")?.textContent).toBe("0 / 3");
    expect(document.querySelector("#empty")?.hasAttribute("hidden")).toBe(false);
    expect(panel()).toBeNull();
    filter("");
    document.querySelector("main")!.querySelectorAll("button")[2]!.click();
    expect(chosen().textContent).toBe("Next");
    document.querySelector("header")!.querySelector("button")!.click();
    port.onmessage?.({ data: "ping" });
    expect(port.postMessage.mock.calls).toEqual([["test"], ["ready"], ["pong"]]);
  } finally {
    window.close();
  }
});

it.each(["navigation", "error"])("only projects inert section content and falls back inline on %s", async (fault) => {
  const controller = new AbortController();
  const port = Object.assign(new EventTarget(), {
    postMessage: vi.fn(),
    close: vi.fn(),
    onmessage: null as null | ((message: { data: unknown }) => void),
  });
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal(
    "MessageChannel",
    class {
      port1 = port;
      port2 = { close: vi.fn() };
    },
  );
  vi.spyOn(HTMLIFrameElement.prototype, "contentWindow", "get").mockReturnValue({
    postMessage: vi.fn(),
  } as unknown as Window);
  vi.spyOn(platform, "getActivePlatform").mockReturnValue({ kind: "web" } as ReturnType<
    typeof platform.getActivePlatform
  >);
  const text = "<img src=x> payload";
  const frame: PluginFrame = {
    protocol: 1,
    instance: "view",
    generation: 1,
    revision: 1,
    offlinePage: true,
    root: {
      kind: "webView",
      key: "private-page-key",
      title: "Offline report",
      actionId: "private-action",
      sections: [
        {
          kind: "panel",
          key: "private-section-key",
          title: "Latest",
          children: [{ kind: "text", key: "private-leaf-key", text }],
        },
      ],
    },
  };
  const view = (active: boolean) => (
    <I18nProvider i18n={i18n}>
      <PluginView
        frame={frame}
        onInput={() => {}}
        builtin={false}
        disabled={false}
        pageSession={active ? controller.signal : undefined}
      />
    </I18nProvider>
  );
  const page = render(view(false));
  expect(page.getByText("Latest")).toBeTruthy();
  expect(page.getByText(text)).toBeTruthy();
  expect(page.queryByText("Explore data")).toBeNull();
  expect(page.container.querySelector("iframe, img")).toBeNull();
  page.rerender(view(true));
  fireEvent.click(page.getByText("Explore data"));
  await waitFor(() => expect(page.container.querySelector("iframe")).toBeTruthy());
  const iframe = page.container.querySelector("iframe")!;
  expect(iframe.srcdoc).not.toContain(text);
  expect(iframe.getAttribute("sandbox")).toBe("allow-scripts");
  if (!port.onmessage) fireEvent.load(iframe);
  expect(port.postMessage).not.toHaveBeenCalled();
  const nonce = /script-src 'nonce-([^']+)'/.exec(iframe.srcdoc)?.[1];
  expect(nonce).toBeTruthy();
  port.onmessage?.({ data: nonce });
  const projection = port.postMessage.mock.calls[0]?.[0];
  expect(projection).toMatchObject({ filterLabel: "Filter sections", emptyLabel: "No matching sections" });
  expect(projection.sections).toEqual([{ title: "Latest", children: [{ kind: "text", text }] }]);
  expect(JSON.stringify(projection)).not.toContain("private-");
  expect(projection).not.toHaveProperty("columns");
  expect(page.getByText("Show inline")).toBeTruthy();
  // A second load indicates navigation after the page handshake.
  if (fault === "navigation") fireEvent.load(iframe);
  else fireEvent.error(iframe);
  expect(page.getByText(/sections are shown below/)).toBeTruthy();
  expect(page.getByText(text)).toBeTruthy();
  expect(port.close).toHaveBeenCalled();
  expect(page.container.querySelector("iframe, img")).toBeNull();
});
