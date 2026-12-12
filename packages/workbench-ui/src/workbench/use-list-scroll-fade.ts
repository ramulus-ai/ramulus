import { type RefObject, useCallback, useEffect, useState } from "react";

export function useListScrollFade(listRef: RefObject<HTMLDivElement | null>, depKey: string) {
  const [fade, setFade] = useState<{ top: boolean; bottom: boolean }>({ top: false, bottom: false });

  const sync = useCallback(() => {
    const el = listRef.current;
    if (!el) return;
    const top = el.scrollTop > 2;
    const bottom = el.scrollTop + el.clientHeight < el.scrollHeight - 2;
    setFade((prev) => (prev.top === top && prev.bottom === bottom ? prev : { top, bottom }));
  }, [listRef]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: depKey re-measures fades when item list changes
  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    sync();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, [listRef, sync, depKey]);

  return { fade, onScroll: sync };
}
