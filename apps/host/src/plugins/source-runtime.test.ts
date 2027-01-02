import { afterEach, expect, it, vi } from "vitest";
import * as bun from "./bun-runtime.ts";
import * as launch from "./launch.ts";
import * as runner from "./quickjs-runner.ts";
import { prepareSourcePlugins, sourceOptions } from "./source-runtime.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("takes connector choices only from the source command prefix, keeping Host arguments separate", () => {
  expect(sourceOptions(["start", "--port", "1234"])).toEqual({
    command: "start",
    connectors: new Set(),
    forwarded: ["--port", "1234"],
  });
  expect(sourceOptions(["start", "--plugin-connectors=magpie,pi", "--port", "1234"])).toEqual({
    command: "start",
    connectors: new Set(["magpie", "pi"]),
    forwarded: ["--port", "1234"],
  });
  expect(sourceOptions(["start", "--plugin-connectors=bun", "--port", "1234"])).toEqual({
    command: "start",
    connectors: new Set(["bun"]),
    forwarded: ["--port", "1234"],
  });
  expect(
    sourceOptions(["start", "--plugin-connectors=bun", "--plugin-directory=/private/approved.json", "--port", "1234"]),
  ).toMatchObject({ directory: "/private/approved.json", forwarded: ["--port", "1234"] });
  expect(sourceOptions(["start", "--plugin-operations=/private/ops.json", "--port", "5555"])).toMatchObject({
    operations: "/private/ops.json",
    forwarded: ["--port", "5555"],
  });
  for (const args of [
    ["doctor", "--plugin-operations=relative"],
    ["start", "--port", "1234", "--plugin-operations=/private/ops.json"],
    ["start", "--plugin-operations=/one", "--plugin-operations=/two"],
    ["start", "--plugin-directory=../file"],
    ["start", "--plugin-directory=/dir", "--plugin-directory=/other"],
    ["start", "--port", "42", "--plugin-directory=/dir"],
    ["start", "--plugin-connectors=bun,bun"],
    ["start", "--plugin-connectors=pi"],
    ["start", "--plugin-connectors=magpie,providers"],
    ["start", "--plugin-connectors=providers,pi"],
    ["start", "--plugin-connectors="],
    ["start", "--plugin-connectors=github,github"],
    ["start", "--plugin-connectors=all"],
    ["start", "--plugin-connectors", "github"],
    ["start", "--port", "1234", "--plugin-connectors=github"],
    ["doctor", "--port", "1234"],
    ["--plugin-connectors=github"],
  ])
    expect(sourceOptions(args)).toBeUndefined();
});

it("preserves source editing without loading any requested adapter or revealing failure details", async () => {
  vi.spyOn(runner, "qualifyScriptRuntime").mockImplementationOnce(async (_signal, stage) => {
    stage?.("sandbox");
    throw Error("sensitive");
  });
  const { report, adapters } = await prepareSourcePlugins("start", new Set(["magpie", "pi", "github"]));
  expect(adapters).toBeUndefined();
  expect(report).toEqual({
    scripts: "unavailable",
    failedAt: "sandbox",
    connectors: { github: "unavailable", magpie: "unavailable", pi: "unavailable" },
  });
});

it("keeps probes read-only and installs just the requested adapters on the one-time Host entry", async () => {
  const runtime = { runtime: "quickjs-wasm-v1" as const, execute: vi.fn() };
  vi.spyOn(runner, "qualifyScriptRuntime").mockResolvedValue(runtime);
  const doctor = await prepareSourcePlugins("doctor", new Set(["github"]));
  expect(doctor.adapters).toBeUndefined();
  expect(doctor.report).toEqual({
    scripts: "ready",
    connectors: { github: "ready", magpie: "disabled", pi: "disabled" },
  });
  const first = await prepareSourcePlugins("start", new Set());
  const options = {
    pluginScripts: runtime,
    pluginGithubSource: expect.any(Function),
    pluginPersonalGithub: expect.any(Function),
    pluginRegistry: expect.any(Function),
  };
  expect(first.adapters).toEqual(options);
  const requested = sourceOptions(["start", "--plugin-connectors=providers", "--port", "1234"])!;
  expect(requested.forwarded).toEqual(["--port", "1234"]);
  const providers = await prepareSourcePlugins(requested.command, requested.connectors);
  expect(providers.report.connectors).toMatchObject({ providers: "ready", magpie: "disabled", pi: "disabled" });
  expect(providers.adapters).toEqual({ ...options, pluginModels: expect.any(Function) });
  expect((await prepareSourcePlugins("doctor", requested.connectors)).adapters).toBeUndefined();
  const second = await prepareSourcePlugins("start", new Set(["magpie"]));
  expect(second.adapters).toEqual({ ...options, pluginModels: expect.any(Function) });
});

