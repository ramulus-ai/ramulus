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
