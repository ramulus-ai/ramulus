import { z } from "zod";
import { ScheduleCadence } from "../scheduling.ts";
import { PluginDigest, PluginLocalId, PluginRef } from "./values.ts";

// Persist only bounded controls for read-only change actions. Free text stays out of plans.
const controls = z.strictObject({
  installationId: PluginRef,
  actionId: PluginLocalId,
  input: z
    .record(
      z.string().regex(/^[a-z][A-Za-z0-9-]{0,47}$/),
      z.union([z.boolean(), z.int(), z.enum(["all", "staged", "unstaged"])]),
    )
    .refine((v) => Object.keys(v).length <= 32),
  maxRuns: z.int().min(1).max(24),
  hours: z.int().min(1).max(168),
});
export const PluginAutomationRequest = controls.extend({ scheduleId: PluginRef });
export type PluginAutomationRequest = z.infer<typeof PluginAutomationRequest>;
export const PluginTurnHookRequest = controls.extend({ agentId: PluginRef, hookId: PluginRef.optional() });
export type PluginTurnHookRequest = z.infer<typeof PluginTurnHookRequest>;

const action = {
  workspaceId: PluginRef,
  generation: z.int().positive(),
  origin: z.enum(["private", "builtin"]),
  entry: z.enum(["builtin", "script"]),
  digest: PluginDigest,
  title: z.string().min(1).max(128),
  lifetime: z.literal("host-session"),
  capability: z.literal("workspace.changes.read"),
  expiresAt: z.int().positive(),
};
const target = PluginAutomationRequest.extend({
  ...action,
  trigger: z.literal("automatic-success"),
  scheduleRevision: z.int().positive(),
  scheduleTitle: z.string().min(1).max(120),
  timeZone: z.string().min(1).max(100),
  cadence: ScheduleCadence,
  missedPolicy: z.enum(["skip", "catchup"]),
});
const turnHook = PluginTurnHookRequest.extend({
  ...action,
  trigger: z.literal("turn-end"),
  condition: z.literal("local-interactive-success"),
  executor: z.string().regex(/^[a-zA-Z0-9._:-]{1,128}$/),
  hookRevision: z.int().positive().optional(),
  entryRevision: z.int().positive().optional(),
});
function coherentHook(v: z.infer<typeof turnHook>) {
  return (
    (v.hookId === undefined) === (v.hookRevision === undefined) &&
    (v.hookId === undefined) === (v.entryRevision === undefined)
  );
}
const decision = {
  replacing: PluginRef.nullable(),
  handle: PluginRef,
  requestDigest: PluginDigest,
  confirmBefore: z.int().positive(),
};
export const PluginAutomationReview = target.extend(decision);
export type PluginAutomationReview = z.infer<typeof PluginAutomationReview>;
export const PluginTurnHookReview = turnHook.extend(decision).refine(coherentHook);
export type PluginTurnHookReview = z.infer<typeof PluginTurnHookReview>;

const subscription = {
  authorizationId: PluginRef,
  approvedAt: z.int().nonnegative(),
  remaining: z.int().min(0).max(24),
  status: z.enum(["armed", "paused", "expired", "spent"]),
};
export const PluginAutomation = target.extend({
  ...subscription,
  last: z.strictObject({ workRunId: PluginRef, runId: PluginRef, scheduledAt: z.int().nonnegative() }).nullable(),
});
export type PluginAutomation = z.infer<typeof PluginAutomation>;
export const PluginAutomations = z.array(PluginAutomation).max(64);
export const PluginTurnHook = turnHook
  .extend({
    ...subscription,
    last: z.strictObject({ turnId: PluginRef, runId: PluginRef, turnIndex: z.int().positive() }).nullable(),
  })
  .refine(coherentHook);
export type PluginTurnHook = z.infer<typeof PluginTurnHook>;
export const PluginTurnHooks = z.array(PluginTurnHook).max(64);
