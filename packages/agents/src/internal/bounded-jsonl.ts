// Bounded, streaming JSONL reader for native Agent transcripts (Claude, Codex, Pi, Engine).
// Never buffers unbounded files into memory: uses fixed 64 KiB chunk reads, enforces a strict
// per-line byte ceiling with skip-until-newline recovery, preserves UTF-8 multi-byte sequences
// split across chunk boundaries, and tracks exact byte offsets for incremental append resumes.
import { open, stat } from "node:fs/promises";

/** Fixed I/O read chunk size (64 KiB). */
export const CHUNK_SIZE = 64 * 1024;

/** Maximum byte length of a single JSONL line before entering skip-until-newline mode (256 KiB). */
export const MAX_LINE_BYTES = 256 * 1024;

export const DEFAULT_HEAD_BYTES = 64 * 1024;
export const DEFAULT_TAIL_BYTES = 64 * 1024;
export const DEFAULT_MAX_FULL_SCAN_BYTES = 8 * 1024 * 1024;

export interface ReadJsonlHeadOptions {
  maxLineBytes?: number;
  signal?: AbortSignal;
}

export interface ReadJsonlHeadResult {
  lines: string[];
  bytesRead: number;
  fileSize: number;
  eof: boolean;
}

export interface ReadJsonlTailOptions {
  maxLineBytes?: number;
  signal?: AbortSignal;
}

export interface ReadJsonlTailResult {
  lines: string[];
  fileSize: number;
}

export interface StreamJsonlOptions {
  startOffset?: number;
  maxBytesToScan?: number;
  maxLineBytes?: number;
  signal?: AbortSignal;
}

export interface StreamJsonlResult {
  nextOffset: number;
  fileSize: number;
  eof: boolean;
  truncated: boolean;
  skippedOversizedLines: number;
}

export interface ReadBoundedJsonlTurnsOptions {
  maxFullScanBytes?: number;
  headBytes?: number;
  tailBytes?: number;
  maxLineBytes?: number;
  signal?: AbortSignal;
}

export interface ReadBoundedJsonlTurnsResult<T> {
  turns: T[];
  fileSize: number;
  truncatedLargeFile: boolean;
  skippedOversizedLines: number;
}

const LF = 0x0a;
const CR = 0x0d;

function decodeLineParts(parts: Buffer[], totalBytes: number): string {
  const first = parts[0];
  const combined = parts.length === 1 && first ? first : Buffer.concat(parts, totalBytes);
  let end = combined.length;
  if (end > 0 && combined[end - 1] === CR) end -= 1;
  return end > 0 ? combined.toString("utf8", 0, end) : "";
}

function decodeLineSlice(view: Buffer, start: number, end: number): string {
  let effectiveEnd = end;
  if (effectiveEnd > start && view[effectiveEnd - 1] === CR) effectiveEnd -= 1;
  return effectiveEnd > start ? view.toString("utf8", start, effectiveEnd) : "";
}

/**
 * Stream complete JSONL lines from `startOffset` using fixed 64 KiB Buffer reads.
 *
 * - Lines exceeding `maxLineBytes` (default 256 KiB) are skipped in O(64 KiB) memory without
 *   allocating large strings; `skippedOversizedLines` counts each skipped line.
 * - Multi-byte UTF-8 characters split across chunk boundaries are decoded cleanly because line
 *   framing operates on raw `0x0a` bytes before UTF-8 decoding.
 * - Returning `false` from `onLine` stops scanning cleanly and bookmarks `nextOffset` at the end
 *   of the just-delivered line.
 */
