import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { LibrarySettings } from "@ramulus/core";
import { afterEach, expect, it, vi } from "vitest";
import { openDb } from "../../../storage/db.ts";
import { Repo } from "../../../storage/repo.ts";
import { LibraryPluginService } from "../plugins.ts";
import { SkillStoreService } from "../skill-store.ts";
import { NativeSyncService } from "./service.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
});

function trial() {
  const root = mkdtempSync(join(tmpdir(), "ramulus-plugin-targets-"));
  const dataDir = join(root, "host");
  const home = join(root, "home");
  const source = join(root, "plugin");
  const name = "review-kit";
  const skill = "summary-card";
  const folder = join(source, "skills", skill);
  const claude = join(home, ".claude", "skills", skill);
  const codex = join(home, ".codex", "skills", skill);
  for (const dir of [dataDir, join(home, ".claude"), join(home, ".codex"), folder, join(source, ".claude-plugin")])
    mkdirSync(dir, { recursive: true });
  function release(version: string, description = "Example") {
    writeFileSync(join(source, ".claude-plugin", "plugin.json"), JSON.stringify({ name, version }));
    writeFileSync(join(folder, "SKILL.md"), `---\nname: ${skill}\ndescription: ${description}\n---\n\n# ${version}\n`);
    writeFileSync(join(folder, "asset.txt"), version);
  }
  function open() {
    const db = openDb(join(dataDir, "host.db"));
    const repo = new Repo(db, () => ({ unavailable: null, branch: null, primary: true, worktree: false }));
    const skillStore = new SkillStoreService(dataDir);
    const options = { dataDir, home, repo, skillStore, env: { HOME: home }, checkPath: false };
    const plugins = new LibraryPluginService(options);
    const native = new NativeSyncService(options);
    const stopPluginTurns = native.watchPluginTurns();
    let closed = false;
    return {
      db,
      repo,
      plugins,
      native,
      stopPluginTurns,
      close() {
        if (closed) return;
        closed = true;
        stopPluginTurns();
        plugins.stop();
        db.close();
      },
    };
  }
  let current = open();
  cleanup.push(() => {
    current.close();
    rmSync(root, { recursive: true, force: true });
  });
  current.repo.write(() =>
    current.repo.saveLibrarySettings(
      LibrarySettings.parse({
        nativeSync: {
          enabled: true,
          projectSync: false,
          executors: {
            codex: { enabled: true, kinds: ["skill"], skillDelivery: "copy" },
            claude: { enabled: true, kinds: ["skill"], skillDelivery: "link" },
          },
        },
      }),
    ),
  );
  release("1.0.0");
  const asset = (dir: string) => readFileSync(join(dir, "asset.txt"), "utf8");
  const install = async () => {
    await current.plugins.install({ source, executors: ["claude", "codex"] });
    await current.native.syncNow();
    expect(asset(claude)).toBe("1.0.0");
    expect(asset(codex)).toBe("1.0.0");
    return current.repo.library()[0]!;
  };
  return {
    root,
    dataDir,
    source,
    name,
    skill,
    release,
    asset,
    claude,
    codex,
    install,
    ...current,
    interrupt(point: string, path: string) {
      current.close();
      const worker = fileURLToPath(new URL("../../../testing/plugin-delivery-crash-child.ts", import.meta.url));
      const outcome = spawnSync(process.execPath, [worker, root, point, path], {
        cwd: root,
        env: {
          HOME: home,
          TMPDIR: root,
          TEMP: root,
          TMP: root,
          ...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {}),
        },
        encoding: "utf8",
        timeout: 20000,
        killSignal: "SIGKILL",
        maxBuffer: 16384,
      });
      expect(outcome.error).toBeUndefined();
      expect(outcome.stdout, outcome.stderr).toContain(`reached ${point}\n`);
      if (process.platform === "win32") expect(outcome.status).not.toBe(0);
      else expect(outcome.signal).toBe("SIGKILL");
    },
    reopen() {
      current.close();
      current = open();
      return current;
    },
  };
}

function inFlight(t: ReturnType<typeof trial>, id: string, executor = "claude", workspaceId = "session") {
  const agentId = `reader-${id}`;
  const turn = {
    id,
    agentId,
    executor,
    index: 1,
    startedAt: 1,
    endedAt: null,
    message: null,
    status: "running" as const,
  };
  t.repo.write(() => {
    if (!t.repo.workspace(workspaceId)) {
      t.repo.saveProject({ id: "sessions", name: "Sessions", createdAt: 1, personal: false });
      t.repo.saveWorkspace({
        id: workspaceId,
        projectId: "sessions",
        hostId: "h",
        name: "Session",
        path: t.root,
        branch: null,
        primary: true,
        worktree: false,
        role: null,
        unavailable: null,
        archived: false,
        createdAt: 1,
      });
    }
    t.repo.saveAgent({
      id: agentId,
      workspaceId,
      title: id,
      executor,
      model: null,
      effort: null,
      permissionMode: "ask",
      parentId: null,
      forkOf: null,
      state: "running",
      attention: null,
      unread: false,
      archived: false,
      pinned: false,
      nativeRef: null,
      createdAt: 1,
      updatedAt: 1,
    });
    t.repo.saveTurn(turn);
  });
  return (wake = true) => {
    if (!wake) t.stopPluginTurns();
    t.repo.write(() => t.repo.saveTurn({ ...turn, status: "completed", endedAt: 2 }));
  };
}

it("waits for the last reader, coalesces updates and advances other executors immediately", async () => {
  const t = trial();
  const entry = await t.install();
  const first = inFlight(t, "one");
  const second = inFlight(t, "two");
  const sync = vi.spyOn(t.native, "scheduleSync");
  for (const version of ["1.1.0", "1.2.0"]) {
    t.release(version);
    await t.plugins.update(t.name);
    const status = await t.native.syncNow();
    expect(status.problems).toEqual([]);
    expect(status.executors.find((r) => r.executor === "claude")?.appliedItems).toContainEqual(
      expect.objectContaining({ entryId: entry.id, revision: entry.revision, waitingForTurn: true }),
    );
    expect(t.asset(t.claude)).toBe("1.0.0");
    expect(t.asset(t.codex)).toBe(version);
  }
  inFlight(t, "other", "codex")();
  first();
  expect(sync).not.toHaveBeenCalled();
  second();
  await vi.waitFor(() => expect(t.asset(t.claude)).toBe("1.2.0"));
  expect(sync).toHaveBeenCalledTimes(1);
  expect(t.repo.plugins.records("nativeDeferred")).toEqual([]);
  expect(t.native.status().executors.find((r) => r.executor === "claude")?.appliedItems).toContainEqual(
    expect.objectContaining({ entryId: entry.id, revision: entry.revision + 2 }),
  );
});

