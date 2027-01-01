import { createHash, randomUUID } from "node:crypto";
import {
  type PluginAction,
  type PluginCapability,
  type PluginEffect,
  PluginEffects,
  type PluginEntry,
} from "@ramulus/core";
import { CommandError } from "../command-error.ts";

export interface PluginScope {
  host: string;
  dataEpoch: string;
  workspace: string;
  principal: string;
  session: string;
  installation: string;
  generation: number;
  digest: string;
  policyEpoch: number;
  action: string;
  run: string;
}

export interface PluginAccess {
  scope: PluginScope;
  enabled: boolean;
  readOnly: boolean;
  action: PluginAction;
  entry: PluginEntry;
  /** Each set comes from a different trusted policy source. */
  channel: ReadonlySet<PluginCapability>;
  host: ReadonlySet<PluginCapability>;
  principal: ReadonlySet<PluginCapability>;
  delegated: ReadonlySet<PluginCapability>;
  granted: ReadonlySet<PluginCapability>;
}

export type DataClass = "sample" | "public" | "workspace" | "restricted" | "credential";
const levels: DataClass[] = ["sample", "public", "workspace", "restricted", "credential"];
export function combinePluginData(...inputs: DataClass[]): DataClass {
  let highest: DataClass = "sample";
  for (const input of inputs) {
    if (!levels.includes(input)) deny();
    if (levels.indexOf(input) > levels.indexOf(highest)) highest = input;
  }
  return highest;
}

export interface PluginIntent {
  capability: PluginCapability;
  purpose: string;
  resource: string;
  version: string;
  recipient?: string;
  account?: string;
  payloadDigest: string;
  dataClass: DataClass;
}

interface Lease {
  scope: PluginScope;
  binding: string;
  issuedAt: number;
  expires: number;
  approval?: string;
  confirmed: boolean;
}

function deny(code = "permission_denied"): never {
  throw new CommandError(code, "Plugin operation unavailable");
}

function entryKey(entry: PluginEntry) {
  return JSON.stringify([
    entry.id,
    entry.kind,
    entry.kind === "toolRef" ? entry.opRef : "path" in entry ? entry.path : null,
    entry.kind === "script" ? entry.export : null,
    entry.kind === "host" ? (entry.stream ?? null) : null,
    entry.kind === "host" && !!entry.service,
    entry.kind === "host" && !!entry.onRequest,
    entry.kind === "host" && !!entry.onEvent,
    entry.kind === "host" && !!entry.onResponse,
    entry.kind === "host" && !!entry.onUsage,
    entry.requires,
  ]);
}

function fingerprint(handle: string, { scope, entry }: PluginAccess, intent: PluginIntent, expires: number) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        handle,
        scope.host,
        scope.dataEpoch,
        scope.workspace,
        scope.principal,
        scope.session,
        scope.installation,
        scope.generation,
        scope.digest,
        scope.policyEpoch,
        scope.action,
        scope.run,
        entryKey(entry),
        intent.capability,
        intent.purpose,
        intent.resource,
        intent.version,
        intent.recipient ?? null,
        intent.account ?? null,
        intent.payloadDigest,
        intent.dataClass,
        expires,
      ]),
    )
    .digest("hex");
}

/** Read-only preflight for trusted resource choosers. Never authorizes dispatch. */
export function checkCapability(live: PluginAccess, cap: PluginCapability): PluginEffect {
  const effect = PluginEffects[cap];
  if (
    !live.enabled ||
    (cap === "git.push" &&
      (live.scope.principal !== "local-operator" ||
        live.entry.kind !== "script" ||
        live.action.uses.length !== 1 ||
        live.action.uses[0] !== "workspace.changes.read" ||
        live.action.optionalUses.length !== 1 ||
        live.action.optionalUses[0] !== "git.push")) ||
    live.action.id !== live.scope.action ||
    !live.action.entries.some((e) => e === live.entry || entryKey(e) === entryKey(live.entry)) ||
    ![...live.action.uses, ...live.action.optionalUses].includes(cap)
  )
    deny();
  for (const required of new Set([cap, ...live.action.uses, ...live.entry.requires])) {
    const requiredEffect = PluginEffects[required];
    if (
      !live.action.effects.includes(requiredEffect) ||
      (live.readOnly && requiredEffect !== "read") ||
      (live.entry.kind === "builtin" && required !== "workspace.changes.read") ||
      ![live.channel, live.host, live.principal, live.delegated, live.granted].every((set) => set.has(required))
    )
      deny();
  }
  return effect;
}
function enforce(live: PluginAccess, intent: PluginIntent): PluginEffect {
  const effect = checkCapability(live, intent.capability);
  if (combinePluginData(intent.dataClass) === "credential") deny();
  if (effect === "external") {
    if (!intent.recipient?.trim() || !intent.payloadDigest.trim()) deny();
    if (
      ["model.request", "agent.delegate", "git.pr.draft", "git.push"].includes(intent.capability) &&
      !intent.account?.trim()
    )
      deny();
  }
  return effect;
}