export async function streamJsonlLines(
  filePath: string,
  opts: StreamJsonlOptions,
  onLine: (line: string, lineStartOffset: number, lineEndOffset: number) => void | boolean,
): Promise<StreamJsonlResult> {
  const startOffset = Math.max(0, Math.trunc(opts.startOffset ?? 0));
  const maxLineBytes = Math.max(1, Math.trunc(opts.maxLineBytes ?? MAX_LINE_BYTES));
  const rawScanBudget = opts.maxBytesToScan;
  const maxBytesToScan =
    rawScanBudget !== undefined && Number.isFinite(rawScanBudget)
      ? Math.max(0, Math.trunc(rawScanBudget))
      : Number.POSITIVE_INFINITY;

  const fh = await open(filePath, "r");
  try {
    const info = await fh.stat();
    const fileSize = info.size;
    if (fileSize <= 0 || startOffset >= fileSize) {
      return { nextOffset: fileSize, fileSize, eof: true, truncated: false, skippedOversizedLines: 0 };
    }
    if (maxBytesToScan === 0) {
      return { nextOffset: startOffset, fileSize, eof: false, truncated: true, skippedOversizedLines: 0 };
    }

    const chunkBuf = Buffer.allocUnsafe(Math.min(CHUNK_SIZE, Math.min(fileSize - startOffset, maxBytesToScan)));
    let filePos = startOffset;
    let bytesScanned = 0;
    let lineStartOffset = startOffset;
    let lastCommittedOffset = startOffset;
    let lineParts: Buffer[] = [];
    let lineBytes = 0;
    let skippingLine = false;
    let skippedOversizedLines = 0;
    let stoppedEarly = false;
    let aborted = false;

    while (filePos < fileSize && bytesScanned < maxBytesToScan) {
      if (opts.signal?.aborted) {
        aborted = true;
        break;
      }
      const remainingFile = fileSize - filePos;
      const remainingBudget = maxBytesToScan - bytesScanned;
      const toRead = Math.min(chunkBuf.length, remainingFile, remainingBudget);
      const { bytesRead } = await fh.read(chunkBuf, 0, toRead, filePos);
      if (bytesRead <= 0) break;

      const chunkStartOffset = filePos;
      filePos += bytesRead;
      bytesScanned += bytesRead;

      const view = chunkBuf.subarray(0, bytesRead);
      let pos = 0;

      while (pos < bytesRead) {
        const nlIdx = view.indexOf(LF, pos);
        if (nlIdx >= 0) {
          const lineEndOffset = chunkStartOffset + nlIdx + 1;
          const segLen = nlIdx - pos;

          if (skippingLine) {
            skippingLine = false;
            lineParts = [];
            lineBytes = 0;
            lastCommittedOffset = lineEndOffset;
            lineStartOffset = lineEndOffset;
            pos = nlIdx + 1;
            continue;
          }

          if (lineBytes + segLen > maxLineBytes) {
            skippedOversizedLines += 1;
            lineParts = [];
            lineBytes = 0;
            lastCommittedOffset = lineEndOffset;
            lineStartOffset = lineEndOffset;
            pos = nlIdx + 1;
            continue;
          }

          let lineStr: string;
          if (lineParts.length === 0) {
            lineStr = decodeLineSlice(view, pos, nlIdx);
          } else {
            if (segLen > 0) lineParts.push(view.subarray(pos, nlIdx));
            lineStr = decodeLineParts(lineParts, lineBytes + segLen);
            lineParts = [];
          }
          lineBytes = 0;
          lastCommittedOffset = lineEndOffset;
          const emittedStart = lineStartOffset;
          lineStartOffset = lineEndOffset;
          pos = nlIdx + 1;

          if (lineStr.length > 0) {
            const keepGoing = onLine(lineStr, emittedStart, lineEndOffset);
            if (keepGoing === false) {
              stoppedEarly = true;
              break;
            }
          }
        } else {
          const segLen = bytesRead - pos;
          if (!skippingLine) {
            if (lineBytes + segLen > maxLineBytes) {
              skippingLine = true;
              skippedOversizedLines += 1;
              lineParts = [];
              lineBytes = 0;
            } else if (segLen > 0) {
              // Copy out of the reused chunk buffer before the next fh.read() overwrites it.
              lineParts.push(Buffer.from(view.subarray(pos, bytesRead)));
              lineBytes += segLen;
            }
          }
          pos = bytesRead;
        }
      }

      if (stoppedEarly) break;
    }

    if (stoppedEarly) {
      const eof = lastCommittedOffset >= fileSize;
      return {
        nextOffset: lastCommittedOffset,
        fileSize,
        eof,
        truncated: !eof,
        skippedOversizedLines,
      };
    }

    if (aborted) {
      return {
        nextOffset: lastCommittedOffset,
        fileSize,
        eof: false,
        truncated: true,
        skippedOversizedLines,
      };
    }

    if (filePos >= fileSize) {
      if (!skippingLine && lineBytes > 0) {
        const lineStr = decodeLineParts(lineParts, lineBytes);
        if (lineStr.length > 0) {
          onLine(lineStr, lineStartOffset, filePos);
        }
      }
      return {
        nextOffset: filePos,
        fileSize,
        eof: true,
        truncated: false,
        skippedOversizedLines,
      };
    }

    // Stopped because maxBytesToScan was reached before EOF.
    // If we made zero line progress solely because we are already inside a skipped oversized line,
    // advance nextOffset to filePos so callers don't loop indefinitely over the same giant blob.
    const nextOffset = skippingLine && lastCommittedOffset === startOffset ? filePos : lastCommittedOffset;
    return {
      nextOffset,
      fileSize,
      eof: false,
      truncated: true,
      skippedOversizedLines,
    };
  } finally {
    await fh.close().catch(() => {});
  }
}