it.each(["failed", "interrupted", "completed"] as const)(
  "uses only committed %s child turns, rechecking a later reader before delivery",
  async (status) => {
    const t = trial();
    await t.install();
    const finishParent = inFlight(t, "parent");
    inFlight(t, "child");
    t.repo.write(() => t.repo.saveAgent({ ...t.repo.agent("reader-child")!, parentId: "reader-parent" }));
    t.release("1.1.0");
    await t.plugins.update(t.name);
    await t.native.syncNow();
    const sync = vi.spyOn(t.native, "scheduleSync");
    finishParent();
    const ended = { ...t.repo.turn("child")!, status, endedAt: 3 };
    expect(() =>
      t.repo.write(() => {
        t.repo.saveTurn(ended);
        throw Error("rollback");
      }),
    ).toThrow("rollback");
    expect(sync).not.toHaveBeenCalled();
    expect(t.repo.turn("child")?.status).toBe("running");
    const finishLater = inFlight(t, "another-reader");
    t.repo.write(() => t.repo.saveTurn(ended));
    expect(sync).toHaveBeenCalledTimes(1);
    // Wait for the actual queued sync. No additional manual pass is needed.
    await vi.waitFor(() =>
      expect(
        t.native
          .status()
          .executors.find((r) => r.executor === "claude")
          ?.appliedItems?.some((i) => i.waitingForTurn),
      ).toBe(true),
    );
    expect(t.asset(t.claude)).toBe("1.0.0");
    finishLater();
    await vi.waitFor(() => expect(t.asset(t.claude)).toBe("1.1.0"));
    expect(sync).toHaveBeenCalledTimes(2);
    expect(t.repo.plugins.records("nativeDeferred")).toEqual([]);
  },
);

it("retains pending readers when a full sync fails before it can inspect the target", async () => {
  const t = trial();
  const entry = await t.install();
  const finish = inFlight(t, "waiting");
  t.release("1.1.0");
  await t.plugins.update(t.name);
  await t.native.syncNow();
  expect(t.asset(t.claude)).toBe("1.0.0");
  const interrupted = vi.spyOn(t.repo, "library").mockImplementationOnce(() => {
    throw Error("interrupted scan");
  });
  try {
    await expect(t.native.syncNow()).rejects.toThrow("interrupted scan");
  } finally {
    interrupted.mockRestore();
  }
  expect(t.native.status().executors.find((r) => r.executor === "claude")?.appliedItems).toContainEqual(
    expect.objectContaining({ entryId: entry.id, waitingForTurn: true }),
  );
  finish();
  await vi.waitFor(() => expect(t.asset(t.claude)).toBe("1.1.0"));
  expect(t.repo.plugins.records("nativeDeferred")).toEqual([]);
});

it("replays only the intent to refresh on restart, rechecking local changes", async () => {
  const t = trial();
  const entry = await t.install();
  const end = inFlight(t, "turn");
  t.release("1.1.0");
  await t.plugins.update(t.name);
  await t.native.syncNow();
  expect(t.asset(t.claude)).toBe("1.0.0");
  end(false);
  writeFileSync(join(t.claude, "asset.txt"), "mine");
  const next = t.reopen();
  next.native.recoverPluginDeliveries();
  await vi.waitFor(() =>
    expect(next.native.status().problems).toContainEqual(
      expect.objectContaining({ entryId: entry.id, code: "user_modified" }),
    ),
  );
  expect(t.asset(t.claude)).toBe("mine");
  expect(next.repo.plugins.records("nativeDeferred")).toEqual([]);
});

it("refreshes an intact deferred copy on startup without another release or manual sync", async () => {
  const t = trial();
  await t.install();
  const end = inFlight(t, "turn", "codex");
  t.release("1.1.0");
  await t.plugins.update(t.name);
  await t.native.syncNow();
  expect(t.asset(t.codex)).toBe("1.0.0");
  end(false);
  const next = t.reopen();
  next.native.recoverPluginDeliveries();
  await vi.waitFor(() => expect(t.asset(t.codex)).toBe("1.1.0"));
  expect(next.repo.plugins.records("nativeDeferred")).toEqual([]);
});

it("withdraws shared Skills during a running turn and never resurrects them on release", async () => {
  const t = trial();
  await t.install();
  const settings = t.repo.librarySettings();
  t.repo.write(() =>
    t.repo.saveLibrarySettings({ ...settings, nativeSync: { ...settings.nativeSync, sharedAgentsSkillsDir: true } }),
  );
  await t.native.syncNow();
  const shared = join(t.root, "home", ".agents", "skills", t.skill);
  const end = inFlight(t, "turn", "codex");
  t.release("1.1.0");
  await t.plugins.update(t.name);
  await t.native.syncNow();
  expect(t.asset(shared)).toBe("1.0.0");
  expect(t.asset(t.claude)).toBe("1.1.0");
  t.plugins.toggle(t.name, true);
  await t.native.syncNow();
  expect(existsSync(shared)).toBe(false);
  const sync = vi.spyOn(t.native, "scheduleSync");
  end();
  expect(sync).not.toHaveBeenCalled();
  expect(t.repo.plugins.records("nativeDeferred")).toEqual([]);
});

it("keeps the router and slash command on the delivered revision until turn settlement", async () => {
  const t = trial();
  await t.install();
  const router = routes(t);
  await router.set(true);
  const index = join(router.claudeDir, "SKILL.md");
  const before = [index, router.command].map((path) => readFileSync(path, "utf8"));
  const end = inFlight(t, "turn");
  t.release("1.1.0", "Updated summary");
  await t.plugins.update(t.name);
  expect((await t.native.syncNow()).problems).toEqual([]);
  expect(t.asset(router.claude)).toBe("1.0.0");
  expect([index, router.command].map((path) => readFileSync(path, "utf8"))).toEqual(before);
  end();
  await vi.waitFor(() => expect(t.asset(router.claude)).toBe("1.1.0"));
  expect(readFileSync(index, "utf8")).toContain("Updated summary");
});

