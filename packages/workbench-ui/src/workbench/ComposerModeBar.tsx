// Shared expanded Composer mode bar (Write / Preview switcher, soft-keyboard-safe Quick Format strip
// with OS-aware shortcut hints, and tabular line/char metadata) + interruptible WAAPI expand motion hook.
import { type PointerEvent, type RefObject, useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { getActiveCssZoom, useShell } from "../shell/context.ts";
import { triggerHaptic, useDeviceEnvironment } from "../shell/environment.ts";
import type { ComposerFormatAction } from "./ComposerEditor.tsx";
import { prefersReducedMotion } from "./use-smooth-stream.ts";

/**
 * Interruptible WAAPI height transition for manual composer expand/collapse (`editorExpanded`).
 * Measures the surface before toggle and smoothly interpolates to the new layout height on commit
 * without locking layout height or leaving inline styles behind.
 */
export function useExpandedSurfaceMotion(containerRef: RefObject<HTMLElement | null>, expanded: boolean) {
  const animRef = useRef<Animation | null>(null);
  const fromHeightRef = useRef<number | null>(null);

  const captureBeforeToggle = useCallback(() => {
    const el = containerRef.current;
    if (!el || typeof el.animate !== "function" || prefersReducedMotion()) return;
    const h = el.getBoundingClientRect().height / (getActiveCssZoom() || 1);
    animRef.current?.cancel();
    animRef.current = null;
    if (h > 0) fromHeightRef.current = h;
  }, [containerRef]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: trigger post-commit compositor-friendly motion whenever expanded toggles
  useLayoutEffect(() => {
    const fromH = fromHeightRef.current;
    fromHeightRef.current = null;
    const el = containerRef.current;
    if (fromH === null || !el || typeof el.animate !== "function" || prefersReducedMotion()) return;
    const toH = el.getBoundingClientRect().height / (getActiveCssZoom() || 1);
    if (toH <= 0 || Math.abs(toH - fromH) < 4) return;
    const delta = Math.abs(toH - fromH);
    const duration = Math.round(Math.min(240, Math.max(150, 145 + Math.sqrt(delta) * 3.6)));
    // Zero per-frame layout reflow: expand clips downward via compositor clip-path; collapse glides via transform.
    const keyframes: Keyframe[] =
      toH > fromH
        ? [
            { clipPath: `inset(${Math.max(0, toH - fromH)}px 0 0 0 round var(--radius-composer))` },
            { clipPath: "inset(0px 0 0 0 round var(--radius-composer))" },
          ]
        : [{ transform: `translate3d(0, ${-Math.min(28, delta * 0.14)}px, 0)` }, { transform: "translate3d(0, 0, 0)" }];
    el.style.willChange = toH > fromH ? "clip-path" : "transform";
    const anim = el.animate(keyframes, { duration, easing: "cubic-bezier(0.22, 1, 0.36, 1)" });
    animRef.current = anim;
    const clear = () => {
      if (animRef.current === anim) {
        animRef.current = null;
        el.style.willChange = "";
      }
    };
    anim.onfinish = clear;
    anim.oncancel = clear;
  }, [containerRef, expanded]);

  useEffect(
    () => () => {
      animRef.current?.cancel();
      animRef.current = null;
    },
    [],
  );

  return captureBeforeToggle;
}

export interface ComposerModeBarProps {
  text: string;
  previewMode: boolean;
  onChangeMode: (preview: boolean) => void;
  onFormat?: ((action: ComposerFormatAction) => void) | undefined;
}

export function ComposerModeBar({ text, previewMode, onChangeMode, onFormat }: ComposerModeBarProps) {
  const api = useShell();
  const t = useT();
  const env = useDeviceEnvironment();
  const isApple = env.os === "macos" || env.os === "ios" || env.os === "ipados";
  const showKbd = env.input.keyboardMode !== "virtual";
  const lines = text ? text.split("\n").length : 0;

  // Prevent pointer/mouse down from stealing focus or dismissing iOS/Android soft keyboards before formatting applies.
  const keepFocus = (e: PointerEvent<HTMLButtonElement> | React.MouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
  };

  const runFmt = (action: ComposerFormatAction) => {
    triggerHaptic(api.platform, api.ui, "selection");
    onFormat?.(action);
  };

  return (
    <div className="composer-mode-bar">
      <div className="composer-mode-bar-l">
        <fieldset className="rich-seg" aria-label={t("composer.input")}>
          <button
            type="button"
            aria-pressed={!previewMode}
            onClick={() => {
              if (!previewMode) return;
              triggerHaptic(api.platform, api.ui, "selection");
              onChangeMode(false);
            }}
          >
            {t("composer.editMode")}
          </button>
          <button
            type="button"
            aria-pressed={previewMode}
            disabled={!text.trim()}
            onClick={() => {
              if (previewMode) return;
              triggerHaptic(api.platform, api.ui, "selection");
              onChangeMode(true);
            }}
          >
            {t("composer.previewMode")}
          </button>
        </fieldset>

        {!previewMode && onFormat ? (
          <div className="composer-fmt-strip" role="toolbar" aria-label={t("composer.fmtToolbar")}>
            <button
              type="button"
              className="composer-fmt-btn"
              aria-label={t("composer.fmtBold")}
              data-tip={t("composer.fmtBold")}
              data-kbd={showKbd ? (isApple ? "⌘B" : "Ctrl+B") : undefined}
              onPointerDown={keepFocus}
              onMouseDown={keepFocus}
              onClick={() => runFmt("bold")}
            >
              <span className="composer-fmt-glyph is-bold" aria-hidden="true">
                B
              </span>
            </button>
            <button
              type="button"
              className="composer-fmt-btn"
              aria-label={t("composer.fmtCode")}
              data-tip={t("composer.fmtCode")}
              data-kbd={showKbd ? (isApple ? "⌘E" : "Ctrl+E") : undefined}
              onPointerDown={keepFocus}
              onMouseDown={keepFocus}
              onClick={() => runFmt("code")}
            >
              <span className="composer-fmt-glyph is-code" aria-hidden="true">
                `
              </span>
            </button>
            <button
              type="button"
              className="composer-fmt-btn"
              aria-label={t("composer.fmtFence")}
              data-tip={t("composer.fmtFence")}
              data-kbd={showKbd ? (isApple ? "⌘⇧C" : "Ctrl+Shift+C") : undefined}
              onPointerDown={keepFocus}
              onMouseDown={keepFocus}
              onClick={() => runFmt("fence")}
            >
              <Icon name="code" cls="xs" />
            </button>
            <button
              type="button"
              className="composer-fmt-btn"
              aria-label={t("composer.fmtList")}
              data-tip={t("composer.fmtList")}
              onPointerDown={keepFocus}
              onMouseDown={keepFocus}
              onClick={() => runFmt("list")}
            >
              <span className="composer-fmt-glyph is-list" aria-hidden="true">
                •
              </span>
            </button>
          </div>
        ) : null}
      </div>

      <span className="composer-mode-meta num">{t("composer.pasteLinesChars", { lines, chars: text.length })}</span>
    </div>
  );
}
