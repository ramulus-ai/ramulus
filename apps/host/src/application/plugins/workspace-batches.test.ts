import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { pluginFileOperations } from "../../plugins/plugin-files.ts";
import type { PluginContext } from "./context.ts";
import { PluginWorkspaceBatches } from "./workspace-batches.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(fileOps = pluginFileOperations) {
  const root = mkdtempSync(join(tmpdir(), "ramulus-plugin-workspace-batch-"));
  roots.push(root);
  const ctx = {
    options: {
      workspaceRoot: (workspace: string) => (workspace === "workspace" ? root : undefined),
      fileOps,
    },
    now: Date.now,
  } as unknown as PluginContext;
  const batches = new PluginWorkspaceBatches(ctx);
  const preview = (
    operations: Parameters<PluginWorkspaceBatches["prepare"]>[2],
    rootPath = "",
    selected: Parameters<PluginWorkspaceBatches["prepare"]>[3] = [],
  ) => batches.prepare("workspace", rootPath, operations, selected, () => {});
  const apply = async (operations: Parameters<typeof preview>[0]) => {
    const plan = await preview(operations);
    await batches.apply(plan, operations, [], () => {});
    return plan;
  };
  return { root, batches, preview, apply };
}

function version(text: string) {
  return `sha256:${createHash("sha256").update(text).digest("hex").slice(0, 24)}`;
}

it("keeps plan-created files fresh through replace, rename, and delete", async () => {
  const { root, apply } = fixture();

  const first = await apply([
    { type: "create", path: "generated.ts", kind: "file", text: "one\n" },
    { type: "replace", path: "generated.ts", text: "two\n" },
    { type: "rename", from: "generated.ts", to: "moved.ts" },
  ]);
  expect(first.changes).toHaveLength(3);
  expect(existsSync(join(root, "generated.ts"))).toBe(false);
  expect(readFileSync(join(root, "moved.ts"), "utf8")).toBe("two\n");

  const second = await apply([
    { type: "create", path: "created.ts", kind: "file", text: "before\n" },
    { type: "rename", from: "created.ts", to: "renamed.ts" },
    { type: "replace", path: "renamed.ts", text: "after\n" },
    { type: "delete", path: "renamed.ts" },
  ]);
  expect(second.changes).toHaveLength(4);
  expect(existsSync(join(root, "created.ts"))).toBe(false);
  expect(existsSync(join(root, "renamed.ts"))).toBe(false);
});

it("supports empty directory lifecycles and rejects deleting a planned non-empty directory", async () => {
  const { root, preview, apply } = fixture();

  const empty = await apply([
    { type: "create", path: "empty", kind: "dir" },
    { type: "delete", path: "empty" },
  ]);
  expect(empty.changes).toHaveLength(2);
  expect(existsSync(join(root, "empty"))).toBe(false);

  const operations = [
    { type: "create" as const, path: "folder", kind: "dir" as const },
    { type: "create" as const, path: "folder/file.txt", kind: "file" as const, text: "content" },
    { type: "delete" as const, path: "folder" },
  ];
  await expect(preview(operations)).rejects.toMatchObject({
    code: "scope_changed",
  });
  expect(lstatSync(join(root, "folder"), { throwIfNoEntry: false })).toBeUndefined();
});

it("requires versions for existing entries and rejects old paths after a planned rename", async () => {
  const { root, preview, apply } = fixture();
  writeFileSync(join(root, "work.ts"), "one\ntwo\n");

  await expect(preview([{ type: "replace", path: "work.ts", text: "changed" }])).rejects.toMatchObject({
    code: "scope_changed",
  });
  await expect(preview([{ type: "rename", from: "work.ts", to: "renamed.ts" }])).rejects.toMatchObject({
    code: "scope_changed",
  });

  const expected = version("one\ntwo\n");
  await expect(
    preview([
      { type: "rename", from: "work.ts", to: "renamed.ts", expectedVersion: expected },
      { type: "delete", path: "work.ts", expectedVersion: expected },
    ]),
  ).rejects.toMatchObject({ code: "scope_changed" });

  const renamed = await apply([{ type: "rename", from: "work.ts", to: "renamed.ts", expectedVersion: expected }]);
  expect(renamed.changes).toHaveLength(1);
  expect(readFileSync(join(root, "renamed.ts"), "utf8")).toBe("one\ntwo\n");
});