it("keeps project delivery local to the workspace that can read it", async () => {
  const t = trial();
  await t.install();
  const path = join(t.root, "project");
  mkdirSync(path);
  const workspace = project(t, path);
  const asset = () => t.asset(join(path, ".claude", "skills", t.skill));
  await t.native.syncNow();
  const other = inFlight(t, "other");
  t.release("1.1.0");
  await t.plugins.update(t.name);
  await t.native.syncNow();
  expect(asset()).toBe("1.1.0");
  const end = inFlight(t, "here", "claude", workspace);
  t.release("1.2.0");
  await t.plugins.update(t.name);
  await t.native.syncNow();
  expect(asset()).toBe("1.1.0");
  end();
  await vi.waitFor(() => expect(asset()).toBe("1.2.0"));
  expect(t.asset(t.claude)).toBe("1.0.0");
  other();
  await vi.waitFor(() => expect(t.asset(t.claude)).toBe("1.2.0"));
});

it.each(["directory", "foreignLink", "missingLink"] as const)(
  "preserves a %s replacing one native plugin link through update and restart",
  async (kind) => {
    const t = trial();
    const entry = await t.install();
    rmSync(t.claude, { recursive: true, force: true });
    const external = join(t.root, "external");
    const owner = kind === "directory" ? t.claude : external;
    if (kind !== "missingLink") {
      mkdirSync(owner, { recursive: true });
      writeFileSync(join(owner, "asset.txt"), "local");
    }
    if (kind !== "directory") symlinkSync(external, t.claude, process.platform === "win32" ? "junction" : "dir");
    t.release("1.1.0");
    const result = await t.plugins.update(t.name);
    expect(result.version).toBe("1.1.0");
    const verify = async (native: NativeSyncService) => {
      const state = await native.syncNow();
      expect(state.problems).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "skill",
            executor: "claude",
            entryId: entry.id,
            code: "user_modified",
            pluginSkill: true,
          }),
        ]),
      );
      const applied = (id: string) =>
        state.executors.find((e) => e.executor === id)?.appliedItems?.find((i) => i.entryId === entry.id);
      expect(applied("claude")?.revision).toBe(1);
      expect(applied("codex")?.revision).toBe(2);
      expect(t.asset(t.codex)).toBe("1.1.0");
      if (kind !== "missingLink") expect(t.asset(owner)).toBe("local");
      expect(lstatSync(t.claude).isSymbolicLink()).toBe(kind !== "directory");
      if (kind === "missingLink") expect(existsSync(t.claude)).toBe(false);
    };
    await verify(t.native);
    const next = t.reopen();
    await verify(next.native);
    rmSync(t.claude, { recursive: true, force: true });
    expect((await next.native.syncNow()).problems.filter((p) => p.entryId === entry.id)).toEqual([]);
    expect(t.asset(t.claude)).toBe("1.1.0");
    expect(next.plugins.list()[0]?.generation).toBe(result.generation);
  },
);

it("keeps one native revision pinned and updates the other across a restart and withdrawal", async () => {
  const t = trial();
  const entry = await t.install();
  t.repo.write(() =>
    t.repo.saveLibraryEntry({
      ...entry,
      targets: entry.targets.map((target) =>
        target.executor === "codex" ? { ...target, pinnedRevision: entry.revision } : target,
      ),
    }),
  );
  t.release("1.1.0");
  await t.plugins.update(t.name);
  const next = t.reopen();
  await next.native.syncNow();
  expect(t.asset(t.codex)).toBe("1.0.0");
  expect(t.asset(t.claude)).toBe("1.1.0");
  writeFileSync(join(t.codex, "asset.txt"), "edited");
  next.plugins.toggle(t.name, true);
  await next.native.syncNow();
  expect(t.asset(t.codex)).toBe("edited");
  expect(lstatSync(t.claude, { throwIfNoEntry: false })).toBeUndefined();
});

it("reports shared directory drift without removing a replacement when the bundle is disabled", async () => {
  const t = trial();
  const entry = await t.install();
  const settings = t.repo.librarySettings();
  t.repo.write(() =>
    t.repo.saveLibrarySettings({ ...settings, nativeSync: { ...settings.nativeSync, sharedAgentsSkillsDir: true } }),
  );
  await t.native.syncNow();
  const path = join(t.root, "home", ".agents", "skills", t.skill);
  expect(t.asset(path)).toBe("1.0.0");
  rmSync(path, { recursive: true, force: true });
  const replacement = join(t.root, "host", "library", "skills-local", t.skill);
  mkdirSync(replacement, { recursive: true });
  writeFileSync(join(replacement, "asset.txt"), "personal");
  symlinkSync(replacement, path, process.platform === "win32" ? "junction" : "dir");
  t.release("1.1.0");
  await t.plugins.update(t.name);
  expect((await t.native.syncNow()).problems).toContainEqual(
    expect.objectContaining({ executor: "shared-agents", entryId: entry.id, code: "user_modified" }),
  );
  const problemId = `skill:shared-agents:${t.skill}`;
  await expect(t.native.resolveConflict(problemId, "keep_mine")).rejects.toMatchObject({ code: "forbidden" });
  await expect(t.native.resolveConflict(problemId, "use_ramulus")).rejects.toMatchObject({ code: "forbidden" });
  expect(t.asset(path)).toBe("personal");
  t.plugins.toggle(t.name, true);
  await t.native.syncNow();
  expect(t.asset(path)).toBe("personal");
});

it("rejects forced writes and imports, then detaches only the changed target without creating a revision", async () => {
  const t = trial();
  const original = await t.install();
  const id = `skill:codex:${t.skill}`;
  writeFileSync(join(t.codex, "asset.txt"), "edited");
  const status = await t.native.syncNow("manual", new Set([id]));
  expect(status.problems).toContainEqual(expect.objectContaining({ id, pluginSkill: true }));
  await expect(t.native.takeEdits(id)).rejects.toMatchObject({ code: "forbidden" });
  for (const action of ["use_ramulus", "take_edits", "import"] as const) {
    await expect(t.native.resolveConflict(id, action)).rejects.toMatchObject({ code: "forbidden" });
  }
  expect(t.asset(t.claude)).toBe("1.0.0");
  const updated = await t.native.resolveConflict(id, "keep_mine");
  expect(updated.problems.some((p) => p.id === id)).toBe(false);
  const entry = t.repo.libraryEntry(original.id)!;
  expect(entry.targets.map((target) => target.executor)).toEqual(["claude"]);
  expect(entry.revision).toBe(original.revision);
  const next = t.reopen();
  t.release("1.1.0");
  await next.plugins.update(t.name);
  await next.native.syncNow();
  expect(t.asset(t.claude)).toBe("1.1.0");
  expect(t.asset(t.codex)).toBe("edited");
  expect(next.repo.libraryEntry(original.id)?.revision).toBe(original.revision + 1);
});

