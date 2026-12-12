/** Resolve both the insertion index and the visible end of its row (which may wrap before the next tab). */
export function tabInsertionAt(strip: HTMLElement, x: number, y: number) {
  const tabs = Array.from(strip.querySelectorAll<HTMLElement>(".tab"));
  const firstTab = tabs[0];
  if (!firstTab) return null;
  const rect = strip.getBoundingClientRect();
  const zoom = rect.width / strip.offsetWidth || 1;
  const localX = (x - rect.left) / zoom + strip.scrollLeft;
  const localY = (y - rect.top) / zoom + strip.scrollTop;
  const rowTop = (tabs.findLast((tab) => tab.offsetTop <= localY) ?? firstTab).offsetTop;
  let at = tabs.findIndex((tab) => tab.offsetTop === rowTop);
  let before = tabs[at];
  let caretX = before?.offsetLeft ?? 0;
  while (before?.offsetTop === rowTop && localX >= before.offsetLeft + before.offsetWidth / 2) {
    caretX = before.offsetLeft + before.offsetWidth;
    at++;
    before = tabs[at];
  }
  if (before?.offsetTop === rowTop) caretX = before.offsetLeft;
  return { at, before: before?.dataset.key, caretX: Math.max(0, caretX - 2), caretY: rowTop };
}

export function scrollTabStripAt(strip: HTMLElement, x: number, y: number): boolean {
  const vertical = strip.dataset.rows !== "1";
  const offset = vertical ? "scrollTop" : "scrollLeft";
  const previous = strip[offset];
  const limit = vertical ? strip.scrollHeight - strip.clientHeight : strip.scrollWidth - strip.clientWidth;
  if (limit <= 0) return false;
  const rect = strip.getBoundingClientRect();
  const fromStart = vertical ? y - rect.top : x - rect.left;
  const fromEnd = vertical ? rect.bottom - y : rect.right - x;
  if (fromStart < 0 || fromEnd < 0) return false;
  const edge = Math.min(44, (vertical ? rect.height : rect.width) / 3);
  const delta = fromStart < edge ? -(edge - fromStart) : fromEnd < edge ? edge - fromEnd : 0;
  if (!delta || (delta < 0 ? previous <= 0 : previous >= limit)) return false;
  strip[offset] += Math.sign(delta) * Math.max(1, Math.round(Math.abs(delta) / 4));
  return strip[offset] !== previous;
}

export function revealTab(strip: HTMLElement, tab: HTMLElement) {
  if (tab.offsetLeft < strip.scrollLeft) strip.scrollLeft = tab.offsetLeft;
  else if (tab.offsetLeft + tab.offsetWidth > strip.scrollLeft + strip.clientWidth) {
    strip.scrollLeft = tab.offsetLeft + tab.offsetWidth - strip.clientWidth;
  }
  if (tab.offsetTop < strip.scrollTop) strip.scrollTop = tab.offsetTop;
  else if (tab.offsetTop + tab.offsetHeight > strip.scrollTop + strip.clientHeight) {
    strip.scrollTop = tab.offsetTop + tab.offsetHeight - strip.clientHeight;
  }
}
