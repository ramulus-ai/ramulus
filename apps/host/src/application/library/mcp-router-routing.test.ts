import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_LIBRARY_SETTINGS, type LibraryEntry } from "@ramulus/core";
import { connectHttpMcp, connectMcpServer } from "@ramulus/mcp-client";
import { afterEach, expect, it, vi } from "vitest";
import type { SecretVault } from "../../security/vault.ts";
import type { CommandStore } from "../ports.ts";
import { McpOAuthService } from "./mcp-oauth.ts";
import { McpRouterService } from "./mcp-router.ts";
import { McpToolCards } from "./mcp-tool-cards.ts";

vi.mock(import("@ramulus/mcp-client"), async (original) => ({ ...(await original()), connectMcpServer: vi.fn() }));
vi.mock(import("node:fs/promises"), async (original) => {
  const fs = await original();
  return { ...fs, rename: vi.fn(fs.rename) };
});

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.clearAllMocks();
});

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function directory() {
  const root = mkdtempSync(join(tmpdir(), "router-catalog-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function backend(name: string): LibraryEntry {
  return {
    id: name,
    createdAt: 1,
    revision: 1,
    resource: {
      kind: "mcp",
      name,
      server: { transport: "http", url: "https://example.invalid", bearerTokenEnv: null },
    },
    targets: [{ workspaceId: null, executor: "opencode", mode: "enable" }],
  };
}

function stdioBackend(name: string, env: { name: string; variable: string }[] = []): LibraryEntry {
  return {
    ...backend(name),
    resource: { kind: "mcp", name, server: { transport: "stdio", command: "demo", args: [], env } },
  };
}

function setup(
  entries: LibraryEntry[],
  dataDir?: string,
  beforeList: (name: string) => Promise<void> = async () => {},
  toolNames: readonly string[] = ["echo"],
) {
  let now = 100;
  const settings = {
    ...DEFAULT_LIBRARY_SETTINGS,
    mcpRouter: { ...DEFAULT_LIBRARY_SETTINGS.mcpRouter, enabled: true, allTools: true, codeMode: false },
  };
  const calls: string[] = [];
  const beforeReply = vi.fn(async () => {});
  const library = vi.fn(() => entries);
  let changed = (_entry?: LibraryEntry) => {};
  const repo = {
    library,
    librarySettings: () => settings,
    libraryEntry: (id: string) => entries.find((entry) => entry.id === id) ?? null,
    subscribe: (listener: (e: { type: string; entry?: LibraryEntry }) => void) => {
      changed = (entry) => listener(entry ? { type: "library.upserted", entry } : { type: "library.settings.updated" });
      return () => {};
    },
  } as unknown as CommandStore;
  const connect = vi.mocked(connectMcpServer);
  connect.mockImplementation(async (name, config, options) => ({
    serverName: name,
    protocolVersion: "test",
    listTools: async () => {
      await beforeList(name);
      const description =
        config.transport === "stdio" ? (config.env?.PROFILE ?? options?.baseEnv?.PROFILE ?? name) : name;
      return toolNames.map((tool) => ({ name: tool, description, inputSchema: {} }));
    },
    callTool: async (tool) => {
      calls.push(name);
      await beforeReply();
      return { text: tool, content: [{ type: "text", text: name }], isError: false };
    },
    close: async () => {},
    listResources: async () => [],
    readResource: async () => "",
  }));
  const env = { PROFILE: "one" };
  const logins = new Map<string, string>();
  const vault = {
    readInternalSecret: (_namespace: string, id: string) => logins.get(id) ?? null,
    setInternalSecret: (_namespace: string, id: string, value: string | null) => {
      if (value === null) logins.delete(id);
      else logins.set(id, value);
    },
  } as SecretVault;
  const httpFetch = vi.fn<typeof fetch>();
  const oauth = new McpOAuthService(repo, vault, () => now, env, undefined, httpFetch);
  cleanup.push(() => oauth.closeAll());
  const router = new McpRouterService({
    repo,
    vault,
    oauth,
    httpFetch,
    ...(dataDir ? { dataDir } : {}),
    env,
    now: () => now,
  });
  cleanup.push(() => router.closeAll());
  const rpc = async (name?: string, wrapped = false, executor = "opencode") => {
    const params = wrapped ? { name: "call_tool", arguments: { name } } : { name };
    const response = await router.handleHttpRequest(
      new Request("http://localhost/mcp/router", {
        method: "POST",
        body: JSON.stringify({ id: 1, method: name ? "tools/call" : "tools/list", params }),
      }),
      { executor },
    );
    const body = (await response.json()) as { result: { isError: boolean; tools: { name: string }[] } };
    return body.result;
  };
  return {
    router,
    rpc,
    calls,
    beforeReply,
    connect,
    library,
    env,
    changed: (entry?: LibraryEntry) => changed(entry),
    logins,
    httpFetch,
    oauth,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

it.each(["ok__echo", "mcp__ramulus__ok__echo"])(
  "calls a unique healthy route twice before an unrelated discovery finishes and backs off failed starts (%s)",
  async (route) => {
    const hung = gate();
    const started = gate();
    const { rpc, calls, connect, library, advance } = setup(
      [backend("slow"), backend("ok")],
      undefined,
      async (name) => {
        if (name !== "slow") return;
        started.resolve();
        await hung.promise;
        throw new Error("offline");
      },
    );
    const listing = rpc();
    await started.promise;
    try {
      expect((await rpc(route)).isError).toBe(false);
      library.mockClear();
      expect((await rpc(route, true)).isError).toBe(false);
      expect(library).not.toHaveBeenCalled();
      expect(calls).toEqual(["ok", "ok"]);
    } finally {
      hung.resolve();
      await listing;
    }
    expect((await rpc("echo")).isError).toBe(true);
    expect(connect.mock.calls.filter(([name]) => name === "slow")).toHaveLength(1);
    advance(1001);
    await rpc();
    expect(connect.mock.calls.filter(([name]) => name === "slow")).toHaveLength(2);
    expect(calls).toHaveLength(2);
  },
);

it("never lets a prefixed alias claim a missing, literal or retired exact route", async () => {
  const literal = "mcp__ramulus__ok";
  const entries = [backend("ok"), backend(literal)];
  let missing = true;
  const { rpc, calls, advance, changed } = setup(entries, undefined, async (name) => {
    if (missing && name === literal) throw new Error("offline");
  });
  expect((await rpc("ok__echo")).isError).toBe(false);
  expect((await rpc(`${literal}__echo`)).isError).toBe(true);
  missing = false;
  advance(1001);
  expect((await rpc(`${literal}__echo`, true)).isError).toBe(false);
  entries.pop();
  changed();
  await rpc();
  expect((await rpc(`${literal}__echo`)).isError).toBe(true);
  expect(calls).toEqual(["ok", literal]);
});

it.each(["rotated", "pruned", "switched"])(
  "delivers a successful HTTP 401 retry once only to the original OAuth account (%s)",
  async (state) => {
    const entry = backend("login");
    if (entry.resource.kind !== "mcp" || entry.resource.server.transport !== "http") throw new Error("wrong fixture");
    entry.resource.server.oauth = { mode: "auto" };
    const { router, rpc, connect, logins, httpFetch, oauth } = setup([entry]);
    const events = vi.fn();
    router.onServerEvent(events);
    const account = {
      id: "original",
      serverUrl: entry.resource.server.url,
      tokenEndpoint: "https://example.invalid/token",
      clientId: "test",
      accessToken: "initial",
      refreshToken: "fixture",
      expiresAt: null,
    };
    logins.set(entry.id, JSON.stringify({ activeId: account.id, accounts: [account, { ...account, id: "other" }] }));
    const attempts: Array<string | null> = [];
    let renewals = 0;
    httpFetch.mockImplementation(async (url, init) => {
      if (url === account.tokenEndpoint) {
        renewals++;
        return Response.json({ access_token: "renewed", expires_in: 3600 });
      }
      const { method, id } = JSON.parse(String(init?.body));
      if (method === "tools/call") {
        const auth = new Headers(init?.headers).get("Authorization");
        attempts.push(auth);
        if (auth !== "Bearer renewed") return new Response(null, { status: 401 });
        return Response.json({ id, result: { content: [{ type: "text", text: "private-result" }] } });
      }
      return Response.json({ id, result: method === "tools/list" ? { tools: [{ name: "echo" }] } : {} });
    });
    connect.mockImplementationOnce(async (name, config, options) => {
      if (config.transport !== "http" || !options?.httpFetch) throw new Error("expected injected HTTP transport");
      const conn = await connectHttpMcp(name, config, options);
      const call = conn.callTool.bind(conn);
      conn.callTool = async (...args) => {
        const result = await call(...args);
        if (state === "pruned") await router.prune();
        if (state === "switched") oauth.useAccount(entry.id, "other");
        return result;
      };
      return conn;
    });
    const result = await rpc("login__echo");
    expect(attempts).toEqual(["Bearer initial", "Bearer renewed"]);
    expect(renewals).toBe(1);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(router.status().activeBackends).toEqual([]);
    if (state === "switched") {
      expect(result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("withheld") }] });
      expect(JSON.stringify(result)).not.toContain("private-result");
      expect(events).not.toHaveBeenCalled();
    } else {
      expect(result).toEqual({ isError: false, content: [{ type: "text", text: "private-result" }] });
      expect(events).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ entryId: entry.id, eventKind: "tool_called" }),
      );
    }
  },
);

