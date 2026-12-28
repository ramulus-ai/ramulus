import { setImmediate } from "node:timers/promises";
import { createHostClient } from "@ramulus/client/host-client";
import { type DeviceGrant, extractSnippetWithHighlights, type Item } from "@ramulus/core";
import { Hono } from "hono";
import { afterEach, expect, it, vi } from "vitest";
import { registerHistoryRoutes } from "../../history-routes.ts";
import type { HostInstance } from "../../host.ts";
import { type Db, openDb } from "../../storage/db.ts";
import { Repo } from "../../storage/repo.ts";
import type { AgentAccessService } from "../agents/access.ts";
import type { Executors } from "../agents/executors.ts";
import { ConversationSearchIndexer, extractItemSearchDoc } from "./indexer.ts";
import { type HistoryActor, HistoryService } from "./service.ts";

const operator = { kind: "operator" } as const;
const now = Date.UTC(2026, 9, 30, 12);
let db: Db;
let indexer: ConversationSearchIndexer;
let service: HistoryService;
afterEach(() => {
  service?.dispose();
  db?.close();
  vi.restoreAllMocks();
});

function device(...workspaceIds: string[]): HistoryActor {
  const grant: DeviceGrant = {
    id: "device",
    name: "Test",
    scope: "selected_workspaces",
    capabilities: ["read"],
    workspaceIds,
    paths: ["lan"],
    devicePublicKey: "test",
    expiresAt: now + 60_000,
    revokedAt: null,
  };
  return { kind: "device", grant };
}

function fixture(n = 1) {
  db = openDb(":memory:");
  const repo = new Repo(db, () => ({ primary: true, git: null, branch: "main", worktree: false, unavailable: null }));
  db.exec(`INSERT INTO projects(id,name,personal,created_at) VALUES ('p','Project',0,0);
    INSERT INTO workspaces(id,project_id,host_id,name,path,archived,created_at)
      VALUES ('w','p','h','Workspace','/w',0,0), ('hidden','p','h','Private','/hidden',0,0);`);
  const seed = db.prepare(
    "INSERT INTO agents(id,workspace_id,title,executor,has_error,updated_at,data) VALUES (?,?,?,'fake',?,?,?)",
  );
  db.transaction(() => {
    for (let i = 1; i <= n + 1; i++) {
      const id = `a${i}`,
        workspaceId = i > n ? "hidden" : "w",
        title = `Session ${i}`;
      const updatedAt = now - 86_400_000 + i;
      seed.run(
        id,
        workspaceId,
        title,
        i % 2,
        updatedAt,
        JSON.stringify({
          id,
          title,
          workspaceId,
          updatedAt,
          createdAt: updatedAt - 1,
          executor: "fake",
          state: "idle",
          forkOf: null,
          nativeRef: null,
          attention: null,
          pinned: false,
          archived: false,
          parentId: null,
          model: null,
        }),
      );
      db.prepare("INSERT INTO turns(id,agent_id,idx,data) VALUES (?,?,1,?)").run(
        `t${i}`,
        id,
        JSON.stringify({
          id: `t${i}`,
          agentId: id,
          index: 1,
          status: "completed",
          startedAt: updatedAt,
          endedAt: updatedAt,
          message: null,
        }),
      );
    }
  })();
  const live: Item[] = [];
  let time = now;
  indexer = new ConversationSearchIndexer({ db, repo });
  const history = new HistoryService({
    repo,
    db,
    indexer,
    hostId: "h",
    hostName: "Host",
    executors: { info: () => ({ name: "Fake" }) } as unknown as Executors,
    agentAccess: {} as AgentAccessService,
    getLiveItems: () => live,
    now: () => time,
  });
  service = history;
  return {
    history,
    repo,
    live,
    advance: (ms: number) => {
      time += ms;
    },
  };
}

