import { z } from "zod";
import { pluginSourceLimits, validPluginPaths } from "./source-files.ts";
import {
  acceptsPluginValue,
  boundedJson,
  PluginDigest,
  PluginLocalId,
  PluginPath,
  PluginRef,
  PluginValueSchema,
} from "./values.ts";

export const PluginEffect = z.enum(["read", "localState", "workspaceWrite", "external", "background", "native"]);
export type PluginEffect = z.infer<typeof PluginEffect>;
export const PluginEffects = {
  "workspace.changes.read": "read",
  "workspace.directory.read": "read",
  "workspace.files.read": "read",
  "workspace.files.write": "workspaceWrite",
  "workspace.files.watch": "read",
  "workspace.diff.read": "read",
  "workspace.patch.propose": "read",
  "workspace.patch.apply": "workspaceWrite",
  "state.read": "read",
  "state.write": "localState",
  "model.request": "external",
  "agent.delegate": "external",
  "task.run": "native",
  "connector.call": "external",
  "git.pr.draft": "external",
  "git.stage": "workspaceWrite",
  "git.push": "external",
  "network.request": "external",
  "automation.target": "background",
  "browser.session": "native",
  "computer.window": "native",
  "tool.invoke": "native",
  "host.full": "native",
} as const satisfies Record<string, PluginEffect>;
export const PluginCapability = z.enum(Object.keys(PluginEffects) as (keyof typeof PluginEffects)[]);
export type PluginCapability = z.infer<typeof PluginCapability>;
export function isPluginMeasurement(
  capability: string | undefined,
): capability is "browser.session" | "computer.window" {
  return capability === "browser.session" || capability === "computer.window";
}
export const PluginSlot = z.enum([
  "palette",
  "workspace.panel",
  "selection",
  "conversation.result",
  "agent.action",
  "cli",
  "automation.target",
]);
export const PluginEntryKind = z.enum(["builtin", "script", "host", "web", "toolRef"]);
export type PluginEntryKind = z.infer<typeof PluginEntryKind>;
export const PluginContract = z.strictObject({
  sdkMajor: z.int().positive(),
  minSdkMinor: z.int().nonnegative(),
  hostApi: z.int().positive(),
  viewMajor: z.int().positive().optional(),
  stateVersion: z.int().positive(),
  features: z.array(PluginLocalId).max(64),
});
export type PluginContract = z.infer<typeof PluginContract>;
const uses = z.array(PluginCapability).max(32).refine(unique);
function unique<T>(items: readonly T[]) {
  return new Set(items).size === items.length;
}

const baseEntry = { id: PluginLocalId, requires: uses };
export const PluginEntry = z.discriminatedUnion("kind", [
  z.strictObject({ ...baseEntry, kind: z.literal("builtin"), id: z.literal("changes-ranking") }),
  z.strictObject({
    ...baseEntry,
    kind: z.literal("script"),
    path: PluginPath,
    export: z.string().regex(/^[a-zA-Z_$][\w$]{0,63}$/),
  }),
  z.strictObject({
    ...baseEntry,
    kind: z.literal("host"),
    path: PluginPath,
    stream: z.enum(["text", "items"]).optional(),
    service: z.literal(true).optional(),
    onRequest: z.literal(true).optional(),
    onEvent: z.literal(true).optional(),
    onResponse: z.literal(true).optional(),
    onUsage: z.literal(true).optional(),
  }),
  z.strictObject({ ...baseEntry, kind: z.literal("web"), path: PluginPath }),
  z.strictObject({ ...baseEntry, kind: z.literal("toolRef"), opRef: PluginLocalId }),
]);
export type PluginEntry = z.infer<typeof PluginEntry>;

