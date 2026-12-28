import { type BigIntStats, constants, lstatSync, realpathSync } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { setImmediate } from "node:timers/promises";
import type { Spec, SpecSearchHit } from "@ramulus/core";
import { CommandError } from "../command-error.ts";

export const MAX_SCAN_DEPTH = 5;
export const MAX_SCAN_FILES = 200;
export const SKIP_DIRS = new Set([".git", "node_modules", ".next", "dist", "build", "target"]);
export const MD_EXT_RE = /\.(?:md|markdown|mdx)$/i;

const CHUNK_BYTES = 64 * 1024;
const SNIPPET_LENGTH = 200;
const SLICE_BYTES = 1024 * 1024;
const CACHE_BYTES = 8 * 1024 * 1024;
const CACHE_FILES = 512;
type Candidate = { path: string; relPath: string };
type ResultFile = { path: string; version: string; spec: Spec };
type CachedText = { version: string; text: string; bytes: number };

export interface SearchAccess {
  key: string;
  refresh: () => Promise<void>;
  visible: (spec: Spec) => boolean;
}

async function* markdown(root: string, signal?: AbortSignal): AsyncGenerator<Candidate> {
  signal?.throwIfAborted();
  const st = await lstat(root).catch(() => null);
  if (st?.isFile()) {
    yield { relPath: basename(root), path: root };
    return;
  }
  if (!st?.isDirectory()) return;
  let count = 0;
  async function* walk(dir: string, prefix: string, depth: number): AsyncGenerator<Candidate> {
    signal?.throwIfAborted();
    if (depth > MAX_SCAN_DEPTH || count >= MAX_SCAN_FILES) return;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      signal?.throwIfAborted();
      if (count >= MAX_SCAN_FILES) return;
      if (entry.name.startsWith(".") || SKIP_DIRS.has(entry.name)) continue;
      const path = join(dir, entry.name);
      const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) yield* walk(path, relPath, depth + 1);
      else if (entry.isFile() && MD_EXT_RE.test(entry.name)) {
        count++;
        yield { path, relPath };
      }
    }
  }
  yield* walk(root, "", 0);
}

function signature(st: BigIntStats) {
  return [st.dev, st.ino, st.size, st.ctimeNs, st.mtimeNs].join(":");
}

async function checkedStat(path: string) {
  const st = await lstat(path, { bigint: true }).catch(() => null);
  if (!st?.isFile()) return null;
  // Do not resume a directory read through a newly substituted symlink.
  if ((await realpath(path).catch(() => null)) !== path) return null;
  return st;
}

// Keep the final grant check and delivery in one turn. Only check metadata
// for files with hits (at most the 100-result cap), never scan or read here.
function matchIsCurrent({ path, version }: ResultFile) {
  try {
    const st = lstatSync(path, { bigint: true });
    return st.isFile() && signature(st) === version && realpathSync.native(path) === path;
  } catch {
    return false;
  }
}

class Changed extends Error {}

