import { type KeyboardEventHandler, useLayoutEffect, useRef } from "react";

// Keep keyboard navigation inside the viewer panel and restore its trigger on dismissal.
export function useComputerPanel(open: boolean, onClose: () => void) {
  const panel = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const root = panel.current;
    if (!open || !root) return;
    const trigger = document.activeElement;
    root.querySelector("button")?.focus({ preventScroll: true });
    return () => {
      if (
        (root.contains(document.activeElement) || document.activeElement === document.body) &&
        trigger instanceof HTMLElement &&
        trigger.isConnected
      ) {
        trigger.focus({ preventScroll: true });
      }
    };
  }, [open]);

  const onKeyDown: KeyboardEventHandler<HTMLElement> = (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    } else if (event.key === "Tab") {
      const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not([disabled])");
      const first = buttons[0];
      const last = buttons[buttons.length - 1];
      if (event.target === (event.shiftKey ? first : last)) {
        event.preventDefault();
        (event.shiftKey ? last : first)?.focus();
      }
    }
  };
  return { ref: panel, onKeyDown };
}
