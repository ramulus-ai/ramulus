import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CHUNK_SIZE,
  MAX_LINE_BYTES,
  readBoundedJsonlTurns,
  readJsonlHead,
  readJsonlTail,
  streamJsonlLines,
} from "./bounded-jsonl.ts";
import { parseLine } from "./json.ts";

const tempDirs: string[] = [];

async function makeTempFile(name: string, content: string | Buffer): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ramulus-bounded-jsonl-"));
  tempDirs.push(dir);
  const filePath = join(dir, name);
  await writeFile(filePath, content);
  return filePath;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("bounded-jsonl", () => {
  it("preserves multi-byte CJK and 4-byte emoji split across 64 KiB chunk boundaries", async () => {
    // Construct a single line whose UTF-8 multi-byte characters straddle exact 64 KiB boundaries.
    const prefixObj = '{"text":"';
    const prefixBytes = Buffer.byteLength(prefixObj, "utf8");
    // Place '中' (3 bytes: E4 B8 AD) so byte 0 is at CHUNK_SIZE - 1 and bytes 1..2 are at CHUNK_SIZE..CHUNK_SIZE+1.
    const pad1 = "a".repeat(CHUNK_SIZE - 1 - prefixBytes);
    // Place '🚀' (4 bytes: F0 9F 9A 80) so it straddles 2 * CHUNK_SIZE (2 bytes before, 2 bytes after).
    const firstPart = `${prefixObj}${pad1}中文测试边界`;
    const firstPartBytes = Buffer.byteLength(firstPart, "utf8");
    const pad2 = "b".repeat(2 * CHUNK_SIZE - 2 - firstPartBytes);
    const spanningLine = `${firstPart}${pad2}🚀日本語テスト"}`;
    const tailLine = '{"text":"尾行完好"}';
    const content = `${spanningLine}\n${tailLine}\n`;

    const filePath = await makeTempFile("utf8-boundary.jsonl", content);
    const seen: Array<{ line: string; start: number; end: number }> = [];
    const res = await streamJsonlLines(filePath, {}, (line, start, end) => {
      seen.push({ line, start, end });
    });

    expect(res).toEqual({
      nextOffset: Buffer.byteLength(content, "utf8"),
      fileSize: Buffer.byteLength(content, "utf8"),
      eof: true,
      truncated: false,
      skippedOversizedLines: 0,
    });
    expect(seen).toHaveLength(2);
    const first = seen[0];
    const second = seen[1];
    expect(first?.start).toBe(0);
    expect(first?.end).toBe(Buffer.byteLength(`${spanningLine}\n`, "utf8"));
    expect(JSON.parse(first?.line ?? "")).toEqual({ text: `${pad1}中文测试边界${pad2}🚀日本語テスト` });
    expect(first?.line).not.toContain("\uFFFD");
    expect(JSON.parse(second?.line ?? "")).toEqual({ text: "尾行完好" });

    // Also verify readJsonlHead and readJsonlTail handle multi-byte UTF-8 cleanly.
    const head = await readJsonlHead(filePath, 2 * CHUNK_SIZE + 1024);
    expect(head.lines).toHaveLength(2);
    expect(head.eof).toBe(true);
    expect(JSON.parse(head.lines[0] ?? "")).toEqual({ text: `${pad1}中文测试边界${pad2}🚀日本語テスト` });

    // Cut tail right inside the 4-byte emoji / CJK area; readJsonlTail must discard the partial first line cleanly.
    const tail = await readJsonlTail(filePath, 50);
    expect(tail.lines).toEqual([tailLine]);
    expect(tail.lines[0]).not.toContain("\uFFFD");
  });

  it("skips oversized (>256 KiB) lines without OOM and preserves surrounding lines and byte offsets", async () => {
    const line1 = JSON.stringify({ id: 1, msg: "before" });
    const hugePayload = "X".repeat(MAX_LINE_BYTES + 128 * 1024); // ~384 KiB single line
    const oversizedLine = JSON.stringify({ id: 2, blob: hugePayload });
    const line3 = JSON.stringify({ id: 3, msg: "after-first-giant" });
    const oversizedLine2 = `{"id":4,"blob":"${"Y".repeat(MAX_LINE_BYTES + 64 * 1024)}"}`;
    const line5 = JSON.stringify({ id: 5, msg: "final" });

    const content = `${line1}\n${oversizedLine}\n${line3}\n${oversizedLine2}\n${line5}\n`;
    const filePath = await makeTempFile("oversized.jsonl", content);

    const parsed: Array<{ id: number; start: number; end: number }> = [];
    const res = await streamJsonlLines(filePath, {}, (line, start, end) => {
      const obj = JSON.parse(line) as { id: number };
      parsed.push({ id: obj.id, start, end });
    });

    expect(res.eof).toBe(true);
    expect(res.truncated).toBe(false);
    expect(res.skippedOversizedLines).toBe(2);
    expect(res.nextOffset).toBe(Buffer.byteLength(content, "utf8"));
    expect(parsed.map((p) => p.id)).toEqual([1, 3, 5]);

    // Verify exact byte offsets after skipping oversized line 2.
    const expectedLine3Start = Buffer.byteLength(`${line1}\n${oversizedLine}\n`, "utf8");
    expect(parsed[1]?.start).toBe(expectedLine3Start);
    expect(parsed[1]?.end).toBe(expectedLine3Start + Buffer.byteLength(`${line3}\n`, "utf8"));
  });

  it("tolerates malformed JSON lines and CRLF line endings split across chunk boundaries", async () => {
    // Force a CRLF where '\r' is the last byte of chunk 1 and '\n' is byte 0 of chunk 2.
    const line1Payload = "z".repeat(CHUNK_SIZE - 10);
    const line1 = `{"ok":"${line1Payload}"}`;
    expect(Buffer.byteLength(`${line1}\r`, "utf8")).toBe(CHUNK_SIZE);

    const content = `${line1}\r\n{corrupted json without closing brace\r\nnot-json-at-all\n{"ok":"recovered"}\r\n`;
    const filePath = await makeTempFile("malformed-crlf.jsonl", content);

    const rawLines: string[] = [];
    const validObjects: Array<Record<string, unknown>> = [];
    const res = await streamJsonlLines(filePath, {}, (line) => {
      rawLines.push(line);
      const parsed = parseLine(line);
      if (parsed) validObjects.push(parsed);
    });

    expect(res.eof).toBe(true);
    expect(rawLines).toHaveLength(4);
    expect(rawLines[0]?.endsWith("\r")).toBe(false);
    expect(validObjects).toEqual([{ ok: line1Payload }, { ok: "recovered" }]);
  });

  it("supports incremental startOffset resume when new JSONL lines are appended", async () => {
    const firstBatch = `${JSON.stringify({ n: 1 })}\n${JSON.stringify({ n: 2 })}\n`;
    const filePath = await makeTempFile("incremental.jsonl", firstBatch);

    const seen1: number[] = [];
    const pass1 = await streamJsonlLines(filePath, { startOffset: 0 }, (line) => {
      seen1.push((JSON.parse(line) as { n: number }).n);
    });
    expect(seen1).toEqual([1, 2]);
    expect(pass1.eof).toBe(true);
    expect(pass1.nextOffset).toBe(Buffer.byteLength(firstBatch, "utf8"));

    // No new data yet: resuming at nextOffset emits nothing.
    const seenEmpty: number[] = [];
    const passEmpty = await streamJsonlLines(filePath, { startOffset: pass1.nextOffset }, (line) => {
      seenEmpty.push((JSON.parse(line) as { n: number }).n);
    });
    expect(seenEmpty).toEqual([]);
    expect(passEmpty.eof).toBe(true);
    expect(passEmpty.nextOffset).toBe(pass1.nextOffset);

    // Append two new lines; resume reads ONLY the new bytes.
    const secondBatch = `${JSON.stringify({ n: 3, text: "增量追加" })}\n${JSON.stringify({ n: 4 })}\n`;
    await appendFile(filePath, secondBatch, "utf8");

    const seen2: Array<{ n: number; start: number }> = [];
    const pass2 = await streamJsonlLines(filePath, { startOffset: pass1.nextOffset }, (line, start) => {
      seen2.push({ n: (JSON.parse(line) as { n: number }).n, start });
    });
    expect(seen2.map((x) => x.n)).toEqual([3, 4]);
    expect(seen2[0]?.start).toBe(pass1.nextOffset);
    expect(pass2.eof).toBe(true);
    expect(pass2.nextOffset).toBe(Buffer.byteLength(firstBatch + secondBatch, "utf8"));
  });

  it("truncates cleanly at maxBytesToScan boundaries and resumes across passes with zero loss", async () => {
    const total = 40;
    const lines = Array.from({ length: total }, (_, i) => JSON.stringify({ idx: i, pad: "p".repeat(120) }));
    const content = `${lines.join("\n")}\n`;
    const filePath = await makeTempFile("budget.jsonl", content);

    const collected: number[] = [];
    let offset = 0;
    let passes = 0;
    let eof = false;

    while (!eof) {
      passes += 1;
      const res = await streamJsonlLines(filePath, { startOffset: offset, maxBytesToScan: 500 }, (line) => {
        collected.push((JSON.parse(line) as { idx: number }).idx);
      });
      if (!res.eof) {
        expect(res.truncated).toBe(true);
        expect(res.nextOffset).toBeGreaterThan(offset);
      }
      offset = res.nextOffset;
      eof = res.eof;
      expect(passes).toBeLessThan(100);
    }

    expect(passes).toBeGreaterThan(5);
    expect(collected).toEqual(Array.from({ length: total }, (_, i) => i));
  });

  it("supports early stop via onLine returning false and AbortSignal cancellation", async () => {
    const content = `${[1, 2, 3, 4, 5].map((n) => JSON.stringify({ n })).join("\n")}\n`;
    const filePath = await makeTempFile("early-stop.jsonl", content);

    const seen: number[] = [];
    const res = await streamJsonlLines(filePath, {}, (line) => {
      const n = (JSON.parse(line) as { n: number }).n;
      seen.push(n);
      if (n === 2) return false;
    });
    expect(seen).toEqual([1, 2]);
    expect(res.truncated).toBe(true);
    expect(res.eof).toBe(false);

    // Resume from bookmarked nextOffset reads remaining lines [3, 4, 5].
    const rest: number[] = [];
    const res2 = await streamJsonlLines(filePath, { startOffset: res.nextOffset }, (line) => {
      rest.push((JSON.parse(line) as { n: number }).n);
    });
    expect(rest).toEqual([3, 4, 5]);
    expect(res2.eof).toBe(true);

    // Pre-aborted signal returns truncated immediately without emitting lines.
    const ac = new AbortController();
    ac.abort();
    const abortedSeen: string[] = [];
    const res3 = await streamJsonlLines(filePath, { signal: ac.signal }, (line) => {
      abortedSeen.push(line);
    });
    expect(abortedSeen).toEqual([]);
    expect(res3.truncated).toBe(true);
    expect(res3.eof).toBe(false);
  });

  it("reads head, tail, and bounded turns cleanly on both small and large files", async () => {
    const records = Array.from({ length: 120 }, (_, i) =>
      JSON.stringify({ idx: i, role: i % 2 === 0 ? "user" : "assistant", text: `turn-${i}-${"x".repeat(80)}` }),
    );
    const content = `${records.join("\n")}\n`;
    const filePath = await makeTempFile("head-tail.jsonl", content);

    const head = await readJsonlHead(filePath, 600);
    expect(head.eof).toBe(false);
    expect(head.bytesRead).toBe(600);
    expect(head.lines.length).toBeGreaterThan(0);
    expect(JSON.parse(head.lines[0] ?? "").idx).toBe(0);

    const tail = await readJsonlTail(filePath, 600);
    expect(tail.lines.length).toBeGreaterThan(0);
    expect(JSON.parse(tail.lines.at(-1) ?? "").idx).toBe(119);

    // Small threshold triggers head+tail truncatedLargeFile mode.
    const phases: string[] = [];
    const turnsCollected: number[] = [];
    const bounded = await readBoundedJsonlTurns(
      filePath,
      { maxFullScanBytes: 2048, headBytes: 512, tailBytes: 1024 },
      {
        onLine: (line, phase) => {
          phases.push(phase);
          if (phase === "tail") {
            turnsCollected.push((JSON.parse(line) as { idx: number }).idx);
          }
        },
        getTurns: () => turnsCollected,
      },
    );
    expect(bounded.truncatedLargeFile).toBe(true);
    expect(phases).toContain("head");
    expect(phases).toContain("tail");
    expect(bounded.turns.at(-1)).toBe(119);
  });
});