it("blocks local import even before the first native write", async () => {
  const t = trial();
  mkdirSync(t.codex, { recursive: true });
  writeFileSync(join(t.codex, "asset.txt"), "personal");
  await t.plugins.install({ source: join(t.root, "plugin"), executors: ["codex"] });
  const id = `skill:codex:${t.skill}`;
  const status = await t.native.syncNow();
  expect(status.problems).toContainEqual(expect.objectContaining({ id, pluginSkill: true, code: "user_owned_clash" }));
  await expect(t.native.resolveConflict(id, "import")).rejects.toMatchObject({ code: "forbidden" });
  await expect(t.native.resolveConflict(id, "use_ramulus")).rejects.toMatchObject({ code: "forbidden" });
  await t.native.resolveConflict(id, "keep_mine");
  expect(t.asset(t.codex)).toBe("personal");
});

function routes(t: ReturnType<typeof trial>) {
  const claudeDir = join(t.claude, "..", "ramulus-skills");
  const codexDir = join(t.codex, "..", "ramulus-skills");
  const command = join(t.claude, "..", "..", "commands", `${t.skill}.md`);
  async function set(enabled: boolean, generateSlashStubs = true) {
    t.repo.write(() =>
      t.repo.saveLibrarySettings({
        ...t.repo.librarySettings(),
        skillRouter: { enabled, generateSlashStubs },
      }),
    );
    return t.native.syncNow();
  }
  function canRead() {
    const path = join(t.claude, "..", "..", "settings.json");
    return (
      existsSync(path) &&
      !!JSON.parse(readFileSync(path, "utf8")).permissions?.allow?.some((r: string) =>
        r.includes("/ramulus-skills/**)"),
      )
    );
  }
  return {
    claudeDir,
    codexDir,
    command,
    canRead,
    set,
    claude: join(claudeDir, ".skills", t.skill),
    codex: join(codexDir, ".skills", t.skill),
  };
}

it.each([
  ["claude", "prepared"],
  ["codex", "prepared"],
  ["claude", "previousMoved"],
  ["codex", "previousMoved"],
  ["claude", "installed"],
  ["codex", "installed"],
  ["claude", "receiptWritten"],
  ["codex", "receiptWritten"],
] as const)("recovers %s after a kill at %s without adopting another installation", async (executor, point) => {
  const t = trial();
  const entry = await t.install();
  t.release("1.1.0");
  const release = await t.plugins.update(t.name);
  const path = t[executor];
  const previous = lstatSync(path).isSymbolicLink() ? readlinkSync(path) : null;
  t.interrupt(point, path);
  if (point === "previousMoved") expect(existsSync(path)).toBe(false);
  else expect(t.asset(path)).toBe(point === "prepared" ? "1.0.0" : "1.1.0");
  const installed = point === "previousMoved" || point === "prepared" ? null : lstatSync(path).ino;
  for (const retry of [0, 1]) {
    const { repo, native, plugins } = t.reopen();
    expect(repo.plugins.records("nativeSwap")).toHaveLength(retry === 0 ? 1 : 0);
    const state = await native.syncNow();
    expect(state.problems).toEqual([]);
    expect(repo.plugins.records("nativeSwap")).toHaveLength(0);
    expect(plugins.list()[0]?.generation).toBe(release.generation);
    if (installed !== null) expect(lstatSync(path).ino).toBe(installed);
    if (previous) {
      expect(existsSync(previous)).toBe(false);
      const projections = join(previous, "..", "..");
      expect(readdirSync(projections)).toHaveLength(1);
      expect(t.asset(readlinkSync(path))).toBe("1.1.0");
    }
    for (const id of ["claude", "codex"] as const) {
      expect(t.asset(t[id])).toBe("1.1.0");
      expect(repo.nativeApplied(id).find((record) => record.entryId === entry.id)?.meta?.revision).toBe("2");
      expect(readdirSync(join(t[id], "..")).filter((file) => file.startsWith(".ramulus-skill-"))).toEqual([]);
    }
  }
});

it.each(["edit", "replace"] as const)("preserves an old linked projection after a concurrent %s", async (change) => {
  const t = trial();
  await t.install();
  if (!lstatSync(t.claude).isSymbolicLink()) return;
  t.release("1.1.0");
  await t.plugins.update(t.name);
  t.interrupt("installed", t.claude);
  const staging = readdirSync(join(t.claude, "..")).find((file) => file.startsWith(".ramulus-skill-"))!;
  const backup = join(t.claude, "..", staging, "previous");
  const old = readlinkSync(backup);
  if (change === "edit") writeFileSync(join(old, "asset.txt"), "kept");
  else {
    const moved = join(t.root, "moved");
    renameSync(old, moved);
    cpSync(moved, old, { recursive: true });
  }
  const inode = lstatSync(old).ino;
  for (const retry of [0, 1]) {
    const { repo, native } = t.reopen();
    expect(repo.plugins.records("nativeSwap")).toHaveLength(retry ? 0 : 1);
    expect((await native.syncNow()).problems).toEqual([]);
    expect(t.asset(t.claude)).toBe("1.1.0");
    expect(lstatSync(old).ino).toBe(inode);
    expect(t.asset(backup)).toBe(change === "edit" ? "kept" : "1.0.0");
  }
});

