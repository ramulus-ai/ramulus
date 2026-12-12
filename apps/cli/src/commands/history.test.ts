import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveBuiltinsDir, validatePackageDirectory } from "@ramulus/profile";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../cli.ts";
import { EXIT_AUTH, EXIT_NOT_FOUND, EXIT_OK, EXIT_USAGE } from "../framework/envelope.ts";
import { normalizeExportSessionKey, parseHistorySessionTarget } from "./history.ts";

const tempDirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
  while (tempDirs.length) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

interface MockRouteResult {
  status?: number;
  headers?: Record<string, string>;
  body?: unknown;
  rawText?: string;
}

async function startMockHistoryHost(
  handler: (
    req: IncomingMessage,
    pathname: string,
    search: URLSearchParams,
    body: unknown,
  ) => MockRouteResult | Promise<MockRouteResult>,
): Promise<{ baseUrl: string; home: string; env: NodeJS.ProcessEnv; close: () => Promise<void> }> {
  const home = mkdtempSync(join(tmpdir(), "ramulus-cli-hist-"));
  tempDirs.push(home);
  mkdirSync(join(home, "host"), { recursive: true });
  writeFileSync(join(home, "host", "token"), "op-history-token\n", "utf8");

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const rawBody = Buffer.concat(chunks).toString("utf8");
    const parsedBody = rawBody ? JSON.parse(rawBody) : null;

    const result = await handler(req, url.pathname, url.searchParams, parsedBody);
    res.setHeader("x-ramulus-host-id", "host-hist-1");
    res.setHeader("x-ramulus-data-epoch", "epoch-7");
    const status = result.status ?? 200;
    const headers: Record<string, string> = {
      "content-type": result.rawText !== undefined ? "text/markdown; charset=utf-8" : "application/json",
      ...result.headers,
    };
    res.writeHead(status, headers);
    if (result.rawText !== undefined) {
      res.end(result.rawText);
    } else {
      res.end(JSON.stringify(result.body ?? {}));
    }
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  const close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  cleanups.push(close);
  return {
    baseUrl,
    home,
    env: { RAMULUS_HOME: home, RAMULUS_HOST_URL: baseUrl },
    close,
  };
}

function emptyFacets() {
  return {
    total: 0,
    byTime: { all: 0, day: 0, yesterday: 0, week: 0, month: 0, older: 0 },
    byLifecycle: { active: 0, archived: 0 },
    byProject: [],
    byWorkspace: [],
    byExecutor: [],
    byHost: [],
  };
}

function makeSession(overrides: Record<string, unknown> = {}) {
  const now = Date.UTC(2026, 11, 3, 8, 30, 0);
  return {
    key: "ramulus:a-100",
    origin: "ramulus",
    hostId: "host-hist-1",
    hostName: "Local Host",
    projectId: "p-1",
    projectName: "Ramulus",
    workspaceId: "ws-1",
    workspaceName: "ramulus",
    workspacePath: "/work/ramulus",
    branch: "main",
    repoKey: "0123456789abcdef",
    agentId: "a-100",
    nativeRef: null,
    title: "Fix SQLite lock timeout",
    preview: "Investigate busy_timeout handling in repo.ts",
    executor: "codex",
    model: "gpt-6-luna",
    state: "idle",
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
    turnCount: 12,
    inputTokens: 12000,
    outputTokens: 3200,
    costUsd: 0.14,
    modifiedFiles: ["apps/host/src/storage/repo.ts"],
    flags: ["diff", "tool"],
    createdAt: now - 3_600_000,
    updatedAt: now,
    ...overrides,
  };
}

function makeStatus(overrides: Record<string, unknown> = {}) {
  return {
    ramulusIndexedDocs: 420,
    ramulusIndexedAgents: 35,
    reindexing: false,
    lastReindexAt: Date.UTC(2026, 11, 2, 22, 0, 0),
    lastError: null,
    ...overrides,
  };
}

describe("history session key parsing", () => {
  it("parses ramulus keys, ramulus://agent URIs, and bare agentId keys while rejecting native keys", () => {
    expect(parseHistorySessionTarget("ramulus:a-123")).toEqual({ kind: "ramulus", agentId: "a-123" });
    expect(parseHistorySessionTarget("a-123")).toEqual({ kind: "ramulus", agentId: "a-123" });
    expect(parseHistorySessionTarget("ramulus://agent/a-123")).toEqual({ kind: "ramulus", agentId: "a-123" });

    expect(normalizeExportSessionKey("a-123")).toBe("ramulus:a-123");
    expect(normalizeExportSessionKey("ramulus:a-123")).toBe("ramulus:a-123");

    for (const bad of ["", "ramulus:", "native:host-1:claude:sess-9", "native:claude:sess-42", ":missing"]) {
      expect(() => parseHistorySessionTarget(bad), `bad key "${bad}"`).toThrow();
    }
  });
});

