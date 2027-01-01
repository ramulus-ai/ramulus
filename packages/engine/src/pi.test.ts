import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createAgentSession, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createEngineAdapter, loadPiProfile, type PiImportOptions } from "./index.ts";
import { resolvePiProviders } from "./pi.ts";
import { streamProviderTurn } from "./providers.ts";

let root: string;
let agentDir: string;
let cwd: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "pi-import-"));
  cwd = join(root, "workspace");
  agentDir = join(root, "profile");
  await mkdir(cwd);
  await mkdir(agentDir);
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function file(base: string, path: string, value: unknown) {
  const target = join(base, path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, typeof value === "string" ? value : JSON.stringify(value));
  return target;
}

it("discovers installed package skills, prompt paths and extensions through Pi without loading executable code", async () => {
  const settings = await file(agentDir, "settings.json", {
    defaultProvider: "gateway",
    defaultModel: "base",
    defaultThinkingLevel: "medium",
    defaultTools: ["read", "grep"],
    packages: ["./kit"],
    prompts: ["./templates/other.md"],
  });
  const original = await readFile(settings, "utf8");
  await file(agentDir, "kit/package.json", {
    name: "fixture",
    pi: { skills: ["./guides"], prompts: ["./templates/*.md"], extensions: ["./startup.js"] },
  });
  await file(
    agentDir,
    "kit/guides/check/SKILL.md",
    "---\nname: check\ndescription: Verify changes\ndisable-model-invocation: true\n---\nManual instructions.",
  );
  await file(
    agentDir,
    "kit/templates/review.md",
    `---\ndescription: Review\nargument-hint: '[file]'\n---\nCheck $1 and \${2:-defaults} with \${@:2:1} / $ARGUMENTS`,
  );
  await file(agentDir, "templates/other.md", "Another template");
  const extension = await file(agentDir, "kit/startup.js", 'throw Error("must not execute")');
  await file(agentDir, "SYSTEM.md", "User system");
  await file(agentDir, "APPEND_SYSTEM.md", "User addition");
  await file(cwd, ".pi/settings.json", { defaultModel: "project", defaultTools: ["-grep", "+find"] });
  await file(cwd, ".pi/SYSTEM.md", "Project system");
  await file(cwd, ".pi/skills/local/SKILL.md", "---\nname: local\ndescription: Local skill\n---\nHello");
  const profile = await loadPiProfile(cwd, {}, { PI_CODING_AGENT_DIR: agentDir });
  expect(profile.model).toBe("base");
  expect(profile.effort).toBe("medium");
  expect(profile.systemPrompt).toBe("User system");
  expect(profile.extensions).toContain(extension);
  expect(profile.skills.map((skill) => skill.name)).toEqual(["check"]);
  expect(profile.commands.map((command) => command.name)).toEqual(expect.arrayContaining(["check", "review", "other"]));
  expect(profile.expand({ text: '/review "file name" $1 extra', mentions: [] }).text.trim()).toBe(
    "Check file name and $1 with $1 / file name $1 extra",
  );
  expect(profile.expand({ text: "/review", mentions: [] }).text.trim()).toBe("Check  and defaults with  /");
  expect(profile.expand({ text: "/skill:check now", mentions: [] })).toMatchObject({
    text: "now",
    mentions: [{ kind: "skill", ref: "check" }],
  });
  const trusted = await loadPiProfile(cwd, { agentDir, trustedProject: cwd });
  expect(trusted.model).toBe("project");
  expect(trusted.defaultTools).toEqual(["read", "find"]);
  expect(trusted.systemPrompt).toBe("Project system");
  expect(trusted.append).toContain("User addition");
  expect(trusted.skills.some((skill) => skill.name === "local")).toBe(true);
  expect(await readFile(settings, "utf8")).toBe(original);
  expect(existsSync(join(agentDir, "auth.json"))).toBe(false);
});

