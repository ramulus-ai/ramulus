import type { ComputerFrameAnchor, ComputerInputResult, ComputerTarget } from "@ramulus/core";
import { buttonCenter, completeButtons, type LiveControl } from "./live-context.ts";

type Point = { kind: "pointer_move" | "click"; name: string };
type Position = NonNullable<ReturnType<typeof buttonCenter>>;

// Only an operator's complete, unconditional list can start a move.
// Never use text from a window, a partial transcript or model output here.
export function explicitPoints(raw: string): Point[] | undefined {
  if (
    raw.length > 512 ||
    /[\p{Cc}\p{Cf}]|不要|别|勿|如果|除非|不对|改为|换成|取消|\b(?:not|never|cancel|stop|instead|if|unless|don't)\b/iu.test(
      raw,
    )
  )
    return;
  const parts = raw
    .trim()
    .replace(/[.。]$/u, "")
    .split(/\s*[,，]\s*/u);
  if (parts.length < 2 || parts.length > 8) return;
  const chinese = /^(?:请)?(?:先)?把(?:鼠标)?指针移到/u.test(parts[0] ?? "");
  const first = chinese
    ? /^(?:请)?(?:先)?把(?:鼠标)?指针移到\s*(\S+?)\s*按钮中心$/u
    : /^(?:please )?(?:first )?move the (?:pointer|cursor) to the center of (?:the )?(\S+) button$/iu;
  const next = chinese
    ? /^(?:然后|再|最后)(?:把(?:鼠标)?指针)?移到\s*(\S+?)\s*按钮中心$/u
    : /^(?:then |finally )?move (?:it |the (?:pointer|cursor) )?to the center of (?:the )?(\S+) button$/iu;
  const last = chinese
    ? /^(?:然后|再|最后)(?:单击|点击)\s*(\S+?)\s*按钮(?:一次)?$/u
    : /^(?:then |finally )?click (?:the )?(\S+) button(?: once)?$/iu;
  const result: Point[] = [];
  for (const [i, part] of parts.entries()) {
    const move = (i ? next : first).exec(part)?.[1];
    const name = move ?? (i === parts.length - 1 ? last.exec(part)?.[1] : undefined);
    if (!name || !/^[\p{L}\p{N}][\p{L}\p{N}_-]{0,31}$/u.test(name) || /[?？]|按钮|点击|单击|移到/u.test(name)) return;
    if (!move && result.at(-1)?.name !== name) return;
    result.push({ name, kind: move ? "pointer_move" : "click" });
  }
  return result;
}

// Keep unqualified lists, clicks and spoken instructions on their normal
// paths. Each independently executable clause must name one button center.
export function explicitMoves(raw: string) {
  const steps = explicitPoints(raw);
  if (
    !steps ||
    steps.some((s) => s.kind !== "pointer_move" || /不|禁止|否则|等到|直到|改成|只要|再说|停止/u.test(s.name)) ||
    new Set(steps.map((s) => s.name)).size !== steps.length
  )
    return;
  return steps;
}

function sweep(clause: string, initial: boolean) {
  // Both "top row left to right" and "from left to right across the top
  // row" must specify a single line and an explicit direction along it.
  const text = clause
    .toLowerCase()
    .replace(initial ? /^(?:先|first )\s*/u : /^(?:然后|再|then )\s*/u, "")
    .replace(/^从(左到右|右到左|上到下|下到上)(?:移过|经过|扫过)(.+)$/u, "$2从$1")
    .replace(/^([上下])(?:面|边)一([排行])从/u, "$1$2从")
    .replace(/^([左右])(?:面|边)一列从/u, "$1列从")
    .replace(/^from (left to right|right to left|top to bottom|bottom to top) across (?:the )?(.+)$/u, "$2 $1");
  const row = /^(?:([上下])(?:排|行)从(左到右|右到左)|(top|bottom) row (?:from )?(left to right|right to left))$/u.exec(
    text,
  );
  if (row)
    return {
      axis: 1 as const,
      last: row[1] === "下" || row[3] === "bottom",
      reverse: row[2] === "右到左" || row[4] === "right to left",
    };
  const column = /^(?:([左右])列从(上到下|下到上)|(left|right) column (?:from )?(top to bottom|bottom to top))$/u.exec(
    text,
  );
  if (column)
    return {
      axis: 0 as const,
      last: column[1] === "右" || column[3] === "right",
      reverse: column[2] === "下到上" || column[4] === "bottom to top",
    };
}

