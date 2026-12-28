import { afterEach, expect, it, vi } from "vitest";
import * as launch from "./launch.ts";
import * as runner from "./quickjs-runner.ts";
import { prepareSourcePlugins, sourceOptions } from "./source-runtime.ts";

afterEach(() => {
  vi.restoreAllMocks();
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
  const provide = vi.spyOn(launch, "provideScriptRuntime").mockImplementation(() => {});
  vi.spyOn(runner, "qualifyDarwinScriptRuntime").mockImplementationOnce(async (_signal, stage) => {
    stage?.("sandbox");
    throw Error("sensitive");
  });
  expect(await prepareSourcePlugins("start", new Set(["magpie", "pi", "github"]))).toEqual({
    scripts: "unavailable",
    failedAt: "sandbox",
    connectors: { github: "unavailable", magpie: "unavailable", pi: "unavailable" },
  });
  expect(provide).not.toHaveBeenCalled();
});

it("keeps probes read-only and installs just the requested adapters on the one-time Host entry", async () => {
  const provide = vi.spyOn(launch, "provideScriptRuntime").mockImplementation(() => {});
  const runtime = { runtime: "quickjs-wasm-v1" as const, execute: vi.fn() };
  vi.spyOn(runner, "qualifyDarwinScriptRuntime").mockResolvedValue(runtime);
  const doctor = await prepareSourcePlugins("doctor", new Set(["github"]));
  expect(doctor).toEqual({ scripts: "ready", connectors: { github: "ready", magpie: "disabled", pi: "disabled" } });
  expect(provide).not.toHaveBeenCalled();
  await prepareSourcePlugins("start", new Set());
  const options = {
    pluginScripts: runtime,
    pluginGithubSource: expect.any(Function),
    pluginPersonalGithub: expect.any(Function),
    pluginRegistry: expect.any(Function),
  };
  expect(provide).toHaveBeenLastCalledWith(options);
  await prepareSourcePlugins("start", new Set(["magpie"]));
  expect(provide).toHaveBeenLastCalledWith({ ...options, pluginModels: expect.any(Function) });
});

it("cannot turn an ordinary Host into a script Host after initialization", () => {
  expect(launch.takePluginOptions()).toEqual({});
  expect(() =>
    launch.provideScriptRuntime({ pluginScripts: { runtime: "quickjs-wasm-v1", execute: vi.fn() } }),
  ).toThrow();
  expect(() => launch.takePluginOptions()).toThrow();
});
