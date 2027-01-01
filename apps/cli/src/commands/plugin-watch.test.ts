import { linkSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostClient } from "@ramulus/client";
import { pluginSourceManifest } from "@ramulus/core";
import { afterEach, expect, it, vi } from "vitest";
import { DraftFiles, sourceHash, validWatchPaths } from "./plugin-files.ts";
import { followDraftFiles, watchDraft } from "./plugin-watch.ts";

const roots: string[] = [];
function directory() {
  const path = mkdtempSync(join(tmpdir(), "plugin-observe-"));
  roots.push(path);
  return path;
}
afterEach(() => {
  vi.useRealTimers();
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("selects only named package files, supports nested atomic replacement, refuses links and ignores unrelated writes", () => {
  for (const names of [
    [],
    [".env.ts"],
    ["../x.js"],
    ["index.ts", "INDEX.ts"],
    ["a.ts", "a.ts/b.ts"],
    ["x/.secret/a.js"],
    ["x/NUL.ts"],
    ["/src.ts"],
    ["a.zip"],
  ])
    expect(validWatchPaths(names)).toBe(false);
  const base = directory();
  const view = new DraftFiles(base, ["a.ts", "src/rank.tsx"], new Map([["a.ts", "a"]]));
  const temp = join(view.root, "tmp");
  const file = join(view.root, "src/rank.tsx");
  writeFileSync(join(view.root, "unlisted.ts"), "ignored");
  writeFileSync(temp, "b");
  renameSync(temp, file);
  expect([...view.read()]).toEqual([
    ["a.ts", "a"],
    ["src/rank.tsx", "b"],
  ]);
  renameSync(file, temp);
  expect([...view.read()]).toEqual([["a.ts", "a"]]);
  linkSync(temp, file);
  expect(() => view.read()).toThrow();
  rmSync(file);
  symlinkSync(temp, file);
  expect(() => view.read()).toThrow();
  rmSync(file);
  writeFileSync(file, Buffer.from([0xff]));
  expect(() => view.read()).toThrow();
  renameSync(join(view.root, "src"), join(view.root, "backup"));
  symlinkSync(base, join(view.root, "src"), "dir");
  expect(() => view.read()).toThrow();
});

it("coalesces bursts, bounds constant writes and rescans missed events with only one checkpoint in flight", async () => {
  vi.useFakeTimers();
  const stop = new AbortController();
  const close = vi.fn();
  let wake = () => {};
  let value = "0";
  const files = {
    observe(fn: () => void) {
      wake = fn;
      return close;
    },
    read: () => new Map([["f", value]]),
    fingerprint: () => value,
  };
  let release = () => {};
  const begun = new Promise<void>((resolve) => {
    release = resolve;
  });
  const seen: string[] = [];
  const result = followDraftFiles(files, 10_000, stop.signal, async (batch) => {
    seen.push(batch.get("f") ?? "");
    await begun;
  });
  for (let i = 1; i <= 8; i++) {
    await vi.advanceTimersByTimeAsync(60);
    value = String(i);
    wake();
  }
  expect(seen).toEqual([]);
  await vi.advanceTimersByTimeAsync(20);
  expect(seen).toEqual(["8"]);
  value = "9";
  wake();
  await vi.advanceTimersByTimeAsync(205);
  value = "10";
  wake();
  expect(seen).toEqual(["8"]);
  release();
  await vi.advanceTimersByTimeAsync(151);
  expect(seen).toEqual(["8", "10"]);
  value = "missed";
  await vi.advanceTimersByTimeAsync(1200);
  expect(seen).toEqual(["8", "10", "missed"]);
  value = "cancelled";
  wake();
  stop.abort();
  await result;
  expect(close).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it("retries a local replacement and flushes a missed final change after a slow checkpoint", async () => {
  vi.useFakeTimers();
  let attempts = 0;
  let value = "start";
  const files = {
    observe: () => () => {},
    read() {
      if (!attempts++) throw Error("source_changed");
      return new Map([["f", value]]);
    },
    fingerprint: () => value,
  };
  const seen: string[] = [];
  const done = followDraftFiles(files, 450, new AbortController().signal, async (batch) => {
    seen.push(batch.get("f")!);
    await new Promise<void>((resolve) => setTimeout(resolve, 300));
  });
  await vi.advanceTimersByTimeAsync(310);
  expect(seen).toEqual(["start"]);
  value = "last";
  await vi.advanceTimersByTimeAsync(650);
  await done;
  expect(seen).toEqual(["start", "last"]);
  expect(vi.getTimerCount()).toBe(0);
});

it("bounds unstable reads and never retries a failed save", async () => {
  vi.useFakeTimers();
  for (const failRead of [true, false]) {
    const read = vi.fn(() => {
      if (failRead) throw Error("source_changed");
      return new Map<string, string>();
    });
    const files = { observe: () => () => {}, read, fingerprint: () => "v1" };
    const save = vi.fn().mockRejectedValue(Error("source_changed"));
    const result = expect(followDraftFiles(files, 9000, new AbortController().signal, save)).rejects.toThrow(
      "source_changed",
    );
    await vi.advanceTimersByTimeAsync(800);
    await result;
    expect(read).toHaveBeenCalledTimes(failRead ? 4 : 1);
    expect(save).toHaveBeenCalledTimes(failRead ? 0 : 1);
    expect(vi.getTimerCount()).toBe(0);
  }
});

function fixture() {
  const head = { hostId: "h", dataEpoch: "e", draftId: "pd-test", workspaceId: "w-test", revision: 0, files: [] };
  const editingBase = vi.fn().mockResolvedValue(head);
  const capabilities = vi.fn().mockResolvedValue({ features: ["draft-watch"] });
  const upload = vi.fn().mockResolvedValue({ blobId: sourceHash("first") });
  const getReceipt = vi.fn();
  const command = vi.fn().mockRejectedValue(Error("lost"));
  const client = { plugins: { editingBase, capabilities, upload }, getReceipt, command } as unknown as HostClient;
  const events: unknown[] = [];
  const options = {
    client,
    env: { RAMULUS_HOME: directory() },
    draftId: head.draftId,
    workspaceId: head.workspaceId,
    paths: ["plugin.ts"],
    seconds: 1,
    baseRevision: 0,
    signal: new AbortController().signal,
    emit(event: { type: string; directory?: string }) {
      events.push(event);
      if (event.directory) writeFileSync(join(event.directory, "plugin.ts"), "first");
    },
  };
  return { head, editingBase, capabilities, upload, getReceipt, command, events, options };
}

it("looks up an interrupted command by its original ID and never uploads a committed batch again", async () => {
  const { options, events, command, getReceipt, upload } = fixture();
  getReceipt.mockImplementation(async (commandId) => ({
    commandId,
    status: "accepted",
    result: {
      draftId: options.draftId,
      revision: "1",
      sourceDigest: sourceHash(pluginSourceManifest([{ path: "plugin.ts", blobId: sourceHash("first") }])),
    },
  }));
  await expect(watchDraft(options)).resolves.toMatchObject({ saved: 1, revision: 1, unsaved: false });
  expect(upload).toHaveBeenCalledOnce();
  expect(command).toHaveBeenCalledOnce();
  expect(command.mock.calls[0]?.[1]).toMatchObject({
    editingBase: { hostId: "h", dataEpoch: "e", sourceDigest: sourceHash("[]") },
  });
  expect(getReceipt).toHaveBeenCalledWith(command.mock.calls[0]?.[2]);
  expect(events).toHaveLength(2);
  expect(JSON.stringify(events)).not.toContain("first");
});

it("stops before upload on an older Host, new epoch, changed revision or revoked author", async () => {
  for (const reason of ["older", "epoch", "revision", "revoked"]) {
    const { options, head, editingBase, capabilities, command, upload, events } = fixture();
    if (reason === "older") capabilities.mockResolvedValue({ features: [] });
    else if (reason === "revoked")
      editingBase.mockResolvedValueOnce(head).mockRejectedValueOnce(Object.assign(Error("revoked"), { status: 403 }));
    else
      editingBase
        .mockResolvedValueOnce(head)
        .mockResolvedValueOnce({ ...head, ...(reason === "revision" ? { revision: 1 } : { dataEpoch: "new" }) });
    await expect(watchDraft(options)).rejects.toMatchObject(
      reason === "revoked" ? { status: 403 } : { code: reason === "older" ? "unsupported" : "draft_conflict" },
    );
    expect(command).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
    if (reason === "older") expect(events).toEqual([]);
  }
});
it("stops before uploading when a restore changes the manifest without advancing the revision", async () => {
  for (const swapped of [
    { sourceDigest: sourceHash("restored") },
    { files: [{ path: "other.ts", blobId: sourceHash("swap") }] },
  ]) {
    const { options, head, editingBase, command, upload } = fixture();
    const files = [{ path: "other.ts", blobId: sourceHash("other") }];
    const current = { ...head, revision: 1, files, sourceDigest: sourceHash(pluginSourceManifest(files)) };
    editingBase.mockResolvedValueOnce(current).mockResolvedValueOnce({ ...current, ...swapped });
    await expect(watchDraft({ ...options, baseRevision: 1 })).rejects.toMatchObject({ code: "draft_conflict" });
    expect(upload).not.toHaveBeenCalled();
    expect(command).not.toHaveBeenCalled();
  }
});

it("returns unsaved changes on abort during upload without committing", async () => {
  const { options, upload, command } = fixture();
  const stop = new AbortController();
  upload.mockImplementation(async () => {
    stop.abort();
    throw stop.signal.reason;
  });
  await expect(watchDraft({ ...options, signal: stop.signal })).resolves.toMatchObject({
    stopped: true,
    saved: 0,
    unsaved: true,
  });
  expect(command).not.toHaveBeenCalled();
});

it("reports an unresolved receipt without repeating an uncertain save", async () => {
  const { options, getReceipt, command } = fixture();
  getReceipt.mockResolvedValue(null);
  await expect(watchDraft(options)).rejects.toMatchObject({
    code: "outcome_unknown",
    exitCode: 6,
    commandId: expect.any(String),
  });
  expect(command).toHaveBeenCalledOnce();
});