it.each(["member", "index", "command", "stub"] as const)(
  "recovers a first routed %s before its receipt commits",
  async (role) => {
    const t = trial();
    const r = routes(t);
    t.repo.write(() =>
      t.repo.saveLibrarySettings({
        ...t.repo.librarySettings(),
        skillRouter: { enabled: true, generateSlashStubs: true },
      }),
    );
    await t.plugins.install({ source: join(t.root, "plugin"), executors: ["claude", "codex"] });
    const path = { member: r.claude, index: join(r.codexDir, "SKILL.md"), command: r.command, stub: t.codex }[role];
    t.interrupt("receiptWritten", path);
    const file = lstatSync(path);
    for (const retry of [0, 1]) {
      const { repo, native } = t.reopen();
      expect(repo.plugins.records("nativeSwap")).toHaveLength(retry === 0 ? 1 : 0);
      const state = await native.syncNow();
      expect(state.problems).toEqual([]);
      expect(repo.plugins.records("nativeSwap")).toEqual([]);
      expect(lstatSync(path).ino).toBe(file.ino);
      expect(t.asset(r.claude)).toBe("1.0.0");
      expect(t.asset(r.codex)).toBe("1.0.0");
      expect(r.canRead()).toBe(true);
      expect(readFileSync(r.command, "utf8")).toContain(r.claude);
      expect(readFileSync(join(t.codex, "SKILL.md"), "utf8")).toContain(r.codex);
    }
  },
);

it.each(["claude", "codex"] as const)("preserves a local edit through the interrupted %s target", async (executor) => {
  const t = trial();
  const entry = await t.install();
  t.release("1.1.0");
  await t.plugins.update(t.name);
  const target = t[executor];
  t.interrupt("installed", target);
  writeFileSync(join(target, "asset.txt"), "edited after install");
  for (const retry of [0, 1]) {
    const { repo, native } = t.reopen();
    expect(repo.plugins.records("nativeSwap")).toHaveLength(retry === 0 ? 1 : 0);
    const state = await native.syncNow();
    expect(state.problems).toContainEqual(
      expect.objectContaining({ executor, entryId: entry.id, code: "user_modified" }),
    );
    expect(repo.nativeApplied(executor).find((record) => record.entryId === entry.id)?.meta?.revision).toBe("1");
    expect(t.asset(target)).toBe("edited after install");
    const staging = readdirSync(join(target, "..")).filter((file) => file.startsWith(".ramulus-skill-"));
    expect(staging).toHaveLength(1);
    expect(t.asset(join(target, "..", staging[0]!, "previous"))).toBe("1.0.0");
  }
});

it("changes delivery mode without sharing package bytes or treating slash stubs as installed revisions", async () => {
  const t = trial();
  const entry = await t.install();
  const r = routes(t);
  const first = await r.set(true);
  expect(first.problems).toEqual([]);
  expect(r.canRead()).toBe(true);
  expect(lstatSync(r.claude).isSymbolicLink()).toBe(true);
  expect(lstatSync(r.codex).isDirectory()).toBe(true);
  expect(readFileSync(r.command, "utf8")).toContain(r.claude);
  expect(readFileSync(join(t.codex, "SKILL.md"), "utf8")).toContain(r.codex);
  for (const key of ["claude", "codex"] as const) {
    const applied = first.executors
      .find((e) => e.executor === key)
      ?.appliedItems?.filter((item) => item.entryId === entry.id);
    expect(applied).toMatchObject([{ revision: 1, path: r[key] }]);
    expect(t.asset(r[key])).toBe("1.0.0");
  }
  t.release("1.1.0");
  await t.plugins.update(t.name);
  expect((await r.set(true, false)).problems).toEqual([]);
  expect(t.asset(r.claude)).toBe("1.1.0");
  expect(t.asset(r.codex)).toBe("1.1.0");
  expect(existsSync(t.codex)).toBe(false);
  expect(existsSync(r.command)).toBe(false);
  expect((await r.set(true)).problems).toEqual([]);
  expect((await r.set(false)).problems).toEqual([]);
  expect(r.canRead()).toBe(false);
  expect(t.asset(t.claude)).toBe("1.1.0");
  expect(t.asset(t.codex)).toBe("1.1.0");
  for (const path of [r.command, r.claudeDir, r.codexDir]) expect(existsSync(path)).toBe(false);
});

it("keeps edits in a routed projection during updates, restart, retry and withdrawal", async () => {
  const t = trial();
  const entry = await t.install();
  const r = routes(t);
  expect((await r.set(true)).problems).toEqual([]);
  writeFileSync(join(r.claude, "asset.txt"), "local");
  t.release("1.1.0");
  await t.plugins.update(t.name);
  const id = `skill:claude:routed:${t.skill}`;
  const conflict = async (native: NativeSyncService) => {
    const status = await native.syncNow("retry", new Set([id]));
    expect(status.problems).toContainEqual(
      expect.objectContaining({ id, entryId: entry.id, pluginSkill: true, code: "user_modified" }),
    );
    expect(t.asset(r.claude)).toBe("local");
    expect(t.asset(r.codex)).toBe("1.1.0");
    expect(existsSync(r.command)).toBe(false);
    expect(r.canRead()).toBe(false);
    expect(existsSync(join(r.claudeDir, "SKILL.md"))).toBe(false);
    await expect(native.resolveConflict(id, "use_ramulus")).rejects.toMatchObject({ code: "forbidden" });
  };
  await conflict(t.native);
  const { native } = t.reopen();
  await conflict(native);
  const kept = join(t.root, "mine");
  renameSync(r.claude, kept);
  expect((await native.syncNow()).problems).toEqual([]);
  expect(t.asset(r.claude)).toBe("1.1.0");
  expect(r.canRead()).toBe(true);
  expect(t.asset(kept)).toBe("local");
});

it("leaves changed slash shortcuts intact while updating and withdrawing their targets", async () => {
  const t = trial();
  await t.install();
  const r = routes(t);
  await r.set(true);
  writeFileSync(r.command, "user command");
  mkdirSync(join(t.codex, "user"));
  t.release("1.1.0");
  await t.plugins.update(t.name);
  const status = await t.native.syncNow();
  for (const key of ["claude", "codex"] as const) {
    expect(status.problems).toContainEqual(
      expect.objectContaining({ executor: key, code: "user_modified", pluginSkill: true }),
    );
    expect(t.asset(r[key])).toBe("1.1.0");
  }
  await r.set(true, false);
  expect(readFileSync(r.command, "utf8")).toBe("user command");
  expect(existsSync(join(t.codex, "user"))).toBe(true);
  expect((await r.set(false)).problems).toContainEqual(
    expect.objectContaining({ executor: "codex", code: "user_owned_clash" }),
  );
  expect(existsSync(join(t.codex, "user"))).toBe(true);
  expect(readFileSync(r.command, "utf8")).toBe("user command");
});

