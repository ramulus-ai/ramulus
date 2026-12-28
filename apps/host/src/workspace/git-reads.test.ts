import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHostClient } from "@ramulus/client";
import type { Workspace } from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CommandStore } from "../application/ports.ts";
import { WorktreeService } from "../application/worktree.ts";
import { CachedFetcher } from "../util/cached-fetcher.ts";
import { GitReadError, invalidateChangesCache, readChanges } from "./changes.ts";
import { cachedChanges } from "./changes-cache.ts";
import { readWorkspaceDetails, resolveWorkspaceDirectory } from "./directory.ts";
import { hostGitLimiter } from "./git-limiter.ts";
import { WorkspaceChangesWatcher } from "./watcher.ts";
import { diffGitRefs } from "./worktree.ts";

const roots: string[] = [];

function barrier() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { release, wait };
}

// Pause one completed stat, leaving the actual file and all other I/O live.
let pausedStat: { path: string; captured: ReturnType<typeof barrier>; resume: ReturnType<typeof barrier> } | undefined;
vi.mock("node:fs/promises", async (load) => {
  const fs = await load<typeof import("node:fs/promises")>();
  return {
    ...fs,
    lstat: async (...args: Parameters<typeof fs.lstat>) => {
      const result = await fs.lstat(...args);
      if (pausedStat && args[0] === pausedStat.path) {
        const pause = pausedStat;
        pausedStat = undefined;
        pause.captured.release();
        await pause.resume.wait;
      }
      return result;
    },
  };
});

afterEach(() => {
  pausedStat = undefined;
  vi.restoreAllMocks();
  invalidateChangesCache();
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true });
});

function repository() {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), "ramulus-git-read-")));
  roots.push(parent);
  const path = join(parent, "main");
  mkdirSync(path);
  const env = { ...process.env, HOME: parent, XDG_CONFIG_HOME: join(parent, ".config") };
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
      cwd: path,
      encoding: "utf8",
      env,
    }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Ramulus");
  git("config", "user.email", "test@example.invalid");
  git("config", "diff.renames", "true");
  mkdirSync(join(path, "nested"));
  const file = join(path, "nested", "original.txt");
  writeFileSync(file, "base\n");
  git("add", ".");
  git("commit", "-qm", "initial");
  const comparison = {
    repoKey: "repo",
    repoPath: path,
    targetPath: path,
    baseWorkspaceId: "base",
    targetWorkspaceId: "target",
    baseBranch: "main",
    targetBranch: "topic",
    baseRef: "main",
    targetRef: "topic",
    mode: "three-dot" as const,
    statOnly: true,
    includeFirstPatch: true,
  };
  return { parent, path, git, file, comparison, env };
}

const starts = () => hostGitLimiter.getMetrics().totalStarted;

async function gitHost(parent: string) {
  const { createHost } = await import("../host.ts");
  const { createApp } = await import("../server.ts");
  const { createControlledAdapter } = await import("../testing/controlled-adapter.ts");
  const home = join(parent, "home");
  const host = createHost(
    {
      host: "127.0.0.1",
      port: 0,
      hostName: "Git test",
      webDist: null,
      dataDir: join(parent, "data"),
      home,
      personalDir: join(home, "personal"),
    },
    {
      adapters: [createControlledAdapter()],
      probeOnStart: false,
      nativeSyncHome: home,
      env: { HOME: home, PATH: process.env.PATH },
    },
  );
  const app = createApp(host);
  const connect = (onRequest?: () => void) =>
    createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      token: host.token,
      fetch: (input, init) => {
        onRequest?.();
        return Promise.resolve(
          app.fetch(new Request(input, init), { incoming: { socket: { remoteAddress: "127.0.0.1" } } }),
        );
      },
    });
  return { host, connect };
}

// Hold the results after the real Git processes have sampled the checkout.
// Release the limiter slots so a newer generation can finish first even at cap 1.
function holdFirstScan({ onStart, failure }: { onStart?: () => void; failure?: Error } = {}) {
  const run = hostGitLimiter.run.bind(hostGitLimiter);
  const gate = barrier();
  const signals = new Set<AbortSignal | undefined>();
  let submitted = 0;
  let held = 0;
  vi.spyOn(hostGitLimiter, "run").mockImplementation(async (task, signal) => {
    const hold = ++submitted <= 3;
    if (submitted === 1) onStart?.();
    const result = await run(task, signal);
    if (hold) {
      signals.add(signal);
      held++;
      if (failure && held === 3) throw failure;
      await gate.wait;
    }
    return result;
  });
  return {
    release: gate.release,
    signals,
    captured: () => vi.waitFor(() => expect(held).toBe(3), { timeout: 5_000, interval: 5 }),
  };
}