describe("ramulus history CLI commands & upgraded agent search", () => {
  it("exposes progressive help, catalog, and schema for the history command family", async () => {
    const famHelp = await runCli(["history", "--help"], {});
    expect(famHelp.exitCode).toBe(EXIT_OK);
    expect(famHelp.stdout).toContain("list");
    expect(famHelp.stdout).toContain("search");
    expect(famHelp.stdout).toContain("show");
    expect(famHelp.stdout).toContain("export");
    expect(famHelp.stdout).toContain("status");
    expect(famHelp.stdout).toContain("reindex");
    expect(famHelp.stdout).not.toContain("sync");

    const subHelp = await runCli(["history", "search", "--help"], {});
    expect(subHelp.exitCode).toBe(EXIT_OK);
    expect(subHelp.stdout).toContain("--no-aux");
    expect(subHelp.stdout).toContain("--include-aux");
    expect(subHelp.stdout).toContain("--branch");
    expect(subHelp.stdout).toContain("--file");

    const cat = await runCli(["commands", "history", "--json"], {});
    expect(cat.exitCode).toBe(EXIT_OK);
    const cmds = (JSON.parse(cat.stdout).data as { fullCommand: string }[]).map((c) => c.fullCommand);
    expect(cmds).toEqual([
      "history list",
      "history search",
      "history show",
      "history export",
      "history status",
      "history reindex",
    ]);
  });

  it("executes history list with filters, tabular rendering, nextCursor hint, and --json envelope", async () => {
    const seen: { pathname: string; params: Record<string, string> }[] = [];
    const mock = await startMockHistoryHost((_req, pathname, search) => {
      seen.push({ pathname, params: Object.fromEntries(search.entries()) });
      return {
        body: {
          items: [
            makeSession(),
            makeSession({
              key: "ramulus:a-200",
              agentId: "a-200",
              archived: true,
              executor: "claude",
              title: "Archived refactor session",
              turnCount: 5,
            }),
          ],
          nextCursor: "cur-next-9",
          facets: emptyFacets(),
          hostStates: [{ hostId: "host-hist-1", hostName: "Local Host", status: "online" }],
        },
      };
    });

    const textRes = await runCli(
      [
        "history",
        "list",
        "--bucket",
        "week",
        "--workspace",
        "ws-1",
        "--project",
        "p-1",
        "--branch",
        "main",
        "--executor",
        "claude",
        "--archived",
        "--has",
        "diff,error",
        "--has",
        "tool",
        "--sort",
        "turns",
        "--limit",
        "25",
        "--cursor",
        "cur-prev",
      ],
      mock.env,
    );
    expect(textRes.exitCode).toBe(EXIT_OK);
    expect(seen[0]?.pathname).toBe("/api/history/sessions");
    expect(seen[0]?.params).toMatchObject({
      bucket: "week",
      workspaceId: "ws-1",
      projectId: "p-1",
      branch: "main",
      executor: "claude",
      lifecycle: "archived",
      has: "diff,error,tool",
      sort: "turns",
      limit: "25",
      cursor: "cur-prev",
    });
    expect(textRes.stdout).toContain("ramulus:a-100");
    expect(textRes.stdout).toContain("[active]");
    expect(textRes.stdout).toContain("[archived]");
    expect(textRes.stdout).toContain("12t");
    expect(textRes.stdout).toContain("2026-12-03 08:30Z");
    expect(textRes.stdout).toContain("Next page: --cursor cur-next-9");

    const jsonRes = await runCli(["history", "list", "--active", "--json"], mock.env);
    expect(jsonRes.exitCode).toBe(EXIT_OK);
    const envJson = JSON.parse(jsonRes.stdout) as {
      ok: boolean;
      schemaVersion: number;
      command: string;
      hostId: string;
      dataEpoch: string;
      data: { items: unknown[]; nextCursor: string };
    };
    expect(envJson.ok).toBe(true);
    expect(envJson.schemaVersion).toBe(1);
    expect(envJson.command).toBe("history list");
    expect(envJson.hostId).toBe("host-hist-1");
    expect(envJson.dataEpoch).toBe("epoch-7");
    expect(envJson.data.items).toHaveLength(2);
    expect(seen[1]?.params.lifecycle).toBe("active");
  });

  it("executes history search composing query + qualifiers + --no-aux and rendering indented snippets", async () => {
    const seen: Record<string, string>[] = [];
    const mock = await startMockHistoryHost((_req, pathname, search) => {
      if (pathname === "/api/history/search") {
        seen.push(Object.fromEntries(search.entries()));
        return {
          body: {
            query: search.get("q") ?? "",
            normalizedQuery: search.get("q") ?? "",
            hits: [
              {
                session: makeSession({ archived: true }),
                score: 9.4,
                matchCount: 2,
                matchedFields: ["diff", "assistant"],
                snippets: [
                  {
                    turnId: "t-4",
                    turnIndex: 4,
                    itemId: "i-4",
                    field: "diff",
                    text: "Updated busy_timeout to 5000ms in repo.ts",
                    highlights: [[8, 20]],
                    contextLabel: "apps/host/src/storage/repo.ts",
                    timestamp: Date.UTC(2026, 11, 3, 8, 25, 0),
                  },
                  {
                    turnId: "t-6",
                    turnIndex: 6,
                    itemId: "i-6",
                    field: "assistant",
                    text: "Verified SQLite lock retry tests pass under load.",
                    highlights: [[9, 20]],
                    contextLabel: null,
                    timestamp: Date.UTC(2026, 11, 3, 8, 28, 0),
                  },
                ],
              },
            ],
            nextCursor: "search-cur-2",
            totalHits: 1,
            truncated: true,
            facets: emptyFacets(),
            hostStates: [{ hostId: "host-hist-1", hostName: "Local Host", status: "online" }],
          },
        };
      }
      return { status: 404, body: { error: { code: "not_found", message: "missing" } } };
    });

    const res = await runCli(
      [
        "history",
        "search",
        "sqlite",
        "lock",
        "--file",
        "apps/host/src/storage/repo.ts",
        "--file",
        "dir/my file.ts",
        "--has",
        "diff",
        "--after",
        "7d",
        "--before",
        "2026-12-03",
        "--archived",
        "--branch",
        "main",
        "--sort",
        "relevance",
        "--no-aux",
        "--limit",
        "15",
        "--cursor",
        "c-1",
      ],
      mock.env,
    );
    expect(res.exitCode).toBe(EXIT_OK);
    expect(seen[0]).toMatchObject({
      q: 'sqlite lock file:apps/host/src/storage/repo.ts file:"dir/my file.ts"',
      has: "diff",
      after: "7d",
      before: "2026-12-03",
      lifecycle: "archived",
      branch: "main",
      sort: "relevance",
      includeReasoning: "0",
      includeToolOutput: "0",
      limit: "15",
      cursor: "c-1",
    });
    expect(res.stdout).toContain("ramulus:a-100");
    expect(res.stdout).toContain("[archived]");
    expect(res.stdout).toContain(
      "  #T4 [diff] (apps/host/src/storage/repo.ts) Updated busy_timeout to 5000ms in repo.ts",
    );
    expect(res.stdout).toContain("  #T6 [assistant] Verified SQLite lock retry tests pass under load.");
    expect(res.stdout).toContain("Next page: --cursor search-cur-2");

    const jsonRes = await runCli(["history", "search", "--q", "sqlite", "--json"], mock.env);
    expect(jsonRes.exitCode).toBe(EXIT_OK);
    const parsed = JSON.parse(jsonRes.stdout) as { ok: boolean; command: string; data: { hits: unknown[] } };
    expect(parsed.ok).toBe(true);
    expect(parsed.command).toBe("history search");
    expect(parsed.data.hits).toHaveLength(1);
  });

  it("executes history show for both Ramulus conversations and native previews", async () => {
    const requests: string[] = [];
    const now = Date.UTC(2026, 11, 3, 8, 30, 0);
    const mock = await startMockHistoryHost((_req, pathname, search) => {
      requests.push(`${pathname}${search.size ? `?${search.toString()}` : ""}`);
      if (pathname === "/api/agents/a-100/conversation") {
        return {
          body: {
            agentId: "a-100",
            hasMore: true,
            oldestTurnIndex: 3,
            hasNewer: true,
            newestTurnIndex: 5,
            turns: [
              {
                id: "t-4",
                agentId: "a-100",
                index: 4,
                status: "completed",
                startedAt: now,
                endedAt: now + 1000,
                message: null,
              },
            ],
            items: [
              {
                id: "i-1",
                agentId: "a-100",
                turnId: "t-4",
                order: 1,
                createdAt: now,
                kind: "user_message",
                text: "Why is sqlite locked?",
                mentions: [],
              },
              {
                id: "i-2",
                agentId: "a-100",
                turnId: "t-4",
                order: 2,
                createdAt: now + 100,
                kind: "tool_call",
                callId: "c-1",
                toolKind: "edit",
                title: "Edit repo.ts",
                input: {},
                output: "ok",
                status: "completed",
                exitCode: 0,
                locations: [{ path: "apps/host/src/storage/repo.ts", line: 42 }],
                diffs: [],
              },
              {
                id: "i-2b",
                agentId: "a-100",
                turnId: "t-4",
                order: 3,
                createdAt: now + 200,
                kind: "permission_request",
                requestId: "req-4",
                toolCallId: "c-1",
                title: "Delete 8 files",
                detail: null,
                options: [{ id: "allow_always", label: "Allow always", kind: "allow_always" }],
                status: "answered",
                decisionId: "allow_always",
                decision: "Allow always",
                decidedAt: now + 250,
              },
              {
                id: "i-3",
                agentId: "a-100",
                turnId: "t-4",
                order: 4,
                createdAt: now + 500,
                kind: "agent_message",
                text: "Increased busy_timeout to 5000ms.",
                streaming: false,
              },
            ],
          },
        };
      }
      if (pathname === "/api/history/native/claude/sess%2F99" || pathname === "/api/history/native/codex/rollout-7") {
        const exec = pathname.includes("/claude/") ? "claude" : "codex";
        return {
          body: {
            session: makeSession({
              key: `native:host-hist-1:${exec}:sess-99`,
              origin: "native",
              agentId: null,
              executor: exec,
              state: null,
              title: "Native debug session",
            }),
            turns: [
              {
                turnIndex: 2,
                userText: "Check native rollout file",
                assistantText: "Parsed bounded 64 KiB chunks cleanly.",
                tools: [
                  {
                    toolKind: "read",
                    title: "Read bounded-jsonl.ts",
                    status: "completed",
                    files: ["bounded-jsonl.ts"],
                  },
                ],
                model: "claude-sonnet",
                status: "completed",
                timestamp: now,
              },
            ],
            totalTurns: 5,
            hasMore: true,
            oldestTurnIndex: 2,
            truncatedLargeFile: false,
            sourceBytes: 4096,
            linkedAgentId: "a-linked",
          },
        };
      }
      return { status: 404, body: { error: { code: "not_found", message: `Unknown ${pathname}` } } };
    });

    const ramRes = await runCli(["history", "show", "ramulus:a-100", "--turn", "4", "--limit", "20"], mock.env);
    expect(ramRes.exitCode).toBe(EXIT_OK);
    expect(requests[0]).toBe("/api/agents/a-100/conversation?aroundTurn=4&limit=20");
    expect(ramRes.stdout).toContain("Session:  ramulus:a-100");
    expect(ramRes.stdout).toContain("Turn #T4 [completed]");
    expect(ramRes.stdout).toContain("User: Why is sqlite locked?");
    expect(ramRes.stdout).toContain("[tool:edit/completed] Edit repo.ts (apps/host/src/storage/repo.ts)");
    expect(ramRes.stdout).not.toContain("[permission:");
    expect(ramRes.stdout).not.toContain("Allow always");
    expect(ramRes.stdout).toContain("Assistant: Increased busy_timeout to 5000ms.");
  });

  it("executes history export (stdout and --out file creation), status, and reindex", async () => {
    const outRoot = mkdtempSync(join(tmpdir(), "ramulus-cli-export-"));
    tempDirs.push(outRoot);
    const outFile = join(outRoot, "nested", "exports", "session.json");
    const calls: { method: string; pathname: string; params: Record<string, string>; body: unknown }[] = [];

    const mock = await startMockHistoryHost((req, pathname, search, body) => {
      calls.push({ method: req.method ?? "GET", pathname, params: Object.fromEntries(search.entries()), body });
      if (pathname === "/api/history/export") {
        if (search.get("format") === "json") {
          return {
            body: {
              filename: "a-200.json",
              mime: "application/json; charset=utf-8",
              content: JSON.stringify({ key: search.get("key"), turns: [] }, null, 2),
            },
          };
        }
        return {
          rawText: "# Exported Transcript\n\n- Turn 1: hello\n",
          headers: { "content-disposition": 'attachment; filename="a-100.md"' },
        };
      }
      if (pathname === "/api/history/status") {
        return { body: makeStatus() };
      }
      if (pathname === "/api/history/reindex") {
        return { body: { started: true, status: makeStatus({ reindexing: true }) } };
      }
      return { status: 404, body: { error: { code: "not_found", message: "missing" } } };
    });

    // Export markdown to stdout
    const expStdout = await runCli(["history", "export", "a-100", "--no-tools", "--reasoning"], mock.env);
    expect(expStdout.exitCode).toBe(EXIT_OK);
    expect(calls[0]?.params).toEqual({
      key: "ramulus:a-100",
      format: "markdown",
      includeTools: "0",
      includeReasoning: "1",
    });
    expect(expStdout.stdout).toBe("# Exported Transcript\n\n- Turn 1: hello\n");

    // Export JSON to nested --out file with --json envelope
    const expOut = await runCli(
      ["history", "export", "ramulus:a-200", "--format", "json", "--out", outFile, "--json"],
      mock.env,
    );
    expect(expOut.exitCode).toBe(EXIT_OK);
    expect(existsSync(outFile)).toBe(true);
    expect(JSON.parse(readFileSync(outFile, "utf8"))).toEqual({ key: "ramulus:a-200", turns: [] });
    const expJson = JSON.parse(expOut.stdout) as { ok: boolean; data: { outPath: string; bytes: number } };
    expect(expJson.ok).toBe(true);
    expect(expJson.data.outPath).toBe(outFile);
    expect(expJson.data.bytes).toBeGreaterThan(0);

    // Status
    const statusRes = await runCli(["history", "status"], mock.env);
    expect(statusRes.exitCode).toBe(EXIT_OK);
    expect(statusRes.stdout).toContain("35 agents / 420 docs");
    expect(statusRes.stdout).toContain("reindexing=no");

    // Reindex
    const reindexRes = await runCli(["history", "reindex", "--target", "ramulus", "--json"], mock.env);
    expect(reindexRes.exitCode).toBe(EXIT_OK);
    expect(calls[3]).toMatchObject({
      method: "POST",
      pathname: "/api/history/reindex",
      body: { target: "ramulus" },
    });
    expect(JSON.parse(reindexRes.stdout).data.started).toBe(true);
  });

  it("upgrades ramulus agent search with --archived, --messages/--content, --file, --after, --before, and rich text output", async () => {
    const seenParams: Record<string, string>[] = [];
    const mock = await startMockHistoryHost((_req, pathname, search) => {
      if (pathname === "/api/search/agents") {
        seenParams.push(Object.fromEntries(search.entries()));
        return {
          body: [
            {
              hostId: "host-hist-1",
              hostName: "Local Host",
              projectId: "p-1",
              projectName: "Ramulus",
              workspaceId: "ws-1",
              workspaceName: "ramulus",
              branch: "main",
              agentId: "a-55",
              title: "SQLite lock audit",
              executor: "codex",
              state: "idle",
              attention: null,
              profile: null,
              assignmentId: null,
              matchedIn: ["message"],
              excerpt: "Found busy_timeout contention on concurrent writes",
              archived: true,
              matchedTurnIndex: 7,
              updatedAt: Date.UTC(2026, 11, 3, 8, 0, 0),
            },
          ],
        };
      }
      return { status: 404, body: { error: { code: "not_found", message: "missing" } } };
    });

    const res1 = await runCli(
      [
        "agent",
        "search",
        "sqlite lock",
        "--archived",
        "--messages",
        "--file",
        "apps/host/src/storage/repo.ts",
        "--after",
        "7d",
        "--before",
        "2026-12-03",
        "--workspace",
        "ws-1",
      ],
      mock.env,
    );
    expect(res1.exitCode).toBe(EXIT_OK);
    expect(seenParams[0]).toMatchObject({
      q: "sqlite lock file:apps/host/src/storage/repo.ts after:7d before:2026-12-03",
      workspaceId: "ws-1",
      includeArchived: "1",
      includeMessages: "1",
    });
    expect(res1.stdout).toContain("a-55 [idle] [archived] (ramulus) SQLite lock audit — message #T7");
    expect(res1.stdout).toContain("  Found busy_timeout contention on concurrent writes");

    // Verify `--content` works even when passed BEFORE the positional query (despite `content` being in VALUE_FLAGS).
    const res2 = await runCli(["agent", "search", "--content", "sqlite lock", "--json"], mock.env);
    expect(res2.exitCode).toBe(EXIT_OK);
    expect(seenParams[1]).toMatchObject({
      q: "sqlite lock",
      includeMessages: "1",
    });
    expect(JSON.parse(res2.stdout).ok).toBe(true);
  });

  it("validates flags, enforces Pinned Agent Mode boundaries, and maps Host HTTP errors cleanly", async () => {
    const mock = await startMockHistoryHost((req, pathname) => {
      if (pathname === "/api/history/search") {
        // Confirm Agent token header reaches Host when allowed
        expect(req.headers.authorization).toBe(`Ramulus-Agent ${"a".repeat(48)}`);
        return {
          body: {
            query: "ok",
            normalizedQuery: "ok",
            hits: [],
            nextCursor: null,
            totalHits: 0,
            truncated: false,
            facets: emptyFacets(),
            hostStates: [{ hostId: "host-hist-1", hostName: "Local Host", status: "online" }],
          },
        };
      }
      if (pathname.startsWith("/api/history/native/")) {
        return {
          status: 403,
          body: { error: { code: "forbidden", message: "Native sessions are forbidden for Agent tokens" } },
        };
      }
      return { status: 404, body: { error: { code: "not_found", message: "Session not found" } } };
    });

    // Flag validation errors
    const invalidCases: { argv: string[]; code: string }[] = [
      { argv: ["history", "list", "--archived", "--active", "--json"], code: "conflicting_flags" },
      { argv: ["history", "list", "--bucket", "century", "--json"], code: "invalid_bucket" },
      { argv: ["history", "list", "--has", "bogus", "--json"], code: "invalid_has_flag" },
      { argv: ["history", "list", "--sort", "relevance", "--json"], code: "invalid_sort" },
      { argv: ["history", "search", "--json"], code: "missing_argument" },
      { argv: ["history", "show", "--json"], code: "missing_argument" },
      { argv: ["history", "show", "a-1", "--turn", "2", "--before-turn", "5", "--json"], code: "conflicting_flags" },
      { argv: ["history", "export", "a-1", "--format", "xml", "--json"], code: "invalid_format" },
      { argv: ["history", "reindex", "--target", "bogus", "--json"], code: "invalid_target" },
    ];
    for (const tc of invalidCases) {
      const res = await runCli(tc.argv, mock.env);
      expect(res.exitCode, tc.argv.join(" ")).toBe(EXIT_USAGE);
      expect(JSON.parse(res.stdout).error.code, tc.argv.join(" ")).toBe(tc.code);
    }

    // Pinned Agent Mode enforcement
    const agentEnv: NodeJS.ProcessEnv = {
      RAMULUS_HOST_URL: mock.baseUrl,
      RAMULUS_AGENT_TOKEN: "a".repeat(48),
      RAMULUS_AGENT_ID: "a-1",
      RAMULUS_WORKSPACE_ID: "ws-1",
    };

    const allowedSearch = await runCli(["history", "search", "ok", "--json"], agentEnv);
    expect(allowedSearch.exitCode).toBe(EXIT_OK);

    const pinnedHostSwitch = await runCli(["--host", "remote", "history", "list", "--json"], agentEnv);
    expect(pinnedHostSwitch.exitCode).toBe(EXIT_AUTH);
    expect(JSON.parse(pinnedHostSwitch.stdout).error.code).toBe("agent_mode_pinned");

    const agentReindex = await runCli(["history", "reindex", "--json"], agentEnv);
    expect(agentReindex.exitCode).toBe(EXIT_AUTH);
    expect(JSON.parse(agentReindex.stdout).error.code).toBe("human_only");

    // Host 404 -> EXIT_NOT_FOUND
    const missingConv = await runCli(["history", "show", "ramulus:a-missing"], mock.env);
    expect(missingConv.exitCode).toBe(EXIT_NOT_FOUND);
    expect(missingConv.stderr).toContain("not_found");
  });

  it("validates builtins/skills/ramulus-history and ramulus-orchestration with zero issues", () => {
    const builtinsDir = resolveBuiltinsDir();
    for (const skillName of ["ramulus-history", "ramulus-orchestration"]) {
      const res = validatePackageDirectory(join(builtinsDir, "skills", skillName));
      expect(res.ok, `${skillName}: ${JSON.stringify(res.issues)}`).toBe(true);
      expect(res.issues, `${skillName} issues`).toEqual([]);
    }
  });
});
