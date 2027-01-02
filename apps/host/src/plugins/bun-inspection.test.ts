import { afterEach, beforeEach, expect, it, vi } from "vitest";

const installer = vi.hoisted(() => ({
  release: { version: "1.4.2" },
  bunPrincipal: vi.fn(async () => "account"),
  bundledBun: vi.fn(() => "bundled"),
  verify: vi.fn(async () => 1),
  cacheRoot: vi.fn(() => "cache"),
  cachedBun: vi.fn(async () => "cached"),
  installBun: vi.fn(async () => "installed"),
}));
vi.mock("./bun-install.ts", () => installer);

const argv = process.argv;
const exitCode = process.exitCode;
beforeEach(() => {
  vi.resetModules();
  vi.stubGlobal("__RAMULUS_BUNDLED_PLUGIN_RUNTIME__", true);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  process.argv = argv;
  process.exitCode = exitCode;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it.each([true, false])("reports bundled Bun readiness (%s) without reading the private cache", async (ready) => {
  process.argv = argv.slice(0, 2);
  if (!ready) installer.verify.mockRejectedValueOnce(Error("digest_mismatch"));
  await import("../install-plugin-bun.ts");
  expect(installer.verify).toHaveBeenCalledExactlyOnceWith("bundled");
  expect(installer.cacheRoot).not.toHaveBeenCalled();
  expect(installer.cachedBun).not.toHaveBeenCalled();
  expect(installer.installBun).not.toHaveBeenCalled();
  expect(JSON.parse(vi.mocked(console.log).mock.calls[0]![0])).toMatchObject({
    ready,
    options: [],
    principal: "account",
  });
});
it.each(["--download", `--import=${process.execPath}`])("rejects %s for a bundled runtime", async (option) => {
  process.argv = [...argv.slice(0, 2), option];
  await import("../install-plugin-bun.ts");
  expect(process.exitCode).toBe(2);
  expect(console.error).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ error: "invalid_plugin_options" }));
  expect(installer.cacheRoot).not.toHaveBeenCalled();
  expect(installer.installBun).not.toHaveBeenCalled();
});
