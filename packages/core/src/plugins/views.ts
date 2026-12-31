import { z } from "zod";
import { boundedJson, PluginLocalId, PluginRef, PluginText } from "./values.ts";

const label = z.string().min(1).max(256);
const key = z.string().min(1).max(256);
const tone = z.enum(["neutral", "info", "success", "warning", "danger"]);
const option = z.strictObject({ key, label });
const group = z.enum(["panel", "stack", "list"]);
// These controls suggest a destination. They cannot issue commands or carry
// arguments, handles, callbacks or an installation chosen by guest code.
const destination = PluginLocalId.refine((id) => id !== "open");
// A drawing is geometry, never an SVG document. Only the two renderers
// choose elements, paint values and attributes. Count each mark as a node.
const coordinate = z.number().min(-4096).max(4096);
const extent = z.number().positive().max(4096);
const shape = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("line"),
    x1: coordinate,
    y1: coordinate,
    x2: coordinate,
    y2: coordinate,
    stroke: tone.optional(),
    strokeWidth: z.number().positive().max(32).optional(),
  }),
  z.strictObject({
    kind: z.literal("rect"),
    x: coordinate,
    y: coordinate,
    width: extent,
    height: extent,
    rx: z.number().min(0).max(4096).optional(),
    fill: tone.optional(),
  }),
  z.strictObject({
    kind: z.literal("circle"),
    cx: coordinate,
    cy: coordinate,
    r: extent,
    fill: tone.optional(),
  }),
]);
const graphic = z.strictObject({
  kind: z.literal("svg"),
  key,
  width: extent.min(1),
  height: extent.min(1),
  "aria-label": PluginText.refine((text) => text.trim().length > 0),
  shapes: z.array(shape).min(1).max(128),
});
// Only inert, self-contained leaves may cross into the offline document.
const detailLeaves = [
  graphic,
  z.strictObject({ kind: z.literal("text"), key, text: PluginText }),
  z.strictObject({ kind: z.literal("badge"), key, label, tone }),
  z.strictObject({ kind: z.literal("notice"), key, text: PluginText, tone }),
  z.strictObject({
    kind: z.literal("meter"),
    area: z.enum(["staged", "unstaged"]).optional(),
    key,
    label: PluginText,
    value: z.number().nonnegative(),
    max: z.number().positive().optional(),
  }),
] as const;
const distinctKeys = (items: { key: string }[]) => new Set(items.map((item) => item.key)).size === items.length;
const pageItems = z.array(z.discriminatedUnion("kind", detailLeaves));
const rowDetail = pageItems.max(8).refine(distinctKeys);
const pageIdentity = { kind: z.literal("webView"), key, title: label, actionId: destination.optional() };
const section = z.strictObject({
  kind: z.literal("panel"),
  key,
  title: label,
  children: pageItems.min(1).max(32).refine(distinctKeys),
});
const sectionPage = z.strictObject({
  ...pageIdentity,
  layout: z.enum(["tabs", "grid"]).optional(),
  sections: z.array(section).min(1).max(16).refine(distinctKeys),
});
// The frame carries a fixed reference, never code. The Web client can ask
// separately for the compiled, isolated program of an active sample.
export const PluginPageProgram = z.strictObject({
  code: z
    .string()
    .min(1)
    .max(65536)
    .refine((code) => new TextEncoder().encode(code).length <= 65536),
});
export type PluginPageProgram = z.infer<typeof PluginPageProgram>;
const tablePage = z
  .strictObject({
    ...pageIdentity,
    program: z.literal("page.tsx").optional(),
    columns: z.array(label).min(1).max(16),
    rows: z
      .array(
        z
          .array(z.union([PluginText, z.number()]))
          .min(1)
          .max(16),
      )
      .max(100),
    details: z.array(rowDetail).max(100).optional(),
    chartColumn: z.int().nonnegative().max(15).optional(),
  })
  .refine(
    ({ columns, rows, details, chartColumn }) =>
      (!details || details.length === rows.length) &&
      (chartColumn === undefined || chartColumn < columns.length) &&
      rows.every(
        (row) =>
          row.length === columns.length &&
          (chartColumn === undefined || (typeof row[chartColumn] === "number" && row[chartColumn] >= 0)),
      ),
  );
