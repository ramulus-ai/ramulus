import { once } from "node:events";
import { appendFileSync, createWriteStream, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CompanionTokenPrincipal } from "@ramulus/core";
import { Hono } from "hono";
import { afterEach, expect, it, vi } from "vitest";
import { CompanionTraceReader, type TraceReadCounts } from "../../storage/companion-traces.ts";
import { CompanionDispatcher } from "./dispatcher.ts";
import { registerCompanionRoutes } from "./http-routes.ts";
import type { CompanionHostService } from "./index.ts";
import { companionTracesDir } from "./workspace-sync.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const dispose of cleanup.splice(0).reverse()) dispose();
});

function fixture() {
  const dataDir = mkdtempSync(join(tmpdir(), "companion-trace-"));
  const directory = companionTracesDir(dataDir, "c");
  mkdirSync(directory, { recursive: true });
  const path = join(directory, "turn.jsonl");
  const reader = new CompanionTraceReader();
  cleanup.push(
    () => rmSync(dataDir, { recursive: true, force: true }),
    () => reader.close(),
  );
  return { reader, path, dataDir };
}

const counts = (): TraceReadCounts => ({ bytesRead: 0, readAheadBytes: 0, parsed: 0 });

// The reader accounts for each successful read before consuming the bytes.
// Use that boundary to interleave writes deterministically without timers.
function observeReads(onRead: (size: number) => void): TraceReadCounts {
  let bytes = 0;
  return {
    ...counts(),
    get bytesRead() {
      return bytes;
    },
    set bytesRead(total) {
      const size = total - bytes;
      bytes = total;
      onRead(size);
    },
  };
}

function trackAppends(reader: CompanionTraceReader, path: string) {
  const writer = { bytesWritten: 0, once: vi.fn() };
  reader.trackWriter(path, writer);
  return (line: string) => {
    appendFileSync(path, line);
    writer.bytesWritten += Buffer.byteLength(line);
  };
}