/** The compiler and manifest decoder must agree before a tool can receive a model event. */
export function validPluginModelHook(
  tool: Pick<
    Extract<PluginEntry, { kind: "host" }>,
    "service" | "stream" | "onRequest" | "onEvent" | "onResponse" | "onUsage"
  >,
  input: PluginValueSchema,
  output: PluginValueSchema,
) {
  const count = Number(!!tool.onRequest) + Number(!!tool.onEvent) + Number(!!tool.onResponse) + Number(!!tool.onUsage);
  if (!count) return true;
  if (count !== 1 || tool.service || tool.stream) return false;
  if (!tool.onUsage && !tool.onEvent) return input.kind === "string" && output.kind === "string";
  if (input.kind !== "object" || output.kind !== "boolean") return false;
  const fields = input.properties;
  if (tool.onEvent)
    return (
      Object.keys(fields).length === 2 && fields.receivedBytes?.kind === "integer" && fields.updates?.kind === "integer"
    );
  return (
    Object.keys(fields).length === 3 &&
    fields.status?.kind === "string" &&
    fields.inputTokens?.kind === "optional" &&
    fields.inputTokens.inner.kind === "integer" &&
    fields.outputTokens?.kind === "integer"
  );
}
const data = z.unknown().refine((v) => boundedJson(v, 8, 8192, 256 * 1024));
export const PluginAction = z
  .strictObject({
    id: PluginLocalId,
    input: PluginValueSchema,
    output: PluginValueSchema,
    effects: z.array(PluginEffect).max(6).refine(unique),
    uses,
    optionalUses: uses,
    slots: z.array(PluginSlot).max(7).refine(unique),
    entries: z.array(PluginEntry).length(1),
    examples: z.array(z.strictObject({ input: data, output: data })).max(16),
  })
  .superRefine((action, ctx) => {
    const issue = (message: string) => ctx.addIssue({ code: "custom", message });
    const declared = [...action.uses, ...action.optionalUses];
    if (
      declared.includes("workspace.files.watch") &&
      (action.entries[0]?.kind !== "script" ||
        action.optionalUses.length ||
        !action.uses.includes("workspace.directory.read") ||
        action.uses.some(
          (c) => c !== "workspace.files.watch" && c !== "workspace.directory.read" && c !== "workspace.changes.read",
        ) ||
        action.effects.some((effect) => effect !== "read"))
    )
      issue("Watching workspace files requires a read-only directory action");
    if (
      declared.includes("git.stage") &&
      (action.entries[0]?.kind !== "script" ||
        action.optionalUses.length !== 1 ||
        !action.optionalUses.includes("git.stage") ||
        !action.uses.includes("workspace.patch.apply") ||
        !action.uses.includes("workspace.patch.propose") ||
        !action.uses.includes("workspace.files.read") ||
        action.uses.includes("workspace.files.write"))
    )
      issue("Staging requires an optional step after a single reviewed edit");
    if (
      declared.includes("git.push") &&
      (action.entries[0]?.kind !== "script" ||
        action.optionalUses.length !== 1 ||
        action.optionalUses[0] !== "git.push" ||
        action.uses.length !== 1 ||
        action.uses[0] !== "workspace.changes.read" ||
        action.slots.length !== 1 ||
        action.slots[0] !== "workspace.panel")
    )
      issue("Pushing requires a separate operator step on a local changes action");

    if (
      (declared.includes("network.request") || declared.some(isPluginMeasurement)) &&
      (action.entries.length !== 1 || action.entries[0]?.kind !== "toolRef")
    )
      issue("invalid_operation");
    if (declared.includes("host.full") || action.entries.some((entry) => entry.kind === "host")) {
      const [entry] = action.entries;
      if (
        action.entries.length !== 1 ||
        entry?.kind !== "host" ||
        !validPluginModelHook(entry, action.input, action.output) ||
        (entry.service &&
          (entry.stream ||
            action.slots.length ||
            action.input.kind !== "object" ||
            Object.keys(action.input.properties).length > 0)) ||
        (entry.stream === "items" && action.output.kind !== "array") ||
        (entry.stream === "text" && action.output.kind !== "string") ||
        entry.requires.length !== 1 ||
        entry.requires[0] !== "host.full" ||
        action.uses.length !== 1 ||
        action.uses[0] !== "host.full" ||
        action.optionalUses.length ||
        action.effects.length !== 1 ||
        action.effects[0] !== "native" ||
        action.slots.some((slot) => slot !== "agent.action" && slot !== "cli")
      )
        issue("invalid_host_action");
    }
    if (!unique(declared) || !unique(action.entries.map((e) => e.id))) issue("duplicate_declaration");
    if (declared.some((cap) => !action.effects.includes(PluginEffects[cap]))) issue("undeclared_effect");
    if (action.slots.includes("automation.target") && !action.uses.includes("automation.target"))
      issue("missing_automation");
    for (const entry of action.entries) {
      if (entry.requires.some((cap) => !declared.includes(cap))) issue("undeclared_capability");
      if (entry.kind === "toolRef") {
        const capability = entry.requires[0];
        if (
          (capability !== "tool.invoke" &&
            capability !== "connector.call" &&
            capability !== "network.request" &&
            !isPluginMeasurement(capability)) ||
          (isPluginMeasurement(capability) &&
            ((entry.opRef !== "width" && entry.opRef !== "height") ||
              action.output.kind !== "number" ||
              action.slots.length !== 1 ||
              action.examples.some(
                ({ output }) =>
                  typeof output !== "number" || !Number.isSafeInteger(output) || output < 1 || output > 65535,
              ))) ||
          entry.requires.length !== 1 ||
          action.uses.length !== 1 ||
          action.uses[0] !== capability ||
          action.optionalUses.length ||
          action.slots.some((slot) => slot !== "workspace.panel") ||
          action.input.kind !== "object" ||
          Object.keys(action.input.properties).length ||
          (action.output.kind !== "boolean" &&
            (capability === "tool.invoke" || (action.output.kind !== "number" && action.output.kind !== "string"))) ||
          action.effects.length !== 1
        )
          issue("invalid_operation");
      }
    }
    for (const example of action.examples) {
      if (!acceptsPluginValue(action.input, example.input) || !acceptsPluginValue(action.output, example.output))
        issue("invalid_example");
    }
  });
