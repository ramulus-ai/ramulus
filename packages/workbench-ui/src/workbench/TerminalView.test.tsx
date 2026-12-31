// @vitest-environment happy-dom
import type { HostStore, TerminalConnectionCallbacks, TerminalConnectionOptions } from "@ramulus/client";
import type { TerminalInfo } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, renderHook, waitFor, within } from "@testing-library/react";
import { FitAddon } from "@xterm/addon-fit";
import type { ITerminalOptions } from "@xterm/xterm";
import type { ReactNode } from "react";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import type { ShellApi } from "../shell/api.ts";
import { ShellContext, TabVisibilityContext } from "../shell/context.ts";
import { buildDeviceEnvironment, DeviceEnvironmentContext, getInputModality } from "../shell/environment.ts";
import { createUiStore, UiContext } from "../state/ui-store.ts";
import type { MenuItem } from "../ui/overlays.tsx";
import { restartTerminalTab } from "./actions.tsx";
import { useWorkbenchTabInfo, workbenchDest } from "./index.tsx";
import { getTerminalRuntime } from "./model/terminal.ts";
import { getTerminalWebglPoolSize } from "./model/terminal-webgl-pool.ts";
import TerminalView from "./TerminalView.tsx";

// Exercise the real view, controls and stream lifecycle without a canvas or a native shell.
const { screens, TestTerminal, subscribe } = vi.hoisted(() => {
  const subscribe = () => ({ dispose() {} });
  const screens = new WeakMap<Element, TestTerminal>();
  class TestTerminal {
    cols = 80;
    rows = 24;
    unicode = {};
    options: ITerminalOptions;
    constructor(options: ITerminalOptions) {
      this.options = options;
    }
    buffer = { active: { baseY: 0, viewportY: 0, cursorY: 0 } };
    output = "";
    selection = "";
    input?: (text: string) => void;
    selectionChanged?: () => void;
    clear = vi.fn();
    focus = vi.fn();
    paste = vi.fn();
    dispose = vi.fn();
    rendered?: () => void;
    onRender(listener: () => void) {
      this.rendered = listener;
      return subscribe();
    }
    scrollToBottom() {
      this.buffer.active.viewportY = this.buffer.active.baseY;
      this.rendered?.();
    }
    changeTitle?: (title: string) => void;
    onTitleChange(listener: (title: string) => void) {
      this.changeTitle = listener;
      return subscribe();
    }
    loadAddon() {}
    clearTextureAtlas() {}
    refresh() {}
    attachCustomKeyEventHandler() {}
    open(element: HTMLElement) {
      screens.set(element, this);
    }
    write(data: string, done?: () => void) {
      this.output += data;
      done?.();
    }
    onData(listener: (text: string) => void) {
      this.input = listener;
      return subscribe();
    }
    onSelectionChange(listener: () => void) {
      this.selectionChanged = listener;
      return subscribe();
    }
    hasSelection() {
      return !!this.selection;
    }
    getSelection() {
      return this.selection;
    }
    select(text: string) {
      this.selection = text;
      this.selectionChanged?.();
    }
  }
  return { screens, TestTerminal, subscribe };
});
vi.mock("@xterm/xterm", () => ({ Terminal: TestTerminal }));
vi.mock("@xterm/addon-webgl", () => ({
  WebglAddon: class {
    onContextLoss = subscribe;
    dispose() {}
  },
}));
vi.mock("@xterm/addon-search", () => ({
  SearchAddon: class {
    onDidChangeResults = subscribe;
    clearDecorations() {}
    findNext() {}
  },
}));

afterEach(cleanup);

const initial: TerminalInfo = {
  id: "term-1",
  workspaceId: "w-1",
  title: "shell",
  running: false,
  exitCode: 0,
  generation: 0,
  cursor: 9900,
};
const restarted = { ...initial, generation: 1, running: true, exitCode: null, cursor: 0 };

function screenFor(element: Element) {
  const screen = screens.get(element.querySelector(".xterm-canvas")!);
  if (!screen) throw new Error("Expected an open terminal");
  return screen;
}