it("reuses one authorized aggregation across five pages of short, structured, excluded and error searches", () => {
  const { repo, history, advance } = fixture(48);
  repo.setHistoryIndexerHook(indexer.createRepoHook());
  repo.write(() => {
    for (let i = 1; i <= 49; i++) {
      repo.saveItem({
        id: `item${i}`,
        turnId: `t${i}`,
        agentId: `a${i}`,
        createdAt: now + i,
        order: 1,
        kind: "agent_message",
        streaming: false,
        text: i % 4 ? "中文 content" : "中文 排",
      });
    }
  });
  const actor = device("w");
  const totals = vi.spyOn(repo, "turnUsageTotals");
  const reads = vi.spyOn(db, "stmt");
  for (const [q, count] of [
    ["中文", 48],
    ["文", 48],
    ["state:idle", 48],
    ["中文 -排", 36],
    ["has:error", 24],
  ] as const) {
    // Uncached, full traversal exercises the same filters without using a cached page or cursor.
    const golden = db.transaction(() => history.search({ q, limit: 100 }, actor))();
    expect(golden.totalHits).toBe(count);
    expect(golden.hits.every((h) => h.session.workspaceId === "w")).toBe(true);
    totals.mockClear();
    reads.mockClear();
    let cursor: string | null = null;
    const hits = [];
    for (let i = 0; i < 5; i++) {
      const result = history.search({ q, limit: 4, ...(cursor ? { cursor } : {}) }, actor);
      expect(result.totalHits).toBe(count);
      expect(result.facets).toEqual(golden.facets);
      hits.push(...result.hits);
      cursor = result.nextCursor;
      expect(cursor).toBeTruthy();
    }
    expect(hits).toEqual(golden.hits.slice(0, 20));
    expect(totals).toHaveBeenCalledTimes(1);
    expect(totals.mock.calls[0]?.[0]).toHaveLength(48);
    expect(reads.mock.calls.filter(([sql]) => sql.includes("WITH recent AS MATERIALIZED"))).toHaveLength(
      q.includes("文") ? 1 : 0,
    );
    if (process.env.RAMULUS_TEST_COUNTS)
      console.info("history", {
        q,
        total: count,
        aggregations: totals.mock.calls.length,
        statements: reads.mock.calls.length,
      });
  }
  const a = history.search({ q: "文", limit: 1 }, actor);
  expect(a.facets.byTime.day).toBe(48);
  const first = a.hits[0];
  if (first) first.session.title = "mutated";
  advance(2);
  const b = history.search({ q: "文", limit: 1 }, actor);
  expect(b.facets.byTime.day).toBe(47);
  expect(b.hits[0]?.session.title).not.toBe("mutated");
  expect(history.search({ q: "文" }, device()).totalHits).toBe(0);
  expect(history.search({ q: "文" }, device("hidden")).hits.map((hit) => hit.session.agentId)).toEqual(["a49"]);
  repo.write(() => repo.deleteItem("a49", "item49"));
  expect(history.search({ q: "文" }, device("hidden")).totalHits).toBe(0);
  expect(history.search({ q: "文" }, actor).totalHits).toBe(48);
});

it("reuses the scoped index above 20k sessions and fills only the current page's agent details", () => {
  const { repo, history } = fixture();
  // a1 and these rows are visible. a2 belongs to a different workspace.
  db.prepare(`WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM numbers WHERE n<20000),
    entries AS (SELECT n, 'extra-'||n AS id,
      CASE WHEN n>32 THEN 'Session' WHEN n%4=0 THEN '中文 排' ELSE '中文' END AS title, ?-n AS updated
      FROM numbers)
    INSERT INTO agents(id,workspace_id,title,executor,has_error,updated_at,data)
    SELECT e.id,'w',e.title,'fake',e.n%2,e.updated,
      json_set(a.data,'$.id',e.id,'$.title',e.title,'$.updatedAt',e.updated,
        '$.nativeRef',json_object('executor','fake','nativeId',e.id),'$.profile','test','$.pinned',json('true'))
    FROM entries e CROSS JOIN agents a WHERE a.id='a1'`).run(now);
  const actor = device("w");
  const totals = vi.spyOn(repo, "turnUsageTotals");
  const reads = vi.spyOn(db, "stmt");
  for (const [q, total] of [
    ["state:idle", 20_001],
    ["中文 -排", 24],
  ] as const) {
    // A transaction bypasses the cache and reads complete agent summaries.
    const golden = db.transaction(() => history.search({ q, limit: 20 }, actor))();
    expect(golden.totalHits).toBe(total);
    expect(golden.hits[0]?.session).toMatchObject({
      agentId: "extra-1",
      nativeRef: { executor: "fake", nativeId: "extra-1" },
      pinned: true,
      profile: "test",
    });
    totals.mockClear();
    reads.mockClear();
    let cursor: string | null = null;
    const hits = [];
    for (let i = 0; i < 5; i++) {
      const page = history.search({ q, limit: 4, ...(cursor ? { cursor } : {}) }, actor);
      expect(page.totalHits).toBe(total);
      expect(page.facets).toEqual(golden.facets);
      hits.push(...page.hits);
      cursor = page.nextCursor;
      expect(cursor).toBeTruthy();
    }
    expect(hits).toEqual(golden.hits);
    expect(totals).toHaveBeenCalledTimes(1);
    expect(totals.mock.calls[0]?.[0]).toHaveLength(20_001);
    expect(reads.mock.calls.filter(([sql]) => sql.includes("CROSS JOIN agents a"))).toHaveLength(5);
  }
  const query = { q: "has:error", limit: 1 };
  expect(history.search(query, actor).totalHits).toBe(10_001);
  expect(totals).toHaveBeenCalledTimes(1);
  db.exec("UPDATE agents SET has_error=0 WHERE id='extra-1'");
  expect(history.search(query, actor).totalHits).toBe(10_000);
  expect(totals).toHaveBeenCalledTimes(2);
  expect(history.search(query, device()).totalHits).toBe(0);
  expect(history.search({ q: "state:idle" }, device("hidden")).hits.map((h) => h.session.agentId)).toEqual(["a2"]);
}, 30_000);

