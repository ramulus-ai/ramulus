import { describe, expect, it } from "vitest";
import { Command } from "./commands.ts";
import {
  agentArchiveHasActiveWork,
  canArchive,
  collectArchivedAncestors,
  collectUnarchivedSubtree,
  getAgentArchiveBlocker,
  getWorkspaceArchiveBlocker,
  indexAgentArchiveBlockers,
  isPlaceholderNativeTitle,
  normalizeRelativePath,
  sanitizeNativeTitle,
  titleFromText,
  workspaceNameFromPath,
} from "./rules.ts";

describe("rules", () => {
  it("indexes schedule blockers in the same order as individual archive checks", () => {
    const makeAgent = (id: string, parentId: string | null, archived = false) => ({
      id,
      parentId,
      archived,
      state: "idle" as const,
      attention: null,
    });
    const agents = [
      makeAgent("root", null),
      makeAgent("left", "root", true),
      makeAgent("right", "root"),
      makeAgent("r1", "right"),
      makeAgent("l1", "left"),
      makeAgent("alone", null),
    ];
    const schedule = (id: string, agentId: string, enabled = true) => ({
      id,
      title: id,
      enabled,
      deletedAt: null,
      target: { kind: "agent" as const, agentId, text: "check" },
    });
    const schedules = [
      schedule("missing", "missing"),
      schedule("r", "r1"),
      schedule("archived", "left"),
      schedule("l", "l1"),
      schedule("l2", "l1"),
      schedule("off", "root", false),
    ];
    for (const subset of [schedules, [schedule("self", "root"), ...schedules], []]) {
      const index = indexAgentArchiveBlockers(agents, subset);
      for (const agent of agents) {
        expect(index.get(agent.id) ?? null).toEqual(getAgentArchiveBlocker(agent, { agents, schedules: subset }));
      }
      expect(index.has("missing")).toBe(false);
    }
  });

  it("titles from the first 22 characters", () => {
    expect(titleFromText("  修复登录页  在 Safari 上的样式错位问题，并补充回归测试  ")).toBe(
      "修复登录页 在 Safari 上的样式错位问…",
    );
    expect(titleFromText("short")).toBe("short");
    expect(titleFromText("   ")).toBe("新对话");
  });

  it("sanitizes native titles and rejects generic placeholders", () => {
    expect(sanitizeNativeTitle('  "Fix OAuth redirect loop"  \nsecond line ignored')).toBe("Fix OAuth redirect loop");
    expect(sanitizeNativeTitle("# Title: 优化 SQLite 并发索引")).toBe("优化 SQLite 并发索引");
    expect(sanitizeNativeTitle("「重构原生标题同步」")).toBe("重构原生标题同步");
    expect(sanitizeNativeTitle("Hello\u200b\u202e\x07World")).toBe("Hello World");
    expect(sanitizeNativeTitle("New session - 2026-12-04T02:00:00.000Z")).toBeNull();
    expect(sanitizeNativeTitle("Child session - 2026-12-04T02:00:00.000Z")).toBeNull();
    expect(sanitizeNativeTitle("New chat")).toBeNull();
    expect(sanitizeNativeTitle("Untitled")).toBeNull();
    expect(sanitizeNativeTitle("新对话")).toBeNull();
    expect(sanitizeNativeTitle("01a23d25-56df-7cf3-8303-a74791eff870")).toBeNull();
    expect(isPlaceholderNativeTitle("New session - 2026-12-04T02:00:00Z")).toBe(true);
    expect(isPlaceholderNativeTitle("Fix sidebar hydration")).toBe(false);
    expect(Array.from(sanitizeNativeTitle("a".repeat(220)) ?? "").length).toBe(160);
  });

  it("allows archiving both active and settled agents while only enabled schedules block", () => {
    // Active states and open interactive requests are auto-stopped on archive rather than blocking
    expect(canArchive({ state: "running", attention: null })).toBe(true);
    expect(canArchive({ state: "pending", attention: null })).toBe(true);
    expect(canArchive({ state: "waiting", attention: null })).toBe(true);
    expect(canArchive({ state: "idle", attention: "approval" })).toBe(true);
    expect(canArchive({ state: "waiting", attention: "question" })).toBe(true);

    // Settled states including failed (with failure attention), review, interrupted, unknown, paused, done, idle
    expect(canArchive({ state: "idle", attention: null })).toBe(true);
    expect(canArchive({ state: "done", attention: null })).toBe(true);
    expect(canArchive({ state: "done", attention: "review" })).toBe(true);
    expect(canArchive({ state: "failed", attention: "failure" })).toBe(true);
    expect(canArchive({ state: "failed", attention: null })).toBe(true);
    expect(canArchive({ state: "interrupted", attention: null })).toBe(true);
    expect(canArchive({ state: "paused", attention: null })).toBe(true);
    expect(canArchive({ state: "unknown", attention: null })).toBe(true);
  });

  it("detects active work for auto-stop and blocks only on enabled schedules", () => {
    const parent = { id: "a-parent", parentId: null, state: "idle" as const, attention: null, archived: false };
    const failedChild = {
      id: "a-failed",
      parentId: "a-parent",
      state: "failed" as const,
      attention: "failure" as const,
      archived: false,
    };
    const runningGrandchild = {
      id: "a-run",
      parentId: "a-failed",
      state: "running" as const,
      attention: null,
      archived: false,
    };
    const waitingChild = {
      id: "a-wait",
      parentId: "a-parent",
      state: "waiting" as const,
      attention: "approval" as const,
      archived: false,
    };

    expect(getAgentArchiveBlocker(parent, { agents: [parent, failedChild] })).toBeNull();
    expect(agentArchiveHasActiveWork(parent, { agents: [parent, failedChild] })).toBe(false);

    // Running descendants, open approvals, and queued runs are auto-stopped rather than blocking archive
    expect(getAgentArchiveBlocker(parent, { agents: [parent, failedChild, runningGrandchild] })).toBeNull();
    expect(agentArchiveHasActiveWork(parent, { agents: [parent, failedChild, runningGrandchild] })).toBe(true);

    expect(getAgentArchiveBlocker(parent, { agents: [parent, waitingChild] })).toBeNull();
    expect(agentArchiveHasActiveWork(parent, { agents: [parent, waitingChild] })).toBe(true);

    expect(
      getAgentArchiveBlocker(parent, {
        agents: [parent],
        runs: [{ id: "r-1", agentId: "a-parent", status: "queued" }],
      }),
    ).toBeNull();
    expect(
      agentArchiveHasActiveWork(parent, {
        agents: [parent],
        runs: [{ id: "r-1", agentId: "a-parent", status: "queued" }],
      }),
    ).toBe(true);

    // An unknown run does not block archiving or require stopping (future dispatches remain locked until released)
    expect(
      getAgentArchiveBlocker(
        { id: "a-u", parentId: null, state: "unknown", attention: null, archived: false },
        { runs: [{ id: "r-u", agentId: "a-u", status: "unknown" }] },
      ),
    ).toBeNull();
    expect(
      agentArchiveHasActiveWork(
        { id: "a-u", parentId: null, state: "unknown", attention: null, archived: false },
        { runs: [{ id: "r-u", agentId: "a-u", status: "unknown" }] },
      ),
    ).toBe(false);

    // Enabled schedule blocks archiving, disabled schedule does not
    expect(
      getAgentArchiveBlocker(parent, {
        agents: [parent, failedChild],
        schedules: [
          {
            id: "s-1",
            title: "Daily check",
            enabled: true,
            deletedAt: null,
            target: { kind: "agent", agentId: "a-failed", text: "check" },
          },
        ],
      }),
    ).toEqual({
      kind: "schedule",
      agentId: "a-failed",
      descendant: true,
      scheduleId: "s-1",
      scheduleTitle: "Daily check",
    });
    expect(
      getAgentArchiveBlocker(parent, {
        agents: [parent, failedChild],
        schedules: [
          {
            id: "s-1",
            title: "Daily check",
            enabled: false,
            deletedAt: null,
            target: { kind: "agent", agentId: "a-failed", text: "check" },
          },
        ],
      }),
    ).toBeNull();
  });

  it("collects unarchived subtrees and archived ancestors safely", () => {
    const p = { id: "p", parentId: null, archived: true };
    const c1 = { id: "c1", parentId: "p", archived: true };
    const c2 = { id: "c2", parentId: "c1", archived: true };
    expect(collectArchivedAncestors(c2, [p, c1, c2]).map((n) => n.id)).toEqual(["p", "c1"]);

    const root = { id: "root", parentId: null, archived: false };
    const k1 = { id: "k1", parentId: "root", archived: false };
    const k2 = { id: "k2", parentId: "root", archived: true };
    const gk1 = { id: "gk1", parentId: "k1", archived: false };
    expect(collectUnarchivedSubtree(root, [root, k1, k2, gk1]).map((n) => n.id)).toEqual(["root", "k1", "gk1"]);
  });

  it("diagnoses workspace archive blockers including system workspaces, runs, and schedules", () => {
    expect(getWorkspaceArchiveBlocker({ id: "w-home", role: "home", archived: false })).toEqual({
      kind: "system_workspace",
      role: "home",
    });
    expect(
      getWorkspaceArchiveBlocker(
        { id: "w-1", role: null, archived: false },
        {
          agents: [{ id: "a-1", workspaceId: "w-1", state: "failed", attention: "failure", archived: false }],
        },
      ),
    ).toBeNull();
    expect(
      getWorkspaceArchiveBlocker(
        { id: "w-1", role: null, archived: false },
        {
          runs: [{ id: "r-q", workspaceId: "w-1", agentId: null, status: "queued" }],
        },
      ),
    ).toEqual({ kind: "queued_run", runId: "r-q" });
  });

  it("normalizes workspace paths and rejects escapes", () => {
    expect(normalizeRelativePath("./src//a.ts")).toBe("src/a.ts");
    expect(normalizeRelativePath("../etc/passwd")).toBeNull();
    expect(normalizeRelativePath("")).toBe("");
    expect(workspaceNameFromPath("/Users/me/dev/app/")).toBe("app");
  });

  it("validates commands", () => {
    const ok = Command.safeParse({ type: "project.create", commandId: "c-12345678", name: "Demo" });
    expect(ok.success).toBe(true);
    const bad = Command.safeParse({ type: "project.create", commandId: "c-12345678", name: " " });
    expect(bad.success).toBe(false);
    expect(Command.safeParse({ type: "workspace.archive", commandId: "c-12345678", workspaceId: "w-1" }).success).toBe(
      true,
    );
    expect(
      Command.safeParse({ type: "workspace.archive", commandId: "c-12345678", workspaceId: "w-1", archived: false })
        .success,
    ).toBe(true);
  });
});