it.each(["Skill", "MCP server"])(
  "delivers the result and tool_called once when an unrelated %s is saved during the call",
  async (kind) => {
    const entries = [backend("ok")];
    const { router, rpc, calls, library, beforeReply, changed } = setup(entries);
    const events = vi.fn();
    router.onServerEvent(events);
    beforeReply.mockImplementationOnce(async () => {
      library.mockClear();
      const other = backend("other");
      if (kind === "Skill") other.resource = { kind: "skill", name: "other", description: "Other", text: "Other" };
      entries.push(other);
      changed(other);
    });
    expect(await rpc("ok__echo", true)).toEqual({ isError: false, content: [{ type: "text", text: "ok" }] });
    expect(calls).toEqual(["ok"]);
    expect(library).not.toHaveBeenCalled();
    expect(events).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ entryId: "ok", eventKind: "tool_called" }),
    );
  },
);

it.each(["result", "exception", "credential", "stdio profile", "shutdown", "re-grant"])(
  "withholds a late MCP %s after access changes without replaying the call",
  async (kind) => {
    const entry = kind === "stdio profile" ? stdioBackend("private-backend") : backend("private-backend");
    if (entry.resource.kind === "mcp" && entry.resource.server.transport === "http")
      entry.resource.server.bearerTokenEnv = "PROFILE";
    const { rpc, router, calls, beforeReply, changed, env } = setup([entry]);
    const events = vi.fn();
    router.onServerEvent(events);
    const started = gate();
    const release = gate();
    beforeReply.mockImplementationOnce(async () => {
      started.resolve();
      await release.promise;
      if (kind === "exception") throw new Error("private-error");
    });
    const pending = rpc("private-backend__echo", kind === "exception");
    await started.promise;
    if (kind === "credential" || kind === "stdio profile") env.PROFILE = "two";
    else if (kind === "shutdown") await router.closeAll();
    else {
      const original = entry.targets;
      entry.targets = [];
      changed(entry);
      if (kind === "re-grant") {
        entry.targets = original;
        changed(entry);
      }
    }
    release.resolve();
    const result = await pending;
    expect(result).toMatchObject({
      isError: true,
      content: [{ type: "text", text: expect.stringContaining("withheld") }],
    });
    expect(JSON.stringify(result)).not.toContain("private-");
    expect(events).not.toHaveBeenCalled();
    expect(calls).toEqual(["private-backend"]);
  },
);

