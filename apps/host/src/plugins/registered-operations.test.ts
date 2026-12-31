import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { readOperations } from "./registered-operations.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "registered-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "operations.json");
  const directory = join(root, "workspace");
  mkdirSync(directory);
  const config = (...operations: unknown[]) => writeFileSync(file, JSON.stringify({ operations }), { mode: 0o600 });
  return { root, directory, file, config };
}

it("separates public GET from local registrations and does no DNS work before approval", async () => {
  const { directory, file, config } = fixture();
  const operation = {
    directory,
    id: "count",
    kind: "json",
    network: "public",
    url: "https://api.example.org/metrics",
    field: ["total"],
    output: "number",
  };
  const resolve = vi.fn(async (_host: string) => ["1.1.1.1", "127.0.0.1"]);
  for (const url of [
    "http://api.example.org/metrics",
    "https://127.0.0.1/",
    "https://intranet/",
    "https://example.local/",
    "https://api.example.org:8443/",
    "https://api.example.org/a?b=1",
    "https://api.example.org/#",
    "https://user@api.example.org/",
    "https://api.example.org/foo/../bar",
  ]) {
    config({ ...operation, url });
    await expect(readOperations(file, resolve)).rejects.toThrow();
  }
  config({ ...operation, network: undefined });
  await expect(readOperations(file, resolve)).rejects.toThrow();
  config(operation);
  const api = await readOperations(file, resolve);
  expect(api.publicReads).toBe(true);
  expect(api.lookup(directory, "count")).toMatchObject({ network: "public", url: operation.url });
  expect(resolve).not.toHaveBeenCalled();
  const dispatch = vi.fn();
  await expect(api.run(directory, "count", AbortSignal.timeout(2000), dispatch)).rejects.toThrow(
    "endpoint_unavailable",
  );
  expect(resolve).toHaveBeenCalledExactlyOnceWith("api.example.org");
  expect(dispatch).not.toHaveBeenCalled();
  let finish!: (addresses: string[]) => void;
  const waiting = new Promise<string[]>((done) => {
    finish = done;
  });
  resolve.mockImplementationOnce(() => waiting);
  const controller = new AbortController();
  const pending = api.run(directory, "count", controller.signal, dispatch);
  await vi.waitFor(() => expect(resolve).toHaveBeenCalledTimes(2));
  controller.abort();
  await expect(pending).rejects.toThrow();
  finish(["1.1.1.1"]);
  expect(dispatch).not.toHaveBeenCalled();
});

it.runIf(process.platform === "darwin")(
  "executes only the pinned standalone image and fixed arguments, fences replacement and revocation",
  async () => {
    const { root, directory, file, config } = fixture();
    const program = join(root, "program");
    copyFileSync("/usr/bin/true", program);
    chmodSync(program, 0o700);
    const ref = {
      directory,
      kind: "program",
      id: "check",
      args: ["ok"],
      program,
      sha256: createHash("sha256").update(readFileSync(program)).digest("hex"),
    };
    config(ref);
    const api = await readOperations(file);
    const start = vi.fn();
    const run = () => api.run(directory, "check", AbortSignal.timeout(5000), start);
    expect(api.lookup(root, "check")).toBeUndefined();
    expect(await run()).toBe(true);
    renameSync(program, join(root, "retired"));
    await expect(run()).rejects.toThrow();
    await expect(readOperations(file)).rejects.toThrow();
    copyFileSync("/usr/bin/false", program);
    chmodSync(program, 0o700);
    await expect(run()).rejects.toThrow();
    await expect(readOperations(file)).rejects.toThrow();
    copyFileSync("/usr/bin/true", program);
    config({ ...ref, args: ["changed"] });
    await expect(run()).rejects.toThrow();
    config(ref);
    renameSync(directory, join(root, "old"));
    mkdirSync(directory);
    await expect(run()).rejects.toThrow();
    expect(start).toHaveBeenCalledTimes(1);
  },
  15000,
);

