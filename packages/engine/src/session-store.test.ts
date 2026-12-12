import { appendFile, mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NativeHistoryTurn, ScannedNativeSession } from "@ramulus/core";
import { afterEach, describe, expect, it } from "vitest";
import { createEngineAdapter, EngineSessionStore, scanEngineSessions } from "./index.ts";
import type { EngineMessage } from "./types.ts";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) {
    await cleanups
      .pop()?.()
      .catch(() => undefined);
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function writeRawSession(
  dataDir: string,
  sessionId: string,
  header: { sessionId?: string; cwd: string; createdAt: number; title?: string },
  messages: EngineMessage[],
  mtimeMs?: number,
): Promise<string> {
  const dir = join(dataDir, "engine-sessions");
  await mkdir(dir, { recursive: true });
  const filePath = join(dir, `${sessionId}.jsonl`);
  const lines = [
    JSON.stringify({
      type: "meta",
      sessionId: header.sessionId ?? sessionId,
      cwd: header.cwd,
      createdAt: header.createdAt,
      ...(header.title !== undefined ? { title: header.title } : {}),
    }),
    ...messages.map((message) => JSON.stringify({ type: "msg", message })),
  ];
  await writeFile(filePath, `${lines.join("\n")}\n`, "utf8");
  if (mtimeMs !== undefined) {
    const dt = new Date(mtimeMs);
    await utimes(filePath, dt, dt);
  }
  return filePath;
}

describe("EngineSessionStore bounded listing, scanning, caching, and paginated history", () => {
  it("restores the same active window after legacy and indexed compaction, title changes and interrupted appends", async () => {
    const dir = await makeTempDir("ramulus-active-window-");
    const store = new EngineSessionStore(dir);
    const messages: EngineMessage[] = [
      { role: "user", text: "first", timestamp: 1, turnIndex: 7 },
      { role: "user", text: "legacy", timestamp: 2 },
      { role: "user", text: "跨".repeat(110_000), timestamp: 3 },
      { role: "user", text: "fourth", timestamp: 4, turnIndex: 12 },
    ];
    const file = await writeRawSession(dir, "window", { cwd: dir, createdAt: 1 }, messages);
    await appendFile(
      file,
      `${JSON.stringify({ type: "compaction", summary: "old", keepFromMessageIndex: 2, timestamp: 5 })}\n`,
    );
    const check = async (reader: EngineSessionStore) => {
      const full = await reader.load("window");
      expect(await reader.loadActive("window")).toEqual({
        header: full!.header,
        messages: full!.messages,
        messageCount: full!.allMessages.length,
        maxTurnIndex: full!.maxTurnIndex,
      });
    };
    await check(store);
    await store.setTitle("window", "Renamed");
    await store.appendCompaction("window", "indexed", 2, 6);
    await store.append("window", { role: "user", text: "later", timestamp: 7 });
    await store.setTitle("window", "After the index");
    await appendFile(file, '{"type":"compaction","summary":');
    await check(new EngineSessionStore(dir));
    expect((await store.loadActive("window"))?.maxTurnIndex).toBe(13);
    expect((await store.load("window"))?.allMessages).toHaveLength(5);
  });

  it("reuses large archive offsets across readers and recovers from damaged hints, appends and replacements", async () => {
    const dir = await makeTempDir("engine-resume-index-");
    const messages: EngineMessage[] = Array.from({ length: 128 }, (_, i) => ({
      role: "user",
      text: "a".repeat(8192) + i,
      timestamp: i,
    }));
    const file = await writeRawSession(dir, "archive", { cwd: dir, createdAt: 1 }, messages);
    const checkpoint = { type: "compaction", summary: "summary", keepFromMessageIndex: 126, timestamp: 5 };
    await appendFile(file, `${JSON.stringify(checkpoint)}\n`);
    const read = () => new EngineSessionStore(dir).loadActive("archive");
    const [initial, concurrent] = await Promise.all([read(), read()]);
    expect(initial?.messages.slice(1)).toEqual(messages.slice(126));
    expect(concurrent).toEqual(initial);
    const hint = await readFile(`${file}.resume`, "utf8");
    expect(Buffer.byteLength(hint)).toBeLessThan(16 * 1024);
    expect(await read()).toEqual(initial);
    await writeFile(`${file}.resume`, hint.replace(/"currentTurn":\d+/, '"currentTurn":12'));
    expect(await read()).toEqual(initial);
    expect(await readFile(`${file}.resume`, "utf8")).toBe(hint);
    await appendFile(file, JSON.stringify({ type: "msg", message: { role: "user", text: "next", timestamp: 200 } }));
    expect(await read()).toMatchObject({
      messageCount: 129,
      maxTurnIndex: 129,
      messages: [...(initial?.messages ?? []), { text: "next" }],
    });
    await new EngineSessionStore(dir).rewrite("archive", dir, [{ role: "user", text: "replacement", timestamp: 1 }]);
    expect(await read()).toMatchObject({ messageCount: 1, messages: [{ text: "replacement" }] });
  });

  it("seeks sparse pages across legacy turns, cursor gaps, and a subsequent rewrite", async () => {
    const dir = await makeTempDir("ramulus-history-seek-");
    const store = new EngineSessionStore(dir);
    const messages = Array.from(
      { length: 8200 },
      (_, i): EngineMessage => ({
        role: "user",
        text: String(i),
        timestamp: i,
        ...(i % 2 === 0 ? { turnIndex: i * 2 + 1 } : {}),
      }),
    );
    await writeRawSession(dir, "seek", { cwd: dir, createdAt: 0 }, messages);
    const full = await store.readHistory("seek");
    expect(full).toHaveLength(messages.length);
    for (const beforeTurn of [1, 2, 997, 1000, 16001, 16002, 16401]) {
      const eligible = full.filter((turn) => turn.turnIndex! < beforeTurn);
      const page = await store.readHistoryPage("seek", { beforeTurn, limit: 7 });
      expect(page.turns).toEqual(eligible.slice(-7));
      expect(page.hasMore).toBe(eligible.length > 7);
      expect(page.totalTurns).toBe(8200);
    }
    await store.rewrite("seek", dir, [{ role: "user", text: "replacement", timestamp: 1 }]);
    expect(await store.readHistoryPage("seek")).toMatchObject({ totalTurns: 1, turns: [{ userText: "replacement" }] });
  });

  it("filters list() by cwd, sorts newest mtime first, and hits/invalidates the (mtimeMs, size) cache", async () => {
    const dataDir = await makeTempDir("ramulus-store-list-");
    const store = new EngineSessionStore(dataDir);

    const cwdA = "/workspaces/alpha";
    const cwdB = "/workspaces/beta";
    const baseTime = Date.UTC(2026, 11, 1, 10, 0, 0);

    const pathA1 = await writeRawSession(
      dataDir,
      "eng-a1",
      { cwd: cwdA, createdAt: baseTime - 5000 },
      [
        { role: "user", text: "alpha-1111", timestamp: baseTime - 4000, turnIndex: 1 },
        { role: "assistant", text: "reply-a1", timestamp: baseTime - 3000, turnIndex: 1 },
      ],
      baseTime + 1000,
    );
    await writeRawSession(
      dataDir,
      "eng-b1",
      { cwd: cwdB, createdAt: baseTime - 2000 },
      [{ role: "user", text: "beta-1111", timestamp: baseTime - 1000, turnIndex: 1 }],
      baseTime + 5000,
    );
    await writeRawSession(
      dataDir,
      "eng-a2",
      { cwd: cwdA, createdAt: baseTime },
      [
        { role: "user", text: "alpha-2222", timestamp: baseTime + 100, turnIndex: 1 },
        { role: "assistant", text: "reply-a2-1", timestamp: baseTime + 200, turnIndex: 1 },
        { role: "user", text: "follow up", timestamp: baseTime + 300, turnIndex: 2 },
        { role: "assistant", text: "reply-a2-2", timestamp: baseTime + 400, turnIndex: 2 },
      ],
      baseTime + 3000,
    );

    // Filtered by cwdA, sorted newest mtime first
    const listA = await store.list(cwdA);
    expect(listA.map((s) => s.nativeId)).toEqual(["eng-a2", "eng-a1"]);
    expect(listA[0]).toMatchObject({
      executor: "ramulus",
      nativeId: "eng-a2",
      cwd: cwdA,
      title: "alpha-2222",
      preview: "alpha-2222",
      turnCount: 2,
      updatedAt: baseTime + 3000,
    });
    expect(listA[1]).toMatchObject({
      nativeId: "eng-a1",
      title: "alpha-1111",
      preview: "alpha-1111",
      turnCount: 1,
    });

    // Respects limit
    const limited = await store.list(cwdA, 1);
    expect(limited.map((s) => s.nativeId)).toEqual(["eng-a2"]);

    // Cache HIT proof: overwrite file with identical byte size and identical mtime
    const statBefore = await stat(pathA1);
    const originalRaw = await readFile(pathA1, "utf8");
    const sameSizeRaw = originalRaw.replace("alpha-1111", "delta-9999");
    expect(Buffer.byteLength(sameSizeRaw, "utf8")).toBe(statBefore.size);
    await writeFile(pathA1, sameSizeRaw, "utf8");
    await utimes(pathA1, statBefore.atime, statBefore.mtime);

    const cachedList = await store.list(cwdA);
    expect(cachedList.find((s) => s.nativeId === "eng-a1")?.preview).toBe("alpha-1111");

    // Cache INVALIDATION on mtime change (same size)
    const bumpedMtime = new Date(statBefore.mtimeMs + 4000);
    await utimes(pathA1, statBefore.atime, bumpedMtime);
    const afterMtimeBump = await store.list(cwdA);
    expect(afterMtimeBump.map((s) => s.nativeId)).toEqual(["eng-a1", "eng-a2"]);
    expect(afterMtimeBump[0]?.preview).toBe("delta-9999");

    // Cache INVALIDATION on size change (even when mtime is restored to bumpedMtime)
    const longerRaw = sameSizeRaw.replace("delta-9999", "epsilon-777777");
    await writeFile(pathA1, longerRaw, "utf8");
    await utimes(pathA1, statBefore.atime, bumpedMtime);
    const afterSizeChange = await store.list(cwdA);
    expect(afterSizeChange[0]?.preview).toBe("epsilon-777777");

    // Store write methods also invalidate cache immediately
    await store.append("eng-a1", { role: "user", text: "second turn", timestamp: baseTime + 9000, turnIndex: 2 });
    const afterAppend = await store.list(cwdA);
    expect(afterAppend.find((s) => s.nativeId === "eng-a1")?.turnCount).toBe(2);
  });

  it("evicts least-recently-used entries when exceeding the 256-entry cache limit", async () => {
    const dataDir = await makeTempDir("ramulus-store-lru-");
    const store = new EngineSessionStore(dataDir);
    const baseTime = Date.UTC(2026, 11, 1, 12, 0, 0);

    const paths: string[] = [];
    // s-000 has newest mtime, s-255 has oldest mtime -> scanAll inserts s-000 first (LRU) .. s-255 last (MRU)
    for (let i = 0; i < 256; i++) {
      const id = `eng-${String(i).padStart(3, "0")}`;
      const p = await writeRawSession(
        dataDir,
        id,
        { cwd: `/ws/${id}`, createdAt: baseTime },
        [{ role: "user", text: `orig-${String(i).padStart(3, "0")}`, timestamp: baseTime, turnIndex: 1 }],
        baseTime + (256 - i) * 1000,
      );
      paths.push(p);
    }

    const initial = await store.scanAll();
    expect(initial).toHaveLength(256);

    // Access s-000 via list() -> cache HIT promotes s-000 to MRU, making s-001 the LRU victim
    const touched0 = await store.list("/ws/eng-000", 1);
    expect(touched0[0]?.preview).toBe("orig-000");

    // Add 257th file with newest mtime -> reading it evicts s-001 while retaining s-000
    await writeRawSession(
      dataDir,
      "eng-256",
      { cwd: "/ws/eng-256", createdAt: baseTime },
      [{ role: "user", text: "orig-256", timestamp: baseTime, turnIndex: 1 }],
      baseTime + 300_000,
    );
    const newest = await store.list("/ws/eng-256", 1);
    expect(newest[0]?.nativeId).toBe("eng-256");

    // Mutate both s-000 and s-001 in-place with identical byte size and restored mtime
    for (const idx of [0, 1] as const) {
      const p = paths[idx];
      if (!p) throw new Error(`Expected session path at index ${idx}`);
      const info = await stat(p);
      const raw = await readFile(p, "utf8");
      const tag = String(idx).padStart(3, "0");
      const updated = raw.replace(`orig-${tag}`, `muta-${tag}`);
      expect(Buffer.byteLength(updated, "utf8")).toBe(info.size);
      await writeFile(p, updated, "utf8");
      await utimes(p, info.atime, info.mtime);
    }

    // s-000 was promoted by LRU, so it still serves cached preview without re-reading disk
    const check0 = await store.list("/ws/eng-000", 1);
    expect(check0[0]?.preview).toBe("orig-000");

    // s-001 was evicted at capacity 256, so it re-reads from disk and sees the mutated preview
    const check1 = await store.list("/ws/eng-001", 1);
    expect(check1[0]?.preview).toBe("muta-001");
  });

  it("scans all sessions across multiple cwds via scanAll() and scanEngineSessions() with bounded head/tail reads", async () => {
    const dataDir = await makeTempDir("ramulus-store-scan-");
    const store = new EngineSessionStore(dataDir);
    const baseTime = Date.UTC(2026, 11, 2, 8, 0, 0);

    // Empty/non-existent directory returns []
    expect(await store.scanAll()).toEqual([]);

    const path1 = await writeRawSession(
      dataDir,
      "eng-multi-1",
      { cwd: "/projects/web", createdAt: baseTime - 10_000, title: "Fix sidebar layout" },
      [
        { role: "user", text: "Please fix sidebar layout", timestamp: baseTime - 9000, turnIndex: 1 },
        {
          role: "assistant",
          text: "Editing styles",
          toolCalls: [
            {
              id: "tc_edit_1",
              name: "edit_file",
              argumentsJson: JSON.stringify({ path: "src/shell.css", old_text: "a", new_text: "b" }),
            },
          ],
          timestamp: baseTime - 8500,
          turnIndex: 1,
        },
        {
          role: "tool",
          toolCallId: "tc_edit_1",
          name: "edit_file",
          content: "Edited src/shell.css",
          isError: false,
          timestamp: baseTime - 8000,
          turnIndex: 1,
        },
        { role: "assistant", text: "Updated shell.css.", timestamp: baseTime - 7500, turnIndex: 1 },
      ],
      baseTime + 2000,
    );

    // Large session (> 160 KiB) where head (64 KiB) has Turn 1 and tail (32 KiB) has Turn 12
    const largeMessages: EngineMessage[] = [
      { role: "user", text: "Initial architecture prompt", timestamp: baseTime - 5000, turnIndex: 1 },
      { role: "assistant", text: "A".repeat(40_000), timestamp: baseTime - 4500, turnIndex: 1 },
    ];
    for (let t = 2; t <= 11; t++) {
      largeMessages.push({
        role: "user",
        text: `Middle turn ${t}`,
        timestamp: baseTime - 4000 + t * 100,
        turnIndex: t,
      });
      largeMessages.push({
        role: "assistant",
        text: `B${t}-`.repeat(5_000),
        timestamp: baseTime - 3950 + t * 100,
        turnIndex: t,
      });
    }
    largeMessages.push({ role: "user", text: "Final wrap-up turn", timestamp: baseTime - 500, turnIndex: 12 });
    largeMessages.push({
      role: "tool",
      toolCallId: "tc_cmd_12",
      name: "run_command",
      content: "Command failed with exit code 1",
      isError: true,
      timestamp: baseTime - 400,
      turnIndex: 12,
    });
    largeMessages.push({ role: "assistant", text: "All 12 turns done.", timestamp: baseTime - 300, turnIndex: 12 });

    const path2 = await writeRawSession(
      dataDir,
      "eng-large-2",
      { cwd: "/projects/host", createdAt: baseTime - 6000 },
      largeMessages,
      baseTime + 5000,
    );
    const stat2 = await stat(path2);
    expect(stat2.size).toBeGreaterThan(150 * 1024);

    // Add an unrelated file and a headerless corrupt jsonl file — both must be ignored cleanly
    await writeFile(join(dataDir, "engine-sessions", "notes.txt"), "ignore me", "utf8");
    await writeFile(join(dataDir, "engine-sessions", "corrupt.jsonl"), '{not-json\n{"type":"msg"}\n', "utf8");

    const scanned = await store.scanAll();
    expect(scanned).toHaveLength(2);
    for (const item of scanned) {
      expect(() => ScannedNativeSession.parse(item)).not.toThrow();
    }

    // Sorted newest mtime first: eng-large-2 then eng-multi-1
    expect(scanned[0]).toMatchObject({
      executor: "ramulus",
      nativeId: "eng-large-2",
      sourceKind: "disk_jsonl",
      filePath: path2,
      fileMtimeMs: baseTime + 5000,
      fileSize: stat2.size,
      createdAt: baseTime - 6000,
      updatedAt: baseTime + 5000,
      cwd: "/projects/host",
      turnCount: 12,
      preview: "Initial architecture prompt",
      title: "Initial architecture prompt",
      hasTool: true,
      hasError: true,
    });

    const stat1 = await stat(path1);
    expect(scanned[1]).toMatchObject({
      executor: "ramulus",
      nativeId: "eng-multi-1",
      sourceKind: "disk_jsonl",
      filePath: path1,
      fileMtimeMs: baseTime + 2000,
      fileSize: stat1.size,
      createdAt: baseTime - 10_000,
      updatedAt: baseTime + 2000,
      cwd: "/projects/web",
      turnCount: 1,
      preview: "Please fix sidebar layout",
      title: "Fix sidebar layout",
      hasTool: true,
      hasDiff: true,
      hasError: false,
      modifiedFiles: ["src/shell.css"],
    });

    // Respects limit option
    const limited = await store.scanAll({ limit: 1 });
    expect(limited.map((s) => s.nativeId)).toEqual(["eng-large-2"]);

    // Top-level helper scanEngineSessions works across dataDir
    const viaHelper = await scanEngineSessions(dataDir);
    expect(viaHelper.map((s) => s.nativeId)).toEqual(["eng-large-2", "eng-multi-1"]);
  });

  it("paginates rich turns with readHistoryPage() and wires readNativeHistoryPage on the engine adapter", async () => {
    const dataDir = await makeTempDir("ramulus-store-page-");
    const store = new EngineSessionStore(dataDir);
    const cwd = "/workspaces/ramulus";
    const baseTime = Date.UTC(2026, 11, 2, 10, 0, 0);

    const messages: EngineMessage[] = [];
    for (let t = 1; t <= 10; t++) {
      messages.push({ role: "user", text: `User turn ${t}`, timestamp: baseTime + t * 1000, turnIndex: t });
      if (t === 8) {
        // Steered mid-turn user message + reasoning + 2 tool calls (one completed, one failed)
        messages.push({
          role: "user",
          text: "Also check tests",
          timestamp: baseTime + t * 1000 + 100,
          turnIndex: t,
        });
        messages.push({
          role: "assistant",
          text: "Inspecting file first.",
          reasoning: "Let us read package.json and run tests.",
          toolCalls: [
            { id: "c_read", name: "read_file", argumentsJson: JSON.stringify({ path: "package.json" }) },
            { id: "c_cmd", name: "run_command", argumentsJson: JSON.stringify({ command: "pnpm test" }) },
          ],
          timestamp: baseTime + t * 1000 + 200,
          turnIndex: t,
        });
        messages.push({
          role: "tool",
          toolCallId: "c_read",
          name: "read_file",
          content: '1: { "name": "@ramulus/engine" }',
          isError: false,
          timestamp: baseTime + t * 1000 + 300,
          turnIndex: t,
        });
        messages.push({
          role: "tool",
          toolCallId: "c_cmd",
          name: "run_command",
          content: "1 test failed",
          isError: true,
          timestamp: baseTime + t * 1000 + 400,
          turnIndex: t,
        });
        messages.push({
          role: "assistant",
          text: "Found the failure.",
          timestamp: baseTime + t * 1000 + 500,
          turnIndex: t,
        });
      } else {
        messages.push({
          role: "assistant",
          text: `Assistant turn ${t}`,
          timestamp: baseTime + t * 1000 + 500,
          turnIndex: t,
        });
      }
    }

    const filePath = await writeRawSession(dataDir, "eng-paged", { cwd, createdAt: baseTime }, messages);
    const fileSize = (await stat(filePath)).size;

    // Missing session returns empty page safely
    const missing = await store.readHistoryPage("eng-does-not-exist");
    expect(missing).toEqual({
      turns: [],
      totalTurns: 0,
      hasMore: false,
      oldestTurnIndex: null,
      truncatedLargeFile: false,
      sourceBytes: null,
    });

    // Page 1: latest 3 turns (8, 9, 10)
    const p1 = await store.readHistoryPage("eng-paged", { limit: 3 });
    expect(p1.totalTurns).toBe(10);
    expect(p1.hasMore).toBe(true);
    expect(p1.oldestTurnIndex).toBe(8);
    expect(p1.truncatedLargeFile).toBe(false);
    expect(p1.sourceBytes).toBe(fileSize);
    expect(p1.turns.map((t) => t.turnIndex)).toEqual([8, 9, 10]);
    for (const turn of p1.turns) {
      expect(() => NativeHistoryTurn.parse(turn)).not.toThrow();
    }

    // Verify rich turn 8 details
    const turn8 = p1.turns[0];
    if (!turn8) throw new Error("Expected turn 8 in page 1");
    expect(turn8.userText).toBe("User turn 8\nAlso check tests");
    expect(turn8.assistantText).toBe("Inspecting file first.\nFound the failure.");
    expect(turn8.reasoningText).toBe("Let us read package.json and run tests.");
    expect(turn8.tools).toEqual([
      {
        toolKind: "read",
        title: "read_file: package.json",
        status: "completed",
        files: ["package.json"],
        outputPreview: '1: { "name": "@ramulus/engine" }',
      },
      {
        toolKind: "execute",
        title: "run_command: pnpm test",
        status: "failed",
        files: [],
        outputPreview: "1 test failed",
      },
    ]);

    // Page 2: beforeTurn=8, limit=3 -> turns 5, 6, 7
    const p2 = await store.readHistoryPage("eng-paged", { beforeTurn: 8, limit: 3 });
    expect(p2.turns.map((t) => t.turnIndex)).toEqual([5, 6, 7]);
    expect(p2.totalTurns).toBe(10);
    expect(p2.hasMore).toBe(true);
    expect(p2.oldestTurnIndex).toBe(5);

    // Page 3: beforeTurn=5, limit=3 -> turns 2, 3, 4
    const p3 = await store.readHistoryPage("eng-paged", { beforeTurn: 5, limit: 3 });
    expect(p3.turns.map((t) => t.turnIndex)).toEqual([2, 3, 4]);
    expect(p3.hasMore).toBe(true);
    expect(p3.oldestTurnIndex).toBe(2);

    // Page 4: beforeTurn=2, limit=3 -> turn 1 (end)
    const p4 = await store.readHistoryPage("eng-paged", { beforeTurn: 2, limit: 3 });
    expect(p4.turns.map((t) => t.turnIndex)).toEqual([1]);
    expect(p4.hasMore).toBe(false);
    expect(p4.oldestTurnIndex).toBe(1);

    // Page 5: beforeTurn=1 -> empty
    const p5 = await store.readHistoryPage("eng-paged", { beforeTurn: 1, limit: 3 });
    expect(p5.turns).toEqual([]);
    expect(p5.totalTurns).toBe(10);
    expect(p5.hasMore).toBe(false);
    expect(p5.oldestTurnIndex).toBeNull();

    // Adapter readNativeHistoryPage delegates cleanly to store.readHistoryPage
    const adapter = createEngineAdapter({ dataDir, resolveProviders: async () => [] });
    expect(adapter.readNativeHistoryPage).toBeTypeOf("function");
    const viaAdapter = await adapter.readNativeHistoryPage?.({ executor: "ramulus", nativeId: "eng-paged" }, cwd, {
      beforeTurn: 5,
      limit: 2,
    });
    expect(viaAdapter?.turns.map((t) => t.turnIndex)).toEqual([3, 4]);
    expect(viaAdapter?.hasMore).toBe(true);
    expect(viaAdapter?.oldestTurnIndex).toBe(3);
  });

  it("resists oversized (>256 KiB) JSONL lines and preserves UTF-8 across 64 KiB chunk boundaries", async () => {
    const dataDir = await makeTempDir("ramulus-store-oversized-");
    const store = new EngineSessionStore(dataDir);
    const cwd = "/workspaces/big";
    const baseTime = Date.UTC(2026, 11, 2, 14, 0, 0);

    // Construct a valid multi-chunk line (~150 KiB) containing multi-byte Chinese & emoji characters crossing 64 KiB
    const multibyteSegment = "历史搜索测试🔍".repeat(6_000); // ~132 KiB UTF-8, < 256 KiB cap
    expect(Buffer.byteLength(multibyteSegment, "utf8")).toBeGreaterThan(100 * 1024);
    expect(Buffer.byteLength(multibyteSegment, "utf8")).toBeLessThan(200 * 1024);

    // Construct an oversized line (> 320 KiB, exceeding 256 KiB cap)
    const hugeBase64 = "X".repeat(320 * 1024);

    const filePath = await writeRawSession(dataDir, "eng-huge", { cwd, createdAt: baseTime }, [
      { role: "user", text: "Turn 1 before giant line", timestamp: baseTime + 1000, turnIndex: 1 },
      { role: "assistant", text: "Reply 1 ok", timestamp: baseTime + 1100, turnIndex: 1 },
      // Oversized user message line (> 320 KiB) — should be skipped without crashing
      {
        role: "user",
        text: "Turn 2 oversized image prompt",
        images: [{ mimeType: "image/png", base64: hugeBase64 }],
        timestamp: baseTime + 2000,
        turnIndex: 2,
      },
      // Turn 2's assistant reply is small and must remain isolated in Turn 2 (not merged into Turn 1)
      { role: "assistant", text: "I analyzed the large image", timestamp: baseTime + 2100, turnIndex: 2 },
      // Oversized tool output line (> 320 KiB) in Turn 2 — also skipped
      {
        role: "tool",
        toolCallId: "tc_huge",
        name: "run_command",
        content: hugeBase64,
        isError: false,
        timestamp: baseTime + 2200,
        turnIndex: 2,
      },
      // Turn 3 spans multiple 64 KiB chunks with multi-byte UTF-8 (< 256 KiB) — must survive intact
      { role: "user", text: "Turn 3 multibyte check", timestamp: baseTime + 3000, turnIndex: 3 },
      { role: "assistant", text: multibyteSegment, timestamp: baseTime + 3100, turnIndex: 3 },
      // Turn 4 normal turn at end
      { role: "user", text: "Turn 4 final", timestamp: baseTime + 4000, turnIndex: 4 },
      { role: "assistant", text: "Reply 4 ok", timestamp: baseTime + 4100, turnIndex: 4 },
    ]);

    const fileSize = (await stat(filePath)).size;
    expect(fileSize).toBeGreaterThan(700 * 1024);

    const page = await store.readHistoryPage("eng-huge", { limit: 10 });
    expect(page.truncatedLargeFile).toBe(true);
    expect(page.sourceBytes).toBe(fileSize);
    expect(page.totalTurns).toBe(4);
    expect(page.hasMore).toBe(false);
    expect(page.oldestTurnIndex).toBe(1);
    expect(page.turns.map((t) => t.turnIndex)).toEqual([1, 2, 3, 4]);
    expect(page.turns[0]).toMatchObject({ userText: "Turn 1 before giant line", assistantText: "Reply 1 ok" });
    expect(page.turns[1]).toMatchObject({ userText: "", assistantText: "I analyzed the large image" });
    expect(page.turns[2]?.userText).toBe("Turn 3 multibyte check");
    expect(page.turns[2]?.assistantText).toBe(multibyteSegment);
    expect(page.turns[3]).toMatchObject({ userText: "Turn 4 final", assistantText: "Reply 4 ok" });

    // Hardened readHistory() also uses bounded streaming and matches identically
    const fullHistory = await store.readHistory("eng-huge");
    expect(fullHistory).toEqual(page.turns);

    // Bounded list() and scanAll() also succeed on this > 700 KiB file and report turnCount=4
    const listed = await store.list(cwd);
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      nativeId: "eng-huge",
      turnCount: 4,
      preview: "Turn 1 before giant line",
    });
  });

  it("persists append-only session_info titles via setTitle, honors tail overrides on large files, and returns title in readHistoryPage", async () => {
    const dataDir = await makeTempDir("ramulus-store-title-");
    const store = new EngineSessionStore(dataDir);
    const cwd = "/workspaces/title-test";
    const baseTime = Date.UTC(2026, 11, 4, 2, 0, 0);

    // Create a large session (> 140 KiB) so head and tail are disjoint windows.
    const msgs: EngineMessage[] = [
      { role: "user", text: "Initial engine prompt", timestamp: baseTime, turnIndex: 1 },
      ...Array.from({ length: 10 }, (_, i) => ({
        role: "assistant" as const,
        text: `chunk-${i}-${"z".repeat(15_000)}`,
        timestamp: baseTime + (i + 1) * 100,
        turnIndex: 1,
      })),
    ];
    await writeRawSession(dataDir, "eng-title-1", { cwd, createdAt: baseTime, title: "Initial Header Title" }, msgs);

    expect((await store.list(cwd))[0]?.title).toBe("Initial Header Title");

    // Append-only rename #1 and rename #2 — latest tail record must win everywhere.
    expect(await store.setTitle("eng-title-1", "First Appended Title")).toBe(true);
    expect(await store.setTitle("eng-title-1", "Final Appended Title")).toBe(true);
    expect(await store.setTitle("missing-session", "Ignored")).toBe(false);

    expect((await store.list(cwd))[0]?.title).toBe("Final Appended Title");
    expect((await store.scanAll())[0]?.title).toBe("Final Appended Title");
    const loaded = await store.load("eng-title-1");
    expect(loaded?.header.title).toBe("Final Appended Title");
    const page = await store.readHistoryPage("eng-title-1");
    expect(page.title).toBe("Final Appended Title");

    // rewrite() preserves the resolved latest title in the meta header.
    await store.rewrite("eng-title-1", cwd, loaded!.messages);
    const reloaded = await store.load("eng-title-1");
    expect(reloaded?.header.title).toBe("Final Appended Title");
  });
});
