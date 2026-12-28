import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Spec } from "@ramulus/core";
import { afterEach, expect, it, vi } from "vitest";
import { SpecService, type SpecServiceOptions } from "./service.ts";

const io = vi.hoisted(() => ({ opens: 0, reads: 0, bytes: 0, closed: 0 }));
vi.mock("node:fs/promises", async (load) => {
  const fs = await load<typeof import("node:fs/promises")>();
  return {
    ...fs,
    open: async (...args: Parameters<typeof fs.open>) => {
      const file = await fs.open(...args);
      io.opens++;
      return {
        stat: file.stat.bind(file),
        read: async (buffer: Buffer, offset: number, length: number, position: null) => {
          const result = await file.read(buffer, offset, length, position);
          io.reads++;
          io.bytes += result.bytesRead;
          return result;
        },
        close: async () => {
          await file.close();
          io.closed++;
        },
      };
    },
  };
});

const roots: string[] = [];
const chunk = 64 * 1024;

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "spec-search-")));
  roots.push(root);
  const specs = ["hidden", "allowed"].map((id) => {
    const rootPath = join(root, id);
    mkdirSync(rootPath);
    return { id, rootPath, workspaceId: id, title: id, scope: "project", storageKind: "in_repo" } as Spec;
  });
  const service = new SpecService({
    dataDir: root,
    repo: { specs: () => specs, spec: (id: string) => specs.find((s) => s.id === id) },
  } as unknown as SpecServiceOptions);
  const access = { key: "scope", visible: (s: Spec) => s.id === "allowed", refresh: vi.fn(async () => {}) };
  Object.assign(io, { opens: 0, reads: 0, bytes: 0, closed: 0 });
  return { root, service, access };
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it("reads only the first visible file at limit one and scopes cached text by identity and file version", async () => {
  const { root, service, access } = fixture();
  const path = join(root, "allowed", "a.md");
  const body = "line\r\n  Mixed 世界  \r\nnext";
  writeFileSync(join(root, "hidden", "a.md"), "mixed secret");
  writeFileSync(path, body);
  writeFileSync(join(root, "allowed", "b.md"), "mixed later");
  const search = () => service.searchSpecs({ query: " MiXeD ", limit: 1, access });
  expect(await search()).toEqual([
    { specId: "allowed", specTitle: "allowed", scope: "project", relPath: "a.md", line: 2, snippet: "Mixed 世界" },
  ]);
  expect(io).toMatchObject({ opens: 1, reads: 1, bytes: Buffer.byteLength(body), closed: 1 });
  await search();
  expect(io.reads).toBe(1);
  access.key = "new";
  await search();
  expect(io.reads).toBe(2);
  writeFileSync(`${path}.new`, "changed");
  renameSync(`${path}.new`, path);
  expect((await search())[0]?.relPath).toBe("b.md");
  access.visible = () => false;
  expect(await search()).toEqual([]);
  expect(io.opens).toBe(io.closed);
});

it("drops a limit-one hit when the file changes during the final access refresh", async () => {
  const { root, service, access } = fixture();
  const path = join(root, "allowed", "a.md");
  writeFileSync(path, "needle");
  access.refresh.mockImplementationOnce(async () => {
    writeFileSync(path, "removed");
  });
  expect(await service.searchSpecs({ query: "needle", limit: 1, access })).toEqual([]);
  expect(access.refresh).toHaveBeenCalledTimes(2);
  expect(io).toMatchObject({ reads: 2, closed: 2 });
});

it("refills a stale cached hit in file and line order without reading past limit one", async () => {
  const { root, service, access } = fixture();
  const path = join(root, "allowed", "a.md");
  writeFileSync(path, "needle old");
  writeFileSync(join(root, "allowed", "b.md"), "skip\nneedle next\nneedle last");
  writeFileSync(join(root, "allowed", "c.md"), "needle later");
  const search = () => service.searchSpecs({ query: "needle", limit: 1, access });
  expect(await search()).toMatchObject([{ relPath: "a.md", snippet: "needle old" }]);
  access.refresh.mockImplementationOnce(async () => {
    writeFileSync(path, "removed");
  });
  expect(await search()).toMatchObject([{ relPath: "b.md", line: 2, snippet: "needle next" }]);
  expect(io).toMatchObject({ opens: 3, reads: 3, closed: 3 });
});

it.each(["revocation", "cancellation"])("prioritizes %s over a file change during final refresh", async (reason) => {
  const { root, service, access } = fixture();
  const abort = new AbortController();
  const path = join(root, "allowed", "a.md");
  writeFileSync(path, "needle");
  access.refresh.mockImplementationOnce(async () => {
    writeFileSync(path, "removed");
    if (reason === "revocation") access.visible = () => false;
    else abort.abort();
  });
  const pending = service.searchSpecs({ query: "needle", limit: 1, access, signal: abort.signal });
  await expect(pending).rejects.toMatchObject(reason === "revocation" ? { code: "forbidden" } : { name: "AbortError" });
  expect(access.refresh).toHaveBeenCalledTimes(1);
  expect(io).toMatchObject({ reads: 1, closed: 1 });
});

it("reports a conflict after one retry if each final refresh changes the hit", async () => {
  const { root, service, access } = fixture();
  const path = join(root, "allowed", "a.md");
  let body = "needle";
  writeFileSync(path, body);
  access.refresh.mockImplementation(async () => {
    body += "!";
    writeFileSync(path, body);
  });
  await expect(service.searchSpecs({ query: "needle", limit: 1, access })).rejects.toMatchObject({ code: "conflict" });
  expect(access.refresh).toHaveBeenCalledTimes(2);
  expect(io).toMatchObject({ reads: 2, closed: 2 });
});

