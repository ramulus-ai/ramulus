import { describe, expect, it, vi } from "vitest";
import { magpieApp } from "./magpie-app.ts";

function fixture() {
  return {
    platform: "darwin",
    applicationForProtocol: vi.fn(async () => ({ path: "/test/magpie.app" })),
    openPath: vi.fn(async () => ""),
    verify: vi.fn(async (_bundle: string) => {}),
  };
}

describe("Magpie account recovery", () => {
  it("checks the installed application without opening it and verifies it again before launch", async () => {
    const native = fixture();
    expect(await magpieApp("check", native)).toBe(true);
    expect(native.applicationForProtocol).toHaveBeenCalledWith("magpie:");
    expect(native.openPath).not.toHaveBeenCalled();
    expect(await magpieApp("open", native)).toBe(true);
    expect(native.verify).toHaveBeenCalledTimes(2);
    expect(native.verify).toHaveBeenCalledWith("/test/magpie.app");
    expect(native.openPath).toHaveBeenCalledExactlyOnceWith("/test/magpie.app");
  });

  it("does not take a path or a link from a renderer and never launches an unverified replacement", async () => {
    const native = fixture();
    expect(await magpieApp("https://example.invalid", native)).toBe(false);
    expect(await magpieApp({ action: "open", path: "/other.app" }, native)).toBe(false);
    expect(await magpieApp("open", { ...native, platform: "linux" })).toBe(false);
    expect(native.applicationForProtocol).not.toHaveBeenCalled();
    native.applicationForProtocol.mockResolvedValueOnce({ path: "untrusted.app" });
    expect(await magpieApp("open", native)).toBe(false);
    expect(native.verify).not.toHaveBeenCalled();
    expect(await magpieApp("check", native)).toBe(true);
    native.verify.mockRejectedValueOnce(new Error("unverified"));
    expect(await magpieApp("open", native)).toBe(false);
    expect(native.openPath).not.toHaveBeenCalled();
  });

  it("leaves manual recovery available after a missing installation or a failed launch", async () => {
    const native = fixture();
    native.applicationForProtocol.mockRejectedValueOnce(new Error("missing"));
    expect(await magpieApp("check", native)).toBe(false);
    native.openPath.mockResolvedValueOnce("failed");
    expect(await magpieApp("open", native)).toBe(false);
  });
});