/**
 * Read complete lines from the beginning of a JSONL file within a strict byte budget (`maxBytes`).
 * Never emits a partial line cut off at `maxBytes` unless `eof === true`.
 */
export async function readJsonlHead(
  filePath: string,
  maxBytes = DEFAULT_HEAD_BYTES,
  opts: ReadJsonlHeadOptions = {},
): Promise<ReadJsonlHeadResult> {
  const budget = Math.max(0, Math.trunc(maxBytes));
  const maxLineBytes = Math.max(1, Math.trunc(opts.maxLineBytes ?? MAX_LINE_BYTES));

  const fh = await open(filePath, "r");
  try {
    const info = await fh.stat();
    const fileSize = info.size;
    if (fileSize <= 0 || budget === 0) {
      return { lines: [], bytesRead: 0, fileSize, eof: fileSize <= 0 };
    }

    const toScan = Math.min(fileSize, budget);
    const chunkBuf = Buffer.allocUnsafe(Math.min(CHUNK_SIZE, toScan));
    const lines: string[] = [];
    let filePos = 0;
    let lineParts: Buffer[] = [];
    let lineBytes = 0;
    let skippingLine = false;

    while (filePos < toScan) {
      if (opts.signal?.aborted) break;
      const toRead = Math.min(chunkBuf.length, toScan - filePos);
      const { bytesRead } = await fh.read(chunkBuf, 0, toRead, filePos);
      if (bytesRead <= 0) break;
      filePos += bytesRead;

      const view = chunkBuf.subarray(0, bytesRead);
      let pos = 0;

      while (pos < bytesRead) {
        const nlIdx = view.indexOf(LF, pos);
        if (nlIdx >= 0) {
          const segLen = nlIdx - pos;
          if (skippingLine) {
            skippingLine = false;
            lineParts = [];
            lineBytes = 0;
            pos = nlIdx + 1;
            continue;
          }
          if (lineBytes + segLen > maxLineBytes) {
            lineParts = [];
            lineBytes = 0;
            pos = nlIdx + 1;
            continue;
          }
          let lineStr: string;
          if (lineParts.length === 0) {
            lineStr = decodeLineSlice(view, pos, nlIdx);
          } else {
            if (segLen > 0) lineParts.push(view.subarray(pos, nlIdx));
            lineStr = decodeLineParts(lineParts, lineBytes + segLen);
            lineParts = [];
          }
          lineBytes = 0;
          pos = nlIdx + 1;
          if (lineStr.length > 0) lines.push(lineStr);
        } else {
          const segLen = bytesRead - pos;
          if (!skippingLine) {
            if (lineBytes + segLen > maxLineBytes) {
              skippingLine = true;
              lineParts = [];
              lineBytes = 0;
            } else if (segLen > 0) {
              lineParts.push(Buffer.from(view.subarray(pos, bytesRead)));
              lineBytes += segLen;
            }
          }
          pos = bytesRead;
        }
      }
    }

    const eof = filePos >= fileSize;
    if (eof && !skippingLine && lineBytes > 0) {
      const trailing = decodeLineParts(lineParts, lineBytes);
      if (trailing.length > 0) lines.push(trailing);
    }

    return { lines, bytesRead: filePos, fileSize, eof };
  } finally {
    await fh.close().catch(() => {});
  }
}

/**
 * Read complete lines from the trailing `maxBytes` window of a JSONL file.
 * When `fileSize > maxBytes`, discards bytes up to and including the first `\n` so neither a
 * partial JSON record nor a split multi-byte UTF-8 sequence is ever decoded.
 */