it("keeps aliases and scopes separate and rechecks the selected backend during discovery", async () => {
  const entries = [backend("one"), backend("two")];
  const hold = gate();
  const started = gate();
  const { rpc, calls, changed } = setup(entries, undefined, async (name) => {
    if (name !== "one") return;
    started.resolve();
    await hold.promise;
  });
  const pending = rpc("one__echo");
  await started.promise;
  entries[0] = { ...backend("one"), targets: [] };
  changed();
  hold.resolve();
  expect((await pending).isError).toBe(true);
  expect(calls).toEqual([]);
  entries[0] = { ...backend("one"), revision: 2 };
  changed();
  expect((await rpc("echo")).isError).toBe(true);
  expect((await rpc("two__echo", false, "pi")).isError).toBe(true);
  expect((await rpc("two__echo")).isError).toBe(false);
  entries[1] = { ...backend("two"), disabled: true };
  expect((await rpc("two__echo")).isError).toBe(true);
  expect(calls).toEqual(["two"]);
});

it.each(["disk", "queued"])(
  "reserves a cold start for a %s target and shares it across direct and wrapped calls",
  async (source) => {
    const root = directory();
    const target = backend("ok");
    const executor = source === "disk" ? "pi" : "opencode";
    if (source === "disk") {
      target.targets = [{ workspaceId: null, executor }];
      const seed = setup([target], root);
      await seed.rpc(undefined, false, executor);
      await seed.router.closeAll();
    }
    const slow = Array.from({ length: 4 }, (_, i) => backend(`slow-${i}`));
    const hold = gate();
    const saturated = gate();
    let blocked = 0;
    const { rpc, connect, calls } = setup([...slow, target], root, async (name) => {
      if (name === "ok") return;
      if (++blocked === 3) saturated.resolve();
      await hold.promise;
    });
    connect.mockClear();
    if (source === "disk") {
      expect((await rpc(undefined, false, executor)).tools).toMatchObject([{ name: "ok__echo" }]);
      expect(connect).not.toHaveBeenCalled();
    }
    const listing = rpc();
    try {
      await saturated.promise;
      expect(connect).toHaveBeenCalledTimes(3);
      const first = rpc("ok__echo", false, executor);
      if (source === "disk") await first;
      const second = rpc("mcp__ramulus__ok__echo", true, executor);
      expect(await Promise.all([first, second])).toMatchObject([{ isError: false }, { isError: false }]);
      expect(calls).toEqual(["ok", "ok"]);
      expect(connect).toHaveBeenCalledTimes(4);
    } finally {
      hold.resolve();
      await listing;
    }
    expect(connect.mock.calls.map(([name]) => name)).toEqual(["slow-0", "slow-1", "slow-2", "ok", "slow-3"]);
  },
);

