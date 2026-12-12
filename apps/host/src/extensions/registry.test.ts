import { type ComputerExtension, EXTENSION_CONTRACT_VERSION } from "@ramulus/extensions";
import { expect, it, vi } from "vitest";
import { HostExtensions } from "./registry.ts";

function computer(overrides: Partial<ComputerExtension> = {}): ComputerExtension {
  return {
    manifest: {
      id: "fixture",
      name: "Fixture",
      kind: "computer",
      version: "1.0.0",
      contractVersion: EXTENSION_CONTRACT_VERSION,
    },
    probe: async () => ({ status: "ready", version: "2.0.0", message: null }),
    ...overrides,
  };
}

it("rejects duplicate IDs and incompatible manifests before probing", () => {
  const plugin = computer();
  expect(() => new HostExtensions([plugin, plugin])).toThrow("Duplicate Host extension");
  const unsupported = { ...plugin, manifest: { ...plugin.manifest, contractVersion: 2 } };
  expect(() => new HostExtensions([unsupported as unknown as ComputerExtension])).toThrow();
});

it("coalesces readiness probes and aborts the owned operation on shutdown", async () => {
  const probe = vi.fn<ComputerExtension["probe"]>(
    (signal) =>
      new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })),
  );
  const close = vi.fn(async () => {});
  const ext = computer({ probe, close });
  const registry = new HostExtensions([ext]);
  expect(registry.computer("fixture")).toBe(ext);
  const first = registry.list();
  const second = registry.list();
  expect(probe).toHaveBeenCalledTimes(1);
  await Promise.all([registry.close(), registry.close()]);
  expect(close).toHaveBeenCalledTimes(1);
  expect(await first).toEqual(await second);
  expect((await first)[0]?.readiness?.status).toBe("unavailable");
  expect(await registry.list()).toEqual([]);
});
