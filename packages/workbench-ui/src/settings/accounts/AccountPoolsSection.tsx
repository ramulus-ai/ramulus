// Account Pools & Auto-Failover section + guided create/edit wizard.
import { type HostClient, HostRequestError } from "@ramulus/client";
import {
  type AccountExclusion,
  type AccountImpact,
  type AccountPool,
  type AccountPoolMember,
  type AccountPoolMemberTarget,
  type AccountPoolPolicy,
  type AccountPoolStrategy,
  type AccountTransferCategory,
  type AgentProfile,
  type ExecutorBinding,
  type ExecutorBindingScope,
  type ExecutorInfo,
  effectiveAccountBinding,
  type HostCredential,
  isExecutorCompatibleWithProvider,
  accountPoolMemberTargetKey as memberTargetKey,
  type Project,
  planAccountPool,
  poolModelCooldowns,
  previewAccountPool,
  quotaHeadroom,
  quotaWindowsForModel,
  type UsageExecutorQuota,
  uniqueActiveAccount,
  usageExecutorDisplayName,
  type Workspace,
} from "@ramulus/core";
import { useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { classifyUserError, formatUserError } from "../../errors.ts";
import { type T, useLocale, useT } from "../../i18n.tsx";
import { ExecLogo, Icon } from "../../icons.tsx";
import type { ShellApi } from "../../shell/api.ts";
import { Disclosure } from "../../ui/Disclosure.tsx";
import type { MenuItem } from "../../ui/overlays.tsx";
import {
  WizardFooter,
  WizardHead,
  WizardOptionCard,
  WizardOptionGroup,
  WizardRail,
  WizardStep,
  WizardToggleList,
  WizardToggleRow,
} from "../../ui/Wizard.tsx";
import { SetSection } from "../controls.tsx";
import { accountSearchProps } from "./account-center.ts";
import {
  accountLimits,
  exclusionLabel,
  quotaNativeAccount,
  quotaPercent,
  quotaResetTime,
  quotaSummary,
  quotaWindowLabel,
  quotaWindowScope,
  quotaWindowValue,
  remainingQuota,
} from "./account-quotas.ts";
import { bindingActions, bindingError } from "./binding-actions.ts";
import { PendingBindingReview, PendingPoolReview } from "./binding-review.ts";
import { PoolReviewNotices } from "./PoolReviewNotices.tsx";
import {
  missingCreationReceipt,
  PendingPoolCreation,
  poolCreateReviews,
  supportsCreationReceipt,
} from "./pool-create-review.ts";
import { reviewPoolChange } from "./pool-review.ts";
import { useAccountClock } from "./use-account-clock.ts";

function rawExecId(id: string): string {
  const idx = id.indexOf("~");
  if (idx < 0) return id;
  try {
    return decodeURIComponent(id.slice(idx + 1));
  } catch {
    return id.slice(idx + 1);
  }
}

function strategyLabel(t: T, strategy: AccountPoolStrategy): string {
  switch (strategy) {
    case "highest_headroom":
      return t("accounts.poolStrategyHeadroom");
    case "round_robin":
      return t("accounts.poolStrategyRoundRobin");
    default:
      return t("accounts.poolStrategyPriority");
  }
}

function execDisplayName(execId: string, executors: readonly ExecutorInfo[]): string {
  return executors.find((e) => rawExecId(e.id) === execId)?.name ?? usageExecutorDisplayName(execId);
}

function nativeAccountSubtitle(execId: string, executors: readonly ExecutorInfo[]): string {
  const ex = executors.find((e) => rawExecId(e.id) === execId);
  const activeAcct = uniqueActiveAccount(ex?.auth);
  return activeAcct?.email ?? activeAcct?.displayName ?? execDisplayName(execId, executors);
}

function describeTarget(
  target: AccountPoolMemberTarget,
  profiles: readonly AgentProfile[],
  credentials: readonly HostCredential[],
  t: T,
  explicitLabel?: string | null,
  executorId?: string,
  executors?: readonly ExecutorInfo[],
): { title: string; subtitle: string; kindLabel: string; profile: AgentProfile | null } {
  if (target.kind === "isolated_profile") {
    const prof = profiles.find((p) => p.id === target.profileId) ?? null;
    const title = explicitLabel?.trim() || prof?.name || target.profileId;
    const acct =
      prof?.lastAccountSummary?.email ??
      prof?.lastAccountSummary?.displayName ??
      prof?.authCredentialHint ??
      prof?.sourceHint ??
      "";
    return {
      title,
      subtitle: acct || t("accounts.poolMemberProfile"),
      kindLabel: t("accounts.poolMemberProfile"),
      profile: prof,
    };
  }
  if (target.kind === "host_credential") {
    const cred = credentials.find((c) => c.id === target.credentialId) ?? null;
    const title = explicitLabel?.trim() || cred?.label || target.credentialId;
    return {
      title,
      subtitle: cred ? `${cred.provider} · ${cred.hint}` : t("accounts.poolMemberApiKey"),
      kindLabel: t("accounts.poolMemberApiKey"),
      profile: null,
    };
  }
  const nativeTitle = explicitLabel?.trim() || t("accounts.poolMemberNativeDefault");
  const nativeSub =
    executorId && executors ? nativeAccountSubtitle(executorId, executors) : t("accounts.poolMemberNativeDefault");
  return {
    title: nativeTitle,
    subtitle: nativeSub,
    kindLabel: t("accounts.poolMemberNativeDefault"),
    profile: null,
  };
}

function memberLimits(
  member: AccountPoolMember,
  poolExecutor: string,
  prof: AgentProfile | null,
  executors: readonly ExecutorInfo[],
  quotas?: readonly UsageExecutorQuota[] | null,
) {
  if (quotas === null) return null;
  if (member.target.kind === "isolated_profile") {
    const targetProfileId = member.target.profileId;
    const matchedQuota = quotas?.find(
      (quota) =>
        quota.source !== "gateway_live" && quota.profileId === targetProfileId && quota.executor === poolExecutor,
    );
    return prof ? accountLimits(prof.lastAccountSummary, matchedQuota, prof) : null;
  }
  if (member.target.kind === "native_default") {
    const auth = executors.find((item) => rawExecId(item.id) === poolExecutor)?.auth;
    const active = uniqueActiveAccount(auth);
    if (!auth || !active) return null;
    const matchedQuota = quotas?.find(
      (q) =>
        q.executor === poolExecutor &&
        quotaNativeAccount(q, auth.accounts) === active &&
        q.profileId === null &&
        q.isActive &&
        q.gatewayLabel === null &&
        q.source !== "host_vault",
    );
    return accountLimits(active, matchedQuota);
  }
  return null;
}

function poolReason(reason: AccountExclusion, t: T) {
  if (reason === "subscription_unconfirmed") return t("accountPoolRecovery.paidPaused");
  if (reason === "transfer_consent") return t("accountChoice.needsConsent");
  return exclusionLabel(reason, t);
}

/** Model scope belongs to the preview only. It cannot select an executor model or schedule a probe. */
function poolPreviewModels(pool: AccountPool, executor: ExecutorInfo | undefined, profiles: readonly AgentProfile[]) {
  if (!executor?.accountLifecycle?.poolModelPreview) return [];
  const ids = new Set<string>();
  for (const row of poolModelCooldowns(pool)) if (row.model) ids.add(row.model);
  const native = uniqueActiveAccount(executor.auth);
  for (const { target } of pool.members) {
    const account =
      target.kind === "isolated_profile"
        ? profiles.find((row) => row.id === target.profileId)?.lastAccountSummary
        : target.kind === "native_default"
          ? native
          : undefined;
    for (const window of account?.rateLimits?.windows ?? []) {
      for (const id of window.modelIds ?? []) ids.add(id);
      if (!window.modelIds?.length && window.modelFamily === "spark") ids.add("spark");
    }
  }
  for (const model of executor.readiness.models) ids.add(model.id);
  return [...ids].filter((id) => id.trim() && id.length <= 512);
}

function PoolModelPreview({
  api,
  models,
  model,
  onSelect,
}: {
  api: ShellApi;
  models: readonly string[];
  model: string | null;
  onSelect: (value: string | null) => void;
}) {
  const t = useT();
  if (!models.length) return null;
  return (
    <button
      type="button"
      className="btn xs ghost acct-pool-preview"
      aria-haspopup="menu"
      onClick={(event) =>
        api.overlays.menu(
          event.currentTarget,
          [null, ...models].map((id) => ({
            label: id ?? t("accountPoolRecovery.ordinary"),
            checked: id === model,
            run: () => onSelect(id),
          })),
          { align: "start" },
        )
      }
    >
      <span>{t("accountPoolRecovery.previewModel", { model: model ?? t("accountPoolRecovery.ordinary") })}</span>
      <Icon name="chev" cls="xs" />
    </button>
  );
}

type PoolPreview = ReturnType<typeof previewAccountPool>;
type PoolCandidate = PoolPreview["candidates"][number];

// An eligible backup may still lack a quota reading or a health check.
// Every backup list refers to the same readings as its pool's member rows.
// Format each target once per render, including non-percentage windows.
function poolReadings(
  pool: AccountPool,
  profiles: readonly AgentProfile[],
  executors: readonly ExecutorInfo[],
  quotas: readonly UsageExecutorQuota[] | null | undefined,
  model: string | null,
  now: number,
  t: T,
  locale: string,
) {
  const read = (member: AccountPoolMember) => {
    const target = member.target;
    const profile = target.kind === "isolated_profile" ? profiles.find((item) => item.id === target.profileId) : null;
    const limits = memberLimits(member, pool.executor, profile ?? null, executors, quotas);
    return { limits, quota: limits && quotaSummary(t, locale, limits, model, now) };
  };
  const readings = new Map<string, ReturnType<typeof read>>();
  return (member: AccountPoolMember) => {
    const key = memberTargetKey(member.target);
    const existing = readings.get(key);
    if (existing) return existing;
    const result = read(member);
    readings.set(key, result);
    return result;
  };
}

type PoolReadings = ReturnType<typeof poolReadings>;

// The exclusion already explains a missing reading. Keep actual amounts and stale observations.
function displayQuota(quota: ReturnType<PoolReadings>["quota"], reason: PoolCandidate["excluded"]) {
  return reason === "unknown_quota" && quota?.missing ? null : quota;
}

function quotaRecheck(pool: AccountPool, member: AccountPoolMember, reading: PoolReadings, t: T) {
  const health = pool.health?.[member.id];
  if (!member.enabled || health?.status === "invalid" || !reading(member).quota?.expired) return null;
  const manual = health?.lastErrorCode === "probe_unconfirmed" || member.target.kind === "host_credential";
  return t(manual ? "accountPoolRecovery.manual" : "accountPoolRecovery.pending");
}

function missingObservation(pool: AccountPool, candidate: PoolCandidate, reading: PoolReadings, t: T) {
  if (candidate.billing === "subscription" && candidate.remaining === null) {
    const { quota } = reading(candidate.member);
    if (!quota || quota.missing) return t("accountChoice.unknownQuota");
  }
  if (pool.health?.[candidate.member.id]?.status !== "healthy") return t("usage.quotasStatusUnknown");
  return null;
}

function MemberCoverage({
  preview,
  reading,
  pool,
  member,
  title,
}: {
  preview: PoolPreview;
  reading: PoolReadings;
  pool: AccountPool;
  member: AccountPoolMember;
  title: (member: AccountPoolMember) => string;
}) {
  const t = useT();
  const simulation = preview.sources.find(({ source }) => source.member.id === member.id);
  if (!simulation) return null;
  const plan = pool.autoSwitchOnRateLimit ? simulation.rateLimit : simulation.authFailure;
  const enabled = pool.autoSwitchOnRateLimit || pool.autoSwitchOnAuthFailure;
  const summary = [
    ...(!pool.autoSwitchOnRateLimit || !plan.selected ? [t("accountChoice.endsOnLimit")] : []),
    t(enabled ? "accountChoice.backups" : "accountPoolRecovery.possible", { count: plan.eligible.length }),
    ...(enabled && plan.predicted ? [t("accountPoolRecovery.first", { name: title(plan.predicted.member) })] : []),
  ].join(" · ");
  const alternatives = plan.candidates.filter((item) => item.member.id !== member.id);
  if (!alternatives.length) return <span className="set-sub">{summary}</span>;
  return (
    <Disclosure summary={summary}>
      {alternatives.map((item) => (
        <div className="set-sub" key={item.member.id}>
          {title(item.member)} ·{" "}
          {item.excluded
            ? poolReason(item.excluded, t)
            : item.billing === "metered"
              ? t("accountChoice.paidFilter")
              : (quotaRecheck(pool, item.member, reading, t) ??
                missingObservation(pool, item, reading, t) ??
                t("accounts.poolStatusHealthy"))}
        </div>
      ))}
    </Disclosure>
  );
}

function MemberQuotaWindows({
  limits,
  model,
  now,
  title,
}: {
  limits: NonNullable<ReturnType<typeof memberLimits>>;
  model: string | null;
  now: number;
  title: string;
}) {
  const t = useT();
  const locale = useLocale();
  if ("status" in limits && (limits.status === "expired" || limits.status === "error")) return null;
  const applicable = new Set(quotaWindowsForModel(limits.windows, model));
  const windows = limits.windows.filter((window) => applicable.has(window));
  if (!windows.length || (windows.length === 1 && !limits.balanceDisplay)) return null;
  return (
    <Disclosure
      summary={
        <>
          {t("usage.quotasFilterWindows", { n: windows.length })}
          <span className="sr-only"> · {title}</span>
        </>
      }
    >
      {windows.map((window) => {
        const passed = window.resetsAt != null && window.resetsAt <= now;
        const value = quotaWindowValue(t, locale, window);
        const { remaining } = quotaHeadroom({ windows: [window] }, now, model);
        return (
          <div key={window.id} className="set-sub">
            {[
              window.group,
              quotaWindowLabel(t, window.label),
              quotaWindowScope(t, window),
              limits.stale && t("usage.quotasStatusStale"),
              value ?? (remaining !== null && !limits.stale && remainingQuota(t, locale, remaining)),
              remaining !== null && t("accountChoice.used", { value: quotaPercent(window.usedPercent, locale) }),
              passed
                ? t("usage.quotasResetPassed")
                : window.resetsAt != null &&
                  t("accountChoice.reset", { time: quotaResetTime(locale, window.resetsAt) }),
            ]
              .filter(Boolean)
              .join(" · ")}
          </div>
        );
      })}
    </Disclosure>
  );
}

function memberCooldown(
  pool: AccountPool,
  candidate: PoolCandidate,
  model: string | null,
  now: number,
  t: T,
  locale: string,
) {
  const { member, revision } = candidate;
  const health = pool.health?.[member.id];
  if (!member.enabled || health?.status === "invalid") return null;
  const scoped = poolModelCooldowns(pool, member.id, revision).filter((entry) => entry.model === model);
  const global = health?.status === "cooling_down";
  if (!global && !scoped.length) return null;
  const unconfirmed = health?.lastErrorCode === "probe_unconfirmed";
  const globalUntil = global ? (health.cooldownUntil ?? 0) : 0;
  const modelUntil = Math.max(0, ...scoped.map((entry) => entry.cooldownUntil));
  const until = Math.max(globalUntil, modelUntil);
  // A failed manual check must leave the provider's deadline visible. It allows
  // another check, but cannot clear a model-specific denial ahead of its reset.
  const pending = until <= now || (unconfirmed && modelUntil <= now);
  const manual = unconfirmed || member.target.kind === "host_credential";
  const cooling = until > now ? t("accounts.poolStatusCoolingDown", { time: quotaResetTime(locale, until) }) : null;
  const label = pending ? t(manual ? "accountPoolRecovery.manual" : "accountPoolRecovery.pending") : cooling;
  return {
    pending,
    label: scoped.length ? `${model ?? t("accountPoolRecovery.ordinary")} · ${label}` : label,
    deadline: pending ? cooling : null,
    // Clearing an account-wide wait leaves the member pending a fresh check.
    canClear: !pending && global && !scoped.length,
  };
}

type DraftMember = Omit<AccountPoolMember, "id"> & { id?: string };

// Keep the stored array intact: its order breaks ties and indexes the planner's candidates.
function priorityRows<T extends DraftMember>(members: readonly T[]) {
  return members.map((member, index) => ({ member, index })).sort((a, b) => a.member.priority - b.member.priority);
}

function nextPriority(members: readonly DraftMember[]) {
  return Math.min(Number.MAX_SAFE_INTEGER, Math.max(-1, ...members.map((member) => member.priority)) + 1);
}

function poolError(error: unknown, pool: AccountPool, actions: ReturnType<typeof bindingActions>, t: T) {
  const message = bindingError(error, t);
  if (!(error instanceof HostRequestError) || error.status !== 409 || error.code === "account_review_unsupported")
    return message;
  try {
    const current = actions.assertReviewCurrent(pool.executor).accountPools?.find((item) => item.id === pool.id);
    if (!current || current.configRevision === pool.configRevision) return message;
    const describe = (item: AccountPool) =>
      [
        item.name,
        strategyLabel(t, item.strategy),
        item.members.map((row) => row.label || actions.bindingName(row.target)).join(", "),
        item.autoSwitchOnRateLimit && t("accounts.poolAutoRateLimit"),
        item.autoSwitchOnAuthFailure && t("accounts.poolAutoAuth"),
      ]
        .filter(Boolean)
        .join(" · ");
    const previous = describe(pool);
    const latest = describe(current);
    return previous === latest ? message : [message, `${previous} → ${latest}`].join("\n");
  } catch {
    return message;
  }
}

function poolImpact(
  t: T,
  preview: AccountImpact,
  actions: ReturnType<typeof bindingActions>,
  bindings: readonly ExecutorBinding[],
  workspaces: readonly Workspace[],
) {
  const scopes = preview.affectedBindings.map((id) => {
    const row = bindings.find((item) => item.id === id);
    return row ? actions.scopeName(row.scope) : t("accountChoice.unknown");
  });
  const destinations = new Map(preview.fallbackBindings?.map((item) => [item.workspaceId, item.binding] as const));
  const affected = preview.affectedWorkspaces.map((id) => {
    const name = workspaces.find((item) => item.id === id)?.name ?? t("accountChoice.unknown");
    if (preview.action !== "removePool") return name;
    const target = destinations.get(id)?.target;
    const next = destinations.has(id) ? actions.bindingName(target) : t("accountChoice.unknown");
    return [`${name} → ${next}`, target?.kind === "host_credential" && t("accountChoice.cost")]
      .filter(Boolean)
      .join(" · ");
  });
  return [
    t("accountAction.poolImpact", {
      bindings: scopes.length,
      workspaces: affected.length,
      sessions: preview.affectedSessions.length,
      leases: preview.leasedSessions.length,
    }),
    scopes.length > 0 && [t("accountChoice.affected"), ...scopes].join(" · "),
    ...affected,
    preview.action === "removePool" && t("accountAction.poolRemoval"),
  ]
    .filter(Boolean)
    .join("\n");
}

interface PoolWizardProps {
  api: ShellApi;
  client: HostClient;
  executors: readonly ExecutorInfo[];
  profiles: readonly AgentProfile[];
  credentials: readonly HostCredential[];
  quotas?: readonly UsageExecutorQuota[] | null | undefined;
  projects?: readonly Project[];
  workspaces?: readonly Workspace[];
  bindings?: readonly ExecutorBinding[];
  existingPools?: readonly AccountPool[];
  existing?: AccountPool;
  preferred?: AccountPoolMemberTarget;
  initialExecutor?: string;
  initialPreviewModel?: string | null;
  close: () => void;
}

function AccountPoolWizard({
  api,
  client,
  executors,
  profiles,
  credentials,
  quotas,
  projects = [],
  workspaces = [],
  bindings = [],
  existingPools,
  existing,
  preferred,
  initialExecutor,
  initialPreviewModel,
  close,
}: PoolWizardProps) {
  const t = useT();
  const locale = useLocale();
  const isEdit = Boolean(existing);

  const executorChoices = useMemo(() => {
    const profileExecs = new Set(profiles.map((p) => p.executor));
    const map = new Map<string, { id: string; name: string; installed: boolean; hasProfiles: boolean }>();
    for (const ex of executors) {
      if (ex.kind !== "external") continue;
      const id = rawExecId(ex.id);
      const installed = ex.readiness.status !== "not-installed";
      if (!map.has(id)) {
        map.set(id, { id, name: ex.name, installed, hasProfiles: profileExecs.has(id) });
      }
    }
    for (const p of profiles) {
      if (!map.has(p.executor)) {
        map.set(p.executor, {
          id: p.executor,
          name: usageExecutorDisplayName(p.executor),
          installed: false,
          hasProfiles: true,
        });
      }
    }
    for (const fallback of [
      { id: "codex", name: "Codex" },
      { id: "claude", name: "Claude Code" },
      { id: "agy", name: "Antigravity" },
    ]) {
      if (!map.has(fallback.id)) {
        map.set(fallback.id, { ...fallback, installed: false, hasProfiles: profileExecs.has(fallback.id) });
      }
    }
    const preferredOrder = ["codex", "claude", "agy"];
    return [...map.values()].sort((a, b) => {
      const aActive = a.installed || a.hasProfiles ? 1 : 0;
      const bActive = b.installed || b.hasProfiles ? 1 : 0;
      if (aActive !== bActive) return bActive - aActive;
      const ai = preferredOrder.indexOf(a.id);
      const bi = preferredOrder.indexOf(b.id);
      if (ai >= 0 && bi >= 0) return ai - bi;
      if (ai >= 0) return -1;
      if (bi >= 0) return 1;
      return a.name.localeCompare(b.name);
    });
  }, [executors, profiles]);

  const defaultExecutor = existing?.executor ?? initialExecutor ?? executorChoices[0]?.id ?? "codex";

  const buildDefaultPoolName = (execId: string): string => {
    const agentName = executorChoices.find((e) => e.id === execId)?.name ?? execId;
    const base = t("accounts.poolDefaultName", { agent: agentName });
    const usedNames = new Set((existingPools ?? []).map((p) => p.name.trim().toLowerCase()));
    if (!usedNames.has(base.trim().toLowerCase())) return base;
    let suffix = 2;
    while (usedNames.has(`${base} ${suffix}`.trim().toLowerCase())) suffix += 1;
    return `${base} ${suffix}`;
  };

  const [step, setStep] = useState<0 | 1>(0);
  const shell = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const page = shell.current?.querySelector<HTMLElement>(`[data-pool-step="${step}"]`);
    if (!page) return;
    const frame = requestAnimationFrame(() => {
      if (shell.current?.contains(document.activeElement)) return;
      const heading = page.querySelector("h4");
      if (heading) {
        heading.tabIndex = -1;
        heading.focus({ preventScroll: true });
      }
      const body = page.closest<HTMLElement>(".dlg-b");
      if (body) body.scrollTop = 0;
    });
    return () => cancelAnimationFrame(frame);
  }, [step]);
  const [executor, setExecutor] = useState(defaultExecutor);
  const [previewChoice, setPreviewChoice] = useState<string | null>(initialPreviewModel ?? null);
  const [name, setName] = useState(() => existing?.name ?? buildDefaultPoolName(defaultExecutor));
  const [nameTouched, setNameTouched] = useState(Boolean(existing));
  const [memberQuery, setMemberQuery] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const lastMember = useRef<HTMLDivElement | null>(null);
  const restoreFocus = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const target = restoreFocus.current;
    restoreFocus.current = null;
    if (memberQuery || !target) return;
    const control = target.isConnected ? target : search.current;
    control?.focus({ preventScroll: true });
    if (!control) return;
    // Keep the dialog header still and the restored focus clear of the sticky footer.
    const body = control.closest<HTMLElement>(".dlg-b");
    if (!body) {
      control.scrollIntoView?.({ block: "nearest", behavior: "instant" });
      return;
    }
    const bounds = body.getBoundingClientRect();
    const footer = body.querySelector(".wiz-f")?.getBoundingClientRect();
    const bottom = Math.min(bounds.bottom, footer?.top ?? bounds.bottom);
    const rect = control.getBoundingClientRect();
    if (rect.top < bounds.top || rect.bottom > bottom)
      body.scrollTop += (rect.top + rect.bottom - bounds.top - bottom) / 2;
  }, [memberQuery]);
  const memberListId = useId();
  const [candidateLimit, setCandidateLimit] = useState(4);
  const [strategy, setStrategy] = useState<AccountPoolStrategy>(existing?.strategy ?? "priority");
  const [members, setMembers] = useState<DraftMember[]>(() => {
    if (existing) return existing.members.slice();
    return preferred
      ? [
          {
            target: preferred,
            enabled: true,
            priority: 0,
            label: describeTarget(preferred, profiles, credentials, t).title,
          },
        ]
      : [];
  });
  const [rateLimitRequested, setRateLimitRequested] = useState(existing?.autoSwitchOnRateLimit ?? true);
  const [autoAuth, setAutoAuth] = useState(existing?.autoSwitchOnAuthFailure ?? false);
  const [maxSwitches, setMaxSwitches] = useState(existing?.maxSwitchesPerTurn ?? 1);
  const [bindAsDefault, setBindAsDefault] = useState(false);
  const [pendingBinding, setPendingBinding] = useState<{
    pool: Pick<AccountPool, "id" | "name">;
    scope: ExecutorBindingScope;
    receipt?: PendingBindingReview;
  } | null>(null);
  const [creations] = useState(() => poolCreateReviews(api, client));
  const [pendingEdit, setPendingEdit] = useState<PendingPoolReview | PendingPoolCreation | null>(null);
  const [unresolved, setUnresolved] = useState(false);
  const [missingCreation, setMissingCreation] = useState(false);
  const [policy, setPolicy] = useState<AccountPoolPolicy | undefined>(existing?.policy);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const scope = policy?.scope;
  const scopeOptions: { scope: ExecutorBindingScope; label: string }[] = [
    { scope: { kind: "executor_default" }, label: t("perm.source.executor") },
    ...projects.map((project) => ({
      scope: { kind: "project" as const, projectId: project.id },
      label: `${t("history.seg.project")} · ${project.name}`,
    })),
    ...workspaces.map((workspace) => ({
      scope: { kind: "workspace" as const, workspaceId: workspace.id },
      label: `${t("history.seg.workspace")} · ${workspace.name}`,
    })),
  ];
  const matchesScope = (other: ExecutorBindingScope) => JSON.stringify(scope) === JSON.stringify(other);
  const scopeLabel = scopeOptions.find((option) => matchesScope(option.scope))?.label;
  const affected = existing
    ? scopeOptions.filter((option) =>
        bindings.some(
          (binding) =>
            binding.target.kind === "account_pool" &&
            binding.target.poolId === existing.id &&
            JSON.stringify(binding.scope) === JSON.stringify(option.scope),
        ),
      )
    : [];
  const previousBinding = effectiveAccountBinding(
    bindings,
    executor,
    scope?.kind === "workspace" ? scope.workspaceId : null,
    scope?.kind === "project"
      ? scope.projectId
      : scope?.kind === "workspace"
        ? workspaces.find((item) => item.id === scope.workspaceId)?.projectId
        : null,
  );
  const bindingContext = {
    api,
    targetClient: client,
    executors,
    bindings,
    profiles,
    credentials,
    pools: existingPools ?? [],
    projects,
    workspaces,
  };
  const defaults = bindingActions(bindingContext);
  const previousName = defaults.bindingName(previousBinding?.target);
  const executorInfo = executors.find((item) => rawExecId(item.id) === executor);
  const supported = isEdit
    ? defaults.supported(executor)
    : Boolean(
        executorInfo?.accountRoutingVersion && supportsCreationReceipt(executorInfo) && client.pools?.confirmCreate,
      );
  const origin = useRef({ owner: defaults.receipts, generation: defaults.receipts?.generation });
  const draft: AccountPool = {
    id: existing?.id ?? "preview",
    name,
    executor,
    strategy,
    createdAt: 0,
    updatedAt: 0,
    health: existing?.health ?? {},
    ...(existing ? { modelCooldowns: poolModelCooldowns(existing) } : {}),
    autoSwitchOnAuthFailure: autoAuth,
    // A shared login can serve a single-member pool only while failover is off.
    autoSwitchOnRateLimit: rateLimitRequested && (isEdit || members.length > 1),
    maxSwitchesPerTurn: maxSwitches,
    ...(policy ? { policy } : {}),
    members: members.map((member) => ({
      ...member,
      id: member.id ?? memberTargetKey(member.target),
    })),
  };
  const models = poolPreviewModels(draft, executorInfo, profiles);
  const previewModel = previewChoice && models.includes(previewChoice) ? previewChoice : null;
  const context = {
    model: previewModel,
    now: useAccountClock({ profiles, executors, quotas, pools: existingPools ?? (existing ? [existing] : undefined) }),
    native: uniqueActiveAccount(executorInfo?.auth),
    profile: (id: string) => profiles.find((profile) => profile.id === id),
    credential: (id: string) => credentials.find((credential) => credential.id === id),
    workspaceId: scope?.kind === "workspace" ? scope.workspaceId : undefined,
    projectId: scope?.kind === "project" ? scope.projectId : undefined,
  };
  const preview = previewAccountPool(draft, context);
  // Only default a new pool to an authorized route. Keep an explicit opt-out
  // across eligibility changes and preserve saved settings during an outage.
  const autoRateLimit = rateLimitRequested && (isEdit || preview.canSwitchOnRateLimit);
  const proposed = { ...draft, autoSwitchOnRateLimit: autoRateLimit };
  const reading = poolReadings(proposed, profiles, executors, quotas, previewModel, context.now, t, locale);
  const first = preview.predicted;
  const pausesAtLimit = !autoRateLimit || (first ? !preview.backup?.selected : !preview.canSwitchOnRateLimit);
  const title = (member: AccountPoolMember) =>
    describeTarget(member.target, profiles, credentials, t, member.label, executor, executors).title;
  const stalePolicy =
    policy &&
    (policy.paidFallbacks.some(
      (entry) =>
        !preview.candidates.some(
          (candidate) =>
            candidate.targetKey === `cred:${entry.credentialId}` &&
            candidate.revision === entry.revision &&
            candidate.billing === "metered",
        ),
    ) ||
      policy.contextTransfer.some(
        (entry) =>
          !preview.candidates.some(
            (candidate) =>
              candidate.targetKey === entry.targetKey &&
              candidate.revision === entry.revision &&
              candidate.organization,
          ),
      ));
  const unreachableSwitch =
    (autoRateLimit && !existing?.autoSwitchOnRateLimit && !preview.canSwitchOnRateLimit) ||
    (autoAuth && !existing?.autoSwitchOnAuthFailure && !preview.canSwitchOnAuthFailure);
  const consent = preview.candidates.filter(
    (candidate) =>
      candidate.member.enabled &&
      candidate.organization &&
      candidate.revision &&
      preview.candidates.some(
        (other) =>
          other.member.enabled &&
          candidate.identity !== other.identity &&
          other.organization === candidate.organization,
      ),
  );
  const resetAuthorizations = () => {
    setPolicy(
      (previous) => previous && { ...previous, paidFallbacks: [], contextTransfer: [], allowUnknownQuota: false },
    );
  };

  const selectedKeys = useMemo(() => new Set(members.map((m) => memberTargetKey(m.target))), [members]);

  const availableCandidates = useMemo(() => {
    const list: Array<ReturnType<typeof describeTarget> & { target: AccountPoolMemberTarget }> = [];
    for (const p of profiles) {
      if (p.executor !== executor) continue;
      const target: AccountPoolMemberTarget = { kind: "isolated_profile", profileId: p.id };
      if (selectedKeys.has(memberTargetKey(target))) continue;
      const info = describeTarget(target, profiles, credentials, t);
      list.push({ target, ...info });
    }
    const nativeTarget: AccountPoolMemberTarget = { kind: "native_default" };
    if (!selectedKeys.has(memberTargetKey(nativeTarget))) {
      list.push({
        target: nativeTarget,
        title: t("accounts.poolMemberNativeDefault"),
        subtitle: nativeAccountSubtitle(executor, executors),
        kindLabel: t("accounts.poolMemberNativeDefault"),
        profile: null,
      });
    }
    for (const cred of credentials) {
      if (!isExecutorCompatibleWithProvider(executor, cred.provider, cred.kind, cred.baseUrl)) continue;
      const target: AccountPoolMemberTarget = { kind: "host_credential", credentialId: cred.id };
      if (selectedKeys.has(memberTargetKey(target))) continue;
      const info = describeTarget(target, profiles, credentials, t);
      list.push({ target, ...info });
    }
    return list;
  }, [credentials, executor, executors, profiles, selectedKeys, t]);
  const needle = memberQuery.trim().toLocaleLowerCase(locale);
  const matches = (target: AccountPoolMemberTarget, info: ReturnType<typeof describeTarget>) => {
    if (!needle) return true;
    const account = target.kind === "native_default" ? context.native : info.profile?.lastAccountSummary;
    return [
      info.title,
      info.subtitle,
      info.kindLabel,
      info.profile?.name,
      target.kind === "host_credential" ? credentials.find((row) => row.id === target.credentialId)?.label : null,
      account?.displayName,
      account?.orgOrWorkspace,
      account?.organizationId,
      account?.provider,
      executorInfo?.name,
    ].some((text) => text?.toLocaleLowerCase(locale).includes(needle));
  };
  // A filtered row still edits the stored index and moves by its rank in the full priority order.
  const matchingMembers = priorityRows(members)
    .map(({ member, index }, rank) => ({
      member,
      index,
      rank,
      info: describeTarget(member.target, profiles, credentials, t, member.label, executor, executors),
    }))
    .filter(({ member, info }) => matches(member.target, info));
  const matchingCandidates = availableCandidates.filter((item) => matches(item.target, item));
  const changeSearch = (query: string) => {
    if (!query && memberQuery) {
      const row = lastMember.current;
      restoreFocus.current =
        (row?.isConnected && row.querySelector<HTMLElement>(".acct-wiz-enabled")) ||
        (matchingMembers.length === 1 && shell.current?.querySelector<HTMLElement>(".acct-wiz-enabled")) ||
        search.current;
    }
    lastMember.current = null;
    setMemberQuery(query);
    setCandidateLimit(4);
  };
  const memberDescription = (info: ReturnType<typeof describeTarget>, candidate: PoolCandidate, id: string) => {
    const { limits, quota: observed } = reading(candidate.member);
    const cooldown = memberCooldown(proposed, candidate, previewModel, context.now, t, locale);
    const quota = cooldown ? observed : displayQuota(observed, candidate.excluded);
    return (
      <>
        <span id={id} className="set-sub">
          {[
            info.subtitle !== info.title && info.subtitle,
            cooldown?.label ?? (candidate.excluded && poolReason(candidate.excluded, t)),
            cooldown?.deadline,
            candidate.billing === "metered" && t("accountChoice.paidFilter"),
            quota?.text ?? (!candidate.excluded && candidate.billing !== "metered" && t("accountChoice.unknownQuota")),
            quota?.reset && t("accountChoice.reset", { time: quota.reset }),
          ]
            .filter(Boolean)
            .join(" · ")}
        </span>
        {limits && <MemberQuotaWindows limits={limits} model={previewModel} now={context.now} title={info.title} />}
      </>
    );
  };

  const switchExecutor = (nextExec: string) => {
    if (isEdit || nextExec === executor) return;
    setExecutor(nextExec);
    setPreviewChoice(null);
    if (!nameTouched) {
      setName(buildDefaultPoolName(nextExec));
    }
    setMembers([]);
    setMemberQuery("");
    lastMember.current = null;
    setCandidateLimit(4);
    setAutoAuth(false);
    setPolicy(undefined);
    setBindAsDefault(false);
  };

  const moveMember = (index: number, delta: -1 | 1) => {
    const nextIdx = index + delta;
    if (nextIdx < 0 || nextIdx >= members.length) return;
    setMembers((prev) => {
      const copy = priorityRows(prev).map(({ member }) => member);
      const [item] = copy.splice(index, 1);
      if (!item) return prev;
      copy.splice(nextIdx, 0, item);
      return copy.map((member, priority) => ({ ...member, priority }));
    });
  };

  const removeMember = (index: number) => {
    resetAuthorizations();
    setMembers((prev) => prev.filter((_, i) => i !== index));
  };

  const addCandidate = (cand: { target: AccountPoolMemberTarget; title: string }) => {
    resetAuthorizations();
    setMembers((prev) => [
      ...prev,
      { target: cand.target, enabled: true, label: cand.title, priority: nextPriority(prev) },
    ]);
  };

  const submit = async (retryCreation = false) => {
    if (busy) return;
    if (pendingEdit instanceof PendingPoolCreation) {
      // Checking or retrying the original creation never resumes a binding request.
      if (retryCreation && (!missingCreation || !pendingEdit.retry || !canSave)) return;
      setBusy(true);
      setMissingCreation(false);
      try {
        if (retryCreation && pendingEdit.retry) {
          await pendingEdit.retry(() => Boolean(shell.current));
        } else {
          await pendingEdit.recover();
        }
        if (!shell.current) return;
        api.overlays.toast(t(bindAsDefault ? "accountChoice.partial" : "accountAction.confirmed"), { kind: "ok" });
        close();
      } catch (error) {
        const missing = !retryCreation && missingCreationReceipt(error, pendingEdit.commandId);
        setMissingCreation(missing);
        setError(
          missing ? t("accountAction.poolRetryNote") : t("accountAction.checkChange", { id: pendingEdit.commandId }),
        );
      } finally {
        setBusy(false);
      }
      return;
    }
    if (retryCreation) return;
    if (pendingBinding?.receipt) {
      const { receipt, pool, scope } = pendingBinding;
      setBusy(true);
      try {
        const result = await receipt.recover();
        defaults.saved(result, t("accountAction.confirmed"));
        const { request } = receipt.record;
        if (
          request?.action === "bind" &&
          request.input.target.kind === "account_pool" &&
          request.input.target.poolId === pool.id
        ) {
          close();
        } else {
          // An earlier change on this scope blocked the wizard. It still needs its own review.
          setPendingBinding({ pool, scope });
          setError(null);
        }
      } catch (error) {
        setError(bindingError(error, t));
      } finally {
        setBusy(false);
      }
      return;
    }
    if (!client.pools || (!pendingEdit && !pendingBinding && !canSave)) return;
    if (
      (existing || pendingBinding) &&
      (origin.current.owner !== defaults.receipts || origin.current.generation !== defaults.receipts?.generation)
    ) {
      setError(t("accountChoice.drift"));
      return;
    }
    const trimmedName = name.trim() || buildDefaultPoolName(executor);
    if (!trimmedName || members.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      const input = {
        name: trimmedName,
        ...(previewModel ? { previewModel } : {}),
        strategy,
        members,
        autoSwitchOnRateLimit: autoRateLimit,
        autoSwitchOnAuthFailure: autoAuth,
        maxSwitchesPerTurn: maxSwitches,
        ...(policy ? { policy } : {}),
      };
      let saved = pendingBinding?.pool;
      if (!saved && existing) {
        if (pendingEdit) {
          await pendingEdit.recover();
          setPendingEdit(null);
          saved = { id: existing.id, name: pendingEdit.poolName };
        } else {
          const applied = await reviewPoolChange(defaults, existing, input, async (impact) => {
            if (!shell.current) return false;
            const names = existing.name === trimmedName ? trimmedName : `${existing.name} → ${trimmedName}`;
            const confirmed = await api.overlays.confirm({
              title: [t("accounts.poolEdit"), names].join(" · "),
              body: (
                <span className="account-review-copy">
                  {[
                    [execDisplayName(executor, executors), strategyLabel(t, strategy), previewModel, scopeLabel]
                      .filter(Boolean)
                      .join(" · "),
                    priorityRows(proposed.members)
                      .map(({ member }) =>
                        member.enabled ? title(member) : `${title(member)} · ${t("accounts.poolStatusDisabled")}`,
                      )
                      .join(" → "),
                    t("accountPoolRecovery.initial", { count: preview.eligible.length }),
                    first && t("accountChoice.predicted", { name: title(first.member) }),
                    pausesAtLimit && t("accountChoice.endsOnLimit"),
                    autoRateLimit && t("accounts.poolAutoRateLimit"),
                    autoAuth && t("accounts.poolAutoAuth"),
                    (autoRateLimit || autoAuth) && `${t("accounts.poolMaxSwitchesLabel")} · ${maxSwitches}`,
                    policy?.allowUnknownQuota && t("accountChoice.allowUnknown"),
                    ...(policy?.paidFallbacks ?? []).map(({ credentialId }) =>
                      t("accountChoice.paid", {
                        name: defaults.bindingName({ kind: "host_credential", credentialId }),
                      }),
                    ),
                    Boolean(policy?.contextTransfer.length) && t("accountChoice.transfer"),
                    poolImpact(t, impact, defaults, bindings, workspaces),
                  ]
                    .filter(Boolean)
                    .join("\n")}
                </span>
              ),
              ok: t("common.save"),
              focusCancel: true,
            });
            return confirmed && Boolean(shell.current);
          });
          if (!applied) return;
          // The reviewed write returns an impact. The Host projection owns the next pool revision.
          saved = { id: existing.id, name: trimmedName };
        }
      }
      if (!saved) {
        if (existing) return;
        saved = await creations.create({ ...input, executor }, executorInfo, () => Boolean(shell.current));
      }
      if (!shell.current) return;
      const message = t(isEdit ? "accounts.poolSavedToast" : "accounts.poolCreatedToast", { name: saved.name });
      const selected = pendingBinding?.scope ?? (bindAsDefault ? scope : undefined);
      if (selected) {
        // The pool is committed. Neither a retry nor a receipt lookup may save it again.
        const pending = { pool: saved, scope: selected };
        const actions = bindingActions({ ...bindingContext, pools: [saved, ...bindingContext.pools] });
        try {
          const result = await actions.review(executor, selected, { kind: "account_pool", poolId: saved.id }, () =>
            Boolean(shell.current),
          );
          if (!result) {
            setPendingBinding(pending);
            return;
          }
          actions.saved(result, message);
        } catch (error) {
          setPendingBinding(error instanceof PendingBindingReview ? { ...pending, receipt: error } : pending);
          setError(bindingError(error, t));
          return;
        }
      } else {
        api.overlays.toast(message, { kind: "ok" });
      }
      close();
    } catch (err) {
      if (err instanceof PendingPoolReview || err instanceof PendingPoolCreation) {
        setPendingEdit(err);
        setError(t("accountAction.checkChange", { id: err.commandId }));
        return;
      }
      const unknown = classifyUserError(err, t).kind === "outcome_unknown";
      setUnresolved(unknown);
      setError(
        unknown
          ? t("accountChoice.receiptUnknown")
          : existing
            ? poolError(err, existing, defaults, t)
            : bindingError(err, t),
      );
    } finally {
      setBusy(false);
    }
  };

  const railSteps = [
    { id: "basics", label: t("accounts.poolWizardStepBasics") },
    { id: "members", label: t("accounts.poolWizardStepMembers") },
  ];

  const canProceedBasics = executor.length > 0;
  const canSave =
    !unresolved &&
    !stalePolicy &&
    supported &&
    canProceedBasics &&
    members.length > 0 &&
    members.length <= 32 &&
    !unreachableSwitch &&
    (!bindAsDefault || (Boolean(scopeLabel) && defaults.supported(executor)));

  return (
    <div className="wiz-shell" data-testid="account-pool-wizard" ref={shell}>
      <WizardRail steps={railSteps} current={step} />
      {step === 0 ? (
        <WizardStep stepKey="basics">
          <div data-pool-step="0">
            <WizardHead
              title={preferred ? execDisplayName(executor, executors) : t("accounts.poolWizardStepBasics")}
              sub={t("accounts.poolWizardBasicsSub")}
            />
          </div>
          {affected.length > 0 && (
            <div className="notice">
              {t("accountChoice.affected")} · {affected.map((item) => item.label).join(" · ")}
            </div>
          )}
          {!isEdit && !preferred ? (
            <div className="field">
              <span className="field-l">{t("accounts.poolExecutorLabel")}</span>
              <WizardOptionGroup mode="radio" layout="grid" label={t("accounts.poolExecutorLabel")}>
                {executorChoices.map((ex) => (
                  <WizardOptionCard
                    key={ex.id}
                    compact
                    leading={
                      <span className="acct-preset-logo">
                        <ExecLogo executor={ex.id} />
                      </span>
                    }
                    title={ex.name}
                    selected={executor === ex.id}
                    onSelect={() => switchExecutor(ex.id)}
                  />
                ))}
              </WizardOptionGroup>
            </div>
          ) : null}
          <div className="field">
            <label htmlFor="pool-name-input">{t("accounts.poolNameLabel")}</label>
            <input
              id="pool-name-input"
              className="input"
              placeholder={buildDefaultPoolName(executor)}
              value={name}
              onChange={(e) => {
                const next = e.target.value;
                setName(next);
                setNameTouched(next.trim().length > 0);
              }}
            />
          </div>
          <div className="field">
            <span className="field-l">{t("accounts.poolStrategyLabel")}</span>
            <WizardOptionGroup mode="radio" layout="stack" label={t("accounts.poolStrategyLabel")}>
              <WizardOptionCard
                compact
                title={t("accounts.poolStrategyPriority")}
                description={t("accounts.poolStrategyPriorityDesc")}
                selected={strategy === "priority"}
                onSelect={() => setStrategy("priority")}
              />
              <WizardOptionCard
                compact
                title={t("accounts.poolStrategyHeadroom")}
                description={t("accounts.poolStrategyHeadroomDesc")}
                selected={strategy === "highest_headroom"}
                onSelect={() => setStrategy("highest_headroom")}
              />
              <WizardOptionCard
                compact
                title={t("accounts.poolStrategyRoundRobin")}
                description={t("accounts.poolStrategyRoundRobinDesc")}
                selected={strategy === "round_robin"}
                onSelect={() => setStrategy("round_robin")}
              />
            </WizardOptionGroup>
          </div>
          <WizardFooter
            onCancel={close}
            primaryType="button"
            primaryLabel={t("wizard.next")}
            primaryArrow
            primaryDisabled={!canProceedBasics}
            onPrimary={() => setStep(1)}
          />
        </WizardStep>
      ) : (
        <WizardStep stepKey="members">
          <div data-pool-step="1">
            <WizardHead title={t("accounts.poolWizardStepMembers")} sub={t("accounts.poolWizardMembersSub")} />
          </div>
          {pendingBinding || pendingEdit ? (
            pendingBinding &&
            !pendingBinding.receipt && (
              <div className="notice" role="status">
                {t("accountChoice.partial")}
              </div>
            )
          ) : (
            <>
              <div className="field">
                <PoolModelPreview api={api} model={previewModel} models={models} onSelect={setPreviewChoice} />
                <div className="account-center-tools">
                  <label className="account-center-search">
                    <Icon name="search" cls="sm" />
                    <input
                      ref={search}
                      {...accountSearchProps(memberQuery, changeSearch)}
                      aria-label={t("accountChoice.search")}
                      placeholder={t("accountChoice.search")}
                    />
                  </label>
                  {memberQuery && (
                    <button type="button" className="btn sm ghost" onClick={() => changeSearch("")}>
                      {t("set.clearSearch")}
                    </button>
                  )}
                </div>
                {needle && !matchingMembers.length && !matchingCandidates.length && (
                  <span role="status" className="set-sub">
                    {t("accountChoice.empty")}
                  </span>
                )}
                <span className="field-l">{t("accounts.poolMembersSelected", { count: members.length })}</span>
                {members.length === 0 ? (
                  <div className="notice" role="status">
                    <Icon name="info" cls="sm" />
                    <span>{t("accounts.poolMembersNoneSelected")}</span>
                  </div>
                ) : (
                  <div className="acct-wiz-member-list">
                    {matchingMembers.map(({ member: m, index, rank: idx, info }) => {
                      const key = memberTargetKey(m.target);
                      const memberId = `${memberListId}-member-${idx}`;
                      const candidate = preview.candidates[index];
                      if (!candidate) return null;
                      return (
                        <div
                          className="acct-wiz-member-row"
                          key={key}
                          onFocusCapture={(event) => {
                            lastMember.current = event.currentTarget;
                          }}
                        >
                          <span className="acct-pool-rank">#{idx + 1}</span>
                          <div className="acct-wiz-member-copy">
                            <b id={memberId}>{info.title}</b>
                            {memberDescription(info, candidate, `${memberId}-quota`)}
                            <MemberCoverage
                              reading={reading}
                              preview={preview}
                              pool={proposed}
                              member={candidate.member}
                              title={title}
                            />
                            <button
                              type="button"
                              className="acct-wiz-enabled"
                              role="switch"
                              aria-checked={m.enabled}
                              aria-label={`${t("accountChoice.memberEnabled")} · ${info.title}`}
                              aria-describedby={`${memberId}-quota`}
                              onClick={() => {
                                if (m.enabled) {
                                  const key = memberTargetKey(m.target);
                                  setPolicy(
                                    (previous) =>
                                      previous && {
                                        ...previous,
                                        contextTransfer: previous.contextTransfer.filter(
                                          (entry) => entry.targetKey !== key,
                                        ),
                                        paidFallbacks: previous.paidFallbacks.filter(
                                          (entry) => `cred:${entry.credentialId}` !== key,
                                        ),
                                      },
                                  );
                                }
                                setMembers((current) =>
                                  current.map((item, position) =>
                                    position === index ? { ...item, enabled: !item.enabled } : item,
                                  ),
                                );
                              }}
                            >
                              <span className="switch" aria-hidden="true" />
                              {t(m.enabled ? "plans.state.enabled" : "accounts.poolStatusDisabled")}
                            </button>
                          </div>
                          <div className="acct-wiz-member-acts">
                            <button
                              type="button"
                              className="ibtn xs"
                              disabled={idx === 0}
                              aria-label={t("accounts.poolMoveUp")}
                              aria-describedby={memberId}
                              onClick={() => moveMember(idx, -1)}
                            >
                              <Icon name="arrowUp" cls="xs" />
                            </button>
                            <button
                              type="button"
                              className="ibtn xs"
                              disabled={idx === members.length - 1}
                              aria-label={t("accounts.poolMoveDown")}
                              aria-describedby={memberId}
                              onClick={() => moveMember(idx, 1)}
                            >
                              <Icon name="arrowDown" cls="xs" />
                            </button>
                            <button
                              type="button"
                              className="ibtn xs"
                              aria-label={t("accounts.poolRemoveMember")}
                              aria-describedby={memberId}
                              onClick={() => removeMember(index)}
                            >
                              <Icon name="x" cls="xs" />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
              {matchingCandidates.length > 0 ? (
                <div className="field">
                  <span className="field-l">{t("accounts.poolMembersAvailable")}</span>
                  <div className="acct-wiz-member-list">
                    {matchingCandidates.slice(0, candidateLimit).map((cand, index) => {
                      const key = memberTargetKey(cand.target);
                      const descriptionId = `${memberListId}-candidate-${index}`;
                      const target = cand.target;
                      const previewMember = { id: key, target, priority: nextPriority(members), enabled: true };
                      const candidate = planAccountPool(
                        { ...proposed, members: [...proposed.members, previewMember] },
                        context,
                      ).candidates.at(-1);
                      if (!candidate) return null;
                      const blocked =
                        candidate.excluded &&
                        ["shared_login", "unknown_billing", "duplicate", "missing", "invalid"].includes(
                          candidate.excluded,
                        );
                      return (
                        <div className="acct-wiz-member-row is-candidate" key={key}>
                          <div className="acct-wiz-member-copy">
                            <b id={descriptionId}>{cand.title}</b>
                            {memberDescription(cand, candidate, `${descriptionId}-quota`)}
                          </div>
                          <button
                            type="button"
                            className="btn xs"
                            disabled={members.length >= 32 || Boolean(blocked)}
                            aria-describedby={`${descriptionId} ${descriptionId}-quota`}
                            onClick={() => addCandidate({ target: cand.target, title: cand.title })}
                          >
                            <Icon name="plus" cls="xs" />
                            {t("accounts.poolAddMember")}
                          </button>
                        </div>
                      );
                    })}
                    {matchingCandidates.length > candidateLimit && (
                      <button
                        type="button"
                        className="btn sm ghost"
                        onClick={() => setCandidateLimit((limit) => limit + 8)}
                      >
                        {t("history.importLocal.showMore", { n: matchingCandidates.length - candidateLimit })}
                      </button>
                    )}
                  </div>
                </div>
              ) : null}
              <div className="field">
                <span className="field-l">{t("accounts.poolFailoverSettings")}</span>
                {stalePolicy && (
                  <button className="btn sm" type="button" onClick={resetAuthorizations}>
                    {t("accountChoice.drift")} · {t("accountChoice.review")}
                  </button>
                )}
                <button
                  type="button"
                  className="btn sm"
                  aria-haspopup="menu"
                  onClick={(event) => {
                    api.overlays.menu(
                      event.currentTarget,
                      scopeOptions.map((option) => ({
                        label: option.label,
                        checked: matchesScope(option.scope),
                        run: () => {
                          if (matchesScope(option.scope)) return;
                          setPolicy({
                            scope: option.scope,
                            allowUnknownQuota: false,
                            paidFallbacks: [],
                            contextTransfer: [],
                          });
                          setBindAsDefault(false);
                        },
                      })),
                      { align: "start" },
                    );
                  }}
                >
                  {scopeLabel ?? t("accountChoice.scope")} <Icon name="chev" cls="xs" />
                </button>
                <WizardToggleList>
                  <WizardToggleRow
                    title={t("accountChoice.allowUnknown")}
                    disabled={!policy}
                    checked={Boolean(policy?.allowUnknownQuota)}
                    onChange={(allowUnknownQuota) => policy && setPolicy({ ...policy, allowUnknownQuota })}
                  />
                  {preview.candidates.map((candidate) => {
                    const target = candidate.member.target;
                    if (target.kind !== "host_credential" || candidate.billing !== "metered") return null;
                    const credentialId = target.credentialId;
                    const revision = candidate.revision;
                    return (
                      <WizardToggleRow
                        key={candidate.targetKey}
                        title={t("accountChoice.paid", { name: candidate.member.label ?? credentialId })}
                        description={t("accountChoice.cost")}
                        disabled={!policy || !revision || !candidate.member.enabled}
                        checked={Boolean(
                          policy?.paidFallbacks.some(
                            (entry) => entry.credentialId === credentialId && entry.revision === revision,
                          ),
                        )}
                        onChange={(enabled) => {
                          if (!policy) return;
                          const paidFallbacks = policy.paidFallbacks.filter(
                            (entry) => entry.credentialId !== credentialId,
                          );
                          if (enabled) paidFallbacks.push({ credentialId, revision });
                          setPolicy({ ...policy, paidFallbacks });
                        }}
                      />
                    );
                  })}
                  {consent.flatMap((candidate) => {
                    const { targetKey, revision } = candidate;
                    const active = policy?.contextTransfer.find(
                      (entry) => entry.targetKey === targetKey && entry.revision === revision,
                    );
                    const name = candidate.member.label || targetKey;
                    const categories: AccountTransferCategory[] = active?.categories ?? ["conversation"];
                    const update = (next: AccountTransferCategory[] | null) => {
                      if (!policy) return;
                      const contextTransfer = policy.contextTransfer.filter((entry) => entry.targetKey !== targetKey);
                      if (next) contextTransfer.push({ targetKey, revision, categories: next });
                      setPolicy({ ...policy, contextTransfer });
                    };
                    const row = (
                      <WizardToggleRow
                        key={`transfer-${targetKey}`}
                        title={`${t("accountChoice.transfer")} · ${name}`}
                        description={t("accountChoice.policyBody")}
                        disabled={!policy}
                        checked={!!active}
                        onChange={(enabled) => update(enabled ? ["conversation"] : null)}
                      />
                    );
                    if (!active) return [row];
                    return [
                      row,
                      ...(["attachments", "tools", "orchestration"] as const).map((category) => (
                        <WizardToggleRow
                          key={`transfer-${targetKey}-${category}`}
                          title={`${t(`accountChoice.transfer.${category}`)} · ${name}`}
                          checked={categories.includes(category)}
                          onChange={(enabled) =>
                            update(
                              enabled
                                ? [...new Set([...categories, category])]
                                : categories.filter((value) => value !== category),
                            )
                          }
                        />
                      )),
                    ];
                  })}
                  <WizardToggleRow
                    title={t("accounts.poolAutoRateLimit")}
                    disabled={!preview.canSwitchOnRateLimit && !autoRateLimit}
                    description={t("accounts.poolAutoRateLimitDesc")}
                    checked={autoRateLimit}
                    onChange={setRateLimitRequested}
                  />
                  <WizardToggleRow
                    title={t("accounts.poolAutoAuth")}
                    disabled={!preview.canSwitchOnAuthFailure && !autoAuth}
                    description={t("accounts.poolAutoAuthDesc")}
                    checked={autoAuth}
                    onChange={setAutoAuth}
                  />
                  {client.bindings && scopeLabel ? (
                    <WizardToggleRow
                      title={t("accountChoice.apply", { name: scopeLabel })}
                      description={
                        defaults.supported(executor) ? `${previousName} → ${name}` : t("accountChoice.upgrade")
                      }
                      disabled={!defaults.supported(executor)}
                      checked={bindAsDefault}
                      onChange={setBindAsDefault}
                    />
                  ) : null}
                </WizardToggleList>
              </div>
              <div className="field acct-pool-switches-field">
                <span className="field-l">{t("accounts.poolMaxSwitchesLabel")}</span>
                <fieldset className="seg sm" aria-label={t("accounts.poolMaxSwitchesLabel")}>
                  {Array.from({ length: 10 }, (_, index) => index + 1).map((n) => (
                    <button
                      key={n}
                      type="button"
                      aria-pressed={maxSwitches === n}
                      className={maxSwitches === n ? "on" : ""}
                      onClick={() => setMaxSwitches(n)}
                    >
                      {n}
                    </button>
                  ))}
                </fieldset>
              </div>
              <div role="status" className="notice">
                {supported ? (
                  <>
                    {t("accountPoolRecovery.initial", { count: preview.eligible.length })}
                    {first && <div>{t("accountChoice.predicted", { name: title(first.member) })}</div>}
                    {pausesAtLimit && (
                      <div>
                        {!autoAuth && <>{t("accountChoice.noBackup")} · </>}
                        {t("accountChoice.endsOnLimit")}
                      </div>
                    )}
                    {((autoRateLimit && !preview.canSwitchOnRateLimit) ||
                      (autoAuth && !preview.canSwitchOnAuthFailure)) && <div>{t("accountChoice.review")}</div>}
                  </>
                ) : (
                  t("accountChoice.upgrade")
                )}
              </div>
            </>
          )}
          {error ? (
            <div className="notice err" role="alert">
              <Icon name="info" cls="sm" />
              <span>{error}</span>
            </div>
          ) : null}
          {missingCreation && pendingEdit instanceof PendingPoolCreation && pendingEdit.retry && canSave && (
            <div className="account-center-tools">
              <span className="set-sub account-review-copy">
                {[name.trim() || buildDefaultPoolName(executor), execDisplayName(executor, executors)].join(" · ")}
              </span>
              <button type="button" className="btn sm" disabled={busy} onClick={() => void submit(true)}>
                {t("accountAction.poolRetry")}
              </button>
            </div>
          )}
          <WizardFooter
            onBack={() => setStep(0)}
            backDisabled={busy || Boolean(pendingBinding || pendingEdit)}
            onCancel={close}
            cancelDisabled={busy}
            primaryType="button"
            primaryLabel={
              pendingBinding?.receipt || pendingEdit
                ? t("accountAction.checkReceipt")
                : pendingBinding
                  ? t("accountChoice.retryBinding")
                  : bindAsDefault && scopeLabel
                    ? t("accountChoice.apply", { name: scopeLabel })
                    : t("accountChoice.saveOnly")
            }
            primaryDisabled={busy || (!pendingEdit && !pendingBinding && !canSave)}
            onPrimary={() => void submit()}
          />
        </WizardStep>
      )}
    </div>
  );
}

export function openAccountPoolWizard(api: ShellApi, opts: Omit<PoolWizardProps, "api" | "close">) {
  api.overlays.dialog((close) => <AccountPoolWizard api={api} {...opts} close={close} />, {
    title: opts.existing ? api.t("accounts.poolWizardTitleEdit") : api.t("accounts.poolWizardTitleNew"),
    cls: "wiz",
    sticky: true,
  });
}

export interface AccountPoolsSectionProps {
  api: ShellApi;
  targetClient: HostClient;
  canAuth: boolean;
  showReviewNotices?: boolean;
  pools: readonly AccountPool[];
  profiles: readonly AgentProfile[];
  credentials: readonly HostCredential[];
  bindings: readonly ExecutorBinding[];
  executors: readonly ExecutorInfo[];
  /** null records a refused quota read and suppresses profile fallbacks. */
  quotas?: readonly UsageExecutorQuota[] | null;
  projects: readonly Project[];
  workspaces: readonly Workspace[];
}

export function AccountPoolsSection({
  api,
  targetClient,
  canAuth,
  showReviewNotices = true,
  pools,
  profiles,
  credentials,
  bindings,
  executors,
  quotas,
  projects,
  workspaces,
}: AccountPoolsSectionProps) {
  const t = useT();
  const locale = useLocale();
  const [previewChoices, setPreviewChoices] = useState<Record<string, string | null>>({});
  const [probingPoolId, setProbingPoolId] = useState<string | null>(null);
  const [clearingKey, setClearingKey] = useState<string | null>(null);

  const openNewPool = () => {
    openAccountPoolWizard(api, {
      client: targetClient,
      executors,
      profiles,
      credentials,
      quotas,
      existingPools: pools,
      projects,
      workspaces,
      bindings,
    });
  };

  const openEditPool = (pool: AccountPool) => {
    openAccountPoolWizard(api, {
      client: targetClient,
      executors,
      profiles,
      credentials,
      quotas,
      existingPools: pools,
      projects,
      workspaces,
      bindings,
      existing: pool,
      initialPreviewModel: previewChoices[pool.id] ?? null,
    });
  };

  const defaults = bindingActions({
    api,
    targetClient,
    executors,
    bindings,
    profiles,
    credentials,
    pools,
    projects,
    workspaces,
  });
  const toggleDefaultPool = (pool: AccountPool, isDefault: boolean) =>
    defaults.change(
      pool.executor,
      { kind: "executor_default" },
      isDefault ? null : { kind: "account_pool", poolId: pool.id },
    );
  const addScopedPoolBinding = (
    pool: AccountPool,
    scope:
      | { kind: "project"; projectId: string; label: string }
      | { kind: "workspace"; workspaceId: string; label: string },
  ) => defaults.change(pool.executor, scope, { kind: "account_pool", poolId: pool.id });
  const removeScopedBinding = (bindingId: string) => {
    const before = bindings.find((item) => item.id === bindingId);
    if (before) return defaults.change(before.executor, before.scope, null);
  };

  const probePool = async (
    pool: AccountPool,
    check?: { memberId: string; revision: string | null; model: string | null },
  ) => {
    if (!targetClient.pools || probingPoolId) return;
    setProbingPoolId(pool.id);
    try {
      const options = check
        ? { force: true, memberId: check.memberId, expectedRevision: pool.configRevision }
        : { force: true };
      const checked = await targetClient.pools.probe(pool.id, options);
      if (
        check &&
        (checked.id !== pool.id ||
          checked.configRevision !== pool.configRevision ||
          checked.health?.[check.memberId]?.status !== "healthy" ||
          poolModelCooldowns(checked, check.memberId, check.revision).some((entry) => entry.model === check.model))
      ) {
        api.overlays.toast(t("accountPoolRecovery.unconfirmed"), { kind: "err" });
        return;
      }
      api.overlays.toast(t("accounts.poolProbedToast", { name: pool.name }), { kind: "ok" });
    } catch (err) {
      api.overlays.toast(formatUserError(err, t), { kind: "err" });
    } finally {
      setProbingPoolId(null);
    }
  };

  const clearMemberCooldown = async (pool: AccountPool, memberId: string, memberTitle: string) => {
    if (!targetClient.pools) return;
    const key = `${pool.id}:${memberId}`;
    setClearingKey(key);
    try {
      const result = await targetClient.pools.clearCooldown(pool.id, memberId);
      if (result.health?.[memberId]?.status === "cooling_down") {
        const manual = result.members.some((m) => m.id === memberId && m.target.kind === "host_credential");
        api.overlays.toast(
          `${memberTitle} · ${t(manual ? "accountPoolRecovery.manual" : "accountPoolRecovery.pending")}`,
        );
        return;
      }
      api.overlays.toast(t("accounts.poolCooldownClearedToast", { member: memberTitle }), { kind: "ok" });
    } catch (err) {
      api.overlays.toast(formatUserError(err, t), { kind: "err" });
    } finally {
      setClearingKey(null);
    }
  };

  const { receipts } = defaults;
  const pending = useSyncExternalStore(
    receipts?.subscribe ?? (() => () => {}),
    () => receipts?.poolSnapshot(),
    () => undefined,
  );
  const deletePool = async (pool: AccountPool) => {
    if (!canAuth || !targetClient.pools) return;
    try {
      const removed = await reviewPoolChange(defaults, pool, null, (impact) =>
        api.overlays.confirm({
          title: [t("accounts.poolDeleteConfirmTitle"), pool.name].join(" · "),
          body: (
            <span className="account-review-copy">
              {[execDisplayName(pool.executor, executors), poolImpact(t, impact, defaults, bindings, workspaces)].join(
                "\n",
              )}
            </span>
          ),
          ok: t("common.delete"),
          danger: true,
          focusCancel: true,
        }),
      );
      if (removed) api.overlays.toast(t("accounts.poolDeletedToast", { name: pool.name }), { kind: "ok" });
    } catch (err) {
      const message =
        err instanceof PendingPoolReview
          ? t("accountAction.checkChange", { id: err.commandId })
          : poolError(err, pool, defaults, t);
      api.overlays.toast(message, { kind: "err" });
    }
  };

  const now = useAccountClock({ profiles, executors, quotas, pools });

  return (
    <SetSection
      setting="accounts.poolsSection"
      title={t("accounts.poolsSection")}
      tip={t("accounts.poolWizardMembersSub")}
      actions={
        canAuth && targetClient.pools ? (
          <button type="button" className="btn xs" onClick={openNewPool} data-testid="accounts-pools-new-btn">
            <Icon name="plus" cls="xs" />
            {t("accounts.poolsCreate")}
          </button>
        ) : undefined
      }
    >
      <div data-testid="accounts-pools-section">
        {canAuth && showReviewNotices && (
          <PoolReviewNotices owner={defaults} api={api} pools={pools} targetClient={targetClient} />
        )}
        {pools.length === 0 ? (
          <div className="set-row acct-profiles-empty">
            <span className="set-sub">{t("accounts.poolsEmpty")}</span>
          </div>
        ) : (
          pools.map((pool) => {
            const executorInfo = executors.find((item) => rawExecId(item.id) === pool.executor);
            const memberProbe =
              (
                executorInfo as
                  | (ExecutorInfo & {
                      accountLifecycle?: { memberProbe?: boolean };
                    })
                  | undefined
              )?.accountLifecycle?.memberProbe === true;
            const title = (member: AccountPoolMember) =>
              describeTarget(member.target, profiles, credentials, t, member.label, pool.executor, executors).title;
            const policyScope = pool.policy?.scope;
            const models = poolPreviewModels(pool, executorInfo, profiles);
            const choice = previewChoices[pool.id];
            const previewModel = choice && models.includes(choice) ? choice : null;
            const reading = poolReadings(pool, profiles, executors, quotas, previewModel, now, t, locale);
            const plan = previewAccountPool(pool, {
              model: previewModel,
              now,
              profile: (id) => profiles.find((entry) => entry.id === id),
              credential: (id) => credentials.find((entry) => entry.id === id),
              native: uniqueActiveAccount(executorInfo?.auth),
              workspaceId: policyScope?.kind === "workspace" ? policyScope.workspaceId : undefined,
              projectId: policyScope?.kind === "project" ? policyScope.projectId : undefined,
            });
            const isDefault = bindings.some(
              (b) =>
                b.executor === pool.executor &&
                b.scope.kind === "executor_default" &&
                b.target.kind === "account_pool" &&
                b.target.poolId === pool.id,
            );
            const scopedBindings = bindings.filter(
              (b) =>
                b.executor === pool.executor &&
                b.scope.kind !== "executor_default" &&
                b.target.kind === "account_pool" &&
                b.target.poolId === pool.id,
            );
            const openPoolMenu = (anchor: HTMLElement) => {
              const items: MenuItem[] = [];
              if (targetClient.bindings) {
                items.push({
                  label: isDefault ? t("accounts.poolUnbind") : t("accounts.poolBindDefault"),
                  disabled: !defaults.supported(pool.executor),
                  ...(!defaults.supported(pool.executor) && { sub: t("accountChoice.upgrade") }),
                  icon: "check",
                  checked: isDefault,
                  run: () => void toggleDefaultPool(pool, isDefault),
                });
                if (projects.length > 0 || workspaces.length > 0) {
                  items.push({
                    label: t("accounts.profileScopeAssign"),
                    disabled: !defaults.supported(pool.executor),
                    icon: "plus",
                    submenu: () => [
                      ...projects.map((p) => ({
                        label: p.name,
                        sub: t("accounts.scopeProject"),
                        icon: "folder" as const,
                        run: () => void addScopedPoolBinding(pool, { kind: "project", projectId: p.id, label: p.name }),
                      })),
                      ...(projects.length && workspaces.length ? [{ sep: true as const }] : []),
                      ...workspaces.map((w) => ({
                        label: w.name,
                        sub: t("accounts.scopeWorkspace"),
                        icon: "branch" as const,
                        run: () =>
                          void addScopedPoolBinding(pool, { kind: "workspace", workspaceId: w.id, label: w.name }),
                      })),
                    ],
                  });
                }
              }
              const available = defaults.supported(pool.executor);
              const reviewOptions = {
                disabled: !available || !!pending?.some((item) => item.poolId === pool.id),
                ...(!available && { sub: t("accountChoice.upgrade") }),
              };
              items.push({
                ...reviewOptions,
                label: t("accounts.poolEdit"),
                icon: "edit",
                run: () => openEditPool(pool),
              });
              items.push({ sep: true });
              items.push({
                ...reviewOptions,
                label: t("common.delete"),
                icon: "trash",
                danger: true,
                run: () => void deletePool(pool),
              });
              api.overlays.menu(anchor, items, { align: "end" });
            };

            return (
              <div className="acct-pool-card" key={pool.id} data-pool-id={pool.id}>
                <div className="acct-pool-head">
                  <span className="set-logo" style={{ width: 26, height: 26 }}>
                    <ExecLogo executor={pool.executor} />
                  </span>
                  <div className="rt">
                    <div className="rt-title">
                      <b>{pool.name}</b>
                      <PoolModelPreview
                        api={api}
                        model={previewModel}
                        models={models}
                        onSelect={(value) => setPreviewChoices((current) => ({ ...current, [pool.id]: value }))}
                      />
                      {(!pool.policy ||
                        (pool.autoSwitchOnRateLimit && !plan.canSwitchOnRateLimit) ||
                        (pool.autoSwitchOnAuthFailure && !plan.canSwitchOnAuthFailure) ||
                        plan.candidates.some((item) => item.excluded && item.excluded !== "disabled")) && (
                        <span className="set-status att">{t("accountChoice.review")}</span>
                      )}
                      <span className="ag-prov-badge">
                        {t("accountPoolRecovery.initial", { count: plan.eligible.length })}
                      </span>
                      {plan.predicted ? (
                        <span className="ag-prov-badge">
                          {t("accountChoice.predicted", { name: title(plan.predicted.member) })}
                        </span>
                      ) : !plan.selected ? (
                        <span className="ag-prov-badge">{t("accountChoice.noBackup")}</span>
                      ) : null}
                      <span className="ag-prov-badge is-native">{strategyLabel(t, pool.strategy)}</span>
                      <span className="ag-prov-badge">
                        {t("accounts.poolMemberCount", { count: pool.members.length })}
                      </span>
                      {isDefault ? <span className="set-status ok">{t("accounts.scopeDefault")}</span> : null}
                    </div>
                    {scopedBindings.length > 0 ? (
                      <div className="acct-scope-chips" style={{ marginTop: 6 }}>
                        {scopedBindings.map((b) => {
                          const scope = b.scope;
                          const scopeName =
                            scope.kind === "project"
                              ? (projects.find((p) => p.id === scope.projectId)?.name ?? scope.projectId)
                              : scope.kind === "workspace"
                                ? (workspaces.find((w) => w.id === scope.workspaceId)?.name ?? scope.workspaceId)
                                : "";
                          return (
                            <span className="acct-scope-pill" key={b.id}>
                              <span>{scopeName}</span>
                              {canAuth && targetClient.bindings ? (
                                <button
                                  type="button"
                                  aria-label={t("accounts.scopeBindingRemove")}
                                  disabled={!defaults.supported(pool.executor)}
                                  onClick={() => void removeScopedBinding(b.id)}
                                >
                                  <Icon name="x" cls="xs" />
                                </button>
                              ) : null}
                            </span>
                          );
                        })}
                      </div>
                    ) : null}
                  </div>
                  {canAuth && targetClient.pools ? (
                    <div className="acct-pool-head-acts">
                      <button
                        type="button"
                        className="btn xs ghost"
                        disabled={probingPoolId !== null}
                        onClick={() => void probePool(pool)}
                      >
                        <Icon name="reload" cls="xs" />
                        {probingPoolId === pool.id ? t("accounts.poolProbing") : t("accounts.poolProbeAll")}
                      </button>
                      <button
                        type="button"
                        className="ibtn xs acct-more-btn"
                        aria-label={t("agents.store.moreActions")}
                        onClick={(ev) => openPoolMenu(ev.currentTarget)}
                      >
                        <Icon name="more" cls="xs" />
                      </button>
                    </div>
                  ) : null}
                </div>
                <div className="acct-pool-members">
                  {priorityRows(pool.members).map(({ member, index }, idx) => {
                    const info = describeTarget(
                      member.target,
                      profiles,
                      credentials,
                      t,
                      member.label,
                      pool.executor,
                      executors,
                    );
                    const candidate = plan.candidates[index];
                    if (!candidate) return null;
                    const cooldown = memberCooldown(pool, candidate, previewModel, now, t, locale);
                    const { limits, quota: observed } = reading(member);
                    const recheck = !cooldown ? quotaRecheck(pool, member, reading, t) : null;
                    const pendingCheck = cooldown?.pending ?? !!recheck;
                    const excluded = candidate.excluded;
                    const quota = cooldown || pendingCheck ? observed : displayQuota(observed, excluded);
                    const unknown =
                      cooldown || pendingCheck || excluded ? null : missingObservation(pool, candidate, reading, t);
                    const cooldownKey = `${pool.id}:${member.id}`;
                    return (
                      <div className="acct-pool-member" key={member.id} data-pool-member-id={member.id}>
                        <span className="acct-pool-rank">#{idx + 1}</span>
                        <div className="acct-pool-member-info">
                          <span className="acct-pool-member-title">{info.title}</span>
                          {info.subtitle !== info.title && (
                            <span className="acct-pool-member-sub">{info.subtitle}</span>
                          )}
                          {quota?.reset && (
                            <span className="set-sub">{t("accountChoice.reset", { time: quota.reset })}</span>
                          )}
                          {limits && (
                            <MemberQuotaWindows limits={limits} model={previewModel} now={now} title={info.title} />
                          )}
                          <MemberCoverage reading={reading} preview={plan} pool={pool} member={member} title={title} />
                        </div>
                        {quota && quota.text !== unknown ? (
                          <div className="acct-pool-quota-mini" title={quota.text}>
                            {quota.remaining !== null && (
                              <span className="acct-pool-quota-track" aria-hidden="true">
                                <span
                                  className={`acct-pool-quota-fill${quota.remaining <= 10 ? " is-crit" : quota.remaining <= 30 ? " is-warn" : ""}`}
                                  style={{ width: `${quota.remaining}%` }}
                                />
                              </span>
                            )}
                            <span className="acct-pool-quota-pct mono">{quota.text}</span>
                          </div>
                        ) : null}
                        <div className="acct-pool-member-status">
                          {cooldown || pendingCheck ? (
                            <span className="set-status att">{cooldown?.label ?? recheck}</span>
                          ) : excluded ? (
                            <span className="set-status att">{poolReason(excluded, t)}</span>
                          ) : unknown ? (
                            <span className="ag-prov-badge">{unknown}</span>
                          ) : (
                            <span className="set-status ok">{t("accounts.poolStatusHealthy")}</span>
                          )}
                          {cooldown?.deadline && <span className="set-status att">{cooldown.deadline}</span>}
                          {memberProbe && pool.configRevision && canAuth && targetClient.pools && pendingCheck && (
                            <button
                              type="button"
                              className="btn xs ghost"
                              disabled={probingPoolId !== null}
                              aria-label={`${t("accountChoice.refresh")} · ${info.title}`}
                              onClick={() =>
                                void probePool(pool, {
                                  memberId: member.id,
                                  revision: candidate.revision,
                                  model: previewModel,
                                })
                              }
                            >
                              <Icon name="reload" cls="xs" />
                              {probingPoolId === pool.id ? t("accounts.poolProbing") : t("accountChoice.refresh")}
                            </button>
                          )}
                          {canAuth && targetClient.pools && cooldown?.canClear ? (
                            <button
                              type="button"
                              className="btn xs ghost"
                              disabled={clearingKey === cooldownKey}
                              onClick={() => void clearMemberCooldown(pool, member.id, info.title)}
                            >
                              <Icon name="reset" cls="xs" />
                              {t("accounts.poolClearCooldown")}
                            </button>
                          ) : null}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })
        )}
      </div>
    </SetSection>
  );
}
