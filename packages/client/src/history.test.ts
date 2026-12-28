import {
  type Agent,
  type CachedHostTree,
  type ConversationSearchResponse,
  type HistoryExportResult,
  type HistoryFacets,
  type HistoryIndexStatus,
  type HistoryIndexStreamEvent,
  type HistoryReindexResponse,
  type HistorySearchResponse,
  type HistorySessionSummary,
  type HistorySessionsResponse,
  HostAccessRoutes,
  type HostEvent,
  hostProofPayload,
  type Item,
  type Receipt,
  type RemoteHostBinding,
  type Snapshot,
  type Turn,
} from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHostClient, HostRequestError } from "./host-client.ts";
import { createHostDirectoryStore } from "./host-directory.ts";
import { createClientCacheStorage } from "./local-cache.ts";
import { createHostStore, type HostState, type HostStore } from "./store.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function makeAgent(id: string, overrides: Partial<Agent> = {}): Agent {
  return {
    id,
    workspaceId: "w1",
    title: `Agent ${id}`,
    executor: "codex",
    model: "gpt-5",
    effort: null,
    permissionMode: "auto",
    parentId: null,
    forkOf: null,
    state: "done",
    attention: null,
    unread: false,
    archived: false,
    archivedAt: null,
    pinned: false,
    nativeRef: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_010_000,
    ...overrides,
  };
}

function makeTurn(agentId: string, index: number, status: Turn["status"] = "completed"): Turn {
  return {
    id: `t-${agentId}-${index}`,
    agentId,
    index,
    status,
    startedAt: 1_700_000_000_000 + index * 1000,
    endedAt: status === "running" ? null : 1_700_000_000_500 + index * 1000,
    message: null,
  };
}

function makeUserItem(agentId: string, turnIndex: number, text: string): Item {
  return {
    id: `i-u-${agentId}-${turnIndex}`,
    agentId,
    turnId: `t-${agentId}-${turnIndex}`,
    order: 0,
    createdAt: 1_700_000_000_000 + turnIndex * 1000,
    kind: "user_message",
    text,
    mentions: [],
  };
}

function makeAssistantItem(agentId: string, turnIndex: number, text: string): Item {
  return {
    id: `i-a-${agentId}-${turnIndex}`,
    agentId,
    turnId: `t-${agentId}-${turnIndex}`,
    order: 1,
    createdAt: 1_700_000_000_500 + turnIndex * 1000,
    kind: "agent_message",
    text,
    streaming: false,
  };
}

function makeFacets(overrides: Partial<HistoryFacets> = {}): HistoryFacets {
  return {
    total: 1,
    byTime: { all: 1, day: 1, yesterday: 0, week: 1, month: 1, older: 0 },
    byLifecycle: { active: 1, archived: 0 },
    byProject: [{ id: "p1", label: "Ramulus", count: 1 }],
    byWorkspace: [{ id: "w1", label: "main", count: 1 }],
    byExecutor: [{ id: "codex", label: "codex", count: 1 }],
    byHost: [{ id: "h-local", label: "Local", count: 1 }],
    ...overrides,
  };
}

function makeSessionSummary(overrides: Partial<HistorySessionSummary> = {}): HistorySessionSummary {
  return {
    key: "ramulus:a1",
    origin: "ramulus",
    hostId: "h-local",
    hostName: "Local",
    projectId: "p1",
    projectName: "Ramulus",
    workspaceId: "w1",
    workspaceName: "main",
    workspacePath: "/work/ramulus",
    branch: "main",
    repoKey: "0123456789abcdef",
    agentId: "a1",
    nativeRef: null,
    title: "Fix SQLite lock timeout",
    preview: "Investigating busy_timeout behavior",
    executor: "codex",
    model: "gpt-5",
    state: "done",
    attention: null,
    archived: false,
    archivedAt: null,
    pinned: false,
    parentId: null,
    forkOf: null,
    forkMode: null,
    scheduleId: null,
    coordinationId: null,
    profile: null,
    turnCount: 6,
    inputTokens: 1200,
    outputTokens: 800,
    costUsd: 0.04,
    modifiedFiles: ["apps/host/src/storage/db.ts"],
    flags: ["diff", "tool"],
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_100_000,
    ...overrides,
  };
}

function makeEventStream() {
  const opened = deferred<void>();
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  const write = (text: string) => controller?.enqueue(new TextEncoder().encode(text));
  return {
    opened: opened.promise,
    response() {
      opened.resolve();
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    },
    write,
    sendEvent(event: string, data: unknown) {
      write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    },
    end: () => controller?.close(),
  };
}

function waitFor(store: HostStore, predicate: (s: HostState) => boolean): Promise<void> {
  if (predicate(store.getState())) return Promise.resolve();
  return new Promise((resolve) => {
    const off = store.subscribe(() => {
      if (!predicate(store.getState())) return;
      off();
      resolve();
    });
  });
}

async function makeSignedRemoteHost(hostId: string, name: string) {
  const keys = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]);
  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", keys.publicKey));
  const b64u = (bytes: Uint8Array) =>
    btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
  const publicKey = b64u(spki);
  const dataEpoch = `epoch-${hostId}`;
  const grantId = `grant-${hostId}`;
  const binding: RemoteHostBinding = {
    hostId,
    dataEpoch,
    publicKey,
    name,
    grant: {
      id: grantId,
      name: "Desktop",
      expiresAt: Date.now() + 3_600_000,
      revokedAt: null,
      devicePublicKey: publicKey,
      scope: "all_workspaces",
      workspaceIds: [],
      capabilities: ["read", "operate"],
      paths: ["lan"],
    },
    routes: [{ kind: "lan", origin: `https://${hostId}.invalid` }],
    mode: "auto",
    token: "T".repeat(43),
  };

  async function proofResponse(url: URL) {
    const nonce = url.searchParams.get("nonce") ?? "";
    const payload = {
      hostId,
      dataEpoch,
      instanceId: `inst-${hostId}`,
      publicKey,
      nonce,
      sessionOk: true,
    };
    const sig = new Uint8Array(await crypto.subtle.sign("Ed25519", keys.privateKey, hostProofPayload(payload, nonce)));
    return Response.json({ ...payload, signature: b64u(sig) });
  }

  return { binding, proofResponse };
}