it.each(["foreign", "symlink", "index"] as const)(
  "preserves %s router contents and revokes the broad read grant",
  async (kind) => {
    const t = trial();
    await t.install();
    const r = routes(t);
    await r.set(true);
    const path =
      kind === "index"
        ? join(r.claudeDir, "SKILL.md")
        : kind === "foreign"
          ? join(r.claudeDir, "unknown")
          : join(t.root, "elsewhere");
    if (kind === "symlink") {
      renameSync(r.claudeDir, path);
      symlinkSync(path, r.claudeDir, process.platform === "win32" ? "junction" : "dir");
    } else writeFileSync(path, "mine");
    const status = await t.native.syncNow();
    expect(r.canRead()).toBe(false);
    if (kind !== "foreign")
      expect(status.problems).toContainEqual(expect.objectContaining({ executor: "claude", code: "user_modified" }));
    await r.set(false);
    if (kind === "symlink") expect(t.asset(join(path, ".skills", t.skill))).toBe("1.0.0");
    else expect(readFileSync(path, "utf8")).toBe("mine");
  },
);

// Simulate the pre-member format. Its aggregate directory hash deliberately
// ignores links and empty directories, including those added after delivery.
function aggregateReceipt(t: ReturnType<typeof trial>, executor: string, dir: string) {
  const hash = createHash("sha256");
  function visit(folder: string, base: string) {
    for (const e of readdirSync(folder, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(folder, e.name),
        path = base + e.name;
      if (e.isDirectory()) visit(full, `${path}/`);
      else if (e.isFile()) hash.update(path).update("\0").update(readFileSync(full)).update("\0");
    }
  }
  visit(dir, "");
  t.repo.write(() => {
    for (const record of t.repo.nativeApplied(executor)) {
      if (record.meta?.router === "member") t.repo.deleteNativeApplied(record.id);
      if (record.meta?.router === "index") {
        const { meta: _old, ...rest } = record;
        t.repo.saveNativeApplied({ ...rest, hash: hash.digest("hex") });
      }
    }
  });
}

it.each(["clean", "empty", "link"] as const)(
  "migrates only verified legacy router content after a %s update",
  async (kind) => {
    const t = trial();
    await t.install();
    const r = routes(t);
    await r.set(true, false);
    aggregateReceipt(t, "codex", r.codexDir);
    aggregateReceipt(t, "claude", r.claudeDir);
    const live = join(t.root, "host", "library", "skills", t.skill);
    const foreign = join(t.root, "host", "library", "canonical-skills", "unknown", t.skill);
    mkdirSync(foreign, { recursive: true });
    if (kind === "empty") mkdirSync(join(r.codex, "user"));
    rmSync(r.claude, { force: true });
    symlinkSync(kind === "link" ? foreign : live, r.claude, process.platform === "win32" ? "junction" : "dir");
    t.release("1.1.0");
    await t.plugins.update(t.name);
    const before = await t.native.syncNow();
    if (kind === "empty") {
      expect(before.problems).toContainEqual(expect.objectContaining({ executor: "codex", pluginSkill: true }));
      expect(existsSync(join(r.codex, "user"))).toBe(true);
      expect(t.asset(r.codex)).toBe("1.0.0");
    } else expect(t.asset(r.codex)).toBe("1.1.0");
    if (kind === "link") {
      expect(before.problems).toContainEqual(expect.objectContaining({ executor: "claude", pluginSkill: true }));
      expect(readlinkSync(r.claude)).toBe(foreign);
      expect(r.canRead()).toBe(false);
    } else {
      expect(before.problems.filter((p) => p.executor === "claude")).toEqual([]);
      expect(t.asset(r.claude)).toBe("1.1.0");
      expect(readlinkSync(r.claude)).not.toBe(live);
    }
  },
);

it("keeps a valid member usable while a sibling is locally modified and one shortcut path is occupied", async () => {
  const t = trial();
  const r = routes(t);
  const sibling = join(t.root, "plugin", "skills", "ready");
  mkdirSync(sibling, { recursive: true });
  writeFileSync(join(sibling, "SKILL.md"), "---\nname: ready\ndescription: Second\n---\n\n# Ready");
  await t.install();
  mkdirSync(join(t.claude, "..", "..", "commands"), { recursive: true });
  writeFileSync(r.command, "mine");
  await r.set(true);
  const unchanged = join(r.claudeDir, ".skills", "ready", "SKILL.md");
  expect(readFileSync(unchanged, "utf8")).toContain("Ready");
  writeFileSync(join(r.claude, "asset.txt"), "mine");
  writeFileSync(join(sibling, "SKILL.md"), "---\nname: ready\ndescription: Second\n---\n\n# Updated");
  t.release("1.2.0");
  await t.plugins.update(t.name);
  await t.native.syncNow();
  expect(t.asset(r.claude)).toBe("mine");
  expect(readFileSync(unchanged, "utf8")).toContain("Updated");
  const index = readFileSync(join(r.claudeDir, "SKILL.md"), "utf8");
  expect(index).toContain("**ready**");
  expect(index).not.toContain(t.skill);
  expect(readFileSync(r.command, "utf8")).toBe("mine");
  expect(r.canRead()).toBe(false);
});

function project(t: ReturnType<typeof trial>, path: string, pin = 0) {
  const entry = t.repo.library()[0]!;
  const settings = t.repo.librarySettings();
  const workspaceId = "library-test";
  const revision = entry.revision + 1;
  t.repo.write(() => {
    t.repo.saveProject({ id: "p", name: "Project", createdAt: 1, personal: false });
    t.repo.saveWorkspace({
      id: workspaceId,
      projectId: "p",
      hostId: "h",
      name: "Demo",
      path,
      branch: null,
      primary: true,
      worktree: false,
      role: null,
      unavailable: null,
      archived: false,
      createdAt: 1,
    });
    t.repo.saveLibraryEntry({
      ...entry,
      revision,
      targets: [...entry.targets, { workspaceId, executor: "claude", ...(pin ? { pinnedRevision: pin } : {}) }],
    });
    t.repo.saveLibrarySettings({
      ...settings,
      nativeSync: { ...settings.nativeSync, projectSync: true, followWorktrees: [workspaceId], skillDelivery: "copy" },
    });
  });
  return workspaceId;
}

it("delivers a workspace pin from before migration even when the package updates before first sync", async () => {
  const t = trial();
  const [record] = (await t.plugins.install({ source: t.source, executors: ["claude"] })).installed;
  const root = join(t.root, "workspace");
  mkdirSync(root);
  project(t, root, 1);
  const entry = t.repo.library()[0]!;
  expect(entry.revision).toBe(2);
  const legacy = join(t.dataDir, "library", "plugins");
  const dirPath = join(legacy, t.name);
  cpSync(record!.dirPath, dirPath, { recursive: true });
  writeFileSync(join(legacy, "registry.json"), JSON.stringify([{ ...record, generation: undefined, dirPath }]));
  t.db.exec(
    "DELETE FROM plugin_deliveries; DELETE FROM plugin_installations; DELETE FROM plugin_generations; DELETE FROM plugin_skill_revisions",
  );
  const migrated = t.reopen();
  const original = migrated.repo.plugins.skillProjection(entry.id, 1);
  expect(original).toBeTruthy();
  expect(migrated.repo.plugins.skillProjection(entry.id, 2)).toEqual(original);
  t.release("2.0.0");
  await migrated.plugins.update(t.name);
  const next = t.reopen();
  expect(next.repo.libraryEntry(entry.id)?.targets).toEqual(entry.targets);
  expect(next.repo.plugins.skillProjection(entry.id, 1)).toBe(original);
  expect((await next.native.syncNow()).problems).toEqual([]);
  expect(t.asset(join(root, ".claude", "skills", t.skill))).toBe("1.0.0");
  expect(t.asset(t.claude)).toBe("2.0.0");
});

it("preserves changes made through a plugin link without modifying the package or other targets", async () => {
  const t = trial();
  const entry = await t.install();
  writeFileSync(join(t.claude, "asset.txt"), "private edit");
  t.release("1.1.0");
  await t.plugins.update(t.name);
  const state = await t.native.syncNow();
  expect(state.problems).toContainEqual(
    expect.objectContaining({ entryId: entry.id, executor: "claude", code: "user_modified", pluginSkill: true }),
  );
  expect(t.asset(t.claude)).toBe("private edit");
  expect(t.asset(t.codex)).toBe("1.1.0");
  expect(t.asset(t.native.skillStore.skillDirPath(t.skill))).toBe("1.1.0");
  t.plugins.toggle(t.name, true);
  await t.native.syncNow();
  expect(t.asset(t.claude)).toBe("private edit");
});

it("checks copy contents including empty directories and nested links before replacement or withdrawal", async () => {
  const t = trial();
  const entry = await t.install();
  const extra = join(t.codex, "private");
  mkdirSync(extra);
  t.release("1.1.0");
  await t.plugins.update(t.name);
  const sync = async () =>
    expect((await t.native.syncNow()).problems).toContainEqual(
      expect.objectContaining({ entryId: entry.id, executor: "codex", code: "user_modified" }),
    );
  await sync();
  expect(existsSync(extra)).toBe(true);
  rmSync(extra, { recursive: true });
  symlinkSync(t.root, extra, process.platform === "win32" ? "junction" : "dir");
  await sync();
  t.plugins.toggle(t.name, true);
  await t.native.syncNow();
  expect(lstatSync(extra).isSymbolicLink()).toBe(true);
});

it("preserves workspace and Git worktree edits independently and retries only after release of the path", async () => {
  const t = trial();
  const entry = await t.install();
  const root = join(t.root, "primary");
  const mirror = join(t.root, "topic");
  mkdirSync(root);
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      stdio: "ignore",
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(t.root, "gitconfig") },
    });
  git("init", "-q");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "empty");
  git("worktree", "add", "-q", "-b", "topic", mirror);
  const ws = project(t, root);
  const path = (dir: string) => join(dir, ".claude", "skills", t.skill);
  expect((await t.native.syncNow()).problems).toEqual([]);
  expect(t.asset(path(root))).toBe("1.0.0");
  expect(t.asset(path(mirror))).toBe("1.0.0");
  writeFileSync(join(path(mirror), "asset.txt"), "local");
  t.release("1.1.0");
  const { generation } = await t.plugins.update(t.name);
  const next = t.reopen();
  const status = await next.native.syncNow();
  const failure = status.problems.find((p) => p.entryId === entry.id)!;
  expect(failure).toMatchObject({
    workspaceId: ws,
    path: path(mirror),
    executor: "claude",
    pluginSkill: true,
    code: "user_modified",
  });
  await expect(next.native.resolveConflict(failure.id, "use_ramulus")).rejects.toMatchObject({ code: "forbidden" });
  expect(t.asset(path(root))).toBe("1.1.0");
  expect(t.asset(path(mirror))).toBe("local");
  expect(
    status.executors
      .find((e) => e.executor === "claude")
      ?.appliedItems?.filter((i) => i.workspaceId === ws && i.entryId === entry.id),
  ).toMatchObject([{ path: path(root), revision: 3 }]);
  renameSync(path(mirror), join(t.root, "kept"));
  expect((await next.native.syncNow()).problems).toEqual([]);
  expect(t.asset(path(mirror))).toBe("1.1.0");
  expect(next.plugins.list()[0]?.generation).toBe(generation);
  writeFileSync(join(path(root), "asset.txt"), "local root");
  next.plugins.toggle(t.name, true);
  await next.native.syncNow();
  expect(t.asset(path(root))).toBe("local root");
  expect(existsSync(path(mirror))).toBe(false);
  expect(t.asset(join(t.root, "kept"))).toBe("local");
});

