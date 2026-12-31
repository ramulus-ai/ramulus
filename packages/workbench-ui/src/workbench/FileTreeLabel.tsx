import type { FileEntry } from "@ramulus/core";
import type { CSSProperties } from "react";
import { FileIcon, Icon } from "../icons.tsx";

export type DirState =
  | { status: "loading" }
  | { status: "ready"; entries: FileEntry[]; refreshError?: string | null }
  | { status: "error"; message: string };

export type FlatFileTreeItem =
  | {
      kind: "entry";
      key: string;
      entry: FileEntry;
      depth: number;
      expanded: boolean;
      loading: boolean;
    }
  | { kind: "error"; key: string; path: string; depth: number; message: string }
  | { kind: "refreshError"; key: string; path: string; depth: number; message: string };

export function treeItemKey(item: FlatFileTreeItem) {
  return `${item.kind}:${item.key}`;
}

export function flattenFileTree(
  path: string,
  depth: number,
  dirs: Record<string, DirState>,
  open: Record<string, boolean>,
  dirPrefix: string,
  out: FlatFileTreeItem[],
): number {
  const st = dirs[path];
  // Loading indicators stay on the folder and never occupy a virtual row.
  if (!st || st.status === "loading") return 0;
  if (st.status === "error") {
    out.push({ kind: "error", key: `error:${path}`, path, depth, message: st.message });
    return 0;
  }
  if (st.refreshError) {
    out.push({ kind: "refreshError", key: `rerr:${path}`, path, depth, message: st.refreshError });
  }
  // The Host already returned the listing. Only the window on screen needs DOM nodes.
  let count = st.entries.length;
  for (const entry of st.entries) {
    const isDir = entry.kind === "dir";
    const expanded = isDir && !!open[dirPrefix + entry.path];
    const loading = expanded && (!dirs[entry.path] || dirs[entry.path]?.status === "loading");
    out.push({ kind: "entry", key: entry.path, entry, depth, expanded, loading });
    if (expanded) {
      count += flattenFileTree(entry.path, depth + 1, dirs, open, dirPrefix, out);
    }
  }
  return count;
}

function HighlightMatch({ text, needle }: { text: string; needle: string }) {
  if (!needle) return <>{text}</>;
  const lower = text.toLowerCase();
  const idx = lower.indexOf(needle);
  if (idx < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, idx)}
      <mark className="f-hit">{text.slice(idx, idx + needle.length)}</mark>
      {text.slice(idx + needle.length)}
    </>
  );
}

export function FileTreeLabel({
  entry: e,
  expanded,
  needle = "",
}: {
  entry: FileEntry;
  expanded: boolean;
  needle?: string;
}) {
  const dir = e.kind === "dir";
  return (
    <>
      {dir ? (
        <>
          <span className="tw" data-open={String(expanded)} aria-hidden="true">
            <Icon name="chev" />
          </span>
          <span className="fi f-dir-ic" data-open={String(expanded)} aria-hidden="true">
            <Icon name={expanded ? "folderOpen" : "folder"} />
          </span>
        </>
      ) : (
        <>
          {!needle ? <span className="tw sp" aria-hidden="true" /> : null}
          <span className="fi" aria-hidden="true">
            <FileIcon name={e.name} />
          </span>
        </>
      )}
      <span className="lbl">
        <span className="t" title={needle ? e.path : e.name}>
          {needle ? <HighlightMatch text={e.name} needle={needle} /> : e.name}
        </span>
      </span>
    </>
  );
}

export const MAX_VISUAL_DEPTH = 7;
const VISUAL_GUIDE_LEVELS = [1, 2, 3, 4, 5, 6, 7] as const;
export function TreeGuides({ visualDepth }: { visualDepth: number }) {
  return visualDepth > 0
    ? VISUAL_GUIDE_LEVELS.slice(0, visualDepth).map((level) => (
        <span
          key={level}
          className="guide"
          data-g={level}
          style={{ "--g": level } as CSSProperties}
          aria-hidden="true"
        />
      ))
    : null;
}