// Only lines crossing a read boundary need a streaming matcher. Share the KMP
// prefix table across those lines, even for a query longer than a read.
function createLineMatcher(needle: string) {
  const needsSigma = /[σς]/.test(needle);
  const borders = [0];
  function extend(length: number, unit: number) {
    while (length && needle.charCodeAt(length) !== unit) length = borders[length - 1] ?? 0;
    return needle.charCodeAt(length) === unit ? length + 1 : 0;
  }

  function advance(matched: number, text: string) {
    if (matched === needle.length || text.includes(needle)) return needle.length;
    // After a local miss only the suffix can start a match in the next read.
    const from = matched ? 0 : Math.max(0, text.length - needle.length + 1);
    for (let i = from; i < text.length; i++) {
      const unit = text.charCodeAt(i);
      matched = extend(matched, unit);
      if (matched === needle.length) break;
      // Build only as much of the table as the input has actually matched.
      if (matched > borders.length) borders.push(extend(borders[matched - 2] ?? 0, unit));
    }
    return matched;
  }

  return function startLine() {
    let prefix = "";
    let ready = false;
    let emitted = false;
    let matched = 0;
    let matchedIfCased = 0;
    let precededByCased = false;
    return (part: string, end: boolean) => {
      if (emitted) return;
      if (!ready) {
        // Keep whitespace inside the prefix until later text or EOL decides
        // whether trim() would remove it, even across a run of blank reads.
        const head = (prefix + part).trimStart();
        prefix = head.slice(0, SNIPPET_LENGTH);
        ready = head.trimEnd().length >= SNIPPET_LENGTH;
      }
      if (!needsSigma) {
        if (matched < needle.length) matched = advance(matched, part.toLowerCase());
      } else {
        // Final Sigma is the context-sensitive default lowercase mapping.
        // Carry both possibilities through arbitrarily many case-ignorables.
        const first = /\P{Case_Ignorable}/u.exec(part)?.[0];
        if (first) {
          if (/\p{Cased}/u.test(first)) matched = matchedIfCased;
          else matchedIfCased = matched;
        }
        const source = precededByCased ? `A${part}` : part;
        const offset = precededByCased ? 1 : 0;
        // Appending Σ supplies a cased successor. Its own lowercase form
        // also tells us the left context for the next read.
        const followed = `${source}Σ`.toLowerCase();
        precededByCased = followed.endsWith("ς");
        matched = advance(matched, source.toLowerCase().slice(offset));
        matchedIfCased = advance(matchedIfCased, followed.slice(offset, -1));
      }
      if (matched !== needle.length) return;
      if (!end && (!ready || (needsSigma && matchedIfCased !== needle.length))) return;
      emitted = true;
      return ready ? prefix : prefix.trimEnd();
    };
  };
}

/** Host-local scoped text cache. Search order, line numbers and the array
 * response stay stable across internal slices. No unrequested file prefetch. */
export class SpecTextSearch {
  private readonly cache = new Map<string, CachedText>();
  private bytes = 0;

  private discard(key: string) {
    const prior = this.cache.get(key);
    if (prior) this.bytes -= prior.bytes;
    this.cache.delete(key);
  }

  private remember(key: string, entry: CachedText) {
    this.discard(key);
    this.cache.set(key, entry);
    this.bytes += entry.bytes;
    while (this.cache.size > CACHE_FILES || this.bytes > CACHE_BYTES) {
      const first = this.cache.keys().next().value;
      if (first === undefined) break;
      this.discard(first);
    }
  }