export async function readJsonlTail(
  filePath: string,
  maxBytes = DEFAULT_TAIL_BYTES,
  opts: ReadJsonlTailOptions = {},
): Promise<ReadJsonlTailResult> {
  const budget = Math.max(0, Math.trunc(maxBytes));
  const maxLineBytes = Math.max(1, Math.trunc(opts.maxLineBytes ?? MAX_LINE_BYTES));

  const fh = await open(filePath, "r");
  try {
    const info = await fh.stat();
    const fileSize = info.size;
    if (fileSize <= 0 || budget === 0) {
      return { lines: [], fileSize };
    }

    const startOffset = Math.max(0, fileSize - budget);
    const totalToRead = fileSize - startOffset;
    const chunkBuf = Buffer.allocUnsafe(Math.min(CHUNK_SIZE, totalToRead));
    const lines: string[] = [];

    let filePos = startOffset;
    let discardUntilFirstNewline = startOffset > 0;
    let lineParts: Buffer[] = [];
    let lineBytes = 0;
    let skippingLine = false;

    while (filePos < fileSize) {
      if (opts.signal?.aborted) break;
      const toRead = Math.min(chunkBuf.length, fileSize - filePos);
      const { bytesRead } = await fh.read(chunkBuf, 0, toRead, filePos);
      if (bytesRead <= 0) break;
      filePos += bytesRead;

      const view = chunkBuf.subarray(0, bytesRead);
      let pos = 0;

      if (discardUntilFirstNewline) {
        const firstNl = view.indexOf(LF, 0);
        if (firstNl < 0) continue;
        discardUntilFirstNewline = false;
        pos = firstNl + 1;
      }

      while (pos < bytesRead) {
        const nlIdx = view.indexOf(LF, pos);
        if (nlIdx >= 0) {
          const segLen = nlIdx - pos;
          if (skippingLine) {
            skippingLine = false;
            lineParts = [];
            lineBytes = 0;
            pos = nlIdx + 1;
            continue;
          }
          if (lineBytes + segLen > maxLineBytes) {
            lineParts = [];
            lineBytes = 0;
            pos = nlIdx + 1;
            continue;
          }
          let lineStr: string;
          if (lineParts.length === 0) {
            lineStr = decodeLineSlice(view, pos, nlIdx);
          } else {
            if (segLen > 0) lineParts.push(view.subarray(pos, nlIdx));
            lineStr = decodeLineParts(lineParts, lineBytes + segLen);
            lineParts = [];
          }
          lineBytes = 0;
          pos = nlIdx + 1;
          if (lineStr.length > 0) lines.push(lineStr);
        } else {
          const segLen = bytesRead - pos;
          if (!skippingLine) {
            if (lineBytes + segLen > maxLineBytes) {
              skippingLine = true;
              lineParts = [];
              lineBytes = 0;
            } else if (segLen > 0) {
              lineParts.push(Buffer.from(view.subarray(pos, bytesRead)));
              lineBytes += segLen;
            }
          }
          pos = bytesRead;
        }
      }
    }

    if (!discardUntilFirstNewline && !skippingLine && lineBytes > 0) {
      const trailing = decodeLineParts(lineParts, lineBytes);
      if (trailing.length > 0) lines.push(trailing);
    }

    return { lines, fileSize };
  } finally {
    await fh.close().catch(() => {});
  }
}

/**
 * Bounded turn-extraction helper:
 * - For files `<= maxFullScanBytes` (default 8 MiB), streams every line in 64 KiB chunks.
 * - For oversized files `> maxFullScanBytes` (e.g. 785 MiB Codex rollouts), reads a bounded head
 *   window (for session metadata) plus a bounded tail window (for recent turns) and marks
 *   `truncatedLargeFile: true`.
 */
export async function readBoundedJsonlTurns<T>(
  filePath: string,
  opts: ReadBoundedJsonlTurnsOptions,
  collector: {
    onLine: (line: string, phase: "full" | "head" | "tail") => void;
    getTurns: () => T[];
  },
): Promise<ReadBoundedJsonlTurnsResult<T>> {
  const maxFullScanBytes = opts.maxFullScanBytes ?? DEFAULT_MAX_FULL_SCAN_BYTES;
  const headBytes = opts.headBytes ?? DEFAULT_HEAD_BYTES;
  const tailBytes = opts.tailBytes ?? 2 * 1024 * 1024;
  const maxLineBytes = opts.maxLineBytes ?? MAX_LINE_BYTES;

  const info = await stat(filePath);
  const fileSize = info.size;

  if (fileSize <= maxFullScanBytes) {
    const streamed = await streamJsonlLines(
      filePath,
      {
        startOffset: 0,
        maxLineBytes,
        ...(opts.signal ? { signal: opts.signal } : {}),
      },
      (line) => {
        collector.onLine(line, "full");
      },
    );
    return {
      turns: collector.getTurns(),
      fileSize: streamed.fileSize,
      truncatedLargeFile: false,
      skippedOversizedLines: streamed.skippedOversizedLines,
    };
  }

  const head = await readJsonlHead(filePath, headBytes, {
    maxLineBytes,
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  for (const line of head.lines) {
    collector.onLine(line, "head");
  }

  const tail = await readJsonlTail(filePath, tailBytes, {
    maxLineBytes,
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  for (const line of tail.lines) {
    collector.onLine(line, "tail");
  }

  return {
    turns: collector.getTurns(),
    fileSize,
    truncatedLargeFile: true,
    skippedOversizedLines: 0,
  };
}