export type PluginAction = z.infer<typeof PluginAction>;

export const PluginIdentity = z.strictObject({
  publisherId: PluginRef,
  pluginId: PluginRef,
  version: z
    .string()
    .max(64)
    .regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/),
});
export type PluginIdentity = z.infer<typeof PluginIdentity>;
export const PluginFile = z.strictObject({
  path: PluginPath,
  bytes: z.int().min(0).max(pluginSourceLimits.fileBytes),
  sha256: PluginDigest,
  mediaType: z.string().regex(/^[a-z0-9.+-]{1,48}\/[a-z0-9.+-]{1,64}$/),
});
export const PluginManifest = z
  .strictObject({
    ...PluginIdentity.shape,
    format: z.literal(1),
    title: z.string().trim().min(1).max(128),
    license: z.string().min(1).max(128),
    origin: PluginIdentity.optional(),
    contract: PluginContract,
    uses,
    actions: z.array(PluginAction).min(1).max(64),
    files: z.array(PluginFile).max(pluginSourceLimits.files),
    lockDigest: PluginDigest.optional(),
    fixtures: z.array(PluginPath).max(32),
    locales: z.array(PluginPath).max(64),
    extensions: z.record(z.string().regex(/^[a-z0-9-]+\.[a-z0-9.-]+$/), data).optional(),
  })
  .superRefine((manifest, ctx) => {
    const issue = (message: string) => ctx.addIssue({ code: "custom", message });
    const paths = new Set(manifest.files.map((f) => f.path));
    // A file cannot also be a directory on a case-insensitive volume.
    // Reserve the manifest's own name before inspecting any payload path.
    const payload = new Set(["manifest.json", ...manifest.files.map((f) => f.path.toLowerCase())]);
    if (
      payload.size !== manifest.files.length + 1 ||
      [...payload].some((path) => {
        for (let slash = path.indexOf("/"); slash >= 0; slash = path.indexOf("/", slash + 1)) {
          if (payload.has(path.slice(0, slash))) return true;
        }
        return false;
      }) ||
      !validPluginPaths(manifest.files.map((f) => f.path)) ||
      manifest.files.reduce((sum, f) => sum + f.bytes, 0) > pluginSourceLimits.bytes
    )
      issue("invalid_payload");
    if (!unique(manifest.actions.map((a) => a.id))) issue("duplicate_action");
    if ([...manifest.fixtures, ...manifest.locales].some((path) => !paths.has(path))) issue("missing_file");
    for (const action of manifest.actions) {
      if ([...action.uses, ...action.optionalUses].some((cap) => !manifest.uses.includes(cap)))
        issue("undeclared_capability");
      if (action.entries.some((e) => e.kind === "builtin")) issue("reserved_entry");
      if (action.entries.some((entry) => "path" in entry && !paths.has(entry.path))) issue("missing_entry");
      if (
        !manifest.contract.viewMajor &&
        (action.entries.some((e) => e.kind === "web") ||
          action.slots.some((slot) => slot === "workspace.panel" || slot === "conversation.result"))
      )
        issue("missing_view_version");
    }
  });
export type PluginManifest = z.infer<typeof PluginManifest>;

export const PluginSupport = z.strictObject({
  protocol: z.literal(1),
  sdkMajor: z.int().positive(),
  sdkMinor: z.int().nonnegative(),
  hostApi: z.int().positive(),
  views: z.array(z.int().positive()).max(8),
  features: z.array(PluginLocalId).max(128),
  entries: z.array(PluginEntryKind).max(4),
  capabilities: uses,
});
export type PluginSupport = z.infer<typeof PluginSupport>;

