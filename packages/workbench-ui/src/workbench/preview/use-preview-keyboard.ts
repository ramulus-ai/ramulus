// Focused-pane window keyboard hook for preview surfaces (MediaPreview, PdfPreview, OfficePreview).
// Allows arrow-key paging & viewer shortcuts without requiring a prior manual click inside the canvas,
// while strictly yielding to inputs, editors, terminals, overlays, modals, tablists, menus, and other split panes.
import { type RefObject, useContext, useEffect, useRef } from "react";
import { ShellContext } from "../../shell/context.ts";
import { UiContext } from "../../state/ui-store.ts";

function isEditableElement(el: Element | null): boolean {
  if (!el || !(el instanceof HTMLElement)) return false;
  const tag = el.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (el.isContentEditable) return true;
  const ce = el.getAttribute("contenteditable");
  if (ce === "" || ce === "true") return true;
  return Boolean(
    el.closest?.("input, textarea, select, [contenteditable='true'], [contenteditable=''], .ProseMirror, .cm-editor"),
  );
}

const RESERVED_WIDGET_SELECTOR =
  '.xterm, [role="menu"], [role="listbox"], [role="tablist"], [role="slider"], [role="separator"], [role="combobox"]';

export function usePreviewKeyboard({
  enabled,
  rootRef,
  onKeyDown,
}: {
  enabled: boolean;
  rootRef: RefObject<HTMLElement | null>;
  onKeyDown: (e: KeyboardEvent) => void;
}): void {
  const shell = useContext(ShellContext);
  const ui = useContext(UiContext);
  const onKeyDownRef = useRef(onKeyDown);
  onKeyDownRef.current = onKeyDown;

  useEffect(() => {
    if (!enabled || typeof window === "undefined") return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
      if (shell?.overlays.hasOverlay()) return;

      const uiState = ui?.getState();
      if (uiState && (uiState.palette || uiState.onboarding || uiState.cheatsheet || uiState.settings !== null)) {
        return;
      }

      const root = rootRef.current;
      // Yield whenever a modal dialog (e.g. ImageLightbox, confirm, wizard) is above this preview.
      // Allow events when this preview itself is mounted inside the topmost modal (e.g. AttachmentPreviewModal).
      const modals = document.querySelectorAll<HTMLElement>('[role="dialog"][aria-modal="true"]');
      if (modals.length > 0) {
        const topModal = modals[modals.length - 1];
        if (!root || !topModal?.contains(root)) return;
      }

      const target = e.target instanceof Element ? e.target : null;
      const active = document.activeElement instanceof Element ? document.activeElement : null;

      if (isEditableElement(target) || isEditableElement(active)) return;
      if (target?.closest(RESERVED_WIDGET_SELECTOR) || active?.closest(RESERVED_WIDGET_SELECTOR)) return;

      // Never hijack directory expand/collapse arrows in sidebar file/changes trees.
      if (target?.closest('[role="treeitem"][aria-expanded]') || active?.closest('[role="treeitem"][aria-expanded]')) {
        return;
      }

      if (root && active && active !== document.body && active !== document.documentElement && !root.contains(active)) {
        const activePane = active.closest(".pane");
        if (activePane && !activePane.contains(root)) return;
        if (active.closest(".side, .rail, .mob-nav, .topbar, header, nav")) return;
        // Allow arrow paging right after clicking a leaf file in the right Files tree,
        // while yielding to all other right-sidebar controls (tabs, filter, buttons, folders).
        if (active.closest(".right") && !active.closest('[role="treeitem"]:not([aria-expanded])')) {
          return;
        }
      }

      onKeyDownRef.current(e);
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [enabled, rootRef, shell, ui]);
}
