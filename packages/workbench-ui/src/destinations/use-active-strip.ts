import { useLayoutEffect, useRef } from "react";

// Reveal only along the strip. scrollIntoView can also move the reading pane
// or the outer H5 viewport when the virtual keyboard is open.
export function useActiveStrip(active: string | null) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const row = ref.current;
    const tab = row?.querySelector<HTMLElement>("[aria-current]");
    if (!active || !row || !tab) return;
    const reveal = () => {
      const x = tab.offsetLeft - row.scrollLeft;
      const inset = Number.parseFloat(getComputedStyle(row).paddingInlineStart) || 0;
      if (x < inset || x + tab.offsetWidth > row.clientWidth - inset) {
        row.scrollLeft = tab.offsetLeft - (row.clientWidth - tab.offsetWidth) / 2;
      }
    };
    reveal();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(reveal);
    observer.observe(row);
    observer.observe(tab);
    return () => observer.disconnect();
  }, [active]);
  return ref;
}
