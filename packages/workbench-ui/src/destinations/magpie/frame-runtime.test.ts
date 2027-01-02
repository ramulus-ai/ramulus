// @vitest-environment node
import { runInNewContext } from "node:vm";
import { gzipSync } from "node:zlib";
import { expect, it, vi } from "vitest";
import runtime from "./frame-runtime.js?raw";

it("mounts the first bundle with bindings and handles only trusted shortcuts after document.open", async () => {
  const postMessage = vi.fn();
  const port = { postMessage, onmessage: (_: { data: unknown }) => {} };
  const listeners = new Map<string, (event?: unknown) => void>();
  const root = { dataset: { theme: "" }, style: { setProperty: vi.fn() } };
  const write = vi.fn();
  runInNewContext(runtime, {
    MessageChannel: class {
      port1 = port;
      port2 = {};
    },
    window: { addEventListener: (name: string, fn: () => void) => listeners.set(name, fn) },
    parent: { postMessage: vi.fn() },
    document: {
      currentScript: { dataset: { channel: "fixture" } },
      querySelector: () => ({ outerHTML: "<meta>" }),
      documentElement: root,
      open: () => listeners.clear(),
      write,
      close: () => listeners.get("load")?.(),
    },
    history: { replaceState: vi.fn() },
    HTMLLinkElement: class {},
    HTMLScriptElement: class {},
    HTMLImageElement: class {},
    CSSStyleDeclaration: class {},
    MutationObserver: class {
      observe() {}
    },
    URL: class extends URL {
      static override createObjectURL() {
        return "blob:test";
      }
    },
    DecompressionStream,
    Response,
    Blob,
    atob,
  });
  const bundle = gzipSync(JSON.stringify({ html: "<html><head></head><body></body></html>", files: {} })).toString(
    "base64",
  );
  port.onmessage({
    data: {
      bundle,
      boot: "",
      theme: { appearance: "dark", colors: {} },
      shortcuts: { mac: true, chords: ["⌘1", "⌥⌘8"] },
    },
  });
  await vi.waitFor(() => expect(postMessage).toHaveBeenCalledWith({ loaded: true }));
  expect(write).toHaveBeenCalledWith(expect.stringContaining('data-theme="dark"'));
  const keyDown = (event: Partial<KeyboardEvent> = {}) => {
    const preventDefault = vi.fn();
    listeners.get("keydown")?.({
      key: "1",
      code: "Digit1",
      isTrusted: true,
      metaKey: true,
      getModifierState: () => false,
      preventDefault,
      stopImmediatePropagation: vi.fn(),
      ...event,
    });
    return preventDefault.mock.calls.length;
  };
  postMessage.mockClear();
  for (const event of [
    { isTrusted: false },
    { key: "k", code: "KeyK" },
    { isComposing: true },
    { keyCode: 229 },
    { defaultPrevented: true },
  ])
    expect(keyDown(event)).toBe(0);
  expect(postMessage).not.toHaveBeenCalled();
  expect(keyDown()).toBe(1);
  expect(postMessage).toHaveBeenLastCalledWith({ shortcut: "⌘1" });
  expect(keyDown({ altKey: true, key: "•", code: "Digit8" })).toBe(1);
  expect(postMessage).toHaveBeenLastCalledWith({ shortcut: "⌥⌘8" });
  port.onmessage({ data: { shortcuts: { mac: false, chords: ["⌃8"] } } });
  expect(keyDown()).toBe(0);
  const ctrl8 = { ctrlKey: true, metaKey: false, key: "8", code: "Digit8" };
  expect(keyDown({ ...ctrl8, getModifierState: (name: string) => name === "AltGraph" })).toBe(0);
  expect(keyDown(ctrl8)).toBe(1);
  expect(postMessage).toHaveBeenLastCalledWith({ shortcut: "⌃8" });
  expect(write).toHaveBeenCalledTimes(1);
});

