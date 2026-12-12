import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  commitChanges,
  discardChanges,
  readChanges,
  readCommitDetail,
  readCommitDiff,
  readCommits,
  readDiff,
  stageChanges,
  unstageChanges,
} from "./changes.ts";

function makeGit(root: string) {
  return (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "user.name=Ramulus",
        "-c",
        "user.email=ramulus@example.invalid",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd: root, encoding: "utf8" },
    );
}

describe("workspace changes", () => {
  it("reads the index and working tree separately and lists untracked, non-ignored files", async () => {
    const root = await mkdtemp(join(tmpdir(), "ramulus-changes-"));
    const git = makeGit(root);
    const signal = new AbortController().signal;
    const path = "notes\tcurrent.md";

    try {
      expect(await readChanges(root, signal)).toEqual({ branch: null, files: [] });
      git("init", "-q", "--initial-branch=main");
      await writeFile(join(root, path), "original\n");
      await writeFile(join(root, ".gitignore"), "ignored.txt\n");
      git("add", "--", ".");
      git("commit", "-qm", "Initial");
      expect(await readChanges(root, signal)).toEqual({ branch: "main", files: [] });

      await writeFile(join(root, path), "staged\n");
      git("add", "--", path);
      await writeFile(join(root, path), "unstaged\nand extra\n");
      await writeFile(join(root, "new.ts"), "export {};");
      await writeFile(join(root, "ignored.txt"), "ignored");
      const changes = await readChanges(root, signal);
      expect(changes).toEqual({
        branch: "main",
        files: [
          { path, area: "staged", status: "M", additions: 1, deletions: 1 },
          { path, area: "unstaged", status: "M", additions: 2, deletions: 1 },
          { path: "new.ts", area: "unstaged", status: "A", additions: null, deletions: null, untracked: true },
        ],
      });
      expect((await readDiff(root, path, "staged", signal)).patch).toContain("-original\n+staged");
      expect((await readDiff(root, path, "unstaged", signal)).patch).toContain("-staged\n+unstaged\n+and extra");
      expect((await readDiff(root, "new.ts", "unstaged", signal)).patch).toContain("+export {};");
      expect(await readDiff(root, "ignored.txt", "unstaged", signal)).toEqual({ patch: "" });
      await expect(readDiff(root, "../outside", "unstaged", signal)).rejects.toMatchObject({ status: 400 });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("bypasses short TTL cache when fresh:true for in-place nested file edits", async () => {
    const root = await mkdtemp(join(tmpdir(), "ramulus-changes-fresh-"));
    const git = makeGit(root);
    const signal = new AbortController().signal;
    try {
      git("init", "-q", "--initial-branch=main");
      await mkdir(join(root, "src", "nested"), { recursive: true });
      await writeFile(join(root, "src", "nested", "app.ts"), "export const v = 1;\n");
      git("add", "-A");
      git("commit", "-qm", "init");

      expect((await readChanges(root, signal)).files).toEqual([]);
      // Edit a nested file in place (root mtime and .git/index mtime do NOT change).
      await writeFile(join(root, "src", "nested", "app.ts"), "export const v = 2;\nexport const w = 3;\n");
      const fresh = await readChanges(root, signal, 0, { fresh: true });
      expect(fresh.files).toEqual([
        { path: "src/nested/app.ts", area: "unstaged", status: "M", additions: 2, deletions: 1 },
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("supports stage, unstage, discard (tracked & untracked), commit, and rejects unsafe paths", async () => {
    const root = await mkdtemp(join(tmpdir(), "ramulus-changes-write-"));
    const git = makeGit(root);
    const signal = new AbortController().signal;
    try {
      git("init", "-q", "--initial-branch=main");
      git("config", "user.name", "Ramulus");
      git("config", "user.email", "ramulus@example.invalid");
      git("config", "commit.gpgsign", "false");

      // Test staging and unstaging on an unborn branch (no HEAD yet).
      await writeFile(join(root, "hello.txt"), "hello\n");
      const stagedInitial = await stageChanges(root, ["hello.txt"], signal);
      expect(stagedInitial.files).toEqual([
        { path: "hello.txt", area: "staged", status: "A", additions: 1, deletions: 0 },
      ]);
      const unstagedInitial = await unstageChanges(root, ["hello.txt"], signal);
      expect(unstagedInitial.files).toEqual([
        { path: "hello.txt", area: "unstaged", status: "A", additions: null, deletions: null, untracked: true },
      ]);

      // Stage all and commit initial file.
      await stageChanges(root, undefined, signal);
      const firstCommit = await commitChanges(root, "Initial commit", signal);
      expect(firstCommit.commit.length).toBeGreaterThanOrEqual(7);
      expect(firstCommit.summary).toBe("Initial commit");
      expect(firstCommit.changes.files).toEqual([]);

      // Modify tracked file and add untracked file.
      await writeFile(join(root, "hello.txt"), "edited\n");
      await writeFile(join(root, "temp.txt"), "scratch\n");

      // Reject unsafe paths.
      await expect(stageChanges(root, ["../escape.txt"], signal)).rejects.toMatchObject({ status: 400 });
      await expect(discardChanges(root, { paths: [".git/HEAD"] }, signal)).rejects.toMatchObject({ status: 403 });

      // Discard untracked file deletes it; discard tracked restores it.
      const afterDiscardUntracked = await discardChanges(root, { paths: ["temp.txt"] }, signal);
      expect(existsSync(join(root, "temp.txt"))).toBe(false);
      expect(afterDiscardUntracked.files).toHaveLength(1);

      const afterDiscardTracked = await discardChanges(root, { paths: ["hello.txt"] }, signal);
      expect(await readFile(join(root, "hello.txt"), "utf8")).toBe("hello\n");
      expect(afterDiscardTracked.files).toEqual([]);

      // Commit with nothing staged fails cleanly with 409.
      await expect(commitChanges(root, "Empty", signal)).rejects.toMatchObject({
        status: 409,
        code: "nothing_staged",
      });

      // Smart direct commit (stageAll: true) stages all working-tree changes when nothing is staged.
      await writeFile(join(root, "hello.txt"), "direct edit\n");
      await writeFile(join(root, "extra.ts"), "export const x = 1;\n");
      const direct = await commitChanges(root, "Direct commit\n\nSecond paragraph body.", signal, undefined, {
        stageAll: true,
      });
      expect(direct.summary).toBe("Direct commit");
      expect(direct.changes.files).toEqual([]);

      // When files ARE explicitly staged, stageAll: true must still commit only staged files.
      await writeFile(join(root, "hello.txt"), "staged only\n");
      await writeFile(join(root, "extra.ts"), "unstaged edit\n");
      await stageChanges(root, ["hello.txt"], signal);
      const partial = await commitChanges(root, "Partial staged commit", signal, undefined, { stageAll: true });
      expect(partial.summary).toBe("Partial staged commit");
      expect(partial.changes.files).toEqual([
        { path: "extra.ts", area: "unstaged", status: "M", additions: 1, deletions: 1 },
      ]);

      // Read commit log with pagination, commit details, and per-file commit diff.
      const page1 = await readCommits(root, { limit: 2, skip: 0 }, signal);
      expect(page1.branch).toBe("main");
      expect(page1.hasMore).toBe(true);
      expect(page1.commits.map((c) => c.subject)).toEqual(["Partial staged commit", "Direct commit"]);

      const page2 = await readCommits(root, { limit: 2, skip: 2 }, signal);
      expect(page2.hasMore).toBe(false);
      expect(page2.commits.map((c) => c.subject)).toEqual(["Initial commit"]);

      const directDetail = await readCommitDetail(root, page1.commits[1]!.hash, signal);
      expect(directDetail.subject).toBe("Direct commit");
      expect(directDetail.body).toBe("Second paragraph body.");
      expect(directDetail.files.map((f) => ({ path: f.path, status: f.status }))).toEqual([
        { path: "extra.ts", status: "A" },
        { path: "hello.txt", status: "M" },
      ]);

      // Root commit detail & diff work cleanly too.
      const rootDetail = await readCommitDetail(root, page2.commits[0]!.hash, signal);
      expect(rootDetail.files).toEqual([{ path: "hello.txt", status: "A", additions: 1, deletions: 0 }]);

      const directPatch = await readCommitDiff(root, directDetail.hash, "hello.txt", signal);
      expect(directPatch.patch).toContain("-hello\n+direct edit");

      // Invalid hashes and unsafe paths are rejected cleanly.
      await expect(readCommitDetail(root, "--all", signal)).rejects.toMatchObject({ status: 400 });
      await expect(readCommitDetail(root, "deadbeefdeadbeef", signal)).rejects.toMatchObject({ status: 404 });
      await expect(readCommitDiff(root, directDetail.hash, "../outside", signal)).rejects.toMatchObject({
        status: 400,
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