it("counts all 50k matches, creates only the returned snippets and cancels superseded searches", async () => {
  const { repo, history } = fixture();
  db.exec(`WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM numbers WHERE n<50000)
    INSERT INTO items(id,agent_id,turn_id,kind,data)
    SELECT 'm'||n,'a1','t1','note',json_object('id','m'||n,'agentId','a1','turnId','t1','kind','note',
      'order',50001-n,'createdAt',n,'text',case when n=1 then 'needle needle final'
        when n%128=0 then printf('%01024d needle needle',n) else 'needle needle' end)
    FROM numbers`);
  const allItems = vi.spyOn(repo, "items");
  const allTurns = vi.spyOn(repo, "turns");
  const counts = { batches: 0, items: 0, bytes: 0, snippets: 0, windows: 0, maxCandidateChars: 0 };
  const published: string[] = [];
  const requests = [];
  for (let i = 0; i < 10; i++) {
    const controller = new AbortController();
    const q = i === 9 ? "needle" : `need${i}`;
    const search = history
      .searchConversation(
        "a1",
        {
          q,
          signal: controller.signal,
          limit: 7,
          ...(i === 9 ? { counts } : {}),
        },
        operator,
      )
      .then((value) => {
        published.push(value.query);
        return value;
      });
    requests.push(search);
    if (i !== 9) {
      await setImmediate();
      controller.abort();
      await expect(search).rejects.toMatchObject({ name: "AbortError" });
    }
  }
  const result = await requests.at(-1);
  expect(published).toEqual(["needle"]);
  expect(result).toMatchObject({ totalItems: 50_000, totalOccurrences: 100_000, truncated: true });
  expect(result?.hits.map((h) => h.itemId)).toEqual(Array.from({ length: 7 }, (_, i) => `m${50_000 - i}`));
  const expected = extractSnippetWithHighlights("needle needle", ["needle"]);
  expect(result?.hits[0]).toMatchObject({
    snippet: expected.text,
    highlights: expected.highlights,
    matchCountInItem: 2,
  });
  // Every row temporarily wins. Even the long losing messages must never
  // reach the window builder, independently of the final highlight count.
  expect(counts).toMatchObject({
    items: 50_000,
    snippets: 7,
    windows: 7,
    maxCandidateChars: "needle needle".length,
    batches: Math.ceil(50_000 / 256),
  });
  if (process.env.RAMULUS_TEST_COUNTS) console.info("conversation", counts);
  counts.snippets = 0;
  counts.windows = 0;
  const last = await history.searchConversation("a1", { q: "needle", page: "last", limit: 1, counts }, operator);
  expect(last).toMatchObject({ offset: 49_999, totalItems: 50_000, totalOccurrences: 100_000 });
  expect(counts).toMatchObject({ snippets: 1, windows: 1 });
  expect(last.hits[0]).toMatchObject({ itemId: "m1", turnIndex: 1, turnId: "t1" });
  expect(allTurns).not.toHaveBeenCalled();
  expect(allItems).not.toHaveBeenCalled();
}, 30_000);

