import type { Virtualizer } from "@tanstack/react-virtual";
import { createContext, type RefObject, useContext, useEffectEvent, useLayoutEffect, useMemo, useRef } from "react";
import { getFileViewState, setFileViewState } from "../model/file-sessions.ts";

// Only workspace text tabs share this bounded cache with the source editor.
// Standalone documents, attachments and spreadsheet sheets stay independent.
export const PreviewFileContext = createContext<{ ws: string; path: string; version: string } | null>(null);

export interface PreviewSection {
  index: number;
  offset: number;
  scrollTop: number;
}

// Switching the primary pointer changes the row stride. Use the offset from
// before layout, since a shorter canvas can already have clamped scrollTop.
export function usePreviewRowAnchor(
  ref: RefObject<HTMLDivElement | null>,
  virtualizer: Virtualizer<HTMLDivElement, Element>,
  rowHeight: number,
  inset = 0,
) {
  const previousHeight = useRef(rowHeight);
  useLayoutEffect(() => {
    const previous = previousHeight.current;
    previousHeight.current = rowHeight;
    const node = ref.current;
    if (!node || previous === rowHeight) return;
    const top = virtualizer.scrollOffset ?? node.scrollTop;
    if (top > inset) node.scrollTop = inset + ((top - inset) / previous) * rowHeight;
    if (virtualizer.options.enabled) {
      // The scroll event may arrive after paint or be coalesced with the
      // resize. Rebuild the window at the browser's actual offset now.
      virtualizer.scrollOffset = node.scrollTop;
      virtualizer.measure();
    }
  }, [inset, ref, rowHeight, virtualizer]);
}

export function usePreviewPosition(
  ref: RefObject<HTMLElement | null>,
  {
    ready = true,
    deferRestore = false,
    remember = true,
    section,
  }: { ready?: boolean; deferRestore?: boolean; remember?: boolean; section?: RefObject<PreviewSection | null> } = {},
) {
  const file = useContext(PreviewFileContext);
  const saved = useMemo(() => {
    if (!file) return;
    const preview = getFileViewState(file.ws, file.path)?.preview;
    return preview?.version === file.version ? preview : undefined;
  }, [file]);
  const canRemember = useEffectEvent(() => remember);
  const duringLoad = useRef<{ file: typeof file; top: number; left: number } | null>(null);

  useLayoutEffect(() => {
    const node = ref.current;
    if (!node || !file || !ready) return;
    if (duringLoad.current?.file !== file) duringLoad.current = null;
    if (!deferRestore) {
      // A user can scroll the first chunk before the full extent is known.
      const position = duringLoad.current ?? saved;
      duringLoad.current = null;
      if (position) {
        node.scrollTop = position.top;
        node.scrollLeft = position.left;
      }
    }
    // Keep scroll events local. An evicted tab can already be collapsed
    // when it unmounts, so never read the hidden layout during cleanup.
    let top: number | undefined;
    let left = 0;
    const track = () => {
      if (!canRemember()) return;
      // Ignore the initial origin of a partial tree. Once the reader moves,
      // returning to the origin is a real position and must also be saved.
      if (deferRestore && top === undefined && !node.scrollTop && !node.scrollLeft) return;
      top = Math.max(0, node.scrollTop);
      left = Math.max(0, node.scrollLeft);
    };
    node.addEventListener("scroll", track, { passive: true });
    return () => {
      node.removeEventListener("scroll", track);
      if (top === undefined) return;
      if (deferRestore) duringLoad.current = { file, top, left };
      const { ws, path, version } = file;
      const anchor = section?.current;
      setFileViewState(ws, path, {
        scrollTop: 0,
        ...getFileViewState(ws, path),
        preview: {
          version,
          top,
          left,
          ...(anchor && anchor.scrollTop === top ? { section: { index: anchor.index, offset: anchor.offset } } : {}),
        },
      });
    };
  }, [file, ready, deferRestore, ref, saved, section]);

  // Seed virtual rows before the first commit instead of painting row zero.
  return deferRestore ? undefined : saved;
}
