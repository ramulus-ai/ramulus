import { describe, expect, it } from "vitest";
import { resolveCliLocalHostEntry } from "./host-service.ts";

describe("resolveCliLocalHostEntry", () => {
  it("honors RAMULUS_HOST_ENTRY override first", () => {
    expect(resolveCliLocalHostEntry("/any/dir", { RAMULUS_HOST_ENTRY: "/custom/host/main.mjs" }, () => false)).toBe(
      "/custom/host/main.mjs",
    );
  });

  it("resolves packaged Resources/host/main.mjs from Resources/cli and Resources/cli/chunks", () => {
    const packagedHost = "/Applications/Ramulus.app/Contents/Resources/host/main.mjs";
    const exists = (p: string) => p === packagedHost;
    expect(resolveCliLocalHostEntry("/Applications/Ramulus.app/Contents/Resources/cli", {}, exists)).toBe(packagedHost);
    expect(resolveCliLocalHostEntry("/Applications/Ramulus.app/Contents/Resources/cli/chunks", {}, exists)).toBe(
      packagedHost,
    );
  });

  it("resolves monorepo apps/host/src/main.ts from apps/cli/src", () => {
    const devHost = "/repo/apps/host/src/main.ts";
    const exists = (p: string) => p === devHost;
    expect(resolveCliLocalHostEntry("/repo/apps/cli/src", {}, exists)).toBe(devHost);
  });
});