it.each(["desktop", "nightly"] as const)(
  "keeps isolated scripts when the %s Bun or directory is damaged",
  async (mode) => {
    expect(sourceOptions([mode, "--plugin-connectors=bun"])).toBeUndefined();
    const runtime = { runtime: "quickjs-wasm-v1" as const, execute: vi.fn() };
    vi.spyOn(runner, "qualifyScriptRuntime").mockResolvedValue(runtime);
    const prepare = vi.spyOn(bun, "prepareBun").mockRejectedValue(new Error("invalid_binary"));
    const { adapters, report } = await prepareSourcePlugins(mode, new Set(["bun"]), "/missing/desktop.json");
    expect(prepare).toHaveBeenCalledWith(mode);
    expect(report).toMatchObject({ scripts: "ready", directory: "unavailable", connectors: { bun: "unavailable" } });
    expect(adapters?.pluginScripts).toBe(runtime);
    expect(adapters?.pluginBun).toBeUndefined();
    expect(adapters?.pluginBunRepair).toBe("desktop");
    expect(adapters?.pluginDirectory).toBeUndefined();
  },
);

it.each(["doctor", "start"] as const)("uses only bundled Bun for standalone Nightly %s", async (command) => {
  vi.stubGlobal("__RAMULUS_BUNDLED_PLUGIN_RUNTIME__", true);
  const runtime = { runtime: "quickjs-wasm-v1" as const, execute: vi.fn() };
  vi.spyOn(runner, "qualifyScriptRuntime").mockResolvedValue(runtime);
  const prepare = vi.spyOn(bun, "prepareBun").mockRejectedValue(Error("invalid_binary"));
  const { adapters, report } = await prepareSourcePlugins(command, new Set(["bun"]));
  expect(prepare).toHaveBeenCalledExactlyOnceWith("nightly");
  expect(report).toMatchObject({ scripts: "ready", connectors: { bun: "unavailable" } });
  if (command === "doctor") expect(adapters).toBeUndefined();
  else expect(adapters).toMatchObject({ pluginScripts: runtime, pluginBunRepair: "desktop" });
});

it("offers self-managed repair only when the explicitly requested Bun connector failed", async () => {
  const runtime = { runtime: "quickjs-wasm-v1" as const, execute: vi.fn() };
  vi.spyOn(runner, "qualifyScriptRuntime").mockResolvedValue(runtime);
  const ready = vi.fn<Awaited<ReturnType<typeof bun.prepareBun>>>();
  const prepare = vi.spyOn(bun, "prepareBun").mockRejectedValueOnce(Error("digest_mismatch")).mockResolvedValue(ready);
  expect((await prepareSourcePlugins("start", new Set())).adapters?.pluginBunRepair).toBeUndefined();
  expect(prepare).not.toHaveBeenCalled();
  const failed = await prepareSourcePlugins("start", new Set(["bun"]));
  expect(failed.adapters).toMatchObject({ pluginScripts: runtime, pluginBunRepair: "self-managed" });
  expect(failed.adapters?.pluginBun).toBeUndefined();
  const healthy = await prepareSourcePlugins("start", new Set(["bun"]));
  expect(healthy.adapters?.pluginBun).toBe(ready);
  expect(healthy.adapters?.pluginBunRepair).toBeUndefined();
  expect(ready).not.toHaveBeenCalled();
});

it("cannot turn an ordinary Host into a script Host after initialization", () => {
  expect(launch.takePluginOptions()).toEqual({});
  expect(() => launch.provideScriptRuntime(async () => undefined)).toThrow();
  expect(() => launch.takePluginOptions()).toThrow();
});
