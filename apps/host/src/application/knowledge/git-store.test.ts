import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { listKnowledgeGitHistory } from "./git-store.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function createRepo() {
  const root = mkdtempSync(join(tmpdir(), "ramulus-knowledge-history-"));
  roots.push(root);
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=History Test",
        "-c",
        "user.email=history@ramulus.local",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.hooksPath=.",
        ...args,
      ],
      { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
  git("init", "-q", "-b", "main");
  return { git, root };
}

it("reads history from a literal managed scope and preserves metadata and unusual paths", async () => {
  const { git, root } = createRepo();
  const scope = join(root, "[scope]");
  mkdirSync(scope);
  mkdirSync(join(root, "s"));
  const file = process.platform === "win32" ? " leading 文.txt" : " leading\tline\nbreak 文.txt";
  writeFileSync(join(scope, file), "scoped");
  writeFileSync(join(root, "s", "other.txt"), "other source");
  git("add", ".");
  git("commit", "-qm", "First\x1f subject\x1e", "-m", "Ramulus-Action: spec.create\nRamulus-Agent: a-test");
  const commit = git("rev-parse", "HEAD").trim();

  const entries = await listKnowledgeGitHistory(scope, root, 1);
  expect(entries).toHaveLength(1);
  expect(entries[0]).toMatchObject({
    commit,
    subject: "First\x1f subject\x1e",
    author: "History Test",
    action: "spec.create",
    agentId: "a-test",
    files: [`[scope]/${file}`],
  });
  await expect(listKnowledgeGitHistory(scope, null)).resolves.toEqual(entries);
});

it("includes the combined path list for a merge resolution", async () => {
  const { git, root } = createRepo();
  const scope = join(root, "knowledge");
  mkdirSync(scope);
  const file = join(scope, "document.md");
  const outside = join(root, "outside.md");
  writeFileSync(file, "base\n");
  writeFileSync(outside, "base\n");
  git("add", ".");
  git("commit", "-qm", "Base");
  git("switch", "-qc", "side");
  writeFileSync(file, "side\n");
  writeFileSync(outside, "side\n");
  git("commit", "-qam", "Side");
  git("switch", "-q", "main");
  writeFileSync(file, "main\n");
  writeFileSync(outside, "main\n");
  git("commit", "-qam", "Main");
  expect(() => git("merge", "side")).toThrow();
  writeFileSync(file, "resolved\n");
  writeFileSync(outside, "resolved\n");
  git("add", ".");
  git("commit", "-qm", "Merge");

  const entries = await listKnowledgeGitHistory(scope, root);
  expect(entries).toHaveLength(4);
  expect(entries[0]).toMatchObject({ subject: "Merge", files: ["knowledge/document.md"] });
  expect(entries[3]).toMatchObject({ subject: "Base", files: ["knowledge/document.md"] });
});

it("treats a missing managed repository as empty even under a parent repository", async () => {
  const { git, root } = createRepo();
  const managed = join(root, "managed");
  const scope = join(managed, "knowledge");
  mkdirSync(scope, { recursive: true });
  writeFileSync(join(scope, "document.md"), "parent repository");
  git("add", ".");
  git("commit", "-qm", "Parent");
  await expect(listKnowledgeGitHistory(scope, managed)).resolves.toEqual([]);
  await expect(listKnowledgeGitHistory(scope, null)).resolves.toMatchObject([{ subject: "Parent" }]);
  await expect(listKnowledgeGitHistory(scope, null, 30, AbortSignal.abort())).rejects.toThrow();
});