it.each([false, true])("pauses a shared workspace Skill when pins diverge (local edit %s)", async (edited) => {
  const t = trial();
  const first = await t.install();
  const root = join(t.root, "workspace");
  mkdirSync(root);
  const workspaceId = project(t, root);
  const path = join(root, ".agents", "skills", t.skill);
  const setPins = (codex: number, opencode: number) => {
    const entry = t.repo.libraryEntry(first.id)!;
    const settings = t.repo.librarySettings();
    t.repo.write(() => {
      t.repo.saveLibrarySettings({
        ...settings,
        nativeSync: {
          ...settings.nativeSync,
          executors: {
            ...settings.nativeSync.executors,
            opencode: { enabled: true, kinds: ["skill"], skillDelivery: "inherit" },
          },
        },
      });
      t.repo.saveLibraryEntry({
        ...entry,
        revision: entry.revision + 1,
        targets: [
          ...entry.targets.filter((r) => r.workspaceId !== workspaceId || r.executor === "claude"),
          { workspaceId, executor: "opencode", pinnedRevision: opencode },
          { workspaceId, executor: "codex", pinnedRevision: codex },
        ],
      });
    });
  };
  setPins(1, 1);
  expect((await t.native.syncNow()).problems).toEqual([]);
  expect(t.asset(path)).toBe("1.0.0");
  if (edited) writeFileSync(join(path, "asset.txt"), "mine");
  t.release("1.1.0");
  await t.plugins.update(t.name);
  const latest = t.repo.libraryEntry(first.id)!.revision;
  for (const pins of [
    [1, latest],
    [latest, 1],
  ] as const) {
    setPins(pins[0], pins[1]);
    const state = await t.native.syncNow();
    expect(state.problems).toContainEqual(
      expect.objectContaining({
        executor: "shared-agents",
        entryId: first.id,
        workspaceId,
        path,
        skillIssue: "shared_revision",
        affectedExecutors: expect.arrayContaining(["codex", "opencode"]),
      }),
    );
    if (edited) expect(t.asset(path)).toBe("mine");
    else expect(existsSync(path)).toBe(false);
    expect(t.asset(join(root, ".claude", "skills", t.skill))).toBe("1.1.0");
  }
  const previous = t.native.status().problems.find((p) => p.skillIssue === "shared_revision")!;
  setPins(1, latest);
  const current = t.repo.libraryEntry(first.id)!;
  const stale = await t.native.resolveConflict(previous.id, "pin_shared_revision");
  expect(t.repo.libraryEntry(first.id)).toEqual(current);
  const conflict = stale.problems.find((p) => p.skillIssue === "shared_revision")!;
  expect(conflict.id).not.toBe(previous.id);
  expect(conflict.sharedRevision).toBe(current.revision);
  const result = await t.native.resolveConflict(conflict.id, "pin_shared_revision");
  const pinned = t.repo.libraryEntry(first.id)!;
  expect(pinned.targets).toEqual(
    current.targets.map((r) =>
      r.workspaceId === workspaceId && r.executor !== "claude" ? { ...r, pinnedRevision: current.revision } : r,
    ),
  );
  expect(pinned.revision).toBe(current.revision);
  await t.native.resolveConflict(conflict.id, "pin_shared_revision");
  expect(t.repo.libraryEntry(first.id)).toEqual(pinned);
  if (edited) {
    expect(result.problems).toContainEqual(expect.objectContaining({ code: "user_owned_clash", path }));
    renameSync(path, join(t.root, "kept"));
  }
  expect((await t.reopen().native.syncNow()).problems).toEqual([]);
  expect(t.asset(path)).toBe("1.1.0");
  if (edited) expect(t.asset(join(t.root, "kept"))).toBe("mine");
});