function client(localId: string) {
  const ui = createUiStore(null);
  if (localId !== initial.id) {
    ui.getState().set(() => ({
      terms: {
        [localId]: { workspaceId: initial.workspaceId, terminalId: initial.id, title: "shell", oscTitle: "old" },
      },
    }));
  }
  const restartTerminal = vi.fn(async (_id: string): Promise<TerminalInfo> => restarted);
  const connectTerminal = vi.fn(
    (_id: string, callbacks: TerminalConnectionCallbacks, options: TerminalConnectionOptions) => ({
      callbacks,
      options,
      mode: "ws",
      close: vi.fn(),
      ack: vi.fn(),
      resize: vi.fn(async (_cols: number, _rows: number, _options: { claim: boolean }) => {}),
      sendInput: vi.fn(async (_text: string) => {}),
    }),
  );
  const listeners = new Set<() => void>();
  const state = {
    connection: "live",
    terminals: [initial],
    workspaces: [{ id: initial.workspaceId }],
    agents: [],
    executors: [],
  };
  const host = {
    client: { connectTerminal, restartTerminal },
    getState: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as HostStore;
  let focus = "left";
  const menu = vi.fn<(_anchor: Element, items: MenuItem[]) => void>();
  const writeClipboardText = vi.fn(async (_text: string) => {});
  const api = {
    host,
    ui,
    t: (key: string) => key,
    group: () => ({ focus }),
    openTab: vi.fn(),
    overlays: { menu, toast: vi.fn(), hasOverlay: () => false },
    platform: { kind: "web", device: { writeClipboardText, readClipboardText: async () => "clipboard" } },
  } as unknown as ShellApi;
  const i18n = createI18n("en");
  function Wrapper({ children }: { children: ReactNode }) {
    return (
      <I18nProvider i18n={i18n}>
        <HostProvider store={host}>
          <UiContext.Provider value={ui}>
            <ShellContext.Provider value={api}>{children}</ShellContext.Provider>
          </UiContext.Provider>
        </HostProvider>
      </I18nProvider>
    );
  }
  function view(hidden = false) {
    return (
      <TabVisibilityContext.Provider value={hidden}>
        <TerminalView localId={localId} paneId="main" />
      </TabVisibilityContext.Provider>
    );
  }
  return {
    api,
    Wrapper,
    view,
    menu,
    writeClipboardText,
    connectTerminal,
    restartTerminal,
    stream: (index: number) => connectTerminal.mock.results[index]!.value as ReturnType<typeof connectTerminal>,
    publish: (info: TerminalInfo) => {
      state.terminals = [info];
      for (const listener of listeners) listener();
    },
    focus: (paneId: string) => {
      focus = paneId;
      ui.getState().set(() => ({}));
    },
  };
}

it("feeds rapid TUI updates and echoes straight to the parser without waiting for a frame", async () => {
  const c = client(initial.id);
  const r = render(c.view(), { wrapper: c.Wrapper });
  const screen = screenFor(r.container);
  const stream = c.stream(0);
  await act(async () => {
    stream.callbacks.onData("first", 5);
    stream.callbacks.onData("second", 11);
    expect(screen.output).toBe("firstsecond");
    screen.input?.("a");
    stream.callbacks.onData("a", 12);
    expect(screen.output).toBe("firstseconda");
    expect(stream.ack.mock.calls).toEqual([[5], [6], [1]]);
    stream.callbacks.onClose?.();
  });
  expect(stream.sendInput).toHaveBeenCalledExactlyOnceWith("a");
});

it("flushes a quiet background burst on reveal before any further foreground output", async () => {
  const c = client(initial.id);
  const r = render(c.view(true), { wrapper: c.Wrapper });
  const screen = screenFor(r.container);
  const stream = c.stream(0);
  act(() => {
    stream.callbacks.onData("previous", 8);
    expect(screen.output).toBe("");
  });
  r.rerender(c.view());
  expect(screen.output).toBe("previous");
  await act(async () => {
    stream.callbacks.onData("new", 11);
    expect(screen.output).toBe("previousnew");
    await stream.callbacks.onExit(0);
  });
  expect(stream.ack.mock.calls).toEqual([[8], [3]]);
});

it("flushes a hidden document on return but keeps inactive tabs batched", async () => {
  const c = client(initial.id);
  const r = render(c.view(), { wrapper: c.Wrapper });
  const screen = screenFor(r.container);
  const stream = c.stream(0);
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  onTestFinished(() => hidden.mockRestore());
  act(() => {
    stream.callbacks.onData("first", 5);
    stream.callbacks.onData("second", 11);
  });
  expect(screen.output).toBe("");
  hidden.mockReturnValue(false);
  fireEvent(document, new Event("visibilitychange"));
  expect(screen.output).toBe("firstsecond");
  r.rerender(c.view(true));
  act(() => stream.callbacks.onData("third", 16));
  fireEvent(document, new Event("visibilitychange"));
  expect(screen.output).toBe("firstsecond");
  await act(async () => stream.callbacks.onExit(0));
  expect(screen.output).toBe("firstsecondthird");
  expect(stream.ack.mock.calls).toEqual([[11], [5]]);
});

it("tracks the painted viewport on scroll, jump and reveal without a separate frame per write", async () => {
  const c = client(initial.id);
  const r = render(c.view(), { wrapper: c.Wrapper });
  const screen = screenFor(r.container);
  const b = screen.buffer.active;
  const jump = () => r.container.querySelector<HTMLButtonElement>(".term-jump");
  act(() => c.stream(0).callbacks.onData("ready", 5));
  await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  const frame = vi.spyOn(window, "requestAnimationFrame");
  onTestFinished(() => frame.mockRestore());
  act(() => {
    b.baseY = b.viewportY = 30;
    c.stream(0).callbacks.onData("more", 9);
    screen.rendered?.();
  });
  expect(frame).not.toHaveBeenCalled();
  expect(jump()).toBeNull();
  b.viewportY = 10;
  act(() => screen.rendered?.());
  expect(jump()).toBeTruthy();
  fireEvent.click(jump()!);
  expect(jump()).toBeNull();
  r.rerender(c.view(true));
  b.viewportY = 2;
  act(() => screen.rendered?.());
  expect(jump()).toBeNull();
  r.rerender(c.view());
  act(() => screen.rendered?.());
  expect(jump()).toBeTruthy();
});

it("publishes the final valid OSC title once per frame and skips unchanged titles", async () => {
  const c = client("local");
  const r = render(c.view(), { wrapper: c.Wrapper });
  const screen = screenFor(r.container);
  const updated = vi.fn();
  const unsubscribe = c.api.ui.subscribe(updated);
  onTestFinished(unsubscribe);
  const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  await act(async () => {
    for (let i = 0; i < 200; i++) screen.changeTitle?.(`Build ${i}`);
    screen.changeTitle?.(" ");
    await frame();
  });
  expect(c.api.ui.getState().terms.local?.oscTitle).toBe("Build 199");
  await act(async () => {
    screen.changeTitle?.("Build 199");
    await frame();
  });
  expect(updated).toHaveBeenCalledOnce();
});

it("keeps viewport changes out of theme reads and retains the WebGL grid on glass", async () => {
  const c = client(initial.id);
  const r = render(c.view(), { wrapper: c.Wrapper });
  const screen = screenFor(r.container);
  expect(screen.options.allowTransparency).toBe(true);
  expect(screen.options.theme?.background).toMatch(/^#[\da-f]{6}00$/i);
  const root = document.documentElement;
  const styles = vi.spyOn(globalThis, "getComputedStyle");
  onTestFinished(() => {
    styles.mockRestore();
    root.style.removeProperty("--kb-inset");
    root.style.removeProperty("--terminal-glass");
    delete root.dataset.backdropActive;
  });
  expect(getTerminalWebglPoolSize()).toBe(1);
  root.style.setProperty("--kb-inset", "100px");
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(styles.mock.calls.some(([element]) => element === root)).toBe(false);
  root.style.setProperty("--terminal-glass", "rgba(0, 0, 0, 0.5)");
  root.dataset.backdropActive = "true";
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(getTerminalWebglPoolSize()).toBe(1);
  root.style.removeProperty("--terminal-glass");
  delete root.dataset.backdropActive;
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(getTerminalWebglPoolSize()).toBe(1);
  expect(screenFor(r.container)).toBe(screen);
  expect(c.connectTerminal).toHaveBeenCalledOnce();
});

it("adapts the renderer to the settled device without restarting the terminal or its stream", async () => {
  const c = client(initial.id);
  const device = (tier: "wide" | "mobile", hidden = false) => (
    <DeviceEnvironmentContext.Provider value={buildDeviceEnvironment(tier, "web", getInputModality(), "macos")}>
      {c.view(hidden)}
    </DeviceEnvironmentContext.Provider>
  );
  const r = render(device("wide"), { wrapper: c.Wrapper });
  const canvas = r.container.querySelector<HTMLElement>(".xterm-canvas")!;
  Object.defineProperties(canvas, { clientWidth: { value: 360 }, clientHeight: { value: 480 } });
  const screen = screenFor(r.container);
  expect(getTerminalWebglPoolSize()).toBe(1);
  fireEvent.resize(window);
  r.rerender(device("mobile"));
  expect(getTerminalWebglPoolSize()).toBe(1);
  await waitFor(() => expect(getTerminalWebglPoolSize()).toBe(0));
  r.rerender(device("wide", true));
  expect(getTerminalWebglPoolSize()).toBe(0);
  r.rerender(device("wide"));
  await waitFor(() => expect(getTerminalWebglPoolSize()).toBe(1));
  expect(screenFor(r.container)).toBe(screen);
  expect(c.connectTerminal).toHaveBeenCalledOnce();
});

it("coalesces unread receipts across key repeats and retries failed reads on the next interaction", async () => {
  const c = client(initial.id);
  Object.assign(c.api.platform, { desktop: { windows: {} } });
  const mark = vi.fn(async (_id: string) => {}).mockRejectedValueOnce(new Error("offline"));
  c.api.host.client.markTerminalActivityRead = mark;
  const focused = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  onTestFinished(() => focused.mockRestore());
  const r = render(c.view(), { wrapper: c.Wrapper });
  const canvas = r.container.querySelector<HTMLElement>(".xterm-canvas")!;
  const publish = (updatedAt: number) =>
    act(() => c.publish({ ...initial, activity: { state: "needs-input", unread: true, updatedAt } }));
  const type = () => {
    for (let i = 0; i < 40; i++) fireEvent.keyDown(canvas, { key: "a" });
  };
  publish(1);
  await act(async () => type());
  expect(mark).toHaveBeenCalledExactlyOnceWith(initial.id);
  await act(async () => type());
  expect(mark).toHaveBeenCalledTimes(2);
  publish(1);
  type();
  expect(mark).toHaveBeenCalledTimes(2);
  publish(2);
  type();
  expect(mark).toHaveBeenCalledTimes(3);
  act(() => c.publish(initial));
  type();
  expect(mark).toHaveBeenCalledTimes(3);
});

it("reuses grid measurements for repeated claims and remeasures when the box or font changes", async () => {
  const c = client(initial.id);
  const r = render(c.view(), { wrapper: c.Wrapper });
  const canvas = r.container.querySelector<HTMLElement>(".xterm-canvas")!;
  let width = 800;
  Object.defineProperties(canvas, { clientWidth: { get: () => width }, clientHeight: { value: 480 } });
  const measure = vi.spyOn(FitAddon.prototype, "proposeDimensions").mockReturnValue({ cols: 80, rows: 24 });
  onTestFinished(() => measure.mockRestore());
  const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  await act(async () => frame());
  measure.mockClear();
  for (let i = 0; i < 10; i++) fireEvent.focusIn(canvas);
  expect(measure).not.toHaveBeenCalled();
  width++;
  fireEvent.focusIn(canvas);
  expect(measure).toHaveBeenCalledOnce();
  await act(async () => {
    window.dispatchEvent(new Event("ramulus:zoom-change"));
    await frame();
  });
  expect(measure).toHaveBeenCalledTimes(2);
});

it("claims the Desktop PTY once per focus, without measuring or resizing on every keystroke", async () => {
  const c = client(initial.id);
  Object.assign(c.api.platform, { desktop: { windows: {} } });
  const r = render(c.view(), { wrapper: c.Wrapper });
  const canvas = r.container.querySelector<HTMLElement>(".xterm-canvas")!;
  Object.defineProperties(canvas, { clientWidth: { value: 800 }, clientHeight: { value: 480 } });
  const screen = screenFor(r.container);
  const stream = c.stream(0);
  act(() => stream.callbacks.onOpen?.("ws"));
  const focused = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const measure = vi.spyOn(FitAddon.prototype, "proposeDimensions").mockReturnValue({ cols: 80, rows: 24 });
  onTestFinished(() => {
    focused.mockRestore();
    measure.mockRestore();
  });
  canvas.tabIndex = 0;
  canvas.focus();
  const type = () => {
    fireEvent.keyDown(canvas, { key: "a" });
    screen.input?.("a");
  };
  const lookup = vi.spyOn(c.api.host.getState().terminals!, "find");
  await act(async () => {
    for (let i = 0; i < 40; i++) type();
    expect(measure).toHaveBeenCalledTimes(1);
    expect(lookup).not.toHaveBeenCalled();
  });
  lookup.mockRestore();
  expect(stream.sendInput).toHaveBeenCalledTimes(40);
  expect(stream.resize).toHaveBeenCalledTimes(1);
  expect(stream.resize).toHaveBeenCalledWith(80, 24, { claim: true });
  focused.mockReturnValue(false);
  fireEvent.blur(window);
  type();
  expect(stream.sendInput).toHaveBeenCalledTimes(40);
  focused.mockReturnValue(true);
  await act(async () => type());
  expect(stream.sendInput).toHaveBeenCalledTimes(41);
  expect(stream.resize).toHaveBeenCalledTimes(2);
});

it.each(["response", "event"])(
  "restarts both clients once with the %s first, including a hidden local tab",
  async (first) => {
    const local = client("local");
    const remote = client(initial.id);
    const a = render(local.view(true), { wrapper: local.Wrapper });
    const b = render(remote.view(), { wrapper: remote.Wrapper });
    const old = screenFor(b.container);
    await act(async () => {
      for (const c of [local, remote]) {
        await c.stream(0).callbacks.onData("old output", 9900);
        await c.stream(0).callbacks.onExit(0);
      }
    });
    expect(old.output).toBe("old output");
    expect(old.options.disableStdin).toBe(true);
    expect(remote.api.ui.getState().terms[initial.id]).toBeUndefined();
    let reply!: (info: TerminalInfo) => void;
    remote.restartTerminal.mockImplementationOnce(
      () =>
        new Promise<TerminalInfo>((resolve) => {
          reply = resolve;
        }),
    );
    const restart = within(b.container).getByRole("button", { name: "Start a new session" });
    fireEvent.click(restart);
    fireEvent.click(restart);
    expect(remote.restartTerminal).toHaveBeenCalledTimes(1);
    expect(remote.restartTerminal).toHaveBeenCalledWith(initial.id);
    function publish() {
      local.publish(restarted);
      remote.publish(restarted);
    }
    if (first === "event") act(publish);
    await act(async () => reply(restarted));
    expect(remote.connectTerminal).toHaveBeenCalledTimes(2);
    if (first === "response") act(publish);
    act(() => remote.publish({ ...restarted, oscTitle: "new title", updatedAt: 10 }));
    expect(old.dispose).toHaveBeenCalledTimes(1);
    expect(local.restartTerminal).not.toHaveBeenCalled();
    expect(remote.api.ui.getState().terms[initial.id]).toBeUndefined();
    await act(async () => {
      for (const c of [local, remote]) {
        expect(c.stream(0).close).toHaveBeenCalledTimes(1);
        expect(c.stream(0).options.signal?.aborted).toBe(true);
        expect(c.stream(1).options).not.toHaveProperty("since");
        c.stream(1).callbacks.onOpen?.("ws");
        await c.stream(1).callbacks.onData("new", 3);
        await c.stream(0).callbacks.onExit(1);
      }
    });
    a.rerender(local.view());
    for (const [view, c] of [
      [a, local],
      [b, remote],
    ] as const) {
      expect(c.connectTerminal).toHaveBeenCalledTimes(2);
      const fresh = screenFor(view.container);
      await waitFor(() => expect(fresh.output).toBe("new"));
      expect(fresh.options.disableStdin).toBe(false);
      expect(view.container.querySelector(".term-recovery")).toBeNull();
      await act(async () => fresh.input?.("ls\r"));
      expect(c.stream(1).sendInput).toHaveBeenCalledWith("ls\r");
    }
  },
);

it("resumes a dropped stream at its PTY cursor, then discards that cursor on a local restart", async () => {
  const c = client("local");
  const r = render(c.view(true), { wrapper: c.Wrapper });
  const original = screenFor(r.container);
  const first = c.stream(0);
  await act(async () => {
    await first.callbacks.onData("KEEP", 32772);
    first.callbacks.onClose?.();
  });
  expect(first.ack).toHaveBeenCalledWith(4);
  expect(c.connectTerminal).toHaveBeenCalledTimes(1);
  r.rerender(c.view());
  const resumed = c.stream(1);
  expect(resumed.options.since).toBe(32772);
  await act(async () => {
    await resumed.callbacks.onData("TAIL", 32780);
    await resumed.callbacks.onExit(0);
  });
  expect(screenFor(r.container)).toBe(original);
  expect(original.output).toBe("KEEPTAIL");
  await act(() => restartTerminalTab(c.api, "local"));
  expect(c.restartTerminal).toHaveBeenCalledWith(initial.id);
  expect(c.stream(2).options).not.toHaveProperty("since");
  expect(screenFor(r.container).output).toBe("");
  expect(c.api.ui.getState().terms.local?.oscTitle).toBeNull();
});

it("leaves the exited viewer intact on failure and accepts a legacy restart reply", async () => {
  const c = client(initial.id);
  const r = render(c.view(), { wrapper: c.Wrapper });
  await act(async () => c.stream(0).callbacks.onExit(1));
  c.restartTerminal.mockRejectedValueOnce(new Error("restart failed"));
  await act(() => restartTerminalTab(c.api, initial.id));
  expect(c.api.overlays.toast).toHaveBeenCalledOnce();
  expect(c.connectTerminal).toHaveBeenCalledTimes(1);
  expect(screenFor(r.container).options.disableStdin).toBe(true);
  const { generation: _generation, ...legacy } = restarted;
  c.restartTerminal.mockResolvedValueOnce(legacy);
  await act(() => restartTerminalTab(c.api, initial.id));
  expect(c.connectTerminal).toHaveBeenCalledTimes(2);
  expect(c.stream(1).options).not.toHaveProperty("since");
});

function invoke(items: MenuItem[], label: string) {
  const item = items.find((entry) => entry.label === label);
  expect(item?.disabled).toBeFalsy();
  if (!item?.run) throw new Error(`Missing ${label}`);
  item.run();
}

it.each(["left", "right"])("targets the originating pane before and after closing the %s copy", async (close) => {
  const c = client(initial.id);
  const TopActions = workbenchDest().TopActions!;
  function layout(moved: boolean, closed?: string) {
    return (
      <>
        <header>
          <TopActions tabKey={`term:${initial.id}`} />
        </header>
        {["left", "right"]
          .filter((side) => side !== closed)
          .map((side) => (
            <div key={side} data-testid={side}>
              <TerminalView localId={initial.id} paneId={moved && side === "left" ? "moved" : side} />
            </div>
          ))}
      </>
    );
  }
  const r = render(layout(false), { wrapper: c.Wrapper });
  const tab = renderHook(() => useWorkbenchTabInfo(`term:${initial.id}`), { wrapper: c.Wrapper });
  const left = screenFor(r.getByTestId("left"));
  const right = screenFor(r.getByTestId("right"));
  act(() => {
    c.stream(0).callbacks.onOpen?.("ws");
    c.stream(1).callbacks.onOpen?.("ws");
    left.select("first");
    right.select("second");
    c.focus("right");
  });
  fireEvent.contextMenu(r.getByTestId("left").querySelector(".xterm-host")!);
  const canvas = c.menu.mock.lastCall![1];
  await act(async () => {
    invoke(canvas, "term.copy");
    invoke(canvas, "term.paste");
    invoke(canvas, "term.search");
  });
  expect(c.writeClipboardText).toHaveBeenLastCalledWith("first");
  expect(left.paste).toHaveBeenCalledWith("clipboard");
  expect(right.paste).not.toHaveBeenCalled();
  expect(r.getByTestId("left").querySelector("input")?.value).toBe("first");
  expect(r.getByTestId("left").querySelector(".term-find[data-below]")).toBeTruthy();
  expect(r.getByTestId("right").querySelector(".term-find")).toBeNull();
  invoke(tab.result.current.menu!(c.api, "left"), "term.clear");
  expect(left.clear).toHaveBeenCalledOnce();
  expect(right.clear).not.toHaveBeenCalled();
  const topMenu = () => {
    fireEvent.click(r.container.querySelector("header [aria-haspopup=menu]")!);
    return c.menu.mock.lastCall![1];
  };
  invoke(topMenu(), "term.clear");
  expect(right.clear).toHaveBeenCalledOnce();
  act(() => c.focus("left"));
  invoke(topMenu(), "term.clear");
  expect(left.clear).toHaveBeenCalledTimes(2);
  r.rerender(layout(true));
  expect(getTerminalRuntime(initial.id, "left").controller).toBeNull();
  expect(getTerminalRuntime(initial.id, "moved").hasSelection).toBe(true);
  r.rerender(layout(true, close));
  const remaining = close === "left" ? "right" : "moved";
  const survivor = close === "left" ? right : left;
  const previous = survivor.clear.mock.calls.length;
  invoke(tab.result.current.menu!(c.api, remaining), "term.clear");
  expect(survivor.clear).toHaveBeenCalledTimes(previous + 1);
  expect(c.connectTerminal).toHaveBeenCalledTimes(2);
});
