import { memo, type ReactNode, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { getActiveCssZoom } from "../shell/context.ts";
import { FlipList } from "../shell/SidebarPrimitives.tsx";
import { TreeRowGap } from "../shell/TreeRow.tsx";

const WINDOW_THRESHOLD = 48;
const OVERSCAN = 6;
const INITIAL_ROWS = 24;

interface ListProps<T> {
  agents: readonly T[];
  layout: (agent: T) => string | null;
  selected: string | undefined;
  dragging: string | undefined;
  renderRow: (
    agent: T,
    index: number,
    placement: { rowKey: string | number; position?: number; total?: number },
  ) => ReactNode;
}

// A single scroller can contain many projects or worktrees. Finish all geometry
// reads before a jump commits any rows, even when crossing several lists at once.
type ReadWindow = (viewport: DOMRect) => (() => void) | undefined;
const scrollers = new WeakMap<HTMLElement, Set<ReadWindow>>();

function observeScroll(root: HTMLElement, read: ReadWindow) {
  let readers = scrollers.get(root);
  if (!readers) {
    readers = new Set();
    scrollers.set(root, readers);
    root.addEventListener("scroll", scrollWindows, { passive: true });
  }
  readers.add(read);
  return () => {
    readers.delete(read);
    if (readers.size === 0) {
      root.removeEventListener("scroll", scrollWindows);
      scrollers.delete(root);
    }
  };
}

function scrollWindows(this: HTMLElement) {
  const readers = scrollers.get(this);
  if (!readers) return;
  const viewport = this.getBoundingClientRect();
  const urgent: (() => void)[] = [];
  for (const read of readers) {
    const commit = read(viewport);
    if (commit) urgent.push(commit);
  }
  if (urgent.length)
    flushSync(() => {
      for (const commit of urgent) commit();
    });
}

// The parent replaces renderRow on data changes. While only the window moves,
// retained siblings need neither branch traversal nor fresh action handlers.
function Slot<T>({
  agent,
  index,
  rowKey,
  total,
  renderRow,
}: Pick<ListProps<T>, "renderRow"> & {
  agent: T;
  index: number;
  rowKey: string | number;
  total: number | undefined;
}) {
  return renderRow(agent, index, total === undefined ? { rowKey } : { rowKey, position: index + 1, total });
}
const RowSlot = memo(Slot) as typeof Slot;

// The first and last siblings stay real tree items (filter entry, Home and End).
// Each uniform line layout needs one live sample. A branch with its own animated
// contents is its own sample and is never replaced by a spacer.
function describe<T extends { id: string }>(agents: readonly T[], layout: ListProps<T>["layout"]) {
  const order = agents.map((agent) => agent.id).join("|");
  const samples = new Map<string, string>();
  const indices = new Map<string, number>();
  const keys = agents.map((agent, index) => {
    indices.set(agent.id, index);
    const key = layout(agent) ?? `branch:${agent.id}`;
    if (!samples.has(key)) samples.set(key, agent.id);
    return key;
  });
  return { order, samples, keys, indices, fixed: new Set(samples.values()) };
}

function indexAt(offsets: readonly number[], y: number) {
  let low = 0;
  let high = offsets.length - 1;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if ((offsets[mid + 1] ?? 0) <= y) low = mid + 1;
    else high = mid;
  }
  return low;
}

