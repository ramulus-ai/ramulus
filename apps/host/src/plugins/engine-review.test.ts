import { createServer } from "node:http";
import { join } from "node:path";
import { verifyLocalMagpieModels } from "@ramulus/agents";
import { HostCredential, type PluginInstallation } from "@ramulus/core";
import { build } from "esbuild";
import { afterEach, expect, it, vi } from "vitest";
import type { ModelApproval } from "../application/plugins/model-review.ts";
import { createEngineReviews } from "./engine-review.ts";

it("bundles only the direct provider adapters, without Pi or the disconnected Agent executor", async () => {
  const { metafile } = await build({
    entryPoints: [join(import.meta.dirname, "engine-review.ts")],
    platform: "node",
    format: "esm",
    bundle: true,
    metafile: true,
    write: false,
    external: ["better-sqlite3", "node-pty", "sherpa-onnx-*"],
  });
  const inputs = Object.values(metafile.outputs).flatMap((output) => Object.keys(output.inputs));
  const engine = inputs.filter((name) => name.includes("/engine/src/"));
  expect(engine).toEqual([expect.stringMatching(/\/engine\/src\/providers\.ts$/)]);
  expect(inputs.some((name) => name.includes("@earendil-works/"))).toBe(false);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function credential(id: string, provider: string, kind: "api_key" | "custom_gateway", baseUrl: string) {
  return HostCredential.parse({
    id,
    label: id,
    kind,
    provider,
    baseUrl,
    region: null,
    hint: "synthetic",
    configRevision: "v1",
    verifyStatus: "ok",
    createdAt: 1,
    updatedAt: 1,
    lastVerifiedAt: 1,
  });
}

const publicResolver = async () => ["93.184.216.34"] as const;

function setup(resolveHost: (host: string) => Promise<readonly string[]> = publicResolver) {
  const credentials = [
    credential("openai-account", "openai", "api_key", "https://api.openai.com/v1"),
    credential("anthropic-account", "anthropic", "api_key", "https://api.anthropic.com"),
    credential("gemini-account", "google", "api_key", "https://generativelanguage.googleapis.com"),
    credential("private-http", "openai-compatible", "custom_gateway", "http://10.0.0.4:8080/v1"),
  ];
  const keys = new Map<string, string>(credentials.map((entry) => [entry.id, `${entry.id}-secret`] as const));
  const reviews = createEngineReviews(
    {
      get: (id) => credentials.find((entry) => entry.id === id) ?? null,
      list: () => credentials,
      readSecrets: (id) => ({ secrets: { apiKey: keys.get(id)! } }),
    },
    undefined,
    { resolveHost, fetch: (input, init) => globalThis.fetch(input, init) },
  );
  return { credentials, keys, reviews };
}

it("hides invalid credentials and invalidates an existing account revision", () => {
  const good = credential("good", "openai", "api_key", "https://api.openai.com/v1");
  const invalid = {
    ...credential("bad", "openai", "api_key", "https://api.openai.com/v1"),
    verifyStatus: "invalid" as const,
  };
  let current = [
    good,
    invalid,
    { ...good, id: "mcp", kind: "mcp_secret" as const },
    { ...good, id: "iam", kind: "cloud_iam" as const },
  ];
  const reviews = createEngineReviews(
    {
      get: (id) => current.find((entry) => entry.id === id) ?? null,
      list: () => current,
      readSecrets: () => ({ secrets: { apiKey: "valid-secret" } }),
    },
    undefined,
    { resolveHost: publicResolver, fetch: (input, init) => globalThis.fetch(input, init) },
  );
  expect(reviews.accounts().map((entry) => entry.id)).toEqual(["good"]);
  const first = reviews.accounts()[0]!;
  current = [{ ...good, verifyStatus: "invalid" as const }];
  expect(() => reviews.checkAccount(first)).toThrow();
});

function approval(account: ReturnType<ReturnType<typeof setup>["reviews"]["accounts"]>[number], model: string) {
  return {
    kind: "review",
    runId: "run-1",
    account,
    model,
    from: 1,
    to: 1,
    version: "a".repeat(64),
    content: "review this",
    calls: 1,
    outputTokens: 1024,
    handle: "handle-1",
    requestDigest: "b".repeat(64),
    expiresAt: Date.now() + 60_000,
  } as ModelApproval;
}

it("reuses the engine discovery adapters for HTTPS OpenAI, Anthropic and Gemini accounts", async () => {
  const { reviews } = setup();
  const requests: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = String(input);
    requests.push(url);
    if (url.includes("api.anthropic.com")) return Response.json({ data: [{ id: "claude-test" }] });
    if (url.includes("generativelanguage.googleapis.com"))
      return Response.json({ models: [{ name: "models/gemini-test", displayName: "Gemini test" }] });
    return Response.json({ data: [{ id: "gpt-test" }, { id: "broken route" }, { id: "b".repeat(300) }] });
  });

  const accounts = reviews.accounts();
  expect(accounts.map((entry) => entry.id)).toEqual(["openai-account", "anthropic-account", "gemini-account"]);
  expect(accounts.every((entry) => entry.recipient.startsWith("https://"))).toBe(true);
  expect(await reviews.routes(accounts[0]!, new AbortController().signal, () => {}, "discover")).toEqual(["gpt-test"]);
  expect(await reviews.routes(accounts[1]!, new AbortController().signal, () => {}, "discover")).toEqual([
    "claude-test",
  ]);
  expect(await reviews.routes(accounts[2]!, new AbortController().signal, () => {}, "discover")).toEqual([
    "gemini-test",
  ]);
  expect(requests).toEqual([
    "https://api.openai.com/v1/models",
    "https://api.anthropic.com/v1/models",
    "https://generativelanguage.googleapis.com/v1beta/models?key=gemini-account-secret",
  ]);
});

