import { z } from "zod";
import { boundedJson, PluginRef, PluginText } from "./values.ts";

const label = z.string().min(1).max(256);
const key = z.string().min(1).max(256);
const tone = z.enum(["neutral", "info", "success", "warning", "danger"]);
const option = z.strictObject({ key, label });
const group = z.enum(["panel", "stack", "list"]);
const leaf = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("text"), key, text: PluginText }),
  z.strictObject({ kind: z.literal("badge"), key, label, tone }),
  z.strictObject({ kind: z.literal("button"), key, label, event: PluginRef }),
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
  z.strictObject({
    kind: z.literal("meter"),
    area: z.enum(["staged", "unstaged"]).optional(),
    key,
    label: PluginText,
    value: z.number().nonnegative(),
    max: z.number().positive().optional(),
  }),
  z.strictObject({ kind: z.literal("notice"), key, text: PluginText, tone }),
  z.strictObject({ kind: z.literal("diff"), key, before: PluginText, after: PluginText }),
  z.strictObject({ kind: z.literal("progress"), key, label, value: z.number().min(0).max(1).optional() }),
]);
type PluginLeaf = z.infer<typeof leaf>;
export type PluginNode =
  | PluginLeaf
  | { kind: "panel"; key: string; title: string; children: PluginNode[] }
  | { kind: "stack" | "list"; key: string; children: PluginNode[] };

const node: z.ZodType<PluginNode> = z.lazy(() =>
  z.union([
    leaf,
    z.strictObject({ kind: z.literal("panel"), key, title: label, children: z.array(node).max(512) }),
    z.strictObject({ kind: group.exclude(["panel"]), key, children: z.array(node).max(512) }),
  ]),
);

function validTree(root: PluginNode) {
  let total = 0;
  const events = new Set<string>();
  function visit(item: PluginNode, depth: number): boolean {
    if (depth > 12 || ++total > 512 || (item.kind === "panel") !== (depth === 1)) return false;
    if ("event" in item) {
      if (events.has(item.event)) return false;
      events.add(item.event);
    }
    if ("children" in item) {
      return (
        new Set(item.children.map((child) => child.key)).size === item.children.length &&
        item.children.every((child) => visit(child, depth + 1))
      );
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

const frameIdentity = { instance: PluginRef, generation: z.int().positive(), revision: z.int().positive() };
export const PluginFrame = z
  .unknown()
  .refine((value) => boundedJson(value, 28, 8192, 256 * 1024))
  .pipe(z.strictObject({ protocol: z.literal(1), ...frameIdentity, root: node.refine(validTree) }));
export type PluginFrame = z.infer<typeof PluginFrame>;
/** Adapt an already validated frame for a smaller renderer. A chart is
 * optional, its values and area are not. Never drop a control or event. */
export function presentPluginFrame(frame: PluginFrame, supported: ReadonlySet<string>) {
  function visit(item: PluginNode): PluginNode | null {
    if (!supported.has(item.kind)) {
      if (item.kind !== "meter" || !supported.has("text")) return null;
      const area = item.area ? ` [${item.area}]` : "";
      const number = item.max === undefined ? String(item.value) : `${item.value} / ${item.max}`;
      return { kind: "text", key: item.key, text: `${item.label}${area} · ${number}` };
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