it("does not substitute the live plugin revision for a missing native pin", async () => {
  const t = trial();
  const entry = await t.install();
  t.repo.write(() =>
    t.repo.saveLibraryEntry({
      ...entry,
      targets: entry.targets.map((target) =>
        target.executor === "codex" ? { ...target, pinnedRevision: 89 } : target,
      ),
    }),
  );
  expect((await t.native.syncNow()).problems).toContainEqual(
    expect.objectContaining({ entryId: entry.id, executor: "codex", code: "io_error", unavailableRevision: 89 }),
  );
  expect(t.asset(t.codex)).toBe("1.0.0");
});

it("resolves workspace pins after a metadata-only edit and refuses a symlinked workspace parent", async () => {
  const t = trial();
  await t.install();
  const root = join(t.root, "ws");
  mkdirSync(root);
  project(t, root, 1);
  t.release("1.1.0");
  await t.plugins.update(t.name);
  const foreign = join(t.root, "other");
  mkdirSync(foreign);
  const parent = join(root, ".claude");
  symlinkSync(foreign, parent, process.platform === "win32" ? "junction" : "dir");
  expect((await t.native.syncNow()).problems).toContainEqual(
    expect.objectContaining({ pluginSkill: true, code: "io_error" }),
  );
  expect(existsSync(join(foreign, "skills", t.skill))).toBe(false);
  rmSync(parent, { recursive: true, force: true });
  expect((await t.native.syncNow()).problems).toEqual([]);
  expect(t.asset(join(parent, "skills", t.skill))).toBe("1.0.0");
  expect(t.asset(t.claude)).toBe("1.1.0");
});

it("recovers the exact same version after a local link is moved and frees unchanged projections on update", async () => {
  const t = trial();
  await t.install();
  writeFileSync(join(t.claude, "asset.txt"), "mine");
  await t.native.syncNow();
  const kept = join(t.root, "local-snapshot");
  renameSync(t.claude, kept);
  expect((await t.native.syncNow()).problems).toEqual([]);
  expect(t.asset(t.claude)).toBe("1.0.0");
  const projection = lstatSync(t.claude).isSymbolicLink() ? readlinkSync(t.claude) : null;
  t.release("1.1.0");
  await t.plugins.update(t.name);
  expect((await t.native.syncNow()).problems).toEqual([]);
  if (projection) expect(existsSync(projection)).toBe(false);
  expect(t.asset(t.claude)).toBe("1.1.0");
  expect(t.asset(kept)).toBe("mine");
});

it("reconciles legacy copy receipts only when the complete tree still matches", async () => {
  const t = trial();
  const entry = await t.install();
  const legacy = () =>
    t.repo.write(() => {
      const record = t.repo.nativeApplied("codex").find((r) => r.entryId === entry.id)!;
      const { meta: _, ...prior } = record;
      t.repo.saveNativeApplied(prior);
    });
  legacy();
  expect((await t.native.syncNow()).problems).toEqual([]);
  expect(t.repo.nativeApplied("codex").find((r) => r.entryId === entry.id)?.meta?.pluginDigest).toBeTruthy();
  legacy();
  mkdirSync(join(t.codex, "my-folder"));
  expect((await t.native.syncNow()).problems).toContainEqual(
    expect.objectContaining({ pluginSkill: true, executor: "codex", code: "user_modified" }),
  );
  expect(existsSync(join(t.codex, "my-folder"))).toBe(true);
});