it("finds finalized message tails across pages with bounded history columns and candidate text", async () => {
  const { history, repo, live } = fixture();
  const base = { agentId: "a1", turnId: "t1", createdAt: 1 };
  const limit = 32 * 1024;
  const q = "末字";
  const prefix = "文".repeat(limit - q.length);
  const reply = {
    ...base,
    kind: "agent_message",
    streaming: false,
    id: "reply",
    order: 2,
    text: `${prefix}文${q}`,
  } as const;
  const prompt = {
    ...base,
    kind: "user_message" as const,
    id: "prompt",
    order: 1,
    mentions: [],
    text: prefix + q,
  };
  const note = { ...base, kind: "note" as const, id: "note", order: 3, text: q + prefix.repeat(4) + q };
  repo.write(() => {
    repo.saveItem(prompt);
    repo.saveItem(reply);
    repo.saveItem(note);
  });
  expect(extractItemSearchDoc(prompt).content).toBe(prompt.text);
  expect(extractItemSearchDoc(reply).content).toHaveLength(limit);
  expect(extractItemSearchDoc(reply).content).not.toContain(q);
  const counts = { batches: 0, items: 0, bytes: 0, snippets: 0, maxCandidateChars: 0 };
  const params = { q, scope: "messages", page: "after", anchorItemId: "prompt", limit: 1 } as const;
  live.push({ ...reply, streaming: true });
  const streaming = await history.searchConversation("a1", params, operator);
  live.length = 0;
  const final = await history.searchConversation("a1", { ...params, counts }, operator);
  expect(final).toEqual(streaming);
  expect(final).toMatchObject({
    offset: 1,
    totalItems: 3,
    totalOccurrences: 4,
    hits: [{ itemId: "reply", matchCountInItem: 1 }],
  });
  const expected = extractSnippetWithHighlights(reply.text, [q]);
  expect(final.hits[0]).toMatchObject({ snippet: expected.text, highlights: expected.highlights });
  expect(counts.snippets).toBe(1);
  expect(counts.maxCandidateChars).toBeGreaterThan(0);
  expect(counts.maxCandidateChars).toBeLessThanOrEqual(880);
  const last = await history.searchConversation("a1", { q, page: "last", limit: 1 }, operator);
  expect(last).toMatchObject({ offset: 2, hits: [{ itemId: "note", matchCountInItem: 2 }] });
});

it("sanitizes long bodies before matching and keeps the first highlighted term in a bounded window", async () => {
  const { history, repo } = fixture();
  const prefix = "A".repeat(40_000);
  const q = "longterm".repeat(80);
  const base = { agentId: "a1", turnId: "t1", createdAt: 1, streaming: false };
  const reasoning = { ...base, kind: "reasoning" as const, id: "r", order: 2, text: `${prefix} ${q}` };
  repo.write(() => {
    repo.saveItem({
      ...base,
      kind: "agent_message",
      id: "m",
      order: 1,
      text: `${prefix} data:image/png;base64,${"B".repeat(128)} \x1b[32mtail\x1b[0mword`,
    });
    repo.saveItem(reasoning);
  });
  const find = (q: string) => history.searchConversation("a1", { q }, operator);
  expect((await find("B".repeat(64))).totalItems).toBe(0);
  expect((await find("tailword")).hits[0]?.snippet).toContain("[DATA_URI_OMITTED] tailword");
  expect(extractItemSearchDoc(reasoning).aux).toHaveLength(3072);
  const long = await find(q);
  expect(long.totalOccurrences).toBe(1);
  expect(long.hits[0]?.snippet.length).toBeLessThanOrEqual(222);
  expect(long.hits[0]?.highlights.length).toBeGreaterThan(0);
  expect((await find(`${q}absent`)).totalItems).toBe(0);
});

it("counts adjacent and high-frequency matches across pages independently of highlight limits", async () => {
  const { history, repo } = fixture();
  const base = { kind: "note", agentId: "a1", turnId: "t1", createdAt: 1 } as const;
  repo.write(() => {
    repo.saveItem({ ...base, id: "first", order: 1, text: "ok ".repeat(101) });
    repo.saveItem({ ...base, id: "second", order: 2, text: "oKOK".repeat(151) });
  });
  const counts = { batches: 0, items: 0, bytes: 0, snippets: 0 };
  const first = await history.searchConversation("a1", { q: "ok", limit: 1, page: "first", counts }, operator);
  expect(first).toMatchObject({ totalItems: 2, totalOccurrences: 403, hits: [{ matchCountInItem: 101 }] });
  expect(counts.snippets).toBe(1);
  const last = await history.searchConversation("a1", { q: "ok", limit: 1, page: "last" }, operator);
  expect(last).toMatchObject({ offset: 1, totalOccurrences: 403, hits: [{ matchCountInItem: 302 }] });
});

