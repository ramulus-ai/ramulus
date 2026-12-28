// A browser applies the offset immediately and delivers one scroll event per
// changed scroller before animation callbacks, outside the current React commit.
export function createScrollFrame() {
  const pending = new Set<HTMLElement>();
  return {
    scrollTo(this: HTMLElement, options?: ScrollToOptions | number, y?: number) {
      const before = this.scrollTop;
      this.scrollTop = typeof options === "number" ? (y ?? before) : (options?.top ?? before);
      if (this.scrollTop !== before) pending.add(this);
    },
    deliver() {
      const frame = [...pending];
      pending.clear();
      for (const node of frame) {
        if (node.isConnected) node.dispatchEvent(new Event("scroll"));
      }
    },
  };
}
