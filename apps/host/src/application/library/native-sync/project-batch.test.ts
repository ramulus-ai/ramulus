import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_LIBRARY_SETTINGS } from "@ramulus/core";
import { expect, it, onTestFinished, vi } from "vitest";
import type { NativeAppliedRecord } from "../../ports.ts";
import { ProjectSyncService } from "./project-sync.ts";

function fixture(root: string, count: number) {
  const workspaces = Array.from({ length: count }, (_, i) => {
    const id = `w${i}`;
    const path = join(root, id);
    mkdirSync(path);
    return { id, path, name: id, projectId: "project", archived: false };
  });
  const records = new Map<string, NativeAppliedRecord>();
  const repo = {
    workspaces: vi.fn(() => workspaces),
    workspace: vi.fn((id: string) => workspaces.find((w) => w.id === id)),
    librarySettings: vi.fn(() => DEFAULT_LIBRARY_SETTINGS),
    library: vi.fn((): unknown[] => []),
    nativeApplied: vi.fn((executor?: string) =>
      [...records.values()].filter((r) => !executor || executor === r.executor),
    ),
    saveNativeApplied: vi.fn((record: NativeAppliedRecord) => {
      records.set(record.id, record);
    }),
    deleteNativeApplied: vi.fn((id: string) => records.delete(id)),
    write: (operation: () => void) => operation(),
  };
  const createService = () =>
    new ProjectSyncService({
      repo,
      skillStore: {},
      backup: () => true,
      installed: () => false,
    } as unknown as ConstructorParameters<typeof ProjectSyncService>[0]);
  return { repo, records, service: createService(), createService, workspaces };
}

function linkedWorkspaces() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "library-exclude-")));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const state = fixture(root, 2);
  const [a, b] = state.workspaces;
  if (!a || !b) throw Error("fixture");
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "core.excludesFile=", "-c", "core.hooksPath=", ...args], {
      cwd,
      encoding: "utf8",
      timeout: 10000,
      stdio: ["ignore", "pipe", "pipe"],
    });
  git(a.path, "init", "-b", "main");
  git(a.path, "worktree", "add", "--orphan", "-b", "linked", b.path);
  mkdirSync(join(a.path, ".git", "info"), { recursive: true });
  const exclude = join(a.path, ".git", "info", "exclude");
  const user = "# keep this  \r\n.env\r\n\r\n";
  writeFileSync(exclude, user);
  const config = { enabled: true, skillDelivery: "inherit" } as const;
  state.repo.librarySettings.mockReturnValue({
    ...DEFAULT_LIBRARY_SETTINGS,
    nativeSync: {
      ...DEFAULT_LIBRARY_SETTINGS.nativeSync,
      executors: {
        codex: { ...config, kinds: ["instruction"] },
        claude: { ...config, kinds: ["instruction", "mcp"] },
      },
    },
  });
  const instruction = (workspaceId: string, executor = "codex") => ({
    id: `${workspaceId}-${executor}`,
    resource: { kind: "instruction", name: executor, order: 1, text: workspaceId },
    targets: [{ workspaceId, executor }],
  });
  const read = () => readFileSync(exclude, "utf8");
  const changes = (cwd: string) => git(cwd, "status", "--porcelain", "-uall");
  return { ...state, a, b, exclude, user, instruction, read, changes };
}

it("merges shared Git exclusions once in either workspace order and across single syncs", () => {
  const { repo, service, createService, workspaces, a, b, exclude, user, instruction, read, changes } =
    linkedWorkspaces();
  repo.library.mockReturnValue([instruction(a.id)]);
  const beforeSync: string[] = [];
  repo.workspace.mockImplementation((id) => {
    beforeSync.push(read());
    return workspaces.find((w) => w.id === id);
  });
  expect(service.syncAllWorkspaces().map((s) => s.excludedCount)).toEqual([1, 1]);
  expect(beforeSync).toEqual([user, user]);
  expect(repo.nativeApplied).toHaveBeenCalledTimes(1);
  expect(changes(a.path)).toBe("");
  const first = read();
  workspaces.reverse();
  expect(service.syncAllWorkspaces().map((s) => s.excludedCount)).toEqual([1, 1]);
  expect(createService().syncWorkspace(b.id).excludedCount).toBe(1);
  expect(read()).toBe(first);

  const suffix = "# user added this later\n!CLAUDE.local.md\n";
  writeFileSync(exclude, first + suffix);
  repo.library.mockReturnValue([instruction(a.id), instruction(b.id), instruction(b.id, "claude")]);
  expect(service.syncWorkspace(b.id).excludedCount).toBe(2);
  expect(service.listStatuses().map((s) => s.excludedCount)).toEqual([2, 2]);
  expect(read().match(/AGENTS\.override\.md/g)).toHaveLength(1);
  expect(changes(b.path)).toBe("?? CLAUDE.local.md\n");
  repo.library.mockReturnValue([instruction(a.id)]);
  expect(createService().syncWorkspace(b.id).excludedCount).toBe(1);
  expect(read()).toBe(first + suffix);
  expect(changes(a.path)).toBe("");
  repo.library.mockReturnValue([]);
  expect(service.syncWorkspace(a.id).excludedCount).toBe(0);
  expect(read()).toBe(user + suffix);
});