it("keeps the request single-shot, streams bytes and injects the vault key only into the engine transport", async () => {
  const { reviews } = setup();
  const account = reviews.accounts()[0]!;
  const requests: { url: string; authorization: string | null; body: string }[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    requests.push({ url: String(input), authorization: headers.get("authorization"), body: String(init?.body ?? "") });
    return new Response(
      'data: {"choices":[{"delta":{"content":"safe answer"}}]}\n\ndata: {"choices":[{"finish_reason":"stop","delta":{}}]}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
  });
  let before = 0;
  let bytes = 0;
  const result = await reviews.send!(
    approval(account, "gpt-test"),
    new AbortController().signal,
    () => before++,
    (n) => (bytes += n),
  );
  expect(result.answer).toBe("safe answer");
  expect(before).toBe(1);
  expect(bytes).toBeGreaterThan(0);
  expect(requests).toHaveLength(1);
  expect(requests[0]!.authorization).toBe("Bearer openai-account-secret");
  expect(requests[0]!.body).not.toContain("openai-account-secret");
});

it("pins one DNS resolution per operation and rechecks the vault before and after dispatch", async () => {
  const resolver = vi.fn(publicResolver);
  const { reviews, keys } = setup(resolver);
  const account = reviews.accounts()[0]!;
  const dispatch = vi.fn();
  const reply = { choices: [{ message: { role: "assistant", content: "answer" }, finish_reason: "stop" }] };
  const fetch = vi.fn(async () => Response.json(reply));
  vi.stubGlobal("fetch", fetch);
  const signal = new AbortController().signal;
  const send = () => reviews.send(approval(account, "gpt-test"), signal, dispatch, () => {});
  await Promise.all([
    reviews.routes(account, signal, () => {}, "discover"),
    reviews.routes(account, signal, () => {}, "discover"),
  ]);
  expect(resolver).toHaveBeenCalledTimes(1);
  expect(await send()).toEqual({ answer: "answer" });
  expect(resolver).toHaveBeenCalledTimes(2);
  resolver.mockImplementationOnce(async () => {
    keys.set(account.id, "key-changed-during-dns");
    return publicResolver();
  });
  await expect(send()).rejects.toMatchObject({ code: "scope_changed" });
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledTimes(2);
  fetch.mockImplementationOnce(async () => {
    keys.set(account.id, "key-changed-in-flight");
    return Response.json(reply);
  });
  await expect(send()).rejects.toMatchObject({ code: "scope_changed" });
  expect(dispatch).toHaveBeenCalledTimes(2);
});

