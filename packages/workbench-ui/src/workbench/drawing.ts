// Shared canvas primitives for browser captures, computer frames and image attachments.
export const DRAW_COLORS = ["#e5484d", "#f59e0b", "#2563eb", "#16a34a", "#18191c"] as const;

export type DrawTool = "pen" | "arrow" | "rect" | "highlight" | "ellipse";

export interface DrawPoint {
  x: number;
  y: number;
}

export interface DrawStroke {
  id: string;
  tool: DrawTool;
  color: string;
  width: number;
  points: DrawPoint[];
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
  } else if (stroke.tool === "ellipse") {
    ctx.beginPath();
    ctx.ellipse(
      ((p0.x + pLast.x) / 2) * ratioX,
      ((p0.y + pLast.y) / 2) * ratioY,
      (Math.abs(pLast.x - p0.x) * ratioX) / 2,
      (Math.abs(pLast.y - p0.y) * ratioY) / 2,
      0,
      0,
      Math.PI * 2,
    );
    ctx.stroke();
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
