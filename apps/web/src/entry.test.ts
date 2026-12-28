// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { app, viewer, sdk } = vi.hoisted(() => ({ app: vi.fn(), viewer: vi.fn(), sdk: vi.fn() }));
const key = "A".repeat(43);
vi.mock("./ShareViewer.tsx", () => ({ mountShareViewer: viewer }));
beforeEach(() => {
  vi.doMock("@ramulus/client/share", () => {
    sdk();
    return {};
  });
  vi.doMock("./main.tsx", () => {
    app();
    return {};
  });
});

afterEach(() => {
  history.replaceState(null, "", "/");
  document.body.replaceChildren();
  vi.doUnmock("@ramulus/client/share");
  vi.doUnmock("./main.tsx");
  vi.resetModules();
  vi.clearAllMocks();
});

it.each([
  ["/s/abc_DEF-123", "abc_DEF-123", 0],
  ["/s/abc_DEF-123#k=secret", "abc_DEF-123", 0],
  [`/s/invalid/path#k=${key}`, "", 0],
  ["/s/short", "", 0],
  [`/s/abc_DEF-123#k=${key}`, "abc_DEF-123", 1],
  [`/S/abc_DEF-123/#${key}`, "abc_DEF-123", 1],
  [`/s/abc_DEF-123#extra=1&k=%2B%2F${key.slice(2)}%3D`, "abc_DEF-123", 1],
  [`/s/abc_DEF-123#k=A%0A${key.slice(1)}`, "abc_DEF-123", 1],
] as const)("boots the viewer and only warms the SDK for a usable link at %s", async (path, id, imports) => {
  const root = document.createElement("div");
  root.id = "root";
  document.body.append(root);
  history.replaceState(null, "", path);
  await import("./entry.ts");
  await vi.dynamicImportSettled();
  expect(viewer).toHaveBeenCalledExactlyOnceWith(root, id);
  expect(app).not.toHaveBeenCalled();
  expect(sdk).toHaveBeenCalledTimes(imports);
});
it.each(["/", `/#k=${key}`, "/pair#pending", "/invite#invite", "/?share_text=from-os"])(
  "keeps the Workbench entry at %s",
  async (path) => {
    history.replaceState(null, "", path);
    await import("./entry.ts");
    await vi.dynamicImportSettled();
    expect(app).toHaveBeenCalledOnce();
    expect(viewer).not.toHaveBeenCalled();
    expect(sdk).not.toHaveBeenCalled();
  },
);