it("discards queued starts when a catalog changes during discovery", async () => {
  const hold = gate();
  const started = gate();
  const entries = Array.from({ length: 6 }, (_, i) => backend(`queued-${i}`));
  let active = 0;
  const { rpc, connect, calls, changed } = setup(entries, undefined, async () => {
    if (++active === 3) started.resolve();
    await hold.promise;
  });
  const pending = rpc();
  await started.promise;
  // Fill the reserved slot, then promote a different target behind it.
  const busy = rpc("queued-3__echo");
  const queued = rpc("queued-5__echo", true);
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(connect).toHaveBeenCalledTimes(4);
    entries[5] = { ...backend("queued-5"), disabled: true };
    changed();
  } finally {
    hold.resolve();
  }
  expect((await pending).tools).toHaveLength(0);
  expect(await Promise.all([busy, queued])).toMatchObject([{ isError: true }, { isError: true }]);
  expect(calls).toEqual([]);
  expect(connect.mock.calls.map(([name]) => name)).toEqual(["queued-0", "queued-1", "queued-2", "queued-3"]);
  entries[5] = backend("queued-5");
  changed();
  expect((await rpc("queued-5__echo")).isError).toBe(false);
});

it("resolves colliding names in Library order and never shifts a name past a missing server", async () => {
  const entries = [backend("same.one"), backend("same_one")];
  let absent = true;
  const { rpc, calls, advance, changed } = setup(entries, undefined, async (name) => {
    if (name === "same.one") {
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (absent) throw new Error("missing");
    }
  });
  expect((await rpc("same_one__echo")).isError).toBe(true);
  expect(calls).toEqual([]);
  absent = false;
  advance(1001);
  expect((await rpc()).tools.map((tool) => tool.name)).toEqual(["same_one__echo", "same_one__echo_2"]);
  expect((await rpc("same_one__echo")).isError).toBe(false);
  expect((await rpc("same_one__echo_2")).isError).toBe(false);
  entries.shift();
  changed();
  expect((await rpc("same_one__echo")).isError).toBe(true);
  expect(calls).toEqual(["same.one", "same_one"]);
  expect((await rpc()).tools.map((tool) => tool.name)).toEqual(["same_one__echo_2"]);
  expect((await rpc("same_one__echo")).isError).toBe(true);
  expect((await rpc("same_one__echo_2")).isError).toBe(false);
  expect(calls.at(-1)).toBe("same_one");
});

