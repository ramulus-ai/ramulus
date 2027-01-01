import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSession, LibraryLaunch } from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type AcpAgentConfig, createAcpAdapter, geminiConfig, opencodeConfig } from "./acp.ts";
import { additionalAcpAgents } from "./acp-agents.ts";
import { ACP_REGISTRY_BUILTIN_MAP } from "./acp-registry.ts";
import { parseMiniMaxGoal } from "./internal/acp-goal.ts";
import {
  createMagpieLaunch,
  MAGPIE_ACP_BINDING_ENV,
  MAGPIE_ACP_KEY_ENV,
  MAGPIE_ACP_URL_ENV,
  verifyLocalMagpieModels,
} from "./internal/acp-magpie.ts";
import { mergeOpenCodePermissionConfig, stageOpenCodeLibrary } from "./internal/library.ts";
import { getNativeSyncSpec } from "./native-sync-spec.ts";
import { getAgentManifest } from "./registry.ts";
import { EventLog, fixtureEnv, startOptions } from "./testing/harness.ts";

const dirs: string[] = [];
const sessions: AgentSession[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(sessions.splice(0).map((s) => s.close()));
  await Promise.all(dirs.splice(0).map((p) => rm(p, { force: true, recursive: true })));
});
async function directory() {
  const dir = await mkdtemp(join(tmpdir(), "ramulus-new-acp-"));
  dirs.push(dir);
  return dir;
}
function integration(id: string) {
  const config = additionalAcpAgents.find((a) => a.id === id);
  if (!config) throw new Error(id);
  return config;
}
function fixture(id: string, env: NodeJS.ProcessEnv = {}) {
  const fx = fixtureEnv(id, "fake-acp.mjs", {
    FAKE_ACP_LIST: "1",
    FAKE_ACP_FORK: "1",
    FAKE_ACP_RESUME: "1",
    FAKE_ACP_CLOSE: "1",
    ...env,
  });
  dirs.push(fx.dir);
  return { fx, agent: createAcpAdapter(integration(id), { env: fx.env, gatewayProfileRoot: join(fx.dir, "gateway") }) };
}
const modes = (...ids: string[]) =>
  JSON.stringify({ currentModeId: ids[0], availableModes: ids.map((id) => ({ id, name: id })) });
const bound = { [MAGPIE_ACP_URL_ENV]: "http://127.0.0.1:3425/v1", [MAGPIE_ACP_BINDING_ENV]: "credential-1" };
const route = "group/sample";
function gateway() {
  const fetcher = vi.fn(async () =>
    Response.json({
      data: [
        {
          id: route,
          context_length: 64000,
          max_output_tokens: 8000,
          reasoning_levels: ["low", "high"],
          modalities: { input: ["image", "text"] },
        },
        { id: route },
        { id: "{env:IGNORED}" },
        { id: "embeddings/vector", type: "embedding" },
      ],
    }),
  );
  vi.stubGlobal("fetch", fetcher);
  return fetcher;
}
function effortFixture(config: AcpAgentConfig) {
  const effortIds: Record<string, string> = {
    grok: "reasoning_effort",
    copilot: "reasoning_effort",
    "deepseek-harness": "reasoning_effort",
    hermes: "reasoning_effort",
    "minimax-code": "thinkingEffort",
    kimi: "thinking",
    omp: "thinking",
    goose: "thinking_effort",
    opencode: "effort",
    kilo: "effort",
  };
  const configId = effortIds[config.id] ?? "thought_level";
  const ask = config.modes.ask;
  const mode = typeof ask === "string" ? ask : (ask?.[0] ?? "default");
  const fx = fixtureEnv(config.id, "fake-acp.mjs", {
    FAKE_ACP_MODES_JSON: modes(mode),
    FAKE_ACP_EFFORT_ID: configId,
    FAKE_ACP_COPILOT_PERMS: config.id === "copilot" ? "1" : "",
    FAKE_ACP_CLINE_PERMS: config.id === "cline" ? "1" : "",
    FAKE_MINIMAX: config.id === "minimax-code" ? "1" : "",
  });
  dirs.push(fx.dir);
  return { fx, configId };
}

