import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { PluginActor, PluginContext } from "./context.ts";
import { PluginWorkspaceBatches } from "./workspace-batches.ts";
import { pluginFileOperations } from "../../plugins/plugin-files.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ramulus-plugin-workspace-batch-"));
  roots.push(root);
  const ctx = {
    options: {
      workspaceRoot: (workspace: string) => (workspace === "workspace" ? root : undefined),
      fileOps: pluginFileOperations,
    },
    now: Date.now,
  } as unknown as PluginContext;
  const batches = new PluginWorkspaceBatches(ctx);
  const actor: PluginActor = {
    id: "local-operator",
    kind: "operator",
    readOnly: false,
    session: "session",
    capabilities: ["workspace.files.write"],
  };
  return { root, batches, actor };
}

function version(text: string) {
  return `sha256:${createHash("sha256").update(text).digest("hex").slice(0, 24)}`;
}

async function apply(
  batches: PluginWorkspaceBatches,
  actor: PluginActor,
  operations: Parameters<PluginWorkspaceBatches["preview"]>[2]["operations"],
) {
  const root = await batches.open(actor, "workspace", { rootPath: "" });
  const preview = await batches.preview(actor, "workspace", { handle: root.handle, operations });
  const result = await batches.apply(actor, "workspace", {
    handle: root.handle,
    requestDigest: preview.requestDigest,
    operations,
  });
  return { root, preview, result };
}

it("keeps plan-created files fresh through replace, rename, and delete", async () => {
  const { root, batches, actor } = fixture();

  const first = await apply(batches, actor, [
    { type: "create", path: "generated.ts", kind: "file", text: "one\n" },
    { type: "replace", path: "generated.ts", text: "two\n" },
    { type: "rename", from: "generated.ts", to: "moved.ts" },
  ]);
  expect(first.result.applied).toBe("3");
  expect(existsSync(join(root, "generated.ts"))).toBe(false);
  expect(readFileSync(join(root, "moved.ts"), "utf8")).toBe("two\n");

  const second = await apply(batches, actor, [
    { type: "create", path: "created.ts", kind: "file", text: "before\n" },
    { type: "rename", from: "created.ts", to: "renamed.ts" },
    { type: "replace", path: "renamed.ts", text: "after\n" },
    { type: "delete", path: "renamed.ts" },
  ]);
  expect(second.result.applied).toBe("4");
  expect(existsSync(join(root, "created.ts"))).toBe(false);
  expect(existsSync(join(root, "renamed.ts"))).toBe(false);
});

it("supports empty directory lifecycles and rejects deleting a planned non-empty directory", async () => {
  const { root, batches, actor } = fixture();

  const empty = await apply(batches, actor, [
    { type: "create", path: "empty", kind: "dir" },
    { type: "delete", path: "empty" },
  ]);
  expect(empty.result.applied).toBe("2");
  expect(existsSync(join(root, "empty"))).toBe(false);

  const rootHandle = await batches.open(actor, "workspace", { rootPath: "" });
  const operations = [
    { type: "create" as const, path: "folder", kind: "dir" as const },
    { type: "create" as const, path: "folder/file.txt", kind: "file" as const, text: "content" },
    { type: "delete" as const, path: "folder" },
  ];
  await expect(batches.preview(actor, "workspace", { handle: rootHandle.handle, operations })).rejects.toMatchObject({
    code: "scope_changed",
  });
  expect(lstatSync(join(root, "folder"), { throwIfNoEntry: false })).toBeUndefined();
});

it("requires versions for existing entries and rejects old paths after a planned rename", async () => {
  const { root, batches, actor } = fixture();
  writeFileSync(join(root, "work.ts"), "one\ntwo\n");

  const handle = await batches.open(actor, "workspace", { rootPath: "" });
  await expect(
    batches.preview(actor, "workspace", {
      handle: handle.handle,
      operations: [{ type: "replace", path: "work.ts", text: "changed" }],
    }),
  ).rejects.toMatchObject({ code: "scope_changed" });
  await expect(
    batches.preview(actor, "workspace", {
      handle: handle.handle,
      operations: [{ type: "rename", from: "work.ts", to: "renamed.ts" }],
    }),
  ).rejects.toMatchObject({ code: "scope_changed" });

  const expected = version("one\ntwo\n");
  await expect(
    batches.preview(actor, "workspace", {
      handle: handle.handle,
      operations: [
        { type: "rename", from: "work.ts", to: "renamed.ts", expectedVersion: expected },
        { type: "delete", path: "work.ts", expectedVersion: expected },
      ],
    }),
  ).rejects.toMatchObject({ code: "scope_changed" });

  const renamed = await apply(batches, actor, [
    { type: "rename", from: "work.ts", to: "renamed.ts", expectedVersion: expected },
  ]);
  expect(renamed.result.applied).toBe("1");
  expect(readFileSync(join(root, "renamed.ts"), "utf8")).toBe("one\ntwo\n");
});

it("rejects symlinked sources and destinations before touching the workspace", async () => {
  const { root, batches, actor } = fixture();
  const outside = mkdtempSync(join(tmpdir(), "ramulus-plugin-outside-"));
  roots.push(outside);
  writeFileSync(join(outside, "outside.txt"), "outside");
  symlinkSync(join(outside, "outside.txt"), join(root, "link.txt"));
  mkdirSync(join(outside, "dir"));
  symlinkSync(join(outside, "dir"), join(root, "linked-dir"));

  const handle = await batches.open(actor, "workspace", { rootPath: "" });
  await expect(
    batches.preview(actor, "workspace", {
      handle: handle.handle,
      operations: [{ type: "replace", path: "link.txt", text: "blocked", expectedVersion: version("outside") }],
    }),
  ).rejects.toMatchObject({ code: "scope_changed" });
  await expect(
    batches.preview(actor, "workspace", {
      handle: handle.handle,
      operations: [{ type: "create", path: "linked-dir/new.txt", kind: "file", text: "blocked" }],
    }),
  ).rejects.toThrow();
  expect(readFileSync(join(outside, "outside.txt"), "utf8")).toBe("outside");
  expect(existsSync(join(outside, "dir", "new.txt"))).toBe(false);
});
