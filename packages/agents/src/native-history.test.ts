import { appendFile, mkdir, mkdtemp, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createClaudeAdapter } from "./claude.ts";
import { createCodexAdapter } from "./codex.ts";
import { MAX_LINE_BYTES } from "./internal/bounded-jsonl.ts";
import {
  discoverDiskNativeSessions,
  extractDiskNativeSessionIncremental,
  LARGE_HISTORY_FULL_SCAN_MAX_BYTES,
  readDiskNativeHistoryPage,
  resolveDefaultNativeRoots,
} from "./native-history.ts";
import { createPiAdapter } from "./pi.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "ramulus-native-history-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("native-history", () => {
  it("resolves default and overridden native roots from env", () => {
    const defaults = resolveDefaultNativeRoots({ HOME: "/users/alice" });
    expect(defaults).toEqual([
      { executor: "claude", rootDir: "/users/alice/.claude/projects", profileName: null },
      { executor: "codex", rootDir: "/users/alice/.codex", profileName: null },
      { executor: "pi", rootDir: "/users/alice/.pi/agent/sessions", profileName: null },
      { executor: "grok", rootDir: "/users/alice/.grok/sessions", profileName: null },
    ]);

    const overridden = resolveDefaultNativeRoots({
      HOME: "/users/alice",
      CLAUDE_CONFIG_DIR: "/custom/claude",
      CODEX_HOME: "/custom/codex",
      PI_CODING_AGENT_DIR: "/custom/pi",
      GROK_HOME: "/custom/grok",
    });
    expect(overridden).toEqual([
      { executor: "claude", rootDir: "/custom/claude/projects", profileName: null },
      { executor: "codex", rootDir: "/custom/codex", profileName: null },
      { executor: "pi", rootDir: "/custom/pi/sessions", profileName: null },
      { executor: "grok", rootDir: "/custom/grok/sessions", profileName: null },
    ]);
  });

  it("discovers, extracts, redacts, and paginates Claude sessions while skipping sidechains, tmp files, and broken symlinks", async () => {
    const root = await makeTempDir();
    const claudeDir = join(root, "claude-config");
    const projectsRoot = join(claudeDir, "projects");
    // Intentionally lossy slug that cannot be inverted back to the real path with underscores/dots.
    const projectSlugDir = join(projectsRoot, "-Users-alice-my-app-v2");
    await mkdir(projectSlugDir, { recursive: true });

    const realCwd = "/Users/alice/my_app.v2";
    const sessionId = "11111111-2222-4333-8444-555555555555";
    const sessionFile = join(projectSlugDir, `${sessionId}.jsonl`);
    const sidechainOnlyFile = join(projectSlugDir, "sidechain-only.jsonl");
    const tmpFile = join(projectSlugDir, "draft.jsonl.tmp.123");
    const brokenLink = join(projectSlugDir, "broken.jsonl");

    const claudeLines = [
      JSON.stringify({
        type: "user",
        isSidechain: true,
        sessionId,
        cwd: realCwd,
        gitBranch: "feat/history",
        timestamp: "2026-11-20T10:00:00.000Z",
        message: { role: "user", content: [{ type: "text", text: "Sidechain warmup prompt to ignore" }] },
      }),
      JSON.stringify({
        type: "user",
        isSidechain: false,
        sessionId,
        cwd: realCwd,
        gitBranch: "feat/history",
        timestamp: "2026-11-20T10:01:00.000Z",
        message: {
          role: "user",
          content: [{ type: "text", text: "Fix SQLite lock timeout using Bearer secret_token_12345" }],
        },
      }),
      JSON.stringify({
        type: "assistant",
        isSidechain: false,
        sessionId,
        cwd: realCwd,
        gitBranch: "feat/history",
        timestamp: "2026-11-20T10:01:05.000Z",
        message: {
          role: "assistant",
          model: "claude-sonnet-4-6",
          content: [
            { type: "thinking", thinking: "Inspecting storage/db.ts busy_timeout" },
            {
              type: "tool_use",
              id: "tu_1",
              name: "Edit",
              input: { file_path: "src/storage/db.ts", old_string: "timeout: 100", new_string: "timeout: 5000" },
            },
            { type: "text", text: "\x1b[32mUpdated\x1b[0m busy_timeout with key sk-ant-api03-abcdefghij123456" },
          ],
        },
      }),
      JSON.stringify({
        type: "user",
        isSidechain: false,
        sessionId,
        cwd: realCwd,
        timestamp: "2026-11-20T10:01:06.000Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "tu_1", content: "Edit succeeded", is_error: false }],
        },
      }),
      JSON.stringify({
        type: "user",
        isSidechain: false,
        sessionId,
        cwd: realCwd,
        timestamp: "2026-11-20T10:02:00.000Z",
        message: { role: "user", content: "Run tests now" },
      }),
      JSON.stringify({
        type: "assistant",
        isSidechain: false,
        sessionId,
        cwd: realCwd,
        timestamp: "2026-11-20T10:02:04.000Z",
        message: {
          role: "assistant",
          model: "claude-sonnet-4-6",
          content: [{ type: "tool_use", id: "tu_2", name: "Bash", input: { command: "pnpm test" } }],
        },
      }),
      JSON.stringify({
        type: "user",
        isSidechain: false,
        sessionId,
        cwd: realCwd,
        timestamp: "2026-11-20T10:02:08.000Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "tu_2", content: "Test failed: EBUSY", is_error: true }],
        },
      }),
      JSON.stringify({
        type: "assistant",
        isSidechain: false,
        sessionId,
        cwd: realCwd,
        timestamp: "2026-11-20T10:02:10.000Z",
        message: {
          role: "assistant",
          model: "claude-sonnet-4-6",
          content: [{ type: "text", text: "Found EBUSY on wal checkpoint." }],
        },
      }),
    ];

    await writeFile(sessionFile, `${claudeLines.join("\n")}\n`, "utf8");
    await writeFile(
      sidechainOnlyFile,
      `${JSON.stringify({
        type: "user",
        isSidechain: true,
        sessionId: "side-only",
        cwd: realCwd,
        message: { role: "user", content: "pure sidechain" },
      })}\n`,
      "utf8",
    );
    await writeFile(tmpFile, '{"type":"user","message":{"content":"temp"}}\n', "utf8");
    await symlink(join(projectSlugDir, "does-not-exist.jsonl"), brokenLink).catch(() => {});

    const discovered = await discoverDiskNativeSessions([
      { executor: "claude", rootDir: projectsRoot, profileName: "work" },
    ]);
    expect(discovered).toHaveLength(1);
    const discoveredClaude = discovered[0];
    if (!discoveredClaude) throw new Error("Expected Claude session");
    expect(discoveredClaude).toMatchObject({
      executor: "claude",
      nativeId: sessionId,
      cwd: realCwd,
      branch: "feat/history",
      model: "claude-sonnet-4-6",
      turnCount: 2,
      profileName: "work",
      sourceKind: "disk_jsonl",
    });
    expect(discoveredClaude.title).toContain("Fix SQLite lock timeout");
    expect(discoveredClaude.title).not.toContain("secret_token_12345");
    expect(discoveredClaude.title).not.toContain("Sidechain");

    const extracted = await extractDiskNativeSessionIncremental({
      executor: "claude",
      nativeId: sessionId,
      filePath: sessionFile,
      existingSession: discoveredClaude,
    });
    expect(extracted.parseStatus).toBe("ok");
    expect(extracted.truncatedIndex).toBe(false);
    expect(extracted.session).toMatchObject({
      turnCount: 2,
      model: "claude-sonnet-4-6",
      hasDiff: true,
      hasTool: true,
      hasError: true,
      modifiedFiles: ["src/storage/db.ts"],
    });
    expect(extracted.docs.some((d) => d.field === "user" && d.content.includes("[REDACTED]"))).toBe(true);
    expect(extracted.docs.some((d) => d.field === "assistant" && d.content.includes("Updated busy_timeout"))).toBe(
      true,
    );
    expect(extracted.docs.some((d) => d.field === "assistant" && d.content.includes("sk-ant-"))).toBe(false);
    expect(extracted.docs.some((d) => d.field === "tool" && d.meta.includes("src/storage/db.ts"))).toBe(true);
    expect(extracted.docs.some((d) => d.field === "error" && d.content.includes("EBUSY"))).toBe(true);
    expect(extracted.docs.some((d) => d.field === "reasoning" && d.aux.includes("busy_timeout"))).toBe(true);

    // Adapter readNativeHistory & readNativeHistoryPage use bounded disk reader (never spawning CLI).
    const claudeAdapter = createClaudeAdapter({ env: { PATH: "/nonexistent", CLAUDE_CONFIG_DIR: claudeDir } });
    const turns = (await claudeAdapter.readNativeHistory?.({ executor: "claude", nativeId: sessionId }, realCwd)) ?? [];
    expect(turns).toHaveLength(2);
    expect(turns[0]).toMatchObject({
      turnIndex: 1,
      model: "claude-sonnet-4-6",
      reasoningText: "Inspecting storage/db.ts busy_timeout",
    });
    expect(turns[0]?.tools?.[0]).toMatchObject({
      toolKind: "edit",
      status: "completed",
      files: ["src/storage/db.ts"],
    });
    expect(turns[1]?.tools?.[0]).toMatchObject({ toolKind: "execute", status: "failed" });

    const page = await claudeAdapter.readNativeHistoryPage?.({ executor: "claude", nativeId: sessionId }, realCwd, {
      limit: 1,
    });
    expect(page?.totalTurns).toBe(2);
    expect(page?.hasMore).toBe(true);
    expect(page?.oldestTurnIndex).toBe(2);
    expect(page?.turns).toHaveLength(1);
    expect(page?.turns[0]?.userText).toBe("Run tests now");
  });

  it("discovers Codex sessions via session_index.jsonl + sessions + archived_sessions, skips oversized blobs, and runs zero processes", async () => {
    const root = await makeTempDir();
    const codexHome = join(root, "codex-home");
    const dayDir = join(codexHome, "sessions", "2026", "11", "20");
    const archivedDir = join(codexHome, "archived_sessions");
    await mkdir(dayDir, { recursive: true });
    await mkdir(archivedDir, { recursive: true });

    const id1 = "01a1e4b3-d62f-7202-a89d-82ab79636eae";
    const id2 = "01a1e4b7-51a1-7810-bcd7-bda4a2dd2048";
    const cwd1 = join(root, "repo-alpha");
    const cwd2 = join(root, "repo-beta");
    await mkdir(cwd1, { recursive: true });
    await mkdir(cwd2, { recursive: true });

    // Append-only index where id1 is renamed in a later line.
    await writeFile(
      join(codexHome, "session_index.jsonl"),
      `${[
        JSON.stringify({ id: id1, thread_name: "Initial draft title", updated_at: "2026-11-20T08:00:00Z" }),
        JSON.stringify({ id: id1, thread_name: "Refactor History FTS5 Indexer", updated_at: "2026-11-20T09:00:00Z" }),
      ].join("\n")}\n`,
      "utf8",
    );

    const oversizedBlobLine = JSON.stringify({
      type: "response_item",
      payload: {
        type: "function_call_output",
        call_id: "call_huge",
        output: "B".repeat(MAX_LINE_BYTES + 64 * 1024),
      },
    });

    const rollout1 = join(dayDir, `rollout-2026-11-20T08-00-00-${id1}.jsonl`);
    const rollout1Lines = [
      JSON.stringify({
        timestamp: "2026-11-20T08:00:00.000Z",
        type: "session_meta",
        payload: {
          id: id1,
          session_id: id1,
          cwd: cwd1,
          timestamp: "2026-11-20T08:00:00.000Z",
          git: { branch: "main" },
        },
      }),
      JSON.stringify({
        timestamp: "2026-11-20T08:00:01.000Z",
        type: "turn_context",
        payload: { cwd: cwd1, model: "gpt-6-luna" },
      }),
      // Bootstrap synthetic AGENTS.md + environment_context message that MUST be skipped.
      JSON.stringify({
        timestamp: "2026-11-20T08:00:02.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [
            { type: "input_text", text: "# AGENTS.md instructions for /repo\n<INSTRUCTIONS>..." },
            { type: "input_text", text: "<environment_context><cwd>/repo</cwd></environment_context>" },
          ],
        },
      }),
      JSON.stringify({
        timestamp: "2026-11-20T08:00:03.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Add trigram search to history indexer" }],
        },
      }),
      // Duplicate event_msg for the same turn should not double-count.
      JSON.stringify({
        timestamp: "2026-11-20T08:00:03.100Z",
        type: "event_msg",
        payload: { type: "user_message", message: "Add trigram search to history indexer" },
      }),
      JSON.stringify({
        timestamp: "2026-11-20T08:00:05.000Z",
        type: "response_item",
        payload: {
          type: "reasoning",
          summary: [{ type: "summary_text", text: "Checking SQLite FTS5 trigram options" }],
        },
      }),
      JSON.stringify({
        timestamp: "2026-11-20T08:00:06.000Z",
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          call_id: "call_patch",
          name: "apply_patch",
          input:
            "*** Begin Patch\n*** Update File: apps/host/src/storage/db.ts\n@@\n+CREATE VIRTUAL TABLE conv_fts\n*** End Patch",
        },
      }),
      oversizedBlobLine,
      JSON.stringify({
        timestamp: "2026-11-20T08:00:08.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Added conv_fts trigram table in db.ts." }],
        },
      }),
      JSON.stringify({
        timestamp: "2026-11-20T08:05:00.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Verify tests after oversized line" }],
        },
      }),
      JSON.stringify({
        timestamp: "2026-11-20T08:05:05.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "All tests pass cleanly." }],
        },
      }),
    ];
    await writeFile(rollout1, `${rollout1Lines.join("\n")}\n`, "utf8");

    const rollout2 = join(archivedDir, `rollout-2026-11-19T12-00-00-${id2}.jsonl`);
    await writeFile(
      rollout2,
      `${[
        JSON.stringify({
          timestamp: "2026-11-19T12:00:00.000Z",
          type: "session_meta",
          payload: { id: id2, cwd: cwd2, timestamp: "2026-11-19T12:00:00.000Z" },
        }),
        JSON.stringify({
          timestamp: "2026-11-19T12:00:02.000Z",
          type: "event_msg",
          payload: { type: "user_message", message: "Archived thread without index entry" },
        }),
      ].join("\n")}\n`,
      "utf8",
    );
    // Ensure rollout1 has newer mtime than rollout2.
    await utimes(rollout2, new Date("2026-11-19T12:00:00Z"), new Date("2026-11-19T12:00:00Z"));
    await utimes(rollout1, new Date("2026-11-20T09:00:00Z"), new Date("2026-11-20T09:00:00Z"));

    const discovered = await discoverDiskNativeSessions([{ executor: "codex", rootDir: codexHome }]);
    expect(discovered).toHaveLength(2);
    expect(discovered[0]).toMatchObject({
      executor: "codex",
      nativeId: id1,
      title: "Refactor History FTS5 Indexer",
      cwd: cwd1,
      branch: "main",
      model: "gpt-6-luna",
    });
    expect(discovered[1]).toMatchObject({
      executor: "codex",
      nativeId: id2,
      title: "Archived thread without index entry",
      cwd: cwd2,
    });

    // Incremental extraction skips the >256 KiB blob line and still indexes both turns!
    const firstCodex = discovered[0];
    if (!firstCodex) throw new Error("Expected Codex session");
    const extracted = await extractDiskNativeSessionIncremental({
      executor: "codex",
      nativeId: id1,
      filePath: rollout1,
      existingSession: firstCodex,
    });
    expect(extracted.parseStatus).toBe("partial"); // skippedOversizedLines = 1
    expect(extracted.session).toMatchObject({
      title: "Refactor History FTS5 Indexer",
      turnCount: 2,
      hasDiff: true,
      hasTool: true,
      modifiedFiles: ["apps/host/src/storage/db.ts"],
    });
    expect(extracted.docs.filter((d) => d.field === "user").map((d) => d.content)).toEqual([
      "Add trigram search to history indexer",
      "Verify tests after oversized line",
    ]);

    // Codex adapter works completely disk-first with PATH="/nonexistent" (proves zero subprocess!).
    const codexAdapter = createCodexAdapter({ env: { PATH: "/nonexistent", CODEX_HOME: codexHome } });
    const listed = (await codexAdapter.listNativeSessions?.(cwd1)) ?? [];
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ nativeId: id1, title: "Refactor History FTS5 Indexer" });

    const page = await codexAdapter.readNativeHistoryPage?.({ executor: "codex", nativeId: id1 }, cwd1, { limit: 10 });
    expect(page?.totalTurns).toBe(2);
    expect(page?.truncatedLargeFile).toBe(false);
    expect(page?.turns[0]).toMatchObject({
      turnIndex: 1,
      userText: "Add trigram search to history indexer",
      assistantText: "Added conv_fts trigram table in db.ts.",
      reasoningText: "Checking SQLite FTS5 trigram options",
      model: "gpt-6-luna",
    });
    expect(page?.turns[0]?.tools?.[0]).toMatchObject({
      toolKind: "edit",
      files: ["apps/host/src/storage/db.ts"],
    });
    expect(page?.turns[1]?.userText).toBe("Verify tests after oversized line");
  });

  it("discovers, extracts, and paginates Pi sessions without spawning pi --mode rpc", async () => {
    const root = await makeTempDir();
    const piDir = join(root, "pi-agent");
    const piProjectDir = join(piDir, "sessions", "--repo-gamma--");
    await mkdir(piProjectDir, { recursive: true });

    const cwd = join(root, "repo-gamma");
    await mkdir(cwd, { recursive: true });
    const piId = "01a20291-fe26-739c-a4bd-553768bd2c94";
    const piFile = join(piProjectDir, `2026-11-22T09-24-11-944Z_${piId}.jsonl`);

    const piLines = [
      JSON.stringify({ type: "session", version: 3, id: piId, timestamp: "2026-11-22T09:24:11.944Z", cwd }),
      JSON.stringify({
        type: "model_change",
        id: "m1",
        parentId: null,
        timestamp: "2026-11-22T09:24:11.950Z",
        provider: "anthropic",
        modelId: "claude-opus-4-6",
      }),
      JSON.stringify({
        type: "message",
        id: "sys1",
        timestamp: "2026-11-22T09:24:12.000Z",
        message: { role: "system", content: "System instructions" },
      }),
      JSON.stringify({
        type: "message",
        id: "u1",
        timestamp: "2026-11-22T09:24:13.000Z",
        message: { role: "user", content: [{ type: "text", text: "Optimize Pi session discovery" }] },
      }),
      JSON.stringify({
        type: "message",
        id: "a1",
        timestamp: "2026-11-22T09:24:18.000Z",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-opus-4-6",
          stopReason: "toolUse",
          content: [
            { type: "thinking", thinking: "Reading packages/agents/src/pi.ts" },
            {
              type: "toolCall",
              id: "tc1",
              name: "edit",
              arguments: { path: "packages/agents/src/pi.ts", oldText: "rpc", newText: "disk" },
            },
          ],
        },
      }),
      JSON.stringify({
        type: "message",
        id: "tr1",
        timestamp: "2026-11-22T09:24:19.000Z",
        message: {
          role: "toolResult",
          toolCallId: "tc1",
          toolName: "edit",
          isError: false,
          content: [{ type: "text", text: "Edited packages/agents/src/pi.ts" }],
        },
      }),
      JSON.stringify({
        type: "message",
        id: "a2",
        timestamp: "2026-11-22T09:24:20.000Z",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-opus-4-6",
          stopReason: "stop",
          content: [{ type: "text", text: "Switched Pi history reading to disk-first." }],
        },
      }),
      JSON.stringify({
        type: "message",
        id: "u2",
        timestamp: "2026-11-22T09:25:00.000Z",
        message: { role: "user", content: "Stop mid-run" },
      }),
      JSON.stringify({
        type: "message",
        id: "a3",
        timestamp: "2026-11-22T09:25:02.000Z",
        message: {
          role: "assistant",
          stopReason: "aborted",
          content: [{ type: "text", text: "Partial reply" }],
        },
      }),
    ];
    await writeFile(piFile, `${piLines.join("\n")}\n`, "utf8");

    const discovered = await discoverDiskNativeSessions([{ executor: "pi", rootDir: join(piDir, "sessions") }]);
    expect(discovered).toHaveLength(1);
    expect(discovered[0]).toMatchObject({
      executor: "pi",
      nativeId: piId,
      cwd,
      model: "anthropic/claude-opus-4-6",
      title: "Optimize Pi session discovery",
      turnCount: 2,
    });

    const piAdapter = createPiAdapter({ env: { PATH: "/nonexistent", PI_CODING_AGENT_DIR: piDir } });
    const listed = (await piAdapter.listNativeSessions?.(cwd)) ?? [];
    expect(listed).toHaveLength(1);
    expect(listed[0]?.nativeId).toBe(piId);

    const page = await piAdapter.readNativeHistoryPage?.({ executor: "pi", nativeId: piId }, cwd);
    expect(page?.totalTurns).toBe(2);
    expect(page?.turns[0]).toMatchObject({
      turnIndex: 1,
      userText: "Optimize Pi session discovery",
      assistantText: "Switched Pi history reading to disk-first.",
      reasoningText: "Reading packages/agents/src/pi.ts",
      model: "anthropic/claude-opus-4-6",
      status: "completed",
    });
    expect(page?.turns[0]?.tools?.[0]).toMatchObject({
      toolKind: "edit",
      files: ["packages/agents/src/pi.ts"],
      status: "completed",
    });
    expect(page?.turns[1]).toMatchObject({
      turnIndex: 2,
      userText: "Stop mid-run",
      assistantText: "Partial reply",
      status: "interrupted",
    });
  });

  it("supports incremental byte-offset re-indexing, file-truncation reset, and maxIndexBytes chunking", async () => {
    const root = await makeTempDir();
    const filePath = join(root, "inc-claude.jsonl");
    const sid = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

    const initialLines = [
      JSON.stringify({
        type: "user",
        sessionId: sid,
        cwd: "/work/app",
        timestamp: "2026-11-25T10:00:00.000Z",
        message: { role: "user", content: "Turn one question" },
      }),
      JSON.stringify({
        type: "assistant",
        sessionId: sid,
        timestamp: "2026-11-25T10:00:05.000Z",
        message: { role: "assistant", model: "claude-opus-4-6", content: [{ type: "text", text: "Turn one answer" }] },
      }),
      JSON.stringify({
        type: "user",
        sessionId: sid,
        timestamp: "2026-11-25T10:01:00.000Z",
        message: { role: "user", content: "Turn two question" },
      }),
      JSON.stringify({
        type: "assistant",
        sessionId: sid,
        timestamp: "2026-11-25T10:01:05.000Z",
        message: { role: "assistant", model: "claude-opus-4-6", content: [{ type: "text", text: "Turn two answer" }] },
      }),
    ];
    await writeFile(filePath, `${initialLines.join("\n")}\n`, "utf8");

    const pass1 = await extractDiskNativeSessionIncremental({
      executor: "claude",
      nativeId: sid,
      filePath,
      startOffset: 0,
    });
    expect(pass1.parseStatus).toBe("ok");
    expect(pass1.session.turnCount).toBe(2);
    expect(pass1.docs.map((d) => [d.turnIndex, d.field, d.content])).toEqual([
      [1, "user", "Turn one question"],
      [1, "assistant", "Turn one answer"],
      [2, "user", "Turn two question"],
      [2, "assistant", "Turn two answer"],
    ]);

    // Append turn 3 and resume from pass1.nextOffset — only turn 3 docs are emitted!
    const appendedLines = [
      JSON.stringify({
        type: "user",
        sessionId: sid,
        timestamp: "2026-11-25T10:02:00.000Z",
        message: { role: "user", content: "Turn three incremental" },
      }),
      JSON.stringify({
        type: "assistant",
        sessionId: sid,
        timestamp: "2026-11-25T10:02:04.000Z",
        message: {
          role: "assistant",
          model: "claude-opus-4-6",
          content: [
            {
              type: "tool_use",
              id: "t3",
              name: "Write",
              input: { file_path: "src/new.ts", content: "export const x = 1;" },
            },
            { type: "text", text: "Created src/new.ts" },
          ],
        },
      }),
    ];
    await appendFile(filePath, `${appendedLines.join("\n")}\n`, "utf8");

    const pass2 = await extractDiskNativeSessionIncremental({
      executor: "claude",
      nativeId: sid,
      filePath,
      startOffset: pass1.nextOffset,
      existingSession: pass1.session,
    });
    expect(pass2.parseStatus).toBe("ok");
    expect(pass2.nextOffset).toBeGreaterThan(pass1.nextOffset);
    expect(pass2.session.turnCount).toBe(3);
    expect(pass2.session.hasDiff).toBe(true);
    expect(pass2.session.modifiedFiles).toEqual(["src/new.ts"]);
    expect(pass2.docs.every((d) => d.turnIndex === 3)).toBe(true);
    expect(pass2.docs.some((d) => d.field === "user" && d.content === "Turn three incremental")).toBe(true);
    expect(pass2.docs.some((d) => d.field === "tool" && d.meta.includes("src/new.ts"))).toBe(true);

    // Budgeted pass via maxIndexBytes truncates cleanly and resumes to completion.
    const budgetedPass1 = await extractDiskNativeSessionIncremental({
      executor: "claude",
      nativeId: sid,
      filePath,
      startOffset: 0,
      maxIndexBytes: 380,
    });
    expect(budgetedPass1.truncatedIndex).toBe(true);
    expect(budgetedPass1.parseStatus).toBe("partial");
    expect(budgetedPass1.nextOffset).toBeGreaterThan(0);

    const budgetedPass2 = await extractDiskNativeSessionIncremental({
      executor: "claude",
      nativeId: sid,
      filePath,
      startOffset: budgetedPass1.nextOffset,
      existingSession: budgetedPass1.session,
    });
    expect(budgetedPass2.truncatedIndex).toBe(false);
    expect(budgetedPass2.session.turnCount).toBe(3);

    // Rewriting the file smaller than pass2.nextOffset automatically resets to offset 0.
    await writeFile(filePath, `${initialLines[0]}\n${initialLines[1]}\n`, "utf8");
    const resetPass = await extractDiskNativeSessionIncremental({
      executor: "claude",
      nativeId: sid,
      filePath,
      startOffset: pass2.nextOffset,
      existingSession: pass2.session,
    });
    expect(resetPass.session.turnCount).toBe(1);
    expect(resetPass.docs.map((d) => d.turnIndex)).toEqual([1, 1]);
  });

  it("paginates multi-turn sessions in reverse and bounds preview on >8 MiB large files", async () => {
    const root = await makeTempDir();
    const multiFile = join(root, "multi-turn.jsonl");
    const multiLines: string[] = [
      JSON.stringify({ type: "session", id: "pi-multi", cwd: "/work/multi", timestamp: "2026-11-26T00:00:00Z" }),
    ];
    for (let i = 1; i <= 12; i += 1) {
      multiLines.push(
        JSON.stringify({
          type: "message",
          timestamp: `2026-11-26T00:${String(i).padStart(2, "0")}:00.000Z`,
          message: { role: "user", content: `Prompt ${i}` },
        }),
        JSON.stringify({
          type: "message",
          timestamp: `2026-11-26T00:${String(i).padStart(2, "0")}:10.000Z`,
          message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: `Reply ${i}` }] },
        }),
      );
    }
    await writeFile(multiFile, `${multiLines.join("\n")}\n`, "utf8");

    const page1 = await readDiskNativeHistoryPage({
      executor: "pi",
      nativeId: "pi-multi",
      filePath: multiFile,
      limit: 4,
    });
    expect(page1).toMatchObject({ totalTurns: 12, hasMore: true, oldestTurnIndex: 9, truncatedLargeFile: false });
    expect(page1.turns.map((t) => t.turnIndex)).toEqual([9, 10, 11, 12]);

    const oldest1 = page1.oldestTurnIndex;
    if (oldest1 === null) throw new Error("Expected oldestTurnIndex on page 1");
    const page2 = await readDiskNativeHistoryPage({
      executor: "pi",
      nativeId: "pi-multi",
      filePath: multiFile,
      beforeTurn: oldest1,
      limit: 4,
    });
    expect(page2).toMatchObject({ totalTurns: 12, hasMore: true, oldestTurnIndex: 5 });
    expect(page2.turns.map((t) => t.turnIndex)).toEqual([5, 6, 7, 8]);

    const oldest2 = page2.oldestTurnIndex;
    if (oldest2 === null) throw new Error("Expected oldestTurnIndex on page 2");
    const page3 = await readDiskNativeHistoryPage({
      executor: "pi",
      nativeId: "pi-multi",
      filePath: multiFile,
      beforeTurn: oldest2,
      limit: 10,
    });
    expect(page3).toMatchObject({ totalTurns: 12, hasMore: false, oldestTurnIndex: 1 });
    expect(page3.turns.map((t) => t.turnIndex)).toEqual([1, 2, 3, 4]);

    // Large >8 MiB Codex rollout uses bounded head+tail preview with truncatedLargeFile: true.
    const hugeFile = join(root, "rollout-2026-11-26T00-00-00-99999999-9999-4999-8999-999999999999.jsonl");
    const chunks: string[] = [
      JSON.stringify({
        type: "session_meta",
        payload: { id: "99999999-9999-4999-8999-999999999999", cwd: "/work/huge", timestamp: "2026-11-26T00:00:00Z" },
      }),
      JSON.stringify({ type: "turn_context", payload: { model: "gpt-6-luna" } }),
    ];
    const fillerText = "x".repeat(8000);
    // ~9 MiB of earlier turns.
    for (let i = 0; i < 1120; i += 1) {
      chunks.push(
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: `old-${i}-${fillerText}` }],
          },
        }),
      );
    }
    chunks.push(
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Latest question on huge file" }],
        },
      }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Latest answer on huge file" }],
        },
      }),
    );
    await writeFile(hugeFile, `${chunks.join("\n")}\n`, "utf8");

    const startMs = Date.now();
    const hugePage = await readDiskNativeHistoryPage({
      executor: "codex",
      nativeId: "99999999-9999-4999-8999-999999999999",
      filePath: hugeFile,
      limit: 5,
    });
    const elapsedMs = Date.now() - startMs;

    expect(hugePage.truncatedLargeFile).toBe(true);
    expect(hugePage.sourceBytes).toBeGreaterThan(LARGE_HISTORY_FULL_SCAN_MAX_BYTES);
    expect(hugePage.turns.at(-1)).toMatchObject({
      userText: "Latest question on huge file",
      assistantText: "Latest answer on huge file",
      model: "gpt-6-luna",
    });
    expect(elapsedMs).toBeLessThan(2000);
  });

  it("resolves tail native titles for Claude, Pi, and Codex across discovery, incremental extraction, and readDiskNativeHistoryPage", async () => {
    const root = await makeTempDir();
    const cwd = join(root, "ws");
    await mkdir(cwd, { recursive: true });
    const realCwd = await realpath(cwd);

    // 1. Claude large transcript (> 128 KiB) with summary, ai-title, and custom-title appended at the tail.
    const claudeDir = join(root, "claude-tail");
    const claudeProj = join(claudeDir, "projects", realCwd.replaceAll(/[^a-zA-Z0-9-]/g, "-"));
    await mkdir(claudeProj, { recursive: true });
    const claudeId = "claude-tail-title-1";
    const claudeFile = join(claudeProj, `${claudeId}.jsonl`);
    const claudeLines = [
      JSON.stringify({
        type: "user",
        cwd: realCwd,
        sessionId: claudeId,
        message: { role: "user", content: "Initial Claude question" },
      }),
      ...Array.from({ length: 40 }, (_, i) =>
        JSON.stringify({
          type: "assistant",
          message: { role: "assistant", content: [{ type: "text", text: `padding-${i}-${"a".repeat(3500)}` }] },
        }),
      ),
      JSON.stringify({ type: "summary", summary: "Summary Fallback Title" }),
      JSON.stringify({ type: "ai-title", aiTitle: "AI Generated Title" }),
      JSON.stringify({ type: "custom-title", customTitle: "User Custom Claude Title" }),
    ];
    await writeFile(claudeFile, `${claudeLines.join("\n")}\n`, "utf8");

    const claudeDiscovered = await discoverDiskNativeSessions([
      { executor: "claude", rootDir: join(claudeDir, "projects") },
    ]);
    expect(claudeDiscovered.find((s) => s.nativeId === claudeId)?.title).toBe("User Custom Claude Title");
    const claudeExtracted = await extractDiskNativeSessionIncremental({
      executor: "claude",
      nativeId: claudeId,
      filePath: claudeFile,
    });
    expect(claudeExtracted.session.title).toBe("User Custom Claude Title");
    const claudePage = await readDiskNativeHistoryPage({
      executor: "claude",
      nativeId: claudeId,
      filePath: claudeFile,
    });
    expect(claudePage.title).toBe("User Custom Claude Title");

    // 2. Pi large transcript (> 128 KiB) where a later tail session_info rename overrides the head name.
    const piDir = join(root, "pi-tail");
    const piSessions = join(piDir, "sessions", "encoded-ws");
    await mkdir(piSessions, { recursive: true });
    const piId = "pi-tail-title-1";
    const piFile = join(piSessions, `2026-12-04_${piId}.jsonl`);
    const piLines = [
      JSON.stringify({ type: "session", id: piId, cwd: realCwd, timestamp: "2026-12-04T00:00:00.000Z" }),
      JSON.stringify({ type: "session_info", name: "Old Pi Head Name", timestamp: "2026-12-04T00:00:01.000Z" }),
      JSON.stringify({
        type: "message",
        message: { role: "user", content: [{ type: "text", text: "Start Pi task" }] },
        timestamp: "2026-12-04T00:00:02.000Z",
      }),
      ...Array.from({ length: 40 }, (_, i) =>
        JSON.stringify({
          type: "message",
          message: { role: "assistant", content: [{ type: "text", text: `pi-pad-${i}-${"b".repeat(3500)}` }] },
          timestamp: "2026-12-04T00:01:00.000Z",
        }),
      ),
      JSON.stringify({ type: "session_info", name: "Latest Pi Tail Name", timestamp: "2026-12-04T00:02:00.000Z" }),
    ];
    await writeFile(piFile, `${piLines.join("\n")}\n`, "utf8");

    const piDiscovered = await discoverDiskNativeSessions([{ executor: "pi", rootDir: piSessions }]);
    expect(piDiscovered.find((s) => s.nativeId === piId)?.title).toBe("Latest Pi Tail Name");
    const piPage = await readDiskNativeHistoryPage({ executor: "pi", nativeId: piId, filePath: piFile });
    expect(piPage.title).toBe("Latest Pi Tail Name");

    // 3. Codex readDiskNativeHistoryPage reads thread_name from session_index.jsonl.
    const codexHome = join(root, "codex-title-home");
    const codexDay = join(codexHome, "sessions", "2026", "12", "04");
    await mkdir(codexDay, { recursive: true });
    const codexId = "01a1e4b3-d62f-7202-a89d-82ab79636999";
    await writeFile(
      join(codexHome, "session_index.jsonl"),
      `${JSON.stringify({ id: codexId, thread_name: "Codex Indexed Thread Title", updated_at: "2026-12-04T01:00:00Z" })}\n`,
      "utf8",
    );
    const codexFile = join(codexDay, `rollout-2026-12-04T01-00-00-${codexId}.jsonl`);
    await writeFile(
      codexFile,
      `${[
        JSON.stringify({
          type: "session_meta",
          payload: { id: codexId, cwd: realCwd, timestamp: "2026-12-04T01:00:00Z" },
        }),
        JSON.stringify({
          type: "response_item",
          payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Hello codex" }] },
        }),
      ].join("\n")}\n`,
      "utf8",
    );
    const codexPage = await readDiskNativeHistoryPage({
      executor: "codex",
      nativeId: codexId,
      filePath: codexFile,
      env: { CODEX_HOME: codexHome },
    });
    expect(codexPage.title).toBe("Codex Indexed Thread Title");

    // 4. Grok Build disk discovery, incremental extraction, and pagination from ~/.grok/sessions/<encoded-cwd>/<sid>/
    const grokHome = join(root, "grok-home");
    const grokSid = "01a1e41a-36bb-7e20-9620-1a8f7450492b";
    const grokSessDir = join(grokHome, "sessions", encodeURIComponent(realCwd), grokSid);
    await mkdir(grokSessDir, { recursive: true });
    await writeFile(
      join(grokSessDir, "summary.json"),
      JSON.stringify({
        info: { id: grokSid, cwd: realCwd },
        generated_title: "Grok Build Refactor Plan",
        current_model_id: "grok-4.6",
        created_at: "2026-12-06T10:00:00Z",
        updated_at: "2026-12-06T10:05:00Z",
        next_trace_turn: 1,
      }),
    );
    const grokUpdates = join(grokSessDir, "updates.jsonl");
    await writeFile(
      grokUpdates,
      `${[
        JSON.stringify({
          timestamp: 1796551200,
          method: "session/update",
          params: {
            sessionId: grokSid,
            update: {
              sessionUpdate: "user_message_chunk",
              content: { type: "text", text: "Refactor the ACP adapter" },
              _meta: { modelId: "grok-4.6", promptIndex: 0 },
            },
          },
        }),
        JSON.stringify({
          timestamp: 1796551202,
          method: "session/update",
          params: {
            sessionId: grokSid,
            update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Checking registry." } },
          },
        }),
        JSON.stringify({
          timestamp: 1796551203,
          method: "session/update",
          params: {
            sessionId: grokSid,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "tc-grok-1",
              title: "Edit acp-agents.ts",
              kind: "edit",
              rawInput: { path: "packages/agents/src/acp-agents.ts" },
              _meta: { "x.ai/tool": { name: "search_replace", kind: "edit" } },
            },
          },
        }),
        JSON.stringify({
          timestamp: 1796551205,
          method: "session/update",
          params: {
            sessionId: grokSid,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done " } },
          },
        }),
        JSON.stringify({
          timestamp: 1796551206,
          method: "session/update",
          params: {
            sessionId: grokSid,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "refactoring!" } },
          },
        }),
        JSON.stringify({
          timestamp: 1796551207,
          method: "_x.ai/session/update",
          params: {
            sessionId: grokSid,
            update: { sessionUpdate: "turn_completed", stop_reason: "end_turn" },
          },
        }),
      ].join("\n")}\n`,
      "utf8",
    );
    const grokDiscovered = await discoverDiskNativeSessions([
      { executor: "grok", rootDir: join(grokHome, "sessions") },
    ]);
    expect(grokDiscovered).toHaveLength(1);
    expect(grokDiscovered[0]).toMatchObject({
      executor: "grok",
      nativeId: grokSid,
      cwd: realCwd,
      title: "Grok Build Refactor Plan",
      model: "grok-4.6",
    });
    const grokPage = await readDiskNativeHistoryPage({
      executor: "grok",
      nativeId: grokSid,
      cwd: realCwd,
      env: { GROK_HOME: grokHome },
    });
    expect(grokPage.title).toBe("Grok Build Refactor Plan");
    expect(grokPage.turns).toHaveLength(1);
    expect(grokPage.turns[0]).toMatchObject({
      userText: "Refactor the ACP adapter",
      assistantText: "Done refactoring!",
      reasoningText: "Checking registry.",
      status: "completed",
    });
    expect(grokPage.turns[0]?.tools?.[0]?.toolKind).toBe("edit");
  });
});