export function compatiblePlugin(contract: PluginContract, host: PluginSupport | null, client: PluginSupport | null) {
  if (!host || !client) return false;
  return (
    contract.stateVersion === 1 &&
    client.sdkMajor === contract.sdkMajor &&
    client.sdkMinor >= contract.minSdkMinor &&
    client.hostApi === contract.hostApi &&
    host.sdkMajor === contract.sdkMajor &&
    host.sdkMinor >= contract.minSdkMinor &&
    host.hostApi === contract.hostApi &&
    contract.features.every((feature) => host.features.includes(feature) && client.features.includes(feature)) &&
    (contract.viewMajor === undefined ||
      (client.views.includes(contract.viewMajor) && host.views.includes(contract.viewMajor)))
  );
}

export const PluginDistribution = z.enum([
  "unknown",
  "app-store",
  "testflight",
  "play",
  "apk",
  "mac-store",
  "microsoft-store",
  "desktop",
  "web",
  "cli",
]);
export type PluginDistribution = z.infer<typeof PluginDistribution>;

/** A hard ceiling. A positive result still needs release, session, policy and resource checks. */
const entryLimits: Record<PluginDistribution, readonly PluginEntryKind[]> = {
  unknown: [],
  "app-store": ["builtin"],
  testflight: ["builtin"],
  play: ["builtin"],
  apk: ["builtin"],
  "mac-store": [],
  "microsoft-store": ["builtin"],
  desktop: ["builtin", "script", "web", "toolRef"],
  web: ["builtin", "script", "web"],
  cli: ["builtin", "script", "toolRef"],
};
/** Shipped functionality is narrower than the limits for individual future approvals above.
 * Only trusted launch or authentication adapters select a distribution. */
export function pluginRuntimePolicy(distributionId: PluginDistribution) {
  const direct = distributionId === "cli" || distributionId === "desktop" || distributionId === "web";
  const compiledFeatures: ("builtin" | "private-script")[] = ["builtin"];
  if (direct && entryLimits[distributionId].includes("script")) compiledFeatures.push("private-script");
  const capabilities: PluginCapability[] = ["workspace.changes.read"];
  if (compiledFeatures.includes("private-script"))
    capabilities.push(
      "workspace.directory.read",
      "workspace.files.read",
      "workspace.files.write",
      "workspace.files.watch",
      "workspace.diff.read",
      "workspace.patch.propose",
      "workspace.patch.apply",
      "git.stage",
      "model.request",
      "agent.delegate",
      "task.run",
      "git.pr.draft",
      "state.read",
      "state.write",
    );
  if (distributionId === "desktop" || distributionId === "cli") capabilities.push("git.push");

  if (direct && entryLimits[distributionId].includes("toolRef"))
    capabilities.push("tool.invoke", "connector.call", "network.request", "browser.session", "computer.window");
  return Object.freeze({
    distributionId,
    policyVersion: 1 as const,
    compiledFeatures: Object.freeze(compiledFeatures),
    capabilities: Object.freeze(capabilities),
  });
}

export interface PluginAdmission {
  distribution: PluginDistribution;
  approved: ReadonlySet<string>;
  granted: ReadonlySet<PluginCapability>;
  denied: ReadonlySet<PluginCapability>;
  explicit?: "web" | "toolRef";
  revoked: boolean;
}

export function selectPluginEntry(
  manifest: PluginManifest,
  actionId: string,
  host: PluginSupport | null,
  client: PluginSupport | null,
  policy: PluginAdmission,
) {
  const action = manifest.actions.find((a) => a.id === actionId);
  if (policy.revoked) return { status: "revoked" } as const;
  if (!host || !client || !action || !compatiblePlugin(manifest.contract, host, client))
    return { status: "incompatible_contract" } as const;
  if (action.uses.some((cap) => policy.denied.has(cap))) return { status: "permission_denied" } as const;
  const allowed = entryLimits[policy.distribution];
  const [entry] = action.entries;
  if (
    action.entries.length !== 1 ||
    !entry ||
    entry.kind === "builtin" ||
    !policy.approved.has(entry.id) ||
    !allowed.includes(entry.kind) ||
    !client.entries.includes(entry.kind) ||
    entry.kind !== (policy.explicit ?? "script")
  )
    return { status: "unsupported_channel" } as const;
  const needed = new Set([...action.uses, ...entry.requires]);
  if ([...needed].some((cap) => policy.denied.has(cap))) return { status: "permission_denied" } as const;
  if (
    !host.entries.includes(entry.kind) ||
    [...needed].some((cap) => !host.capabilities.includes(cap) || !client.capabilities.includes(cap))
  )
    return { status: "isolation_unavailable" } as const;
  const missing = [...needed].filter((cap) => !policy.granted.has(cap));
  return missing.length
    ? ({ status: "awaitingConsent", entry, missing } as const)
    : ({ status: "ready", entry } as const);
}