it.each([
  ["openai-account", 'data: {"choices":[{"delta":{"content":"partial"},"finish_reason":"stop"}]}\n\n'],
  [
    "anthropic-account",
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"partial"}}\n\n',
  ],
  ["gemini-account", 'data: {"candidates":[{"content":{"parts":[{"text":"partial"}]}}]}\n\n'],
])("does not release a truncated reply from %s", async (id, data) => {
  const { reviews } = setup();
  const account = reviews.accounts().find((item) => item.id === id)!;
  const fetch = vi.fn(async () => new Response(data, { headers: { "content-type": "text/event-stream" } }));
  vi.stubGlobal("fetch", fetch);
  await expect(
    reviews.send(
      approval(account, "test"),
      new AbortController().signal,
      () => {},
      () => {},
    ),
  ).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("rejects a non-loopback HTTP gateway and never retries a 400 compatibility response", async () => {
  const { reviews } = setup();
  expect(reviews.accounts().some((entry) => entry.id === "private-http")).toBe(false);
  const account = reviews.accounts()[0]!;
  let requests = 0;
  vi.stubGlobal("fetch", async () => {
    requests++;
    return new Response("unsupported stream_options", { status: 400, headers: { "content-type": "text/plain" } });
  });
  await expect(
    reviews.send!(
      approval(account, "gpt-test"),
      new AbortController().signal,
      () => {},
      () => {},
    ),
  ).rejects.toThrow();
  expect(requests).toBe(1);
});

it("rejects an HTTPS provider whose DNS points at a private or reserved network", async () => {
  const credentials = [
    credential("enterprise", "openai-compatible", "custom_gateway", "https://gateway.example.test/v1"),
  ];
  const reviews = createEngineReviews(
    {
      get: (id) => credentials.find((entry) => entry.id === id) ?? null,
      list: () => credentials,
      readSecrets: () => ({ secrets: { apiKey: "enterprise-secret" } }),
    },
    undefined,
    { resolveHost: async () => ["10.20.30.40"], fetch: (input, init) => globalThis.fetch(input, init) },
  );
  const account = reviews.accounts()[0]!;
  let requests = 0;
  vi.stubGlobal("fetch", async () => {
    requests++;
    return Response.json({ data: [{ id: "should-not-run" }] });
  });
  await expect(reviews.routes(account, new AbortController().signal, () => {}, "discover")).rejects.toMatchObject({
    code: "permission_denied",
  });
  expect(requests).toBe(0);
});

it.each(["https://[::1]/v1", "https://[2001:db8::1]/v1"])(
  "does not treat a bracketed IPv6 literal %s as a public provider",
  (baseUrl) => {
    const credentials = [credential("ipv6", "openai-compatible", "custom_gateway", baseUrl)];
    const reviews = createEngineReviews({
      get: (id) => credentials.find((entry) => entry.id === id) ?? null,
      list: () => credentials,
      readSecrets: () => ({ secrets: { apiKey: "ipv6-secret" } }),
    });
    expect(reviews.accounts()).toEqual([]);
  },
);

it("allows only explicitly keyless loopback gateways without sending a fake key", async () => {
  const credentials = [
    credential("ollama-local", "ollama", "custom_gateway", "http://127.0.0.1:11434/v1"),
    credential("remote-gateway", "openai-compatible", "custom_gateway", "https://gateway.example.test/v1"),
  ];
  const reviews = createEngineReviews(
    {
      get: (id) => credentials.find((entry) => entry.id === id) ?? null,
      list: () => credentials,
      readSecrets: () => ({ secrets: { apiKey: "local" } }),
    },
    undefined,
    { resolveHost: publicResolver, fetch: (input, init) => globalThis.fetch(input, init) },
  );
  const accounts = reviews.accounts();
  expect(accounts.map((entry) => entry.id)).toEqual(["ollama-local", "remote-gateway"]);
  vi.stubGlobal("fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    expect(new Headers(init?.headers).get("authorization")).toBeNull();
    return Response.json({ data: [{ id: "llama3" }] });
  });
  await expect(reviews.routes(accounts[0]!, new AbortController().signal, () => {}, "discover")).resolves.toEqual([
    "llama3",
  ]);
  await expect(reviews.routes(accounts[1]!, new AbortController().signal, () => {}, "discover")).rejects.toMatchObject({
    code: "permission_denied",
  });
});

it("never promotes a local Agent placeholder to an HTTPS credential after a gateway edit", async () => {
  let account = credential("shared", "openai-compatible", "custom_gateway", "http://127.0.0.1:4100/v1");
  const resolveHost = vi.fn(publicResolver);
  const fetch = vi.fn<typeof globalThis.fetch>();
  const reviews = createEngineReviews(
    {
      list: () => [account],
      get: () => account,
      readSecrets: () => ({ secrets: { apiKey: "local-no-key" } }),
    },
    undefined,
    { resolveHost, fetch },
  );
  const local = reviews.accounts()[0]!;
  reviews.checkAccount(local);
  account = { ...account, baseUrl: "https://gateway.example.test/v1", configRevision: "v2" };
  const remote = reviews.accounts()[0]!;
  const signal = new AbortController().signal;
  const dispatch = vi.fn();
  await expect(reviews.send(approval(local, "echo"), signal, dispatch, vi.fn())).rejects.toMatchObject({
    code: "scope_changed",
  });
  await expect(reviews.routes(remote, signal, vi.fn(), "discover")).rejects.toMatchObject({
    code: "permission_denied",
  });
  await expect(reviews.send(approval(remote, "echo"), signal, dispatch, vi.fn())).rejects.toMatchObject({
    code: "permission_denied",
  });
  expect(resolveHost).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
  expect(dispatch).not.toHaveBeenCalled();
});

it("isolates native ACP model discovery during a managed review on the same gateway", async () => {
  const requests: { path: string; auth: string | undefined; body: string }[] = [];
  let started!: () => void;
  const opened = new Promise<void>((resolve) => {
    started = resolve;
  });
  let finish!: () => void;
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (part) => {
      body += part;
    });
    req.on("end", () => {
      const path = `${req.method} ${req.url}`;
      requests.push({ path, auth: req.headers.authorization, body });
      if (path === "GET /v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "native-route" }] }));
      } else if (path === "POST /v1/chat/completions") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write('data: {"choices":[{"delta":{"content":"approved"}}]}\n\n');
        finish = () => res.end('data: {"choices":[{"finish_reason":"stop","delta":{}}]}\n\ndata: [DONE]\n\n');
      } else res.writeHead(404).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw Error("missing test server address");
    const base = `http://127.0.0.1:${address.port}/v1`;
    const managed = credential("managed", "magpie", "custom_gateway", base);
    const native = { ...managed, id: "native", gatewayAuth: "agent_key" as const };
    const readSecrets = vi.fn((id: string) => ({
      secrets: { apiKey: id === managed.id ? "local-no-key" : "native-key" },
    }));
    const reviews = createEngineReviews({
      list: () => [native, managed],
      get: (id) => (id === native.id ? native : managed),
      readSecrets,
    });
    expect(reviews.accounts().map((entry) => entry.id)).toEqual([managed.id]);
    const before = vi.fn();
    const progress = vi.fn((_bytes: number) => started());
    const signal = AbortSignal.timeout(5000);
    const pending = reviews.send(approval(reviews.accounts()[0]!, "managed-route"), signal, before, progress);
    await Promise.race([
      opened,
      pending.then(() => {
        throw Error("stream ended before discovery");
      }),
    ]);
    const reads = readSecrets.mock.calls.length;
    await expect(verifyLocalMagpieModels(base, "native-key", signal)).resolves.toEqual(["native-route"]);
    expect(readSecrets).toHaveBeenCalledTimes(reads);
    finish();
    await expect(pending).resolves.toMatchObject({ answer: "approved" });
    expect(before).toHaveBeenCalledTimes(1);
    expect(progress.mock.calls).toEqual([[8]]);
    expect(readSecrets.mock.calls.every(([id]) => id === managed.id)).toBe(true);
    expect(requests).toEqual([
      { path: "POST /v1/chat/completions", auth: undefined, body: expect.stringContaining("review this") },
      { path: "GET /v1/models", auth: "Bearer native-key", body: "" },
    ]);
    expect(requests[0]!.body).not.toContain("native-key");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 10000);

it.each([
  {
    id: "anthropic-account",
    model: "claude-test",
    url: "https://api.anthropic.com/v1/messages",
    media: "text/event-stream",
    body: (body: Record<string, unknown>) => expect(body).toMatchObject({ model: "claude-test", stream: true }),
    response:
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":2}}}\n\n' +
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text"}}\n\n' +
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"anthropic answer"}}\n\n' +
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n' +
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":3}}\n\n' +
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  },
  {
    id: "gemini-account",
    model: "gemini-test",
    url: "https://generativelanguage.googleapis.com/v1beta/models/gemini-test:streamGenerateContent?alt=sse&key=gemini-account-secret",
    body: (body: Record<string, unknown>) => expect(body).toHaveProperty("contents"),
    response:
      'data: {"candidates":[{"finishReason":"STOP","content":{"parts":[{"text":"gemini answer"}]}}],"usageMetadata":{"promptTokenCount":4,"candidatesTokenCount":5}}\n\n',
  },
])("uses the engine streaming adapter for $id with one request", async (fixture) => {
  const { reviews } = setup();
  const account = reviews.accounts().find((entry) => entry.id === fixture.id)!;
  const calls: Array<{ url: string; body: Record<string, unknown>; headers: Headers }> = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({
      url: String(input),
      body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      headers: new Headers(init?.headers),
    });
    return new Response(fixture.response, {
      status: 200,
      headers: { "content-type": fixture.media ?? "text/event-stream" },
    });
  });
  let before = 0;
  let bytes = 0;
  const result = await reviews.send!(
    approval(account, fixture.model),
    new AbortController().signal,
    () => before++,
    (n) => (bytes += n),
  );
  expect(result.answer).toBe(`${fixture.id.startsWith("anthropic") ? "anthropic" : "gemini"} answer`);
  expect(before).toBe(1);
  expect(bytes).toBeGreaterThan(0);
  expect(calls).toHaveLength(1);
  expect(calls[0]!.url).toBe(fixture.url);
  fixture.body(calls[0]!.body);
  expect(calls[0]!.body).not.toEqual(expect.objectContaining({ apiKey: expect.anything() }));
});

