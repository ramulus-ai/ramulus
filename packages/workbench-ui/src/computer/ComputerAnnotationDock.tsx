// Computer frame annotation & callout dock sharing stroke/pin drawing primitives with BrowserCaptureDock.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useCssZoom, useShell } from "../shell/context.ts";
import { isShellResizing, subscribeShellResizing } from "../shell/resize-phase.ts";
import { newId } from "../state/ui-store.ts";
import {
  compositeAnnotatedImage,
  type DrawPinAnnotation,
  drawStrokeOnCtx,
} from "../workbench/browser/BrowserCaptureDock.tsx";
import type { DrawPoint, DrawStroke, DrawTool } from "../workbench/browser/types.ts";
import { sendVisualContextToAgent } from "../workbench/visual-context.ts";
import type { CursorHitResult } from "./GestureCursorEngine.tsx";
import { computerFrameRect } from "./viewport-geometry.ts";

const COMP_ANNOTATION_COLORS = ["#a33d3d", "#c97a26", "#2f6b55", "#286b45", "#242a26"] as const;

export interface ComputerPinItem extends DrawPinAnnotation {
  id: string;
  nx: number;
  ny: number;
  nw?: number | undefined;
  nh?: number | undefined;
  note: string;
  context?: CursorHitResult | null | undefined;
}

export interface ComputerAnnotationDockProps {
  sessionId: string;
  targetId?: string | null;
  geometryEpoch?: number | null;
  paneId?: string | undefined;
  targetLabel: string;
  workspaceId: string | null;
  activeAgentId: string | null;
  snapshot: { dataUrl: string; width: number; height: number } | null;
  onQueryHitTest(nx: number, ny: number): Promise<CursorHitResult | null>;
  onOpenCoPilot?: () => void;
  onClose(): void;
}

type AnnotationTool = "pin" | DrawTool;

