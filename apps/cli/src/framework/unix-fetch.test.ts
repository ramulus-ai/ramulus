import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createUnixSocketFetch } from "./unix-fetch.ts";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

describe("createUnixSocketFetch", () => {
  it("handles JSON POST, streaming SSE responses, and AbortSignal over AF_UNIX", async () => {
    if (process.platform === "win32") return;
    const dir = mkdtempSync(join("/tmp", "ramulus-ufetch-"));
    const sockPath = join(dir, "t.sock");
    const server = createServer((req, res) => {
      if (req.url === "/echo" && req.method === "POST") {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          res.writeHead(200, { "content-type": "application/json", "x-auth": String(req.headers.authorization ?? "") });
          res.end(Buffer.concat(chunks));
        });
        return;
      }
      if (req.url === "/sse") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("data: one\n\n");
        const timer = setTimeout(() => {
          res.write("data: two\n\n");
          res.end();
        }, 25);
        req.on("close", () => clearTimeout(timer));
        return;
      }
      res.writeHead(204);
      res.end();
    });
    await new Promise<void>((r) => server.listen(sockPath, r));
    cleanups.push(async () => {
      await new Promise<void>((r) => server.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    });

    const ufetch = createUnixSocketFetch(sockPath);

    const postRes = await ufetch("http://127.0.0.1/echo", {
      method: "POST",
      headers: { authorization: "Ramulus-Agent tok", "content-type": "application/json" },
      body: JSON.stringify({ hello: "uds" }),
    });
    expect(postRes.status).toBe(200);
    expect(postRes.headers.get("x-auth")).toBe("Ramulus-Agent tok");
    expect(await postRes.json()).toEqual({ hello: "uds" });

    const sseRes = await ufetch("http://127.0.0.1/sse");
    expect(sseRes.status).toBe(200);
    expect(await sseRes.text()).toContain("data: two");

    const ac = new AbortController();
    ac.abort();
    await expect(ufetch("http://127.0.0.1/sse", { signal: ac.signal })).rejects.toThrow();

    const emptyRes = await ufetch("http://127.0.0.1/empty");
    expect(emptyRes.status).toBe(204);
  });
});