export const PluginWebPage = z.union([tablePage, sectionPage]);
export type PluginWebPage = z.infer<typeof PluginWebPage>;

const leaf = z.discriminatedUnion("kind", [
  ...detailLeaves,
  z.strictObject({ kind: z.literal("button"), key, label, event: PluginRef }),
  z.strictObject({ kind: z.literal("actionLink"), key, label, actionId: destination }),
  z.strictObject({
    kind: z.literal("annotation"),
    key,
    label,
    excerpt: PluginText.refine((text) => !!text.trim()),
    line: z.int().positive().max(10000000).optional(),
    actionId: destination.optional(),
  }),
  z.strictObject({ kind: z.literal("toggle"), key, label, checked: z.boolean(), event: PluginRef }),
  z.strictObject({ kind: z.literal("input"), key, label, value: PluginText, event: PluginRef }),
  z.strictObject({
    kind: z.literal("select"),
    key,
    label,
    value: key,
    options: z.array(option).min(1).max(100),
    event: PluginRef,
  }),
  z.strictObject({
    kind: z.literal("table"),
    key,
    columns: z.array(label).min(1).max(16),
    rows: z.array(z.array(PluginText).max(16)).max(100),
  }),
  z.strictObject({ kind: z.literal("diff"), key, before: PluginText, after: PluginText }),
  z.strictObject({ kind: z.literal("progress"), key, label, value: z.number().min(0).max(1).optional() }),
]);
type PluginLeaf = z.infer<typeof leaf> | PluginWebPage;
export type PluginNode =
  | PluginLeaf
  | { kind: "panel"; key: string; title: string; children: PluginNode[] }
  | { kind: "stack" | "list"; key: string; children: PluginNode[] };

const node: z.ZodType<PluginNode> = z.lazy(() =>
  z.union([
    leaf,
    PluginWebPage,
    z.strictObject({ kind: z.literal("panel"), key, title: label, children: z.array(node).max(512) }),
    z.strictObject({ kind: group.exclude(["panel"]), key, children: z.array(node).max(512) }),
  ]),
);

function validTree(root: PluginNode) {
  let total = 0;
  let pages = 0;
  const events = new Set<string>();
  function visit(item: PluginNode, depth: number): boolean {
    if (depth > 12 || ++total > 512 || (item.kind === "panel") !== (depth === 1)) return false;
    if (item.kind === "svg") {
      total += item.shapes.length;
      return total <= 512 && depth < 12;
    }
    if (item.kind === "webView") {
      if (++pages > 4) return false;
      // Reserve the node and depth budget for the inline representation too.
      total--;
      return visit(pluginPageFallback(item), depth);
    }
    if ("event" in item) {
      if (events.has(item.event)) return false;
      events.add(item.event);
    }
    if ("children" in item) {
      return distinctKeys(item.children) && item.children.every((child) => visit(child, depth + 1));
    }
    if (item.kind === "select")
      return (
        item.options.some((o) => o.key === item.value) &&
        new Set(item.options.map((o) => o.key)).size === item.options.length
      );
    if (item.kind === "table") return item.rows.every((row) => row.length === item.columns.length);
    return true;
  }
  return visit(root, 1);
}

// A local redraw has its own callback namespace. No action, input, link,
// nested page or Host-issued event token may enter the offline document.
export const PluginPageTree = z
  .unknown()
  .refine((value) => boundedJson(value, 28, 8192, 256 * 1024))
  .pipe(node.refine(validTree))
  .refine(function local(item: PluginNode): boolean {
    switch (item.kind) {
      case "panel":
      case "stack":
      case "list":
        return item.children.every(local);
      case "toggle":
      case "button":
        return /^(0|[1-9]\d{0,2})$/.test(item.event) && Number(item.event) < 512;
      case "meter":
      case "text":
      case "progress":
      case "notice":
      case "badge":
      case "svg":
        return true;
      default:
        return false;
    }
  });

const frameIdentity = { instance: PluginRef, generation: z.int().positive(), revision: z.int().positive() };
export const PluginFrame = z
  .unknown()
  .refine((value) => boundedJson(value, 28, 8192, 256 * 1024))
  .pipe(
    z.strictObject({
      protocol: z.literal(1),
      ...frameIdentity,
      // Only the Host can mark a sample as suitable for the separate document.
      offlinePage: z.literal(true).optional(),
      root: node.refine(validTree),
    }),
  );