export function ComputerAnnotationDock({
  sessionId,
  targetId = null,
  geometryEpoch = null,
  paneId,
  targetLabel,
  workspaceId,
  activeAgentId,
  snapshot,
  onQueryHitTest,
  onOpenCoPilot,
  onClose,
}: ComputerAnnotationDockProps) {
  const api = useShell();
  const t = useT();
  const cssZoom = useCssZoom();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const [stageSize, setStageSize] = useState({ w: 0, h: 0 });

  const [tool, setTool] = useState<AnnotationTool>("pin");
  const [color, setColor] = useState<string>(COMP_ANNOTATION_COLORS[0]);
  const [strokes, setStrokes] = useState<DrawStroke[]>([]);
  const [activeStroke, setActiveStroke] = useState<DrawStroke | null>(null);
  const [pins, setPins] = useState<ComputerPinItem[]>([]);
  const [draftPin, setDraftPin] = useState<{
    x: number;
    y: number;
    nx: number;
    ny: number;
    context: CursorHitResult | null;
  } | null>(null);
  const [draftNote, setDraftNote] = useState("");
  const [inspectedPinId, setInspectedPinId] = useState<string | null>(null);
  const [editingNote, setEditingNote] = useState<string | null>(null);
  const [sending, setSending] = useState(false);

  const inspectedPin = inspectedPinId ? (pins.find((p) => p.id === inspectedPinId) ?? null) : null;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (draftPin) setDraftPin(null);
        else if (inspectedPinId) {
          setInspectedPinId(null);
          setEditingNote(null);
        } else onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [draftPin, inspectedPinId, onClose]);

  useEffect(() => {
    const el = surfaceRef.current;
    if (!el) return;
    let pendingResize = false;
    const measure = () => {
      if (isShellResizing()) {
        pendingResize = true;
        return;
      }
      pendingResize = false;
      const r = el.getBoundingClientRect();
      const w = r.width / cssZoom;
      const h = r.height / cssZoom;
      if (w > 0 && h > 0) setStageSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    const stopShellResize = subscribeShellResizing((resizing) => {
      if (!resizing && pendingResize) measure();
    });
    return () => {
      ro.disconnect();
      stopShellResize();
    };
  }, [cssZoom]);

  const frameRect =
    snapshot && stageSize.w > 0 && stageSize.h > 0
      ? computerFrameRect(stageSize.w, stageSize.h, snapshot.width, snapshot.height, "fit", 1)
      : null;

  // biome-ignore lint/correctness/useExhaustiveDependencies: re-measure and redraw overlay canvas when backing snapshot or layout changes
  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const dpr = globalThis.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(rect.width * dpr));
    const h = Math.max(1, Math.round(rect.height * dpr));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, w, h);
    for (const s of strokes) drawStrokeOnCtx(ctx, s, dpr, dpr);
    if (activeStroke) drawStrokeOnCtx(ctx, activeStroke, dpr, dpr);
  }, [strokes, activeStroke, snapshot, frameRect?.width, frameRect?.height]);

  const exportComposite = useCallback(async (): Promise<string | null> => {
    if (!snapshot) return null;
    const rect = canvasRef.current?.getBoundingClientRect();
    return compositeAnnotatedImage({
      imageSrc: snapshot.dataUrl,
      imageWidth: snapshot.width,
      imageHeight: snapshot.height,
      cssWidth: rect?.width || snapshot.width,
      cssHeight: rect?.height || snapshot.height,
      strokes,
      pins,
    });
  }, [pins, snapshot, strokes]);

  const handleSend = async (preferActiveAgent: boolean) => {
    if (sending) return;
    setSending(true);
    try {
      const compositeUrl = await exportComposite();
      const lines = pins.map((p) => {
        const ctxPart = p.context ? ` · role=${p.context.role}, shape=${p.context.shape}` : "";
        return `#${p.number} (${p.nx.toFixed(3)}, ${p.ny.toFixed(3)})${ctxPart}: ${p.note}`;
      });
      if (!pins.length && strokes.length) {
        lines.push(`(${strokes.length} callout strokes drawn on frame)`);
      }
      const inComputerDest = api.ui.getState().dest === "computer";
      await sendVisualContextToAgent(
        api,
        {
          kind: "computer",
          sessionId,
          title: targetLabel,
          targetId,
          geometryEpoch,
          notes: lines.join("\n"),
          imageDataUrl: compositeUrl,
          imageWidth: snapshot?.width ?? null,
          imageHeight: snapshot?.height ?? null,
          fileName: `computer-annotation-${sessionId}.png`,
        },
        {
          workspaceId,
          targetAgentId: preferActiveAgent ? activeAgentId : null,
          paneId: paneId ?? null,
          stayInDrawer: Boolean(preferActiveAgent && activeAgentId && inComputerDest && onOpenCoPilot),
          ...(onOpenCoPilot ? { onDeliveredToActiveAgent: onOpenCoPilot } : {}),
        },
      );
      api.overlays.toast(t("computer.annotate.sent"), { kind: "ok" });
      onClose();
    } finally {
      setSending(false);
    }
  };

  const frameOffsetX = frameRect?.left ?? 0;
  const frameOffsetY = frameRect?.top ?? 0;

  return (
    <div className="comp-annot-layer" ref={surfaceRef} data-computer-swipe-lock="true">
      <div
        className="comp-annot-frame"
        style={
          frameRect
            ? { left: frameRect.left, top: frameRect.top, width: frameRect.width, height: frameRect.height }
            : { inset: 0 }
        }
      >
        {snapshot ? <img src={snapshot.dataUrl} alt="" className="comp-annot-backing" draggable={false} /> : null}

        <canvas
          ref={canvasRef}
          className="comp-annot-canvas"
          onPointerDown={async (e) => {
            if (e.button !== 0) return;
            const r = e.currentTarget.getBoundingClientRect();
            const x = (e.clientX - r.left) / cssZoom;
            const y = (e.clientY - r.top) / cssZoom;
            const cssW = r.width / cssZoom;
            const cssH = r.height / cssZoom;
            const nx = cssW > 0 ? Math.max(0, Math.min(1, x / cssW)) : 0.5;
            const ny = cssH > 0 ? Math.max(0, Math.min(1, y / cssH)) : 0.5;

            if (tool === "pin") {
              setInspectedPinId(null);
              setEditingNote(null);
              const context = await onQueryHitTest(nx, ny);
              setDraftPin({ x, y, nx, ny, context });
              setDraftNote("");
              return;
            }
            if (inspectedPinId) {
              setInspectedPinId(null);
              setEditingNote(null);
            }

            e.currentTarget.setPointerCapture?.(e.pointerId);
            setActiveStroke({
              id: newId("cs"),
              tool,
              color,
              width: tool === "highlight" ? 4 : 3,
              points: [{ x, y }],
            });
          }}
          onPointerMove={(e) => {
            if (!activeStroke) return;
            const r = e.currentTarget.getBoundingClientRect();
            const pt: DrawPoint = { x: (e.clientX - r.left) / cssZoom, y: (e.clientY - r.top) / cssZoom };
            setActiveStroke((prev) =>
              prev
                ? {
                    ...prev,
                    points:
                      prev.tool === "pen" || prev.tool === "highlight"
                        ? [...prev.points, pt]
                        : [prev.points[0] as DrawPoint, pt],
                  }
                : null,
            );
          }}
          onPointerUp={() => {
            if (!activeStroke) return;
            setStrokes((prev) => [...prev, activeStroke]);
            setActiveStroke(null);
          }}
          onPointerCancel={() => setActiveStroke(null)}
        />

        {/* Saved pins — tappable buttons so touch users can inspect, edit, or delete without hover */}
        {pins.map((pin) => {
          const isInspected = inspectedPinId === pin.id;
          return (
            <button
              key={pin.id}
              type="button"
              className={`comp-annot-pin num${isInspected ? " is-active" : ""}`}
              aria-label={`#${pin.number}: ${pin.note}`}
              aria-expanded={isInspected}
              style={{
                left: pin.x,
                top: pin.y,
                position: "absolute",
                pointerEvents: "auto",
                cursor: "pointer",
                zIndex: 21,
                padding: 0,
              }}
              title={pin.note}
              onPointerDown={(e) => {
                e.stopPropagation();
              }}
              onClick={(e) => {
                e.stopPropagation();
                setDraftPin(null);
                if (isInspected) {
                  setInspectedPinId(null);
                  setEditingNote(null);
                } else {
                  setInspectedPinId(pin.id);
                  setEditingNote(pin.note);
                }
              }}
            >
              {pin.number}
            </button>
          );
        })}
      </div>

      {/* Inspected pin popover (read, edit, or delete saved pin on touch & desktop) */}
      {inspectedPin && !draftPin ? (
        <div
          className="comp-annot-pop"
          role="dialog"
          aria-label={`#${inspectedPin.number}`}
          style={{
            left: Math.max(12, Math.min(frameOffsetX + inspectedPin.x, (surfaceRef.current?.clientWidth ?? 500) - 290)),
            top: Math.max(
              12,
              Math.min(frameOffsetY + inspectedPin.y + 14, (surfaceRef.current?.clientHeight ?? 400) - 188),
            ),
          }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <div className="comp-annot-pop-head">
            <span className="mono">
              #{inspectedPin.number} · ({inspectedPin.nx.toFixed(2)}, {inspectedPin.ny.toFixed(2)})
              {inspectedPin.context ? ` · ${inspectedPin.context.role}` : ""}
            </span>
            <button
              type="button"
              className="ibtn sm"
              aria-label={t("common.close")}
              onClick={() => {
                setInspectedPinId(null);
                setEditingNote(null);
              }}
            >
              <Icon name="x" cls="xs" />
            </button>
          </div>
          <textarea
            className="input"
            rows={2}
            value={editingNote ?? inspectedPin.note}
            placeholder={t("computer.annotate.notePlaceholder")}
            onChange={(e) => setEditingNote(e.currentTarget.value)}
          />
          <div className="comp-annot-pop-foot" style={{ gap: 6 }}>
            <button
              type="button"
              className="btn sm"
              onClick={() => {
                const targetId = inspectedPin.id;
                setPins((prev) =>
                  prev.filter((item) => item.id !== targetId).map((item, idx) => ({ ...item, number: idx + 1 })),
                );
                setInspectedPinId(null);
                setEditingNote(null);
              }}
            >
              <Icon name="trash" cls="xs" />
              <span>{t("common.delete")}</span>
            </button>
            <button
              type="button"
              className="btn sm primary"
              disabled={!(editingNote ?? inspectedPin.note).trim()}
              onClick={() => {
                const trimmed = (editingNote ?? inspectedPin.note).trim();
                if (!trimmed) return;
                const targetId = inspectedPin.id;
                setPins((prev) => prev.map((item) => (item.id === targetId ? { ...item, note: trimmed } : item)));
                setInspectedPinId(null);
                setEditingNote(null);
              }}
            >
              {t("computer.annotate.savePin")}
            </button>
          </div>
        </div>
      ) : null}

      {/* Draft pin popover */}
      {draftPin ? (
        <div
          className="comp-annot-pop"
          role="dialog"
          aria-label={t("computer.annotate.savePin")}
          style={{
            left: Math.max(12, Math.min(frameOffsetX + draftPin.x, (surfaceRef.current?.clientWidth ?? 500) - 290)),
            top: Math.max(
              12,
              Math.min(frameOffsetY + draftPin.y + 12, (surfaceRef.current?.clientHeight ?? 400) - 180),
            ),
          }}
        >
          <div className="comp-annot-pop-head">
            <span className="mono">
              ({draftPin.nx.toFixed(2)}, {draftPin.ny.toFixed(2)})
              {draftPin.context ? ` · ${draftPin.context.role}` : ""}
            </span>
            <button type="button" className="ibtn sm" aria-label={t("common.close")} onClick={() => setDraftPin(null)}>
              <Icon name="x" cls="xs" />
            </button>
          </div>
          <textarea
            className="input"
            rows={2}
            value={draftNote}
            placeholder={t("computer.annotate.notePlaceholder")}
            onChange={(e) => setDraftNote(e.currentTarget.value)}
          />
          <div className="comp-annot-pop-foot">
            <button
              type="button"
              className="btn sm primary"
              disabled={!draftNote.trim()}
              onClick={() => {
                if (!draftNote.trim()) return;
                setPins((prev) => [
                  ...prev,
                  {
                    id: newId("pin"),
                    number: prev.length + 1,
                    x: draftPin.x,
                    y: draftPin.y,
                    nx: draftPin.nx,
                    ny: draftPin.ny,
                    note: draftNote.trim(),
                    context: draftPin.context,
                  },
                ]);
                setDraftPin(null);
                setDraftNote("");
              }}
            >
              {t("computer.annotate.savePin")}
            </button>
          </div>
        </div>
      ) : null}

      {/* Floating Annotation Toolbar */}
      <div className="comp-annot-dock" role="toolbar" aria-label={t("computer.annotate.title")}>
        {(
          [
            ["pin", "pin", "computer.annotate.pin"],
            ["rect", "square", "computer.annotate.rect"],
            ["arrow", "arrowDiag", "computer.annotate.arrow"],
            ["pen", "pen", "computer.annotate.pen"],
            ["highlight", "highlighter", "computer.annotate.highlight"],
          ] as const
        ).map(([id, icon, key]) => (
          <button
            key={id}
            type="button"
            className={`comp-annot-tool${tool === id ? " is-active" : ""}`}
            aria-pressed={tool === id}
            onClick={() => setTool(id)}
          >
            <Icon name={icon} cls="xs" />
            <span>{t(key)}</span>
          </button>
        ))}

        <span className="comp-dock-sep" aria-hidden="true" />

        <div className="comp-annot-colors">
          {COMP_ANNOTATION_COLORS.map((hex) => (
            <button
              key={hex}
              type="button"
              aria-label={hex}
              aria-pressed={color === hex}
              className={`comp-color-dot${color === hex ? " is-active" : ""}`}
              style={{ background: hex }}
              onClick={() => setColor(hex)}
            />
          ))}
        </div>

        <span className="comp-dock-sep" aria-hidden="true" />

        <button
          type="button"
          className="ibtn sm"
          aria-label={t("computer.annotate.undo")}
          disabled={!strokes.length && !pins.length}
          onClick={() => {
            if (pins.length) {
              const removed = pins[pins.length - 1];
              if (removed && removed.id === inspectedPinId) {
                setInspectedPinId(null);
                setEditingNote(null);
              }
              setPins((p) => p.slice(0, -1));
            } else {
              setStrokes((s) => s.slice(0, -1));
            }
          }}
        >
          <Icon name="undo" cls="xs" />
        </button>
        <button
          type="button"
          className="ibtn sm"
          aria-label={t("computer.annotate.clear")}
          disabled={!strokes.length && !pins.length}
          onClick={() => {
            setStrokes([]);
            setPins([]);
            setInspectedPinId(null);
            setEditingNote(null);
          }}
        >
          <Icon name="trash" cls="xs" />
        </button>

        <span className="comp-dock-sep" aria-hidden="true" />

        {activeAgentId ? (
          <button type="button" className="btn sm primary" disabled={sending} onClick={() => void handleSend(true)}>
            <Icon name="agent" cls="xs" />
            <span>{t("computer.annotate.sendToAgent")}</span>
          </button>
        ) : null}
        <button
          type="button"
          className={`btn sm${!activeAgentId ? " primary" : ""}`}
          disabled={sending}
          onClick={() => void handleSend(false)}
        >
          <Icon name="edit" cls="xs" />
          <span>{t("computer.annotate.sendToNewAgent")}</span>
        </button>
        <button type="button" className="ibtn sm" aria-label={t("common.close")} onClick={onClose}>
          <Icon name="x" cls="xs" />
        </button>
      </div>
    </div>
  );
}