// Only stage a read-only prediction for an explicitly complete traversal.
// "All" takes its count from the same unsliced, protected control sample.
// Missing cells, extra buttons or uncertain centers retain ordinary planning.
export function gridPointIndices(clauses: string[], items: LiveControl[], bounds: ComputerTarget["bounds"]) {
  if (clauses.length !== 3) return;
  const group = completeButtons(items);
  if (!group || ![4, 6, 8].includes(group.size)) return;
  const subject = clauses[0] ?? "";
  const size = group.size;
  if (!/^(?:(?:窗口[里中]的?)?(?:所有|全部)的?按钮|all (?:the )?buttons(?: in the window)?)$/iu.test(subject)) {
    const count =
      /^(?:(?:窗口[里中]的)?([四六八468])个按钮|(?:the )?(four|six|eight|[468]) buttons(?: in the window)?)$/iu.exec(
        subject,
      );
    const total = count?.[1] ?? count?.[2]?.toLowerCase();
    if (!total) return;
    const stated = ["四", "four", "4"].includes(total) ? 4 : ["六", "six", "6"].includes(total) ? 6 : 8;
    if (stated !== size) return;
  }
  const first = sweep(clauses[1] ?? "", true);
  const second = sweep(clauses[2] ?? "", false);
  if (!first || !second || first.axis !== second.axis || first.last === second.last) return;
  const buttons = [...group];
  if (
    buttons.some((b) => !b.name || !buttonCenter(items, b.name, bounds)) ||
    Buffer.byteLength(buttons.map((b) => b.name).join("")) > 128
  )
    return;

  const across = first.axis === 1 ? 0 : 1;
  const levels = (axis: 0 | 1) => [...new Set(buttons.map((b) => b.center[axis]))].sort((a, b) => a - b);
  const lines = levels(first.axis);
  const cells = levels(across);
  if (
    lines.length !== 2 ||
    cells.length * 2 !== size ||
    [lines, cells].some((a) => a.some((p, i) => p - (a[i - 1] ?? -Infinity) <= 0.08))
  )
    return;
  const indices: number[] = [];
  for (const part of [first, second]) {
    const line = lines[part.last ? 1 : 0];
    for (const cell of part.reverse ? cells.toReversed() : cells) {
      const i = items.findIndex((b) => group.has(b) && b.center[part.axis] === line && b.center[across] === cell);
      if (i < 0) return;
      indices.push(i);
    }
  }
  return indices;
}

export interface OperatorMoves {
  steps: { kind: "pointer_move"; nx: number; ny: number }[];
  // The single writer checks after the previous receipt, then verifies
  // ownership and age one last time immediately before the IPC call.
  prepare(
    actor: string | undefined,
    index: number,
    action: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<() => void>;
}

export interface LivePoint {
  requestId: string;
  anchor: ComputerFrameAnchor;
  steps: Point[];
  callId?: string;
  /** Only the wait for a speculative view may be interrupted by arguments.
   * An already dispatched move must still settle on the single writer. */
  leading: AbortController;
  consumed: number;
  attempt?: {
    positions: Position[];
    receipts: ComputerInputResult["status"][];
    stopped?: string;
  };
}

export function resolvePoints(steps: Point[], items: LiveControl[] | undefined, bounds: ComputerTarget["bounds"]) {
  if (!items) return;
  const positions: Position[] = [];
  for (const step of steps) {
    const position = buttonCenter(items, step.name, bounds);
    if (!position) return;
    positions.push(position);
  }
  return positions;
}

export function samePositions(expected: Position[], current: Position[] | undefined) {
  return (
    current?.length === expected.length &&
    expected.every(({ nx, ny }, i) => current[i]?.nx === nx && current[i]?.ny === ny)
  );
}

export function matchesPoint(
  point: LivePoint,
  index: number,
  args: Record<string, unknown>,
  current: Position[] | undefined,
) {
  const attempt = point.attempt;
  const expected = attempt?.positions[index];
  const position = current?.[index];
  return (
    !!attempt &&
    !!expected &&
    !!position &&
    samePositions(attempt.positions, current) &&
    point.steps[index]?.kind === args.kind &&
    Object.keys(args).length === 3 &&
    typeof args.nx === "number" &&
    typeof args.ny === "number" &&
    Math.abs(args.nx - position.nx) <= Math.min(position.dx, expected.dx) &&
    Math.abs(args.ny - position.ny) <= Math.min(position.dy, expected.dy)
  );
}