function nativeSyncPage() {
  const port = { postMessage: vi.fn(), onmessage: (_: { data: unknown }) => {} };
  const focus = vi.fn();
  const observe = vi.fn();
  const disconnect = vi.fn();
  const settings = { hidden: true, classList: { contains: () => false } };
  const paste = vi.fn(() => false);
  const setData = vi.fn();
  const form = { isConnected: true, querySelector: () => null, dispatchEvent: paste, contains: () => false };
  const page = {
    closest: (selector: string) => (selector === "#view-settings" ? settings : null),
    querySelector: (selector: string) => (selector === "#syncList" ? {} : form),
    scrollIntoView: vi.fn(),
  };
  const native = {
    port,
    window: {
      show: vi.fn(() => {
        settings.hidden = false;
        return true;
      }),
      setSetTab: vi.fn(),
      davForm: vi.fn(),
      renderSync: vi.fn(),
      addEventListener: focus,
      removeEventListener: vi.fn(),
    },
    parent: { postMessage: vi.fn() },
    document: {
      currentScript: { dataset: { channel: "fixture" } },
      querySelector: (selector: string) => (selector === "#setPage-sync" ? page : null),
      hasFocus: () => false,
    },
    settingsLoad: Promise.resolve(),
    syncOpen: "",
    syncView: null as { on: boolean } | null,
    __ramulusImport: vi.fn(),
    MessageChannel: class {
      port1 = port;
      port2 = {};
    },
    MutationObserver: class {
      constructor(listener: () => void) {
        observe(listener);
      }
      observe() {}
      disconnect = disconnect;
    },
    DataTransfer: class {
      setData = setData;
    },
    ClipboardEvent: class {
      type: string;
      clipboardData: ClipboardEventInit["clipboardData"];
      constructor(type: string, init: ClipboardEventInit) {
        this.type = type;
        this.clipboardData = init.clipboardData;
      }
    },
    setTimeout,
    clearTimeout,
  };
  runInNewContext(runtime, native);
  const open = () => port.onmessage({ data: { openSync: true, setup: "magpie-sync:test" } });
  return { native, open, port, paste, observe, disconnect, focus, form, setData };
}

it("waits for the native sync read, opens the editor before focus, and delivers the setup only once", async () => {
  const { native, open, port, observe, disconnect, paste, focus, setData } = nativeSyncPage();
  open();
  open();
  await vi.waitFor(() => expect(observe).toHaveBeenCalledOnce());
  expect(native.window.show).toHaveBeenCalledOnce();
  expect(native.window.setSetTab).toHaveBeenCalledWith("sync", true);
  expect(port.postMessage).not.toHaveBeenCalled();
  expect(native.window.renderSync).not.toHaveBeenCalled();
  native.syncView = { on: false };
  observe.mock.calls[0]?.[0]();
  await vi.waitFor(() => expect(port.postMessage).toHaveBeenCalledWith({ focusSync: true }));
  expect(disconnect).toHaveBeenCalledOnce();
  expect(native.syncOpen).toBe("dav");
  expect(native.window.renderSync).toHaveBeenCalledOnce();
  expect(paste).not.toHaveBeenCalled();
  focus.mock.calls[0]?.[1]();
  await vi.waitFor(() => expect(paste).toHaveBeenCalledOnce());
  expect(setData).toHaveBeenCalledWith("text/plain", "magpie-sync:test");
  expect(paste).toHaveBeenCalledWith(expect.objectContaining({ type: "paste", clipboardData: { setData } }));
  open();
  await vi.waitFor(() => expect(port.postMessage).toHaveBeenCalledWith({ syncUnavailable: "draft" }));
  expect(paste).toHaveBeenCalledOnce();
});

it.each(["configured", "unsupported", "replaced"])("preserves the native form when %s", async (state) => {
  const { native, open, port, paste, focus, form } = nativeSyncPage();
  native.syncView = { on: state === "configured" };
  if (state === "unsupported") Reflect.deleteProperty(native.window, "setSetTab");
  open();
  if (state === "replaced") {
    await vi.waitFor(() => expect(focus).toHaveBeenCalledOnce());
    form.isConnected = false;
    focus.mock.calls[0]?.[1]();
  }
  await vi.waitFor(() => expect(port.postMessage).toHaveBeenCalledWith({ syncUnavailable: true }));
  expect(paste).not.toHaveBeenCalled();
});