export function SidebarAgentList<T extends { id: string }>(props: ListProps<T>) {
  const { agents, layout, selected, dragging, renderRow } = props;
  const enabled = agents.length > WINDOW_THRESHOLD && typeof ResizeObserver !== "undefined";
  const list = useRef<FlipList>(null);
  const model = useMemo(() => (enabled ? describe(agents, layout) : null), [agents, layout, enabled]);
  const [sizes, setSizes] = useState(() => new Map<string, number>());
  const [range, setRange] = useState(() => ({
    start: 0,
    end: INITIAL_ROWS,
    guard: 2,
    retained: new Set<string>(),
    slots: new Map(agents.slice(0, INITIAL_ROWS).map((agent, i) => [agent.id, i])),
  }));
  const [keyboard, setKeyboard] = useState<string>();
  const offsets = useMemo(() => {
    const edges = [0];
    let top = 0;
    for (const key of model?.keys ?? []) {
      // Used only until the first layout measurement, before paint.
      top += sizes.get(key) ?? 44;
      edges.push(top);
    }
    return edges;
  }, [model, sizes]);

  const permanent = (id: string) =>
    model?.fixed.has(id) ||
    id === selected ||
    id === dragging ||
    id === keyboard ||
    id === agents[0]?.id ||
    id === agents.at(-1)?.id;

  const update = useEffectEvent((viewport: DOMRect, scrolled: boolean) => {
    const host = list.current?.element;
    if (!host || !model) return;
    const rect = host.getBoundingClientRect();
    if (!viewport.height || !rect.height) return;
    const zoom = getActiveCssZoom();
    const first = indexAt(offsets, (viewport.top - rect.top) / zoom);
    const last = indexAt(offsets, (viewport.bottom - rect.top) / zoom);
    const count = agents.length;
    const outside = rect.bottom <= viewport.top || rect.top >= viewport.bottom;
    if (outside && range.start === range.end) return;
    // Remeasuring after a sort must not inflate a freshly jumped window.
    // Extra arrivals would turn a single FLIP move into a bulk replacement.
    // A fractional trackpad movement after a scrollbar jump can stay within
    // the very same rows. Keep its one-row buffer until an edge actually moves.
    const guard = scrolled ? range.guard : 0;
    if (
      !outside &&
      (range.start === 0 || first >= range.start + guard) &&
      (range.end >= count || last < range.end - guard) &&
      range.end - range.start <= last - first + 2 * OVERSCAN + 3
    )
      return;

    const retained = new Set<string>();
    if (dragging) retained.add(dragging);
    const focused = host.ownerDocument.activeElement?.closest<HTMLElement>("[data-flip-key]");
    if (focused?.parentElement === host && focused.dataset.flipKey) retained.add(focused.dataset.flipKey);
    for (const row of host.querySelectorAll<HTMLElement>(
      ":scope > [data-flip-key] > .row:is(:active, .menu-open, [data-context-menu-open], [data-pressing], [data-drag-armed], [tabindex='0'])",
    )) {
      const id = row.parentElement?.dataset.flipKey;
      if (id) retained.add(id);
    }
    // A scrollbar jump needs a fresh screen in the current frame. Include
    // both edge rows and their immediate neighbours for fractional zoom.
    // Overlapping wheel/gesture steps keep the larger buffer.
    const jumped = first >= range.end || last < range.start;
    const margin = scrolled && jumped ? 1 : OVERSCAN;
    const start = outside ? 0 : Math.max(0, first - margin);
    const end = outside ? 0 : Math.min(count, last + margin + 1);
    // Reuse the DOM of leaves that just left the viewport. Transfer slots only
    // on scroll, never on sort or selection. Keep every live anchor by ID.
    const incoming = agents.slice(start, end);
    const needed = new Set(incoming.map((agent) => agent.id));
    const slots = new Map<string, number>();
    // Moving a keyed sibling across a focused control can briefly detach
    // the control itself. Recycle in order on each side of a live anchor.
    const anchors = [...retained].map((id) => model.indices.get(id) ?? -1).sort((a, b) => a - b);
    const free = new Map<number, number[]>();
    const pool = (index: number) => {
      const boundary = anchors.find((anchor) => anchor > index) ?? count;
      const available = free.get(boundary);
      if (available) return available;
      const created: number[] = [];
      free.set(boundary, created);
      return created;
    };
    let cursor = 0;
    for (const [id, slot] of range.slots) {
      cursor = Math.max(cursor, slot + 1);
      if (needed.has(id) || retained.has(id) || permanent(id)) slots.set(id, slot);
      else pool(model.indices.get(id) ?? -1).push(slot);
    }
    for (const [i, { id }] of incoming.entries()) {
      if (
        permanent(id) ||
        retained.has(id) ||
        range.retained.has(id) ||
        (start + i >= range.start && start + i < range.end)
      )
        continue;
      slots.set(id, pool(start + i).shift() ?? cursor++);
    }
    const next = { start, end, retained, slots, guard: Math.min(2, margin) };
    // A scrollbar jump can land entirely outside the previous window. Commit it
    // before paint. Normal wheel and touch movement can use the existing buffer.
    if (scrolled && !outside && (first < range.start || (last >= range.end && range.end < count)))
      return () => setRange(next);
    setRange(next);
  });

  const samples = model?.samples;
  useLayoutEffect(() => {
    const host = list.current?.element;
    const root = host?.closest<HTMLElement>(".sbb");
    if (!root || !host || !samples) return;
    const nodes = new Map(Array.from(host.children, (child) => [(child as HTMLElement).dataset.flipKey, child]));
    const measure = () => {
      const zoom = getActiveCssZoom();
      const next = new Map<string, number>();
      for (const [key, id] of samples) {
        const height = nodes.get(id)?.getBoundingClientRect().height;
        if (height) next.set(key, height / zoom);
      }
      if (next.size)
        setSizes((old) => (old.size === next.size && [...next].every(([key, h]) => old.get(key) === h) ? old : next));
      update(root.getBoundingClientRect(), false);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    for (let parent: Element | null = host; parent; parent = parent.parentElement?.closest(".sb-flip") ?? null) {
      observer.observe(parent);
    }
    for (const id of samples.values()) {
      const node = nodes.get(id);
      if (node) observer.observe(node);
    }
    const unsubscribe = observeScroll(root, (viewport) => update(viewport, true));
    measure();
    return () => {
      unsubscribe();
      observer.disconnect();
    };
  }, [samples]);

  const row = (agent: T, index: number) => {
    const key = range.slots.get(agent.id) ?? `id:${agent.id}`;
    return (
      <RowSlot
        key={key}
        rowKey={key}
        agent={agent}
        index={index}
        total={model ? agents.length : undefined}
        renderRow={renderRow}
      />
    );
  };
  if (!model) return <FlipList orderKey={agents.map((agent) => agent.id).join("|")}>{agents.map(row)}</FlipList>;

  const rows: ReactNode[] = [];
  const reveal = (index: number) => {
    const id = agents[index]?.id;
    if (!id) return;
    flushSync(() => setKeyboard(id));
    return (
      Array.from(list.current?.element?.children ?? [])
        .find((child) => (child as HTMLElement).dataset.flipKey === id)
        ?.querySelector<HTMLElement>(":scope > .row") ?? undefined
    );
  };
  // A scroll only visits the window and retained IDs. The index was built
  // when the sibling order or row layouts changed.
  const visible = new Set([0, agents.length - 1]);
  for (let i = range.start; i < Math.min(range.end, agents.length); i++) visible.add(i);
  for (const id of [...model.fixed, ...range.retained, selected, dragging, keyboard]) {
    const i = id === undefined ? undefined : model.indices.get(id);
    if (i !== undefined) visible.add(i);
  }
  let from = 0;
  for (const i of [...visible].sort((a, b) => a - b)) {
    const agent = agents[i];
    if (!agent) continue;
    if (i > from) {
      const start = from;
      // The trailing spacer can grow or shrink on every wheel step. Reuse
      // it only up to the same anchor, never across a focused tree item.
      const gapKey = start === range.end ? `gap:before:${agent.id}` : `gap:${start}`;
      rows.push(
        <TreeRowGap
          key={gapKey}
          height={(offsets[i] ?? 0) - (offsets[start] ?? 0)}
          reveal={(step) => reveal(step > 0 ? start : i - 1)}
        />,
      );
    }
    rows.push(row(agent, i));
    from = i + 1;
  }
  return (
    <FlipList ref={list} orderKey={model.order}>
      {rows}
    </FlipList>
  );
}