it("counts all multi-term occurrences, sharing overlaps but keeping adjacent matches", async () => {
  const { history, repo } = fixture();
  repo.write(() => {
    repo.saveItem({
      kind: "note",
      agentId: "a1",
      turnId: "t1",
      id: "many",
      order: 1,
      createdAt: 1,
      text: "中文中文 / ok ".repeat(160),
    });
  });
  const result = await history.searchConversation("a1", { q: "ok 文 中文" }, operator);
  expect(result).toMatchObject({ totalItems: 1, totalOccurrences: 480, hits: [{ matchCountInItem: 480 }] });
});

it("pages both ways across equal sort keys and recalculates the anchor rank on a concurrent write", async () => {
  const { history, repo } = fixture();
  const note = (i: number): Item => ({
    kind: "note",
    agentId: "a1",
    turnId: "t1",
    id: `same-${i}`,
    text: "hit hit",
    order: 2,
    createdAt: 1,
  });
  repo.write(() => {
    for (let i = 0; i < 405; i++) repo.saveItem(note(i));
    repo.saveItem({ ...note(405), agentId: "a2", turnId: "t2" });
  });
  const app = new Hono<{ Variables: Record<string, unknown> }>();
  const actor = device("w");
  registerHistoryRoutes(app, { history } as HostInstance, {
    canDeliverConversation: async () => true,
    grantOf: () => (actor.kind === "device" ? actor.grant : null),
    agentPrincipalOf: () => null,
    fail: (c, status, code, message) => c.json({ error: { code, message } }, status),
  });
  const client = createHostClient({
    baseUrl: "http://host",
    fetch: async (input, init) => app.fetch(new Request(input, init)),
  });
  const read = (page: "first" | "last" | "after" | "before" | "at", anchorItemId?: string) =>
    client.searchConversation!("a1", "hit", { page, ...(anchorItemId ? { anchorItemId } : {}) });
  const first = await read("first");
  const middle = await read("after", "same-199");
  const end = await read("after", "same-399");
  expect([first.offset, middle.offset, end.offset]).toEqual([0, 200, 400]);
  const ids = Array.from({ length: 405 }, (_, i) => `same-${i}`);
  expect([first, middle, end].flatMap((p) => p.hits.map((h) => h.itemId))).toEqual(ids);
  const counts = { batches: 0, items: 0, bytes: 0, windows: 0, snippets: 0 };
  const all = await history.searchConversation("a1", { q: "hit", limit: 500, counts }, actor);
  expect(all.hits.map((hit) => hit.itemId)).toEqual(ids);
  expect(counts).toMatchObject({ batches: 2, windows: ids.length, snippets: ids.length });
  expect(end).toMatchObject({ totalItems: 405, totalOccurrences: 810 });
  const last = await read("last");
  const previous = await read("before", "same-205");
  const start = await read("before", "same-5");
  expect([start.offset, previous.offset, last.offset]).toEqual([0, 5, 205]);
  expect([start, previous, last].flatMap((p) => p.hits.map((h) => h.itemId))).toEqual(ids);
  expect(await read("at", "same-404")).toMatchObject({ offset: 404, hits: [{ itemId: "same-404" }] });
  await expect(read("after", "same-405")).rejects.toMatchObject({ status: 409, code: "search_anchor_gone" });
  // Start the scan synchronously so the insertion lands after its high-water mark.
  const pending = history.searchConversation("a1", { q: "hit", page: "after", anchorItemId: "same-199" }, actor);
  repo.write(() => repo.saveItem({ ...note(406), order: 1 }));
  const shifted = await pending;
  expect(shifted.offset).toBe(201);
  expect(shifted.hits[0]?.itemId).toBe("same-200");
  repo.write(() => repo.deleteItem("a1", "same-199"));
  await expect(read("after", "same-199")).rejects.toMatchObject({ status: 409, code: "search_anchor_gone" });
});

it("restarts a search on concurrent changes before generating snippets", async () => {
  const { history, repo } = fixture();
  const old: Item = { id: "old", agentId: "a1", turnId: "t1", order: 1, createdAt: 0, kind: "note", text: "match" };
  repo.write(() => repo.saveItem(old));
  const counts = { batches: 0, items: 0, bytes: 0, snippets: 0 };
  const request = history.searchConversation("a1", { q: "match", counts }, operator);
  repo.write(() => {
    repo.deleteItem("a1", "old");
    repo.saveItem({ ...old, id: "replacement", text: "match match" });
  });
  const result = await request;
  expect(result.hits.map((hit) => hit.itemId)).toEqual(["replacement"]);
  expect(result.totalOccurrences).toBe(2);
  expect(counts).toMatchObject({ snippets: 1, windows: 1, batches: 2 });
});