export type PluginFrame = z.infer<typeof PluginFrame>;
export function pluginPageContent(page: PluginWebPage): PluginNode {
  if ("sections" in page) {
    return {
      kind: "stack",
      key: "report",
      children: page.sections.map((part) => ({
        kind: "stack",
        key: part.key,
        children: [
          { kind: "text", key: "heading", text: part.title },
          ...part.children.map((item, i) => ({ ...item, key: String(i) })),
        ],
      })),
    };
  }
  const table: PluginNode = {
    kind: "table",
    key: "rows",
    columns: page.columns,
    rows: page.rows.map((row) => row.map(String)),
  };
  if (!page.details?.some((items) => items.length)) return table;
  const children: PluginNode[] = [table];
  page.details.forEach((items, index) => {
    if (!items.length) return;
    // Use the original row number too, since first-column values can repeat.
    const name = String(page.rows[index]?.[0] ?? "");
    children.push({
      kind: "stack",
      key: `row-${index}`,
      children: [
        { kind: "text", key: "row", text: `#${index + 1} · ${name.slice(0, 256)}` },
        ...items.map((item, i) => ({ ...item, key: String(i) })),
      ],
    });
  });
  return { kind: "stack", key: "report", children };
}

export function pluginPageFallback(page: PluginWebPage): PluginNode {
  return {
    kind: "stack",
    key: page.key,
    children: [
      page.actionId
        ? { kind: "actionLink", key: "action", label: page.title, actionId: page.actionId }
        : { kind: "text", key: "title", text: page.title },
      pluginPageContent(page),
    ],
  };
}

/** Adapt an already validated frame for a smaller renderer. A chart is
 * optional, its values and area are not. Never drop a control or event. */
export function presentPluginFrame(frame: PluginFrame, supported: ReadonlySet<string>) {
  function describe(item: z.infer<typeof pageItems>[number]) {
    return item.kind === "svg" ? { kind: "text" as const, key: item.key, text: item["aria-label"] } : item;
  }
  function visit(item: PluginNode): PluginNode | null {
    if (!supported.has(item.kind)) {
      if (item.kind === "webView") return visit(pluginPageFallback(item));
      if (item.kind === "svg" && supported.has("text")) return describe(item);
      if (item.kind === "annotation" && supported.has("text") && supported.has("stack"))
        return {
          kind: "stack",
          key: item.key,
          children: [
            { kind: "text", key: "label", text: item.label },
            { kind: "text", key: "excerpt", text: item.excerpt },
          ],
        };
      if (item.kind === "actionLink" && supported.has("text"))
        return { kind: "text", key: item.key, text: `${item.label} · ${item.actionId}` };
      if ((item.kind === "badge" || item.kind === "notice") && supported.has("text"))
        return { kind: "text", key: item.key, text: item.kind === "badge" ? item.label : item.text };
      if (item.kind !== "meter" || !supported.has("text")) return null;
      const area = item.area ? ` [${item.area}]` : "";
      const number = item.max === undefined ? String(item.value) : `${item.value} / ${item.max}`;
      return { kind: "text", key: item.key, text: `${item.label}${area} · ${number}` };
    }
    if (item.kind === "webView" && !supported.has("svg")) {
      if ("sections" in item)
        return { ...item, sections: item.sections.map((part) => ({ ...part, children: part.children.map(describe) })) };
      if (item.details) return { ...item, details: item.details.map((row) => row.map(describe)) };
    }
    if (!("children" in item)) return item;
    const children: PluginNode[] = [];
    for (const child of item.children) {
      const converted = visit(child);
      if (!converted) return null;
      children.push(converted);
    }
    return { ...item, children };
  }
  const root = visit(frame.root);
  if (!root) return null;
  // Converting a long label can exceed a text or frame limit.
  return PluginFrame.safeParse({ ...frame, root }).data ?? null;
}

export const PluginInput = z.strictObject({
  commandId: PluginRef,
  ...frameIdentity,
  event: PluginRef,
  value: z.union([z.boolean(), PluginText]).optional(),
});
export type PluginInput = z.infer<typeof PluginInput>;