describe("HostClient history & conversation search APIs", () => {
  it("serializes HistorySessionsQuery and HistorySearchQuery (both call forms), validates responses, and forwards AbortSignal", async () => {
    const seenUrls: string[] = [];
    const seenSignals: (AbortSignal | null | undefined)[] = [];
    const summary = makeSessionSummary();
    const sessionsPayload: HistorySessionsResponse = {
      items: [summary],
      nextCursor: "cur-1",
      facets: makeFacets(),
      hostStates: [{ hostId: "h-local", hostName: "Local", status: "online" }],
    };
    const searchPayload: HistorySearchResponse = {
      query: "sqlite lock",
      normalizedQuery: "sqlite lock",
      hits: [
        {
          session: summary,
          score: 9.5,
          matchCount: 2,
          matchedFields: ["title", "assistant"],
          snippets: [
            {
              turnId: "t-a1-2",
              turnIndex: 2,
              itemId: "i-a-a1-2",
              field: "assistant",
              text: "Resolved sqlite lock timeout",
              highlights: [
                [9, 15],
                [16, 20],
              ],
              contextLabel: null,
              timestamp: 1_700_000_050_000,
            },
          ],
        },
      ],
      nextCursor: null,
      totalHits: 1,
      truncated: false,
      facets: makeFacets(),
      hostStates: [{ hostId: "h-local", hostName: "Local", status: "online" }],
    };

    const client = createHostClient({
      baseUrl: "http://host",
      fetch: async (input, init) => {
        const url = String(input);
        seenUrls.push(url);
        seenSignals.push(init?.signal);
        if (url.includes("/api/history/sessions")) return Response.json(sessionsPayload);
        if (url.includes("/api/history/search")) return Response.json(searchPayload);
        return new Response(null, { status: 404 });
      },
    });

    const ac = new AbortController();
    const res = await client.history!.sessions({
      bucket: "week",
      after: 1000,
      before: 2000,
      projectId: "p1",
      workspaceId: "w1",
      branch: "main",
      executor: "codex",
      lifecycle: "archived",
      state: "done",
      has: ["diff", "tool"],
      sort: "turns",
      limit: 25,
      cursor: "prev-cur",
      tzOffsetMin: -480,
      signal: ac.signal,
    });
    expect(res.items).toHaveLength(1);
    expect(res.nextCursor).toBe("cur-1");
    expect(seenSignals[0]).toBeTruthy();

    const sUrl = new URL(seenUrls[0]!);
    expect(sUrl.pathname).toBe("/api/history/sessions");
    expect(sUrl.searchParams.get("bucket")).toBe("week");
    expect(sUrl.searchParams.get("after")).toBe("1000");
    expect(sUrl.searchParams.get("before")).toBe("2000");
    expect(sUrl.searchParams.get("projectId")).toBe("p1");
    expect(sUrl.searchParams.get("workspaceId")).toBe("w1");
    expect(sUrl.searchParams.get("branch")).toBe("main");
    expect(sUrl.searchParams.get("executor")).toBe("codex");
    expect(sUrl.searchParams.get("lifecycle")).toBe("archived");
    expect(sUrl.searchParams.get("state")).toBe("done");
    expect(sUrl.searchParams.get("has")).toBe("diff,tool");
    expect(sUrl.searchParams.get("sort")).toBe("turns");
    expect(sUrl.searchParams.get("limit")).toBe("25");
    expect(sUrl.searchParams.get("cursor")).toBe("prev-cur");
    expect(sUrl.searchParams.get("tzOffsetMin")).toBe("-480");

    // String + opts signature
    const s1 = await client.history!.search("sqlite lock", {
      limit: 6,
      includeReasoning: true,
      includeToolOutput: false,
    });
    expect(s1.hits[0]?.snippets[0]?.highlights).toEqual([
      [9, 15],
      [16, 20],
    ]);
    const q1 = new URL(seenUrls[1]!);
    expect(q1.pathname).toBe("/api/history/search");
    expect(q1.searchParams.get("q")).toBe("sqlite lock");
    expect(q1.searchParams.get("limit")).toBe("6");
    expect(q1.searchParams.get("includeReasoning")).toBe("1");
    expect(q1.searchParams.get("includeToolOutput")).toBe("0");

    // Object signature
    const s2 = await client.history!.search({ q: "sqlite lock", branch: "feat/perf", sort: "relevance" });
    expect(s2.totalHits).toBe(1);
    const q2 = new URL(seenUrls[2]!);
    expect(q2.searchParams.get("q")).toBe("sqlite lock");
    expect(q2.searchParams.get("branch")).toBe("feat/perf");
    expect(q2.searchParams.get("sort")).toBe("relevance");
  });

  it("supports exportSession (JSON and raw stream), status, reindex, and workspace listNativeSessions options", async () => {
    const requests: Array<{ method: string; url: string; body: string | null }> = [];
    const status: HistoryIndexStatus = {
      ramulusIndexedDocs: 120,
      ramulusIndexedAgents: 14,
      reindexing: false,
      lastReindexAt: null,
      lastError: null,
    };
    let exportCalls = 0;

    const client = createHostClient({
      baseUrl: "http://host",
      fetch: async (input, init) => {
        const url = String(input);
        requests.push({ method: init?.method ?? "GET", url, body: init?.body ? String(init.body) : null });
        if (url.includes("/api/history/export")) {
          exportCalls++;
          if (exportCalls === 1) {
            const payload: HistoryExportResult = {
              filename: "session.md",
              mime: "text/markdown; charset=utf-8",
              content: "# Exported",
            };
            return Response.json(payload);
          }
          return new Response("# Raw Stream Export", {
            headers: {
              "content-type": "text/markdown; charset=utf-8",
              "content-disposition": 'attachment; filename="raw.md"',
            },
          });
        }
        if (url.includes("/api/history/status")) return Response.json(status);
        if (url.includes("/api/history/reindex")) return Response.json({ started: true, status });
        if (url.includes("/api/workspaces/w1/native-sessions")) {
          return Response.json([
            {
              executor: "codex",
              nativeId: "ns-1",
              title: "CLI Session",
              cwd: "/work/ramulus",
              updatedAt: 1_700_000_000_000,
              turnCount: 3,
              preview: "Checked rollout",
            },
          ]);
        }
        return new Response(null, { status: 404 });
      },
    });

    const expJson = await client.history!.exportSession({
      key: "ramulus:a1",
      format: "markdown",
      includeTools: true,
      includeReasoning: false,
    });
    expect(expJson).toEqual({ filename: "session.md", mime: "text/markdown; charset=utf-8", content: "# Exported" });
    const expRaw = await client.history!.exportSession({ key: "ramulus:a1", format: "markdown" });
    expect(expRaw).toEqual({
      filename: "raw.md",
      mime: "text/markdown; charset=utf-8",
      content: "# Raw Stream Export",
    });

    expect(await client.history!.status()).toEqual(status);

    const reindexed = await client.history!.reindex({ target: "ramulus" });
    expect(reindexed.started).toBe(true);
    expect(JSON.parse(requests[3]!.body!)).toEqual({ target: "ramulus" });

    const nativeList = await client.listNativeSessions!("w1", {
      executor: "codex",
      scope: "all",
      unimported: true,
      refresh: true,
      limit: 50,
    });
    expect(nativeList).toHaveLength(1);
    const nsUrl = new URL(requests[4]!.url);
    expect(nsUrl.searchParams.get("executor")).toBe("codex");
    expect(nsUrl.searchParams.get("scope")).toBe("all");
    expect(nsUrl.searchParams.get("unimported")).toBe("1");
    expect(nsUrl.searchParams.get("refresh")).toBe("1");
    expect(nsUrl.searchParams.get("limit")).toBe("50");
  });

  it("carries conversation search anchors and preserves totals without assuming an older Host supports paging", async () => {
    const queries: URLSearchParams[] = [];
    const anchor = "i& +/中文";
    const hit: ConversationSearchResponse["hits"][number] = {
      itemId: "later",
      turnId: "t",
      turnIndex: 3,
      kind: "note",
      field: "note",
      matchCountInItem: 2,
      snippet: "echo echo",
      highlights: [
        [0, 4],
        [5, 9],
      ],
      timestamp: 1,
    };
    const response = {
      agentId: "a1",
      query: "echo",
      hits: [hit],
      totalItems: 402,
      totalOccurrences: 804,
      truncated: true,
    };
    let body: unknown = { ...response, offset: 200 };
    const client = createHostClient({
      baseUrl: "http://host",
      fetch: async (input) => {
        queries.push(new URL(String(input)).searchParams);
        return Response.json(body);
      },
    });
    const search = () =>
      client.searchConversation!("a1", "echo", {
        scope: "all",
        limit: 2,
        page: "after",
        anchorItemId: anchor,
      });
    expect(await search()).toEqual(body);
    expect(Object.fromEntries(queries[0]!)).toEqual({
      q: "echo",
      scope: "all",
      limit: "2",
      page: "after",
      anchorItemId: anchor,
    });
    body = response;
    expect(await search()).not.toHaveProperty("offset");
    await client.searchConversation!("a1", "echo");
    expect(Object.fromEntries(queries[2]!)).toEqual({ q: "echo" });
    for (const invalid of [
      { offset: 402 },
      { offset: 2, query: "stale" },
      { offset: 2, totalOccurrences: 1 },
      { offset: 2, hits: [hit, { ...hit, itemId: "b" }, { ...hit, itemId: "c" }] },
      { offset: 2, hits: [hit, hit] },
      { offset: 2, hits: [{ ...hit, itemId: anchor }] },
    ]) {
      body = { ...response, ...invalid };
      await expect(search()).rejects.toThrow("Invalid conversation search page");
    }
  });

  it("supports searchConversation, agentById, conversation({ aroundTurn, afterTurn }), searchAgents flags, and SSE history events", async () => {
    const seenUrls: string[] = [];
    const archivedAgent = makeAgent("a-old", { archived: true, archivedAt: 1_700_000_050_000 });
    const searchResp: ConversationSearchResponse = {
      agentId: "a1",
      query: "timeout",
      totalItems: 1,
      totalOccurrences: 2,
      hits: [
        {
          turnId: "t-a1-5",
          turnIndex: 5,
          itemId: "i-a-a1-5",
          kind: "agent_message",
          field: "assistant",
          matchCountInItem: 2,
          snippet: "timeout fixed after timeout retry",
          highlights: [
            [0, 7],
            [20, 27],
          ],
          timestamp: 1_700_000_005_000,
        },
      ],
      truncated: false,
    };

    const client = createHostClient({
      baseUrl: "http://host",
      fetch: async (input) => {
        const url = String(input);
        seenUrls.push(url);
        if (url.includes("/api/agents/a1/search")) return Response.json(searchResp);
        if (url.includes("/api/agents/mismatch/search")) return Response.json(searchResp);
        if (url.includes("/api/agents/a-old/conversation")) {
          return Response.json({
            agentId: "a-old",
            agent: archivedAgent,
            turns: [makeTurn("a-old", 12)],
            items: [makeUserItem("a-old", 12, "hi")],
            hasMore: true,
            oldestTurnIndex: 12,
            hasNewer: true,
            newestTurnIndex: 12,
          });
        }
        if (url.includes("/api/agents/a-old")) return Response.json(archivedAgent);
        if (url.includes("/api/search/agents")) return Response.json([]);
        if (url.includes("/api/events")) {
          const histEv: HistoryIndexStreamEvent = {
            type: "history.index.updated",
            scope: "ramulus",
            indexedCount: 42,
            scanning: false,
            updatedAt: 1_700_000_999_000,
          };
          return new Response(
            `event: history\ndata: {not-json}\n\nevent: history\ndata: ${JSON.stringify(histEv)}\n\n`,
            { headers: { "content-type": "text/event-stream" } },
          );
        }
        return new Response(null, { status: 404 });
      },
    });

    const convSearch = await client.searchConversation!("a1", "timeout", { scope: "messages", limit: 50 });
    expect(convSearch.totalOccurrences).toBe(2);
    const csUrl = new URL(seenUrls[0]!);
    expect(csUrl.pathname).toBe("/api/agents/a1/search");
    expect(csUrl.searchParams.get("q")).toBe("timeout");
    expect(csUrl.searchParams.get("scope")).toBe("messages");
    expect(csUrl.searchParams.get("limit")).toBe("50");

    await expect(client.searchConversation!("mismatch", "timeout")).rejects.toThrow("agentId does not match");

    const fetchedAgent = await client.agentById!("a-old");
    expect(fetchedAgent.id).toBe("a-old");
    expect(fetchedAgent.archived).toBe(true);

    const convAround = await client.conversation("a-old", { aroundTurn: 12, limit: 40 });
    expect(convAround.hasNewer).toBe(true);
    expect(convAround.newestTurnIndex).toBe(12);
    expect(convAround.agent?.id).toBe("a-old");
    const caUrl = new URL(seenUrls[3]!);
    expect(caUrl.searchParams.get("aroundTurn")).toBe("12");
    expect(caUrl.searchParams.get("limit")).toBe("40");

    await client.conversation("a-old", { afterTurn: 12, limit: 30 });
    expect(new URL(seenUrls[4]!).searchParams.get("afterTurn")).toBe("12");

    await client.searchAgents!("lock", { includeArchived: true, includeMessages: true });
    const saUrl = new URL(seenUrls[5]!);
    expect(saUrl.searchParams.get("includeArchived")).toBe("1");
    expect(saUrl.searchParams.get("includeMessages")).toBe("1");

    const events = [];
    for await (const ev of client.observe(0, new AbortController().signal)) {
      events.push(ev);
    }
    expect(events).toEqual([
      {
        type: "history.index.updated",
        scope: "ramulus",
        indexedCount: 42,
        scanning: false,
        updatedAt: 1_700_000_999_000,
      },
    ]);
  });
});