it("selects only the final page across shuffled ranks, ties and a live anchor", async () => {
  const { history, repo, live } = fixture();
  const rows = Array.from({ length: 83 }, (_, i) => ({
    kind: "note" as const,
    agentId: "a1",
    turnId: i % 3 ? "t1" : "t3",
    id: `n${i}`,
    order: (i * 11) % 13,
    createdAt: i,
    text: `match ${i}`,
  }));
  repo.write(() => {
    repo.saveTurn({ id: "t3", agentId: "a1", index: 3, startedAt: 0, endedAt: 1, status: "completed", message: null });
    for (const row of rows) repo.saveItem(row);
  });
  const anchor = { ...rows[1]!, order: 8, text: "match match live" };
  live.push(anchor);
  // Stable sort preserves insertion (rowid) order among equal turn/order pairs.
  const ordered = rows
    .map((row) => (row.id === anchor.id ? anchor : row))
    .sort((a, b) => a.turnId.localeCompare(b.turnId) || a.order - b.order);
  const at = ordered.indexOf(anchor);
  const limit = 6;
  for (const [page, offset] of [
    ["first", 0],
    ["before", at - limit],
    ["at", at],
    ["after", at + 1],
    ["last", rows.length - limit],
  ] as const) {
    const counts = { batches: 0, items: 0, bytes: 0, windows: 0, snippets: 0 };
    const result = await history.searchConversation(
      "a1",
      { q: "match", limit, page, counts, ...(page === "first" || page === "last" ? {} : { anchorItemId: anchor.id }) },
      operator,
    );
    expect(result).toMatchObject({ offset, totalItems: rows.length, totalOccurrences: rows.length + 1 });
    expect(result.hits.map((hit) => [hit.itemId, hit.snippet])).toEqual(
      ordered.slice(offset, offset + limit).map((row) => [row.id, row.text]),
    );
    expect(counts).toMatchObject({ snippets: limit, windows: limit });
  }
});

it("cancels before and between page reads with oversized bodies", async () => {
  const { history, repo } = fixture();
  const note = {
    kind: "note",
    agentId: "a1",
    turnId: "t1",
    createdAt: 1,
    text: `${"x".repeat(512 * 1024)} match`,
  } as const;
  repo.write(() => {
    repo.saveItem({ ...note, id: "big-1", order: 1 });
    repo.saveItem({ ...note, id: "big-2", order: 2 });
  });
  for (const windows of [0, 1]) {
    const controller = new AbortController();
    const counts = { batches: 0, items: 0, bytes: 0, windows: 0, snippets: 0 };
    const request = history.searchConversation("a1", { q: "match", signal: controller.signal, counts }, operator);
    // Each scan batch drains its iterator before giving the next tick to the caller.
    await setImmediate();
    await setImmediate();
    if (windows) await setImmediate();
    controller.abort();
    await expect(request).rejects.toMatchObject({ name: "AbortError" });
    expect(counts).toMatchObject({ items: 2, batches: 2, windows, snippets: 0 });
  }
});

it("rechecks a checkpoint that changes after ranking without advancing the event sequence", async () => {
  const { history, repo } = fixture();
  const note = { kind: "note", agentId: "a1", turnId: "t1", id: "m", createdAt: 1, order: 1, text: "match" } as const;
  repo.write(() => repo.saveItem(note));
  const version = repo.agentLastSeq("a1");
  const counts = { batches: 0, items: 0, bytes: 0, windows: 0, snippets: 0 };
  const request = history.searchConversation("a1", { q: "match", counts }, device("w"));
  await setImmediate();
  repo.checkpointItem({ ...note, text: "match match changed" });
  expect(repo.agentLastSeq("a1")).toBe(version);
  expect(await request).toMatchObject({
    totalOccurrences: 2,
    hits: [{ itemId: "m", matchCountInItem: 2, snippet: "match match changed" }],
  });
  expect(counts).toMatchObject({ batches: 2, windows: 1, snippets: 1 });
});