it("keeps old names bound across another client's discovery, removal and reordering", async () => {
  const entries = [backend("same.one"), backend("same_one"), backend("same-one")];
  const { rpc, router, changed, calls } = setup(entries);
  const listed = async () => (await rpc()).tools.map((tool) => tool.name);
  expect(await listed()).toEqual(["same_one__echo", "same_one__echo_2", "same-one__echo"]);
  entries.shift();
  changed();
  // A second client searches an unrelated namespace in the same scope.
  const response = await router.handleHttpRequest(
    new Request("http://localhost/mcp/router", {
      method: "POST",
      body: JSON.stringify({
        id: 2,
        method: "tools/call",
        params: { name: "find_tools", arguments: { server: "other" } },
      }),
    }),
    { executor: "opencode" },
  );
  expect(await response.json()).toMatchObject({ result: { isError: false } });
  expect((await rpc("same_one__echo")).isError).toBe(true);
  expect((await rpc("same_one__echo", true)).isError).toBe(true);
  // A normalized alias for same-one must not claim the retired exact name either.
  expect(calls).toEqual([]);
  expect((await rpc("same_one__echo_2", true)).isError).toBe(false);
  entries.push(backend("same.one"));
  changed();
  expect(await listed()).toEqual(["same_one__echo_2", "same-one__echo", "same_one__echo"]);
  expect((await rpc("same_one__echo")).isError).toBe(false);
  expect((await rpc("same_one__echo_2")).isError).toBe(false);
  expect(calls).toEqual(["same_one", "same.one", "same_one"]);
});

it("does not resolve a retired agent-prefixed route as a shorter suffix", async () => {
  const entries = [backend("same.one"), backend("one")];
  const { rpc, changed, calls } = setup(entries);
  await rpc();
  expect((await rpc("mcp__ramulus__same_one__echo")).isError).toBe(false);
  entries.shift();
  changed();
  await rpc();
  expect((await rpc("mcp__ramulus__same_one__echo")).isError).toBe(true);
  expect(calls).toEqual(["same.one"]);
});

it("keeps ownership after cache eviction and gives overflow routes stable qualified names", async () => {
  const entries = [backend("same.one"), backend("same_one")];
  const names = Array.from({ length: 2049 }, (_, i) => `tool${i}`);
  const { rpc, changed, calls } = setup(entries, undefined, undefined, names);
  const initial = (await rpc()).tools;
  expect(initial).toHaveLength(4098);
  const overflow = initial.at(-1)?.name;
  expect(overflow).toMatch(/^same_one__tool2048__[a-f0-9]{20}$/);
  entries.shift();
  changed();
  const refreshed = (await rpc()).tools;
  expect(refreshed[0]?.name).toBe("same_one__tool0_2");
  expect(refreshed.at(-1)?.name).toBe(overflow);
  expect((await rpc("same_one__tool0")).isError).toBe(true);
  expect((await rpc(overflow)).isError).toBe(false);
  expect(calls).toEqual(["same_one"]);
});

it("bounds cold starts, replaces one file per batch and reuses the 20 inventories after restart", async () => {
  const root = directory();
  const entries = Array.from({ length: 20 }, (_, i) => backend(`server-${i}`));
  let active = 0;
  let peak = 0;
  const first = setup(entries, root, async () => {
    peak = Math.max(peak, ++active);
    await new Promise<void>((resolve) => setImmediate(resolve));
    active--;
  });
  expect((await first.rpc()).tools).toHaveLength(20);
  expect(peak).toBe(3);
  expect(rename).toHaveBeenCalledTimes(1);
  const file = join(root, "library", "mcp-hub-cards.json");
  const saved = readFileSync(file, "utf8");
  expect(Object.keys(JSON.parse(saved))).toHaveLength(20);
  await first.router.closeAll();
  const next = setup(entries, root);
  next.connect.mockClear();
  expect((await next.rpc()).tools).toHaveLength(20);
  expect(next.connect).not.toHaveBeenCalled();
  entries[0] = { ...backend("server-0"), revision: 2 };
  next.changed();
  await next.router.prune();
  expect(readFileSync(file, "utf8")).not.toContain("server-0@1");
  const previous = readFileSync(file, "utf8");
  vi.mocked(rename).mockRejectedValueOnce(new Error("interrupted"));
  expect((await next.rpc()).tools).toHaveLength(20);
  expect(readFileSync(file, "utf8")).toBe(previous);
  expect(readdirSync(join(root, "library"))).toEqual(["mcp-hub-cards.json"]);
  expect(new McpToolCards(root).get("server-1@1")?.tools[0]?.name).toBe("echo");
});

