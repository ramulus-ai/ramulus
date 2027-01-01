import { expect, it, vi } from "vitest";

it("excludes experimental commands while keeping Library plugins in a non-preview CLI", async () => {
  vi.stubGlobal("__RAMULUS_PLUGIN_PREVIEW__", false);
  try {
    const { runCli } = await import("./cli.ts");
    const env = { RAMULUS_DISTRIBUTION: "nightly", RAMULUS_PLUGIN_PREVIEW: "1" };
    const result = await runCli(["commands", "--json"], env);
    const names: string[] = JSON.parse(result.stdout).data.map((row: { fullCommand: string }) => row.fullCommand);
    expect(names).toContain("library plugin list");
    expect(names.some((name) => name.startsWith("plugin "))).toBe(false);
    expect((await runCli(["plugin", "--help"], env)).exitCode).not.toBe(0);
  } finally {
    vi.unstubAllGlobals();
  }
}, 20000);