it("never fills an authorized page from an item ID reassigned to another conversation", async () => {
  const { history, repo } = fixture();
  const note = { kind: "note", agentId: "a1", turnId: "t1", id: "m", createdAt: 1, order: 1, text: "match" } as const;
  repo.write(() => repo.saveItem(note));
  const counts = { batches: 0, items: 0, bytes: 0, windows: 0, snippets: 0 };
  const request = history.searchConversation("a1", { q: "match", counts }, device("w"));
  await setImmediate();
  // Keep the rowid and event watermark unchanged to exercise the page's owner check.
  db.exec(`UPDATE items SET agent_id='a2', turn_id='t2',
    data=json_set(data,'$.agentId','a2','$.turnId','t2','$.text','match private') WHERE id='m'`);
  expect(await request).toMatchObject({ totalItems: 0, totalOccurrences: 0, hits: [] });
  expect(counts).toMatchObject({ windows: 0, snippets: 0 });
});

it.each(["旧正文", "新正文", "edit"])("preselects the same tool diff fields as the index for %s", async (q) => {
  const { history, repo } = fixture();
  repo.write(() => {
    for (const [order, patch] of [" \t\n ", "+actual patch"].entries()) {
      repo.saveItem({
        id: `diff-${order}`,
        agentId: "a1",
        turnId: "t1",
        order: order + 1,
        createdAt: 1,
        kind: "tool_call",
        toolKind: "read",
        status: "completed",
        title: "change",
        callId: `call-${order}`,
        output: "",
        input: null,
        diffs: [{ path: "file.txt", patch, oldText: "旧正文", newText: "新正文" }],
        locations: [],
        exitCode: 0,
      });
    }
  });
  const result = await history.searchConversation("a1", { q, scope: "tools" }, device("w"));
  const expected = q === "edit" ? ["diff-0", "diff-1"] : ["diff-0"];
  expect(result.hits.map((hit) => hit.itemId)).toEqual(expected);
  expect(result.totalItems).toBe(expected.length);
  expect(result.totalOccurrences).toBe(expected.length);
});

it("keeps tool visibility, live text, navigation order and authorization through the route", async () => {
  const { history, repo, live } = fixture();
  const base = { agentId: "a1", turnId: "t1", order: 1, createdAt: 1 };
  const tool = {
    ...base,
    id: "read",
    kind: "tool_call",
    toolKind: "read",
    status: "completed",
    title: "log",
    callId: "call",
    output: "needle",
    input: null,
    diffs: [],
    locations: [],
    exitCode: 0,
  } as const;
  repo.write(() => {
    repo.saveTurn({ id: "t3", agentId: "a1", index: 3, startedAt: 0, endedAt: 1, status: "completed", message: null });
    repo.saveItem({ ...base, id: "live", kind: "agent_message", turnId: "t3", text: "saved", streaming: true });
    repo.saveItem({ ...tool, diffs: [], locations: [] });
    repo.saveItem({ ...tool, id: "error", diffs: [], locations: [], status: "failed", exitCode: 1 });
  });
  live.push({ ...base, id: "live", kind: "agent_message", turnId: "t3", text: "needle latest", streaming: true });
  for (const [scope, expected] of [
    ["all", ["error", "live"]],
    ["tools", ["error"]],
    ["errors", ["error"]],
    ["messages", ["live"]],
    ["reasoning", []],
  ] as const) {
    const res = await history.searchConversation("a1", { q: "needle", scope }, device("w"));
    expect(res.hits.map((h) => h.itemId)).toEqual(expected);
    if (scope === "messages") expect(res.hits[0]?.turnIndex).toBe(3);
  }
  await expect(history.searchConversation("a1", { q: "needle" }, device("hidden"))).rejects.toMatchObject({
    code: "not_found",
  });
  const app = new Hono<{ Variables: Record<string, unknown> }>();
  let allowed = true;
  registerHistoryRoutes(app, { history } as HostInstance, {
    canDeliverConversation: async () => allowed,
    grantOf: () => null,
    agentPrincipalOf: () => null,
    fail: (c, status, code) => c.json({ code }, status),
  });
  const path = "/api/agents/a1/search?q=needle&scope=messages";
  expect(await (await app.request(path)).json()).toMatchObject({
    totalItems: 1,
    hits: [{ itemId: "live", turnIndex: 3 }],
  });
  const legacy = await (await app.request(path)).json();
  expect(legacy).not.toHaveProperty("offset");
  const paged = "/api/agents/a1/search?q=needle&scope=all&limit=1";
  expect(await (await app.request(`${paged}&page=last`)).json()).toMatchObject({
    offset: 1,
    totalItems: 2,
    hits: [{ itemId: "live" }],
  });
  expect(await (await app.request(`${paged}&page=before&anchorItemId=live`)).json()).toMatchObject({
    offset: 0,
    totalItems: 2,
    hits: [{ itemId: "error" }],
  });
  for (const suffix of ["&page=bogus", "&page=before", "&page=first&anchorItemId=live", "&anchorItemId=live"]) {
    expect((await app.request(paged + suffix)).status).toBe(400);
  }
  expect((await app.request(`${path}&page=after&anchorItemId=error`)).status).toBe(409);
  const pending = app.request(`${paged}&page=after&anchorItemId=error`);
  allowed = false;
  expect((await pending).status).toBe(403);
});

