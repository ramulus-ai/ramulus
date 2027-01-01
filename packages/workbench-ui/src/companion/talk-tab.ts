import { useCssZoom } from "../shell/context.ts";
import { useDeviceEnvironment } from "../shell/environment.ts";
import { useKeyboardValue } from "../shell/keyboard.ts";

/** Desktop keeps the menu in the selected tab. On tablets use the
 * unoccluded orientation so typing never moves the menu. */
export function useTalkInTab(talk = true): boolean {
  const { formFactor } = useDeviceEnvironment();
  const zoom = useCssZoom();
  const landscape = useKeyboardValue(talk && formFactor === "tablet", zoom, (kb) => kb.stableWidth >= kb.stableHeight);
  return talk && (formFactor === "desktop" || (formFactor === "tablet" && landscape));
}

export const TALK_TAB_MENU = "ramulus:talk-tab-menu";

/** Route directly to this pane's mounted Talk view. A split can have several visible readers. */
export function openTalkTabMenu(anchor: HTMLElement) {
  const talk = anchor.closest(".pane")?.querySelector("[data-tab-panel]:not([inert]) > .companion-talk-stage");
  talk?.dispatchEvent(new CustomEvent(TALK_TAB_MENU, { detail: anchor }));
}