describe("HostStore aroundTurn windows, IDB cache invariant, hydration & history invalidation", () => {
  it("preserves the cached tail during historical navigation and revalidates it when returning to latest", async () => {
    const stream = makeEventStream();
    const convRequests: string[] = [];
    const cache = createClientCacheStorage({ disableIdb: true });
    cleanups.push(() => cache.close());

    const activeAgent = makeAgent("a1");
    const olderArchivedAgent = makeAgent("a-old", { archived: true, archivedAt: 1_700_000_020_000 });
    const snap: Snapshot = {
      seq: 10,
      host: { id: "h-local", dataEpoch: "ep1", name: "Local", kind: "local", status: "online", version: "1" },
      executors: [],
      projects: [{ id: "p1", name: "Ramulus", personal: false, createdAt: 1 }],
      workspaces: [
        {
          id: "w1",
          projectId: "p1",
          hostId: "h-local",
          name: "main",
          path: "/work/ramulus",
          branch: "main",
          primary: true,
          worktree: false,
          role: null,
          unavailable: null,
          archived: false,
          createdAt: 1,
        },
      ],
      agents: [activeAgent],
      archivedAgentTotal: 250,
      library: [],
    };

    const makeRange = (agentId: string, start: number, end: number) => {
      const turns: Turn[] = [];
      const items: Item[] = [];
      for (let idx = start; idx <= end; idx++) {
        turns.push(makeTurn(agentId, idx));
        items.push(makeUserItem(agentId, idx, `User turn ${idx}`));
        items.push(makeAssistantItem(agentId, idx, `Reply turn ${idx}`));
      }
      return { turns, items };
    };

    const store = createHostStore(
      createHostClient({
        baseUrl: "http://host",
        fetch: async (input) => {
          const url = new URL(String(input));
          if (url.pathname === "/api/snapshot") return Response.json(snap);
          if (url.pathname === "/api/events") return stream.response();
          if (url.pathname === "/api/events/focus") return new Response(null, { status: 204 });
          if (url.pathname === "/api/agents/a1/conversation") {
            convRequests.push(url.search);
            const around = url.searchParams.get("aroundTurn");
            const after = url.searchParams.get("afterTurn");
            if (around === "25") {
              const { turns, items } = makeRange("a1", 6, 45);
              return Response.json({
                agentId: "a1",
                turns,
                items,
                hasMore: true,
                oldestTurnIndex: 6,
                hasNewer: true,
                newestTurnIndex: 45,
                seq: 10,
              });
            }
            if (around === "2") {
              const { turns, items } = makeRange("a1", 1, 20);
              return Response.json({
                agentId: "a1",
                turns,
                items,
                hasMore: false,
                oldestTurnIndex: 1,
                hasNewer: true,
                newestTurnIndex: 20,
                seq: 10,
              });
            }
            if (after === "45") {
              const { turns, items } = makeRange("a1", 46, 75);
              return Response.json({
                agentId: "a1",
                turns,
                items,
                hasMore: false,
                oldestTurnIndex: 46,
                hasNewer: true,
                newestTurnIndex: 75,
                seq: 10,
              });
            }
            if (after === "75") {
              const { turns, items } = makeRange("a1", 76, 100);
              return Response.json({
                agentId: "a1",
                turns,
                items,
                hasMore: false,
                oldestTurnIndex: 76,
                hasNewer: false,
                newestTurnIndex: 100,
                seq: 10,
              });
            }
            const unchanged = url.searchParams.get("sinceSeq") === "10";
            const { turns, items } = unchanged ? { turns: [], items: [] } : makeRange("a1", 71, 100);
            return Response.json({
              agentId: "a1",
              turns,
              items,
              hasMore: true,
              oldestTurnIndex: 71,
              hasNewer: false,
              newestTurnIndex: 100,
              seq: 10,
              ...(unchanged ? { unchanged } : {}),
            });
          }
          if (url.pathname === "/api/agents/a-old/conversation") {
            const { turns, items } = makeRange("a-old", 1, 5);
            return Response.json({
              agentId: "a-old",
              agent: olderArchivedAgent,
              turns,
              items,
              hasMore: false,
              oldestTurnIndex: 1,
              hasNewer: false,
              newestTurnIndex: 5,
              seq: 10,
            });
          }
          return new Response(null, { status: 404 });
        },
      }),
      { cache, reconnectDelayMs: 0, treeCacheKey: null },
    );
    cleanups.push(() => store.dispose?.());
    store.start();
    await waitFor(store, (s) => s.connection === "live");

    expect(store.getState().archivedAgentTotal).toBe(250);

    // The recent window is persisted immediately.
    await store.loadConversation("a1");
    expect(store.getConversation?.("a1")?.oldestTurnIndex).toBe(71);
    expect(store.getConversation?.("a1")?.newestTurnIndex).toBe(100);
    expect(store.getConversation?.("a1")?.hasNewer).toBe(false);

    const scope = store.scopeForResource!()!;
    const cachedTail = await cache.getConversation(scope, "a1");
    expect(cachedTail?.oldestTurnIndex).toBe(71);
    expect(cachedTail?.turns[cachedTail.turns.length - 1]?.index).toBe(100);

    // An already loaded target needs no network fetch.
    const beforeCount = convRequests.length;
    await store.loadConversationAroundTurn!("a1", 96);
    expect(convRequests.length).toBe(beforeCount);

    // 3. Jumping to turn 25 fetches aroundTurn=25, sets hasNewer=true, and DOES NOT overwrite cache!
    await store.loadConversationAroundTurn!("a1", 25);
    expect(convRequests[convRequests.length - 1]).toContain("aroundTurn=25");
    const midConv = store.getConversation?.("a1");
    expect(midConv?.hasMore).toBe(true);
    expect(midConv?.oldestTurnIndex).toBe(6);
    expect(midConv?.hasNewer).toBe(true);
    expect(midConv?.newestTurnIndex).toBe(45);

    const cachedAfterJump = await cache.getConversation(scope, "a1");
    expect(cachedAfterJump?.oldestTurnIndex).toBe(71);
    expect(cachedAfterJump?.turns[cachedAfterJump.turns.length - 1]?.index).toBe(100);

    // 4. Live SSE turn 101 arriving while hasNewer=true must NOT introduce a gap [6..45, 101] or overwrite cache!
    const liveTurn101: HostEvent = { seq: 11, type: "turn.upserted", turn: makeTurn("a1", 101) };
    stream.sendEvent("host", liveTurn101);
    await waitFor(store, (s) => s.seq >= 11);
    expect(store.getConversation?.("a1")?.turns.some((t) => t.index === 101)).toBe(false);
    expect((await cache.getConversation(scope, "a1"))?.oldestTurnIndex).toBe(71);

    // 5. loadNewerTurns page 1 (46..75, still hasNewer=true) merges deduplicated & still preserves IDB cache.
    await store.loadNewerTurns!("a1");
    expect(store.getConversation?.("a1")?.turns.length).toBe(70);
    expect(store.getConversation?.("a1")?.hasNewer).toBe(true);
    expect(store.getConversation?.("a1")?.newestTurnIndex).toBe(75);
    expect((await cache.getConversation(scope, "a1"))?.oldestTurnIndex).toBe(71);

    // Reaching the tail reuses the same bounded cache.
    await store.loadNewerTurns!("a1");
    expect(store.getConversation?.("a1")?.turns.length).toBe(95);
    expect(store.getConversation?.("a1")?.hasNewer).toBe(false);
    expect(store.getConversation?.("a1")?.newestTurnIndex).toBe(100);
    expect((await cache.getConversation(scope, "a1"))?.turns.length).toBe(30);
    expect((await cache.getConversation(scope, "a1"))?.oldestTurnIndex).toBe(71);

    // Returning to latest shows the cached tail while its sequence is revalidated.
    await store.loadConversationAroundTurn!("a1", 2);
    expect(store.getConversation?.("a1")?.hasNewer).toBe(true);
    expect(store.getConversation?.("a1")?.oldestTurnIndex).toBe(1);
    expect(store.getConversation?.("a1")?.newestTurnIndex).toBe(20);
    const returning = store.returnToLatestTurns!("a1");
    expect(store.getConversation?.("a1")).toMatchObject({ cached: true, hasNewer: false, oldestTurnIndex: 71 });
    await returning;
    const lastReq = convRequests[convRequests.length - 1]!;
    expect(lastReq).toContain("limit=30");
    expect(lastReq).toContain("sinceSeq=10");
    expect(store.getConversation?.("a1")?.hasNewer).toBe(false);
    expect(store.getConversation?.("a1")?.oldestTurnIndex).toBe(71);
    expect(store.getConversation?.("a1")?.newestTurnIndex).toBe(100);

    // Live SSE appends resume normally once back at tail.
    stream.sendEvent("host", { seq: 12, type: "turn.upserted", turn: makeTurn("a1", 101) } satisfies HostEvent);
    await waitFor(store, (s) => s.seq >= 12);
    expect(store.getConversation?.("a1")?.newestTurnIndex).toBe(101);

    // 8. Opening an older archived Agent outside the initial snapshot window hydrates `conv.agent` into `state.agents`.
    let treeNotified = 0;
    const unsubTree = store.subscribeTree!(() => {
      treeNotified++;
    });
    cleanups.push(unsubTree);
    expect(store.getState().agents.some((a) => a.id === "a-old")).toBe(false);
    await store.loadConversation("a-old");
    expect(store.getState().agents.some((a) => a.id === "a-old")).toBe(true);
    expect(treeNotified).toBeGreaterThan(0);
  });

  it("invalidates ResourceCache 'history:' keys on SSE history.index.updated and durable agent/turn/workspace/project events", async () => {
    const stream = makeEventStream();
    const snap: Snapshot = {
      seq: 1,
      host: { id: "h-local", dataEpoch: "ep1", name: "Local", kind: "local", status: "online", version: "1" },
      executors: [],
      projects: [{ id: "p1", name: "Ramulus", personal: false, createdAt: 1 }],
      workspaces: [
        {
          id: "w1",
          projectId: "p1",
          hostId: "h-local",
          name: "main",
          path: "/work/ramulus",
          branch: "main",
          primary: true,
          worktree: false,
          role: null,
          unavailable: null,
          archived: false,
          createdAt: 1,
        },
      ],
      agents: [makeAgent("a1")],
      library: [],
    };
    const store = createHostStore(
      createHostClient({
        baseUrl: "http://host",
        fetch: async (input) => {
          const url = new URL(String(input));
          if (url.pathname === "/api/snapshot") return Response.json(snap);
          if (url.pathname === "/api/events") return stream.response();
          if (url.pathname === "/api/events/focus") return new Response(null, { status: 204 });
          return new Response(null, { status: 404 });
        },
      }),
      { reconnectDelayMs: 0, treeCacheKey: null },
    );
    cleanups.push(() => store.dispose?.());
    store.start();
    await waitFor(store, (s) => s.connection === "live");

    const cacheKey = "history:sessions:all";
    let invalidationTicks = 0;
    const unsub = store.resources.subscribe(cacheKey, () => {
      invalidationTicks++;
    });
    cleanups.push(unsub);

    // 1. Ephemeral SSE `history.index.updated`
    store.resources.prime(cacheKey, { v: 1 }, { staleTimeMs: 60_000 });
    expect(store.resources.peek(cacheKey)?.stale).toBe(false);
    const beforeTicks = invalidationTicks;
    stream.sendEvent("history", {
      type: "history.index.updated",
      scope: "ramulus",
      indexedCount: 10,
      scanning: false,
      updatedAt: Date.now(),
    } satisfies HistoryIndexStreamEvent);
    await vi.waitFor(() => expect(store.resources.peek(cacheKey)?.stale).toBe(true));
    expect(invalidationTicks).toBeGreaterThan(beforeTicks);

    // 2. Durable `agent.upserted`
    store.resources.prime(cacheKey, { v: 2 }, { staleTimeMs: 60_000 });
    stream.sendEvent("host", {
      seq: 2,
      type: "agent.upserted",
      agent: makeAgent("a1", { pinned: true }),
    } satisfies HostEvent);
    await waitFor(store, (s) => s.seq >= 2);
    expect(store.resources.peek(cacheKey)?.stale).toBe(true);

    // 3. Durable `turn.upserted`
    store.resources.prime(cacheKey, { v: 3 }, { staleTimeMs: 60_000 });
    stream.sendEvent("host", { seq: 3, type: "turn.upserted", turn: makeTurn("a1", 1) } satisfies HostEvent);
    await waitFor(store, (s) => s.seq >= 3);
    expect(store.resources.peek(cacheKey)?.stale).toBe(true);

    // 4. Durable `workspace.upserted`
    store.resources.prime(cacheKey, { v: 4 }, { staleTimeMs: 60_000 });
    stream.sendEvent("host", {
      seq: 4,
      type: "workspace.upserted",
      workspace: { ...snap.workspaces[0]!, branch: "feat/history" },
    } satisfies HostEvent);
    await waitFor(store, (s) => s.seq >= 4);
    expect(store.resources.peek(cacheKey)?.stale).toBe(true);

    // 5. Durable `project.upserted`
    store.resources.prime(cacheKey, { v: 5 }, { staleTimeMs: 60_000 });
    stream.sendEvent("host", {
      seq: 5,
      type: "project.upserted",
      project: { ...snap.projects[0]!, name: "Ramulus Core" },
    } satisfies HostEvent);
    await waitFor(store, (s) => s.seq >= 5);
    expect(store.resources.peek(cacheKey)?.stale).toBe(true);
  });
});