describe("Built-in ACP integrations", () => {
  it.each([geminiConfig, opencodeConfig, ...additionalAcpAgents])(
    "$id applies only confirmed live effort controls",
    async (config) => {
      const { fx, configId } = effortFixture(config);
      const selected = { model: "m2", effort: "medium" };
      const session = await createAcpAdapter(config, { env: fx.env }).start(startOptions(fx.dir, selected));
      sessions.push(session);
      const events = new EventLog(session);
      expect(session.effortSetting?.()).toEqual({ sent: "medium", reported: "medium" });
      expect(await session.updateSessionEffort?.("high", selected)).toBe(false);
      await session.send({ text: "hang", mentions: [] });
      await events.waitFor("permission.requested");
      const before = fx.inbound().length;
      expect(await session.updateSessionEffort?.("max", selected)).toBe(false);
      const supported = ["opencode", "grok", "copilot", "goose", "deepseek-harness", "codebuddy"].includes(config.id);
      expect(await session.updateSessionEffort?.("high", selected)).toBe(supported);
      const level = supported ? "high" : "medium";
      expect(session.effortSetting?.()).toEqual({ sent: level, reported: level });
      expect(fx.inbound().slice(before)).toMatchObject(
        supported
          ? [
              {
                method: "session/set_config_option",
                params: { sessionId: "sess-1", configId, value: "high" },
              },
            ]
          : [],
      );
      await session.cancel();
      await events.waitFor("turn.done");
      expect(await session.updateSessionEffort?.("medium", selected)).toBe(false);
    },
  );
  it.each([true, false])("reports the next-turn ACP fallback only with a selector (%s)", async (hasSelector) => {
    const fx = fixtureEnv(
      "opencode",
      "fake-acp.mjs",
      hasSelector ? { FAKE_ACP_EFFORT_ID: "effort" } : { FAKE_ACP_FAMILY_ONLY: "1" },
    );
    dirs.push(fx.dir);
    const initial = { model: "m2", effort: "medium" };
    const session = await createAcpAdapter(opencodeConfig, { env: fx.env }).start(startOptions(fx.dir, initial));
    sessions.push(session);
    expect(await session.configureModel?.({ ...initial, effort: "max" }, initial)).toBe(true);
    expect(session.effortSetting?.()).toEqual(hasSelector ? { sent: "high", reported: "high" } : { sent: null });
  });

  it("binds an explicit Copilot provider at launch and leaves native defaults alone", async () => {
    for (const model of ["local/m1", null]) {
      const { agent, fx } = fixture("copilot", { FAKE_ACP_COPILOT_PERMS: "1" });
      const session = await agent.start(startOptions(fx.dir, { model, effort: "low" }));
      sessions.push(session);
      expect(fx.argv()).toEqual(["--acp", "--stdio", ...(model ? ["--model", model] : [])]);
    }
  });

  // Exercise the real registration (including launch flags and permission controls) with
  // a session advertising a selector. A given native account/model may omit that selector.
  it.each([geminiConfig, opencodeConfig, ...additionalAcpAgents])(
    "$id applies an advertised effort before each prompt in the same native session",
    async (config) => {
      const { fx, configId } = effortFixture(config);
      const first = { model: "m2", effort: "high" };
      const adapter = createAcpAdapter(config, { env: fx.env });
      let session = await adapter.start(startOptions(fx.dir, first));
      sessions.push(session);
      let events = new EventLog(session);
      await session.send({ text: "first", mentions: [] });
      await events.waitFor("turn.done");
      const second = { ...first, effort: "low" };
      const reused = await session.configureModel?.(second, first);
      expect(reused).toBe(config.id !== "omp");
      if (!reused) {
        const ref = session.nativeRef();
        if (!ref) throw new Error("Missing native session");
        await session.close();
        sessions.pop();
        session = await adapter.resume(ref, startOptions(fx.dir, second));
        sessions.push(session);
        expect(session.nativeRef()).toEqual(ref);
        events = new EventLog(session);
      }
      await session.send({ text: "second", mentions: [] });
      await EventLog.until(() => events.of("turn.done").length === (reused ? 2 : 1));
      const steps = fx
        .inbound()
        .filter(
          (f) =>
            f.method === "session/prompt" ||
            (f.method === "session/set_config_option" && (f.params as { configId: string }).configId === configId),
        );
      expect(steps).toMatchObject([
        { method: "session/set_config_option", params: { sessionId: "sess-1", configId, value: "high" } },
        { method: "session/prompt", params: { sessionId: "sess-1" } },
        { method: "session/set_config_option", params: { sessionId: "sess-1", configId, value: "low" } },
        { method: "session/prompt", params: { sessionId: "sess-1" } },
      ]);
    },
  );
  it.each([
    ["kilo", "kilo", "@kilocode/cli", ["acp"]],
    ["factory-droid", "droid", "droid", ["exec", "--output-format", "acp-daemon"]],
    ["minimax-code", "mcode", "@minimax-ai/code", ["acp"]],
  ] as const)("registers %s consistently across install, profiles and ACP", async (id, command, pkg, args) => {
    expect(getAgentManifest(id)).toMatchObject({
      command,
      installer: { npmPackage: pkg },
      profile: { supported: true },
    });
    expect(getNativeSyncSpec(id)?.binaryNames).toContain(command);
    expect(ACP_REGISTRY_BUILTIN_MAP[id]).toBe(id);
    expect(integration(id)).toMatchObject({ command, args });
    const { agent } = fixture(id, { KILO_API_KEY: "fixture-only" });
    const report = await agent.probe();
    expect(report.status).toBe("ready");
    expect(report.capabilities).toMatchObject({ resume: true, fork: true, nativeSessions: true });
    expect(report.capabilities?.permissionModes).toEqual(["read-only", "ask", "auto", "full"]);
  });

  it("detects Cline 3 provider state without exposing keys or loading sibling MCP settings", async () => {
    const root = await directory();
    const settings = join(root, "data", "settings");
    await mkdir(settings, { recursive: true });
    const provider = "openai-compatible";
    const entry = JSON.stringify({
      lastUsedProvider: provider,
      providers: {
        [provider]: { settings: { provider, apiKey: "private-provider-fixture", baseUrl: bound[MAGPIE_ACP_URL_ENV] } },
      },
    });
    await writeFile(join(settings, "providers.json"), entry);
    await writeFile(join(settings, "cline_mcp_settings.json"), "{}");
    const env = { CLINE_DIR: root };
    const config = integration("cline");
    const report = await config.probeLogin!("cline", env);
    expect(report).toMatchObject({
      state: "ready",
      auth: { accounts: [{ provider, endpoint: bound[MAGPIE_ACP_URL_ENV] }] },
    });
    expect(JSON.stringify(report)).not.toContain("private-provider-fixture");
    const isolated = join(root, "staged");
    await config.isolateDiscovery!(isolated, root, { env, extraArgs: [] }, "catalog");
    const output = join(isolated, "data", "settings");
    expect(await readFile(join(output, "providers.json"), "utf8")).toBe(entry);
    await expect(readFile(join(output, "cline_mcp_settings.json"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("uses Cline's native history update only for a compatible runtime and preserves account scope", async () => {
    const { agent, fx } = fixture("cline", {
      FAKE_ACP_NAME: "cline",
      FAKE_VERSION: "3.0.76",
      FAKE_ACP_CLINE_PERMS: "1",
      FAKE_ACP_MODES_JSON: modes("act", "plan"),
    });
    const session = await agent.start(startOptions(fx.dir));
    sessions.push(session);
    expect(await session.setTitle?.("Review draft")).toBe(true);
    expect(fx.log().find((r) => r.historyUpdate)?.historyUpdate).toEqual([
      "history",
      "--json",
      "--config",
      fx.env.CLINE_DIR,
      "update",
      "--session-id=sess-1",
      "--title=Review draft",
    ]);
    const older = fixture("cline", {
      FAKE_ACP_NAME: "cline",
      FAKE_VERSION: "3.0.0",
      FAKE_ACP_CLINE_PERMS: "1",
      FAKE_ACP_MODES_JSON: modes("act", "plan"),
    });
    const legacy = await older.agent.start(startOptions(older.fx.dir));
    sessions.push(legacy);
    expect(await legacy.setTitle?.("Test")).toBe(false);
  });
  it("filters ACP lists even when the remote ignores the workspace", async () => {
    const { agent, fx } = fixture("kilo", { FAKE_ACP_LIST_CWD: "/different-workspace" });
    expect(await agent.listNativeSessions?.(fx.dir)).toEqual([]);
    expect(await agent.listNativeSessions?.(fx.dir, { scope: "all" })).toMatchObject([{ cwd: "/different-workspace" }]);
  });

  it("replays only the requested Cline v3 session without sharing its writable store", async () => {
    const root = await directory();
    const data = join(root, "data", "sessions", "fixture");
    await mkdir(data, { recursive: true });
    const messages = join(data, "fixture.messages.json");
    await writeFile(messages, "[]");
    await writeFile(join(data, "fixture.json"), JSON.stringify({ session_id: "fixture", messages_path: messages }));
    const temp = join(root, "temp");
    await integration("cline").isolateDiscovery!(
      temp,
      root,
      { env: { CLINE_DIR: root }, extraArgs: [] },
      "history",
      "fixture",
    );
    const privateData = join(temp, "data", "sessions", "fixture");
    const staged = join(privateData, "fixture.messages.json");
    expect(JSON.parse(await readFile(join(privateData, "fixture.json"), "utf8")).messages_path).toBe(staged);
    await writeFile(staged, "replayed");
    expect(await readFile(messages, "utf8")).toBe("[]");
  });

  it("does not treat a Kilo model list as a login, and preserves native Kilo config during staging", async () => {
    const { agent, fx } = fixture("kilo", { FAKE_ACP_MODES_JSON: modes("code", "plan") });
    const report = await agent.probe();
    expect(report.status).toBe("needs-login");
    expect(fx.inbound().some((m) => m.method === "session/new")).toBe(false);
    const library: LibraryLaunch = {
      directory: join(fx.dir, "library"),
      instructions: "custom instructions",
      guidanceScenario: "default",
      skills: [{ kind: "skill", name: "demo", description: "Demo", text: "Example" }],
      servers: [],
      hooks: [],
    };
    const staged = await stageOpenCodeLibrary(
      library,
      { KILO_CONFIG_CONTENT: JSON.stringify({ skills: { paths: ["existing"] }, model: "p/m" }) },
      "kilo",
    );
    const cfg = JSON.parse(mergeOpenCodePermissionConfig(staged, "ask", "kilo").KILO_CONFIG_CONTENT!);
    expect(cfg).toMatchObject({
      skills: { paths: ["existing", join(library.directory, "skills")] },
      permission: "ask",
      model: "p/m",
    });
    const session = await agent.start(startOptions(fx.dir, { library, permissionMode: "read-only" }));
    sessions.push(session);
    expect(fx.inbound()).toContainEqual(
      expect.objectContaining({ method: "session/set_mode", params: expect.objectContaining({ modeId: "plan" }) }),
    );
    expect(await session.setPermissionMode?.("auto")).toBe(false);
    expect(session.steer).toBeUndefined();
  });

  it("uses ACP to check profile sign-in when the CLI has no separate status command", async () => {
    const droid = fixture("factory-droid", { FAKE_DROID_AUTH: "unauthenticated" });
    const mini = fixture("minimax-code", { FAKE_MINIMAX: "1", FAKE_ACP_MODES_JSON: modes("default", "plan") });
    const profile = await directory();
    expect((await droid.agent.auth?.probeProfile?.({ HOME: profile }))?.state).toBe("unauthenticated");
    expect((await mini.agent.auth?.probeProfile?.({ MINIMAX_DATA_DIR: profile }))?.state).toBe("authenticated");
    expect(droid.fx.inbound().map((m) => m.method)).toEqual(["initialize", "auth/status"]);
  });

  it("does not start a Factory pairing flow in the background and keeps configured gateway models distinct", async () => {
    const fetcher = gateway();
    const { agent, fx } = fixture("factory-droid", { FAKE_DROID_AUTH: "unauthenticated" });
    const report = await agent.probe(undefined, bound);
    expect(report).toMatchObject({
      status: "needs-login",
      auth: { state: "unauthenticated" },
      models: [{ id: `custom:magpie/${route}`, provider: "magpie" }],
    });
    expect(fx.inbound().map((m) => m.method)).toEqual(["initialize", "auth/status"]);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fx.argv()).toContain("--settings");
    const session = await agent.start(
      startOptions(fx.dir, {
        permissionMode: "auto",
        library: {
          guidanceScenario: "default",
          directory: join(fx.dir, "lib"),
          instructions: "read this",
          skills: [],
          servers: [],
          hooks: [],
        },
      }),
    );
    sessions.push(session);
    const argv = fx
      .log()
      .filter((r) => r.argv)
      .at(-1)?.argv as string[];
    expect(argv).toEqual([
      "exec",
      "--output-format",
      "acp-daemon",
      "--auto",
      "low",
      "--append-system-prompt-file",
      join(fx.dir, "lib", "acp-context.md"),
    ]);
    expect(await readFile(argv.at(-1)!, "utf8")).toContain("read this");
    expect(await session.setPermissionMode?.("full")).toBe(false);
  });

  it("merges approved Droid hooks with gateway models without leaking hooks into discovery", async () => {
    gateway();
    const { agent, fx } = fixture("factory-droid");
    const library: LibraryLaunch = {
      guidanceScenario: "default",
      directory: join(fx.dir, "lib"),
      instructions: "",
      skills: [],
      servers: [],
      hooks: [
        {
          id: "h-1",
          hook: {
            kind: "hook",
            name: "guard",
            event: "before-tool",
            matcher: "shell",
            command: "echo fixture",
            timeout: 10,
          },
        },
      ],
    };
    const session = await agent.start(startOptions(fx.dir, { env: bound, permissionMode: "ask", library }));
    sessions.push(session);
    const args = fx.argv();
    expect(args.filter((a) => a === "--settings")).toHaveLength(1);
    const file = args[args.indexOf("--settings") + 1]!;
    expect(file).toBe(join(library.directory, "droid-settings.json"));
    expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({
      customModels: [{ model: route }],
      hooks: { PreToolUse: [{ matcher: expect.stringContaining("Execute"), hooks: [{ command: "echo fixture" }] }] },
    });
    const base = await createMagpieLaunch("factory-droid", join(fx.dir, "gateway"))(
      { env: bound, extraArgs: [] },
      "probe",
    );
    expect(await readFile(base.extraArgs.at(-1)!, "utf8")).not.toContain("echo fixture");
  });

  it("honors MiniMax's independent plan and permission controls, steering and goal updates", async () => {
    const { agent, fx } = fixture("minimax-code", { FAKE_MINIMAX: "1", FAKE_ACP_MODES_JSON: modes("default", "plan") });
    const ready = await agent.probe();
    expect(ready.auth?.methods.map((m) => m.id)).toEqual([
      "minimax-code-login-global",
      "minimax-code-login",
      "magpie_gateway",
    ]);
    expect(ready.capabilities).toMatchObject({ steer: true, goalState: true });
    const session = await agent.start(startOptions(fx.dir, { permissionMode: "read-only" }));
    sessions.push(session);
    const events = new EventLog(session);
    expect(await session.setPermissionMode?.("full")).toBe(true);
    expect(await session.setPermissionMode?.("ask")).toBe(true);
    expect(
      fx
        .inbound()
        .filter((x) => x.method === "session/set_mode")
        .map((x) => x.params),
    ).toMatchObject([{ modeId: "plan" }, { modeId: "default" }]);
    expect(
      fx
        .inbound()
        .filter((x) => x.method === "session/set_config_option")
        .map((x) => x.params),
    ).toMatchObject([
      { configId: "permissionMode", value: "default" },
      { configId: "permissionMode", value: "bypassPermissions" },
      { configId: "permissionMode", value: "default" },
    ]);
    await session.send({ text: "goal-run", mentions: [] });
    expect(await events.waitFor("goal.updated")).toMatchObject({ goal: { objective: "Test goal", tokensUsed: 42 } });
    await session.steer?.({ text: "Please clarify", mentions: [] });
    expect(fx.inbound()).toContainEqual(
      expect.objectContaining({
        method: "mcode/session/steer",
        params: { sessionId: "sess-1", text: "Please clarify" },
      }),
    );
    expect(await session.updateGoal?.({ kind: "pause" })).toMatchObject({ status: "paused" });
    expect(await session.updateGoal?.({ kind: "edit", objective: "Revised goal", tokenBudget: 700 })).toMatchObject({
      status: "paused",
      objective: "Revised goal",
      tokenBudget: 700,
    });
    expect(await session.updateGoal?.({ kind: "clear" })).toBeNull();
    expect(parseMiniMaxGoal({ sessionId: "wrong", status: "active", objective: "Other" }, "sess-1")).toBeUndefined();
    await session.cancel();
    expect((await events.waitFor("turn.done")).status).toBe("interrupted");
  });

  it("rejects a read-only launch when the native mode is privileged or a required plan is absent", async () => {
    const kiro = fixture("kiro", { FAKE_ACP_MODES_JSON: modes("auto", "yolo") });
    await expect(kiro.agent.start(startOptions(kiro.fx.dir, { permissionMode: "read-only" }))).rejects.toMatchObject({
      code: "unsupported",
    });
    const mini = fixture("minimax-code", { FAKE_MINIMAX: "1", FAKE_ACP_MODES_JSON: modes("default") });
    await expect(mini.agent.start(startOptions(mini.fx.dir, { permissionMode: "read-only" }))).rejects.toMatchObject({
      code: "unsupported",
    });
  });

  it("distinguishes Kimi's legacy manual fallback from its advertised planning mode", async () => {
    for (const hasPlan of [false, true]) {
      const { agent } = fixture("kimi", {
        KIMI_API_KEY: "fixture-only",
        FAKE_ACP_MODES_JSON: hasPlan ? modes("default", "plan") : modes("auto", "default"),
      });
      expect((await agent.probe()).capabilities?.readOnlyEnforcement).toBe(hasPlan ? "plan" : "approval");
    }
  });

  it("keeps read-only active when only ask is available and refuses shell execution even without a file diff", async () => {
    const { agent, fx } = fixture("qoder");
    expect(agent.capabilities().readOnlyEnforcement).toBe("approval");
    const session = await agent.start(startOptions(fx.dir, { permissionMode: "read-only" }));
    sessions.push(session);
    const events = new EventLog(session);
    await session.send({ text: "approve", mentions: [] });
    await events.waitFor("turn.done");
    expect(events.of("permission.requested")).toHaveLength(0);
    expect(fx.inbound().find((m) => m.id === 1000)).toMatchObject({ result: { outcome: { optionId: "cancel" } } });
  });
});

describe("Explicit local Magpie bindings", () => {
  it.each(["kilo", "factory-droid", "minimax-code"])(
    "isolates %s routes and avoids credential or history changes during discovery",
    async (id) => {
      const dir = await directory();
      const cache = createMagpieLaunch(id, dir);
      const fetcher = gateway();
      const config = integration(id);
      const launch = { env: { ...bound, HOME: dir, [MAGPIE_ACP_KEY_ENV]: "local" }, extraArgs: [] };
      const live = await cache(launch, "open");
      const file = live.env.KILO_CONFIG || live.extraArgs[1] || join(live.env.MINIMAX_DATA_DIR!, "config.yaml");
      const contents = await readFile(file, "utf8");
      expect(contents).toContain(route);
      expect(contents).not.toContain("IGNORED");
      expect(contents).not.toContain("embeddings/vector");
      expect(live.env[MAGPIE_ACP_URL_ENV]).toBeUndefined();
      expect(live.env[MAGPIE_ACP_BINDING_ENV]).toBeUndefined();
      expect(live.env[MAGPIE_ACP_KEY_ENV]).toBeUndefined();
      const probeDir = join(dir, "probe");
      await mkdir(probeDir);
      const probe = await config.isolateDiscovery!(probeDir, dir, live, "catalog");
      expect(probe.env.MINIMAX_DATA_DIR || probe.env.HOME).toContain(probeDir);
      if (id === "minimax-code") {
        for (const raw of [contents, await readFile(join(probe.env.MINIMAX_DATA_DIR!, "config.yaml"), "utf8")]) {
          expect(JSON.parse(raw).custom_provider.magpie.models[route]).toMatchObject({
            limit: { context: 64000, output: 8000 },
            thinking: { effortOptions: ["low", "high"] },
          });
        }
      }
      const history = await cache(launch, "history");
      expect(history.env.MINIMAX_DATA_DIR).toEqual(live.env.MINIMAX_DATA_DIR);
      await cache(launch, "commands");
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(await readFile(file, "utf8")).toEqual(contents);
      fetcher.mockResolvedValueOnce(Response.json({ data: [{ id: "group/new-model" }] }));
      await cache(launch, "open");
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(await readFile(file, "utf8")).toContain("group/new-model");
      expect(await readFile(file, "utf8")).not.toContain(route);
      expect(await cache({ env: { HOME: dir }, extraArgs: [] }, "open")).toEqual({ env: { HOME: dir }, extraArgs: [] });
    },
  );

  it.each(["kilo", "factory-droid", "minimax-code"])(
    "rejects a remote Magpie binding for %s before fetching models or creating a profile",
    async (id) => {
      const dir = await directory();
      const fetcher = gateway();
      const env = {
        ...bound,
        [MAGPIE_ACP_URL_ENV]: "https://remote.magpie.example/v1",
        [MAGPIE_ACP_KEY_ENV]: "remote-magpie-key-fixture",
      };

      await expect(createMagpieLaunch(id, dir)({ env, extraArgs: [] }, "open")).rejects.toMatchObject({
        code: "unsupported",
        message: expect.stringContaining("local Magpie endpoint"),
      });
      expect(fetcher).not.toHaveBeenCalled();
      expect(await readdir(dir)).toEqual([]);
    },
  );

  it("passes a local gateway key only to Kilo via the environment and disables redirects", async () => {
    const dir = await directory();
    const fetcher = gateway();
    const key = "sensitive-gateway-value";
    const launch = { env: { ...bound, [MAGPIE_ACP_KEY_ENV]: key }, extraArgs: [] };
    const selected = await createMagpieLaunch("kilo", dir)(launch, "open");
    expect(selected.env.KILO_MAGPIE_TOKEN).toBe(key);
    expect(await readFile(selected.env.KILO_CONFIG!, "utf8")).not.toContain(key);
    expect(fetcher).toHaveBeenCalledWith(
      `${bound[MAGPIE_ACP_URL_ENV]}/models`,
      expect.objectContaining({ redirect: "error" }),
    );
    for (const id of ["factory-droid", "minimax-code"]) {
      await expect(createMagpieLaunch(id, dir)(launch, "open")).rejects.toMatchObject({ code: "unsupported" });
    }
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("preserves MiniMax wire IDs while associating Magpie models with the connected account", async () => {
    gateway();
    const modelId = `custom_provider:magpie/${route}`;
    const { agent } = fixture("minimax-code", {
      ...bound,
      FAKE_ACP_CURRENT_MODEL: "m1",
      FAKE_ACP_EXTRA_MODEL: modelId,
    });
    const report = await agent.probe();
    expect(report.auth).toMatchObject({
      activeAccountId: "credential-1",
      canLogout: true,
      accounts: [{ provider: "magpie", source: "host_vault" }],
    });
    expect(report.models.find((m) => m.id === modelId)).toMatchObject({ provider: "magpie" });
    expect(report.models.find((m) => m.id === "m1")?.provider).not.toBe("magpie");
  });

  it("bounds the catalog, normalizes the gateway URL, and rejects credential-bearing endpoints", async () => {
    const fetcher = gateway();
    const base = "http://localhost:3425";
    for (const endpoint of [
      "https://remote.magpie.example/v1",
      "http://u:k@localhost/v1",
      `${base}/v1?key=test`,
      `${base}/v1#token`,
      "ftp://localhost/v1",
    ]) {
      await expect(verifyLocalMagpieModels(endpoint, "")).rejects.toMatchObject({ code: "unsupported" });
    }
    expect(fetcher).not.toHaveBeenCalled();
    expect(await verifyLocalMagpieModels(base, "local-no-key")).toEqual([route]);
    expect(fetcher).toHaveBeenCalledWith(
      `${base}/v1/models`,
      expect.objectContaining({ redirect: "error", headers: { Accept: "application/json" } }),
    );
    fetcher.mockResolvedValueOnce(new Response("x".repeat(2 * 1024 * 1024 + 1)));
    await expect(verifyLocalMagpieModels(base, "")).rejects.toThrow(/byte limit/);
    fetcher.mockResolvedValueOnce(new Response("bad key", { status: 401 }));
    await expect(verifyLocalMagpieModels(base, "")).rejects.toMatchObject({ code: "auth_required" });
  });

  it("does not symlink MiniMax OAuth directories or confuse lock files with a signed-in account", async () => {
    const dir = await directory();
    const source = join(dir, "native");
    const namespace = join(source, "auth", "prod", "global", "client");
    await mkdir(namespace, { recursive: true, mode: 0o700 });
    await writeFile(join(namespace, "auth.lock"), "", { mode: 0o600 });
    const isolate = integration("minimax-code").isolateDiscovery!;
    const args = { env: { MINIMAX_DATA_DIR: source }, extraArgs: [] };
    const temp = await isolate(join(dir, "first"), dir, args, "catalog");
    expect(temp.env.MINIMAX_DATA_DIR).toBe(join(dir, "first", "mcode"));
    await expect(
      readFile(join(temp.env.MINIMAX_DATA_DIR!, "auth", "prod", "global", "client", "auth.lock")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    await writeFile(join(namespace, "auth.json"), "{}", { mode: 0o600 });
    expect(await isolate(join(dir, "second"), dir, args, "catalog")).toBe(args);
    expect(await isolate(join(dir, "third"), dir, args, "commands")).toBe(args);
    expect(await readFile(join(namespace, "auth.json"), "utf8")).toBe("{}");
  });

  it("keeps native keys, hooks and private Sync data out of MiniMax discovery", async () => {
    const dir = await directory();
    const data = join(dir, "home");
    await mkdir(data);
    const privateSyncDir = join(data, "sync");
    await mkdir(privateSyncDir);
    const privateSyncContent = "private-sync-content-fixture";
    await writeFile(join(privateSyncDir, "private.json"), privateSyncContent);
    const raw =
      "defaultModel: custom_provider:demo/m\n" +
      "sync:\n" +
      "  passphrase: sync-passphrase-fixture\n" +
      "  storageCredential: sync-storage-credential-fixture\n" +
      `  privateContent: ${privateSyncContent}\n` +
      "hooks: [{ command: not-for-discovery }]\n" +
      "custom_provider:\n" +
      "  demo:\n" +
      "    enabled: true\n" +
      "    options:\n" +
      "      apiKey: sensitive-original\n" +
      "      passphrase: provider-passphrase-fixture\n" +
      "      storageCredential: provider-storage-credential-fixture\n" +
      "    models:\n" +
      "      m: {}\n";
    await writeFile(join(data, "config.yaml"), raw);
    await integration("minimax-code").isolateDiscovery!(
      dir,
      dir,
      { env: { MINIMAX_DATA_DIR: data }, extraArgs: [] },
      "catalog",
    );
    const config = await readFile(join(dir, "mcode", "config.yaml"), "utf8");
    expect(JSON.parse(config)).toMatchObject({
      defaultModel: "custom_provider:demo/m",
      custom_provider: { demo: { options: { apiKey: "discovery" }, models: { m: {} } } },
    });
    expect(config).not.toMatch(
      /sensitive-original|not-for-discovery|sync-passphrase-fixture|sync-storage-credential-fixture|provider-passphrase-fixture|provider-storage-credential-fixture|private-sync-content-fixture/,
    );
    await expect(readFile(join(dir, "mcode", "sync", "private.json"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(data, "config.yaml"), "utf8")).toBe(raw);
    expect(await readFile(join(privateSyncDir, "private.json"), "utf8")).toBe(privateSyncContent);
  });
});
