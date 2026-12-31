import {
  extractMemorySummary,
  memoryArchiveEntries,
  memoryArchiveEntryTarget,
  memoryPreferenceSection,
  parseMemoryArchiveEntryTarget,
  parseMemoryFrontmatter,
  scanMemorySecrets,
} from "@ramulus/companion";
import type { CompanionMemoryTopicFile } from "@ramulus/core";
import { useEffect, useMemo, useState } from "react";
import { useHostStore } from "../host.tsx";
import { useTabHidden } from "../shell/context.ts";
import type { useCompanionMemory } from "./use-companion.ts";

interface Document {
  content: string;
  version: string | null;
  lineOffset: number;
}

function documentFor(file: CompanionMemoryTopicFile, text: string, version: string | null): Document {
  const raw = text.replace(/\r\n/g, "\n");
  // Search the note itself, excluding generated topic links and YAML. Preserve
  // physical line numbers so Open file takes the reader to the actual hit.
  const content =
    file.tier === "hot"
      ? (memoryPreferenceSection(raw)?.content ?? raw)
      : file.tier === "warm"
        ? parseMemoryFrontmatter(raw).body
        : raw;
  const start = file.tier === "warm" ? raw.lastIndexOf(content) : raw.indexOf(content);
  return { content, version, lineOffset: raw.slice(0, start).split("\n").length - 1 };
}

export interface MemoryEntry {
  file: CompanionMemoryTopicFile;
  title: string;
  summary: string;
  line?: number;
  target?: string;
  monthCount?: number;
}

function match(entry: MemoryEntry, content: string, query: string, offset = 0): MemoryEntry | null {
  if (!query) return entry;
  const at = content.toLowerCase().indexOf(query);
  if (at < 0) {
    const { file, title, summary } = entry;
    return [title, summary, file.topic, file.relPath].some((s) => s.toLowerCase().includes(query)) ? entry : null;
  }
  const start = Math.max(0, at - 42);
  const end = Math.min(content.length, at + query.length + 72);
  return {
    ...entry,
    line: offset + content.slice(0, at).split("\n").length,
    summary: `${start ? "…" : ""}${content.slice(start, end).trim()}${end < content.length ? "…" : ""}`,
  };
}

function project(file: CompanionMemoryTopicFile, doc: Document | undefined, query: string): MemoryEntry[] {
  const item = { file, title: file.title, summary: file.summary };
  if (file.secretWarning) return query ? [] : [item];
  if (file.tier === "archive" && doc) {
    const entries = memoryArchiveEntries(doc.content);
    if (entries.length) {
      let line = 1;
      let previous = 0;
      return entries.flatMap(({ start, title, body }, index) => {
        line += doc.content.slice(previous, start).split("\n").length - 1;
        previous = start;
        const target = memoryArchiveEntryTarget(file.relPath, index, doc.version ?? "");
        const entry = match(
          {
            file,
            title,
            summary: extractMemorySummary(body),
            line,
            monthCount: entries.length,
            ...(parseMemoryArchiveEntryTarget(target) ? { target } : {}),
          },
          body,
          query,
          line + 2, // The heading, source marker and blank line precede the body.
        );
        return entry ? [entry] : [];
      });
    }
  }
  const entry = match(
    { ...item, ...(file.tier === "warm" ? { target: file.relPath } : {}) },
    doc?.content ?? "",
    query,
    doc?.lineOffset,
  );
  return entry ? [entry] : [];
}

/** No persistent plaintext index. A search and archive browsing share the current
 * overview's reads. The Files API supplies a version without heating every topic. */
export function useMemoryEntries(memory: ReturnType<typeof useCompanionMemory>, archived: boolean, query: string) {
  const host = useHostStore();
  const hidden = useTabHidden();
  const { files, overview } = memory;
  const searching = Boolean(query);
  const scope = hidden || !overview ? "none" : searching ? "all" : archived ? "archive" : "none";
  const [loaded, setLoaded] = useState<{
    files: typeof files;
    scope: string;
    documents: Map<string, Document>;
  } | null>(null);
  const current = loaded?.files === files ? loaded : null;
  const ready = scope === "none" || current?.scope === "all" || current?.scope === scope;

  useEffect(() => {
    if (scope === "none" || !overview) {
      setLoaded(null);
      return;
    }
    if (ready) return;
    const controller = new AbortController();
    const { signal } = controller;
    const documents = new Map(current?.documents);
    const queue = files.filter(
      (file) =>
        !file.secretWarning &&
        file.tier !== "hot" &&
        (scope === "all" || file.tier === "archive") &&
        !documents.has(file.relPath),
    );
    const load = async () => {
      while (!signal.aborted) {
        const file = queue.shift();
        if (!file) return;
        const { relPath } = file;
        try {
          const result = await host.client.companion?.files(overview.companionId, relPath, signal);
          if (signal.aborted) return;
          if (
            result?.kind === "file" &&
            !result.file.truncated &&
            result.file.text !== null &&
            result.file.path === relPath &&
            scanMemorySecrets(result.file.text).ok
          ) {
            documents.set(relPath, documentFor(file, result.file.text, result.file.version));
          }
        } catch {
          // Absent documents are counted below for the active scope only.
        }
      }
    };
    const timer = setTimeout(
      () => {
        void Promise.all(Array.from({ length: Math.min(3, queue.length) }, load)).then(() => {
          if (!signal.aborted) setLoaded({ files, scope, documents });
        });
      },
      searching ? 180 : 0,
    );
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [scope, overview, files, ready, host, current, searching]);

  const entries = useMemo(
    () =>
      files.flatMap((file) => {
        if (!query && (file.tier === "archive") !== archived) return [];
        const doc =
          file.tier === "hot" && overview
            ? documentFor(file, overview.hotContent, null)
            : current?.documents.get(file.relPath);
        return project(file, doc, query);
      }),
    [files, archived, query, current, overview],
  );

  const incomplete =
    ready &&
    scope !== "none" &&
    files.some(
      (file) =>
        (searching || file.tier === "archive") &&
        (file.secretWarning ? searching : file.tier !== "hot" && !current?.documents.has(file.relPath)),
    );
  return { entries, reading: !ready, incomplete };
}
