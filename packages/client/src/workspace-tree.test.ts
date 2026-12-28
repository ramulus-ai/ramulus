import { expect, it, vi } from "vitest";
import { createHostClient } from "./host-client.ts";
import { createWorkspaceFileIndex } from "./workspace-files.ts";

const page = (files: string[], nextCursor?: string) =>
  Response.json({ files, scannedAt: 123, truncated: !!nextCursor, ...(nextCursor && { nextCursor }) });

it("continues empty pages in order and publishes a complete sorted projection through the existing store", async () => {
  const calls: (string | null)[] = [];
  const client = createHostClient({
    baseUrl: "http://host",
    fetch: async (input) => {
      const url = new URL(String(input));
      expect(url.pathname).toBe("/api/workspaces/w/tree");
      expect(url.searchParams.get("paged")).toBe("1");
      const cursor = url.searchParams.get("cursor");
      calls.push(cursor);
      if (!cursor) return page(["z.ts"], "empty");
      if (cursor === "empty") return page([], "last");
      return page(["a.ts"]);
    },
  });
  const index = createWorkspaceFileIndex(client);
  try {
    const pending = index.read("w");
    expect(index.read("w")).toBe(pending);
    const result = await pending;
    expect(result.files.map((file) => file.path)).toEqual(["a.ts", "z.ts"]);
    expect(result.limited).toBe(false);
    expect(calls).toEqual([null, "empty", "last"]);
  } finally {
    index.clear();
  }
});

it("drops stale pages before restarting and preserves an old Host's truncation flag", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
    const params = new URL(String(input)).searchParams;
    if (params.has("cursor"))
      return Response.json({ error: { code: "tree_cursor_expired", message: "expired" } }, { status: 409 });
    if (params.has("restart")) return Response.json({ files: ["new"], scannedAt: 124, truncated: true });
    return page(["old"], "stale");
  });
  const client = createHostClient({ baseUrl: "http://host", fetch });
  expect(await client.workspaceTree!("w")).toEqual({ files: ["new"], scannedAt: 124, truncated: true });
  expect(fetch).toHaveBeenCalledTimes(3);
});

it("stops on cancellation, rejects an unauthorized continuation and bounds repeated cursors", async () => {
  for (const mode of ["abort", "unauthorized", "repeat"]) {
    const controller = new AbortController();
    const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
      if (new URL(String(input)).searchParams.has("cursor")) {
        if (mode === "abort") controller.abort();
        if (mode === "unauthorized")
          return Response.json({ error: { code: "forbidden", message: "denied" } }, { status: 403 });
      }
      return page([], "loop");
    });
    const client = createHostClient({ baseUrl: "http://host", fetch });
    const read = client.workspaceTree!("w", controller.signal);
    if (mode === "repeat") await expect(read).resolves.toMatchObject({ truncated: true });
    else if (mode === "abort") await expect(read).rejects.toMatchObject({ name: "AbortError" });
    else await expect(read).rejects.toMatchObject({ status: 403 });
    expect(fetch).toHaveBeenCalledTimes(2);
  }
});

it.each(["files", "requests"])("keeps a usable cursor on the shared file index at the %s cap", async (cap) => {
  const names = Array.from({ length: 5000 }, (_, i) => `file-${i}.ts`);
  const calls: string[] = [];
  const client = createHostClient({
    baseUrl: "http://host",
    fetch: async (input) => {
      const id = new URL(String(input)).searchParams.get("cursor") ?? "0";
      calls.push(id);
      if (id === "tail") return page(["unseen/deep.ts"], "last");
      if (id === "last") return page(["unseen/final.ts"]);
      if (cap === "files") {
        if (id === "0") return page(names.slice(0, 41), "1");
        return page(names.slice(41), "tail");
      }
      return page([], id === "64" ? "tail" : String(Number(id) + 1));
    },
  });
  const index = createWorkspaceFileIndex(client);
  try {
    const first = await index.read("w");
    expect(first).toMatchObject({ limited: true, nextCursor: "tail" });
    expect(first.files.length).toBe(cap === "files" ? 5000 : 0);
    expect(calls.length).toBe(cap === "files" ? 2 : 65);
    const more = await client.workspaceTree!("w", undefined, first.nextCursor);
    expect(more.files).toEqual(["unseen/deep.ts"]);
    const final = await client.workspaceTree!("w", undefined, more.nextCursor);
    expect(final).toMatchObject({ files: ["unseen/final.ts"], truncated: false });
    expect(calls.slice(-2)).toEqual(["tail", "last"]);
    expect(index.peek("w")).toBe(first);
  } finally {
    index.clear();
  }
});

it("replays a whole page if a different Host window would straddle the SDK file cap", async () => {
  const names = Array.from({ length: 4999 }, (_, i) => `file-${i}.ts`);
  const client = createHostClient({
    baseUrl: "http://host",
    fetch: async (input) =>
      new URL(String(input)).searchParams.has("cursor") ? page(["a.ts", "b.ts"]) : page(names, "crossing"),
  });
  const first = await client.workspaceTree!("w");
  expect(first.files).toHaveLength(4999);
  expect(first).toMatchObject({ truncated: true, nextCursor: "crossing" });
  const last = await client.workspaceTree!("w", undefined, first.nextCursor);
  expect(last).toMatchObject({ truncated: false, files: ["a.ts", "b.ts"] });
});

it("does not silently splice a fresh index onto an expired explicit page", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () =>
    Response.json({ error: { code: "tree_cursor_expired", message: "expired" } }, { status: 409 }),
  );
  const client = createHostClient({ baseUrl: "http://host", fetch });
  await expect(client.workspaceTree!("w", undefined, "stale")).rejects.toMatchObject({ code: "tree_cursor_expired" });
  expect(fetch).toHaveBeenCalledTimes(1);
  const stopped = AbortSignal.abort();
  await expect(client.workspaceTree!("w", stopped, "next")).rejects.toMatchObject({ name: "AbortError" });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each(["etag", "instance", "policy"])("never appends a whole-tree fallback during a walk (%s)", async (change) => {
  const calls: string[] = [];
  const client = createHostClient({
    baseUrl: "http://host",
    fetch: async (input) => {
      const params = new URL(String(input)).searchParams;
      const continuation = params.has("cursor");
      calls.push(continuation ? "resume" : params.has("restart") ? "restart" : "start");
      const response = continuation || params.has("restart") ? page(["kept", "new"]) : page(["deleted", "kept"], "id");
      if (change === "instance") response.headers.set("x-ramulus-instance-id", calls.length > 1 ? "v1" : "v2");
      if (continuation && change === "etag") response.headers.set("etag", '"v1"');
      if (continuation && change === "policy") response.headers.set("cache-control", "private, no-cache");
      return response;
    },
  });
  await expect(client.workspaceTree!("w")).resolves.toEqual({
    files: ["kept", "new"],
    scannedAt: 123,
    truncated: false,
  });
  expect(calls).toEqual(["start", "resume", "restart"]);
});

it("rejects an explicit cursor ignored by a legacy Host and accepts its ordinary response", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => {
    const result = page(["new"]);
    result.headers.set("etag", '"v1"');
    return result;
  });
  const client = createHostClient({ baseUrl: "http://host", fetch });
  await expect(client.workspaceTree!("w", undefined, "expired")).rejects.toMatchObject({
    status: 409,
    code: "tree_cursor_expired",
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  await expect(client.workspaceTree!("w")).resolves.toMatchObject({ files: ["new"], truncated: false });
});