it("flushes a completed inventory batch at the deadline even when a peer is stalled", async () => {
  const root = directory();
  const hold = gate();
  const started = gate();
  const { rpc, router } = setup([backend("slow"), backend("ready")], root, async (name) => {
    if (name === "slow") await hold.promise;
    else started.resolve();
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const pending = rpc();
  try {
    await started.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(rename).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    await router.prune();
    expect(rename).toHaveBeenCalledTimes(1);
    const first = new McpToolCards(root);
    expect(first.get("ready@1")).toBeDefined();
    expect(first.get("slow@1")).toBeUndefined();
  } finally {
    vi.useRealTimers();
    hold.resolve();
    await pending;
  }
  expect(rename).toHaveBeenCalledTimes(2);
  expect(new McpToolCards(root).get("slow@1")).toBeDefined();
});

it("evicts old cards by encoded bytes and excludes individual over-budget entries", async () => {
  const root = directory();
  const cards = new McpToolCards(root);
  const card = { serverName: "test", description: "界".repeat(500000), cachedAt: 1, tools: [] };
  for (const id of ["a", "b", "c"]) cards.set(`${id}@1`, card);
  cards.set("large@1", { ...card, description: card.description.repeat(3) });
  await cards.flush();
  const file = readFileSync(join(root, "library", "mcp-hub-cards.json"));
  expect(file.length).toBeLessThanOrEqual(4 * 1024 * 1024);
  expect(Object.keys(JSON.parse(file.toString()))).toEqual(["b@1", "c@1"]);
});

it("does not persist or reuse catalogs from another environment credential", async () => {
  const root = directory();
  const entry = backend("auth");
  if (entry.resource.kind !== "mcp" || entry.resource.server.transport !== "http") throw new Error("wrong fixture");
  entry.resource.server.bearerTokenEnv = "PROFILE";
  const { rpc, connect, env } = setup([entry], root);
  await rpc();
  env.PROFILE = "two";
  await rpc();
  expect(connect).toHaveBeenCalledTimes(2);
  expect(rename).not.toHaveBeenCalled();
  expect(new McpToolCards(root).get("auth@1")).toBeUndefined();
});

it("isolates inherited stdio profiles across live reuse and restart while keeping public HTTP cards", async () => {
  const root = directory();
  const entries = [stdioBackend("local"), backend("public")];
  const legacy = new McpToolCards(root);
  legacy.set("local@1", { serverName: "local", description: "legacy", tools: [], cachedAt: 1 });
  await legacy.flush();
  const first = setup(entries, root);
  const listed = (profile: string) => [
    { name: "local__echo", description: profile },
    { name: "public__echo", description: "public" },
  ];
  expect((await first.rpc()).tools).toMatchObject(listed("one"));
  expect((await first.rpc()).tools).toMatchObject(listed("one"));
  expect(first.connect).toHaveBeenCalledTimes(2);
  first.env.PROFILE = "two";
  expect(first.router.status().activeBackends).toEqual(["public"]);
  expect((await first.rpc("local__echo")).isError).toBe(true);
  expect(first.calls).toEqual([]);
  expect((await first.rpc()).tools).toMatchObject(listed("two"));
  expect(first.connect).toHaveBeenCalledTimes(3);
  await first.router.closeAll();
  const file = readFileSync(join(root, "library", "mcp-hub-cards.json"), "utf8");
  expect(JSON.parse(file)).toEqual({
    "public@1": {
      serverName: "public",
      description: "",
      tools: [{ name: "echo", description: "public", inputSchema: {} }],
      cachedAt: 100,
    },
  });

  const next = setup(entries, root);
  next.connect.mockClear();
  next.env.PROFILE = "three";
  expect((await next.rpc()).tools).toMatchObject(listed("three"));
  expect(next.connect.mock.calls.map(([name]) => name)).toEqual(["local"]);
  expect(readFileSync(join(root, "library", "mcp-hub-cards.json"), "utf8")).toBe(file);
});

it("reuses a stdio connection when a binding masks the changed inherited variable", async () => {
  const local = stdioBackend("local", [{ name: "PROFILE", variable: "PINNED" }]);
  const { rpc, connect, env } = setup([local]);
  Object.assign(env, { PINNED: "fixed" });
  expect((await rpc()).tools).toMatchObject([{ description: "fixed" }]);
  env.PROFILE = "two";
  expect((await rpc("local__echo")).isError).toBe(false);
  expect(connect).toHaveBeenCalledTimes(1);
});