it("rejects symlinked sources and destinations before touching the workspace", async () => {
  const { root, preview } = fixture();
  const outside = mkdtempSync(join(tmpdir(), "ramulus-plugin-outside-"));
  roots.push(outside);
  writeFileSync(join(outside, "outside.txt"), "outside");
  symlinkSync(join(outside, "outside.txt"), join(root, "link.txt"));
  mkdirSync(join(outside, "dir"));
  symlinkSync(join(outside, "dir"), join(root, "linked-dir"));

  await expect(
    preview([{ type: "replace", path: "link.txt", text: "blocked", expectedVersion: version("outside") }]),
  ).rejects.toMatchObject({ code: "scope_changed" });
  await expect(
    preview([{ type: "create", path: "linked-dir/new.txt", kind: "file", text: "blocked" }]),
  ).rejects.toThrow();
  expect(readFileSync(join(outside, "outside.txt"), "utf8")).toBe("outside");
  expect(existsSync(join(outside, "dir", "new.txt"))).toBe(false);
});

it("binds a staged version to its exact working path and verifies the directory before any write", async () => {
  const { root, batches, preview } = fixture();
  const selected = [{ path: "dir/file.ts", text: "same", version: "a".repeat(64) }];
  for (const name of ["dir", "other"]) {
    mkdirSync(join(root, name));
    writeFileSync(join(root, name, "file.ts"), "same");
  }
  symlinkSync(join(root, "dir"), join(root, "alias"));
  const ops = [
    { type: "create" as const, path: "first.ts", kind: "file" as const, text: "generated" },
    { type: "replace" as const, path: "file.ts", expectedVersion: "a".repeat(64), text: "after" },
  ];
  for (const path of ["other", "alias"])
    await expect(preview(ops, path, selected)).rejects.toMatchObject({ code: "scope_changed" });
  const plan = await preview(ops, "dir", selected);
  expect(plan.changes[1]).toMatchObject({ before: "same", after: "after", beforeVersion: version("same") });
  writeFileSync(join(root, "dir", "file.ts"), "drift");
  await expect(batches.apply(plan, ops, selected, () => {})).rejects.toMatchObject({ code: "scope_changed" });
  expect(existsSync(join(root, "dir", "first.ts"))).toBe(false);
  renameSync(join(root, "dir"), join(root, "original"));
  renameSync(join(root, "other"), join(root, "dir"));
  await expect(batches.apply(plan, ops, selected, () => {})).rejects.toMatchObject({ code: "scope_changed" });
  expect(existsSync(join(root, "dir", "first.ts"))).toBe(false);
});

it("will not follow internal links, write to Git metadata or erase concurrent edits after admission", async () => {
  const { root, preview, apply } = fixture({
    ...pluginFileOperations,
    async applyWorkspaceChange(dir, change, check) {
      await pluginFileOperations.applyWorkspaceChange(dir, change, check);
      if (change.type === "create" && change.after !== undefined) writeFileSync(join(dir, change.path), "raced");
      if (change.type === "create" && change.after === undefined)
        writeFileSync(join(dir, change.path, "keep"), "raced");
    },
  });
  mkdirSync(join(root, "target"));
  symlinkSync(join(root, "target"), join(root, "redirect"));
  for (const path of ["redirect/file", "target/.Git/config"]) {
    await expect(preview([{ type: "create", kind: "file", text: "bad", path }])).rejects.toMatchObject({
      code: "scope_changed",
    });
  }
  await expect(
    apply([
      { type: "create", kind: "file", text: "new", path: "file" },
      { type: "replace", path: "file", text: "bad" },
    ]),
  ).rejects.toMatchObject({ code: "outcome_unknown" });
  expect(readFileSync(join(root, "file"), "utf8")).toBe("raced");
  await expect(
    apply([
      { type: "create", kind: "dir", path: "dir" },
      { type: "delete", path: "dir" },
    ]),
  ).rejects.toMatchObject({ code: "outcome_unknown" });
  expect(readFileSync(join(root, "dir", "keep"), "utf8")).toBe("raced");
});