describe("HostDirectory multi-Host History federation, offline fallback, timeout & archiveBatch", () => {
  it("fans out across live Hosts, merges sorted items & CompositeProject facets, runs offline IDB fallback with cachedOffline=true, routes single-Host queries & archiveBatch", async () => {
    const localStream = makeEventStream();
    const remoteLiveStream = makeEventStream();
    const remoteLive = await makeSignedRemoteHost("h-remote-live", "Mac Studio");
    const remoteOffline = await makeSignedRemoteHost("h-remote-offline", "Linux Box");

    const now = Date.now();
    const localSnap: Snapshot = {
      seq: 1,
      host: { id: "h-local", dataEpoch: "ep-local", name: "MacBook", kind: "local", status: "online", version: "1" },
      executors: [],
      projects: [{ id: "p-loc", name: "Ramulus", personal: false, groupKey: "ramulus-mono", createdAt: 1 }],
      workspaces: [
        {
          id: "w-loc",
          projectId: "p-loc",
          hostId: "h-local",
          name: "ramulus-main",
          path: "/Users/me/ramulus",
          branch: "main",
          primary: true,
          worktree: false,
          role: null,
          unavailable: null,
          archived: false,
          createdAt: 1,
        },
      ],
      agents: [makeAgent("a-loc", { workspaceId: "w-loc", updatedAt: now - 5_000 })],
      archivedAgentTotal: 12,
      library: [],
    };

    const remoteLiveSnap: Snapshot = {
      seq: 1,
      host: {
        id: "h-remote-live",
        dataEpoch: remoteLive.binding.dataEpoch,
        name: "Mac Studio",
        kind: "local",
        status: "online",
        version: "1",
      },
      executors: [],
      projects: [{ id: "p-rem", name: "Ramulus", personal: false, groupKey: "ramulus-mono", createdAt: 1 }],
      workspaces: [
        {
          id: "w-rem",
          projectId: "p-rem",
          hostId: "h-remote-live",
          name: "ramulus-studio",
          path: "/studio/ramulus",
          branch: "feat/search",
          primary: true,
          worktree: false,
          role: null,
          unavailable: null,
          archived: false,
          createdAt: 1,
        },
      ],
      agents: [makeAgent("a-rem", { workspaceId: "w-rem", updatedAt: now - 1_000 })],
      archivedAgentTotal: 8,
      library: [],
    };

    const offlineCachedTree: CachedHostTree = {
      observedAt: now,
      grantId: remoteOffline.binding.grant.id,
      tree: {
        host: {
          id: "h-remote-offline",
          dataEpoch: remoteOffline.binding.dataEpoch,
          name: "Linux Box",
          kind: "local",
          status: "online",
          version: "1",
        },
        executors: [],
        projects: [{ id: "p-off", name: "Ramulus", personal: false, groupKey: "ramulus-mono", createdAt: 1 }],
        workspaces: [
          {
            id: "w-off",
            projectId: "p-off",
            hostId: "h-remote-offline",
            name: "ramulus-linux",
            path: "/srv/ramulus",
            branch: "linux-arm64",
            primary: true,
            worktree: false,
            role: null,
            unavailable: null,
            archived: false,
            createdAt: 1,
          },
        ],
        agents: [
          makeAgent("a-off", {
            workspaceId: "w-off",
            title: "Offline ARM64 investigation",
            executor: "claude",
            updatedAt: now - 2_000,
          }),
        ],
      },
    };

    const localHistoryCalls: string[] = [];
    const remoteHistoryCalls: string[] = [];
    const archiveCommands: Array<{ host: string; agentIds: string[]; archived: boolean }> = [];

    const localSession = makeSessionSummary({
      key: "ramulus:a-loc",
      hostId: "h-local",
      hostName: "MacBook",
      projectId: "p-loc",
      projectName: "Ramulus",
      workspaceId: "w-loc",
      workspaceName: "ramulus-main",
      agentId: "a-loc",
      parentId: "a-parent",
      forkOf: "a-fork",
      scheduleId: "sched-1",
      coordinationId: "coord-1",
      title: "SQLite FTS5 indexing",
      executor: "codex",
      updatedAt: now - 5_000,
      turnCount: 10,
      costUsd: 0.25,
    });
    const remoteSession = makeSessionSummary({
      key: "ramulus:a-rem",
      hostId: "h-remote-live",
      hostName: "Mac Studio",
      projectId: "p-rem",
      projectName: "Ramulus",
      workspaceId: "w-rem",
      workspaceName: "ramulus-studio",
      agentId: "a-rem",
      title: "SQLite trigram tuning",
      executor: "claude",
      updatedAt: now - 1_000,
      turnCount: 4,
      costUsd: 0.1,
    });

    const localClient = createHostClient({
      baseUrl: "http://local.invalid",
      fetch: async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname === "/api/snapshot") return Response.json(localSnap);
        if (url.pathname === "/api/events") return localStream.response();
        if (url.pathname === "/api/events/focus") return new Response(null, { status: 204 });
        if (url.pathname === "/api/history/sessions") {
          localHistoryCalls.push(url.search);
          if (url.searchParams.get("sort") === "created") {
            const offset = Number(url.searchParams.get("cursor") ?? 0);
            const limit = Number(url.searchParams.get("limit"));
            const items = Array.from({ length: Math.min(limit, Math.max(0, 205 - offset)) }, (_, i) => ({
              ...localSession,
              key: `ramulus:skew-${offset + i}`,
              createdAt: now + 205 - offset - i,
            }));
            return Response.json({
              items,
              nextCursor: offset + items.length < 205 ? String(offset + items.length) : null,
              facets: makeFacets(),
              hostStates: [{ hostId: "h-local", hostName: "MacBook", status: "online" }],
            });
          }
          return Response.json({
            items: [localSession],
            nextCursor: null,
            facets: makeFacets({
              total: 1,
              byProject: [{ id: "p-loc", label: "Ramulus", count: 1 }],
              byWorkspace: [{ id: "w-loc", label: "ramulus-main", count: 1 }],
              byExecutor: [{ id: "codex", label: "codex", count: 1 }],
              byHost: [{ id: "h-local", label: "MacBook", count: 1 }],
            }),
            hostStates: [{ hostId: "h-local", hostName: "MacBook", status: "online" }],
          } satisfies HistorySessionsResponse);
        }
        if (url.pathname === "/api/history/search") {
          localHistoryCalls.push(url.search);
          return Response.json({
            query: url.searchParams.get("q") ?? "",
            normalizedQuery: url.searchParams.get("q") ?? "",
            hits: [
              {
                session: localSession,
                score: 8.5,
                matchCount: 2,
                matchedFields: ["title"],
                snippets: [],
              },
            ],
            nextCursor: null,
            totalHits: 1,
            truncated: false,
            facets: makeFacets({
              total: 1,
              byProject: [{ id: "p-loc", label: "Ramulus", count: 1 }],
              byWorkspace: [{ id: "w-loc", label: "ramulus-main", count: 1 }],
              byExecutor: [{ id: "codex", label: "codex", count: 1 }],
              byHost: [{ id: "h-local", label: "MacBook", count: 1 }],
            }),
            hostStates: [{ hostId: "h-local", hostName: "MacBook", status: "online" }],
          } satisfies HistorySearchResponse);
        }
        if (url.pathname === "/api/history/status") {
          return Response.json({
            ramulusIndexedDocs: 100,
            ramulusIndexedAgents: 10,
            reindexing: false,
            lastReindexAt: 1000,
            lastError: null,
          } satisfies HistoryIndexStatus);
        }
        if (url.pathname === "/api/agents/a-loc/search") {
          return Response.json({
            agentId: "a-loc",
            query: url.searchParams.get("q") ?? "",
            totalItems: 1,
            totalOccurrences: 1,
            hits: [
              {
                turnId: "t-a-loc-1",
                turnIndex: 1,
                itemId: "i-u-a-loc-1",
                kind: "user_message",
                field: "user",
                matchCountInItem: 1,
                snippet: "hello sqlite",
                highlights: [[6, 12]],
                timestamp: now,
              },
            ],
            truncated: false,
          } satisfies ConversationSearchResponse);
        }
        if (url.pathname === "/api/agents/a-loc") {
          return Response.json(localSnap.agents[0]);
        }
        if (url.pathname === "/api/commands" && init?.method === "POST") {
          const body = JSON.parse(String(init.body)) as {
            commandId: string;
            type: string;
            agentIds?: string[];
            archived?: boolean;
          };
          if (body.type === "agent.archiveBatch") {
            archiveCommands.push({ host: "local", agentIds: body.agentIds ?? [], archived: Boolean(body.archived) });
            return Response.json({
              commandId: body.commandId,
              status: "accepted",
              result: {
                succeeded: JSON.stringify(body.agentIds ?? []),
                blocked: JSON.stringify([]),
              },
              error: null,
              at: now,
            } satisfies Receipt);
          }
        }
        return new Response(null, { status: 404 });
      },
    });

    const fetchRoute = (_route: unknown, hostId: string): typeof fetch => {
      if (hostId === "h-remote-offline") {
        return async () => {
          throw new TypeError("offline host unreachable");
        };
      }
      return async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname === HostAccessRoutes.proof) return remoteLive.proofResponse(url);
        if (url.pathname === "/api/snapshot") return Response.json(remoteLiveSnap);
        if (url.pathname === "/api/events") return remoteLiveStream.response();
        if (url.pathname === "/api/events/focus") return new Response(null, { status: 204 });
        if (url.pathname === "/api/history/sessions") {
          remoteHistoryCalls.push(url.search);
          return Response.json({
            items: [remoteSession],
            nextCursor: null,
            facets: makeFacets({
              total: 1,
              byProject: [{ id: "p-rem", label: "Ramulus", count: 1 }],
              byWorkspace: [{ id: "w-rem", label: "ramulus-studio", count: 1 }],
              byExecutor: [{ id: "claude", label: "claude", count: 1 }],
              byHost: [{ id: "h-remote-live", label: "Mac Studio", count: 1 }],
            }),
            hostStates: [{ hostId: "h-remote-live", hostName: "Mac Studio", status: "online" }],
          } satisfies HistorySessionsResponse);
        }
        if (url.pathname === "/api/history/search") {
          remoteHistoryCalls.push(url.search);
          return Response.json({
            query: url.searchParams.get("q") ?? "",
            normalizedQuery: url.searchParams.get("q") ?? "",
            hits: [
              {
                session: remoteSession,
                score: 12.0,
                matchCount: 3,
                matchedFields: ["title", "assistant"],
                snippets: [],
              },
            ],
            nextCursor: null,
            totalHits: 1,
            truncated: false,
            facets: makeFacets({
              total: 1,
              byProject: [{ id: "p-rem", label: "Ramulus", count: 1 }],
              byWorkspace: [{ id: "w-rem", label: "ramulus-studio", count: 1 }],
              byExecutor: [{ id: "claude", label: "claude", count: 1 }],
              byHost: [{ id: "h-remote-live", label: "Mac Studio", count: 1 }],
            }),
            hostStates: [{ hostId: "h-remote-live", hostName: "Mac Studio", status: "online" }],
          } satisfies HistorySearchResponse);
        }
        if (url.pathname === "/api/history/status") {
          return Response.json({
            ramulusIndexedDocs: 50,
            ramulusIndexedAgents: 5,
            reindexing: true,
            lastReindexAt: 2000,
            lastError: null,
          } satisfies HistoryIndexStatus);
        }
        if (url.pathname === "/api/commands" && init?.method === "POST") {
          const body = JSON.parse(String(init.body)) as {
            commandId: string;
            type: string;
            agentIds?: string[];
            archived?: boolean;
          };
          if (body.type === "agent.archiveBatch") {
            archiveCommands.push({ host: "remote", agentIds: body.agentIds ?? [], archived: Boolean(body.archived) });
            return Response.json({
              commandId: body.commandId,
              status: "accepted",
              result: {
                succeeded: JSON.stringify([]),
                blocked: JSON.stringify([{ agentId: body.agentIds?.[0] ?? "a-rem", code: "running", message: "Busy" }]),
              },
              error: null,
              at: now,
            } satisfies Receipt);
          }
        }
        return new Response(null, { status: 404 });
      };
    };

    const dirStore = createHostDirectoryStore(localClient, fetchRoute, {
      initialHosts: [
        { binding: remoteLive.binding, enabled: true },
        { binding: remoteOffline.binding, enabled: true, cached: offlineCachedTree },
      ],
    });
    cleanups.push(() => dirStore.dispose?.());
    dirStore.start();

    await waitFor(
      dirStore,
      (s) =>
        s.hostSources?.find((h) => h.key === "local")?.connection === "live" &&
        s.hostSources?.find((h) => h.key === "h-remote-live")?.connection === "live",
    );

    // Seed the same authorization generation used by the offline Host's store.
    const offlineId = dirStore.getState().agents.find((a) => a.id.endsWith("~a-off"))!.id;
    const offlineScope = dirStore.scopeForResource!(offlineId)!;
    expect(offlineScope).toMatchObject({
      hostId: "h-remote-offline",
      dataEpoch: remoteOffline.binding.dataEpoch,
      grantId: remoteOffline.binding.grant.id,
      generation: expect.any(String),
    });
    await dirStore.cache!.putConversation(offlineScope, {
      agentId: "a-off",
      turns: [makeTurn("a-off", 1)],
      items: [makeUserItem("a-off", 1, "Testing SQLite WAL recovery on ARM64")],
      hasMore: false,
      oldestTurnIndex: 1,
      seq: 1,
    });

    // Aggregated archivedAgentTotal across live Hosts
    expect(dirStore.getState().archivedAgentTotal).toBe(20);

    // 1. Multi-Host sessions fan-out: merges 2 live Hosts + 1 offline fallback Host sorted by updatedAt DESC.
    const allSessions = await dirStore.client.history!.sessions();
    expect(allSessions.items).toHaveLength(3);
    expect(allSessions.items.map((i) => i.hostId)).toEqual(["h-remote-live", "h-remote-offline", "h-local"]);

    // Verify all IDs are properly scoped on returned summaries
    const localItem = allSessions.items.find((i) => i.hostId === "h-local")!;
    expect(localItem.agentId).toContain("~a-loc");
    expect(localItem.workspaceId).toContain("~w-loc");
    expect(localItem.projectId).toContain("~p-loc");
    expect(localItem.key).toMatch(/^ramulus:.*~a-loc$/);
    expect(localItem.parentId).toContain("~a-parent");
    expect(localItem.forkOf).toContain("~a-fork");
    expect(localItem.scheduleId).toContain("~sched-1");
    expect(localItem.coordinationId).toContain("~coord-1");

    // Verify offline fallback item is honestly marked `cachedOffline: true`
    const offlineItem = allSessions.items.find((i) => i.hostId === "h-remote-offline")!;
    expect(offlineItem.cachedOffline).toBe(true);
    expect(offlineItem.agentId).toContain("~a-off");

    // Verify honest `hostStates` for ALL 3 enabled Hosts
    expect(allSessions.hostStates).toHaveLength(3);
    expect(allSessions.hostStates.find((h) => h.hostId === "h-local")?.status).toBe("online");
    expect(allSessions.hostStates.find((h) => h.hostId === "h-remote-live")?.status).toBe("online");
    expect(allSessions.hostStates.find((h) => h.hostId === "h-remote-offline")).toMatchObject({
      hostId: "h-remote-offline",
      status: "offline",
      cachedFallbackCount: 1,
    });

    // Verify facets aggregated across all 3 Hosts and `byProject` merged into 1 CompositeProject (`group:ramulus-mono`)!
    expect(allSessions.facets.total).toBe(3);
    expect(allSessions.facets.byProject).toEqual([
      expect.objectContaining({ id: "group:ramulus-mono", label: "Ramulus", count: 3 }),
    ]);
    expect(allSessions.facets.byExecutor).toEqual([
      expect.objectContaining({ id: "claude", count: 2 }),
      expect.objectContaining({ id: "codex", count: 1 }),
    ]);

    // 2. Multi-Host text search merges online scores + offline cached conversation text hit with highlights!
    const searchRes = await dirStore.client.history!.search("SQLite");
    expect(searchRes.hits).toHaveLength(3);
    expect(searchRes.hits[0]!.session.hostId).toBe("h-remote-live"); // highest score 12.0
    const offlineHit = searchRes.hits.find((h) => h.session.hostId === "h-remote-offline")!;
    expect(offlineHit.session.cachedOffline).toBe(true);
    expect(offlineHit.snippets[0]?.text).toContain("SQLite");
    expect(offlineHit.snippets[0]?.highlights.length).toBeGreaterThan(0);
    expect(offlineHit.snippets[0]?.turnIndex).toBe(1);

    const history = dirStore.client.history;
    if (!history) throw new Error("Expected federated History client");
    // A long local prefix must leave the remote Host page buffered until it can be emitted.
    const beforeLocal = localHistoryCalls.length;
    const beforeRemote = remoteHistoryCalls.length;
    const keys: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 8; i++) {
      const page = await history.sessions({
        sort: "created",
        limit: 40,
        ...(cursor ? { cursor } : {}),
      });
      keys.push(...page.items.map((s) => s.key));
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    expect(keys).toHaveLength(207);
    expect(new Set(keys).size).toBe(207);
    expect(localHistoryCalls.length - beforeLocal).toBe(6);
    expect(remoteHistoryCalls.length - beforeRemote).toBe(1);

    // 3. Single-Host routing via scoped workspaceId only hits owning Host!
    const prevLocalCalls = localHistoryCalls.length;
    const prevRemoteCalls = remoteHistoryCalls.length;
    const wsOnly = await dirStore.client.history!.sessions({ workspaceId: localItem.workspaceId! });
    expect(localHistoryCalls.length).toBe(prevLocalCalls + 1);
    expect(remoteHistoryCalls.length).toBe(prevRemoteCalls); // remote NOT called!
    expect(wsOnly.items).toHaveLength(1);
    expect(new URLSearchParams(localHistoryCalls[localHistoryCalls.length - 1]).get("workspaceId")).toBe("w-loc");

    // 4. Aggregated status across live Hosts
    const aggStatus = await dirStore.client.history!.status();
    expect(aggStatus).toEqual({
      ramulusIndexedDocs: 150,
      ramulusIndexedAgents: 15,
      reindexing: true,
      lastReindexAt: 2000,
      lastError: null,
    });

    // 5. Routed searchConversation & agentById
    const convSearch = await dirStore.client.searchConversation!(localItem.agentId!, "sqlite");
    expect(convSearch.agentId).toBe(localItem.agentId);
    expect(convSearch.hits[0]?.turnId).toBe("t-a-loc-1"); // unscoped to match projected conv turns

    const fetchedAgent = await dirStore.client.agentById!(localItem.agentId!);
    expect(fetchedAgent.id).toBe(localItem.agentId);
    expect(fetchedAgent.workspaceId).toBe(localItem.workspaceId);

    // 6. Cross-Host `agent.archiveBatch` splits cleanly by owning Host, unscopes inputs, and re-scopes results!
    const remoteItem = allSessions.items.find((i) => i.hostId === "h-remote-live")!;
    const batchReceipt = await dirStore.command("agent.archiveBatch", {
      agentIds: [localItem.agentId!, remoteItem.agentId!],
      archived: true,
    });
    expect(batchReceipt.status).toBe("accepted");
    expect(archiveCommands).toEqual([
      { host: "local", agentIds: ["a-loc"], archived: true },
      { host: "remote", agentIds: ["a-rem"], archived: true },
    ]);
    expect(JSON.parse(batchReceipt.result!.succeeded!)).toEqual([localItem.agentId!]);
    expect(JSON.parse(batchReceipt.result!.blocked!)).toEqual([
      { agentId: remoteItem.agentId!, code: "running", message: "Busy" },
    ]);

    // Explicit single-Host commandOn rejects cross-Host agentIds cleanly
    await expect(
      dirStore.directory.commandOn("local", "agent.archiveBatch", {
        agentIds: [localItem.agentId!, remoteItem.agentId!],
        archived: true,
      }),
    ).rejects.toMatchObject(new HostRequestError(400, "cross_host_resource", "Resources belong to different Hosts"));
  });

  it("bounds slow remote Host fan-out with 6s timeout so fast Hosts still return immediately after timeout", async () => {
    const localStream = makeEventStream();
    const slowStream = makeEventStream();
    const slowRemote = await makeSignedRemoteHost("h-slow", "Slow Remote");
    const now = Date.now();

    const localSnap: Snapshot = {
      seq: 1,
      host: { id: "h-local", dataEpoch: "ep-l", name: "Local", kind: "local", status: "online", version: "1" },
      executors: [],
      projects: [{ id: "p1", name: "App", personal: false, createdAt: 1 }],
      workspaces: [
        {
          id: "w1",
          projectId: "p1",
          hostId: "h-local",
          name: "main",
          path: "/app",
          branch: "main",
          primary: true,
          worktree: false,
          role: null,
          unavailable: null,
          archived: false,
          createdAt: 1,
        },
      ],
      agents: [makeAgent("a1", { workspaceId: "w1", updatedAt: now })],
      library: [],
    };
    const slowSnap: Snapshot = {
      seq: 1,
      host: {
        id: "h-slow",
        dataEpoch: slowRemote.binding.dataEpoch,
        name: "Slow Remote",
        kind: "local",
        status: "online",
        version: "1",
      },
      executors: [],
      projects: [],
      workspaces: [],
      agents: [],
      library: [],
    };

    const localClient = createHostClient({
      baseUrl: "http://local.invalid",
      fetch: async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/api/snapshot") return Response.json(localSnap);
        if (url.pathname === "/api/events") return localStream.response();
        if (url.pathname === "/api/events/focus") return new Response(null, { status: 204 });
        if (url.pathname === "/api/history/sessions") {
          return Response.json({
            items: [makeSessionSummary({ hostId: "h-local", hostName: "Local" })],
            nextCursor: null,
            facets: makeFacets(),
            hostStates: [{ hostId: "h-local", hostName: "Local", status: "online" }],
          } satisfies HistorySessionsResponse);
        }
        return new Response(null, { status: 404 });
      },
    });

    let slowRequestAborted = false;
    const slowFetch =
      (_route: unknown): typeof fetch =>
      async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname === HostAccessRoutes.proof) return slowRemote.proofResponse(url);
        if (url.pathname === "/api/snapshot") return Response.json(slowSnap);
        if (url.pathname === "/api/events") return slowStream.response();
        if (url.pathname === "/api/events/focus") return new Response(null, { status: 204 });
        if (url.pathname === "/api/history/sessions") {
          // Hang until aborted by the 6s per-Host fan-out AbortController!
          return new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => {
                slowRequestAborted = true;
                reject(init.signal?.reason ?? new Error("aborted"));
              },
              { once: true },
            );
          });
        }
        return new Response(null, { status: 404 });
      };

    const dirStore = createHostDirectoryStore(localClient, slowFetch, {
      initialHosts: [{ binding: slowRemote.binding, enabled: true }],
    });
    cleanups.push(() => dirStore.dispose?.());
    dirStore.start();

    await waitFor(
      dirStore,
      (s) =>
        s.hostSources?.find((h) => h.key === "local")?.connection === "live" &&
        s.hostSources?.find((h) => h.key === "h-slow")?.connection === "live",
    );

    vi.useFakeTimers();
    const pending = dirStore.client.history!.sessions();
    await vi.advanceTimersByTimeAsync(6_050);
    const result = await pending;

    expect(slowRequestAborted).toBe(true);
    expect(result.items).toHaveLength(1);
    expect(result.items[0]!.hostId).toBe("h-local");
    expect(result.hostStates.find((h) => h.hostId === "h-local")?.status).toBe("online");
    expect(result.hostStates.find((h) => h.hostId === "h-slow")?.status).toBe("offline");
  });

  it("merges byProject facets via shared Git repoKey and routes nativePreview, nativeContextBundle, exportSession, syncNative, reindex, and turn-window methods", async () => {
    const localStream = makeEventStream();
    const remoteStream = makeEventStream();
    const remote = await makeSignedRemoteHost("h-repo-rem", "Build Server");
    const sharedRepoKey = "abcdef0123456789";
    const now = Date.now();

    const localSnap: Snapshot = {
      seq: 1,
      host: { id: "h-local", dataEpoch: "ep-l2", name: "Laptop", kind: "local", status: "online", version: "1" },
      executors: [],
      projects: [{ id: "p-a", name: "SharedRepo", personal: false, createdAt: 1 }],
      workspaces: [
        {
          id: "w-a",
          projectId: "p-a",
          hostId: "h-local",
          name: "main",
          path: "/laptop/repo",
          branch: "main",
          primary: true,
          worktree: false,
          git: {
            gitCommonDir: "/laptop/repo/.git",
            repoKey: sharedRepoKey,
            primaryPath: "/laptop/repo",
            headCommit: "111",
            detached: false,
          },
          role: null,
          unavailable: null,
          archived: false,
          createdAt: 1,
        },
      ],
      agents: [makeAgent("a-a", { workspaceId: "w-a", updatedAt: now })],
      library: [],
    };

    const remoteSnap: Snapshot = {
      seq: 1,
      host: {
        id: "h-repo-rem",
        dataEpoch: remote.binding.dataEpoch,
        name: "Build Server",
        kind: "local",
        status: "online",
        version: "1",
      },
      executors: [],
      projects: [{ id: "p-b", name: "SharedRepo", personal: false, createdAt: 1 }],
      workspaces: [
        {
          id: "w-b",
          projectId: "p-b",
          hostId: "h-repo-rem",
          name: "build",
          path: "/srv/repo",
          branch: "main",
          primary: true,
          worktree: false,
          git: {
            gitCommonDir: "/srv/repo/.git",
            repoKey: sharedRepoKey,
            primaryPath: "/srv/repo",
            headCommit: "222",
            detached: false,
          },
          role: null,
          unavailable: null,
          archived: false,
          createdAt: 1,
        },
      ],
      agents: [makeAgent("a-b", { workspaceId: "w-b", updatedAt: now - 1000 })],
      library: [],
    };

    const routedCalls: string[] = [];
    const statusObj: HistoryIndexStatus = {
      ramulusIndexedDocs: 10,
      ramulusIndexedAgents: 1,
      reindexing: false,
      lastReindexAt: null,
      lastError: null,
    };

    const localClient = createHostClient({
      baseUrl: "http://local.invalid",
      fetch: async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/api/snapshot") return Response.json(localSnap);
        if (url.pathname === "/api/events") return localStream.response();
        if (url.pathname === "/api/events/focus") return new Response(null, { status: 204 });
        if (url.pathname === "/api/history/sessions") {
          return Response.json({
            items: [
              makeSessionSummary({
                key: "ramulus:a-a",
                hostId: "h-local",
                hostName: "Laptop",
                projectId: "p-a",
                projectName: "SharedRepo",
                workspaceId: "w-a",
                agentId: "a-a",
                repoKey: sharedRepoKey,
                updatedAt: now,
              }),
            ],
            nextCursor: null,
            facets: makeFacets({
              total: 1,
              byProject: [{ id: "p-a", label: "SharedRepo", count: 1 }],
              byWorkspace: [{ id: "w-a", label: "main", count: 1 }],
              byHost: [{ id: "h-local", label: "Laptop", count: 1 }],
            }),
            hostStates: [{ hostId: "h-local", hostName: "Laptop", status: "online" }],
          } satisfies HistorySessionsResponse);
        }
        if (url.pathname === "/api/history/reindex") {
          routedCalls.push("local:reindex");
          return Response.json({ started: true, status: statusObj } satisfies HistoryReindexResponse);
        }
        return new Response(null, { status: 404 });
      },
    });

    const remoteFetch =
      (_route: unknown): typeof fetch =>
      async (input) => {
        const url = new URL(String(input));
        if (url.pathname === HostAccessRoutes.proof) return remote.proofResponse(url);
        if (url.pathname === "/api/snapshot") return Response.json(remoteSnap);
        if (url.pathname === "/api/events") return remoteStream.response();
        if (url.pathname === "/api/events/focus") return new Response(null, { status: 204 });
        if (url.pathname === "/api/history/sessions") {
          return Response.json({
            items: [
              makeSessionSummary({
                key: "ramulus:a-b",
                origin: "ramulus",
                hostId: "h-repo-rem",
                hostName: "Build Server",
                projectId: "p-b",
                projectName: "SharedRepo",
                workspaceId: "w-b",
                agentId: "a-b",
                executor: "claude",
                repoKey: sharedRepoKey,
                updatedAt: now - 1000,
              }),
            ],
            nextCursor: null,
            facets: makeFacets({
              total: 1,
              byProject: [{ id: "p-b", label: "SharedRepo", count: 1 }],
              byWorkspace: [{ id: "w-b", label: "build", count: 1 }],
              byExecutor: [{ id: "claude", label: "claude", count: 1 }],
              byHost: [{ id: "h-repo-rem", label: "Build Server", count: 1 }],
            }),
            hostStates: [{ hostId: "h-repo-rem", hostName: "Build Server", status: "online" }],
          } satisfies HistorySessionsResponse);
        }
        if (url.pathname === "/api/history/export") {
          routedCalls.push(`remote:export:${url.searchParams.get("key")}`);
          return Response.json({
            filename: "remote.md",
            mime: "text/markdown",
            content: "# Remote Export",
          } satisfies HistoryExportResult);
        }
        if (url.pathname === "/api/agents/a-b/conversation") {
          const around = url.searchParams.get("aroundTurn");
          const after = url.searchParams.get("afterTurn");
          if (around === "5") {
            routedCalls.push("remote:aroundTurn=5");
            return Response.json({
              agentId: "a-b",
              turns: [makeTurn("a-b", 5)],
              items: [makeUserItem("a-b", 5, "mid")],
              hasMore: true,
              oldestTurnIndex: 5,
              hasNewer: true,
              newestTurnIndex: 5,
              seq: 1,
            });
          }
          if (after === "5") {
            routedCalls.push("remote:afterTurn=5");
            return Response.json({
              agentId: "a-b",
              turns: [makeTurn("a-b", 6)],
              items: [makeUserItem("a-b", 6, "newer")],
              hasMore: false,
              oldestTurnIndex: 6,
              hasNewer: false,
              newestTurnIndex: 6,
              seq: 1,
            });
          }
          routedCalls.push("remote:tail");
          return Response.json({
            agentId: "a-b",
            turns: [makeTurn("a-b", 6)],
            items: [makeUserItem("a-b", 6, "tail")],
            hasMore: false,
            oldestTurnIndex: 6,
            hasNewer: false,
            newestTurnIndex: 6,
            seq: 1,
          });
        }
        return new Response(null, { status: 404 });
      };

    const dirStore = createHostDirectoryStore(localClient, remoteFetch, {
      initialHosts: [{ binding: remote.binding, enabled: true }],
    });
    cleanups.push(() => dirStore.dispose?.());
    dirStore.start();

    await waitFor(
      dirStore,
      (s) =>
        s.hostSources?.find((h) => h.key === "local")?.connection === "live" &&
        s.hostSources?.find((h) => h.key === "h-repo-rem")?.connection === "live",
    );

    const sessions = await dirStore.client.history!.sessions();
    // Merged by shared Git repoKey despite having no explicit groupKey!
    expect(sessions.facets.byProject).toEqual([
      expect.objectContaining({ id: `repo:${sharedRepoKey}`, label: "SharedRepo", count: 2 }),
    ]);

    const remoteItem = sessions.items.find((i) => i.hostId === "h-repo-rem")!;
    expect(remoteItem.key).toMatch(/^ramulus:.*~/);

    const exported = await dirStore.client.history!.exportSession({ key: remoteItem.key });
    expect(exported.content).toBe("# Remote Export");
    expect(routedCalls).toContain("remote:export:ramulus:a-b");

    await dirStore.client.history!.reindex({ target: "all" });
    expect(routedCalls).toContain("local:reindex");

    // Routed bidirectional turn-window methods on directory store
    const remoteAgentScopedId = dirStore.getState().agents.find((a) => a.id.endsWith("~a-b"))!.id;
    await dirStore.loadConversationAroundTurn!(remoteAgentScopedId, 5);
    expect(dirStore.getConversation?.(remoteAgentScopedId)?.hasNewer).toBe(true);
    await dirStore.loadNewerTurns!(remoteAgentScopedId);
    expect(dirStore.getConversation?.(remoteAgentScopedId)?.hasNewer).toBe(false);
    await dirStore.returnToLatestTurns!(remoteAgentScopedId);
    expect(routedCalls).toContain("remote:aroundTurn=5");
    expect(routedCalls).toContain("remote:afterTurn=5");
    expect(routedCalls).toContain("remote:tail");
  });
});

it("continues partly consumed interleaved Host pages past the 100-row limit", async () => {
  const { federatedHistoryPage } = await import("./history-federation.ts");
  const data = [Array.from({ length: 310 }, (_, i) => i * 2), Array.from({ length: 195 }, (_, i) => i * 2 + 1)];
  const received: number[] = [];
  const anchors: string[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 12; i++) {
    const page = await federatedHistoryPage(
      data.map((rows, i) => ({ key: String(i), rows })),
      cursor,
      80,
      async ({ rows: all }, anchor, limit) => {
        expect(limit).toBeLessThanOrEqual(100);
        if (anchor) anchors.push(anchor);
        const start = Number(anchor ?? 0);
        const rows = all.slice(start, start + limit);
        return { rows, nextCursor: start + rows.length < all.length ? String(start + rows.length) : null };
      },
      (r) => r.rows,
      (a, b) => a - b,
    );
    received.push(...page.selected);
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
  }
  expect(received).toEqual(data.flat().sort((a, b) => a - b));
  expect(anchors.length).toBeGreaterThan(0);
});
