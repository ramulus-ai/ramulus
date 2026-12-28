import { existsSync } from "node:fs";
import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, AgentSession, StartOptions } from "@ramulus/core";
import { afterEach, expect, it } from "vitest";
import { restoreCodeState, runCodeMode } from "./codemode.ts";
import { createEngineAdapter, type EngineAdapterOptions, inspectBuiltInSystemPrompt } from "./index.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function scenario(
  scripts: (string | { name: string; args: Record<string, unknown> })[],
  mode: StartOptions["permissionMode"] = "auto",
  hooks: NonNullable<StartOptions["library"]>["hooks"] = [],
  options: Partial<EngineAdapterOptions> = {},
) {
  const cwd = await mkdtemp(join(tmpdir(), "engine-code-"));
  cleanups.push(() => rm(cwd, { recursive: true, force: true }));
  const requests: { tools: { function: { name: string } }[]; messages: { role: string; content: string }[] }[] = [];
  const adapter = createEngineAdapter({
    dataDir: cwd,
    env: {},
    resolveProviders: async () => [
      {
        id: "mock",
        kind: "openai-compatible",
        provider: "mock",
        apiKey: "",
        baseUrl: "https://example.invalid/v1",
        source: "native_store",
        label: "Mock",
      },
    ],
    ...options,
    fetch: async (_input, init) => {
      requests.push(JSON.parse(String(init?.body)));
      const next = scripts.shift();
      const call = typeof next === "string" ? { name: "codemode", args: { code: next } } : next;
      const delta = call
        ? {
            tool_calls: [
              {
                id: `call-${requests.length}`,
                index: 0,
                type: "function",
                function: { name: call.name, arguments: JSON.stringify(call.args) },
              },
            ],
          }
        : { content: "finished" };
      const choice = { delta, finish_reason: call ? "tool_calls" : "stop" };
      return new Response(`data: ${JSON.stringify({ choices: [choice] })}\n\ndata: [DONE]\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  const session = await adapter.start({
    cwd,
    model: null,
    effort: null,
    permissionMode: mode,
    library: { directory: cwd, instructions: "", guidanceScenario: "default", servers: [], skills: [], hooks },
  });
  cleanups.push(() => session.close());
  return { cwd, session, requests, adapter };
}

async function turn(
  session: AgentSession,
  answer?: (event: Extract<AgentEvent, { type: "permission.requested" }>) => Promise<void>,
) {
  await session.send({ text: "Go", mentions: [] });
  const events: AgentEvent[] = [];
  const iterator = session.events()[Symbol.asyncIterator]();
  for (;;) {
    const { value: event, done } = await iterator.next();
    if (done) break;
    events.push(event);
    if (event.type === "permission.requested") {
      if (!answer) throw Error(`Unexpected approval ${event.title}`);
      await answer(event);
    }
    if (event.type === "error") throw Error(event.message);
    if (event.type === "turn.done") break;
  }
  return events;
}

it("offers a compact codemode surface and only returns selected output from a script", async () => {
  const { cwd, session, requests } = await scenario([
    'const [first,second]=await Promise.all([tools.read({path:"one.txt",limit:1}),tools.read_file({path:"two.txt"})]); store("first",first); return second.length',
    'text(load("first")); return await api("read")',
    'return [typeof process,typeof fetch,typeof require,"codemode" in tools]',
  ]);
  await writeFile(join(cwd, "one.txt"), "first\nother");
  await writeFile(join(cwd, "two.txt"), "do-not-forward");
  const events = await turn(session);
  const tools = events.filter((event) => event.type === "tool.done");
  const direct = inspectBuiltInSystemPrompt({ cwd, toolMode: "direct" });
  const normal = inspectBuiltInSystemPrompt({ cwd });
  expect(normal.toolNames).toEqual(["codemode"]);
  expect(requests[0]?.tools.map((tool) => tool.function.name)).toEqual(normal.toolNames);
  expect(direct.toolNames).toEqual(expect.arrayContaining(["ask_user", "update_plan", "spawn_subagent"]));
  expect(normal.toolSchemasBytes).toBeLessThan(direct.toolSchemasBytes / 2);
  expect(normal.basePromptText).not.toContain("create_genui");
  expect(normal.basePromptText).toContain("codemode");
  expect(requests[0]?.messages[0]?.content).toBe(normal.basePromptText);
  expect(inspectBuiltInSystemPrompt({ cwd, permissionMode: "read-only" }).basePromptText).not.toContain("write_file");
  expect(tools[0]?.nestedCalls?.map(({ name, status }) => [name, status])).toEqual([
    ["read", "completed"],
    ["read_file", "completed"],
  ]);
  expect(tools[1]?.output).toContain("first");
  expect(tools[1]?.output).toContain("tools.read(");
  expect(tools[2]?.output).toContain('["undefined","undefined","undefined",false]');
  expect(JSON.stringify(requests)).not.toContain("do-not-forward");
  expect(
    events.filter(
      (event) => event.type === "tool.updated" && event.nestedCalls?.some((call) => call.status === "running"),
    ).length,
  ).toBeGreaterThan(0);
});

it("rejects direct control calls and publishes each nested plan change as it happens", async () => {
  const { session } = await scenario(
    [
      { name: "ask_user", args: { questions: [{ prompt: "Hidden?" }] } },
      { name: "update_plan", args: { entries: [] } },
      { name: "spawn_subagent", args: { prompt: "Hidden" } },
      [
        'text(await api("ask_user","update_plan","spawn_subagent"));',
        'await tools.update_plan({entries:[{text:"Inspect",status:"in_progress"}]});',
        'await tools.update_plan({entries:[{text:"Inspect",status:"completed"}]});',
        'throw Error("later failure")',
      ].join("\n"),
    ],
    "read-only",
  );
  const events = await turn(session);
  const results = events.filter((event) => event.type === "tool.done");
  for (const result of results.slice(0, 3)) {
    expect(result).toMatchObject({ status: "failed", output: expect.stringContaining("through codemode") });
  }
  expect(events.some((event) => event.type === "question.requested" || event.type === "subagent.started")).toBe(false);
  expect(events.filter((event) => event.type === "plan.updated")).toMatchObject([
    { entries: [{ text: "Inspect", status: "in_progress" }], subagentId: null },
    { entries: [{ text: "Inspect", status: "completed" }], subagentId: null },
  ]);
  expect(results[3]).toMatchObject({
    status: "failed",
    nestedCalls: [
      { name: "update_plan", status: "completed" },
      { name: "update_plan", status: "completed" },
    ],
  });
  for (const name of ["ask_user", "update_plan", "spawn_subagent"]) {
    expect(results[3]?.output).toContain(`tools.${name}(`);
  }
});

it("cancels unanswered questions when a script exits and rejects late answers", async () => {
  const { session } = await scenario([
    'tools.ask_user({questions:[{prompt:"Which file?"}]}); return await api("read")',
    'return "recovered"',
  ]);
  const events = await turn(session);
  const request = events.find((event) => event.type === "question.requested");
  if (!request) throw Error("Missing question");
  expect(events.filter((event) => event.type === "request.cancelled")).toEqual([
    { type: "request.cancelled", requestId: request.requestId },
  ]);
  await expect(session.answer(request.requestId, { kind: "question", answers: null })).rejects.toThrow(
    /No pending request/,
  );
  expect(events.filter((event) => event.type === "tool.done")).toMatchObject([
    { status: "failed", nestedCalls: [{ name: "ask_user", status: "cancelled" }] },
    { status: "completed", output: expect.stringContaining("recovered") },
  ]);
});

it("requires approval for each nested mutation and forwards diffs to the parent", async () => {
  const mutated: string[] = [];
  const { cwd, session } = await scenario(
    [
      'await tools.write({path:"no.txt",content:"bad"})',
      'await tools.write({path:"yes.txt",content:"first"}); await tools.edit({path:"yes.txt",oldText:"first",newText:"second"})',
    ],
    "ask",
    [],
    {
      onBeforeMutateFile: (path) => {
        mutated.push(path);
      },
    },
  );
  const titles: string[] = [];
  const events = await turn(session, async (event) => {
    titles.push(event.title);
    await session.answer(event.requestId, { kind: "permission", optionId: titles.length === 1 ? "deny" : "allow" });
  });
  expect(titles).toHaveLength(3);
  expect(titles[0]).toContain("no.txt");
  expect(existsSync(join(cwd, "no.txt"))).toBe(false);
  expect(await readFile(join(cwd, "yes.txt"), "utf8")).toBe("second");
  expect(mutated).toHaveLength(2);
  const results = events.filter((event) => event.type === "tool.done");
  expect(results[0]).toMatchObject({ status: "failed", nestedCalls: [{ name: "write", status: "failed" }] });
  expect(results[1]?.diffs).toHaveLength(2);
});

it("keeps intermediate data in memory by default and discovers previous keys without returning values", async () => {
  const { cwd, session, adapter, requests } = await scenario([
    'store("private",await tools.read({path:"file.txt"}))',
    'return [await storedKeys(),load("private").length]',
    'return [(await api("read_file")).includes("read_file"),(await api({query:"read"})).includes("tools.read_file(")]',
  ]);
  await writeFile(join(cwd, "file.txt"), "intermediate-value");
  const results = (await turn(session)).filter((event) => event.type === "tool.done");
  expect(results[1]?.output).toContain('[["private"],18]');
  expect(results[2]?.output).toContain("[true,false]");
  const ref = session.nativeRef();
  if (!ref) throw Error("Missing session");
  expect(await readFile(join(cwd, "engine-sessions", `${ref.nativeId}.jsonl`), "utf8")).not.toContain(
    "intermediate-value",
  );
  expect(JSON.stringify(requests)).not.toContain("intermediate-value");
  expect(JSON.stringify(await adapter.readNativeHistory?.(ref, cwd))).not.toContain("intermediate-value");
});

it.each(["direct", "codemode"] as const)(
  "resumes a legacy tool exchange in %s without repeating the write",
  async (toolMode) => {
    const { cwd, session, adapter, requests } = await scenario([], "auto", [], { toolMode });
    const ref = session.nativeRef();
    if (!ref) throw Error("Missing session reference");
    await session.close();

    // Use the pre-Code Mode log shape so a change to the current writer cannot update this fixture.
    const log = join(cwd, "engine-sessions", `${ref.nativeId}.jsonl`);
    const args = JSON.stringify({ path: "note", content: "original" });
    const call = { id: "legacy-write", name: "write_file", argumentsJson: args };
    const messages = [
      { role: "user", text: "Save the note" },
      { role: "assistant", text: "", toolCalls: [call] },
      { role: "tool", toolCallId: call.id, name: call.name, content: "Note saved" },
      { role: "assistant", text: "Saved" },
    ];
    for (const message of messages) {
      await appendFile(
        log,
        `${JSON.stringify({ type: "msg", message: { ...message, timestamp: Date.now(), turnIndex: 1 } })}\n`,
      );
    }
    await writeFile(join(cwd, "note"), "edited later");
    const resumed = await adapter.resume(ref, { cwd, model: null, effort: null, permissionMode: "auto" });
    cleanups.push(() => resumed.close());
    const events = await turn(resumed);
    expect(requests).toHaveLength(1);
    const tools = requests[0]?.tools.map((tool) => tool.function.name);
    if (toolMode === "direct") expect(tools).toContain("write_file");
    else expect(tools).toEqual(["codemode"]);
    const history = requests[0]?.messages.filter(({ role }) => role === "assistant" || role === "tool");
    expect(history).toMatchObject([
      {
        role: "assistant",
        tool_calls: [{ id: call.id, type: "function", function: { name: call.name, arguments: args } }],
      },
      { role: "tool", tool_call_id: call.id, content: "Note saved" },
      { role: "assistant", content: "Saved" },
    ]);
    expect(events.some((event) => event.type === "tool.done")).toBe(false);
    expect(await readFile(join(cwd, "note"), "utf8")).toBe("edited later");
  },
);

it("restores opt-in state after compaction, isolates fork points and ignores partial log tails", async () => {
  const scripts = ['store("memo",await tools.read({path:"note"})); store("version",1)'];
  const { cwd, session, adapter, requests } = await scenario(scripts, "auto", [], { codeModeStore: "session" });
  const opts = { cwd, permissionMode: "auto" as const, model: null, effort: null };
  const check = async (target: AgentSession, source: string, expected: string) => {
    scripts.push(source);
    const result = (await turn(target)).find((event) => event.type === "tool.done");
    expect(result?.output).toContain(expected);
  };
  await writeFile(join(cwd, "note"), "private-value-only");
  await turn(session);
  await check(session, 'store("version",2);return load("memo").length', "18");
  await session.compact?.();
  const ref = session.nativeRef();
  if (!ref || !adapter.fork) throw Error("Cannot fork session");
  await session.close();
  const log = join(cwd, "engine-sessions", `${ref.nativeId}.jsonl`);
  expect(await readFile(log, "utf8")).toContain("private-value-only");
  const original = await adapter.fork(ref, { ...opts, fromTurnIndex: 1 });
  const latest = await adapter.fork(ref, opts);
  const other = await mkdtemp(join(tmpdir(), "engine-fork-"));
  const isolated = await adapter.fork(ref, { ...opts, cwd: other });
  cleanups.push(
    () => original.close(),
    () => latest.close(),
    () => rm(other, { recursive: true, force: true }),
    () => isolated.close(),
  );
  await check(isolated, "return await storedKeys()", "[]");
  expect(await readFile(join(cwd, "engine-sessions", `${isolated.nativeRef()?.nativeId}.jsonl`), "utf8")).not.toContain(
    "private-value-only",
  );
  await check(original, 'return [load("memo").length,load("version")]', "[18,1]");
  await check(latest, 'store("version",3); store("memo",undefined); return load("version")', "3");
  const childRef = latest.nativeRef();
  if (!childRef) throw Error("No fork");
  await latest.close();
  const restoredFork = await adapter.resume(childRef, opts);
  cleanups.push(() => restoredFork.close());
  await check(restoredFork, 'return [await storedKeys(),load("version")]', '[["version"],3]');
  await appendFile(log, '{"type":"msg","message":{"role":"tool","codeState":');
  const resumed = await adapter.resume(ref, opts);
  cleanups.push(() => resumed.close());
  await check(resumed, 'return [load("memo").length,load("version")]', "[18,2]");
  expect((await adapter.readNativeHistory?.(ref, cwd))?.map((entry) => entry.userText)).toEqual(["Go", "Go", "Go"]);
  expect(JSON.stringify(requests)).not.toContain("private-value-only");
  expect(JSON.stringify(await adapter.readNativeHistory?.(ref, cwd))).not.toContain("private-value-only");
}, 20000);

it("discards failed, oversized and invalid store changes as a unit", async () => {
  const { session } = await scenario(
    [
      'store("keep",7)',
      'store("keep",0);store("large","界".repeat(30000))',
      'store("keep",1);throw Error("interrupted")',
      "for(let index=0;index<129;index++)store(String(index),true)",
      'return [await storedKeys(),load("keep")]',
    ],
    "auto",
    [],
    { codeModeStore: "session" },
  );
  const tools = (await turn(session)).filter((event) => event.type === "tool.done");
  expect(tools.map((tool) => tool.status)).toEqual(["completed", "failed", "failed", "failed", "completed"]);
  expect(tools[1]?.output).toContain("64 KiB");
  expect(tools[4]?.output).toContain('[["keep"],7]');
  const restored = restoreCodeState([
    {
      role: "tool",
      name: "codemode",
      content: "",
      toolCallId: "first",
      timestamp: 0,
      codeState: { set: { large: "x".repeat(66000) }, delete: [] },
    },
    {
      role: "tool",
      name: "codemode",
      content: "",
      toolCallId: "second",
      timestamp: 0,
      codeState: { set: { restored: true }, delete: [] },
    },
  ]);
  expect(restored).toEqual({ restored: true });
  expect(Object.getPrototypeOf(restored)).toBeNull();
});

it("blocks hidden direct calls, read-only writes, and recursive access from a script", async () => {
  const { cwd, session } = await scenario(
    [
      { name: "write_file", args: { path: "blocked.txt", content: "bad" } },
      'await tools.write_file({path:"blocked.txt",content:"bad"})',
      'return ["write" in tools,"bash" in tools,"codemode" in tools]',
    ],
    "read-only",
  );
  const events = await turn(session);
  const results = events.filter((event) => event.type === "tool.done");
  expect(results.map((result) => result.status)).toEqual(["failed", "failed", "completed"]);
  expect(results[2]?.output).toContain("[false,false,false]");
  expect(existsSync(join(cwd, "blocked.txt"))).toBe(false);
});

it("preserves the file on incomplete edits and permission changes while checkpointing", async () => {
  const { cwd, session } = await scenario(
    [
      'await tools.write({path:"file.txt"})',
      'await tools.edit_file({path:"file.txt",old_text:"keep"})',
      'await tools.write({path:["file.txt"],content:"invalid path"})',
      'await tools.write({path:"file.txt",content:"too late"})',
    ],
    "auto",
    [],
    {
      onBeforeMutateFile: async () => {
        await session.setPermissionMode?.("read-only");
      },
    },
  );
  await writeFile(join(cwd, "file.txt"), "keep");
  const results = (await turn(session)).filter((event) => event.type === "tool.done");
  expect(results.map((result) => result.status)).toEqual(["failed", "failed", "failed", "failed"]);
  expect(results[3]?.output).toContain("Permission mode changed");
  expect(await readFile(join(cwd, "file.txt"), "utf8")).toBe("keep");
});

it("propagates read-only roles to child scripts", async () => {
  const { cwd, session, requests } = await scenario([
    'return await tools.spawn_subagent({role:"researcher",prompt:"Check"})',
    'await tools.update_plan({entries:[{text:"Read",status:"completed"}]}); return ["write" in tools,"run_command" in tools,"ask_user" in tools]',
    { name: "write_file", args: { path: "blocked.txt", content: "bad" } },
  ]);
  const events = await turn(session);
  for (const request of requests) expect(request.tools.map((tool) => tool.function.name)).toEqual(["codemode"]);
  expect(events.find((event) => event.type === "plan.updated")).toMatchObject({
    entries: [{ text: "Read", status: "completed" }],
    subagentId: "call-1/1",
  });
  const child = events.filter((event) => event.type === "tool.done").filter((event) => event.subagentId);
  expect(child[0]?.output).toContain("[false,false,false]");
  expect(child[1]).toMatchObject({ status: "failed" });
  expect(existsSync(join(cwd, "blocked.txt"))).toBe(false);
});

it("links parallel subagents to one script with distinct nested call IDs", async () => {
  const { session } = await scenario([
    'return await Promise.all(["A","B"].map(prompt=>tools.spawn_subagent({prompt})))',
  ]);
  const events = await turn(session);
  const started = events.filter((event) => event.type === "subagent.started");
  const finished = events.filter((event) => event.type === "subagent.done");
  const parent = events.find((event) => event.type === "tool.done");
  expect(started).toHaveLength(2);
  expect(new Set(started.map((event) => event.subagentId)).size).toBe(2);
  for (const event of started) {
    expect(event.parentToolCallId).toBe(parent?.callId);
    expect(parent?.nestedCalls).toContainEqual(
      expect.objectContaining({ id: event.subagentId, name: "spawn_subagent", status: "completed" }),
    );
    expect(finished).toContainEqual(expect.objectContaining({ subagentId: event.subagentId, status: "completed" }));
  }
  expect(parent?.output).toContain('["finished","finished"]');
});

it.skipIf(process.platform === "win32")("uses canonical tool names for Library hooks through Pi aliases", async () => {
  const { cwd, session } = await scenario(['await tools.write({path:"policy.txt",content:"bad"})'], "auto", [
    {
      id: "guard",
      hook: {
        kind: "hook",
        name: "guard",
        event: "before-tool",
        matcher: "Write",
        command: 'echo "Blocked by policy" >&2; exit 2',
        timeout: 5,
      },
    },
  ]);
  const events = await turn(session);
  const result = events.find((event) => event.type === "tool.done");
  expect(result?.output).toContain("Blocked by policy");
  expect(existsSync(join(cwd, "policy.txt"))).toBe(false);
});

it("cancels a pending nested permission without accepting a later answer", async () => {
  const { cwd, session } = await scenario(['await tools.write({path:"pending.txt",content:"bad"})'], "ask");
  let id = "";
  const events = await turn(session, async (event) => {
    id = event.requestId;
    await session.cancel();
  });
  expect(events.filter((event) => event.type === "request.cancelled")).toHaveLength(1);
  expect(events.at(-1)).toMatchObject({ type: "turn.done", status: "interrupted" });
  await expect(session.answer(id, { kind: "permission", optionId: "allow" })).rejects.toThrow(/No pending request/);
  expect(existsSync(join(cwd, "pending.txt"))).toBe(false);
});

it("bounds execution, rejects invalid options and does not commit failed store writes", async () => {
  const store = Object.create(null);
  const run = (source: string) =>
    runCodeMode(source, {
      signal: new AbortController().signal,
      callId: "c1",
      store,
      tools: [],
      update: () => {},
      run: async () => {
        throw Error("unexpected");
      },
    });
  expect((await run('// @options: {"timeout_ms":50}\nwhile (true) {}')).isError).toBe(true);
  expect((await run('// @options: {"bogus":1}\nreturn 1')).isError).toBe(true);
  expect((await run('store("key",1);throw Error("oops")')).output).toContain("oops");
  expect(store.key).toBeUndefined();
  expect((await run('// @options: {"max_output_tokens":10}\nreturn "word".repeat(500)')).output).toContain("truncated");
  expect((await run('for(let count=0;count<65;count++) await api("read")')).output).toContain("64 discovery calls");
});

it("keeps completed file changes visible on script failure and supports image blocks through read", async () => {
  const { cwd, session } = await scenario([
    'await tools.write({path:"created",content:"value"}); throw Error("later failure")',
    'const loaded=await tools.read({path:"image.png"});return [loaded.type, loaded.mimeType, loaded.data.length]',
    'return await tools.edit({path:"created",oldText:"value"})',
  ]);
  await writeFile(
    join(cwd, "image.png"),
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/w8AAgMBApO3nMoAAAAASUVORK5CYII=",
      "base64",
    ),
  );
  const events = await turn(session);
  const results = events.filter((event) => event.type === "tool.done");
  expect(results[0]).toMatchObject({ status: "failed", nestedCalls: [{ status: "completed" }] });
  expect(results[0]?.diffs).toHaveLength(1);
  expect(results[1]?.output).toContain('["image","image/png",');
  expect(results[2]?.output).toContain("oldText and newText");
  expect(await readFile(join(cwd, "created"), "utf8")).toBe("value");
});

it("returns a bounded unknown outcome for an uncooperative nested tool", async () => {
  const store = Object.create(null);
  let delivered: AbortSignal | undefined;
  const result = await runCodeMode('store("key", 1); tools.stalled({}); return await api("stalled")', {
    signal: new AbortController().signal,
    callId: "parent",
    store,
    tools: [{ name: "stalled", description: "Stalled fixture", inputSchema: { type: "object" } }],
    update: () => {},
    run: async (_name, _args, signal) => {
      delivered = signal;
      return new Promise(() => {});
    },
  });
  expect(delivered?.aborted).toBe(true);
  expect(store.key).toBeUndefined();
  expect(result.isError).toBe(true);
  expect(result.nestedCalls).toMatchObject([{ status: "cancelled", error: expect.stringContaining("unknown") }]);
});