function isValidAt(lease: Lease, now: number) {
  return Number.isSafeInteger(now) && lease.issuedAt <= now && now < lease.expires;
}

/** Handles are local to a Host instance. A restart, revocation or scope change invalidates them. */
export class PluginBroker {
  readonly #leases = new Map<string, Lease>();
  readonly #now: () => number;
  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  get outstanding() {
    return this.#leases.size;
  }
  #active(handle: string) {
    const lease = this.#leases.get(handle);
    const now = this.#now();
    if (!lease || !isValidAt(lease, now)) {
      this.#leases.delete(handle);
      deny("consent_expired");
    }
    return lease;
  }

  issue(live: PluginAccess, intent: PluginIntent, ttl = 60_000) {
    const effect = enforce(live, intent);
    const now = this.#now();
    for (const [id, lease] of this.#leases) if (!isValidAt(lease, now)) this.#leases.delete(id);
    if (this.#leases.size >= 4096 || !Number.isSafeInteger(ttl) || ttl <= 0) deny("quota_exceeded");
    const expires = now + Math.min(ttl, 300_000);
    if (!Number.isSafeInteger(now) || !Number.isSafeInteger(expires)) deny("consent_expired");
    const handle = randomUUID();
    const binding = fingerprint(handle, live, intent, expires);
    const approval = effect === "read" || effect === "localState" ? undefined : binding;
    this.#leases.set(handle, {
      scope: { ...live.scope },
      binding,
      issuedAt: now,
      expires,
      ...(approval ? { approval } : {}),
      confirmed: !approval,
    });
    return { handle, expires, requestDigest: approval ?? null };
  }

  decide(
    handle: string,
    digest: string,
    approver: { kind: "human" | "agent" | "plugin"; authorized: boolean; session: string },
    approve: boolean,
  ) {
    const lease = this.#active(handle);
    if (
      approver.kind !== "human" ||
      !approver.authorized ||
      approver.session !== lease.scope.session ||
      !lease.approval ||
      lease.approval !== digest ||
      lease.confirmed
    )
      deny();
    if (!approve) this.#leases.delete(handle);
    else lease.confirmed = true;
  }

  /** Consume synchronously immediately before dispatch. An awaited preparation needs a fresh lease. */
  consume<T>(handle: string, resolve: () => PluginAccess, intent: PluginIntent, effect: () => T): T {
    const lease = this.#active(handle);
    if (!lease.confirmed) deny();
    // Retire before calling back into the authority or the adapter. A
    // failed recheck is final, even if the original scope later returns.
    this.#leases.delete(handle);
    const live = resolve();
    if (fingerprint(handle, live, intent, lease.expires) !== lease.binding) deny("scope_changed");
    enforce(live, intent);
    // Resolving live policy can cross the deadline or observe a clock reset.
    if (!isValidAt(lease, this.#now())) deny("consent_expired");
    return effect();
  }

  discard(handle: string) {
    this.#leases.delete(handle);
  }

  revoke(matches: (scope: Readonly<PluginScope>) => boolean) {
    let count = 0;
    for (const [id, lease] of this.#leases)
      if (matches(lease.scope)) {
        this.#leases.delete(id);
        count++;
      }
    return count;
  }
}