it.each([
  ["openai-account", 'data: {"choices":[{"delta":{"content":"first"}}]}\n\n'],
  [
    "anthropic-account",
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"first"}}\n\n',
  ],
  ["gemini-account", 'data: {"candidates":[{"content":{"parts":[{"text":"first"}]}}]}\n\n'],
])("stops progress and cancels the open %s stream when its key rotates", async (id, delta) => {
  const { reviews, keys } = setup();
  const account = reviews.accounts().find((entry) => entry.id === id)!;
  const cancel = vi.fn();
  const dispatch = vi.fn();
  const fetch = vi.fn(async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        // Even events already buffered together must not outlive the original key.
        controller.enqueue(new TextEncoder().encode(delta + delta));
      },
      cancel,
    });
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  });
  vi.stubGlobal("fetch", fetch);
  const progress = vi.fn((_bytes: number) => {
    keys.set(account.id, "replacement-secret");
  });
  await expect(
    reviews.send(approval(account, "test"), AbortSignal.timeout(3000), dispatch, progress),
  ).rejects.toMatchObject({
    code: "scope_changed",
  });
  expect(progress.mock.calls).toEqual([[5]]);
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("aborts a streaming provider request without a compatibility retry", async () => {
  const { reviews } = setup();
  const account = reviews.accounts()[0]!;
  const cancel = new AbortController();
  let requests = 0;
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
  vi.stubGlobal("fetch", async () => {
    requests++;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller;
      },
      cancel() {
        streamController = undefined;
      },
    });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  });
  const pending = reviews.send!(
    approval(account, "gpt-test"),
    cancel.signal,
    () => {},
    () => {},
  );
  await vi.waitFor(() => expect(requests).toBe(1));
  cancel.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(requests).toBe(1);
  expect(streamController).toBeUndefined();
});

