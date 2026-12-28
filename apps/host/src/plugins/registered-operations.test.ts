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
    copyFileSync("/usr/bin/false", program);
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
