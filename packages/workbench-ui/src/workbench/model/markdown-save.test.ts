import type { HostStore } from "@ramulus/client";
import { afterEach, expect, it, vi } from "vitest";
import {
  getFileSession,
  hydrateFileSession,
  keepMarkdownDraft,
  resetFileSessionsForTest,
  restoreMarkdownDraft,
  saveFileSession,
  setFileDraft,
} from "./file-sessions.ts";

const file = (version: string) => ({ path: "README.md", text: version, size: 2, truncated: false, version });
const ws = "w",
  path = "README.md";
afterEach(() => resetFileSessionsForTest());
it("requires the acknowledged version, even after keeping edits", async () => {
  hydrateFileSession(ws, file("v1"));
  setFileDraft(ws, path, "local");
  hydrateFileSession(ws, file("v2"));
  keepMarkdownDraft(ws, path, "v1");
  expect(getFileSession(ws, path)?.conflict?.version).toBe("v2");
  keepMarkdownDraft(ws, path, "v2");
  expect(getFileSession(ws, path)).toMatchObject({
    diskVersion: "v2",
    draftText: "local",
    dirty: true,
    holdSave: true,
    conflict: null,
  });
  const writeFile = vi.fn(async () => ({ ...file("v3"), text: "local" }));
  const result = saveFileSession(
    { client: { writeFile }, loadWorkspaceChanges: vi.fn() } as unknown as HostStore,
    ws,
    path,
  );
  setFileDraft(ws, path, "later");
  await result;
  expect(writeFile).toHaveBeenCalledWith(ws, path, "local", { expectedVersion: "v2" });
  expect(getFileSession(ws, path)).toMatchObject({
    diskVersion: "v3",
    draftText: "later",
    dirty: true,
    holdSave: false,
  });
});
it("pauses restoration over newer file content", () => {
  hydrateFileSession(ws, file("v2"));
  restoreMarkdownDraft(ws, path, "local", "v1");
  expect(getFileSession(ws, path)).toMatchObject({
    draftText: "local",
    dirty: true,
    conflict: file("v2"),
    holdSave: true,
  });
});