it("keeps previews and snippets scoped when an old index points at a reused item ID", () => {
  const { repo, history } = fixture();
  const original: Item = {
    kind: "agent_message",
    id: "reused",
    agentId: "a1",
    turnId: "t1",
    order: 1,
    createdAt: now,
    streaming: false,
    text: "original",
  };
  // Simulate stale metadata while the derived index awaits repair.
  repo.write(() => repo.saveItem(original));
  indexer.indexItem(original);
  repo.write(() => {
    repo.deleteItem("a1", original.id);
    repo.saveItem({ ...original, agentId: "a2", turnId: "t2", text: "私密" });
  });
  const actor = device("w");
  expect(history.search({ q: "私密" }, actor).totalHits).toBe(0);
  expect(history.search({ q: "state:idle" }, actor).hits[0]?.session.preview).toBeNull();
  expect(JSON.stringify(history.search({ q: "original" }, actor))).not.toContain("私密");
});

it("keeps short reasoning and tool output filters independent across cached reads", () => {
  const { repo, history } = fixture();
  repo.setHistoryIndexerHook(indexer.createRepoHook());
  const base = { agentId: "a1", turnId: "t1", createdAt: now };
  repo.write(() => {
    repo.saveItem({ ...base, id: "think", order: 1, kind: "reasoning", streaming: false, text: "推理" });
    repo.saveItem({
      ...base,
      id: "tool",
      order: 2,
      kind: "tool_call",
      callId: "call",
      title: "运行 build",
      toolKind: "execute",
      status: "completed",
      output: "推理 运行 报告 build result excluded-marker",
      input: null,
      exitCode: 0,
      locations: [{ path: "报告/result.txt", line: null }],
      diffs: [],
    });
  });
  const read = (includeReasoning: boolean, includeToolOutput: boolean) =>
    history
      .search({ q: "推理", includeReasoning, includeToolOutput }, device("w"))
      .hits.flatMap((hit) => hit.snippets.map((s) => s.itemId));
  expect(read(true, false)).toEqual(["think"]);
  expect(read(false, true)).toEqual(["tool"]);
  expect(read(false, false)).toEqual([]);
  expect(read(true, true).sort()).toEqual(["think", "tool"]);
  expect(read(true, false)).toEqual(["think"]);
  // Split terms between the title and path. Rehydration must not prefer the
  // excluded output even when that single column contains every term.
  for (const q of ["运行 报告", "build result"]) {
    const snippet = (includeToolOutput: boolean) =>
      history.search({ q, includeToolOutput }, device("w")).hits[0]?.snippets[0]?.text;
    expect(snippet(false)).toBe("运行 build");
    expect(snippet(false)).toBe("运行 build");
    expect(snippet(true)).toContain("excluded-marker");
  }
  const mixed = (includeReasoning: boolean, includeToolOutput: boolean) =>
    history.search({ q: "build 推理", includeReasoning, includeToolOutput }, device("w")).totalHits;
  expect(mixed(false, false)).toBe(0);
  expect(mixed(true, false)).toBe(1);
  expect(mixed(false, true)).toBe(1);
});

it("expires an idle search base and stops pending scans before Host storage closes", async () => {
  const { history, repo } = fixture();
  const totals = vi.spyOn(repo, "turnUsageTotals");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const search = () => history.search({ q: "state:idle" }, operator);
    search();
    vi.advanceTimersByTime(59_999);
    search();
    expect(totals).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    search();
    expect(totals).toHaveBeenCalledTimes(2);
    repo.write(() =>
      repo.saveItem({
        id: "note",
        agentId: "a1",
        turnId: "t1",
        kind: "note",
        text: "match",
        createdAt: now,
        order: 1,
      }),
    );
    const batches = vi.spyOn(repo, "conversationSearchBatch");
    const read = history.searchConversation("a1", { q: "match" }, operator);
    history.dispose();
    await expect(read).rejects.toMatchObject({ name: "AbortError" });
    expect(batches).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
