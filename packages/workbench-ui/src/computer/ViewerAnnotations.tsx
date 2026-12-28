import type { ComputerStreamConnection } from "@ramulus/client";
import {
  type ComputerControlEnvelope,
  type ComputerLiveAnnotation,
  DEFAULT_COMPUTER_ANNOTATION_TTL_MS,
} from "@ramulus/core";
import { type RefObject, useEffect, useState } from "react";

type Mark = ComputerLiveAnnotation & { expires: number; view: string };
export type GuideUpdate = Extract<
  ComputerControlEnvelope,
  { type: "overlay.annotations.upsert" | "overlay.annotations.clear" }
>;

export function useViewerAnnotations(
  stream: RefObject<ComputerStreamConnection | null>,
  receive: RefObject<((update: GuideUpdate) => void) | null>,
  view: string | null,
  epoch: number,
) {
  const [marks, setMarks] = useState<Mark[]>([]);
  useEffect(() => {
    const conn = stream.current;
    if (!conn || !view) return;
    const announce = (active: boolean) =>
      void conn.sendControl({ type: "overlay.viewer", geometryEpoch: epoch, active }).catch(() => {});
    receive.current = (update) => {
      const now = Date.now();
      setMarks((previous) => {
        if (update.type === "overlay.annotations.clear") {
          return previous.filter((m) => m.expires > now && update.ids?.length && !update.ids.includes(m.id));
        }
        const next = new Map<string, Mark>();
        if (!update.replace) for (const m of previous) if (m.expires > now) next.set(m.id, m);
        for (const m of update.annotations) {
          if (m.geometryEpoch !== epoch) continue;
          next.delete(m.id);
          next.set(m.id, { ...m, view, expires: now + (m.ttlMs || DEFAULT_COMPUTER_ANNOTATION_TTL_MS) });
        }
        return [...next.values()].slice(-32);
      });
    };
    announce(true);
    return () => {
      receive.current = null;
      announce(false);
      setMarks([]);
    };
  }, [epoch, receive, stream, view]);

  useEffect(() => {
    if (!marks.length) return;
    const expires = Math.min(...marks.map((m) => m.expires));
    const timer = setTimeout(
      () => {
        const now = Date.now();
        setMarks((active) => active.filter((m) => m.expires > now));
      },
      Math.max(0, expires - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [marks]);
  return view ? marks.filter((m) => m.view === view && m.geometryEpoch === epoch) : [];
}

export function ViewerAnnotations({
  marks,
  width,
  height,
}: {
  marks: readonly ComputerLiveAnnotation[];
  width: number;
  height: number;
}) {
  if (!marks.length || width <= 0 || height <= 0) return null;
  return (
    <svg
      className="comp-viewer-guides"
      width="100%"
      height="100%"
      aria-hidden="true"
      viewBox={`0 0 ${width} ${height}`}
      strokeWidth={2.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      fill="none"
    >
      {marks.map((m) => {
        const x = m.nx * width;
        const y = m.ny * height;
        const w = Math.max(8, (m.nw ?? 0.08) * width);
        const h = Math.max(8, (m.nh ?? 0.08) * height);
        // Accept solid colors only. SVG paint servers can reference external resources.
        const color = /^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(m.color ?? "") ? m.color : "#ff6b35";
        switch (m.kind) {
          case "label": {
            const chars = Array.from(m.label ?? "");
            const limit = Math.max(1, Math.min(32, Math.floor((width - 28) / 14)));
            const text = chars.length > limit ? `${chars.slice(0, limit - 1).join("")}\u2026` : chars.join("");
            const size = Math.min(
              width,
              Math.max(44, 24 + Array.from(text).reduce((n, c) => n + (c.charCodeAt(0) > 255 ? 14 : 8), 0)),
            );
            return text ? (
              <g
                key={m.id}
                transform={`translate(${Math.min(x, width - size)} ${Math.max(0, Math.min(y, height - 30))})`}
              >
                <rect width={size} height={30} rx={15} fill="#182321" stroke={color} strokeWidth={2} />
                <text x={size / 2} y={20} fontSize={13} fontWeight={600} textAnchor="middle" fill="white">
                  {text}
                </text>
              </g>
            ) : null;
          }
          case "rect":
          case "highlight":
            return (
              <rect
                key={m.id}
                x={x}
                y={y}
                width={w}
                height={h}
                rx={8}
                stroke={color}
                fill={m.kind === "highlight" ? color : "none"}
                fillOpacity={0.27}
              />
            );
          case "arrow": {
            const tx = (m.toNx ?? Math.min(1, m.nx + 0.08)) * width;
            const ty = (m.toNy ?? Math.min(1, m.ny + 0.08)) * height;
            const angle = (Math.atan2(ty - y, tx - x) * 180) / Math.PI;
            return (
              <g key={m.id} stroke={color} strokeWidth={3}>
                <line x1={x} y1={y} x2={tx} y2={ty} />
                <path d="M-12 -7 L0 0 L-12 7" transform={`translate(${tx} ${ty}) rotate(${angle})`} />
              </g>
            );
          }
          case "confirm_ring":
          case "circle": {
            const ring = m.kind === "confirm_ring";
            const r = Math.min(ring ? 120 : 180, Math.max(ring ? 16 : 10, Math.max(w, h) / 2));
            return (
              <g key={m.id} stroke={color}>
                <circle cx={x} cy={y} r={r} fill={color} fillOpacity={ring ? 0 : 0.15} strokeOpacity={ring ? 0.4 : 1} />
                {ring && (
                  <circle
                    className="comp-guide-countdown"
                    cx={x}
                    cy={y}
                    r={r}
                    pathLength={1}
                    transform={`rotate(-90 ${x} ${y})`}
                    strokeDasharray="1 1"
                    style={{
                      animationDuration: `${m.confirmTimeoutMs ?? (m.ttlMs || DEFAULT_COMPUTER_ANNOTATION_TTL_MS)}ms`,
                    }}
                  />
                )}
              </g>
            );
          }
          default:
            return null;
        }
      })}
    </svg>
  );
}
