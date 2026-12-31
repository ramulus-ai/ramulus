import { accessSync, chmodSync, constants } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { ensureSpawnHelper } from "./pty-spawn.ts";

vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs")>()),
  existsSync: vi.fn(() => true),
  accessSync: vi.fn(),
  chmodSync: vi.fn(),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it("repairs the macOS helper if reinstalling node-pty dropped execute permission between sign-ins", () => {
  vi.stubGlobal("process", Object.create(process, { platform: { value: "darwin" } }));
  ensureSpawnHelper();
  expect(chmodSync).not.toHaveBeenCalled();

  vi.mocked(accessSync).mockImplementationOnce(() => {
    throw Object.assign(new Error("Permission denied"), { code: "EACCES" });
  });
  ensureSpawnHelper();
  expect(accessSync).toHaveBeenCalledTimes(2);
  expect(accessSync).toHaveBeenLastCalledWith(expect.stringMatching(/spawn-helper$/), constants.X_OK);
  expect(chmodSync).toHaveBeenCalledWith(expect.stringMatching(/spawn-helper$/), 0o755);
});

it("does not probe the macOS helper on other platforms", () => {
  vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
  ensureSpawnHelper();
  expect(accessSync).not.toHaveBeenCalled();
  expect(chmodSync).not.toHaveBeenCalled();
});