it("uses the checked loopback connection and rejects redirects", async () => {
  let hits = 0;
  const server = createServer((request, response) => {
    hits++;
    if (request.url === "/v1/models") {
      response.writeHead(302, { location: "http://127.0.0.1/redirected" });
      response.end();
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw Error("missing test server address");
    const credentials = [
      credential("loopback", "openai-compatible", "custom_gateway", `http://127.0.0.1:${address.port}/v1`),
    ];
    const reviews = createEngineReviews({
      get: (id) => credentials.find((entry) => entry.id === id) ?? null,
      list: () => credentials,
      readSecrets: () => ({ secrets: { apiKey: "loopback-secret" } }),
    });
    await expect(
      reviews.routes(reviews.accounts()[0]!, new AbortController().signal, () => {}, "discover"),
    ).resolves.toEqual([]);
    expect(hits).toBe(1);
  } finally {
    await new Promise<void>((resolve, rejectPromise) =>
      server.close((error) => (error ? rejectPromise(error) : resolve())),
    );
  }
});

it("binds plugin accounts to their reviewed installation, HTTPS endpoint and discovered models", async () => {
  const baseUrl = "https://gateway.example.com/v1";
  const saved = credential("custom-account", "openai-compatible", "custom_gateway", baseUrl);
  const binding = { installationId: "provider", installedGeneration: "2", baseUrl, protocol: "openai" };
  const active: PluginInstallation = {
    workspaceId: "test",
    installationId: binding.installationId,
    installedGeneration: 2,
    generation: 3,
    status: "active",
    title: "Example",
    origin: "private",
    actions: ["open"],
    digest: "a".repeat(64),
    provider: { protocol: "openai", baseUrl, models: ["approved", "unavailable"] },
  };
  let installed: PluginInstallation | undefined = active;
  const readSecrets = vi.fn(() => ({ secrets: { apiKey: "synthetic-key" } }));
  const fetch = vi.fn(async (request: RequestInfo | URL, init?: RequestInit) => {
    const url = String(request);
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer synthetic-key");
    if (url === `${baseUrl}/models`) return Response.json({ data: [{ id: "approved" }, { id: "other" }] });
    expect(url).toBe(`${baseUrl}/chat/completions`);
    return new Response(
      'data: {"choices":[{"delta":{"content":"safe answer"}}]}\n\ndata: {"choices":[{"finish_reason":"stop","delta":{}}]}\n\ndata: [DONE]\n\n',
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  const engine = createEngineReviews(
    {
      get: () => saved,
      list: () => [saved],
      readSecrets,
      pluginProviderBinding: () => binding,
    },
    undefined,
    { resolveHost: publicResolver, fetch },
  );
  expect(engine.accounts()).toEqual([]);
  const reviews = engine.forProviders!((id) => (id === active.installationId ? installed : undefined));
  const account = reviews.accounts()[0]!;
  expect(account.recipient).toBe(`${baseUrl}/chat/completions`);
  expect(readSecrets).not.toHaveBeenCalled();
  const signal = new AbortController().signal;
  for (const purpose of ["discover", "verify"] as const) {
    expect(await reviews.routes(account, signal, () => {}, purpose)).toEqual(["approved"]);
  }
  await expect(reviews.send(approval(account, "other"), signal, vi.fn(), vi.fn())).rejects.toThrow();
  await expect(reviews.send(approval(account, "approved"), signal, vi.fn(), vi.fn())).resolves.toMatchObject({
    answer: "safe answer",
  });
  installed = { ...active, generation: 4, digest: "b".repeat(64) };
  expect(reviews.accounts()[0]?.revision).not.toBe(account.revision);
  expect(() => reviews.checkAccount(account)).toThrow();
  for (installed of [
    { ...active, status: "disabled" as const },
    { ...active, installedGeneration: 4 },
    { ...active, provider: { protocol: "openai" as const, baseUrl: "https://new.example.com/v1" } },
    { ...active, provider: { protocol: "anthropic" as const, baseUrl } },
    undefined,
  ]) {
    expect(reviews.accounts()).toEqual([]);
    await expect(reviews.send(approval(account, "approved"), signal, vi.fn(), vi.fn())).rejects.toThrow();
  }
  expect(fetch).toHaveBeenCalledTimes(3);
});
