import type { PluginDraft } from "@ramulus/core";
import { expect, it, vi } from "vitest";
import {
  changedFile,
  forkProject,
  nameSource,
  prepareProject,
  type SourceProject,
  savedProject,
  selectSource,
  sourceProject,
  toggleRemoval,
} from "./source-project.ts";

function start(...paths: string[]) {
  const draft: PluginDraft = {
    draftId: "item",
    workspaceId: "ws",
    title: "Demo",
    status: "ready",
    revision: 2,
    sourceDigest: "a".repeat(64),
    files: paths.map((path, index) => ({ path, blobId: String(index) })),
  };
  return sourceProject(draft);
}

function type(project: SourceProject, text: string) {
  const row = project.files.find((f) => f.path === project.active);
  if (!row?.editor) throw Error("missing editor");
  return selectSource(project, { ...row, editor: { ...row.editor, text } });
}

it("promotes a single TSX entry without downloading it and includes an empty new module", async () => {
  const base = start("report.tsx");
  const next = nameSource(base, "lib/format.ts", false);
  if (!next) throw Error("missing module");
  expect(next.files.filter(changedFile).map((f) => f.path)).toEqual(["plugin.tsx", "lib/format.ts"]);
  const upload = vi.fn().mockResolvedValue({ blobId: "empty" });
  const { changes } = await prepareProject(next, upload);
  expect(changes).toEqual({
    files: [
      { path: "plugin.tsx", blobId: "0" },
      { path: "lib/format.ts", blobId: "empty" },
    ],
    deletes: ["report.tsx"],
  });
  expect(upload).toHaveBeenCalledExactlyOnceWith("");
  expect(base.files[0]?.path).toBe("report.tsx");
});

it("checks the final tree at 32 files and uses references on pure renames", async () => {
  const base = start("plugin.ts", ...Array.from({ length: 31 }, (_, i) => `lib/${i}.ts`));
  expect(nameSource(base, "over.ts", false)).toBeUndefined();
  const entry = base.files[0],
    old = base.files[1];
  if (!old || !entry) throw Error("missing entry");
  expect(toggleRemoval(base, entry)).toBeUndefined();
  const moved = nameSource(selectSource(base, old), "src/tool.ts", true);
  if (!moved) throw Error("rename failed");
  const upload = vi.fn();
  const { changes } = await prepareProject(moved, upload);
  expect(changes).toEqual({ files: [{ path: "src/tool.ts", blobId: "1" }], deletes: ["lib/0.ts"] });
  expect(upload).not.toHaveBeenCalled();
  const removed = toggleRemoval(base, old);
  if (!removed) throw Error("remove failed");
  const replaced = nameSource(removed, "next.ts", false);
  if (!replaced) throw Error("replace failed");
  expect((await prepareProject(replaced, async () => ({ blobId: "new" }))).changes).toEqual({
    files: [{ path: "next.ts", blobId: "new" }],
    deletes: ["lib/0.ts"],
  });
  const pending = replaced.files[1];
  expect(pending && toggleRemoval(replaced, pending)).toBeUndefined();
});

it.each(["plugin.tsx", "plugin.ts", "../lib.ts", "Lib/b.ts", "lib/A.ts", "lib/a.ts/b.ts", "lib/token.ts", "file.txt"])(
  "rejects %s without changing any file",
  (path) => {
    const base = start("plugin.ts", "lib/a.ts");
    expect(nameSource(base, path, false)).toBeUndefined();
    expect(base.files.some(changedFile)).toBe(false);
  },
);

it("preflights every edited file before uploading and preserves the whole batch on failure", async () => {
  const base = start("plugin.ts");
  const one = nameSource(base, "a.ts", false);
  const two = one && nameSource(type(one, "one"), "b.ts", false);
  if (!two) throw Error("missing module");
  const upload = vi.fn().mockResolvedValueOnce({ blobId: "a" }).mockRejectedValueOnce(Error("offline"));
  await expect(prepareProject(type(two, "字".repeat(100000)), upload)).rejects.toThrow("quota_exceeded");
  expect(upload).not.toHaveBeenCalled();
  const local = type(two, "two");
  await expect(prepareProject(local, upload)).rejects.toThrow("offline");
  const retry = forkProject(local, 1);
  expect(retry.files.filter(changedFile).map((f) => [f.editor?.text, f.editor?.file.revision])).toEqual([
    ["one", 1],
    ["two", 1],
  ]);
  expect(local.revision).toBe(2);
});

it("rebases every module on shortcut save while keeping text typed during upload", async () => {
  const startProject = start("plugin.ts");
  const first = nameSource(startProject, "a.ts", false);
  const second = first && nameSource(type(first, "one"), "b.ts", false);
  if (!second) throw Error("missing module");
  const snapshot = type(second, "two");
  const { after } = await prepareProject(snapshot, async (text) => ({ blobId: text }));
  const receipt = { draftId: "item", revision: "3", sourceDigest: "b".repeat(64) };
  const saved = savedProject(snapshot, type(snapshot, "new"), after, "item", receipt);
  expect(saved.digest).toBe(receipt.sourceDigest);
  expect(saved.files.filter(changedFile).map((f) => f.path)).toEqual(["b.ts"]);
  expect(saved.files[1]?.editor?.file.revision).toBe(3);
  expect(saved.files[2]?.editor).toMatchObject({ text: "new", original: "two" });
  expect((await prepareProject(saved, async (text) => ({ blobId: text }))).changes).toEqual({
    files: [{ path: "b.ts", blobId: "new" }],
    deletes: [],
  });
});

it("limits parallel uploads, reuses equal text and reports the distinct upload count", async () => {
  let project = start("plugin.ts");
  for (let n = 0; n < 9; n++) {
    const next = nameSource(project, `lib/${n}.ts`, false);
    if (!next) throw Error("missing file");
    project = type(next, String(n % 7));
  }
  let pending = 0,
    most = 0;
  const upload = vi.fn(async (text: string) => {
    most = Math.max(most, ++pending);
    await Promise.resolve();
    pending--;
    return { blobId: `blob-${text}` };
  });
  const progress = vi.fn();
  const { changes } = await prepareProject(project, upload, progress);
  expect(changes.files).toHaveLength(9);
  expect(upload).toHaveBeenCalledTimes(7);
  expect(most).toBe(4);
  expect(progress.mock.calls).toEqual([
    [0, 7],
    [4, 7],
    [7, 7],
  ]);
  expect(changes.files[0]?.blobId).toBe(changes.files[7]?.blobId);
});
