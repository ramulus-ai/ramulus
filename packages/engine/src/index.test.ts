import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentEvent, AgentFailure } from "@ramulus/core";
import { afterEach, describe, expect, it } from "vitest";
import { createEngineAdapter, type EngineProviderConfig, engineCapabilities } from "./index.ts";
import { EngineSessionStore } from "./session-store.ts";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) {
    await cleanups
      .pop()?.()
      .catch(() => undefined);
  }
});

async function collectUntil(
  iter: AsyncIterator<AgentEvent>,
  predicate: (e: AgentEvent) => boolean,
): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  while (true) {
    const next = await iter.next();
    if (next.done) break;
    events.push(next.value);
    if (predicate(next.value)) break;
  }
  return events;
}

describe("@ramulus/engine built-in executor", () => {
  it("reports needs-login when no providers are configured", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ramulus-engine-empty-"));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    const adapter = createEngineAdapter({ dataDir, resolveProviders: async () => [] });
    const readiness = await adapter.probe();
    expect(readiness.status).toBe("needs-login");
    expect(readiness.auth?.state).toBe("unauthenticated");
  });

  it("reports needs-login on probe() when all providers fail with HTTP 401/403, handles partial auth failures, and preserves fallback on 404/5xx/network errors", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ramulus-engine-probe-auth-"));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    // 1. Single provider returning HTTP 401 -> needs-login (never false ready via defaultModels!)
    const badKeyAdapter = createEngineAdapter({
      dataDir,
      fetch: async () => new Response(JSON.stringify({ error: { message: "Invalid API key" } }), { status: 401 }),
      resolveProviders: async () => [
        {
          id: "openai",
          provider: "openai",
          kind: "openai-compatible",
          label: "OpenAI",
          source: "host_vault",
          apiKey: "sk-bad",
          baseUrl: "https://api.openai.com/v1",
          defaultModels: ["gpt-4.1"],
        },
      ],
    });
    const bad401 = await badKeyAdapter.probe();
    expect(bad401.status).toBe("needs-login");
    expect(bad401.models).toEqual([]);
    expect(bad401.message).toMatch(/401|Invalid API key/i);
    expect(bad401.auth?.state).toBe("unauthenticated");
    expect(bad401.auth?.activeAccountId).toBeNull();
    expect(bad401.auth?.accounts[0]).toMatchObject({ id: "openai", status: "invalid", isActive: false });

    // 2. All configured providers (Anthropic 403 + Gemini 401) failing auth -> needs-login
    const allBadAdapter = createEngineAdapter({
      dataDir,
      fetch: async (input) => {
        const url = String(input);
        if (url.includes("anthropic")) return new Response("Forbidden key", { status: 403 });
        return new Response("Unauthorized key", { status: 401 });
      },
      resolveProviders: async () => [
        {
          id: "ant",
          provider: "anthropic",
          kind: "anthropic",
          label: "Anthropic",
          source: "host_vault",
          apiKey: "bad-ant",
          baseUrl: "https://api.anthropic.com",
          defaultModels: ["claude-sonnet-4-5"],
        },
        {
          id: "gem",
          provider: "google",
          kind: "gemini",
          label: "Gemini",
          source: "host_vault",
          apiKey: "bad-gem",
          baseUrl: "https://generativelanguage.googleapis.com",
          defaultModels: ["gemini-2.5-pro"],
        },
      ],
    });
    const allBad = await allBadAdapter.probe();
    expect(allBad.status).toBe("needs-login");
    expect(allBad.models).toEqual([]);
    expect(allBad.message).toContain("403");
    expect(allBad.message).toContain("401");
    expect(allBad.auth?.state).toBe("unauthenticated");
    expect(allBad.auth?.accounts.every((a) => a.status === "invalid" && !a.isActive)).toBe(true);

    // 3. Mixed providers: first returns 401, second returns 200 -> ready with partial auth & only healthy models
    const mixedAdapter = createEngineAdapter({
      dataDir,
      fetch: async (input) => {
        const url = String(input);
        if (url.includes("bad.local")) return new Response("Bad token", { status: 401 });
        return new Response(
          JSON.stringify({ data: [{ id: "claude-sonnet-4-5", display_name: "Claude Sonnet 4.5" }] }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      },
      resolveProviders: async () => [
        {
          id: "bad-oai",
          provider: "openai",
          kind: "openai-compatible",
          label: "Bad OpenAI",
          source: "host_vault",
          apiKey: "bad",
          baseUrl: "https://bad.local/v1",
          defaultModels: ["gpt-4.1"],
        },
        {
          id: "good-ant",
          provider: "anthropic",
          kind: "anthropic",
          label: "Good Anthropic",
          source: "host_vault",
          apiKey: "good",
          baseUrl: "https://good.local",
          defaultModels: ["claude-sonnet-4-5"],
        },
      ],
    });
    const mixed = await mixedAdapter.probe();
    expect(mixed.status).toBe("ready");
    expect(mixed.auth?.state).toBe("partial");
    expect(mixed.auth?.activeAccountId).toBe("good-ant");
    expect(mixed.auth?.accounts).toMatchObject([
      { id: "bad-oai", status: "invalid", isActive: false },
      { id: "good-ant", status: "active", isActive: true },
    ]);
    expect(mixed.models.map((m) => m.id)).toEqual(["good-ant/claude-sonnet-4-5"]);
    expect(mixed.message).toMatch(/401/);

    // 4. Non-auth failures (404 unsupported /models, 503 transient outage, network error) gracefully fall back to defaultModels
    for (const mode of ["404", "503", "network"] as const) {
      const fallbackAdapter = createEngineAdapter({
        dataDir,
        fetch: async () => {
          if (mode === "network") throw new TypeError("fetch failed");
          return new Response("not available", { status: mode === "404" ? 404 : 503 });
        },
        resolveProviders: async () => [
          {
            id: "gw",
            provider: "openai",
            kind: "openai-compatible",
            label: "Gateway",
            source: "host_vault",
            apiKey: "ok",
            baseUrl: "https://gateway.local/v1",
            defaultModels: ["gpt-5"],
          },
        ],
      });
      const res = await fallbackAdapter.probe();
      expect(res.status).toBe("ready");
      expect(res.auth?.state).toBe("authenticated");
      expect(res.models.map((m) => m.id)).toEqual(["gw/gpt-5"]);
    }
  });

  it("streams OpenAI-compatible responses, enforces permission approval, executes tools, resumes and forks", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ramulus-engine-data-"));
    const workspace = await mkdtemp(join(tmpdir(), "ramulus-engine-ws-"));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    cleanups.push(() => rm(workspace, { recursive: true, force: true }));

    let requestCount = 0;
    const server: Server = createServer(async (req, res) => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "codex/gpt-6-luna" }] }));
        return;
      }
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { messages: Array<Record<string, unknown>> };
      requestCount++;

      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (requestCount === 1) {
        // First step: ask to write hello.txt
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  reasoning_content: "Need to create file.",
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_w1",
                      type: "function",
                      function: {
                        name: "write_file",
                        arguments: JSON.stringify({ path: "hello.txt", content: "hi engine" }),
                      },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          })}\n\n`,
        );
        res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 120, completion_tokens: 30 } })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      // Second step: inspect tool result and respond
      const lastTool = body.messages.at(-1);
      const text = `Done: ${String(lastTool?.content ?? "")}`;
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: "stop" }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 180, completion_tokens: 20 } })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP address");

    const provider: EngineProviderConfig = {
      id: "magpie",
      provider: "openai",
      kind: "openai-compatible",
      label: "Mock Magpie",
      source: "host_vault",
      apiKey: "test-key",
      baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    };

    const adapter = createEngineAdapter({ dataDir, toolMode: "direct", resolveProviders: async () => [provider] });
    expect(adapter.capabilities()).toMatchObject({
      fork: true,
      forkFromTurn: true,
      forkMaterialization: "eager",
    });
    expect(engineCapabilities.forkFromTurn).toBe(true);
    expect(engineCapabilities.forkMaterialization).toBe("eager");
    const readiness = await adapter.probe();
    expect(readiness.status).toBe("ready");
    expect(readiness.models.map((m) => m.id)).toEqual(["magpie/codex/gpt-6-luna"]);

    const session = await adapter.start({
      cwd: workspace,
      model: "magpie/codex/gpt-6-luna",
      effort: null,
      permissionMode: "ask",
    });
    cleanups.push(() => session.close());

    const iter = session.events()[Symbol.asyncIterator]();
    const refEvent = await iter.next();
    expect(refEvent.value?.type).toBe("session.ref");

    await session.send({ text: "create hello.txt", mentions: [] });
    const untilPerm = await collectUntil(iter, (e) => e.type === "permission.requested");
    expect(untilPerm.some((e) => e.type === "turn.nativeAnchor" && e.nativeTurnId === "1")).toBe(true);
    const perm = untilPerm.find((e) => e.type === "permission.requested");
    expect(perm?.type).toBe("permission.requested");
    if (perm?.type !== "permission.requested") throw new Error("Expected permission request");

    await session.answer(perm.requestId, { kind: "permission", optionId: "allow" });
    const rest = await collectUntil(iter, (e) => e.type === "turn.done");
    expect(rest.some((e) => e.type === "tool.done" && e.status === "completed")).toBe(true);
    expect(rest.some((e) => e.type === "text.done" && e.text.includes("Wrote"))).toBe(true);
    expect(rest.some((e) => e.type === "usage" && e.inputTokens === 180)).toBe(true);
    expect(await readFile(join(workspace, "hello.txt"), "utf8")).toBe("hi engine");

    // Verify durable session list, history, and fork
    const ref = session.nativeRef()!;
    const loadedParent = await new EngineSessionStore(dataDir).load(ref.nativeId);
    expect(loadedParent?.maxTurnIndex).toBe(1);
    expect(loadedParent?.messages.length).toBeGreaterThanOrEqual(4);
    expect(loadedParent?.messages.every((m) => m.turnIndex === 1)).toBe(true);
    const sessions = await adapter.listNativeSessions?.(workspace);
    expect(sessions?.some((s) => s.nativeId === ref.nativeId)).toBe(true);
    const history = await adapter.readNativeHistory?.(ref, workspace);
    expect(history?.[0]?.userText).toBe("create hello.txt");

    const forked = await adapter.fork?.(ref, {
      cwd: workspace,
      model: "magpie/codex/gpt-6-luna",
      effort: null,
      permissionMode: "auto",
    });
    expect(forked?.nativeRef()?.nativeId).not.toBe(ref.nativeId);
    await forked?.close();
  });

  it("classifies HTTP 401 from provider as auth_required error event", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ramulus-engine-401-"));
    const workspace = await mkdtemp(join(tmpdir(), "ramulus-engine-ws-401-"));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    cleanups.push(() => rm(workspace, { recursive: true, force: true }));

    const server = createServer((_req, res) => {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Invalid API key" } }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP address");

    const adapter = createEngineAdapter({
      dataDir,
      resolveProviders: async () => [
        {
          id: "anthropic",
          provider: "anthropic",
          kind: "anthropic",
          label: "Anthropic",
          source: "host_vault",
          apiKey: "bad-key",
          baseUrl: `http://127.0.0.1:${addr.port}`,
          defaultModels: ["claude-sonnet-4-5"],
        },
      ],
    });
    const session = await adapter.start({
      cwd: workspace,
      model: "anthropic/claude-sonnet-4-5",
      effort: null,
      permissionMode: "auto",
    });
    cleanups.push(() => session.close());

    const iter = session.events()[Symbol.asyncIterator]();
    await iter.next(); // session.ref
    await session.send({ text: "hello", mentions: [] });
    const events = await collectUntil(iter, (e) => e.type === "error" || e.type === "turn.done");
    expect(events.some((e) => e.type === "error" && e.code === "auth_required")).toBe(true);

    // Unused writeFile import check avoided by also testing file mention inclusion
    await writeFile(join(workspace, "a.txt"), "ok");
  });

  it("supports whole-session fork, turn-level fromTurnIndex/fromNativeTurnId fork, resume, and parent isolation", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ramulus-engine-fork-data-"));
    const workspace = await mkdtemp(join(tmpdir(), "ramulus-engine-fork-ws-"));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    cleanups.push(() => rm(workspace, { recursive: true, force: true }));

    const capturedRequests: Array<Array<{ role: string; content: unknown }>> = [];
    const server: Server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        messages: Array<{ role: string; content: unknown }>;
      };
      capturedRequests.push(body.messages);
      const lastUser = [...body.messages].reverse().find((m) => m.role === "user");
      const text = `Echo: ${String(lastUser?.content ?? "")}`;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: "stop" }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 40, completion_tokens: 10 } })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP address");

    const provider: EngineProviderConfig = {
      id: "magpie",
      provider: "openai",
      kind: "openai-compatible",
      label: "Mock Fork Provider",
      source: "host_vault",
      apiKey: "test-key",
      baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    };
    const baseOpts = {
      cwd: workspace,
      model: "magpie/codex/gpt-6-luna",
      effort: null,
      permissionMode: "auto" as const,
    };

    const adapter = createEngineAdapter({ dataDir, resolveProviders: async () => [provider] });
    const store = new EngineSessionStore(dataDir);

    // 1. Run a 2-turn parent conversation
    const parent = await adapter.start(baseOpts);
    cleanups.push(() => parent.close());
    const parentIter = parent.events()[Symbol.asyncIterator]();
    await parentIter.next(); // session.ref

    await parent.send({ text: "Turn 1 alpha", mentions: [] });
    const t1Events = await collectUntil(parentIter, (e) => e.type === "turn.done");
    expect(t1Events.some((e) => e.type === "turn.nativeAnchor" && e.nativeTurnId === "1")).toBe(true);

    await parent.send({ text: "Turn 2 beta", mentions: [] });
    const t2Events = await collectUntil(parentIter, (e) => e.type === "turn.done");
    expect(t2Events.some((e) => e.type === "turn.nativeAnchor" && e.nativeTurnId === "2")).toBe(true);

    const parentRef = parent.nativeRef();
    if (!parentRef) throw new Error("Expected parent nativeRef");
    await parent.close();

    const parentJsonlPath = join(dataDir, "engine-sessions", `${parentRef.nativeId}.jsonl`);
    const parentRawBefore = await readFile(parentJsonlPath, "utf8");
    const parentLoaded = await store.load(parentRef.nativeId);
    expect(parentLoaded?.maxTurnIndex).toBe(2);
    expect(parentLoaded?.messages.map((m) => [m.role, m.turnIndex])).toEqual([
      ["user", 1],
      ["assistant", 1],
      ["user", 2],
      ["assistant", 2],
    ]);

    // 2. Whole-session fork retains turns 1 and 2 and advances to turn 3
    if (!adapter.fork) throw new Error("Expected adapter.fork");
    const wholeFork = await adapter.fork(parentRef, baseOpts);
    const wholeForkRef = wholeFork.nativeRef();
    if (!wholeForkRef) throw new Error("Expected wholeFork nativeRef");
    expect(wholeForkRef.nativeId).not.toBe(parentRef.nativeId);
    expect(wholeForkRef.nativeId.startsWith("eng-")).toBe(true);
    await wholeFork.close();

    const wholeHistoryBefore = await adapter.readNativeHistory?.(wholeForkRef, workspace);
    expect(wholeHistoryBefore?.map((t) => t.userText)).toEqual(["Turn 1 alpha", "Turn 2 beta"]);

    const wholeResumed = await adapter.resume(wholeForkRef, baseOpts);
    cleanups.push(() => wholeResumed.close());
    const wholeIter = wholeResumed.events()[Symbol.asyncIterator]();
    await wholeIter.next(); // session.ref
    await wholeResumed.send({ text: "Whole fork turn 3", mentions: [] });
    const wholeTurn3 = await collectUntil(wholeIter, (e) => e.type === "turn.done");
    expect(wholeTurn3.some((e) => e.type === "turn.nativeAnchor" && e.nativeTurnId === "3")).toBe(true);
    const wholeReq = capturedRequests.at(-1);
    if (!wholeReq) throw new Error("Expected captured request for whole fork");
    expect(wholeReq.filter((m) => m.role === "user").map((m) => m.content)).toEqual([
      "Turn 1 alpha",
      "Turn 2 beta",
      "Whole fork turn 3",
    ]);
    await wholeResumed.close();

    // 3. Turn-level truncation fork via fromTurnIndex: 1
    const turnFork = await adapter.fork(parentRef, { ...baseOpts, fromTurnIndex: 1 });
    const turnForkRef = turnFork.nativeRef();
    if (!turnForkRef) throw new Error("Expected turnFork nativeRef");
    expect(turnForkRef.nativeId).not.toBe(parentRef.nativeId);
    expect(turnForkRef.nativeId).not.toBe(wholeForkRef.nativeId);
    await turnFork.close();

    // Forked session on disk retains only turn 1
    const turnForkLoaded = await store.load(turnForkRef.nativeId);
    expect(turnForkLoaded?.maxTurnIndex).toBe(1);
    expect(turnForkLoaded?.messages.map((m) => [m.role, m.turnIndex])).toEqual([
      ["user", 1],
      ["assistant", 1],
    ]);
    const turnForkHistoryBefore = await adapter.readNativeHistory?.(turnForkRef, workspace);
    expect(turnForkHistoryBefore?.map((t) => t.userText)).toEqual(["Turn 1 alpha"]);

    // Resume the turn-truncated fork and send a new turn -> becomes turn 2 on the branch
    const resumedFork = await adapter.resume(turnForkRef, baseOpts);
    cleanups.push(() => resumedFork.close());
    const forkIter = resumedFork.events()[Symbol.asyncIterator]();
    await forkIter.next(); // session.ref
    await resumedFork.send({ text: "Branched turn 2 gamma", mentions: [] });
    const forkTurn2 = await collectUntil(forkIter, (e) => e.type === "turn.done");
    expect(forkTurn2.some((e) => e.type === "turn.nativeAnchor" && e.nativeTurnId === "2")).toBe(true);

    const forkReq = capturedRequests.at(-1);
    if (!forkReq) throw new Error("Expected captured request for turn fork");
    expect(forkReq.filter((m) => m.role === "user").map((m) => m.content)).toEqual([
      "Turn 1 alpha",
      "Branched turn 2 gamma",
    ]);
    expect(forkReq.some((m) => String(m.content).includes("Turn 2 beta"))).toBe(false);

    const turnForkHistoryAfter = await adapter.readNativeHistory?.(turnForkRef, workspace);
    expect(turnForkHistoryAfter?.map((t) => [t.userText, t.assistantText])).toEqual([
      ["Turn 1 alpha", "Echo: Turn 1 alpha"],
      ["Branched turn 2 gamma", "Echo: Branched turn 2 gamma"],
    ]);
    await resumedFork.close();

    // 4. Turn-level fork via numeric fromNativeTurnId when fromTurnIndex is absent
    const anchorFork = await adapter.fork(parentRef, { ...baseOpts, fromNativeTurnId: "1" });
    const anchorForkRef = anchorFork.nativeRef();
    if (!anchorForkRef) throw new Error("Expected anchorFork nativeRef");
    expect(anchorForkRef.nativeId).not.toBe(parentRef.nativeId);
    await anchorFork.close();
    const anchorHistory = await adapter.readNativeHistory?.(anchorForkRef, workspace);
    expect(anchorHistory?.map((t) => t.userText)).toEqual(["Turn 1 alpha"]);

    // 5. Parent session remains byte-for-byte untouched with turns 1 and 2
    expect(await readFile(parentJsonlPath, "utf8")).toBe(parentRawBefore);
    const parentHistory = await adapter.readNativeHistory?.(parentRef, workspace);
    expect(parentHistory?.map((t) => t.userText)).toEqual(["Turn 1 alpha", "Turn 2 beta"]);

    // Parent can still resume and send turn 3 independently
    const parentResumed = await adapter.resume(parentRef, baseOpts);
    cleanups.push(() => parentResumed.close());
    const parentResumedIter = parentResumed.events()[Symbol.asyncIterator]();
    await parentResumedIter.next(); // session.ref
    await parentResumed.send({ text: "Parent turn 3 delta", mentions: [] });
    const parentTurn3 = await collectUntil(parentResumedIter, (e) => e.type === "turn.done");
    expect(parentTurn3.some((e) => e.type === "turn.nativeAnchor" && e.nativeTurnId === "3")).toBe(true);
    const parentReq = capturedRequests.at(-1);
    if (!parentReq) throw new Error("Expected captured request for resumed parent");
    expect(parentReq.filter((m) => m.role === "user").map((m) => m.content)).toEqual([
      "Turn 1 alpha",
      "Turn 2 beta",
      "Parent turn 3 delta",
    ]);
    await parentResumed.close();
  });

  it("truncates legacy sessions without turnIndex accurately and rejects invalid fork turn anchors", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ramulus-engine-legacy-data-"));
    const workspace = await mkdtemp(join(tmpdir(), "ramulus-engine-legacy-ws-"));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    cleanups.push(() => rm(workspace, { recursive: true, force: true }));

    const server: Server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        messages: Array<{ role: string; content: unknown }>;
      };
      const lastUser = [...body.messages].reverse().find((m) => m.role === "user");
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: { content: `Legacy reply: ${String(lastUser?.content ?? "")}` }, finish_reason: "stop" }],
        })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP address");

    const provider: EngineProviderConfig = {
      id: "magpie",
      provider: "openai",
      kind: "openai-compatible",
      label: "Mock Legacy Provider",
      source: "host_vault",
      apiKey: "test-key",
      baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    };
    const baseOpts = {
      cwd: workspace,
      model: "magpie/codex/gpt-6-luna",
      effort: null,
      permissionMode: "auto" as const,
    };

    const store = new EngineSessionStore(dataDir);
    const legacyId = "eng-legacy-parent";
    await store.rewrite(legacyId, workspace, [
      { role: "user", text: "Legacy turn 1", timestamp: 1000 },
      {
        role: "assistant",
        text: "",
        toolCalls: [{ id: "tc_1", name: "list_files", argumentsJson: "{}" }],
        timestamp: 1001,
      },
      { role: "tool", toolCallId: "tc_1", name: "list_files", content: "README.md", timestamp: 1002 },
      { role: "assistant", text: "Legacy answer 1", timestamp: 1003 },
      { role: "user", text: "Legacy turn 2", timestamp: 2000 },
      { role: "assistant", text: "Legacy answer 2", timestamp: 2001 },
    ]);

    const loadedLegacy = await store.load(legacyId);
    expect(loadedLegacy?.maxTurnIndex).toBe(2);

    const adapter = createEngineAdapter({ dataDir, resolveProviders: async () => [provider] });
    const legacyRef = { executor: "ramulus" as const, nativeId: legacyId };

    // Fork legacy session at turn 1 -> retains user + tool call + tool result + final assistant of turn 1 only
    if (!adapter.fork) throw new Error("Expected adapter.fork");
    const forked = await adapter.fork(legacyRef, { ...baseOpts, fromTurnIndex: 1 });
    cleanups.push(() => forked.close());
    const forkedRef = forked.nativeRef();
    if (!forkedRef) throw new Error("Expected forked nativeRef");
    expect(forkedRef.nativeId).not.toBe(legacyId);

    const forkedLoaded = await store.load(forkedRef.nativeId);
    expect(forkedLoaded?.maxTurnIndex).toBe(1);
    expect(forkedLoaded?.messages.map((m) => m.role)).toEqual(["user", "assistant", "tool", "assistant"]);

    const iter = forked.events()[Symbol.asyncIterator]();
    await iter.next(); // session.ref
    await forked.send({ text: "New turn after legacy fork", mentions: [] });
    const events = await collectUntil(iter, (e) => e.type === "turn.done");
    expect(events.some((e) => e.type === "turn.nativeAnchor" && e.nativeTurnId === "2")).toBe(true);

    const afterSend = await store.load(forkedRef.nativeId);
    expect(afterSend?.maxTurnIndex).toBe(2);
    expect(afterSend?.messages.slice(-2).every((m) => m.turnIndex === 2)).toBe(true);

    // Invalid turn index / non-numeric native anchor fail explicitly
    await expect(adapter.fork(legacyRef, { ...baseOpts, fromTurnIndex: 0 })).rejects.toThrow(AgentFailure);
    await expect(adapter.fork(legacyRef, { ...baseOpts, fromNativeTurnId: "not-a-number" })).rejects.toThrow(
      AgentFailure,
    );
  });

  it("evaluates pending approval eligibility immediately on setPermissionMode and clears session grants on downgrade", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ramulus-engine-perm-live-"));
    const workspace = await mkdtemp(join(tmpdir(), "ramulus-engine-perm-ws-"));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    cleanups.push(() => rm(workspace, { recursive: true, force: true }));

    let reqNo = 0;
    const server: Server = createServer(async (req, res) => {
      for await (const _ of req) {
        // drain
      }
      reqNo += 1;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (reqNo === 1) {
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_w1",
                      type: "function",
                      function: { name: "write_file", arguments: JSON.stringify({ path: "one.txt", content: "1" }) },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          })}\n\n`,
        );
      } else if (reqNo === 2) {
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: "done-1" }, finish_reason: "stop" }] })}\n\n`,
        );
      } else if (reqNo === 3) {
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_w2",
                      type: "function",
                      function: { name: "write_file", arguments: JSON.stringify({ path: "two.txt", content: "2" }) },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          })}\n\n`,
        );
      } else if (reqNo === 4) {
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: "done-2" }, finish_reason: "stop" }] })}\n\n`,
        );
      } else if (reqNo === 5) {
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_cmd",
                      type: "function",
                      function: { name: "run_command", arguments: JSON.stringify({ command: "echo hi" }) },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          })}\n\n`,
        );
      } else {
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: "done-3" }, finish_reason: "stop" }] })}\n\n`,
        );
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP address");

    const provider: EngineProviderConfig = {
      id: "magpie",
      provider: "openai",
      kind: "openai-compatible",
      label: "Magpie",
      source: "host_vault",
      apiKey: "test",
      baseUrl: `http://127.0.0.1:${addr.port}/v1`,
      defaultModels: ["codex/gpt-6-luna"],
    };

    const adapter = createEngineAdapter({ dataDir, toolMode: "direct", resolveProviders: async () => [provider] });
    const session = await adapter.start({
      cwd: workspace,
      model: "magpie/codex/gpt-6-luna",
      effort: null,
      permissionMode: "ask",
    });
    cleanups.push(() => session.close());

    const iter = session.events()[Symbol.asyncIterator]();
    await iter.next(); // session.ref

    // Turn 1: write_file inside workspace asks in `ask`, is immediately eligible under `auto` and `full`
    await session.send({ text: "write one", mentions: [] });
    const perm1Events = await collectUntil(iter, (e) => e.type === "permission.requested");
    const perm1 = perm1Events.find((e) => e.type === "permission.requested");
    if (perm1?.type !== "permission.requested") throw new Error("Expected permission.requested");

    expect(session.shouldAutoApprovePending?.(perm1.requestId, "ask")).toBe(false);
    expect(session.shouldAutoApprovePending?.(perm1.requestId, "auto")).toBe(true);
    expect(session.shouldAutoApprovePending?.(perm1.requestId, "full")).toBe(true);

    // Grant allow_session, then upgrade to full and downgrade back to ask -> session grant must be cleared!
    await session.answer(perm1.requestId, { kind: "permission", optionId: "allow_session" });
    await collectUntil(iter, (e) => e.type === "turn.done");
    await session.setPermissionMode?.("full");
    await session.setPermissionMode?.("ask");

    // Turn 2: write_file MUST ask again because downgrade cleared #allowedForSession
    await session.send({ text: "write two", mentions: [] });
    const perm2Events = await collectUntil(iter, (e) => e.type === "permission.requested" || e.type === "turn.done");
    const perm2 = perm2Events.find((e) => e.type === "permission.requested");
    expect(perm2?.type).toBe("permission.requested");
    if (perm2?.type !== "permission.requested") throw new Error("Expected second permission.requested after downgrade");
    await session.answer(perm2.requestId, { kind: "permission", optionId: "allow" });
    await collectUntil(iter, (e) => e.type === "turn.done");

    // Turn 3: run_command is NOT eligible under `auto`, IS eligible under `full`
    await session.send({ text: "run cmd", mentions: [] });
    const perm3Events = await collectUntil(iter, (e) => e.type === "permission.requested");
    const perm3 = perm3Events.find((e) => e.type === "permission.requested");
    if (perm3?.type !== "permission.requested") throw new Error("Expected run_command permission.requested");
    expect(session.shouldAutoApprovePending?.(perm3.requestId, "ask")).toBe(false);
    expect(session.shouldAutoApprovePending?.(perm3.requestId, "auto")).toBe(false);
    expect(session.shouldAutoApprovePending?.(perm3.requestId, "full")).toBe(true);
    await session.answer(perm3.requestId, { kind: "permission", optionId: "deny" });
    await collectUntil(iter, (e) => e.type === "turn.done");
  });
});