describe("worktree comparisons", () => {
  it("returns the same stat and patch as Git in one SDK request to the Host", async () => {
    const { path, parent, git } = repository();
    const sibling = join(parent, "topic");
    git("worktree", "add", "-q", "-b", "topic", sibling);
    git("-C", sibling, "mv", "nested/original.txt", "a [1].txt");
    writeFileSync(join(sibling, "z.bin"), Buffer.from([0, 1]));
    git("-C", sibling, "add", ".");
    git("-C", sibling, "commit", "-qm", "rename and add");
    const { host, connect } = await gitHost(parent);
    try {
      let requests = 0;
      const client = connect(() => requests++);
      const register = async (root: string, name: string) => {
        const receipt = await client.command("workspace.add", { projectId: null, path: root, name });
        const id = receipt.result?.workspaceId;
        if (!id) throw Error(receipt.error?.message ?? "Missing workspace");
        return id;
      };
      const base = await register(path, "main");
      const target = await register(sibling, "topic");
      const before = starts();
      requests = 0;
      const result = await client.worktreeDiff!(base, target, {
        mode: "three-dot",
        stat: true,
        includeFirstPatch: true,
      });
      expect(requests).toBe(1);
      expect(starts() - before).toBe(6);
      expect(result.firstPatchPath).toBe("a [1].txt");
      expect(result.stat).toBe(git("diff", "--stat", "main...topic"));
      expect(result.patch?.trim()).toBe(
        git("--literal-pathspecs", "diff", "main...topic", "--", "nested/original.txt", "a [1].txt"),
      );
      expect(result.files[1]).toMatchObject({ path: "z.bin", additions: null, deletions: null });

      // Go through the route's real watch version and auth scope as well.
      await client.workspaceChanges(base);
      const warmed = starts();
      requests = 0;
      await Promise.all(Array.from({ length: 3 }, () => client.workspaceChanges(base, undefined, { fresh: true })));
      expect(requests).toBe(3);
      expect(starts() - warmed).toBe(3);
    } finally {
      await host.close();
    }
  }, 20_000);

  it("pins the overview and the rename patch even if both branches move before the sixth command", async () => {
    const { git, path, comparison } = repository();
    const base = git("rev-parse", "HEAD");
    git("switch", "-qc", "topic");
    git("mv", "nested/original.txt", "a [1].txt");
    writeFileSync(join(path, "z.txt"), "second\n");
    git("add", ".");
    git("commit", "-qm", "rename");
    const target = git("rev-parse", "HEAD");
    const run = hostGitLimiter.run.bind(hostGitLimiter);
    let count = 0;
    vi.spyOn(hostGitLimiter, "run").mockImplementation((task, signal) => {
      if (++count === 6) {
        git("update-ref", "refs/heads/main", target);
        git("update-ref", "refs/heads/topic", base);
      }
      return run(task, signal);
    });
    const result = await diffGitRefs(comparison);
    expect(count).toBe(6);
    expect(result).toMatchObject({ targetHead: target, mergeBase: base, firstPatchPath: "a [1].txt" });
    expect(result.files.map((f) => f.path)).toEqual(["a [1].txt", "z.txt"]);
    expect(result.patch).toContain("rename from nested/original.txt");
    expect(result.patch).toContain("rename to a [1].txt");
    expect(result.patch).not.toContain("z.txt");
  });

  it("keeps a deleted file separate from its new children on selection and refresh", async () => {
    const { git, path, comparison } = repository();
    git("mv", "nested/original.txt", "a");
    git("commit", "-qm", "name the file");
    git("switch", "-qc", "topic");
    rmSync(join(path, "a"));
    mkdirSync(join(path, "a"));
    writeFileSync(join(path, "a", "b"), "child\n");
    git("add", "-A");
    git("commit", "-qm", "replace a with a/b");

    const overview = await diffGitRefs(comparison);
    expect(overview.firstPatchPath).toBe("a");
    expect(overview.files.map((file) => file.path)).toEqual(["a", "a/b"]);
    for (const statOnly of [true, false]) {
      const before = starts();
      const result = await diffGitRefs({ ...comparison, path: "a", statOnly });
      expect(starts() - before).toBeLessThanOrEqual(6);
      expect(result.files).toEqual([{ path: "a", status: "M", additions: 0, deletions: 1 }]);
      expect(result.stat).toBe(git("diff", "--stat", "--diff-filter=D", "main...topic"));
      expect(result.patch).toBe(statOnly ? null : overview.patch);
      expect(result.firstPatchPath).toBeUndefined();
    }
    expect(overview.patch?.trim()).toBe(git("diff", "--diff-filter=D", "main...topic"));
    const child = await diffGitRefs({ ...comparison, path: "a/b", statOnly: false });
    expect(child.patch?.trim()).toBe(git("diff", "--diff-filter=A", "main...topic"));
  });

  it.each([process.platform === "win32" ? "a [1].txt" : ':(glob)a [1]\t"\\\n.txt', "nested/original.txt/a [1].txt"])(
    "isolates the rename to %s when the source becomes a directory",
    async (destination) => {
      const { git, file, path, comparison } = repository();
      git("switch", "-qc", "topic");
      rmSync(file);
      mkdirSync(file);
      writeFileSync(join(path, destination), "base\n");
      writeFileSync(join(file, "b"), "independent\n");
      git("add", "-A");
      git("commit", "-qm", "replace the source with a directory");

      const before = starts();
      const result = await diffGitRefs(comparison);
      expect(starts() - before).toBeLessThanOrEqual(6);
      expect(result.firstPatchPath).toBe(destination);
      expect(result.files).toMatchObject([
        { path: destination, additions: 0, deletions: 0 },
        { path: "nested/original.txt/b", additions: 1, deletions: 0 },
      ]);
      expect(result.stat).toBe(git("diff", "--stat", "main...topic"));
      expect(result.patch?.trim()).toBe(git("diff", "--diff-filter=R", "main...topic"));
      const selected = await diffGitRefs({ ...comparison, path: destination, statOnly: false });
      expect(selected.files).toEqual(result.files.slice(0, 1));
      expect(selected.patch).toBe(result.patch);
      expect(selected.stat).toBe(git("diff", "--stat", "--diff-filter=R", "main...topic"));
    },
  );

  it("preserves two separate renames into the same directory even with copy detection", async () => {
    const { git, path, comparison } = repository();
    git("config", "diff.renames", "copies");
    const source = join(path, "z [1]");
    const contents = "one\ntwo\nthree\nfour\nfive\n";
    writeFileSync(source, contents);
    writeFileSync(join(path, "other"), `${contents}more\n`);
    git("add", "-A");
    git("commit", "-qm", "similar files");
    git("switch", "-qc", "topic");
    rmSync(source);
    mkdirSync(source);
    writeFileSync(join(source, "a"), contents);
    renameSync(join(path, "other"), join(source, "b"));
    git("add", "-A");
    git("commit", "-qm", "move both files");

    const before = starts();
    const result = await diffGitRefs(comparison);
    expect(starts() - before).toBeLessThanOrEqual(6);
    expect(result.files.map((file) => file.path)).toEqual(["z [1]/a", "z [1]/b"]);
    expect(result.patch).toContain("rename from z [1]\nrename to z [1]/a");
    expect(result.patch).not.toContain("z [1]/b");
  });

  it.each(["modified", "renamed"])("isolates a copy when its source is also %s", async (change) => {
    const { git, file, path, comparison } = repository();
    git("config", "diff.renames", "copies");
    git("switch", "-qc", "topic");
    writeFileSync(join(path, "a [1].txt"), "base\n");
    if (change === "modified") writeFileSync(file, "independent\n");
    else git("mv", "nested/original.txt", "z.txt");
    git("add", "-A");
    git("commit", "-qm", "copy and change the source");

    const before = starts();
    const result = await diffGitRefs(comparison);
    expect(starts() - before).toBeLessThanOrEqual(6);
    expect(result.firstPatchPath).toBe("a [1].txt");
    expect(result.files.map((f) => f.path)).toEqual([
      "a [1].txt",
      change === "modified" ? "nested/original.txt" : "z.txt",
    ]);
    expect(result.stat).toBe(git("diff", "--stat", "main...topic"));
    expect(result.patch).toContain("copy from nested/original.txt");
    expect(result.patch?.trim()).toBe(git("diff", "--diff-filter=C", "main...topic"));
    const selected = await diffGitRefs({ ...comparison, path: "a [1].txt", statOnly: false });
    expect(selected.files).toEqual(result.files.slice(0, 1));
    expect(selected.patch).toBe(result.patch);
  });

  it("keeps the first copy separate from copies under a literal bracketed name", async () => {
    const { git, path, comparison } = repository();
    git("config", "diff.renames", "copies");
    git("mv", "nested/original.txt", "Z");
    git("commit", "-qm", "name the source");
    git("switch", "-qc", "topic");
    rmSync(join(path, "Z"));
    mkdirSync(join(path, "Z"));
    mkdirSync(join(path, "[Z]"));
    for (const name of ["Z/a", "[Z]/a", "[Z]/b"]) writeFileSync(join(path, name), "base\n");
    git("add", "-A");
    git("commit", "-qm", "replace the source with three copies");

    const before = starts();
    const result = await diffGitRefs(comparison);
    expect(starts() - before).toBeLessThanOrEqual(6);
    expect(result.firstPatchPath).toBe("Z/a");
    expect(result.files).toHaveLength(3);
    expect(result.patch).toContain("copy from Z\ncopy to Z/a");
    expect(result.patch?.match(/^diff --git /gm)).toHaveLength(1);
  });

  it.skipIf(process.platform === "win32").each(["add", "delete", "modify"])(
    "selects a literal backslash file over a similarly named rename (%s)",
    async (status) => {
      const { git, path, comparison } = repository();
      const literal = "a\\b.txt";
      const file = join(path, literal);
      if (status !== "add") {
        writeFileSync(file, "before\n");
        git("add", ".");
        git("commit", "-qm", "add literal file");
      }
      git("switch", "-qc", "topic");
      mkdirSync(join(path, "a"));
      git("mv", "nested/original.txt", "a/b.txt");
      if (status === "delete") rmSync(file);
      else writeFileSync(file, "after\n");
      git("add", "-A");
      git("commit", "-qm", "rename and edit separate paths");
      const overview = await diffGitRefs(comparison);
      expect(overview.files.map((entry) => entry.path).sort()).toEqual(["a/b.txt", literal]);
      const expected = git("--literal-pathspecs", "diff", "main...topic", "--", literal);
      for (const statOnly of [true, false]) {
        const before = starts();
        const result = await diffGitRefs({ ...comparison, path: literal, statOnly });
        expect(starts() - before).toBeLessThanOrEqual(statOnly ? 5 : 6);
        expect(result.files).toEqual(overview.files.filter((entry) => entry.path === literal));
        expect(result.patch?.trim() ?? null).toBe(statOnly ? null : expected);
      }
      const renamed = await diffGitRefs({ ...comparison, path: "a/b.txt", statOnly: false });
      expect(renamed.patch).toContain("rename to a/b.txt");
      expect(renamed.files).toHaveLength(1);
    },
  );

  it("skips an empty first patch and preserves binary stats and explicit two-dot selections", async () => {
    const { git, file, comparison } = repository();
    git("switch", "-qc", "topic");
    const before = starts();
    const empty = await diffGitRefs(comparison);
    expect(empty).toMatchObject({ files: [], patch: null });
    expect(empty.firstPatchPath).toBeUndefined();
    expect(starts() - before).toBeLessThanOrEqual(5);
    writeFileSync(file, Buffer.from([0, 1, 2]));
    git("commit", "-qam", "binary");
    const binary = await diffGitRefs({ ...comparison, mode: "two-dot" });
    expect(binary.files[0]).toMatchObject({ additions: null, deletions: null });
    expect(binary.patch).toContain("Binary files");
    expect(binary.patch?.trim()).toBe(git("diff", "main..topic", "--", "nested/original.txt"));
    const explicit = await diffGitRefs({ ...comparison, path: "nested\\original.txt", statOnly: false });
    expect(explicit.patch).toEqual(binary.patch);
    expect(explicit.firstPatchPath).toBeUndefined();
    await expect(diffGitRefs({ ...comparison, targetRef: "missing" })).rejects.toMatchObject({
      code: "git_diff_failed",
    });
  });
});

