import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createCliStatusReader, resolveCliLocalHostEntry } from "./host-service.ts";

describe("resolveCliLocalHostEntry", () => {
  it("honors RAMULUS_HOST_ENTRY override first", () => {
    const override = resolve("/custom/host/main.mjs");
    expect(resolveCliLocalHostEntry(resolve("/any/dir"), { RAMULUS_HOST_ENTRY: override }, () => false)).toBe(override);
  });

  it("resolves packaged Resources/host/main.mjs from Resources/cli and Resources/cli/chunks", () => {
    const packagedHost = resolve("/Applications/Ramulus.app/Contents/Resources/host/main.mjs");
    const exists = (p: string) => p === packagedHost;
    expect(resolveCliLocalHostEntry(resolve("/Applications/Ramulus.app/Contents/Resources/cli"), {}, exists)).toBe(
      packagedHost,
    );
    expect(
      resolveCliLocalHostEntry(resolve("/Applications/Ramulus.app/Contents/Resources/cli/chunks"), {}, exists),
    ).toBe(packagedHost);
  });

  it("resolves monorepo apps/host/src/main.ts from apps/cli/src", () => {
    const devHost = resolve("/repo/apps/host/src/main.ts");
    const exists = (p: string) => p === devHost;
    expect(resolveCliLocalHostEntry(resolve("/repo/apps/cli/src"), {}, exists)).toBe(devHost);
  });
});

const createControl = vi.hoisted(() => vi.fn());
vi.mock("@ramulus/host-service/client", () => ({ createLocalHostControl: createControl }));

it("reuses authenticated service control without caching a stale Host observation", async () => {
  const env = { RAMULUS_HOST_ENTRY: resolve("fixture/entry.mjs") };
  const status = vi.fn().mockResolvedValueOnce({ state: "absent" }).mockResolvedValueOnce({ state: "running" });
  createControl.mockReturnValueOnce({ status });
  const read = createCliStatusReader(env);
  await expect(read()).resolves.toEqual({ state: "absent" });
  await expect(read()).resolves.toEqual({ state: "running" });
  expect(status).toHaveBeenCalledTimes(2);
  expect(createControl).toHaveBeenCalledTimes(1);
  expect(createControl).toHaveBeenCalledWith(env.RAMULUS_HOST_ENTRY, env);
});