it("drops a withdrawn MCP exclusion immediately when the project still has user settings", () => {
  const { repo, service, a, b, instruction, changes, read } = linkedWorkspaces();
  const path = join(b.path, ".mcp.json");
  const original = { mcpServers: { mine: { command: "local" } } };
  writeFileSync(path, JSON.stringify(original));
  repo.library.mockReturnValue([
    instruction(a.id),
    {
      id: "mcp",
      resource: { kind: "mcp", name: "demo", server: { transport: "stdio", command: "demo", args: [], env: [] } },
      targets: [{ workspaceId: b.id, executor: "claude" }],
    },
  ]);
  expect(service.syncAllWorkspaces().map((s) => s.excludedCount)).toEqual([2, 2]);
  expect(changes(b.path)).toBe("");
  repo.library.mockReturnValue([instruction(a.id)]);
  expect(service.syncWorkspace(b.id).excludedCount).toBe(1);
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(original);
  expect(read()).not.toContain(".mcp.json");
  expect(changes(b.path)).toBe("?? .mcp.json\n");
  expect(changes(a.path)).toBe("");
});

it("retains a failed sibling's exclusion and preserves external edits during retry", () => {
  const { repo, service, a, b, instruction, read, changes } = linkedWorkspaces();
  repo.library.mockReturnValue([instruction(a.id)]);
  service.syncAllWorkspaces();
  const file = join(a.path, "AGENTS.override.md");
  const edited = readFileSync(file, "utf8").replace(a.id, "outside edit");
  writeFileSync(file, edited);
  repo.library.mockReturnValue([instruction(b.id, "claude")]);
  repo.workspace.mockImplementationOnce(() => {
    throw Error("workspace unavailable");
  });
  expect(service.syncAllWorkspaces()).toMatchObject([{ workspaceId: b.id, excludedCount: 2 }]);
  expect(service.problems).toMatchObject([{ workspaceId: a.id, code: "io_error" }]);
  expect(changes(a.path)).toBe("");
  expect(service.syncAllWorkspaces().map((s) => s.excludedCount)).toEqual([2, 2]);
  expect(service.problems).toMatchObject([{ workspaceId: a.id, code: "user_modified" }]);
  expect(readFileSync(file, "utf8")).toBe(edited);
  a.archived = true;
  expect(service.syncWorkspace(b.id).excludedCount).toBe(1);
  expect(read()).not.toContain("AGENTS.override.md");
  expect(read()).toContain("CLAUDE.local.md");
});

it("leaves competing Git exclude writers and ambiguous marker blocks untouched", () => {
  const { service, repo, a, exclude, user, read, instruction } = linkedWorkspaces();
  repo.library.mockReturnValue([instruction(a.id)]);
  const lock = `${exclude}.lock`;
  writeFileSync(lock, "in use");
  expect(service.syncAllWorkspaces()).toEqual([]);
  expect(readFileSync(lock, "utf8")).toBe("in use");
  expect(read()).toBe(user);
  rmSync(lock);
  const broken = `${user}# >>> ramulus-library\nmine\n`;
  writeFileSync(exclude, broken);
  expect(() => service.syncWorkspace(a.id)).toThrow(/Ambiguous/);
  expect(read()).toBe(broken);
  writeFileSync(exclude, user);
  expect(service.syncAllWorkspaces().map((s) => s.excludedCount)).toEqual([1, 1]);
  expect(service.problems).toEqual([]);
});

it("indexes 100 paths and 1000 applied rows once, including status reads", () => {
  const root = mkdtempSync(join(tmpdir(), "library-batch-"));
  try {
    const { repo, records, service, workspaces } = fixture(root, 100);
    for (const ws of workspaces)
      for (let i = 0; i < 10; i++) {
        const id = `${ws.id}-${i}`;
        records.set(id, {
          id,
          executor: `ws:${ws.id}:retired`,
          kind: "skill",
          entryKey: String(i),
          entryId: null,
          path: join(ws.path, String(i)),
          hash: id,
          syncedAt: 1,
        });
      }
    for (const read of [() => service.syncAllWorkspaces(), () => service.listStatuses()]) {
      vi.clearAllMocks();
      const status = read();
      expect(status).toHaveLength(100);
      expect(status.every((s) => s.appliedCount === 10)).toBe(true);
      expect(repo.workspaces).toHaveBeenCalledTimes(1);
      expect(repo.nativeApplied).toHaveBeenCalledTimes(1);
      expect(repo.librarySettings.mock.calls.length).toBeLessThanOrEqual(1);
      expect(repo.library.mock.calls.length).toBeLessThanOrEqual(1);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("isolates a workspace write failure and retries with current ownership on the next pass", () => {
  const root = mkdtempSync(join(tmpdir(), "library-retry-"));
  try {
    const { repo, service, records, workspaces } = fixture(root, 2);
    const [a, b] = workspaces;
    if (!a || !b) throw Error("fixture");
    for (const ws of workspaces) {
      const id = `${ws.id}-retired`;
      records.set(id, {
        id,
        executor: `ws:${ws.id}:retired`,
        kind: "instruction",
        entryKey: "default",
        entryId: null,
        path: join(ws.path, "old.md"),
        hash: id,
        syncedAt: 1,
      });
      writeFileSync(join(ws.path, "old.md"), "external edit");
    }
    repo.deleteNativeApplied.mockImplementationOnce(() => {
      throw Error("store unavailable");
    });
    expect(service.syncAllWorkspaces().map((s) => s.workspaceId)).toEqual([b.id]);
    expect(service.problems).toMatchObject([{ workspaceId: a.id, code: "io_error" }]);
    expect([...records.keys()]).toEqual([`${a.id}-retired`]);
    expect(service.syncAllWorkspaces().map((s) => s.appliedCount)).toEqual([0, 0]);
    expect(service.problems).toEqual([]);
    expect(records.size).toBe(0);
    expect(readFileSync(join(a.path, "old.md"), "utf8")).toBe("external edit");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