it("seeks within 127 valid rows on each of ten 200-entry pages and shares a cold build", async () => {
  const { reader, path } = fixture();
  const text = "x".repeat(290);
  const rows = Array.from({ length: 30_000 }, (_, seq) => ({ seq, type: "text.delta", text }));
  writeFileSync(path, `${rows.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
  const cold = counts();
  await Promise.all([reader.read(path, { limit: 1, counts: cold }), reader.read(path, { limit: 1, counts: cold })]);
  expect(cold.parsed).toBe(30_002);
  const samples = [];
  for (let page = 0; page < 10; page++) {
    const offset = 12_799 + page * 200;
    const sample = counts();
    const result = await reader.read(path, { offset, limit: 200, counts: sample });
    expect(result).toEqual({
      entries: rows.slice(offset, offset + 200),
      total: rows.length,
      hasMore: true,
      generation: expect.any(String),
    });
    expect(sample.parsed).toBe(200 + (offset % 128));
    expect(sample.parsed).toBeLessThanOrEqual(327);
    expect(sample.readAheadBytes).toBeLessThan(64 * 1024);
    expect(sample.bytesRead).toBeLessThanOrEqual(128 * 1024);
    samples.push(sample);
  }
  expect(await reader.read(path, { offset: 30_000 })).toEqual({
    entries: [],
    total: 30_000,
    hasMore: false,
    generation: expect.any(String),
  });
  expect(samples[0]?.parsed).toBe(327);
  if (process.env.RAMULUS_TEST_COUNTS) console.info("trace", { cold, samples });
});

it("cancels one cold reader without dropping another reader's index", async () => {
  const { reader, path } = fixture();
  writeFileSync(path, '{"ok":true}\n'.repeat(16000));
  const controller = new AbortController();
  const abandoned = reader.read(path, { signal: controller.signal });
  const waiting = reader.read(path, { limit: 1 });
  controller.abort();
  await expect(abandoned).rejects.toMatchObject({ name: "AbortError" });
  expect(await waiting).toEqual({
    entries: [{ ok: true }],
    total: 16000,
    hasMore: true,
    generation: expect.any(String),
  });
  const sample = counts();
  expect((await reader.read(path, { offset: 15999, limit: 1, counts: sample })).entries).toEqual([{ ok: true }]);
  expect(sample.parsed).toBeLessThanOrEqual(128);
});

it("reconsiders partial UTF-8, valid unfinished lines, malformed rows and untrusted changes", async () => {
  const { reader, path } = fixture();
  const head = `{"text":"${"a".repeat(65_526)}🌱"}`;
  const body = Buffer.from(`${head}\r\n  \n{bad\n{"x":"🌱"}`);
  writeFileSync(path, body.subarray(0, -4));
  expect((await reader.read(path)).entries).toEqual([JSON.parse(head)]);
  appendFileSync(path, body.subarray(-4));
  expect(await reader.read(path, { offset: 1 })).toEqual({
    entries: [{ x: "🌱" }],
    total: 2,
    hasMore: false,
    generation: expect.any(String),
  });
  appendFileSync(path, "broken\nnull\n42\n");
  expect(await reader.read(path)).toEqual({
    entries: [JSON.parse(head)],
    total: 1,
    hasMore: false,
    generation: expect.any(String),
  });
  writeFileSync(path, '{"x":1}\n');
  expect((await reader.read(path)).entries).toEqual([{ x: 1 }]);
  writeFileSync(path, '{"x":2}\n');
  expect((await reader.read(path)).entries).toEqual([{ x: 2 }]);
  writeFileSync(path, 'invalid\n{"x":3}\n{"x":4}');
  expect((await reader.read(path)).entries).toEqual([{ x: 3 }, { x: 4 }]);
  renameSync(path, `${path}.old`);
  writeFileSync(path, '{"x":5}\n');
  expect((await reader.read(path)).entries).toEqual([{ x: 5 }]);
  rmSync(path);
  expect(await reader.read(path)).toEqual({ entries: [], total: 0, hasMore: false });
});

it("retains the generation for verified appends and replaces it on rotation, rewrites and truncation", async () => {
  const { reader, path } = fixture();
  writeFileSync(path, '{"x":1}\n{"x":2}\n');
  const start = await reader.read(path, { limit: 1 });
  expect(start.generation).toEqual(expect.any(String));
  appendFileSync(path, '{"x":3}\n');
  expect((await reader.read(path, { offset: 1 })).generation).toBe(start.generation);
  const filtered = await reader.read(path, { matches: () => true });
  renameSync(path, `${path}.old`);
  writeFileSync(path, '{"x":4}\n{"x":5}\n{"x":6}\n');
  const rotated = await reader.read(path, { offset: 1 });
  expect(rotated.generation).not.toBe(start.generation);
  expect((await reader.read(path, { matches: () => true })).generation).not.toBe(filtered.generation);
  expect(rotated.entries).toEqual([{ x: 5 }, { x: 6 }]);
  writeFileSync(path, '{"x":7}\n{"x":8}\n{"x":9}\n');
  const rewritten = await reader.read(path);
  expect(rewritten.generation).not.toBe(rotated.generation);
  writeFileSync(path, '{"x":7}');
  const truncated = await reader.read(path, { offset: 3 });
  expect(truncated.generation).not.toBe(rewritten.generation);
  expect(truncated).toMatchObject({ entries: [], total: 1, hasMore: false });
  appendFileSync(path, 'broken\n{"x":8}\n');
  const amended = await reader.read(path);
  expect(amended.generation).not.toBe(truncated.generation);
  expect(amended.entries).toEqual([{ x: 8 }]);
});

it("verifies the complete prefix but only parses appended rows from the current writer", async () => {
  const { reader, path } = fixture();
  const stream = createWriteStream(path, { flags: "a" });
  reader.trackWriter(path, stream);
  try {
    await new Promise<void>((resolve) => stream.write('{"v":1}\n'.repeat(20_480), () => resolve()));
    const initial = await reader.read(path);
    expect(initial.total).toBe(20_480);
    await new Promise<void>((resolve) => stream.write('{"v":2}\n', () => resolve()));
    const sample = counts();
    expect(await reader.read(path, { offset: 20_480, counts: sample })).toEqual({
      entries: [{ v: 2 }],
      total: 20_481,
      generation: initial.generation,
      hasMore: false,
    });
    expect(sample).toEqual({ bytesRead: 20_480 * 8 + 16, parsed: 2, readAheadBytes: 0 });
    const warm = counts();
    await reader.read(path, { offset: 20_480, counts: warm });
    expect(warm).toEqual({ bytesRead: 8, parsed: 1, readAheadBytes: 0 });
  } finally {
    stream.end();
    await once(stream, "close");
  }
});

it("checks every prefix byte in bounded reads including the short last block and supports cancellation", async () => {
  const { reader, path } = fixture();
  const row = `{"v":"${"x".repeat(1015)}"}\n`;
  const prefix = row.repeat(1025);
  writeFileSync(path, prefix);
  const initial = await reader.read(path, { limit: 1 });
  const tail = '{"v":2}\n';
  appendFileSync(path, tail);

  const controller = new AbortController();
  const interrupted = observeReads(() => controller.abort());
  await expect(reader.read(path, { counts: interrupted, signal: controller.signal })).rejects.toMatchObject({
    name: "AbortError",
  });
  expect(interrupted.bytesRead).toBeLessThan(prefix.length);
  expect(interrupted.parsed).toBe(0);

  const reads: number[] = [];
  const sample = observeReads((size) => reads.push(size));
  expect(await reader.read(path, { counts: sample, offset: 1025 })).toEqual({
    entries: [{ v: 2 }],
    total: 1026,
    hasMore: false,
    generation: initial.generation,
  });
  expect(reads).toEqual([512 * 1024, 512 * 1024, row.length, tail.length, row.length + tail.length]);
  expect(sample.parsed).toBe(3);

  // Change only the middle block, preserving the length and both ends.
  writeFileSync(path, `${row.repeat(600)}!`, { flag: "r+" });
  appendFileSync(path, '{"v":3}\n');
  const changed = await reader.read(path, { offset: 1024 });
  expect(changed.generation).not.toBe(initial.generation);
  expect(changed).toMatchObject({ entries: [{ v: 2 }, { v: 3 }], total: 1026, hasMore: false });
});

it("invalidates old counts and checkpoints after a same-size edit followed by a tracked append", async () => {
  const { reader, path } = fixture();
  const stream = createWriteStream(path, { flags: "a" });
  reader.trackWriter(path, stream);
  const write = (text: string) => new Promise<void>((resolve) => stream.write(text, () => resolve()));
  try {
    await write("{}\n");
    await write('{"v":1}\n'.repeat(128));
    const initial = await reader.read(path, { limit: 1 });
    expect(initial.total).toBe(129);
    // The stream accounts for every added byte, but the old first record is now an array.
    writeFileSync(path, "[]\n", { flag: "r+" });
    await write('{"v":2}\n');
    const tail = await reader.read(path, { offset: 128 });
    expect(tail.generation).not.toBe(initial.generation);
    expect(tail).toMatchObject({ entries: [{ v: 2 }], total: 129, hasMore: false });
    expect(await reader.read(path, { offset: 129 })).toEqual({
      entries: [],
      total: 129,
      hasMore: false,
      generation: tail.generation,
    });
    writeFileSync(path, '[]\n{"v":3}\n', { flag: "r+" });
    await write('{"v":4}\n');
    const head = await reader.read(path, { limit: 1 });
    expect(head.generation).not.toBe(tail.generation);
    expect(head).toMatchObject({ entries: [{ v: 3 }], total: 130, hasMore: true });
  } finally {
    stream.end();
    await once(stream, "close");
  }
});

it("uses the verified build version for the page and rejects a transient rewrite between page reads", async () => {
  const { reader, path } = fixture();
  const first = `{"x":"${"a".repeat(65527)}"}\n`;
  const prefix = `${first}{"v":1}\n`;
  writeFileSync(path, prefix);
  const append = trackAppends(reader, path);
  let reads = 0;
  const build = observeReads(() => {
    if (++reads === 1) append('{"v":2}\n');
  });
  const initial = await reader.read(path, { offset: 1, counts: build });
  expect(initial).toMatchObject({ entries: [{ v: 1 }], total: 2, hasMore: false });
  // One scan, one verification and one page. The verified version is
  // longer, but its extra record must still be indexed on the next request.
  expect(build.bytesRead).toBe(3 * prefix.length);
  // The previous build verified this exact longer version. Index only
  // its suffix and read the page without another full prefix pass.
  const growth = counts();
  expect(await reader.read(path, { counts: growth })).toMatchObject({ total: 3, generation: initial.generation });
  expect(growth.bytesRead).toBe(prefix.length + 16);
  expect(growth.parsed).toBe(4);

  reads = 0;
  const page = observeReads(() => {
    if (++reads === 1) writeFileSync(path, `${first}{"v":0}\n`, { flag: "r+" });
    if (reads === 2) {
      // The restored prefix matches the index even though the second
      // page chunk contains a value that no longer exists.
      writeFileSync(path, prefix, { flag: "r+" });
      append('{"v":3}\n');
    }
  });
  expect(await reader.read(path, { offset: 1, counts: page })).toMatchObject({
    entries: [{ v: 1 }, { v: 2 }, { v: 3 }],
    total: 4,
    hasMore: false,
    generation: initial.generation,
  });
});

it.each([false, true])("revalidates growth during a filtered prefix check (earlier edit %s)", async (edit) => {
  const { reader, path } = fixture();
  const initial = '{"v":1}\n';
  writeFileSync(path, initial);
  const append = trackAppends(reader, path);
  let checking = false;
  const sample = observeReads(() => {
    if (!checking) return;
    checking = false;
    // The first verification read already holds the old bytes.
    if (edit) writeFileSync(path, '{"v":4}\n', { flag: "r+" });
    append('{"v":3}\n');
  });
  const page = await reader.read(path, {
    counts: sample,
    matches: (value) => {
      if ((value as { v: number }).v === 1) {
        append('{"v":2}\n');
        checking = true;
      }
      return true;
    },
  });
  if (edit) {
    expect(page).toMatchObject({ entries: [{ v: 4 }, { v: 2 }, { v: 3 }], total: 3, hasMore: false });
  } else {
    expect(page).toMatchObject({ entries: [{ v: 1 }], total: 1, hasMore: false });
    expect(sample.parsed).toBe(1);
    expect(sample.bytesRead).toBe(3 * initial.length);
  }
});

it("bounds verification under continuous growth and recovers once the file settles", async () => {
  const { reader, path } = fixture();
  const row = '{"v":1}\n';
  writeFileSync(path, row);
  const append = trackAppends(reader, path);
  const sample = observeReads(() => append(row));
  await expect(reader.read(path, { counts: sample, matches: () => true })).rejects.toThrow(
    "Companion trace changed while reading",
  );
  expect(sample.parsed).toBe(1);
  expect(sample.bytesRead).toBe(5 * row.length);
  expect((await reader.read(path)).total).toBe(6);
});

it("retries a filtered read when a tracked append masks an edit during the scan", async () => {
  const { reader, path } = fixture();
  writeFileSync(path, '{"v":1}\n');
  // Keep the append and its byte counter synchronous so the race is deterministic.
  const writer = { bytesWritten: 0, once: vi.fn() };
  reader.trackWriter(path, writer);
  const page = await reader.read(path, {
    limit: 1,
    matches: () => {
      if (!writer.bytesWritten) {
        writeFileSync(path, '{"v":2}\n', { flag: "r+" });
        const appended = '{"v":3}\n';
        appendFileSync(path, appended);
        writer.bytesWritten += Buffer.byteLength(appended);
      }
      return true;
    },
  });
  expect(page).toMatchObject({ entries: [{ v: 2 }], total: 2, hasMore: true });
});

it("cancels a filtered scan and retries a rotation without mixing generations", async () => {
  const { reader, path } = fixture();
  writeFileSync(path, '{"old":true}\n'.repeat(10_000));
  const abort = new AbortController();
  const sample = counts();
  await expect(
    reader.read(path, {
      signal: abort.signal,
      counts: sample,
      matches: () => {
        abort.abort();
        return true;
      },
    }),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(sample.parsed).toBeLessThan(10_000);
  let rotate = true;
  const result = await reader.read(path, {
    matches: () => {
      if (rotate) {
        rotate = false;
        renameSync(path, `${path}.old`);
        writeFileSync(path, '{"new":true}\n');
      }
      return true;
    },
  });
  expect(result).toEqual({ entries: [{ new: true }], total: 1, hasMore: false, generation: expect.any(String) });
});

it("keeps trace filters, offset and access checks at the HTTP boundary, including after a warm read", async () => {
  const { dataDir, path } = fixture();
  const entries = [
    { type: "thinking" },
    { kind: "tool.done", input: { path: "Notes" } },
    { status: "failed" },
    { error: "retry" },
    { event: "publish" },
  ];
  // Non-record JSON must not poison the SDK page or shift the next valid entry.
  writeFileSync(path, [null, 42, [], ...entries].map((entry) => JSON.stringify(entry)).join("\n"));
  const dispatcher = new CompanionDispatcher({
    dataDir,
    traceReader: new CompanionTraceReader(),
    registry: { requireCompanion: vi.fn() },
    repo: { companionTurn: () => ({ companionId: "c" }) },
  } as unknown as ConstructorParameters<typeof CompanionDispatcher>[0]);
  const app = new Hono<{ Variables: Record<string, unknown> }>();
  let live = true;
  let principal: CompanionTokenPrincipal | null = null;
  registerCompanionRoutes(app, { dispatcher } as CompanionHostService, {
    grantOf: () => null,
    agentPrincipalOf: () => null,
    companionPrincipalOf: () => principal,
    canDeliverTrace: async () => live,
    fail: (c, status, code) => c.json({ code }, status),
  });
  const route = "/api/companions/c/turns/turn/trace";
  try {
    const first = (await (await app.request(route)).json()) as { generation?: string };
    expect(first).toEqual({ turnId: "turn", entries, total: 5, hasMore: false, generation: expect.any(String) });
    expect(await (await app.request(`${route}?offset=1&limit=1`)).json()).toMatchObject({
      entries: [entries[1]],
      generation: first.generation,
      total: 5,
      hasMore: true,
    });
    for (const [filter, index] of [
      ["reasoning", 0],
      ["tool", 1],
      ["NOTES", 1],
      ["replies", 4],
    ] as const) {
      expect(await (await app.request(`${route}?filter=${filter}`)).json()).toMatchObject({
        entries: [entries[index]],
        total: 1,
      });
    }
    expect(await (await app.request(`${route}?filter=errors&limit=1`)).json()).toMatchObject({
      entries: [entries[2]],
      total: 2,
      hasMore: true,
    });
    expect(await (await app.request(`${route}?filter=error&offset=1&limit=1`)).json()).toMatchObject({
      entries: [entries[3]],
      total: 2,
      hasMore: false,
    });
    expect((await app.request(route.replace("/c/", "/another/"))).status).toBe(404);
    principal = { companionId: "another" } as CompanionTokenPrincipal;
    expect((await app.request(route)).status).toBe(403);
    principal = null;
    const pending = app.request(route);
    live = false;
    expect((await pending).status).toBe(403);
  } finally {
    await dispatcher.close();
  }
});