it.runIf(process.platform === "darwin")(
  "rejects scripts, workspace programs and quarantined native files before staging",
  async () => {
    const { directory, file, config, root } = fixture();
    for (const which of ["script", "local", "quarantined"]) {
      const program = join(which === "local" ? directory : root, which);
      if (which === "script") writeFileSync(program, "#!/bin/sh\nexit 0\n");
      else copyFileSync("/usr/bin/true", program);
      chmodSync(program, 0o700);
      if (which === "quarantined")
        execFileSync("/usr/bin/xattr", ["-w", "com.apple.quarantine", "0081;60000000;test;", program]);
      config({
        directory,
        kind: "program",
        id: "check",
        args: [],
        program,
        sha256: createHash("sha256").update(readFileSync(program)).digest("hex"),
      });
      await expect(readOperations(file)).rejects.toThrow("scope_changed");
    }
  },
);
it("uses only HEAD against the exact local target with no credentials or redirect and honours cancellation", async () => {
  const { directory, file, config } = fixture();
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(JSON.stringify([req.method, req.url, req.headers.authorization, req.headers.cookie]));
    res.writeHead(req.url === "/ok" ? 204 : 302, { Location: "/ok" });
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  cleanups.push(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  if (!address || typeof address === "string") throw Error("missing port");
  const url = `http://127.0.0.1:${address.port}/status`;
  const target = { directory, id: "status", kind: "health", url };
  config(target, { ...target, id: "ok", url: url.replace("/status", "/ok") });
  const api = await readOperations(file);
  const start = vi.fn();
  expect(await api.run(directory, "status", AbortSignal.timeout(3000), start)).toBe(false);
  expect(await api.run(directory, "ok", AbortSignal.timeout(3000), start)).toBe(true);
  await expect(api.run(directory, "status", AbortSignal.abort(), start)).rejects.toThrow();
  expect(seen).toEqual(['["HEAD","/status",null,null]', '["HEAD","/ok",null,null]']);
  expect(start).toHaveBeenCalledTimes(2);
  for (const invalid of [
    "https://example.com/",
    "https://169.254.169.254/",
    "http://192.168.1.1/",
    "http://127.1/",
    "http://user:pass@127.0.0.1/",
    `${url}?token=x`,
    `${url}#fragment`,
    "https://8.8.8.8/",
  ]) {
    config({ ...target, url: invalid });
    await expect(readOperations(file)).rejects.toThrow();
  }
  config({ ...target, url: "https://192.168.0.9/ready" });
  expect((await readOperations(file)).lookup(directory, "status")).toMatchObject({ kind: "health" });
});

it("projects one approved JSON field and drops private data, redirects and invalid bodies", async () => {
  const { directory, file, config } = fixture();
  const requests: unknown[] = [];
  let body = JSON.stringify({ queue: { pending: 32, ready: false, status: "running", other: "private" } });
  let code = 200;
  let mime = "application/json";
  const server = createServer((req, res) => {
    requests.push([req.method, req.url, req.headers.authorization, req.headers.cookie, req.headers["content-length"]]);
    res.writeHead(code, { "content-type": mime, location: "/unexpected" });
    res.write(body.slice(0, 5));
    res.end(body.slice(5));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  if (!address || typeof address === "string") throw Error("missing port");
  const target = {
    directory,
    kind: "json",
    id: "count",
    url: `http://127.0.0.1:${address.port}/queue`,
    field: ["queue", "pending"],
    output: "number",
  };
  config(
    target,
    { ...target, id: "state", field: ["queue", "status"], output: ["idle", "running"] },
    { ...target, id: "ready", field: ["queue", "ready"], output: "boolean" },
  );
  const api = await readOperations(file);
  const dispatch = vi.fn();
  const run = (id = "count") => api.run(directory, id, AbortSignal.timeout(3000), dispatch);
  expect(await run()).toBe(32);
  expect(await run("state")).toBe("running");
  expect(await run("ready")).toBe(false);
  for (const malformed of [
    '{"queue":{"pending":"32","status":"private"}}',
    '{"queue":{"pending":0,"pending":1}}',
    '{"queue":{"pending":1e999}}',
    '{"queue":null}',
    '{"queue":[{"pending":1}]}',
    "{}",
    "[]",
    "{",
    JSON.stringify({ queue: { pending: 1 }, extra: "x".repeat(65536) }),
  ]) {
    body = malformed;
    await expect(run()).rejects.toThrow("invalid_response");
    await expect(run("state")).rejects.toThrow("invalid_response");
  }
  body = '{"queue":{"pending":10}}';
  mime = "text/html";
  await expect(run()).rejects.toThrow("invalid_response");
  mime = "application/json";
  code = 302;
  await expect(run()).rejects.toThrow("invalid_response");
  expect(requests).toHaveLength(23);
  expect(requests.every((row) => JSON.stringify(row) === '["GET","/queue",null,null,null]')).toBe(true);
  expect(dispatch).toHaveBeenCalledTimes(requests.length);
  for (const invalid of [
    { field: [] },
    { field: ["authorization"] },
    { field: ["constructor"] },
    { field: ["nested.value"] },
    { output: "string" },
    { output: ["ready", "ready"] },
    { output: ["unrestricted text"] },
    { method: "POST" },
    { url: "http://192.168.0.2/queue" },
    { url: `${target.url}?item=1` },
  ]) {
    config({ ...target, ...invalid });
    await expect(readOperations(file)).rejects.toThrow();
  }
});

it("rejects a response sent before the post-connect check admits dispatch", async () => {
  const { directory, file, config } = fixture();
  const server = createTcpServer((socket) => {
    socket.on("error", () => socket.destroy());
    socket.end("HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => server.close());
  const address = server.address();
  if (!address || typeof address === "string") throw Error("missing port");
  config({ directory, kind: "health", id: "check", url: `http://127.0.0.1:${address.port}/` });
  const api = await readOperations(file);
  const dispatch = vi.fn();
  await expect(api.run(directory, "check", AbortSignal.timeout(3000), dispatch)).rejects.toThrow("invalid_response");
  expect(dispatch).not.toHaveBeenCalled();
});

it("discards an in-flight service field after revocation and honours cancellation", async () => {
  const { directory, file, config } = fixture();
  const pending: import("node:http").ServerResponse[] = [];
  const server = createServer((_, res) => {
    pending.push(res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  if (!address || typeof address === "string") throw Error("missing port");
  const target = {
    directory,
    kind: "json",
    id: "queue",
    url: `http://127.0.0.1:${address.port}/queue`,
    field: ["size"],
    output: "number",
  };
  config(target);
  const api = await readOperations(file);
  const ctrl = new AbortController();
  const dispatch = vi.fn();
  const cancelled = api.run(directory, "queue", ctrl.signal, dispatch);
  await vi.waitFor(() => expect(pending).toHaveLength(1));
  ctrl.abort();
  await expect(cancelled).rejects.toThrow();
  const stale = api.run(directory, "queue", AbortSignal.timeout(3000), dispatch);
  await vi.waitFor(() => expect(pending).toHaveLength(2));
  config({ ...target, field: ["different"] });
  pending[1]!.writeHead(200, { "content-type": "application/json" }).end('{"size":8}');
  await expect(stale).rejects.toThrow("scope_changed");
  expect(dispatch).toHaveBeenCalledTimes(2);
});