/** Caller must independently authorize the instance and check the original command receipt. */
export function resolvePluginInput(frame: PluginFrame, input: PluginInput) {
  if (input.instance !== frame.instance || input.generation !== frame.generation || input.revision !== frame.revision)
    return null;
  const stack = [frame.root];
  while (stack.length) {
    const item = stack.pop();
    if (!item) break;
    if ("children" in item) stack.push(...item.children);
    if (!("event" in item) || input.event !== item.event) continue;
    switch (item.kind) {
      case "toggle":
        return typeof input.value === "boolean" ? item : null;
      case "input":
        return typeof input.value === "string" ? item : null;
      case "select":
        return item.options.some((o) => o.key === input.value) ? item : null;
      case "button":
        return input.value === undefined ? item : null;
    }
  }
  return null;
}

export const PluginDraftStatus = z.enum([
  "editing",
  "proposed",
  "queued",
  "checking",
  "building",
  "sampling",
  "ready",
  "failed",
  "cancelled",
  "superseded",
  "interrupted",
]);
/** Coarse, durable progress for an in-flight draft build. The build worker may
 * be replaced at any time, so this reports only bounded phase progress and an
 * ordering token. Detailed compiler output stays in the short-lived
 * diagnostic path. */
export const PluginDraftProgress = z
  .strictObject({
    phase: z.enum(["checking", "building", "sampling"]),
    /** A bounded, localizable sub-step. This is intentionally a key rather
     * than compiler text so progress can be persisted and safely shown after
     * reconnect or a Host restart. */
    detail: z.enum(["sources", "types", "sample", "finalizing"]).optional(),
    ordinal: z.int().nonnegative(),
    completed: z.int().min(0).max(3),
    total: z.literal(3),
  })
  .refine((value) => value.completed > 0 && value.completed <= value.total);
export type PluginDraftProgress = z.infer<typeof PluginDraftProgress>;
export const PluginRunStatus = z.enum([
  "queued",
  "running",
  "awaitingUser",
  "succeeded",
  "failed",
  "cancelled",
  "outcome_unknown",
]);
export const PluginInstallationStatus = z.enum(["active", "disabled", "quarantined", "removed", "needsAttention"]);
const eventIdentity = {
  seq: z.int().positive(),
  workspaceId: PluginRef,
  resourceId: PluginRef,
  revision: z.int().nonnegative(),
  commandId: PluginRef.optional(),
};
export const PluginEvent = z.discriminatedUnion("type", [
  z.strictObject({ ...eventIdentity, type: z.literal("plugin.draft.changed"), status: PluginDraftStatus }),
  z.strictObject({ ...eventIdentity, type: z.literal("plugin.preview.ready"), status: z.literal("ready") }),
  z.strictObject({
    ...eventIdentity,
    type: z.literal("plugin.installation.changed"),
    status: PluginInstallationStatus,
  }),
  z.strictObject({ ...eventIdentity, type: z.literal("plugin.run.changed"), status: PluginRunStatus }),
  z.strictObject({
    ...eventIdentity,
    type: z.literal("plugin.access.changed"),
    status: z.enum(["granted", "revoked", "expired"]),
  }),
]);
export type PluginEvent = z.infer<typeof PluginEvent>;
export const PluginProgress = z
  .strictObject({
    type: z.literal("plugin.progress"),
    runId: PluginRef,
    ordinal: z.int().nonnegative(),
    phase: z.enum(["editing", "checking", "building", "sampling", "running", "delivering"]),
    completed: z.int().nonnegative().optional(),
    total: z.int().positive().optional(),
  })
  .refine((e) =>
    e.total === undefined ? e.completed === undefined : e.completed !== undefined && e.completed <= e.total,
  );
export type PluginProgress = z.infer<typeof PluginProgress>;

export const PluginRunProgress = z
  .strictObject({
    phase: z.literal("running"),
    completed: z.int().min(0).max(1_000_000).optional(),
    total: z.int().min(1).max(1_000_000).optional(),
  })
  .refine((p) =>
    p.total === undefined ? p.completed === undefined : p.completed !== undefined && p.completed <= p.total,
  );
export type PluginRunProgress = z.infer<typeof PluginRunProgress>;
