import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { probeDiscoveredServerHttp } from "./dev-servers.ts";

const closers: Array<() => Promise<void>> = [];

async function startTestServer(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<number> {
  const srv = createServer(handler);
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address() as AddressInfo;
  closers.push(() => new Promise<void>((resolve) => srv.close(() => resolve())));
  return port;
}

afterEach(async () => {
  while (closers.length > 0) {
    const fn = closers.pop();
    if (fn) await fn();
  }
});

describe("Host dev-server HTTP probe", () => {
  it("extracts clean HTML titles ignoring commented <Title> tags and preserves subpackage projectName", async () => {
    const port = await startTestServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        '<!doctype html><html><head><!-- replace <Title> tags. --><title data-sm>Workbench App</title><link rel="icon" href="/fav.svg"></head><body>ok</body></html>',
      );
    });

    const found = await probeDiscoveredServerHttp(
      {
        pid: 4242,
        ppid: 1,
        process: "node",
        commandLine: "node /Users/dev/ramulus/apps/web/node_modules/vite/bin/vite.js",
        cwd: "/Users/dev/ramulus/apps/web",
        host: "127.0.0.1",
        port,
        rawName: `127.0.0.1:${port}`,
        workspaceMatch: true,
        framework: "Vite",
        isKnownDevServer: true,
      },
      "/Users/dev/ramulus",
    );

    expect(found).toMatchObject({
      url: `http://127.0.0.1:${port}`,
      port,
      title: "Workbench App",
      favicon: `http://127.0.0.1:${port}/fav.svg`,
      workspaceMatch: true,
      framework: "Vite",
      projectName: "apps/web",
      kind: "web",
    });
  });

  it("accepts workspace JSON APIs as kind='api' while rejecting non-workspace JSON/text/error ports", async () => {
    const apiPort = await startTestServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json", "x-powered-by": "Hono" });
      res.end(JSON.stringify({ ok: true }));
    });
    const badReqPort = await startTestServer((_req, res) => {
      res.writeHead(400);
      res.end();
    });
    const unauthPort = await startTestServer((_req, res) => {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
    });
    const notFoundTextPort = await startTestServer((_req, res) => {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("404 page not found\n");
    });

    const wsApi = await probeDiscoveredServerHttp(
      {
        pid: 1001,
        ppid: 1,
        process: "node",
        commandLine: "node server.ts",
        cwd: "/Users/dev/ramulus/apps/api",
        host: "127.0.0.1",
        port: apiPort,
        rawName: `127.0.0.1:${apiPort}`,
        workspaceMatch: true,
        framework: "Node",
        isKnownDevServer: false,
      },
      "/Users/dev/ramulus",
    );
    expect(wsApi).toMatchObject({
      title: "apps/api · Hono",
      framework: "Hono",
      projectName: "apps/api",
      kind: "api",
    });

    const otherJson = await probeDiscoveredServerHttp(
      {
        pid: 1002,
        ppid: 1,
        process: "node",
        commandLine: "node relay.mjs",
        cwd: "/Users/dev/other",
        host: "127.0.0.1",
        port: apiPort,
        rawName: `127.0.0.1:${apiPort}`,
        workspaceMatch: false,
        framework: "Node",
        isKnownDevServer: false,
      },
      "/Users/dev/ramulus",
    );
    expect(otherJson).toBeNull();

    for (const badPort of [badReqPort, unauthPort, notFoundTextPort]) {
      const result = await probeDiscoveredServerHttp(
        {
          pid: 1003,
          ppid: 1,
          process: "node",
          commandLine: "node helper.js",
          cwd: "/Users/dev/ramulus",
          host: "127.0.0.1",
          port: badPort,
          rawName: `127.0.0.1:${badPort}`,
          workspaceMatch: true,
          framework: "Node",
          isKnownDevServer: false,
        },
        "/Users/dev/ramulus",
      );
      expect(result, `port ${badPort}`).toBeNull();
    }
  });
});
