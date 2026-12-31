import type { PluginAction, PluginRunProgress } from "@ramulus/core";

/** A service returned normally after its stop signal. This says nothing
 * about side effects the service may have performed before it stopped. */
export class ServiceStopped extends Error {}

/** The worker explicitly rejected a module during import or registration.
 * A lost process, a tool exception and a denied dispatch are not proof. */
export class TrustedLoadFailed extends Error {}

/** Host-created identity. Neither a client nor a plugin chooses its process. */
export interface TrustedCall {
  hostId: string;
  dataEpoch: string;
  operator: string;
  workspace: string;
  installation: string;
  generation: number;
  digest: string;
  action: PluginAction;
  input: unknown;
  program: string;
  signal: AbortSignal;
  /** Starts after the verified process and module are ready. The caller still limits total time. */
  invokeTimeoutMs?: number;
  serviceExpiresAt?: number;
  progress?: (value: PluginRunProgress) => void;
  check: () => void;
  /** Persist the intent before executing top-level code or a tool. */
  dispatch?: (stage: "loading" | "invoking", pid?: number) => void;
}
export type TrustedVersion = Pick<TrustedCall, "installation" | "generation" | "digest">;
export type TrustedModule = TrustedVersion & Pick<TrustedCall, "program" | "check" | "dispatch">;
export interface ServiceLease {
  title: string;
  runId: string;
  installationId: string;
  generation: number;
  actionId: string;
  expiresAt: number;
}

export interface TrustedUpdate
  extends Pick<TrustedCall, "hostId" | "dataEpoch" | "operator" | "workspace" | "installation" | "digest" | "check"> {
  /** Only after the whole candidate is ready, before publishing its route. */
  releaseServices?: () => Promise<void>;
  expectedGeneration: number;
  previousDigest: string;
  resolve: (version: TrustedVersion) => TrustedVersion & { program: string };
  starting: (version: TrustedVersion) => void;
}
export interface TrustedSwap {
  check: () => void;
  commit: () => void;
  discard: () => void;
}
export interface TrustedRuntime {
  stage(update: TrustedUpdate): Promise<TrustedSwap>;
  readonly identity: { version: string; digest: string; principal: string; bytes: number };
  execute(call: TrustedCall): Promise<unknown>;
  retire(workspace: string, installation?: string): void;
  close(): void;
}

export interface TrustedFailures {
  read(workspace: string, group: string): readonly number[];
  save(workspace: string, group: string, failures: number[]): void;
}

export const restartWindowMs = 300_000;

/** The group has exhausted its restart budget before any dispatch. A fresh
 * call can recheck it when the oldest of the three failures expires. */
export class TrustedRuntimeCooldown extends Error {
  readonly retryAt: number;
  constructor(retryAt: number) {
    super("host_cooldown");
    this.retryAt = retryAt;
  }
}

export function restartDelay(failures: readonly number[], now: number) {
  if (!Number.isSafeInteger(now) || now < 0 || failures.length > 3) throw Error("isolation_unavailable");
  const recent = failures
    .map((at) => {
      if (!Number.isSafeInteger(at) || at < 0 || at > now) throw Error("isolation_unavailable");
      return at;
    })
    .filter((at) => at > now - restartWindowMs)
    .sort((a, b) => a - b);
  const oldest = recent[0];
  if (oldest === undefined) return 0;
  if (recent.length === 3) {
    const retryAt = oldest + restartWindowMs;
    if (retryAt > 8_640_000_000_000_000) throw Error("isolation_unavailable");
    throw new TrustedRuntimeCooldown(retryAt);
  }
  return Math.max(0, (recent.at(-1) ?? 0) + (recent.length === 2 ? 5000 : 1000) - now);
}