describe("changes generations", () => {
  it("shares one dispatched scan across staggered SDK clients when the first window closes", async () => {
    const { git, parent } = repository();
    // A linked checkout keeps the watcher's Git canary outside the working tree.
    const path = join(parent, "topic");
    git("worktree", "add", "-q", "-b", "topic", path);
    writeFileSync(join(path, "nested/original.txt"), "local edit\n");
    const { host, connect } = await gitHost(parent);
    try {
      const a = connect();
      const b = connect();
      const c = connect();
      const receipt = await a.command("workspace.add", { projectId: null, path, name: "topic" });
      const id = receipt.result?.workspaceId;
      if (!id) throw Error(receipt.error?.message ?? "Missing workspace");
      const warm = await a.workspaceChanges(id);
      expect(warm.files[0]?.area).toBe("unstaged");
      const versions = vi.spyOn(host.workspaceWatcher, "readVersion");
      // Reading the watcher version only starts a request. Each late reader
      // must finish validating the captured checkout before staging invalidates it.
      const checks: Promise<boolean>[] = [];
      const cache = await import("./changes-cache.ts");
      const original = cache.cachedChanges;
      vi.spyOn(cache, "cachedChanges").mockImplementationOnce((root, key, fresh, signal, compute, canJoin, retry) =>
        original(
          root,
          key,
          fresh,
          signal,
          compute,
          () => {
            const validate = canJoin?.() ?? false;
            if (typeof validate !== "function") return validate;
            return (reader) => {
              const result = validate(reader);
              checks.push(result);
              return result;
            };
          },
          retry,
        ),
      );
      const before = starts();
      const scan = holdFirstScan();
      const closing = new AbortController();
      const first = a.workspaceChanges(id, closing.signal, { fresh: true });
      try {
        await scan.captured();
        const second = b.workspaceChanges(id, undefined, { fresh: true });
        await vi.waitFor(() => expect(checks).toHaveLength(1));
        const third = c.workspaceChanges(id, undefined, { fresh: true });
        await vi.waitFor(() => expect(checks).toHaveLength(2));
        expect(versions).toHaveBeenCalledTimes(3);
        const cancelled = expect(first).rejects.toMatchObject({ name: "AbortError" });
        closing.abort();
        await cancelled;
        expect(await Promise.all(checks)).toEqual([true, true]);
        expect(scan.signals.size).toBe(1);
        expect([...scan.signals][0]?.aborted).toBe(false);
        expect(starts() - before).toBe(3);

        if (!c.stageChanges) throw Error("Missing Changes action");
        const staged = await c.stageChanges(id, ["nested/original.txt"]);
        expect(staged.files).toMatchObject([{ area: "staged" }]);
        const afterStage = starts();
        expect(await c.workspaceChanges(id, undefined, { fresh: true })).toEqual(staged);
        expect(starts() - afterStage).toBe(3);
        scan.release();
        expect(await Promise.all([second, third])).toEqual([warm, warm]);
        expect(await b.workspaceChanges(id)).toEqual(staged);
        expect(hostGitLimiter.getMetrics()).toMatchObject({ active: 0, queued: 0 });
      } finally {
        scan.release();
      }
    } finally {
      await host.close();
    }
  }, 20_000);

  it.each(["stage", "rewrite", "create", "move HEAD"])(
    "reads past a concurrent %s before the old Git results arrive, even with the same watch version",
    async (change) => {
      const { path, git } = repository();
      mkdirSync(join(path, "build"));
      const file = join(path, "build/output.txt");
      git("mv", "nested/original.txt", "build/output.txt");
      if (change === "rewrite") {
        // Cross the former 32-path limit without changing the Git file list.
        for (let i = 0; i < 44; i++) writeFileSync(join(path, `tracked-${i}`), "");
        git("add", ".");
      }
      git("commit", "-qm", "track generated output");
      if (change === "move HEAD") git("branch", "renamed");
      writeFileSync(file, "dirty\n");
      utimesSync(file, 1_000_000_000, 1_000_000_000);
      const signal = new AbortController().signal;
      const read = (fresh: boolean) => readChanges(path, signal, 0, { fresh, watchVersion: 1, scope: "operator" });
      const warm = await read(false);
      expect(warm.files).toMatchObject([{ area: "unstaged", additions: 1 }]);
      const before = starts();
      const scan = holdFirstScan();
      const old = read(true);
      try {
        await scan.captured();
        if (change === "stage") git("add", "build/output.txt");
        if (change === "rewrite") {
          // Same size and mtime, under a directory filtered by the watcher.
          writeFileSync(file, "ab\ncd\n");
          utimesSync(file, 1_000_000_000, 1_000_000_000);
        }
        if (change === "create") writeFileSync(join(path, "build/new.txt"), "new\n");
        if (change === "move HEAD") git("symbolic-ref", "HEAD", "refs/heads/renamed");
        const next = read(true);
        await vi.waitFor(() => expect(starts() - before).toBe(6));
        const latest = await next;
        if (change === "stage") expect(latest.files).toMatchObject([{ area: "staged" }]);
        if (change === "rewrite") expect(latest.files).toMatchObject([{ area: "unstaged", additions: 2 }]);
        if (change === "create") expect(latest.files[1]).toMatchObject({ path: "build/new.txt", untracked: true });
        if (change === "move HEAD") expect(latest.branch).toBe("renamed");
        scan.release();
        expect(await old).toEqual(warm);
        expect(await read(false)).toBe(latest);
        expect(starts() - before).toBe(6);
        expect(hostGitLimiter.getMetrics()).toMatchObject({ active: 0, queued: 0 });
      } finally {
        scan.release();
      }
    },
  );

  it("shares a verified 45-file scan with staggered readers even if the producer's window closes", async () => {
    const { path, file, env } = repository();
    writeFileSync(file, "edited\n");
    for (let i = 0; i < 44; i++) writeFileSync(join(path, `extra-${i}`), "");
    const read = (fresh: boolean, signal = new AbortController().signal) =>
      readChanges(path, signal, 0, { env, fresh, watchVersion: 1, scope: "operator" });
    const warm = await read(false);
    expect(warm.files).toHaveLength(45);
    // A sibling created before dispatch must not invalidate an otherwise stable scan.
    writeFileSync(join(env.HOME, "unrelated"), "");
    const before = starts();
    const scan = holdFirstScan();
    const closing = new AbortController();
    const first = read(true, closing.signal);
    try {
      await scan.captured();
      const second = read(true);
      await new Promise<void>((resolve) => setImmediate(resolve));
      const third = read(true);
      const cancelled = expect(first).rejects.toMatchObject({ name: "AbortError" });
      closing.abort();
      await cancelled;
      expect([...scan.signals][0]?.aborted).toBe(false);
      scan.release();
      const [left, right] = await Promise.all([second, third]);
      expect(left).toBe(right);
      expect(left).toEqual(warm);
      expect(left).not.toBe(warm);
      expect(starts() - before).toBe(3);
      expect(await read(true)).not.toBe(left);
      expect(starts() - before).toBe(6);
    } finally {
      scan.release();
    }
  });

  it("does not let a stalled probe block Git or certify a partial 512-file list", async () => {
    const { path, file } = repository();
    for (let i = 0; i < 512; i++) writeFileSync(join(path, `item-${i}`), "");
    const read = (fresh: boolean) => readChanges(path, new AbortController().signal, 0, { fresh, watchVersion: 1 });
    const warm = await read(false);
    expect(warm.files).toHaveLength(512);
    const before = starts();
    const scan = holdFirstScan();
    const pause = { path, captured: barrier(), resume: barrier() };
    pausedStat = pause;
    const first = read(true);
    try {
      await pause.captured.wait;
      await scan.captured();
      expect(starts() - before).toBe(3);
      writeFileSync(file, "changed\n");
      const [second, third] = await Promise.all([read(true), read(true)]);
      expect(second).toBe(third);
      expect(second.files).toHaveLength(513);
      expect(second.files[0]).toMatchObject({ path: "nested/original.txt", area: "unstaged" });
      pause.resume.release();
      scan.release();
      expect(await first).toEqual(warm);
      expect(await read(false)).toBe(second);
      expect(starts() - before).toBe(6);
    } finally {
      pause.resume.release();
      scan.release();
    }
  });

  it("fences validation across a root invalidation and leaves its sibling checkout warm", async () => {
    const { path, file, git, env } = repository();
    const sibling = `${path}-sibling`;
    git("worktree", "add", "-q", "-b", "sibling", sibling);
    const read = (root: string, fresh = false) =>
      readChanges(root, new AbortController().signal, 0, { env, fresh, watchVersion: 1 });
    const warm = await read(path);
    const other = await read(sibling);
    const before = starts();
    const scan = holdFirstScan();
    const old = read(path, true);
    const pause = { path: file, captured: barrier(), resume: barrier() };
    try {
      await scan.captured();
      pausedStat = pause;
      const late = read(path, true);
      await pause.captured.wait;
      writeFileSync(file, "changed\n");
      invalidateChangesCache(path);
      const replacement = read(path, true);
      pause.resume.release();
      const latest = await replacement;
      expect(await late).toBe(latest);
      expect(latest.files[0]?.area).toBe("unstaged");
      scan.release();
      expect(await old).toEqual(warm);
      expect(await read(path)).toBe(latest);
      expect(await read(sibling)).toBe(other);
      expect(starts() - before).toBe(6);
    } finally {
      pause.resume.release();
      scan.release();
    }
  });

  it("reopens the checkout when HEAD changes during validation without another reader", async () => {
    const { path, file, git, env } = repository();
    git("branch", "next");
    const read = (fresh: boolean) =>
      readChanges(path, new AbortController().signal, 0, { env, fresh, watchVersion: 1 });
    const warm = await read(false);
    const before = starts();
    const scan = holdFirstScan();
    const first = read(true);
    const pause = { path: file, captured: barrier(), resume: barrier() };
    try {
      await scan.captured();
      pausedStat = pause;
      const late = read(true);
      await pause.captured.wait;
      git("symbolic-ref", "HEAD", "refs/heads/next");
      writeFileSync(file, "new checkout\n");
      invalidateChangesCache(path);
      pause.resume.release();
      const latest = await late;
      expect(latest).toMatchObject({ branch: "next", files: [{ path: "nested/original.txt", additions: 1 }] });
      scan.release();
      expect(await first).toEqual(warm);
      expect(await read(false)).toBe(latest);
      expect(starts() - before).toBe(6);
    } finally {
      pause.resume.release();
      scan.release();
    }
  });

  it.each(["changed", "refresh aborted", "later refresh aborted", "probe timed out"])(
    "keeps an ordinary reader behind a pending refresh when the original scan finishes first (%s)",
    async (reason) => {
      const { path, file, env } = repository();
      const read = (fresh: boolean, signal = new AbortController().signal) =>
        readChanges(path, signal, 0, { env, fresh, watchVersion: 1 });
      const warm = await read(false);
      const before = starts();
      const scan = holdFirstScan();
      const first = read(true);
      const pause = { path, captured: barrier(), resume: barrier() };
      try {
        await scan.captured();
        writeFileSync(file, "one\ntwo\n");
        pausedStat = pause;
        const closing = new AbortController();
        const refresh = read(true, closing.signal);
        await pause.captured.wait;
        if (reason === "later refresh aborted") {
          const later = new AbortController();
          const aborted = expect(read(true, later.signal)).rejects.toMatchObject({ name: "AbortError" });
          later.abort();
          await aborted;
        }
        const ordinary = read(false);
        if (reason === "refresh aborted") {
          const cancelled = expect(refresh).rejects.toMatchObject({ name: "AbortError" });
          closing.abort();
          await cancelled;
        }
        scan.release();
        expect(await first).toEqual(warm);
        if (reason !== "probe timed out") pause.resume.release();
        const current = await ordinary;
        expect(current.files).toMatchObject([{ path: "nested/original.txt", additions: 2 }]);
        if (!closing.signal.aborted) expect(await refresh).toBe(current);
        pause.resume.release();
        expect(await read(false)).toBe(current);
        expect(starts() - before).toBe(6);
      } finally {
        pause.resume.release();
        scan.release();
      }
    },
  );

  it("rejects queued readers together on a failed refresh and never falls back to the old scan", async () => {
    const { path, file, env } = repository();
    const read = (fresh: boolean) =>
      readChanges(path, new AbortController().signal, 0, { env, fresh, watchVersion: 1 });
    const warm = await read(false);
    const scan = holdFirstScan();
    const old = read(true);
    const pause = { path, captured: barrier(), resume: barrier() };
    try {
      await scan.captured();
      writeFileSync(file, "edited\n");
      pausedStat = pause;
      const refresh = read(true);
      await pause.captured.wait;
      const results = Promise.allSettled([refresh, read(false)]);
      vi.mocked(hostGitLimiter.run).mockRejectedValueOnce(new Error("refresh failed"));
      pause.resume.release();
      for (const result of await results) {
        expect(result).toMatchObject({ status: "rejected", reason: expect.any(GitReadError) });
      }
      scan.release();
      expect(await old).toEqual(warm);
      const before = starts();
      const [current, other] = await Promise.all([read(false), read(false)]);
      expect(current.files).toMatchObject([{ path: "nested/original.txt", additions: 1 }]);
      expect(current).toBe(other);
      expect(starts() - before).toBe(3);
    } finally {
      pause.resume.release();
      scan.release();
    }
  });

  it.each(["core.excludesFile", "XDG ignore", "global config"])(
    "rejects a 45-file proof after an external %s change hides a directory",
    async (source) => {
      const { path, parent, file, git, env } = repository();
      const xdg = env.XDG_CONFIG_HOME;
      mkdirSync(join(xdg, "git"), { recursive: true });
      const ignore = source === "XDG ignore" ? join(xdg, "git", "ignore") : join(parent, "external-ignore");
      if (source === "core.excludesFile") {
        writeFileSync(ignore, "# empty\n");
        git("config", "core.excludesFile", ignore);
      }
      mkdirSync(join(path, "build"));
      for (let i = 0; i < 44; i++) writeFileSync(join(path, "build", `extra-${i}`), "");
      writeFileSync(file, "edited\n");
      const read = (fresh: boolean) =>
        readChanges(path, new AbortController().signal, 0, { env, fresh, watchVersion: 1 });
      const warm = await read(false);
      expect(warm.files).toHaveLength(45);
      const before = starts();
      const scan = holdFirstScan();
      const old = read(true);
      try {
        await scan.captured();
        writeFileSync(ignore, "/build/\n");
        if (source === "global config") {
          writeFileSync(join(parent, ".gitconfig"), "[core]\n\texcludesFile = ~/external-ignore\n");
        }
        const refresh = read(true);
        await vi.waitFor(() => expect(starts() - before).toBe(6));
        const latest = await refresh;
        expect(latest.files).toMatchObject([{ path: "nested/original.txt", additions: 1 }]);
        scan.release();
        expect(await old).toEqual(warm);
        expect(await read(false)).toBe(latest);
        expect(starts() - before).toBe(6);
      } finally {
        scan.release();
      }
    },
  );

  it.each(["ignore file", "git directory"])(
    "rejects a scan that observed a transient XDG %s before a late refresh",
    async (transient) => {
      const { path, env } = repository();
      const dir = join(env.XDG_CONFIG_HOME, "git");
      const ignore = join(dir, "ignore");
      const removeDir = transient === "git directory";
      mkdirSync(removeDir ? env.XDG_CONFIG_HOME : dir, { recursive: true });
      writeFileSync(join(path, "output.txt"), "untracked\n");
      const read = (fresh: boolean) =>
        readChanges(path, new AbortController().signal, 0, { env, fresh, watchVersion: 1 });
      const warm = await read(false);
      expect(warm.files).toMatchObject([{ path: "output.txt", untracked: true }]);
      const before = starts();
      const scan = holdFirstScan({
        // The dispatch probe has finished, but Git has not read the ignore rules yet.
        onStart() {
          if (removeDir) mkdirSync(dir);
          writeFileSync(ignore, "/output.txt\n");
        },
      });
      const old = read(true);
      try {
        await scan.captured();
        rmSync(removeDir ? dir : ignore, { recursive: removeDir });
        const refresh = read(true);
        await vi.waitFor(() => expect(starts() - before).toBe(6));
        const latest = await refresh;
        expect(latest).toEqual(warm);
        scan.release();
        expect((await old).files).toEqual([]);
        expect(await read(false)).toBe(latest);
        expect(starts() - before).toBe(6);
      } finally {
        scan.release();
      }
    },
  );

  it("separates a lost watcher and its replacement from a suspended scan", async () => {
    const { path, file } = repository();
    const watcher = new WorkspaceChangesWatcher({
      resolveWorkspace: (id) => ({ id, path, archived: false, unavailable: null }),
      onDirty: () => {},
      enableCanary: false,
    });
    const read = (fresh: boolean, watchVersion = watcher.readVersion("w")) =>
      readChanges(path, new AbortController().signal, 0, { fresh, watchVersion });
    try {
      watcher.touchWorkspace("w");
      const version = watcher.readVersion("w");
      expect(version).not.toBeNull();
      const warm = await read(false);
      const before = starts();
      const scan = holdFirstScan();
      const old = read(true);
      try {
        await scan.captured();
        await watcher.dropWorkspaceAsync("w");
        expect(watcher.readVersion("w")).toBeNull();
        writeFileSync(file, "changed\n");
        expect((await read(true)).files[0]?.additions).toBe(1);
        writeFileSync(file, "another\nchange\n");
        watcher.touchWorkspace("w");
        const replacement = watcher.readVersion("w");
        expect(replacement).not.toBeNull();
        expect(replacement).not.toBe(version);
        const latest = await read(true, replacement);
        expect(latest.files[0]?.additions).toBe(2);
        scan.release();
        expect(await old).toEqual(warm);
        // Repeat the same request generation. Native watcher events for the
        // preceding write can legitimately advance the token during Git I/O.
        expect(await read(false, replacement)).toBe(latest);
        expect(starts() - before).toBe(9);
        const current = watcher.readVersion("w");
        const refreshed = await read(false, current);
        expect(refreshed.files[0]?.additions).toBe(2);
        expect(starts() - before).toBe(current === replacement ? 9 : 12);
        expect(await read(false, current)).toBe(refreshed);
      } finally {
        scan.release();
      }
    } finally {
      await watcher.closeAsync();
    }
  });

  it("cancels the remaining Git work after a shared failure and retries once", async () => {
    const { path } = repository();
    const read = (fresh: boolean) => readChanges(path, new AbortController().signal, 0, { fresh, watchVersion: null });
    const warm = await read(false);
    const before = starts();
    const scan = holdFirstScan({ failure: new Error("scan failed") });
    try {
      const failed = await Promise.allSettled([read(true), read(true), read(true)]);
      for (const result of failed) {
        expect(result).toMatchObject({ status: "rejected", reason: expect.any(GitReadError) });
      }
      expect(scan.signals.size).toBe(1);
      expect([...scan.signals][0]?.aborted).toBe(true);
      expect(starts() - before).toBe(3);
      const [a, b] = await Promise.all([read(false), read(false)]);
      expect(a).toEqual(warm);
      expect(a).not.toBe(warm);
      expect(b).toBe(a);
      expect(starts() - before).toBe(6);
    } finally {
      scan.release();
    }
  });

  it.each(["scope", "epoch", "watch", "degraded", "wide"])(
    "starts an independent scan when the previous read cannot cover a late refresh (%s)",
    async (reason) => {
      const { path } = repository();
      if (reason === "wide") {
        for (let i = 0; i < 256; i++) writeFileSync(join(path, `extra-${i}`), "");
      }
      const signal = new AbortController().signal;
      await readChanges(path, signal);
      const read = (late: boolean) =>
        readChanges(path, signal, late && reason === "epoch" ? 1 : 0, {
          fresh: true,
          scope: late && reason === "scope" ? "device" : "operator",
          watchVersion: reason === "degraded" ? null : late && reason === "watch" ? 2 : 1,
        });
      const before = starts();
      const scan = holdFirstScan();
      const old = read(false);
      try {
        await scan.captured();
        const next = read(true);
        await vi.waitFor(() => expect(starts() - before).toBe(6));
        scan.release();
        const [left, right] = await Promise.all([old, next]);
        expect(left).toEqual(right);
        expect(left).not.toBe(right);
      } finally {
        scan.release();
      }
    },
  );

  it.each([true, false])("keeps one scan queued without a usable watcher (first fresh: %s)", async (firstFresh) => {
    const { path, file } = repository();
    const signal = new AbortController().signal;
    await readChanges(path, signal);
    invalidateChangesCache(path);
    const { maxConcurrent } = hostGitLimiter.getMetrics();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const blockers = Array.from({ length: maxConcurrent }, () => hostGitLimiter.run(() => gate));
    try {
      const refresh = (fresh = true) => readChanges(path, signal, 0, { fresh, watchVersion: null });
      const first = refresh(firstFresh);
      await vi.waitFor(() => expect(hostGitLimiter.getMetrics().queued).toBe(3));
      const before = starts();
      const second = refresh();
      await new Promise<void>((resolve) => setImmediate(resolve));
      const third = refresh();
      writeFileSync(file, "edited while queued\n");
      release();
      const [a, b, c] = await Promise.all([first, second, third]);
      expect(a).toBe(b);
      expect(a).toBe(c);
      expect(a.files[0]?.area).toBe("unstaged");
      expect(starts() - before).toBe(3);
      expect(hostGitLimiter.getMetrics()).toMatchObject({ active: 0, queued: 0 });
    } finally {
      release();
      await Promise.all(blockers);
    }
  });

  it("shares three concurrent refreshes, isolates abort, bypasses completed values and fences index moves", async () => {
    const { git, path, file } = repository();
    const signal = new AbortController().signal;
    await readChanges(path, signal);
    writeFileSync(file, "modified\n");
    const before = starts();
    const a = new AbortController();
    const refresh = (reader = signal) => readChanges(path, reader, 0, { fresh: true, watchVersion: 1 });
    const cancelled = refresh(a.signal);
    const b = refresh();
    await Promise.resolve();
    const c = refresh();
    a.abort();
    await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
    const [left, right] = await Promise.all([b, c]);
    expect(left).toBe(right);
    expect(left.files[0]?.area).toBe("unstaged");
    expect(starts() - before).toBe(3);

    const inFlight = refresh();
    git("add", ".");
    const staged = await refresh();
    await inFlight;
    expect(staged.files[0]?.area).toBe("staged");
    expect(starts() - before).toBe(9);
    expect(await readChanges(path, signal, 0, { watchVersion: 1 })).toBe(staged);
  });

  it("separates a forced read after an in-place edit that the workspace watcher filters out", async () => {
    const { git, path } = repository();
    mkdirSync(join(path, "build"));
    const file = join(path, "build/a.txt");
    writeFileSync(file, "old");
    git("add", "-f", "build/a.txt");
    git("commit", "-qm", "track generated file");
    const signal = new AbortController().signal;
    let release!: () => void;
    const barrier = new Promise<void>((done) => {
      release = done;
    });
    const read = () =>
      cachedChanges(path, "same-watch-index-and-root", true, signal, async () => {
        const branch = readFileSync(file, "utf8");
        if (branch === "old") await barrier;
        return { branch, files: [] };
      });
    const first = read();
    await new Promise<void>((resolve) => setImmediate(resolve));
    writeFileSync(file, "new");
    const next = read();
    release();
    expect((await next).branch).toBe("new");
    expect((await first).branch).toBe("old");
    const cached = await cachedChanges(path, "same-watch-index-and-root", false, signal, async () => {
      throw new Error("unexpected cache miss");
    });
    expect(cached.branch).toBe("new");
  });

  it("never publishes an older completion over a write, a watch event or an unobserved refresh", async () => {
    for (const kind of ["write", "watch", "unwatched"]) {
      const signal = new AbortController().signal;
      const path = join(tmpdir(), kind);
      let release!: () => void;
      const barrier = new Promise<void>((done) => {
        release = done;
      });
      const request = (version: string, branch: string) =>
        cachedChanges(path, version, true, signal, async () => {
          if (branch === "old") await barrier;
          return { branch, files: [] };
        });
      const original = request("1", "old");
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (kind === "write") invalidateChangesCache(path);
      const version = kind === "watch" ? "2" : "1";
      const next = await request(version, "new");
      release();
      await original;
      expect(next.branch).toBe("new");
      expect(
        await cachedChanges(path, version, false, signal, async () => {
          throw new Error("cache miss");
        }),
      ).toBe(next);
    }
  });

  it("aborts the producer only after the last reader leaves and accepts a replacement immediately", async () => {
    const a = new AbortController();
    const b = new AbortController();
    let producer: AbortSignal | undefined;
    const read = (signal: AbortSignal) =>
      cachedChanges(
        "root",
        "v",
        true,
        signal,
        (shared) =>
          new Promise((_resolve, reject) => {
            producer = shared;
            shared.addEventListener("abort", () => reject(shared.reason), { once: true });
          }),
      );
    const pending = Promise.allSettled([read(a.signal), read(b.signal)]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    a.abort();
    expect(producer?.aborted).toBe(false);
    b.abort();
    expect(producer?.aborted).toBe(true);
    expect((await pending).every((r) => r.status === "rejected")).toBe(true);
    await expect(
      cachedChanges("root", "v", true, new AbortController().signal, async () => ({ branch: "ok", files: [] })),
    ).resolves.toMatchObject({ branch: "ok" });
  });
});

it.each([true, false])(
  "only shares forced reads before dispatch, even on a cold miss (first forced: %s)",
  async (firstForced) => {
    const cache = new CachedFetcher<string, number>({ ttlMs: 8000 });
    let release!: (value: number) => void;
    const gate = new Promise<number>((resolve) => {
      release = resolve;
    });
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const first = cache.get(
      "repo",
      () => {
        markStarted();
        return gate;
      },
      undefined,
      firstForced,
    );
    await started;
    const read = vi.fn(async () => 2);
    const current = Array.from({ length: 3 }, () => cache.get("repo", read, undefined, true));
    await Promise.resolve();
    release(1);
    expect(await first).toBe(1);
    expect(await Promise.all(current)).toEqual([2, 2, 2]);
    expect(read).toHaveBeenCalledOnce();
    expect(cache.peek("repo")).toBe(2);
  },
);

it("isolates two multi-checkout telemetry caches, reuses an upstream comparison and respects expiry", async () => {
  const workspaces: Workspace[] = [];
  for (const id of ["a", "b"]) {
    const { path, parent, git } = repository();
    const sibling = join(parent, "topic");
    git("worktree", "add", "-q", "-b", "topic", sibling);
    git("branch", "--set-upstream-to=main", "topic");
    writeFileSync(join(path, "next"), "advance main\n");
    git("add", ".");
    git("commit", "-qm", "advance");
    for (const [name, root] of [
      [id, path],
      [`${id}-topic`, sibling],
    ] as const) {
      workspaces.push({
        id: name,
        path: root,
        hostId: "host",
        projectId: id,
        name,
        archived: false,
        createdAt: 0,
        role: null,
        ...readWorkspaceDetails(root),
      });
    }
  }
  let now = 0;
  const service = new WorktreeService({
    hostId: "host",
    worktreesRoot: tmpdir(),
    resolveWorkspaceDirectory,
    isAgentActive: () => false,
    closeIdleAgent: () => {},
    now: () => now,
    repo: {
      workspaces: () => workspaces,
      workspace: (id: string) => workspaces.find((w) => w.id === id),
      agents: () => [],
    } as unknown as CommandStore,
  });
  const before = starts();
  const rows = await service.listWorktrees("a");
  expect(rows.find((w) => !w.primary)).toMatchObject({ behind: 1, upstreamBehind: 1 });
  // inventory, 2 status, 2 upstream lookups and one shared rev-list
  expect(starts() - before).toBe(6);
  await service.listWorktrees("b");
  const a = workspaces[0]!;
  for (let i = 1; i <= 2; i++) {
    writeFileSync(join(a.path, `untracked-${i}`), "edit");
    service.invalidateTelemetry(a.git!.repoKey);
    expect((await service.listWorktrees("a-topic")).find((row) => row.primary)?.dirtyCount).toBe(i);
    const warm = starts();
    await service.listWorktrees("b-topic");
    expect(starts()).toBe(warm);
  }
  const warm = starts();
  const cold = service.listWorktrees("b", true);
  const coalesced = service.listWorktrees("b-topic", true);
  await Promise.all([cold, coalesced]);
  expect(starts() - warm).toBe(6);
  service.invalidateTelemetry(workspaces[2]!.git!.repoKey);
  const beforeRefresh = starts();
  await Promise.all([service.listWorktrees("b"), service.listWorktrees("b", true)]);
  expect(starts() - beforeRefresh).toBe(12);
  now = 8_001;
  const expired = starts();
  await service.listWorktrees("b");
  expect(starts()).toBeGreaterThan(expired);
  const metrics = hostGitLimiter.getMetrics();
  expect(metrics).toMatchObject({ active: 0, queued: 0 });
  expect(metrics.queueWait.count).toBeGreaterThan(0);
  expect(metrics.queueWait.p95Ms).toBeGreaterThanOrEqual(0);
}, 15_000);