it("keeps UTF-8, line numbers, order and terms spanning read slices", async () => {
  const { root, service, access } = fixture();
  const body = `${"a".repeat(65534)}\n世界 English\r\n${"b".repeat(1024 * 1024)}\n世界`;
  writeFileSync(join(root, "allowed", "file.mdx"), body);
  const hits = await service.searchSpecs({ query: "世界", access });
  expect(hits.map((h) => [h.line, h.snippet])).toEqual([
    [2, "世界 English"],
    [4, "世界"],
  ]);
  expect(io.bytes).toBe(Buffer.byteLength(body));
  expect(access.refresh.mock.calls.length).toBeGreaterThanOrEqual(2);
});

it("bounds reads and lowercase work for first hits, last hits and misses on a newline-free file", async () => {
  const { root, service, access } = fixture();
  const body = `Start${"a".repeat(2 * 1024 * 1024)}End`;
  writeFileSync(join(root, "allowed", "large.md"), body);
  const search = (query: string) => service.searchSpecs({ query, access, limit: 1 });
  const first = await search("start");
  expect(first).toMatchObject([{ line: 1, snippet: body.slice(0, 200) }]);
  expect(io.bytes).toBe(chunk);

  const lower = vi.spyOn(String.prototype, "toLowerCase");
  try {
    expect(await search("end")).toEqual(first);
    expect(await search("absent")).toEqual([]);
    expect(Math.max(...lower.mock.contexts.map((text) => String(text).length))).toBeLessThanOrEqual(chunk);
  } finally {
    lower.mockRestore();
  }
  expect(io.bytes).toBe(chunk + 2 * body.length);
  expect(io.closed).toBe(3);
});

it("preserves trimmed prefixes, split CRLF and one hit per streamed line up to the limit", async () => {
  const { root, service, access } = fixture();
  const lines = [
    `Head${" ".repeat(chunk - 5)}`,
    `${" ".repeat(chunk)}HEAD${" ".repeat(2 * chunk)}tail Head`,
    "He",
    "ad",
    "Head again",
    "Head over limit",
  ];
  writeFileSync(join(root, "allowed", "prefix.md"), lines.join("\r\n"));
  const hits = await service.searchSpecs({ query: "head", access, limit: 3 });
  expect(hits.map(({ line, snippet }) => [line, snippet])).toEqual([
    [1, "Head"],
    [2, `HEAD${" ".repeat(196)}`],
    [5, "Head again"],
  ]);
});

it("matches whole-line lowercase across reads for final sigma, expansions and overlapping long queries", async () => {
  const { root, service, access } = fixture();
  const accents = "\u0301".repeat(chunk / 2);
  const long = "ab".repeat(chunk);
  const lines = [
    `${"x".repeat(chunk - 4)}ΟΣ${accents}Α`,
    `${" ".repeat(chunk - 6)}ΟΣ${accents}!`,
    `${"a".repeat(chunk - 10)}İ𐐀`,
    `ab${long}Z`,
    `${long}Y`,
  ];
  writeFileSync(join(root, "allowed", "unicode.md"), lines.join("\r\n"));
  for (const query of ["οσ", "ος", "i\u0307𐐨", `${long}z`]) {
    const hits = await service.searchSpecs({ query, access });
    const expected = lines.flatMap((line, i) =>
      line.toLowerCase().includes(query) ? [[i + 1, line.trim().slice(0, 200)]] : [],
    );
    expect(hits.map(({ line, snippet }) => [line, snippet])).toEqual(expected);
  }
});

it.each(["revocation", "cancellation"])("honors %s before the last read of a long line", async (reason) => {
  const { root, service, access } = fixture();
  const abort = new AbortController();
  writeFileSync(join(root, "allowed", "long.md"), `Head${" ".repeat(1024 * 1024)}tail`);
  access.refresh.mockImplementationOnce(async () => {
    if (reason === "revocation") access.visible = () => false;
    else abort.abort();
  });
  // A hit followed by whitespace still needs the last read to settle its snippet.
  const query = reason === "revocation" ? "head" : "absent";
  const pending = service.searchSpecs({ query, limit: 1, access, signal: abort.signal });
  await expect(pending).rejects.toMatchObject(reason === "revocation" ? { code: "forbidden" } : { name: "AbortError" });
  expect(io).toMatchObject({ bytes: 1024 * 1024, closed: 1 });
});

it("rechecks access before delivery and stops a cold full-corpus miss at the first cancellation checkpoint", async () => {
  const { root, service, access } = fixture();
  const path = join(root, "allowed", "file.markdown");
  writeFileSync(path, "text");
  access.refresh.mockImplementationOnce(async () => {
    access.visible = () => false;
  });
  await expect(service.searchSpecs({ query: "text", access })).rejects.toMatchObject({ code: "forbidden" });
  access.visible = (s) => s.id === "allowed";
  const abort = new AbortController();
  writeFileSync(path, "not found\n".repeat(300_000));
  access.refresh.mockImplementationOnce(async () => {
    abort.abort();
  });
  let tick = false;
  const pending = service.searchSpecs({ query: "absent", signal: abort.signal, access });
  setImmediate(() => {
    tick = true;
  });
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(tick).toBe(true);
  expect(io.bytes).toBeLessThanOrEqual(1024 * 1024 + 4);
  expect(io.opens).toEqual(io.closed);
});