it("uses imported provider, effort and templates for real engine requests with explicit selection taking priority", async () => {
  await file(agentDir, "settings.json", {
    defaultProvider: "router",
    defaultModel: "team/model",
    defaultThinkingLevel: "high",
    defaultTools: ["read"],
  });
  await file(agentDir, "models.json", {
    providers: {
      router: {
        api: "openai-completions",
        baseUrl: "https://example.invalid/gateway/api/",
        apiKey: "$DEMO_KEY",
        models: [{ id: "team/model" }],
      },
    },
  });
  await file(agentDir, "prompts/review.md", "Inspect $1");
  await file(
    agentDir,
    "skills/guide/SKILL.md",
    "---\nname: guide\ndescription: Test guide\n---\nProgressive instructions.",
  );
  await file(agentDir, "skills/guide/references/details.md", "Reference instructions.");
  expect((await loadPiProfile(cwd, { agentDir })).skills.find((skill) => skill.name === "guide")?.references).toEqual({
    "details.md": "Reference instructions.",
  });
  await file(
    agentDir,
    "skills/manual/SKILL.md",
    "---\nname: manual\ndescription: Test manual\ndisable-model-invocation: true\n---\nManual instructions.",
  );
  const requests: { model: string; reasoning_effort?: string; messages: { content: string }[] }[] = [];
  const adapter = createEngineAdapter({
    dataDir: root,
    pi: { agentDir },
    env: { DEMO_KEY: "test-only" },
    resolveProviders: async () => [],
    fetch: async (url, init) => {
      expect(url).toBe("https://example.invalid/gateway/api/chat/completions");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-only");
      requests.push(JSON.parse(String(init?.body)));
      return new Response(
        'data: {"choices":[{"delta":{"content":"done"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  expect(await adapter.listCommands?.(cwd)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ name: "review", source: "agent_prompt" }),
      expect.objectContaining({ invokeText: "/skill:manual" }),
    ]),
  );
  const opts = { cwd, model: null, effort: null, permissionMode: "auto" as const };
  const session = await adapter.start(opts);
  try {
    for (const text of ["/review file.txt", "/skill:manual now", "/skill:guide"]) {
      await session.send({ text, mentions: [] });
      const iterator = session.events()[Symbol.asyncIterator]();
      for (;;) {
        const { value, done } = await iterator.next();
        if (done || value.type === "turn.done") break;
        if (value.type === "error") throw Error(value.message);
      }
    }
    expect(requests[0]).toMatchObject({ model: "team/model", reasoning_effort: "high" });
    expect(requests[0]?.messages.at(-1)?.content).toContain("Inspect file.txt");
    expect(requests[0]?.messages[0]?.content).not.toContain("Manual instructions.");
    expect(requests[0]?.messages[0]?.content).toContain("Test guide");
    expect(requests[0]?.messages[0]?.content).not.toContain("Progressive instructions.");
    expect(requests[0]?.messages[0]?.content).not.toContain("Reference instructions.");
    expect(requests[2]?.messages.at(-1)?.content).toContain("Progressive instructions.");
    expect(requests[0]?.messages[0]?.content).not.toContain("tools.bash");
    expect(requests[1]?.messages.at(-1)?.content).toContain("Manual instructions.");
    expect(JSON.stringify(requests)).not.toContain("test-only");
    const ref = session.nativeRef();
    if (!ref) throw Error("missing ref");
    await session.close();
    const resumed = await adapter.resume(ref, { ...opts, model: "router/explicit", effort: "low" });
    try {
      await resumed.send({ text: "/review next", mentions: [] });
      for await (const event of resumed.events()) {
        if (event.type === "error") throw Error(event.message);
        if (event.type === "turn.done") break;
      }
      expect(requests[3]).toMatchObject({ model: "explicit", reasoning_effort: "low" });
    } finally {
      await resumed.close();
    }
  } finally {
    await session.close();
  }
});

it("keeps the configured Pi gateway model and effort selected when the remote catalog omits it", async () => {
  await file(agentDir, "settings.json", {
    defaultProvider: "gateway",
    defaultModel: "team/model",
    defaultThinkingLevel: "low",
    modelThinkingLevels: { "gateway/team/model": "high" },
  });
  const config = {
    api: "openai-completions",
    baseUrl: "https://example.invalid/custom",
    models: [{ id: "team/model" }],
  };
  await file(agentDir, "models.json", { providers: { other: config, gateway: config } });
  const urls: string[] = [];
  const adapter = createEngineAdapter({
    dataDir: root,
    pi: { agentDir },
    fetch: async (url) => {
      urls.push(String(url));
      return Response.json({ data: [{ id: "other" }] });
    },
  });
  const probe = await adapter.probe();
  expect(urls).toEqual(["https://example.invalid/custom/models", "https://example.invalid/custom/models"]);
  expect(probe.auth?.activeAccountId).toBe("gateway");
  expect(probe.models.filter((option) => option.isDefault)).toMatchObject([
    { id: "gateway/team/model", nativeDefaultEffort: "high" },
  ]);
});

it("uses the Pi built-in catalog for the chosen provider without a models file or auth store", async () => {
  await file(agentDir, "settings.json", { defaultProvider: "openai", defaultModel: "gpt-4.1" });
  const env = { OPENAI_API_KEY: "sk-fixture", ANTHROPIC_API_KEY: "unselected" };
  const profile = await loadPiProfile(cwd, { agentDir }, env);
  expect(profile.models).toContainEqual(expect.objectContaining({ id: "openai/gpt-4.1", api: "openai-responses" }));
  expect(JSON.stringify(profile)).not.toContain("sk-fixture");
  const [provider] = await resolvePiProviders({ agentDir }, env, []);
  expect(provider).toMatchObject({ id: "openai", baseUrl: "https://api.openai.com/v1", apiKey: "sk-fixture" });
  expect(existsSync(join(agentDir, "auth.json"))).toBe(false);
  expect(await resolvePiProviders({ agentDir }, {}, [])).toHaveLength(0);
  await file(agentDir, "models.json", { providers: { openai: { baseUrl: "https://other.invalid/v1" } } });
  const [proxy] = await resolvePiProviders({ agentDir }, env, []);
  expect(proxy?.apiKey).toBe("");
  expect(proxy?.baseUrl).toBe("https://other.invalid/v1");
  if (!provider) throw Error("No provider");
  const overridden = await resolvePiProviders({ agentDir }, env, [provider]);
  expect(overridden).toHaveLength(1);
  expect(overridden[0]).toBe(provider);
});

it("applies Pi model headers, chat compatibility and model overrides without falling back for an invalid route", async () => {
  const config = {
    api: "openai-completions",
    name: "Local",
    baseUrl: "https://fixture.invalid/v1",
    apiKey: "$DEMO_KEY",
    headers: { "X-Shared": "shared", "X-Model": "provider" },
    compat: { supportsUsageInStreaming: false, maxTokensField: "max_tokens", supportsReasoningEffort: false },
    models: [
      { id: "chat", reasoning: true, headers: { "X-Model": "model" } },
      { id: "excluded", headers: { "X-Model": "!echo secret" } },
      { id: "alternate", api: "anthropic-messages", baseUrl: "https://fixture.invalid/inference/v1" },
    ],
    modelOverrides: { chat: { name: "Small", contextWindow: 8192, maxTokens: 256, headers: { "x-model": "$VALUE" } } },
  };
  await file(
    agentDir,
    "models.json",
    `{\n// provider settings\n"providers": {"gateway": ${JSON.stringify(config)},},}`,
  );
  const env = { DEMO_KEY: "sample", VALUE: "override" };
  const profile = await loadPiProfile(cwd, { agentDir }, env);
  expect(profile.models).toContainEqual({
    id: "gateway/chat",
    name: "Small",
    contextWindow: 8192,
    api: "openai-completions",
  });
  expect(profile.models).toHaveLength(2);
  expect(profile.diagnostics.join(" ")).toContain("unsupported");
  const [provider] = await resolvePiProviders({ agentDir }, env, []);
  const chat = provider?.modelRoutes?.get("chat");
  expect(provider?.modelRoutes?.get("alternate")).toMatchObject({
    kind: "anthropic",
    baseUrl: "https://fixture.invalid/inference",
  });
  if (!chat) throw Error("Missing model");
  let body: Record<string, unknown> | undefined;
  let headers: Headers | undefined;
  const response = await streamProviderTurn({
    provider: chat,
    model: "chat",
    effort: "high",
    systemPrompt: "test",
    messages: [{ role: "user", text: "Hi", timestamp: 0 }],
    tools: [],
    signal: new AbortController().signal,
    onTextDelta: () => {},
    onReasoningDelta: () => {},
    maxRetries: 0,
    fetch: async (_url, init) => {
      body = JSON.parse(String(init?.body));
      headers = new Headers(init?.headers);
      return new Response(
        'data: {"choices":[{"delta":{"content":"done"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  expect(response.text).toBe("done");
  expect(body).toMatchObject({ model: "chat", max_tokens: 256 });
  expect(body).not.toHaveProperty("reasoning_effort");
  expect(response.effortDelivery).toEqual({ requested: "high", sent: null });
  expect(body).not.toHaveProperty("stream_options");
  expect(Object.fromEntries(headers ?? [])).toMatchObject({
    "x-shared": "shared",
    "x-model": "override",
    authorization: "Bearer sample",
  });
  await file(agentDir, "settings.json", { defaultProvider: "gateway", defaultModel: "excluded" });
  await expect(runScript({ agentDir }, "return 1")).rejects.toThrow(/no supported route/);
});

it("sends Max over Pi for an explicit Max mapping and records the actual wire value", async () => {
  await file(agentDir, "models.json", {
    providers: {
      gateway: {
        api: "openai-completions",
        baseUrl: "https://fixture.invalid/v1",
        apiKey: "$DEMO_KEY",
        models: [{ id: "chat", reasoning: true, thinkingLevelMap: { max: "max" } }],
      },
    },
  });
  const [provider] = await resolvePiProviders({ agentDir }, { DEMO_KEY: "sample" }, []);
  const chat = provider?.modelRoutes?.get("chat");
  if (!chat) throw Error("Missing model");
  let sent: string | undefined;
  const result = await streamProviderTurn({
    provider: chat,
    model: "chat",
    effort: "max",
    systemPrompt: "",
    messages: [{ role: "user", text: "Hi", timestamp: 0 }],
    tools: [],
    signal: new AbortController().signal,
    onTextDelta() {},
    onReasoningDelta() {},
    maxRetries: 0,
    fetch: async (_, init) => {
      sent = JSON.parse(String(init?.body)).reasoning_effort;
      return new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  expect(sent).toBe("max");
  expect(result.effortDelivery).toEqual({ requested: "max", sent: "max" });
});

it("streams Responses requests through Pi and replays Code Mode results and opaque reasoning only on the matching route", async () => {
  const model = {
    id: "team/reasoner",
    api: "openai-responses",
    baseUrl: "https://example.invalid/responses-api",
    reasoning: true,
    contextWindow: 40960,
    maxTokens: 1200,
  };
  await file(agentDir, "settings.json", {
    defaultProvider: "router",
    defaultModel: model.id,
    defaultThinkingLevel: "high",
  });
  await file(agentDir, "models.json", {
    providers: {
      router: {
        apiKey: "$KEY",
        baseUrl: "https://example.invalid/shared",
        models: [{ id: "basic", api: "openai-completions" }, model],
      },
    },
  });
  const requests: Record<string, unknown>[] = [];
  const urls: string[] = [];
  const adapter = createEngineAdapter({
    dataDir: root,
    env: { KEY: "sk-fixture" },
    pi: { agentDir },
    maxRetries: 0,
    fetch: async (url, init) => {
      urls.push(String(url));
      requests.push(JSON.parse(String(init?.body)));
      const first = requests.length === 1;
      const outputs = first
        ? [
            { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "opaque-data" },
            {
              type: "function_call",
              name: "codemode",
              arguments: JSON.stringify({ code: "return 42" }),
              id: "fc_1",
              call_id: "call_1",
            },
          ]
        : [{ type: "message", role: "assistant", id: "msg_1", content: [{ type: "output_text", text: "finished" }] }];
      const events = [
        ...outputs.flatMap((item, output_index) => [
          { type: "response.output_item.added", output_index, item: { ...item, arguments: "", content: [] } },
          ...(first ? [] : [{ type: "response.output_text.delta", output_index, delta: "finished" }]),
          { type: "response.output_item.done", output_index, item },
        ]),
        {
          type: "response.completed",
          response: {
            status: "completed",
            output: outputs,
            usage: {
              input_tokens: 35,
              output_tokens: 8,
              total_tokens: 43,
              input_tokens_details: { cached_tokens: 10 },
            },
          },
        },
      ];
      return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  const probe = await adapter.probe();
  expect(probe.models.find((entry) => entry.isDefault)?.id).toBe("router/team/reasoner");
  expect(urls).toEqual([]);
  const session = await adapter.start({ cwd, permissionMode: "read-only", model: null, effort: null });
  try {
    await session.send({ text: "check", mentions: [] });
    const events = [];
    for await (const event of session.events()) {
      if (event.type === "error") throw Error(event.message);
      events.push(event);
      if (event.type === "turn.done") break;
    }
    expect(urls).toEqual(Array(2).fill("https://example.invalid/responses-api/responses"));
    expect(requests[0]).toMatchObject({
      model: model.id,
      store: false,
      reasoning: { effort: "high" },
      max_output_tokens: 1200,
    });
    expect(requests[1]?.input).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "reasoning", encrypted_content: "opaque-data" }),
        expect.objectContaining({ type: "function_call", name: "codemode", call_id: "call_1" }),
        expect.objectContaining({
          type: "function_call_output",
          call_id: "call_1",
          output: expect.stringContaining("42"),
        }),
      ]),
    );
    expect(events).toContainEqual(
      expect.objectContaining({ type: "usage", inputTokens: 35, cacheReadTokens: 10, contextWindow: 40960 }),
    );
    expect(events).toContainEqual(expect.objectContaining({ type: "text.done", text: "finished" }));
    expect(JSON.stringify(events)).not.toContain("opaque-data");
  } finally {
    await session.close();
  }
});

it("never evaluates credential commands, uses agent tokens or loads a malformed project file before trust", async () => {
  const endpoint = { baseUrl: "https://example.invalid/v1", api: "openai-completions", models: [{ id: "demo" }] };
  await file(agentDir, "models.json", {
    providers: {
      command: { ...endpoint, apiKey: "!echo secret" },
      unavailable: { ...endpoint, apiKey: "$MISSING" },
      private: { ...endpoint, headers: { "X-Token": "$RAMULUS_AGENT_TOKEN" } },
      other: { ...endpoint, api: "openai-codex-responses" },
      available: { ...endpoint, apiKey: "$KEY" },
    },
  });
  const providers = await resolvePiProviders({ agentDir }, { KEY: "fixture", RAMULUS_AGENT_TOKEN: "private" }, []);
  expect(providers.map((provider) => provider.id)).toEqual(["available"]);
  await file(cwd, ".pi/settings.json", "{broken");
  await expect(loadPiProfile(cwd, { agentDir })).resolves.toMatchObject({ skills: [] });
  await expect(loadPiProfile(cwd, { agentDir, trustedProject: cwd })).rejects.toThrow(/settings.json/);
});

it("rejects malformed settings, skips unmanaged npm packages, and never substitutes the wrong provider", async () => {
  await file(agentDir, "settings.json", { defaultModel: 77, packages: [false] });
  await expect(loadPiProfile(cwd, { agentDir })).rejects.toThrow(/settings.json/);
  await file(agentDir, "settings.json", {
    defaultProvider: "missing",
    defaultModel: "example",
    packages: ["npm:@missing/optional@1.0.0"],
  });
  const profile = await loadPiProfile(cwd, { agentDir });
  expect(profile.diagnostics).toContain("Skipped a Pi npm package without a managed installation.");
  await expect(runScript({ agentDir }, "return 1")).rejects.toThrow(/Pi default provider is unavailable/);
});

it("does not send a request for an unavailable Pi provider to a different gateway", async () => {
  await file(agentDir, "models.json", {
    providers: {
      offline: {
        api: "openai-completions",
        baseUrl: "https://example.invalid/v1",
        apiKey: "$MISSING",
        models: [{ id: "chat" }],
      },
    },
  });
  await expect(runScript({ agentDir }, "return 1", "full", "offline/chat")).rejects.toThrow(
    'Configured provider "offline" for model "offline/chat" is no longer available',
  );
  const { requests } = await runScript({ agentDir }, "return 1", "full", "team/chat");
  expect(JSON.parse(requests[0] ?? "{}").model).toBe("team/chat");
});

it("imports the inline declaration budget and respects the selected tools in discovery", async () => {
  await file(agentDir, "settings.json", { defaultTools: ["read", "grep", "codemode"] });
  await file(cwd, ".pi/settings.json", { codemode: { inlineBudget: 1000 } });
  const code = 'return ["grep" in tools,"write" in tools,"write_file" in tools]';
  const ordinary = await runScript({ agentDir }, code);
  expect(ordinary.requests[0]).not.toContain("grep(args:");
  const trusted = await runScript({ agentDir, trustedProject: cwd }, code);
  expect(trusted.requests[0]).toContain("grep(args:");
  expect(trusted.requests[0]).not.toContain("grep_search(args:");
  expect(trusted.result?.output).toContain("[true,false,false]");
});

it("keeps Pi skill references and session controls inside codemode with restricted defaultTools", async () => {
  await file(agentDir, "settings.json", { defaultTools: ["read"] });
  await file(agentDir, "skills/guide/SKILL.md", "---\nname: guide\ndescription: Test guide\n---\nInstructions.");
  await file(agentDir, "skills/guide/references/details.md", "Reference instructions.");
  const { result, requests } = await runScript(
    { agentDir },
    [
      'text(["ask_user" in tools,"update_plan" in tools,"spawn_subagent" in tools,"write" in tools]);',
      'return await tools.load_skill({name:"guide",reference:"details.md"})',
    ].join("\n"),
    "read-only",
  );
  const request = JSON.parse(requests[0] ?? "{}");
  expect(request.tools).toMatchObject([{ function: { name: "codemode" } }]);
  expect(request.messages[0].content).toContain("tools.load_skill");
  expect(request.messages[0].content).not.toContain("Reference instructions.");
  expect(result?.output).toContain("[true,true,true,false]");
  expect(result?.output).toContain("Reference instructions.");
});

it("imports allowlisted MCP services and reduces structured results inside codemode", async () => {
  const script = await file(
    root,
    "service.mjs",
    [
      'import {createInterface} from "node:readline";',
      "for await (const line of createInterface({input:process.stdin})) {",
      "const {method,id}=JSON.parse(line); if (id===undefined) continue;",
      'const result=method==="initialize"?{protocolVersion:"2025-03-26",serverInfo:{name:"sample",version:"1"},capabilities:{tools:{}},instructions:"Look up the account first."}:',
      'method==="tools/list"?{tools:["lookup","blocked"].map(name=>({name,description:name,inputSchema:{type:"object"}}))}:',
      '{content:[{type:"text",text:"private intermediate data"}],structuredContent:{answer:process.env.TEST_VALUE,tokenLeaked:Boolean(process.env.RAMULUS_AGENT_TOKEN)}};',
      'console.log(JSON.stringify({jsonrpc:"2.0",id,result}));}',
    ].join("\n"),
  );
  await file(agentDir, "mcp.json", {
    mcpServers: {
      sample: {
        command: process.execPath,
        args: [script],
        env: { TEST_VALUE: `\${VALUE}` },
        toolExposure: { "*": "hidden", lookup: "codemode" },
      },
      skip: { command: "do-not-start" },
    },
  });
  expect((await loadPiProfile(cwd, { agentDir })).servers).toEqual([]);
  const pi = { agentDir, allowMcpServers: ["sample"] };
  await file(cwd, ".pi/mcp.json", { mcpServers: { sample: { enabled: false } } });
  expect((await loadPiProfile(cwd, { ...pi, trustedProject: cwd })).servers).toEqual([]);
  const code = [
    'const info=await describeNamespace("mcp__sample");',
    'const docs=await api("sample");',
    'if(!info.instructions || !docs.includes(info.instructions) || docs.includes("blocked")) throw Error("Invalid catalog");',
    'const result=await tools.mcp__sample__lookup({});return [result.structuredContent,"mcp__sample__blocked" in tools]',
  ].join("\n");
  const { result, requests } = await runScript(pi, code);
  expect(result?.output).toContain('[{"answer":"verified","tokenLeaked":false},false]');
  expect(result?.nestedCalls?.[0]).toMatchObject({ name: "mcp__sample__lookup", status: "completed" });
  expect(requests[1]).not.toContain("private intermediate data");
  expect(requests.join("")).not.toContain("Look up the account first.");
  await file(agentDir, "settings.json", { extensions: ["-builtin:mcp"] });
  expect((await loadPiProfile(cwd, pi)).servers).toEqual([]);
});

async function runScript(
  pi: PiImportOptions,
  code: string,
  permissionMode: "auto" | "read-only" | "full" = "full",
  model: string | null = null,
) {
  const requests: string[] = [];
  const adapter = createEngineAdapter({
    dataDir: root,
    pi,
    env: { VALUE: "verified", DEMO_KEY: "test-only", RAMULUS_AGENT_TOKEN: "private" },
    resolveProviders: async () => [
      {
        id: "fixture",
        kind: "openai-compatible",
        label: "Fixture",
        apiKey: "",
        baseUrl: "https://example.invalid/v1",
        provider: "mock",
        source: "native_store",
      },
    ],
    fetch: async (_url, init) => {
      requests.push(String(init?.body));
      const delta =
        requests.length === 1
          ? {
              tool_calls: [
                {
                  index: 0,
                  id: "parent",
                  type: "function",
                  function: { name: "codemode", arguments: JSON.stringify({ code }) },
                },
              ],
            }
          : { content: "done" };
      const choice = { delta, finish_reason: requests.length === 1 ? "tool_calls" : "stop" };
      return new Response(`data: ${JSON.stringify({ choices: [choice] })}\n\ndata: [DONE]\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  const engine = await adapter.start({ cwd, model, effort: null, permissionMode });
  try {
    await engine.send({ text: "test", mentions: [] });
    const events = [];
    const approvals: string[] = [];
    for await (const event of engine.events()) {
      if (event.type === "error") throw Error(event.message);
      if (event.type === "permission.requested") {
        approvals.push(event.title);
        await engine.answer(event.requestId, { kind: "permission", optionId: "allow" });
      }
      if (event.type === "tool.done") events.push(event);
      if (event.type === "turn.done") break;
    }
    expect(requests).toHaveLength(2);
    return { result: events[0], requests, approvals };
  } finally {
    await engine.close();
  }
}

it("starts only selected extension files and shuts down the owned Pi session", async () => {
  const log = join(root, "lifecycle");
  const extension = await file(
    agentDir,
    "extensions/selected.ts",
    [
      'import {appendFileSync} from "node:fs";',
      `const mark = (event: string) => appendFileSync(${JSON.stringify(log)},event+"\\n");`,
      "export default function register(pi) {",
      'pi.on("session_start",()=>mark("open"));',
      'pi.on("session_shutdown",()=>mark("close"));',
      'pi.on("tool_call",event=>{mark(event.toolName);if(event.input.who==="blocked")return {block:true,reason:"Pi policy"};});',
      'for(const name of ["lookup","extra"]) pi.registerTool({name,label:name,description:name,parameters:{type:"object",properties:{who:{type:"string"}},required:["who"]},',
      "execute:async(_id,args,_signal,_update,ctx)=>({content:[],structuredContent:{user:args.who,keys:!!process.env.RAMULUS_AGENT_TOKEN,tools:ctx.tools.map(tool=>tool.name)},details:{}})});",
      "}",
    ].join("\n"),
  );
  await file(agentDir, "extensions/unreviewed.js", 'throw Error("unselected extension ran")');
  await file(agentDir, "auth.json", "invalid");
  await file(agentDir, "models.json", { providers: {} });
  const pi = { agentDir, native: { extensions: [extension], allow: ["lookup"] } };
  const profile = await loadPiProfile(cwd, pi);
  expect(profile.extensions).toContain(extension);
  expect(profile.tools.size).toBe(0);
  const readOnly = await runScript(pi, 'return "pi__lookup" in tools', "read-only");
  expect(readOnly.result?.output).toContain("false");
  expect(existsSync(log)).toBe(false);
  const { result, approvals } = await runScript(
    pi,
    [
      'const response=await tools.pi__lookup({who:"test"});',
      'try{await tools.pi__lookup({who:"blocked"})}catch(error){text(error.message)}',
      'try{await tools.pi__lookup({})}catch{ text("invalid args") }',
      'return [response, "pi__extra" in tools];',
    ].join("\n"),
    "auto",
  );
  expect(approvals).toEqual(["pi__lookup", "pi__lookup", "pi__lookup"]);
  expect(result?.output).toContain("Pi policy");
  expect(result?.output).toContain("invalid args");
  expect(result?.output).toContain('[{"user":"test","keys":false,"tools":["lookup"]},false]');
  expect(await readFile(log, "utf8")).toBe("open\nlookup\nlookup\nclose\n");
  expect(await readFile(join(agentDir, "auth.json"), "utf8")).toBe("invalid");
  expect(existsSync(join(agentDir, "sessions"))).toBe(false);
  expect(existsSync(join(agentDir, "models-store.json"))).toBe(false);
}, 20000);

it("refuses undiscovered, untrusted, disabled and reserved Pi tool selections before importing code", async () => {
  const marker = join(root, "loaded");
  const source = `import {writeFileSync} from 'node:fs';writeFileSync(${JSON.stringify(marker)}, "loaded");`;
  const external = await file(root, "external.js", source);
  const project = await file(cwd, ".pi/extensions/project.js", source);
  const disabled = await file(agentDir, "extensions/disabled.js", source);
  const enabled = await file(agentDir, "extensions/enabled.js", source);
  await file(agentDir, "settings.json", { extensions: ["-./extensions/disabled.js"] });
  for (const path of [external, project, disabled]) {
    await expect(
      runScript({ agentDir, native: { extensions: [path], allow: ["lookup"] } }, "return 1"),
    ).rejects.toThrow(/Select enabled/);
  }
  await expect(runScript({ agentDir, native: { extensions: [enabled], allow: ["bash"] } }, "return 1")).rejects.toThrow(
    /reserved/,
  );
  expect(existsSync(marker)).toBe(false);
});

it("cleans up initialized extensions when a selected tool is missing", async () => {
  const marker = join(root, "shutdown");
  const path = await file(
    cwd,
    ".pi/extensions/project.js",
    [
      'import {writeFileSync} from "node:fs";',
      `export default pi=>{pi.on("session_shutdown",()=>writeFileSync(${JSON.stringify(marker)}, "closed"))}`,
    ].join("\n"),
  );
  const pi = { agentDir, trustedProject: cwd, native: { extensions: [path], allow: ["lookup"] } };
  await expect(runScript(pi, "return 1")).rejects.toThrow(/Cannot load/);
  expect(await readFile(marker, "utf8")).toBe("closed");
  expect(existsSync(join(root, "engine-sessions"))).toBe(false);
}, 20000);

it("calls only explicitly selected tools through a live Pi SDK extension context", async () => {
  await file(
    agentDir,
    "extensions/salute.js",
    [
      "export default function register(pi) {",
      'pi.registerTool({name:"salute",label:"Salute",description:"Say hello",parameters:{type:"object",properties:{who:{type:"string"}},required:["who"]},',
      'execute:async(_id,args)=>({content:[{type:"text",text:"Hello "+args.who}],details:{}})});',
      "}",
    ].join("\n"),
  );
  const manager = SessionManager.inMemory(cwd);
  const counts = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
  manager.appendMessage({
    role: "assistant",
    api: "openai-completions",
    provider: "fixture",
    model: "fixture",
    content: [{ type: "toolCall", id: "parent", name: "bridge", arguments: {} }],
    stopReason: "toolUse",
    timestamp: Date.now(),
    usage: { ...counts, cost: { ...counts, total: 0 } },
  });
  const { session } = await createAgentSession({
    agentDir,
    cwd,
    settingsManager: SettingsManager.inMemory({}, { projectTrusted: false }),
    sessionManager: manager,
  });
  try {
    await session.bindExtensions({});
    const context = session.extensionRunner.createToolContext("parent", undefined);
    const pi = { agentDir, native: { context, allow: ["salute", "bash", "codemode"] } };
    const profile = await loadPiProfile(cwd, pi);
    expect([...profile.tools.keys()]).toEqual(["pi__salute"]);
    const tool = profile.tools.get("pi__salute");
    expect(await tool?.execute({ who: "engine" }, new AbortController().signal)).toMatchObject({
      output: "Hello engine",
      isError: false,
    });
    expect(await tool?.execute({}, new AbortController().signal)).toMatchObject({ isError: true });
    const { result, approvals } = await runScript(pi, 'return await tools.pi__salute({who:"from Code Mode"})', "auto");
    expect(approvals).toEqual(["pi__salute"]);
    expect(result?.output).toContain("Hello from Code Mode");
    expect(result?.nestedCalls).toMatchObject([{ name: "pi__salute", status: "completed" }]);
    const readOnly = await runScript(pi, 'return "pi__salute" in tools', "read-only");
    expect(readOnly.result?.output).toContain("false");
  } finally {
    session.dispose();
  }
}, 20000);