  async search(
    specs: Spec[],
    needle: string,
    limit: number,
    visible: (spec: Spec) => boolean,
    signal?: AbortSignal,
    access?: SearchAccess,
  ) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await this.scan(specs, needle, limit, visible, signal, access).catch((error: unknown) => {
        if (error instanceof Changed) return null;
        throw error;
      });
      signal?.throwIfAborted();
      await access?.refresh();
      signal?.throwIfAborted();
      if (!result) continue;
      const { hits, matches } = result;
      if ([...new Set(matches.map((m) => m.spec))].some((spec) => !visible(spec)))
        throw new CommandError("forbidden", "Spec access changed");
      // A file may have changed during refresh. Rescan in order to refill the limit.
      if (matches.every(matchIsCurrent)) return hits;
    }
    throw new CommandError("conflict", "Spec changed during search. Retry the search.");
  }

  private async scan(
    specs: Spec[],
    needle: string,
    limit: number,
    visible: (spec: Spec) => boolean,
    signal?: AbortSignal,
    access?: SearchAccess,
  ) {
    const hits: SpecSearchHit[] = [];
    const matches: ResultFile[] = [];
    const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
    const startLine = createLineMatcher(needle);
    let bytes = 0,
      files = 0;
    // The shared budget covers all Specs, including warm text. Continue in
    // place after yielding so older clients never receive a partial miss.
    const checkpoint = async () => {
      signal?.throwIfAborted();
      if (bytes < SLICE_BYTES && files < 32) return false;
      bytes = files = 0;
      await setImmediate(undefined, { signal });
      await access?.refresh();
      signal?.throwIfAborted();
      return true;
    };
    for (const spec of specs) {
      if (hits.length >= limit) break;
      signal?.throwIfAborted();
      if (!visible(spec)) continue;
      const root = resolve(spec.rootPath);
      // Allow platform aliases in the root's ancestors (e.g. macOS /tmp).
      const parent = await realpath(join(root, "..")).catch(() => null);
      if (!parent) continue;
      for await (const { path, relPath } of markdown(join(parent, basename(root)), signal)) {
        await checkpoint();
        if (!visible(spec)) break;
        files++;
        const st = await checkedStat(path);
        if (!st) continue;
        const version = signature(st);
        const reliable =
          st.ino > 0n &&
          st.ctimeNs > 0n &&
          st.mtimeNs > 0n &&
          (st.ctimeNs % 1_000_000_000n !== 0n || st.mtimeNs % 1_000_000_000n !== 0n);
        const key =
          access && reliable && st.size <= BigInt(CHUNK_BYTES)
            ? JSON.stringify([access.key, spec.id, spec.scope, spec.workspaceId, spec.projectId, spec.repoKey, path])
            : null;
        const prior = key ? this.cache.get(key) : undefined;
        const before = hits.length;
        let lineNo = 1;
        let partial: ReturnType<typeof startLine> | undefined;
        const line = (value: string, end = true) => {
          if (!end) partial ??= startLine();
          let snippet: string | undefined;
          if (partial) snippet = partial(value, end);
          else if (value.toLowerCase().includes(needle)) snippet = value.trim().slice(0, SNIPPET_LENGTH);
          if (snippet !== undefined)
            hits.push({
              specId: spec.id,
              specTitle: spec.title,
              scope: spec.scope,
              relPath,
              line: lineNo,
              snippet,
            });
          if (end) {
            lineNo++;
            partial = undefined;
          }
        };
        signal?.throwIfAborted();
        if (key && prior?.version === version) {
          this.remember(key, prior);
          bytes += Number(st.size);
          for (const value of prior.text.split(/\r?\n/)) {
            line(value);
            if (hits.length >= limit) break;
          }
        } else {
          if (key) this.discard(key);
          const handle = await open(
            path,
            constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
          ).catch(() => null);
          if (!handle) continue;
          try {
            const opened = await handle.stat({ bigint: true });
            if (!opened.isFile() || signature(opened) !== version) throw new Changed();
            const decoder = new StringDecoder("utf8");
            let pendingCR = "";
            let text = "";
            let remaining = Number(st.size);
            while (remaining > 0 && hits.length < limit) {
              if ((await checkpoint()) && !visible(spec)) throw new CommandError("forbidden", "Spec access changed");
              const { bytesRead } = await handle.read(
                buffer,
                0,
                Math.min(remaining, buffer.length, SLICE_BYTES - bytes),
                null,
              );
              signal?.throwIfAborted();
              if (!bytesRead) throw new Changed();
              bytes += bytesRead;
              remaining -= bytesRead;
              const chunk = decoder.write(buffer.subarray(0, bytesRead)) + (remaining === 0 ? decoder.end() : "");
              if (key) text += chunk;
              const data = pendingCR + chunk;
              pendingCR = remaining && data.endsWith("\r") ? "\r" : "";
              const pieces = (pendingCR ? data.slice(0, -1) : data).split(/\r?\n/);
              const tail = pieces.pop() ?? "";
              for (const piece of pieces) {
                line(piece);
                if (hits.length >= limit) break;
              }
              if (hits.length < limit && (tail || !remaining)) line(tail, !remaining);
            }
            if (signature(await handle.stat({ bigint: true })) !== version) throw new Changed();
            if (key && !remaining) this.remember(key, { text, version, bytes: text.length * 2 });
          } catch (error) {
            signal?.throwIfAborted();
            if (error instanceof Changed || error instanceof CommandError) throw error;
            hits.length = before; // Preserve the prior skip-unreadable-file semantics.
          } finally {
            await handle.close();
          }
        }
        if (before < hits.length) matches.push({ spec, path, version });
        if (hits.length >= limit) break;
      }
    }
    return { hits, matches };
  }
}
