import { expect, it, vi } from "vitest";
import { createHostClient } from "./host-client.ts";
import { createHostStore } from "./store.ts";
import { createWorkspaceFileIndex } from "./workspace-files.ts";

it("prefers single-shot workspaceTree with sync peek() and resets cleanly on stop", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/workspaces/same-id/tree") {
      return Response.json(
        { files: ["docs/a.txt", "README.md"], truncated: false, scannedAt: 100 },
        { headers: { etag: '"v1"' } },
      );
    }
    return new Response(null, { status: 404 });
  });
  const store = createHostStore(createHostClient({ baseUrl: "http://host", fetch }));
  const other = createHostStore(createHostClient({ baseUrl: "http://other", fetch }));
  try {
    expect(store.peekWorkspaceFiles?.("same-id")).toBeNull();
    const read = store.workspaceFiles("same-id");
    expect(store.workspaceFiles("same-id")).toBe(read);
    const result = await read;
    expect(result).toEqual({
      files: [
        { name: "a.txt", path: "docs/a.txt", kind: "file", size: null },
        { name: "README.md", path: "README.md", kind: "file", size: null },
      ],
      limited: false,
    });
    expect(store.peekWorkspaceFiles?.("same-id")).toEqual(result);
    expect(store.workspaceFiles("same-id")).toBe(read);
    expect(fetch).toHaveBeenCalledTimes(1);

    expect(await other.workspaceFiles("same-id")).toEqual(result);
    expect(fetch).toHaveBeenCalledTimes(2);

    store.stop();
    expect(store.peekWorkspaceFiles?.("same-id")).toBeNull();
    expect(store.workspaceFiles("same-id")).not.toBe(read);
    await store.workspaceFiles("same-id");
    expect(fetch).toHaveBeenCalledTimes(3);
  } finally {
    store.stop();
    other.stop();
  }
});

it("falls back to BFS listFiles when /tree returns 404 and supersedes in-flight scans on refresh: true", async () => {
  const first = { name: "a.txt", path: "docs/a.txt", kind: "file", size: 10 };
  const nested = { name: "docs", path: "docs", kind: "dir", size: null };
  let resolveFirstRoot!: (res: Response) => void;
  let rootCalls = 0;

  const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/tree")) {
      return Response.json({ error: { code: "not_found", message: "No tree route" } }, { status: 404 });
    }
    if (url.searchParams.get("path") === "docs") return Response.json([first]);
    rootCalls++;
    if (rootCalls === 1) {
      return new Promise<Response>((resolve) => {
        resolveFirstRoot = resolve;
      });
    }
    return Response.json([nested]);
  });

  const store = createHostStore(createHostClient({ baseUrl: "http://host", fetch }));
  try {
    const firstScan = store.workspaceFiles("ws-bfs");
    await vi.waitFor(() => expect(rootCalls).toBe(1));

    // refresh: true must supersede the older in-flight scan with a fresh one.
    const refreshedScan = store.workspaceFiles("ws-bfs", true);
    expect(refreshedScan).not.toBe(firstScan);
    expect(await refreshedScan).toEqual({ files: [first], limited: false });
    expect(store.peekWorkspaceFiles?.("ws-bfs")).toEqual({ files: [first], limited: false });

    resolveFirstRoot(Response.json([nested]));
    await firstScan.catch(() => {});
  } finally {
    store.stop();
  }
});

it("evicts cold workspace projections by both file count and workspace count", async () => {
  const client = createHostClient({ baseUrl: "http://host", fetch: async () => new Response(null, { status: 404 }) });
  const files = Array.from({ length: 5000 }, (_, i) => String(i));
  client.workspaceTree = async (id) => ({ files: id.startsWith("large") ? files : [], truncated: false, scannedAt: 1 });
  const store = createHostStore(client);
  try {
    for (let i = 0; i < 4; i++) await store.workspaceFiles(`large${i}`);
    expect(store.peekWorkspaceFiles?.("large0")?.files.length).toBe(5000);
    await store.workspaceFiles("large4");
    expect(store.peekWorkspaceFiles?.("large1")).toBeNull();
    for (let i = 0; i < 16; i++) await store.workspaceFiles(`empty${i}`);
    expect(store.peekWorkspaceFiles?.("large0")).toBeNull();
    expect(store.peekWorkspaceFiles?.("empty0")?.files).toEqual([]);
  } finally {
    store.dispose?.();
  }
});

it("shares the mapped 304 tree and distinguishes known content edits from a delete", async () => {
  let calls = 0;
  const client = createHostClient({
    baseUrl: "http://host",
    fetch: async (_url, init) => {
      calls++;
      if (new Headers(init?.headers).get("if-none-match")) return new Response(null, { status: 304 });
      return Response.json({ files: ["src/one.ts"], truncated: true, scannedAt: 1 }, { headers: { etag: '"one"' } });
    },
  });
  const index = createWorkspaceFileIndex(client);
  const notified = vi.fn();
  index.subscribe(notified);
  try {
    const first = await index.read("ws");
    index.invalidate("ws", ["src/one.ts"], { "src/one.ts": 30 });
    expect(notified.mock.lastCall?.[3]).toBe(false);
    expect(await index.read("ws")).toBe(first);
    expect(calls).toBe(1);
    index.invalidate("ws", ["src/one.ts"], { "src/one.ts": null });
    expect(notified.mock.lastCall?.[3]).toBe(true);
    expect(await index.read("ws")).toBe(first);
    expect(calls).toBe(2);
  } finally {
    index.clear();
  }
});
