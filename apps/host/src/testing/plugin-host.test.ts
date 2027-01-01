import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.restoreAllMocks();
  vi.doUnmock("../main.ts");
  vi.doUnmock("@ramulus/host-service/runtime");
  vi.doUnmock("@ramulus/agents/pi-review");
  vi.doUnmock("../plugins/quickjs-runner.ts");
  vi.doUnmock("../plugins/github-drafts.ts");
  vi.doUnmock("../plugins/magpie-review.ts");
  vi.resetModules();
});

it.each([
  { managed: true, args: ["--listen", "127.0.0.1", "--port", "15321"], loader: true },
  { managed: false, args: ["--listen", "127.0.0.1", "--port", "15321"], loader: false },
  { managed: true, args: ["--preflight-host-db"], loader: false },
  { managed: false, args: [], loader: false },
])("standalone Host loader=$loader for managed=$managed, args=$args", async ({ managed, args, loader }) => {
  vi.doMock("@ramulus/host-service/runtime", () => ({ managedInstanceId: () => (managed ? "instance" : null) }));
  vi.doMock("../main.ts", () => ({}));
  const { takePluginOptions } = await import("../plugins/launch.ts");
  const argv = process.argv;
  try {
    process.argv = [...argv.slice(0, 2), ...args];
    await import("../standalone-plugins.ts");
    expect(process.argv.slice(2)).toEqual(args);
    expect(!!takePluginOptions().loadPrivatePlugins).toBe(loader);
  } finally {
    process.argv = argv;
  }
});

it.each(["missing runner", "failed qualification", "missing connector", "ready"])(
  "starts the core Host once with a %s",
  async (condition) => {
    vi.doMock("@ramulus/agents/pi-review", () => ({ qualifyPiReview: async () => undefined }));
    const runtime = { runtime: "quickjs-wasm-v1" };
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const drafts = vi.fn();
    const reviews = vi.fn();
    const connector = vi.fn(() => {
      if (condition === "missing connector") throw Error("private fixture detail");
      return { createGithubDrafts: drafts };
    });
    const main = vi.fn();
    const qualify = vi.fn(async () => (condition === "failed qualification" ? undefined : runtime));
    vi.doMock("../plugins/quickjs-runner.ts", () => {
      if (condition === "missing runner") throw Error("private fixture detail");
      return { qualifyDarwinScriptRuntime: qualify };
    });
    vi.doMock("../plugins/github-drafts.ts", connector);
    vi.doMock("../plugins/magpie-review.ts", () => ({ createMagpieReviews: reviews }));
    vi.doMock("../main.ts", async () => {
      const { takePluginOptions } = await import("../plugins/launch.ts");
      main(takePluginOptions());
      return {};
    });
    const argv = process.argv;
    try {
      process.argv = [...argv.slice(0, 2), "start", "--plugin-connectors=github,magpie", "--port", "1234"];
      await import("../private-plugins.ts");
      expect(process.argv.slice(2)).toEqual(["--port", "1234"]);
    } finally {
      process.argv = argv;
    }
    const ready = condition === "ready" || condition === "missing connector";
    expect(main).toHaveBeenCalledExactlyOnceWith({ loadPrivatePlugins: expect.any(Function) });
    expect(qualify).not.toHaveBeenCalled();
    expect(connector).not.toHaveBeenCalled();
    expect(warning).not.toHaveBeenCalled();
    const adapters = await main.mock.calls[0]![0].loadPrivatePlugins(new AbortController().signal);
    expect(adapters).toEqual(
      ready
        ? {
            pluginScripts: runtime,
            pluginGithubSource: expect.any(Function),
            pluginPersonalGithub: expect.any(Function),
            pluginRegistry: expect.any(Function),
            ...(condition === "ready" ? { pluginDrafts: drafts } : {}),
            pluginModels: expect.any(Function),
          }
        : undefined,
    );
    if (ready) {
      const vault = {};
      adapters.pluginModels(vault);
      expect(reviews).toHaveBeenCalledExactlyOnceWith(vault, undefined);
    }
    if (condition === "ready") expect(warning).not.toHaveBeenCalled();
    else {
      expect(warning).toHaveBeenCalledExactlyOnceWith("[host] plugin_runtime", expect.any(String));
      const payload = warning.mock.calls[0]![1];
      expect(payload).not.toContain("private fixture detail");
      expect(JSON.parse(payload)).toMatchObject({
        scripts: ready ? "ready" : "unavailable",
        connectors: { github: "unavailable", magpie: ready ? "ready" : "unavailable", pi: "disabled" },
      });
    }
    if (condition === "missing runner" || condition === "failed qualification")
      expect(connector).not.toHaveBeenCalled();
  },
);
