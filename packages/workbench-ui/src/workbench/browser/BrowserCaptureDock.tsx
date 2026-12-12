import {
  type CSSProperties,
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { useT } from "../../i18n.tsx";
import { Icon, Kbd } from "../../icons.tsx";
import type { BrowserHoverHit, BrowserInspectedElement } from "../../platform.ts";
import { useDeviceEnvironment } from "../../shell/environment.ts";
import { isShellResizing, subscribeShellResizing } from "../../shell/resize-phase.ts";
import { type BrowserAnnotation, newId } from "../../state/ui-store.ts";
import { useSlidingThumb } from "../../ui/use-sliding-thumb.ts";
import type { BrowserCaptureDockHandle, CaptureMode, DrawPoint, DrawStroke, DrawTool } from "./types.ts";

const DRAW_COLORS = ["#e5484d", "#f59e0b", "#2563eb", "#16a34a", "#18191c"] as const;

export interface DrawPinAnnotation {
  x: number;
  y: number;
  width?: number | undefined;
  height?: number | undefined;
  number: number;
}

export interface BrowserCaptureDockProps {
  mode: CaptureMode;
  url: string;
  scale: number;
  keyboardActive(): boolean;
  dockHost: HTMLElement | null;
  canSendToAgent: boolean;
  autoCopyOnGrab?: boolean;
  hovered?: BrowserInspectedElement | BrowserHoverHit | null | undefined;
  locked: BrowserInspectedElement | null;
  annotations: BrowserAnnotation[];
  drawSnapshot: { dataUrl: string; width: number; height: number } | null;
  onModeChange(mode: CaptureMode): void;
  onInspectHover(x: number, y: number): void;
  onInspectLock(x: number, y: number): void;
  onUnlock(): void;
  onWalkAncestor(delta: -1 | 1): void;
  onForwardWheel?: ((x: number, y: number, dx: number, dy: number) => void) | undefined;
  onCopyGrab(): void;
  onScreenshotGrab(): void;
  onAddAnnotation(input: Omit<BrowserAnnotation, "id" | "number" | "url" | "createdAt">): void;
  onDeleteAnnotation(id: string): void;
  onClearAnnotations(): void;
  onCopyAnnotations(): void;
  onCopyDrawing(dataUrl: string): void;
  onSaveDrawing(dataUrl: string): void;
  onScreenshotViewport(): void;
  onSendToAgent(drawingDataUrl?: string | null): void;
  hasActiveAgent?: boolean;
  onSendToActiveAgent?: (drawingDataUrl?: string | null) => void;
  onClose(): void;
}

function guestPoint(surface: HTMLElement, event: { clientX: number; clientY: number }, scale: number) {
  const rect = surface.getBoundingClientRect();
  const displayedScale = scale * (surface.currentCSSZoom || 1);
  return { x: (event.clientX - rect.left) / displayedScale, y: (event.clientY - rect.top) / displayedScale };
}

export function drawStrokeOnCtx(ctx: CanvasRenderingContext2D, stroke: DrawStroke, ratioX: number, ratioY: number) {
  const pts = stroke.points;
  if (!pts.length) return;
  ctx.save();
  ctx.strokeStyle = stroke.color;
  ctx.fillStyle = stroke.color;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  const lineScale = (ratioX + ratioY) / 2;

  if (stroke.tool === "highlight") {
    ctx.globalAlpha = 0.34;
    ctx.lineWidth = stroke.width * 4.5 * lineScale;
  } else {
    ctx.globalAlpha = 1;
    ctx.lineWidth = stroke.width * lineScale;
  }

  const p0 = pts[0] as DrawPoint;
  const pLast = pts[pts.length - 1] as DrawPoint;

  if (stroke.tool === "pen" || stroke.tool === "highlight") {
    ctx.beginPath();
    ctx.moveTo(p0.x * ratioX, p0.y * ratioY);
    if (pts.length === 1) {
      ctx.lineTo(p0.x * ratioX + 0.5, p0.y * ratioY + 0.5);
    } else {
      for (let i = 1; i < pts.length; i += 1) {
        const pt = pts[i] as DrawPoint;
        ctx.lineTo(pt.x * ratioX, pt.y * ratioY);
      }
    }
    ctx.stroke();
  } else if (stroke.tool === "rect") {
    const x = Math.min(p0.x, pLast.x) * ratioX;
    const y = Math.min(p0.y, pLast.y) * ratioY;
    const w = Math.abs(pLast.x - p0.x) * ratioX;
    const h = Math.abs(pLast.y - p0.y) * ratioY;
    ctx.strokeRect(x, y, w, h);
  } else if (stroke.tool === "arrow") {
    const x1 = p0.x * ratioX;
    const y1 = p0.y * ratioY;
    const x2 = pLast.x * ratioX;
    const y2 = pLast.y * ratioY;
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();

    const angle = Math.atan2(y2 - y1, x2 - x1);
    const head = Math.max(12, stroke.width * 4.2) * lineScale;
    ctx.beginPath();
    ctx.moveTo(x2, y2);
    ctx.lineTo(x2 - head * Math.cos(angle - Math.PI / 6), y2 - head * Math.sin(angle - Math.PI / 6));
    ctx.lineTo(x2 - head * Math.cos(angle + Math.PI / 6), y2 - head * Math.sin(angle + Math.PI / 6));
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();
}

function drawNumberedPinOnCtx(
  ctx: CanvasRenderingContext2D,
  pin: DrawPinAnnotation,
  ratioX: number,
  ratioY: number,
  accentColor = "#2f6b55",
) {
  ctx.save();
  const scale = (ratioX + ratioY) / 2;
  if (pin.width && pin.height) {
    ctx.strokeStyle = accentColor;
    ctx.lineWidth = Math.max(2, 2 * scale);
    ctx.strokeRect(pin.x * ratioX, pin.y * ratioY, pin.width * ratioX, pin.height * ratioY);
  }
  const cx = (pin.x + (pin.width ?? 0)) * ratioX;
  const cy = pin.y * ratioY;
  const r = Math.max(10, 11 * scale);
  ctx.fillStyle = accentColor;
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = "#ffffff";
  ctx.font = `600 ${Math.round(r * 1.05)}px -apple-system, BlinkMacSystemFont, sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(String(pin.number), cx, cy + 0.5);
  ctx.restore();
}

export async function compositeAnnotatedImage(opts: {
  imageSrc: string;
  imageWidth: number;
  imageHeight: number;
  cssWidth: number;
  cssHeight: number;
  strokes: readonly DrawStroke[];
  pins?: readonly DrawPinAnnotation[];
  accentColor?: string;
}): Promise<string | null> {
  const img = new Image();
  img.src = opts.imageSrc;
  await new Promise<void>((resolve, reject) => {
    img.onload = () => resolve();
    img.onerror = () => reject(new Error("Failed to decode screenshot"));
  }).catch(() => {});
  const outW = img.naturalWidth || opts.imageWidth || Math.round(opts.cssWidth);
  const outH = img.naturalHeight || opts.imageHeight || Math.round(opts.cssHeight);
  if (outW <= 0 || outH <= 0) return null;
  const off = document.createElement("canvas");
  off.width = outW;
  off.height = outH;
  const ctx = off.getContext("2d");
  if (!ctx) return null;
  if (img.naturalWidth > 0) ctx.drawImage(img, 0, 0, outW, outH);
  const rx = opts.cssWidth > 0 ? outW / opts.cssWidth : 1;
  const ry = opts.cssHeight > 0 ? outH / opts.cssHeight : 1;
  for (const s of opts.strokes) drawStrokeOnCtx(ctx, s, rx, ry);
  for (const pin of opts.pins ?? []) drawNumberedPinOnCtx(ctx, pin, rx, ry, opts.accentColor);
  return off.toDataURL("image/png");
}

export const BrowserCaptureDock = forwardRef<BrowserCaptureDockHandle, BrowserCaptureDockProps>(
  function BrowserCaptureDock(p, ref) {
    const t = useT();
    const env = useDeviceEnvironment();
    const isVirtualKb = env.input.keyboardMode === "virtual";
    const layerRef = useRef<HTMLDivElement>(null);
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const noteInputRef = useRef<HTMLTextAreaElement>(null);
    const hoverBoxRef = useRef<HTMLDivElement>(null);
    const hoverHudRef = useRef<HTMLDivElement>(null);
    const hoverTagRef = useRef<HTMLSpanElement>(null);
    const hoverDimRef = useRef<HTMLSpanElement>(null);
    const hoverHitRef = useRef<BrowserHoverHit | null>(null);
    const hitSizeRef = useRef<{ width: number; height: number } | null>(null);
    const [hasHover, setHasHover] = useState(false);
    const hasHoverRef = useRef(false);
    const propsRef = useRef(p);
    propsRef.current = p;

    // Draggable dock offset (dx, dy from default bottom-center); updated imperatively via rAF during drag
    const [dockOffset, setDockOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
    const dockOffsetRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
    const dockAnchorRef = useRef<HTMLDivElement>(null);
    const dragRef = useRef<{ id: number; x0: number; y0: number; ox: number; oy: number } | null>(null);
    const regionDragCleanupRef = useRef<(() => void) | null>(null);
    const dockDragCleanupRef = useRef<(() => void) | null>(null);
    const copyFlashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const [copiedFlash, setCopiedFlash] = useState(false);

    // Imperative refs for 120fps draw canvas (offscreen committed layer + active stroke without React re-renders)
    const cachedLayerRef = useRef<HTMLCanvasElement | null>(null);
    const activeStrokeRef = useRef<DrawStroke | null>(null);
    const drawRectRef = useRef<DOMRect | null>(null);
    const drawRafRef = useRef<number | null>(null);
    const drawDprRef = useRef(1);

    // Imperative refs for Annotate drag region (0 React re-renders per pointermove)
    const draftRegionElRef = useRef<HTMLDivElement>(null);
    const regionDraggingRef = useRef(false);

    useEffect(
      () => () => {
        regionDragCleanupRef.current?.();
        dockDragCleanupRef.current?.();
        if (copyFlashTimerRef.current !== null) clearTimeout(copyFlashTimerRef.current);
        if (drawRafRef.current !== null) cancelAnimationFrame(drawRafRef.current);
      },
      [],
    );

    const flashCopied = useCallback(() => {
      if (copyFlashTimerRef.current !== null) clearTimeout(copyFlashTimerRef.current);
      setCopiedFlash(true);
      copyFlashTimerRef.current = setTimeout(() => {
        copyFlashTimerRef.current = null;
        setCopiedFlash(false);
      }, 1400);
    }, []);

    // Annotate draft state
    const [draftPin, setDraftPin] = useState<{
      x: number;
      y: number;
      width?: number;
      height?: number;
      label: string;
      selector?: string;
    } | null>(null);
    const [draftNote, setDraftNote] = useState("");
    const [notesOpen, setNotesOpen] = useState(false);

    // Draw state
    const [drawTool, setDrawTool] = useState<DrawTool>("pen");
    const [drawColor, setDrawColor] = useState<string>(DRAW_COLORS[0]);
    const [strokes, setStrokes] = useState<DrawStroke[]>([]);

    // Clear temporary draft state when switching modes
    useEffect(() => {
      regionDragCleanupRef.current?.();
      regionDraggingRef.current = false;
      if (draftRegionElRef.current) draftRegionElRef.current.dataset.visible = "false";
      if (drawRafRef.current !== null) {
        cancelAnimationFrame(drawRafRef.current);
        drawRafRef.current = null;
      }
      activeStrokeRef.current = null;
      drawRectRef.current = null;
      setDraftPin(null);
      setDraftNote("");
      setCopiedFlash(false);
      if (p.mode !== "draw") {
        setStrokes([]);
      }
    }, [p.mode]);

    useEffect(() => {
      if (draftPin) noteInputRef.current?.focus({ preventScroll: true });
    }, [draftPin]);

    const paintDrawCanvas = useCallback(() => {
      drawRafRef.current = null;
      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      const cached = cachedLayerRef.current;
      if (cached && cached.width === canvas.width && cached.height === canvas.height) {
        ctx.drawImage(cached, 0, 0);
      }
      const active = activeStrokeRef.current;
      if (active) {
        const dpr = drawDprRef.current;
        drawStrokeOnCtx(ctx, active, dpr, dpr);
      }
    }, []);

    const scheduleDrawPaint = useCallback(() => {
      if (typeof requestAnimationFrame !== "function") {
        paintDrawCanvas();
        return;
      }
      if (drawRafRef.current !== null) return;
      drawRafRef.current = requestAnimationFrame(paintDrawCanvas);
    }, [paintDrawCanvas]);

    // Rebuild cached committed-strokes layer ONLY when committed strokes, snapshot, or mode changes.
    // Active pointer drawing blits the cached layer in O(1) without touching React state.
    // biome-ignore lint/correctness/useExhaustiveDependencies: re-measure and redraw cached layer when backing drawSnapshot changes
    useLayoutEffect(() => {
      if (p.mode !== "draw") return;
      const canvas = canvasRef.current;
      if (!canvas) return;
      const rect = canvas.getBoundingClientRect();
      const dpr = globalThis.devicePixelRatio || 1;
      drawDprRef.current = dpr;
      const w = Math.max(1, Math.round(rect.width * dpr));
      const h = Math.max(1, Math.round(rect.height * dpr));
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      let cached = cachedLayerRef.current;
      if (!cached && typeof document !== "undefined") {
        cached = document.createElement("canvas");
        cachedLayerRef.current = cached;
      }
      if (cached) {
        if (cached.width !== w || cached.height !== h) {
          cached.width = w;
          cached.height = h;
        }
        const cctx = cached.getContext("2d");
        if (cctx) {
          cctx.clearRect(0, 0, w, h);
          for (const s of strokes) drawStrokeOnCtx(cctx, s, dpr, dpr);
        }
      }
      paintDrawCanvas();
    }, [p.mode, strokes, p.drawSnapshot, paintDrawCanvas]);

    const exportCompositeDrawing = useCallback(async (): Promise<string | null> => {
      const snap = p.drawSnapshot;
      const canvas = canvasRef.current;
      if (!snap || !canvas) return null;
      const cssRect = canvas.getBoundingClientRect();
      const img = new Image();
      img.src = snap.dataUrl;
      await new Promise<void>((resolve, reject) => {
        img.onload = () => resolve();
        img.onerror = () => reject(new Error("Failed to decode screenshot"));
      }).catch(() => {});
      const outW = img.naturalWidth || snap.width || Math.round(cssRect.width);
      const outH = img.naturalHeight || snap.height || Math.round(cssRect.height);
      const off = document.createElement("canvas");
      off.width = outW;
      off.height = outH;
      const ctx = off.getContext("2d");
      if (!ctx) return null;
      if (img.naturalWidth > 0) ctx.drawImage(img, 0, 0, outW, outH);
      const rx = cssRect.width > 0 ? outW / cssRect.width : 1;
      const ry = cssRect.height > 0 ? outH / cssRect.height : 1;
      for (const s of strokes) drawStrokeOnCtx(ctx, s, rx, ry);
      return off.toDataURL("image/png");
    }, [p.drawSnapshot, strokes]);

    const hitSurfaceRef = useRef<HTMLDivElement>(null);
    const [hitSize, setHitSize] = useState<{ width: number; height: number } | null>(null);

    const applyHoverOverlayDom = useCallback((hit: BrowserHoverHit | null) => {
      hoverHitRef.current = hit;
      const nextHas = Boolean(hit);
      if (hasHoverRef.current !== nextHas) {
        hasHoverRef.current = nextHas;
        setHasHover(nextHas);
      }
      const box = hoverBoxRef.current;
      const hud = hoverHudRef.current;
      if (!box || !hud) return;
      const cur = propsRef.current;
      if (!hit || cur.locked || cur.mode !== "grab") {
        box.dataset.visible = "false";
        hud.dataset.visible = "false";
        return;
      }
      const left = hit.rect.x * cur.scale;
      const top = hit.rect.y * cur.scale;
      const width = hit.rect.width * cur.scale;
      const height = hit.rect.height * cur.scale;
      const size = hitSizeRef.current;
      const visible =
        width > 0 &&
        height > 0 &&
        left + width > 0 &&
        top + height > 0 &&
        (!size || (left < size.width && top < size.height));
      if (!visible) {
        box.dataset.visible = "false";
        hud.dataset.visible = "false";
        return;
      }
      box.style.transform = `translate3d(${left}px, ${top}px, 0)`;
      box.style.width = `${width}px`;
      box.style.height = `${height}px`;
      box.dataset.visible = "true";

      const maxW = size ? Math.max(120, size.width - 12) : 360;
      const hudH = 26;
      const inset = 6;
      const below = top < 34 && (!size || top + height + 34 <= size.height);
      if (hoverTagRef.current) {
        const nextLabel = hit.selector || hit.tagName;
        if (hoverTagRef.current.textContent !== nextLabel) hoverTagRef.current.textContent = nextLabel;
      }
      if (hoverDimRef.current) {
        const nextDim = `${Math.round(hit.rect.width)} × ${Math.round(hit.rect.height)}`;
        if (hoverDimRef.current.textContent !== nextDim) hoverDimRef.current.textContent = nextDim;
      }
      const hudW = Math.min(maxW, Math.max(96, hud.offsetWidth || 180));
      const hudX = size ? Math.max(inset, Math.min(left, size.width - hudW - inset)) : Math.max(inset, left);
      const rawY = below ? top + height + inset : top - inset - hudH;
      const hudY = size ? Math.max(inset, Math.min(rawY, size.height - inset - hudH)) : Math.max(inset, rawY);
      hud.style.transform = `translate3d(${hudX}px, ${hudY}px, 0)`;
      hud.dataset.visible = "true";
    }, []);

    useImperativeHandle(
      ref,
      () => ({
        setHoverHit(hit: BrowserHoverHit | null) {
          applyHoverOverlayDom(hit);
        },
      }),
      [applyHoverOverlayDom],
    );

    // Re-apply imperative hover geometry if scale, lock state, mode, or optional hovered prop changes
    // biome-ignore lint/correctness/useExhaustiveDependencies: propsRef reads latest scale/lock/mode and hitSizeRef reads latest bounds
    useLayoutEffect(() => {
      if (p.hovered !== undefined) {
        applyHoverOverlayDom(p.hovered ?? null);
      } else {
        applyHoverOverlayDom(hoverHitRef.current);
      }
    }, [applyHoverOverlayDom, p.hovered, p.locked, p.mode, p.scale, hitSize]);

    useLayoutEffect(() => {
      const surface = hitSurfaceRef.current;
      if (p.mode !== "grab" || !surface) return;
      surface.focus({ preventScroll: true });
      let pendingResize = false;
      const read = () => {
        if (isShellResizing()) {
          pendingResize = true;
          return;
        }
        pendingResize = false;
        const { clientWidth: width, clientHeight: height } = surface;
        const next = width > 0 && height > 0 ? { width, height } : null;
        hitSizeRef.current = next;
        setHitSize(next);
      };
      read();
      const observer = new ResizeObserver(read);
      observer.observe(surface);
      const stopShellResize = subscribeShellResizing((resizing) => {
        if (!resizing && pendingResize) read();
      });
      return () => {
        observer.disconnect();
        stopShellResize();
      };
    }, [p.mode]);

    const { mode, onForwardWheel, scale } = p;
    useEffect(() => {
      if (mode !== "grab" && mode !== "annotate") return;
      const surface = hitSurfaceRef.current;
      if (!surface || !onForwardWheel) return;
      let raf: number | null = null;
      let pending = { x: 0, y: 0, dx: 0, dy: 0 };
      const flush = () => {
        raf = null;
        const { x, y, dx, dy } = pending;
        pending = { x: 0, y: 0, dx: 0, dy: 0 };
        if (dx !== 0 || dy !== 0) onForwardWheel(x, y, dx, dy);
      };
      const forward = (e: WheelEvent) => {
        if (e.ctrlKey || e.metaKey) return;
        e.preventDefault();
        const { x, y } = guestPoint(surface, e, scale);
        const unit =
          e.deltaMode === WheelEvent.DOM_DELTA_LINE
            ? 16
            : e.deltaMode === WheelEvent.DOM_DELTA_PAGE
              ? surface.clientHeight
              : 1;
        pending.x = x;
        pending.y = y;
        pending.dx += e.deltaX * unit;
        pending.dy += e.deltaY * unit;
        if (typeof requestAnimationFrame !== "function") {
          flush();
        } else if (raf === null) {
          raf = requestAnimationFrame(flush);
        }
      };
      surface.addEventListener("wheel", forward, { passive: false });
      return () => {
        if (raf !== null) cancelAnimationFrame(raf);
        surface.removeEventListener("wheel", forward);
      };
    }, [mode, onForwardWheel, scale]);

    const lockedRect = p.locked
      ? {
          left: p.locked.rect.x * p.scale,
          top: p.locked.rect.y * p.scale,
          width: p.locked.rect.width * p.scale,
          height: p.locked.rect.height * p.scale,
        }
      : null;
    const visibleLocked =
      lockedRect &&
      lockedRect.width > 0 &&
      lockedRect.height > 0 &&
      lockedRect.left + lockedRect.width > 0 &&
      lockedRect.top + lockedRect.height > 0 &&
      (!hitSize || (lockedRect.left < hitSize.width && lockedRect.top < hitSize.height))
        ? lockedRect
        : null;
    const hudBelow =
      visibleLocked &&
      visibleLocked.top < 34 &&
      (!hitSize || visibleLocked.top + visibleLocked.height + 34 <= hitSize.height);

    const draftPinRef = useRef(draftPin);
    draftPinRef.current = draftPin;

    useEffect(() => {
      const onKey = (e: KeyboardEvent) => {
        const cur = propsRef.current;
        if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || !cur.keyboardActive()) return;
        const target = e.target;
        if (target instanceof HTMLElement && (target.matches("input, textarea, select") || target.isContentEditable))
          return;
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          if (draftPinRef.current) {
            setDraftPin(null);
            return;
          }
          if (cur.mode === "grab" && cur.locked) {
            cur.onUnlock();
            return;
          }
          cur.onClose();
          return;
        }
        if (cur.mode === "grab") {
          const k = e.key.toLowerCase();
          const hasTarget = Boolean(cur.locked || hoverHitRef.current || cur.hovered);
          if (k === "c" && hasTarget && !e.altKey && !e.shiftKey && !(e.ctrlKey && e.metaKey)) {
            e.preventDefault();
            e.stopImmediatePropagation();
            if (!e.repeat) cur.onCopyGrab();
          } else if (k === "s" && !e.metaKey && !e.ctrlKey && !e.altKey) {
            e.preventDefault();
            cur.onScreenshotGrab();
          } else if (k === "a" && !e.metaKey && !e.ctrlKey && !e.altKey && cur.canSendToAgent) {
            e.preventDefault();
            cur.onSendToAgent();
          } else if (e.key === "ArrowUp" && cur.locked) {
            e.preventDefault();
            cur.onWalkAncestor(1);
          } else if (e.key === "ArrowDown" && cur.locked) {
            e.preventDefault();
            cur.onWalkAncestor(-1);
          }
        } else if (cur.mode === "draw" && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") {
          e.preventDefault();
          setStrokes((prev) => prev.slice(0, -1));
        }
      };
      window.addEventListener("keydown", onKey, true);
      return () => window.removeEventListener("keydown", onKey, true);
    }, []);

    const pageNotes = p.annotations.filter((a) => a.url === p.url);
    const modeSeg = useSlidingThumb<HTMLFieldSetElement>(p.mode, {
      active: p.mode !== "off",
      measureDeps: pageNotes.length,
    });

    const autoCopy = p.autoCopyOnGrab !== false;
    const hasGrabTarget = Boolean(p.locked || hasHover || p.hovered);
    const copyLabel =
      p.mode === "grab"
        ? t("browser.dockCopyElement")
        : p.mode === "annotate"
          ? t("browser.dockCopyNotes")
          : t("browser.dockCopyImage");
    const secondaryActionLabel =
      p.mode === "draw"
        ? t("browser.drawSave")
        : p.mode === "grab" && hasGrabTarget
          ? t("browser.dockShotElement")
          : t("browser.dockShotPage");

    const whisperHint =
      p.mode === "grab" && !p.locked
        ? t(autoCopy ? "browser.dockHintGrabAutoCopy" : "browser.dockHintGrab")
        : p.mode === "annotate" && !draftPin
          ? t("browser.dockHintAnnotate")
          : null;

    const handleCopyClick = async () => {
      if (p.mode === "grab") {
        p.onCopyGrab();
        flashCopied();
      } else if (p.mode === "annotate") {
        p.onCopyAnnotations();
        flashCopied();
      } else if (p.mode === "draw") {
        const dataUrl = await exportCompositeDrawing();
        if (dataUrl) {
          p.onCopyDrawing(dataUrl);
          flashCopied();
        }
      }
    };

    const handleSecondaryActionClick = async () => {
      if (p.mode === "grab") {
        p.onScreenshotGrab();
      } else if (p.mode === "draw") {
        const dataUrl = await exportCompositeDrawing();
        if (dataUrl) p.onSaveDrawing(dataUrl);
      } else {
        p.onScreenshotViewport();
      }
    };

    const handleAgentClick = async () => {
      if (p.mode === "draw") {
        const dataUrl = await exportCompositeDrawing();
        p.onSendToAgent(dataUrl);
      } else {
        p.onSendToAgent();
      }
    };

    const canCopy =
      p.mode === "grab" ? hasGrabTarget : p.mode === "annotate" ? pageNotes.length > 0 : Boolean(p.drawSnapshot);

    return (
      <div ref={layerRef} className={`wbb-capture-layer mode-${p.mode}`}>
        {/* ── GRAB MODE OVERLAY ── */}
        {p.mode === "grab" ? (
          <div
            ref={hitSurfaceRef}
            className="wbb-hit-surface"
            tabIndex={-1}
            onPointerMove={(e) => {
              if (p.locked) return;
              const { x, y } = guestPoint(e.currentTarget, e, p.scale);
              p.onInspectHover(x, y);
            }}
            onPointerLeave={() => {
              if (!p.locked) applyHoverOverlayDom(null);
            }}
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              e.preventDefault();
              e.currentTarget.focus({ preventScroll: true });
              const { x, y } = guestPoint(e.currentTarget, e, p.scale);
              p.onInspectLock(x, y);
            }}
          >
            {/* Imperative GPU-composited hover highlight & HUD (0 React re-renders per mousemove) */}
            <div ref={hoverBoxRef} className="wbb-grab-box is-hover" data-visible="false" />
            <div ref={hoverHudRef} className="wbb-grab-hud is-hover" data-visible="false">
              <span ref={hoverTagRef} className="wbb-grab-tag" />
              <span ref={hoverDimRef} className="wbb-grab-dim num" />
            </div>

            {/* Declarative locked selection highlight & HUD */}
            {p.locked && visibleLocked ? (
              <>
                <div className="wbb-grab-box is-locked" style={visibleLocked} />
                <div
                  className={`wbb-grab-hud${hudBelow ? " below" : ""}`}
                  style={
                    {
                      "--grab-x": `${visibleLocked.left}px`,
                      "--grab-y": `${visibleLocked.top}px`,
                      "--grab-bottom": `${visibleLocked.top + visibleLocked.height}px`,
                    } as CSSProperties
                  }
                >
                  <span className="wbb-grab-tag">{p.locked.selector || p.locked.tagName}</span>
                  <span className="wbb-grab-dim num">
                    {Math.round(p.locked.rect.width)} × {Math.round(p.locked.rect.height)}
                  </span>
                </div>
              </>
            ) : null}
          </div>
        ) : null}

        {/* ── ANNOTATE MODE OVERLAY ── */}
        {p.mode === "annotate" ? (
          <div
            ref={hitSurfaceRef}
            className="wbb-hit-surface"
            onPointerDown={(e) => {
              if (
                e.button !== 0 ||
                (e.target as Element).closest(".wbb-note-pop,.wbb-notes-drawer,.wbb-notes-pill,.wbb-ann-pin")
              ) {
                return;
              }
              const surface = e.currentTarget;
              const startRect = surface.getBoundingClientRect();
              const displayedScale = p.scale * (surface.currentCSSZoom || 1);
              const toLocal = (ev: { clientX: number; clientY: number }) => ({
                x: (ev.clientX - startRect.left) / displayedScale,
                y: (ev.clientY - startRect.top) / displayedScale,
              });
              const { x: x0, y: y0 } = toLocal(e);
              setDraftPin(null);
              regionDraggingRef.current = true;
              let latest = { x: x0, y: y0 };
              let rafId: number | null = null;
              const paintDraft = () => {
                rafId = null;
                const el = draftRegionElRef.current;
                if (!el) return;
                const left = Math.min(x0, latest.x) * p.scale;
                const top = Math.min(y0, latest.y) * p.scale;
                const width = Math.abs(latest.x - x0) * p.scale;
                const height = Math.abs(latest.y - y0) * p.scale;
                el.style.transform = `translate3d(${left}px, ${top}px, 0)`;
                el.style.width = `${width}px`;
                el.style.height = `${height}px`;
                el.dataset.visible = width > 2 || height > 2 ? "true" : "false";
              };
              const onMove = (ev: PointerEvent) => {
                latest = toLocal(ev);
                if (typeof requestAnimationFrame !== "function") {
                  paintDraft();
                } else if (rafId === null) {
                  rafId = requestAnimationFrame(paintDraft);
                }
              };
              const cleanupDrag = () => {
                if (rafId !== null) {
                  cancelAnimationFrame(rafId);
                  rafId = null;
                }
                regionDraggingRef.current = false;
                if (draftRegionElRef.current) draftRegionElRef.current.dataset.visible = "false";
                window.removeEventListener("pointermove", onMove);
                window.removeEventListener("pointerup", onUp);
                window.removeEventListener("pointercancel", onCancel);
                if (regionDragCleanupRef.current === cleanupDrag) regionDragCleanupRef.current = null;
              };
              // Strict pointercancel: abort drag cleanly without dropping a stray pin.
              const onCancel = () => {
                cleanupDrag();
              };
              const onUp = (ev: PointerEvent) => {
                cleanupDrag();
                const { x: x1, y: y1 } = toLocal(ev);
                const w = Math.abs(x1 - x0);
                const h = Math.abs(y1 - y0);
                if (w > 12 && h > 12) {
                  setDraftPin({
                    x: Math.min(x0, x1),
                    y: Math.min(y0, y1),
                    width: w,
                    height: h,
                    label: `${Math.round(w)} × ${Math.round(h)}`,
                  });
                } else {
                  const hoveredSel = hoverHitRef.current?.selector || p.hovered?.selector;
                  setDraftPin({
                    x: x0,
                    y: y0,
                    label: hoveredSel || `(${Math.round(x0)}, ${Math.round(y0)})`,
                    ...(hoveredSel ? { selector: hoveredSel } : {}),
                  });
                }
                setDraftNote("");
              };
              regionDragCleanupRef.current?.();
              regionDragCleanupRef.current = cleanupDrag;
              window.addEventListener("pointermove", onMove);
              window.addEventListener("pointerup", onUp);
              window.addEventListener("pointercancel", onCancel);
            }}
            onPointerMove={(e) => {
              if (regionDraggingRef.current || draftPin) return;
              const { x, y } = guestPoint(e.currentTarget, e, p.scale);
              p.onInspectHover(x, y);
            }}
          >
            {/* Existing annotations */}
            {pageNotes.map((note) => (
              <div key={note.id} className="wbb-ann-item">
                {note.width && note.height ? (
                  <div
                    className="wbb-ann-region"
                    style={{
                      left: note.x * p.scale,
                      top: note.y * p.scale,
                      width: note.width * p.scale,
                      height: note.height * p.scale,
                    }}
                  />
                ) : null}
                <button
                  type="button"
                  className="wbb-ann-pin num"
                  style={{
                    left: (note.x + (note.width ?? 0)) * p.scale,
                    top: note.y * p.scale,
                  }}
                  title={`${note.label}: ${note.note}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    setNotesOpen(true);
                  }}
                >
                  {note.number}
                </button>
              </div>
            ))}

            {/* Imperative active drag region (0 React re-renders per pointermove) */}
            <div ref={draftRegionElRef} className="wbb-ann-region is-draft" data-visible="false" />

            {/* Draft note popover */}
            {draftPin ? (
              <div
                className="wbb-note-pop"
                role="dialog"
                aria-label={t("browser.annotateSave")}
                style={{
                  left: Math.max(12, Math.min(draftPin.x * p.scale, (layerRef.current?.clientWidth ?? 600) - 296)),
                  top: Math.max(
                    12,
                    Math.min(
                      (draftPin.y + (draftPin.height ?? 0)) * p.scale + 10,
                      (layerRef.current?.clientHeight ?? 500) - 180,
                    ),
                  ),
                }}
              >
                <div className="wbb-note-pop-head">
                  <b className="ell">{draftPin.label}</b>
                  <button
                    type="button"
                    className="ibtn sm"
                    aria-label={t("common.close")}
                    onClick={() => setDraftPin(null)}
                  >
                    <Icon name="x" cls="xs" />
                  </button>
                </div>
                <textarea
                  ref={noteInputRef}
                  className="input"
                  rows={3}
                  value={draftNote}
                  placeholder={t("browser.annotatePlaceholder")}
                  onChange={(e) => setDraftNote(e.currentTarget.value)}
                  onKeyDown={(e) => {
                    if (
                      e.key === "Enter" &&
                      (e.metaKey || e.ctrlKey) &&
                      !e.nativeEvent.isComposing &&
                      draftNote.trim()
                    ) {
                      e.preventDefault();
                      p.onAddAnnotation({
                        x: draftPin.x,
                        y: draftPin.y,
                        ...(draftPin.width ? { width: draftPin.width } : {}),
                        ...(draftPin.height ? { height: draftPin.height } : {}),
                        label: draftPin.label,
                        ...(draftPin.selector ? { selector: draftPin.selector } : {}),
                        note: draftNote.trim(),
                      });
                      setDraftPin(null);
                      setDraftNote("");
                    }
                  }}
                />
                <div className="wbb-note-pop-foot">
                  {!isVirtualKb ? <span className="dim">⌘↵</span> : <span />}
                  <button
                    type="button"
                    className="btn sm primary"
                    disabled={!draftNote.trim()}
                    onClick={() => {
                      if (!draftNote.trim()) return;
                      p.onAddAnnotation({
                        x: draftPin.x,
                        y: draftPin.y,
                        ...(draftPin.width ? { width: draftPin.width } : {}),
                        ...(draftPin.height ? { height: draftPin.height } : {}),
                        label: draftPin.label,
                        ...(draftPin.selector ? { selector: draftPin.selector } : {}),
                        note: draftNote.trim(),
                      });
                      setDraftPin(null);
                      setDraftNote("");
                    }}
                  >
                    {t("browser.annotateSave")}
                  </button>
                </div>
              </div>
            ) : null}

            {/* Floating notes list chip & drawer rendered in dockHost so framed viewports never clip them */}
          </div>
        ) : null}

        {/* ── DRAW ON SCREENSHOT OVERLAY ── */}
        {p.mode === "draw" ? (
          <div className="wbb-draw-surface">
            {p.drawSnapshot ? (
              <img src={p.drawSnapshot.dataUrl} alt="" className="wbb-draw-backing" draggable={false} />
            ) : null}
            <canvas
              ref={canvasRef}
              className="wbb-draw-canvas"
              onPointerDown={(e) => {
                if (e.button !== 0) return;
                const r = e.currentTarget.getBoundingClientRect();
                drawRectRef.current = r;
                const pt = { x: e.clientX - r.left, y: e.clientY - r.top };
                try {
                  e.currentTarget.setPointerCapture(e.pointerId);
                } catch {
                  // Ignore synthetic pointer events without active pointer capture
                }
                activeStrokeRef.current = {
                  id: newId("s"),
                  tool: drawTool,
                  color: drawColor,
                  width: drawTool === "highlight" ? 4 : 3,
                  points: [pt],
                };
                scheduleDrawPaint();
              }}
              onPointerMove={(e) => {
                const active = activeStrokeRef.current;
                if (!active) return;
                const r = drawRectRef.current ?? e.currentTarget.getBoundingClientRect();
                const pt = { x: e.clientX - r.left, y: e.clientY - r.top };
                if (active.tool === "pen" || active.tool === "highlight") {
                  const last = active.points[active.points.length - 1];
                  if (last && Math.hypot(pt.x - last.x, pt.y - last.y) < 1.2) return;
                  active.points.push(pt);
                } else {
                  active.points = [active.points[0] as DrawPoint, pt];
                }
                scheduleDrawPaint();
              }}
              onPointerUp={() => {
                if (drawRafRef.current !== null) {
                  cancelAnimationFrame(drawRafRef.current);
                  drawRafRef.current = null;
                }
                drawRectRef.current = null;
                const finished = activeStrokeRef.current;
                activeStrokeRef.current = null;
                if (!finished) return;
                setStrokes((prev) => [...prev, finished]);
              }}
              onPointerCancel={() => {
                if (drawRafRef.current !== null) {
                  cancelAnimationFrame(drawRafRef.current);
                  drawRafRef.current = null;
                }
                drawRectRef.current = null;
                activeStrokeRef.current = null;
                paintDrawCanvas();
              }}
            />
          </div>
        ) : null}

        {/* ── FLOATING PILL DOCK + NOTES DRAWER (PORTALED TO FULL BROWSER BODY) ── */}
        {(() => {
          const floatingUi = (
            <>
              {p.mode === "annotate" ? (
                <>
                  <button
                    type="button"
                    className="wbb-notes-pill"
                    aria-expanded={notesOpen}
                    onClick={(e) => {
                      e.stopPropagation();
                      setNotesOpen((v) => !v);
                    }}
                  >
                    <Icon name="comment" cls="xs" />
                    <span>{t("browser.annotateNotes", { n: pageNotes.length })}</span>
                  </button>

                  {notesOpen ? (
                    <aside
                      className="wbb-notes-drawer"
                      aria-label={t("browser.annotateNotes", { n: pageNotes.length })}
                    >
                      <div className="wbb-notes-drawer-head">
                        <b>{t("browser.annotateNotes", { n: pageNotes.length })}</b>
                        {pageNotes.length > 0 ? (
                          <button type="button" className="link-btn" onClick={p.onClearAnnotations}>
                            {t("browser.annotateClear")}
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="ibtn sm"
                          aria-label={t("common.close")}
                          onClick={() => setNotesOpen(false)}
                        >
                          <Icon name="x" cls="xs" />
                        </button>
                      </div>
                      {pageNotes.length === 0 ? (
                        <p className="wbb-notes-empty">{t("browser.annotateEmpty")}</p>
                      ) : (
                        <ol className="wbb-notes-list">
                          {pageNotes.map((n) => (
                            <li key={n.id}>
                              <span className="wbb-note-badge num">{n.number}</span>
                              <div className="grow">
                                <b className="ell">{n.label}</b>
                                <p>{n.note}</p>
                              </div>
                              <button
                                type="button"
                                className="ibtn sm"
                                aria-label={t("browser.annotateDelete")}
                                onClick={() => p.onDeleteAnnotation(n.id)}
                              >
                                <Icon name="x" cls="xs" />
                              </button>
                            </li>
                          ))}
                        </ol>
                      )}
                    </aside>
                  ) : null}
                </>
              ) : null}

              <div
                ref={dockAnchorRef}
                className="wbb-dock-anchor"
                style={{ transform: `translate3d(calc(-50% + ${dockOffset.x}px), ${dockOffset.y}px, 0)` }}
              >
                {/* Single contextual companion bar above the main dock (never stacks 3 pills) */}
                {p.mode === "grab" && p.locked ? (
                  <div className="wbb-dock-locked">
                    <span className={`wbb-dock-locked-state${autoCopy ? " is-copied" : " is-locked"}`} role="status">
                      {autoCopy ? (
                        <Icon name="check" cls="xs" />
                      ) : (
                        <span className="wbb-dock-locked-dot" aria-hidden="true" />
                      )}
                      <span>{t(autoCopy ? "browser.dockStatusCopied" : "browser.dockStatusLocked")}</span>
                    </span>

                    <code className="wbb-dock-locked-sel ell" title={p.locked.selector || p.locked.tagName}>
                      {p.locked.selector || p.locked.tagName}
                    </code>

                    {p.locked.ancestors.length > 1 ? (
                      <>
                        <span className="wbb-dock-sep" aria-hidden="true" />
                        <fieldset className="wbb-dock-step" aria-label={t("browser.dockDomLevel")}>
                          <button
                            type="button"
                            className="wbb-dock-step-btn"
                            disabled={p.locked.depth >= p.locked.ancestors.length - 1}
                            aria-label={t("browser.dockParent")}
                            data-tip={t("browser.dockParent")}
                            data-kbd={isVirtualKb ? undefined : "↑"}
                            onClick={() => p.onWalkAncestor(1)}
                          >
                            <Icon name="arrowUp" cls="xs" />
                          </button>
                          <span className="wbb-dock-step-count num" aria-hidden="true">
                            {p.locked.depth + 1}/{p.locked.ancestors.length}
                          </span>
                          <button
                            type="button"
                            className="wbb-dock-step-btn"
                            disabled={p.locked.depth <= 0}
                            aria-label={t("browser.dockChild")}
                            data-tip={t("browser.dockChild")}
                            data-kbd={isVirtualKb ? undefined : "↓"}
                            onClick={() => p.onWalkAncestor(-1)}
                          >
                            <Icon name="arrowDown" cls="xs" />
                          </button>
                        </fieldset>
                      </>
                    ) : null}

                    <span className="wbb-dock-sep" aria-hidden="true" />

                    <button type="button" className="wbb-dock-unlock" onClick={p.onUnlock}>
                      <span>{t("browser.dockUnlock")}</span>
                      {!isVirtualKb ? <Kbd k="Esc" size="sm" /> : null}
                    </button>
                  </div>
                ) : p.mode === "draw" ? (
                  <div className="wbb-draw-bar" role="toolbar" aria-label={t("browser.dockDraw")}>
                    <div className="wbb-draw-tools">
                      {(
                        [
                          ["pen", "pen", "browser.drawPen"],
                          ["arrow", "arrowDiag", "browser.drawArrow"],
                          ["rect", "square", "browser.drawRect"],
                          ["highlight", "highlighter", "browser.drawHighlight"],
                        ] as const
                      ).map(([toolId, icon, labelKey]) => (
                        <button
                          key={toolId}
                          type="button"
                          className={`wbb-draw-tool${drawTool === toolId ? " is-active" : ""}`}
                          aria-pressed={drawTool === toolId}
                          aria-label={t(labelKey)}
                          data-tip={t(labelKey)}
                          onClick={() => setDrawTool(toolId)}
                        >
                          <Icon name={icon} cls="xs" />
                        </button>
                      ))}
                    </div>
                    <span className="wbb-dock-sep" aria-hidden="true" />
                    <div className="wbb-draw-colors">
                      {DRAW_COLORS.map((hex) => (
                        <button
                          key={hex}
                          type="button"
                          aria-label={hex}
                          aria-pressed={drawColor === hex}
                          className={`wbb-color-dot${drawColor === hex ? " is-active" : ""}`}
                          style={{ background: hex }}
                          onClick={() => setDrawColor(hex)}
                        />
                      ))}
                    </div>
                    <span className="wbb-dock-sep" aria-hidden="true" />
                    <button
                      type="button"
                      className="wbb-draw-act"
                      aria-label={t("browser.drawUndo")}
                      data-tip={t("browser.drawUndo")}
                      data-kbd={isVirtualKb ? undefined : "⌘Z"}
                      disabled={!strokes.length}
                      onClick={() => setStrokes((prev) => prev.slice(0, -1))}
                    >
                      <Icon name="undo" cls="xs" />
                    </button>
                    <button
                      type="button"
                      className="wbb-draw-act"
                      aria-label={t("browser.drawClear")}
                      data-tip={t("browser.drawClear")}
                      disabled={!strokes.length}
                      onClick={() => setStrokes([])}
                    >
                      <Icon name="trash" cls="xs" />
                    </button>
                  </div>
                ) : whisperHint ? (
                  <div className="wbb-dock-hint" role="status">
                    {whisperHint}
                  </div>
                ) : null}

                {/* Main floating capture pill */}
                <div className="wbb-dock" role="toolbar" aria-label={t("browser.grabElement")}>
                  <button
                    type="button"
                    className="wbb-dock-grip"
                    aria-label={t("browser.dockDrag")}
                    data-tip={t("browser.dockDrag")}
                    onPointerDown={(e) => {
                      if (e.button !== 0) return;
                      e.preventDefault();
                      const box = (p.dockHost ?? layerRef.current)?.getBoundingClientRect();
                      const maxX = box ? Math.max(80, box.width / 2 - 140) : 320;
                      const maxUp = box ? -(box.height - 110) : -400;
                      dragRef.current = {
                        id: e.pointerId,
                        x0: e.clientX,
                        y0: e.clientY,
                        ox: dockOffsetRef.current.x,
                        oy: dockOffsetRef.current.y,
                      };
                      let rafId: number | null = null;
                      const paintOffset = () => {
                        rafId = null;
                        const anchor = dockAnchorRef.current;
                        if (!anchor) return;
                        anchor.style.transform = `translate3d(calc(-50% + ${dockOffsetRef.current.x}px), ${dockOffsetRef.current.y}px, 0)`;
                      };
                      const onMove = (ev: PointerEvent) => {
                        const d = dragRef.current;
                        if (!d || ev.pointerId !== d.id) return;
                        dockOffsetRef.current = {
                          x: Math.max(-maxX, Math.min(maxX, d.ox + (ev.clientX - d.x0))),
                          y: Math.max(maxUp, Math.min(10, d.oy + (ev.clientY - d.y0))),
                        };
                        if (typeof requestAnimationFrame !== "function") {
                          paintOffset();
                        } else if (rafId === null) {
                          rafId = requestAnimationFrame(paintOffset);
                        }
                      };
                      const cleanupDrag = (commit: boolean) => {
                        if (rafId !== null) {
                          cancelAnimationFrame(rafId);
                          rafId = null;
                        }
                        dragRef.current = null;
                        window.removeEventListener("pointermove", onMove);
                        window.removeEventListener("pointerup", onUp);
                        window.removeEventListener("pointercancel", onUp);
                        if (dockDragCleanupRef.current === cancelCleanup) dockDragCleanupRef.current = null;
                        if (commit) {
                          paintOffset();
                          setDockOffset({ ...dockOffsetRef.current });
                        }
                      };
                      const cancelCleanup = () => cleanupDrag(false);
                      const onUp = (ev: PointerEvent) => {
                        if (dragRef.current?.id !== ev.pointerId) return;
                        cleanupDrag(true);
                      };
                      dockDragCleanupRef.current?.();
                      dockDragCleanupRef.current = cancelCleanup;
                      window.addEventListener("pointermove", onMove);
                      window.addEventListener("pointerup", onUp);
                      window.addEventListener("pointercancel", onUp);
                    }}
                  >
                    <Icon name="grip" cls="xs" />
                  </button>

                  {/* Segmented capture mode switcher */}
                  <fieldset ref={modeSeg.trackRef} className="seg wbb-dock-seg" aria-label={t("browser.dockModes")}>
                    <span ref={modeSeg.thumbRef} className="rm-seg-thumb" aria-hidden="true" />
                    <button
                      ref={modeSeg.setItemRef("grab")}
                      type="button"
                      className="wbb-dock-mode"
                      aria-pressed={p.mode === "grab"}
                      data-tip={t("browser.dockGrab")}
                      onClick={() => p.onModeChange("grab")}
                    >
                      <Icon name="inspect" cls="xs" />
                      <span>{t("browser.dockGrab")}</span>
                    </button>
                    <button
                      ref={modeSeg.setItemRef("annotate")}
                      type="button"
                      className="wbb-dock-mode"
                      aria-pressed={p.mode === "annotate"}
                      data-tip={t("browser.dockAnnotate")}
                      onClick={() => p.onModeChange("annotate")}
                    >
                      <Icon name="comment" cls="xs" />
                      <span>{t("browser.dockAnnotate")}</span>
                      {pageNotes.length > 0 ? <span className="wbb-dock-count num">{pageNotes.length}</span> : null}
                    </button>
                    <button
                      ref={modeSeg.setItemRef("draw")}
                      type="button"
                      className="wbb-dock-mode"
                      aria-pressed={p.mode === "draw"}
                      data-tip={t("browser.dockDraw")}
                      onClick={() => p.onModeChange("draw")}
                    >
                      <Icon name="pen" cls="xs" />
                      <span>{t("browser.dockDraw")}</span>
                    </button>
                  </fieldset>

                  <span className="wbb-dock-sep" aria-hidden="true" />

                  {/* Quick utility icon actions + Primary Agent handoff CTA */}
                  <div className="wbb-dock-acts">
                    <button
                      type="button"
                      className={`wbb-dock-icon-btn${copiedFlash ? " is-copied" : ""}`}
                      aria-label={copyLabel}
                      data-tip={copyLabel}
                      data-kbd={!isVirtualKb && p.mode === "grab" ? "C" : undefined}
                      disabled={!canCopy}
                      onClick={() => void handleCopyClick()}
                    >
                      <Icon name={copiedFlash ? "check" : "copy"} cls="sm" />
                    </button>
                    <button
                      type="button"
                      className="wbb-dock-icon-btn"
                      aria-label={secondaryActionLabel}
                      data-tip={secondaryActionLabel}
                      data-kbd={!isVirtualKb && p.mode === "grab" ? "S" : undefined}
                      disabled={p.mode === "draw" && !p.drawSnapshot}
                      onClick={() => void handleSecondaryActionClick()}
                    >
                      <Icon name={p.mode === "draw" ? "download" : "camera"} cls="sm" />
                    </button>
                    {p.canSendToAgent ? (
                      p.hasActiveAgent && p.onSendToActiveAgent ? (
                        <>
                          <button
                            type="button"
                            className="wbb-dock-send"
                            data-tip={t("computer.ann.sendActive")}
                            onClick={async () => {
                              const dataUrl = p.mode === "draw" ? await exportCompositeDrawing() : null;
                              p.onSendToActiveAgent?.(dataUrl);
                            }}
                          >
                            <Icon name="arrowUp" cls="xs" />
                            <span>{t("computer.ann.sendActive")}</span>
                          </button>
                          <button
                            type="button"
                            className="wbb-dock-icon-btn"
                            aria-label={t("browser.dockNewAgent")}
                            data-tip={t("browser.dockNewAgent")}
                            data-kbd={!isVirtualKb && p.mode === "grab" ? "A" : undefined}
                            onClick={() => void handleAgentClick()}
                          >
                            <Icon name="edit" cls="sm" />
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="wbb-dock-send"
                          data-tip={t("browser.sendToAgent")}
                          data-kbd={!isVirtualKb && p.mode === "grab" ? "A" : undefined}
                          onClick={() => void handleAgentClick()}
                        >
                          <Icon name="agent" cls="xs" />
                          <span>{t("browser.dockAgent")}</span>
                        </button>
                      )
                    ) : null}
                  </div>

                  <span className="wbb-dock-sep" aria-hidden="true" />

                  <button
                    type="button"
                    className="wbb-dock-close"
                    aria-label={t("browser.dockClose")}
                    data-tip={t("browser.dockClose")}
                    data-kbd={!isVirtualKb ? "Esc" : undefined}
                    onClick={p.onClose}
                  >
                    <Icon name="x" cls="sm" />
                  </button>
                </div>
              </div>
            </>
          );
          return p.dockHost ? createPortal(floatingUi, p.dockHost) : floatingUi;
        })()}
      </div>
    );
  },
);
