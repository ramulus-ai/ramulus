// Account Pools & Auto-Failover section + guided create/edit wizard.
import type { HostClient } from "@ramulus/client";
import {
  type AccountPool,
  type AccountPoolMember,
  type AccountPoolMemberHealth,
  type AccountPoolMemberTarget,
  type AccountPoolPolicy,
  type AccountPoolStrategy,
  type AgentProfile,
  type ExecutorBinding,
  type ExecutorBindingScope,
  type ExecutorBindingUpsertInput,
  type ExecutorInfo,
  type HostCredential,
  isExecutorCompatibleWithProvider,
  accountPoolMemberTargetKey as memberTargetKey,
  type Project,
  planAccountPool,
  previewAccountPool,
  type UsageExecutorQuota,
  usageExecutorDisplayName,
  type Workspace,
} from "@ramulus/core";
import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { classifyUserError, formatUserError } from "../../errors.ts";
import { type T, useLocale, useT } from "../../i18n.tsx";
import { ExecLogo, Icon } from "../../icons.tsx";
import type { ShellApi } from "../../shell/api.ts";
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
import { accountLimits, exclusionLabel, quotaNativeAccount, quotaSummary, remainingQuota } from "./account-quotas.ts";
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

function formatCooldownClock(ts: number | null | undefined, locale: string): string {
  if (!ts || !Number.isFinite(ts)) return "";
  try {
    return new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" }).format(new Date(ts));
  } catch {
    return new Date(ts).toLocaleTimeString();
  }
}

function execDisplayName(execId: string, executors: readonly ExecutorInfo[]): string {
  return executors.find((e) => rawExecId(e.id) === execId)?.name ?? usageExecutorDisplayName(execId);
}

function nativeAccountSubtitle(execId: string, executors: readonly ExecutorInfo[]): string {
  const ex = executors.find((e) => rawExecId(e.id) === execId);
  const activeAcct = ex?.auth?.accounts.find((a) => a.isActive) ?? ex?.auth?.accounts[0];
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
  quotas?: readonly UsageExecutorQuota[],
) {
  if (member.target.kind === "isolated_profile") {
    const targetProfileId = member.target.profileId;
    const matchedQuota = quotas?.find(
      (quota) =>
        quota.source !== "gateway_live" && quota.profileId === targetProfileId && quota.executor === poolExecutor,
    );
    return accountLimits(prof?.lastAccountSummary, matchedQuota);
  }
  if (member.target.kind === "native_default") {
    const accounts = executors.find((item) => rawExecId(item.id) === poolExecutor)?.auth?.accounts ?? [];
    const active = accounts.filter((account) => account.isActive);
    if (active.length !== 1) return null;
    const matchedQuota = quotas?.find(
      (q) =>
        q.executor === poolExecutor &&
        quotaNativeAccount(q, accounts) === active[0] &&
        q.profileId === null &&
        q.isActive &&
        q.gatewayLabel === null &&
        q.source !== "host_vault" &&
        q.windows.some((w) => !w.textOnly),
    );
    return accountLimits(active[0], matchedQuota);
  }
  return null;
}

function effectiveHealthStatus(
  member: AccountPoolMember,
  health: AccountPoolMemberHealth | undefined,
  now: number,
): "disabled" | "invalid" | "cooling_down" | "healthy" | "unknown" {
  if (!member.enabled) return "disabled";
  if (!health) return "unknown";
  if (health.status === "invalid") return "invalid";
  if (health.status === "cooling_down" && health.cooldownUntil !== null && health.cooldownUntil > now) {
    return "cooling_down";
  }
  return health.status === "healthy" ? "healthy" : "unknown";
}

interface DraftMember {
  id?: string;
  target: AccountPoolMemberTarget;
  enabled: boolean;
  label: string;
}

interface PoolWizardProps {
  api: ShellApi;
  client: HostClient;
  executors: readonly ExecutorInfo[];
  profiles: readonly AgentProfile[];
  credentials: readonly HostCredential[];
  projects?: readonly Project[];
  workspaces?: readonly Workspace[];
  bindings?: readonly ExecutorBinding[];
  existingPools?: readonly AccountPool[];
  existing?: AccountPool;
  preferred?: AccountPoolMemberTarget;
  initialExecutor?: string;
  close: () => void;
}

function AccountPoolWizard({
  api,
  client,
  executors,
  profiles,
  credentials,
  projects = [],
  workspaces = [],
  bindings = [],
  existingPools,
  existing,
  preferred,
  initialExecutor,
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
      page.focus({ preventScroll: true });
      page.scrollIntoView?.({ block: "start", behavior: "instant" });
    });
    return () => cancelAnimationFrame(frame);
  }, [step]);
  const [executor, setExecutor] = useState(defaultExecutor);
  const [name, setName] = useState(() => existing?.name ?? buildDefaultPoolName(defaultExecutor));
  const [nameTouched, setNameTouched] = useState(Boolean(existing));
  const [candidateQuery, setCandidateQuery] = useState("");
  const memberListId = useId();
  const [candidateLimit, setCandidateLimit] = useState(4);
  const [strategy, setStrategy] = useState<AccountPoolStrategy>(existing?.strategy ?? "priority");
  const [members, setMembers] = useState<DraftMember[]>(() => {
    if (existing) {
      return existing.members.map((m) => ({
        id: m.id,
        target: m.target,
        enabled: m.enabled,
        label:
          m.label ?? describeTarget(m.target, profiles, credentials, t, undefined, existing.executor, executors).title,
      }));
    }
    return preferred
      ? [{ target: preferred, enabled: true, label: describeTarget(preferred, profiles, credentials, t).title }]
      : [];
  });
  const [autoRateLimit, setAutoRateLimit] = useState(existing?.autoSwitchOnRateLimit ?? false);
  const [autoAuth, setAutoAuth] = useState(existing?.autoSwitchOnAuthFailure ?? false);
  const [maxSwitches, setMaxSwitches] = useState(existing?.maxSwitchesPerTurn ?? 2);
  const [bindAsDefault, setBindAsDefault] = useState(false);
  const [pendingBinding, setPendingBinding] = useState<{ pool: AccountPool; input: ExecutorBindingUpsertInput } | null>(
    null,
  );
  const [unresolved, setUnresolved] = useState(false);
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
  const previousBinding = bindings.find((binding) => binding.executor === executor && matchesScope(binding.scope));
  const previousTarget = previousBinding?.target;
  const previousName = !previousTarget
    ? null
    : previousTarget.kind === "account_pool"
      ? (existingPools?.find((pool) => pool.id === previousTarget.poolId)?.name ?? t("accountChoice.unknown"))
      : previousTarget.kind === "native_account"
        ? t("accounts.poolMemberNativeDefault")
        : describeTarget(previousTarget, profiles, credentials, t).title;
  const executorInfo = executors.find((item) => rawExecId(item.id) === executor);
  const supported = Boolean(executorInfo?.accountRoutingVersion);
  const current = executorInfo?.auth?.accounts.filter((account) => account.isActive);
  const proposed: AccountPool = {
    id: existing?.id ?? "preview",
    name,
    executor,
    strategy,
    createdAt: 0,
    updatedAt: 0,
    health: existing?.health ?? {},
    autoSwitchOnAuthFailure: autoAuth,
    autoSwitchOnRateLimit: autoRateLimit,
    maxSwitchesPerTurn: maxSwitches,
    ...(policy ? { policy } : {}),
    members: members.map((member, priority) => ({
      ...member,
      id: member.id ?? memberTargetKey(member.target),
      priority,
    })),
  };
  const context = {
    now: useAccountClock({ profiles, executors, pools: existingPools }),
    native: current?.length === 1 ? current[0] : null,
    profile: (id: string) => profiles.find((profile) => profile.id === id),
    credential: (id: string) => credentials.find((credential) => credential.id === id),
    workspaceId: scope?.kind === "workspace" ? scope.workspaceId : undefined,
    projectId: scope?.kind === "project" ? scope.projectId : undefined,
  };
  const preview = previewAccountPool(proposed, context);
  const first = preview.selected;
  const backup = preview.backup;
  const route = [first, ...(backup?.eligible ?? [])].flatMap((entry) => (entry ? [entry.member.label] : []));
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
  const noBackup = preview.eligible.length < 2;
  const newlyEnabled =
    (autoRateLimit && !existing?.autoSwitchOnRateLimit) || (autoAuth && !existing?.autoSwitchOnAuthFailure);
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
    const list: Array<{ target: AccountPoolMemberTarget; title: string; subtitle: string; kindLabel: string }> = [];
    for (const p of profiles) {
      if (p.executor !== executor) continue;
      const target: AccountPoolMemberTarget = { kind: "isolated_profile", profileId: p.id };
      if (selectedKeys.has(memberTargetKey(target))) continue;
      const info = describeTarget(target, profiles, credentials, t);
      list.push({ target, title: info.title, subtitle: info.subtitle, kindLabel: info.kindLabel });
    }
    const nativeTarget: AccountPoolMemberTarget = { kind: "native_default" };
    if (!selectedKeys.has(memberTargetKey(nativeTarget))) {
      list.push({
        target: nativeTarget,
        title: t("accounts.poolMemberNativeDefault"),
        subtitle: nativeAccountSubtitle(executor, executors),
        kindLabel: t("accounts.poolMemberNativeDefault"),
      });
    }
    for (const cred of credentials) {
      if (!isExecutorCompatibleWithProvider(executor, cred.provider, cred.kind)) continue;
      const target: AccountPoolMemberTarget = { kind: "host_credential", credentialId: cred.id };
      if (selectedKeys.has(memberTargetKey(target))) continue;
      const info = describeTarget(target, profiles, credentials, t);
      list.push({ target, title: info.title, subtitle: info.subtitle, kindLabel: info.kindLabel });
    }
    return list;
  }, [credentials, executor, executors, profiles, selectedKeys, t]);
  const needle = candidateQuery.trim().toLocaleLowerCase(locale);
  const matchingCandidates = needle
    ? availableCandidates.filter((item) =>
        [item.title, item.subtitle, item.kindLabel].some((text) => text.toLocaleLowerCase(locale).includes(needle)),
      )
    : availableCandidates;

  const switchExecutor = (nextExec: string) => {
    if (isEdit || nextExec === executor) return;
    setExecutor(nextExec);
    if (!nameTouched) {
      setName(buildDefaultPoolName(nextExec));
    }
    setMembers([]);
    setCandidateQuery("");
    setCandidateLimit(4);
    setAutoRateLimit(false);
    setAutoAuth(false);
    setPolicy(undefined);
    setBindAsDefault(false);
  };

  const moveMember = (index: number, delta: -1 | 1) => {
    const nextIdx = index + delta;
    if (nextIdx < 0 || nextIdx >= members.length) return;
    setMembers((prev) => {
      const copy = prev.slice();
      const [item] = copy.splice(index, 1);
      if (!item) return prev;
      copy.splice(nextIdx, 0, item);
      return copy;
    });
  };

  const removeMember = (index: number) => {
    resetAuthorizations();
    setMembers((prev) => prev.filter((_, i) => i !== index));
  };

  const addCandidate = (cand: { target: AccountPoolMemberTarget; title: string }) => {
    resetAuthorizations();
    setMembers((prev) => [...prev, { target: cand.target, enabled: true, label: cand.title }]);
  };

  const submit = async () => {
    if (busy || !client.pools || !canSave) return;
    const trimmedName = name.trim() || buildDefaultPoolName(executor);
    if (!trimmedName || members.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      const payloadMembers = members.map((m, idx) => ({
        ...(m.id ? { id: m.id } : {}),
        target: m.target,
        enabled: m.enabled,
        priority: idx,
        label: m.label,
      }));
      const input = {
        name: trimmedName,
        strategy,
        members: payloadMembers,
        autoSwitchOnRateLimit: autoRateLimit,
        autoSwitchOnAuthFailure: autoAuth,
        maxSwitchesPerTurn: maxSwitches,
        ...(policy ? { policy } : {}),
      };
      const saved =
        pendingBinding?.pool ??
        (existing
          ? await client.pools.update(existing.id, { ...input, expectedRevision: existing.configRevision ?? null })
          : await client.pools.create({ ...input, executor }));
      if (pendingBinding && client.bindings) {
        await client.bindings.upsert(pendingBinding.input);
      } else if (bindAsDefault && client.bindings && scope) {
        const bindingInput: ExecutorBindingUpsertInput = {
          executor,
          scope,
          target: { kind: "account_pool", poolId: saved.id },
          ...(previousBinding
            ? { customBinary: previousBinding.customBinary, envOverrides: previousBinding.envOverrides }
            : {}),
          expectedRevision: previousBinding?.updatedAt ?? null,
        };
        setPendingBinding({ pool: saved, input: bindingInput });
        await client.bindings.upsert(bindingInput);
      }
      api.overlays.toast(t(isEdit ? "accounts.poolSavedToast" : "accounts.poolCreatedToast", { name: saved.name }), {
        kind: "ok",
      });
      close();
    } catch (err) {
      const unknown = classifyUserError(err, t).kind === "outcome_unknown";
      setUnresolved(unknown);
      setError(unknown ? t("accountChoice.receiptUnknown") : formatUserError(err, t));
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
    !(newlyEnabled && noBackup) &&
    (!bindAsDefault || Boolean(scopeLabel));

  return (
    <div className="wiz-shell" data-testid="account-pool-wizard" ref={shell}>
      <WizardRail steps={railSteps} current={step} />
      {step === 0 ? (
        <WizardStep stepKey="basics">
          <div data-pool-step="0" tabIndex={-1}>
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
          <div data-pool-step="1" tabIndex={-1}>
            <WizardHead title={t("accounts.poolWizardStepMembers")} sub={t("accounts.poolWizardMembersSub")} />
          </div>
          {pendingBinding ? (
            !unresolved && (
              <div className="notice" role="status">
                {t("accountChoice.partial")}
              </div>
            )
          ) : (
            <>
              <div className="field">
                <span className="field-l">{t("accounts.poolMembersSelected", { count: members.length })}</span>
                {members.length === 0 ? (
                  <div className="notice" role="status">
                    <Icon name="info" cls="sm" />
                    <span>{t("accounts.poolMembersNoneSelected")}</span>
                  </div>
                ) : (
                  <div className="acct-wiz-member-list">
                    {members.map((m, idx) => {
                      const key = memberTargetKey(m.target);
                      const info = describeTarget(m.target, profiles, credentials, t, m.label, executor, executors);
                      const memberId = `${memberListId}-member-${idx}`;
                      const candidate = preview.candidates[idx];
                      return (
                        <div className="acct-wiz-member-row" key={key}>
                          <span className="acct-pool-rank">#{idx + 1}</span>
                          <div className="acct-wiz-member-copy">
                            <b id={memberId}>{info.title}</b>
                            <span className="set-sub">
                              {info.subtitle} ·{" "}
                              {candidate?.excluded
                                ? exclusionLabel(candidate.excluded, t)
                                : remainingQuota(t, locale, candidate?.remaining ?? null)}
                            </span>
                            <button
                              type="button"
                              className="acct-wiz-enabled"
                              role="switch"
                              aria-checked={m.enabled}
                              aria-label={`${t("accountChoice.memberEnabled")} · ${info.title}`}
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
                                    position === idx ? { ...item, enabled: !item.enabled } : item,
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
                              onClick={() => removeMember(idx)}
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
              {availableCandidates.length > 0 ? (
                <div className="field">
                  <span className="field-l">{t("accounts.poolMembersAvailable")}</span>
                  {(availableCandidates.length > 4 || candidateQuery) && (
                    <input
                      {...accountSearchProps(candidateQuery, (query) => {
                        setCandidateQuery(query);
                        setCandidateLimit(4);
                      })}
                      className="input"
                      aria-label={t("accountChoice.search")}
                      placeholder={t("accountChoice.search")}
                    />
                  )}
                  {matchingCandidates.length === 0 && (
                    <span role="status" className="set-sub">
                      {t("accountChoice.empty")}
                    </span>
                  )}
                  <div className="acct-wiz-member-list">
                    {matchingCandidates.slice(0, candidateLimit).map((cand, index) => {
                      const key = memberTargetKey(cand.target);
                      const descriptionId = `${memberListId}-candidate-${index}`;
                      const target = cand.target;
                      const previewMember = { id: key, target, priority: members.length, enabled: true };
                      const candidate = planAccountPool(
                        { ...proposed, members: [...proposed.members, previewMember] },
                        context,
                      ).candidates.at(-1);
                      const blocked =
                        candidate?.excluded &&
                        ["shared_login", "unknown_billing", "duplicate", "missing", "invalid"].includes(
                          candidate.excluded,
                        );
                      return (
                        <div className="acct-wiz-member-row is-candidate" key={key}>
                          <div className="acct-wiz-member-copy" id={descriptionId}>
                            <b>{cand.title}</b>
                            <span className="set-sub">
                              {[
                                cand.subtitle,
                                candidate?.excluded
                                  ? exclusionLabel(candidate.excluded, t)
                                  : remainingQuota(t, locale, candidate?.remaining ?? null),
                              ]
                                .filter(Boolean)
                                .join(" · ")}
                            </span>
                          </div>
                          <button
                            type="button"
                            className="btn xs"
                            disabled={members.length >= 32 || Boolean(blocked)}
                            aria-describedby={descriptionId}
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
                  {consent.map((candidate) => (
                    <WizardToggleRow
                      key={`transfer-${candidate.targetKey}`}
                      title={`${t("accountChoice.transfer")} · ${candidate.member.label}`}
                      description={t("accountChoice.policyBody")}
                      disabled={!policy}
                      checked={Boolean(
                        policy?.contextTransfer.some(
                          (entry) => entry.targetKey === candidate.targetKey && entry.revision === candidate.revision,
                        ),
                      )}
                      onChange={(enabled) => {
                        if (!policy) return;
                        const contextTransfer = policy.contextTransfer.filter(
                          (entry) => entry.targetKey !== candidate.targetKey,
                        );
                        if (enabled)
                          contextTransfer.push({ targetKey: candidate.targetKey, revision: candidate.revision });
                        setPolicy({ ...policy, contextTransfer });
                      }}
                    />
                  ))}
                  <WizardToggleRow
                    title={t("accounts.poolAutoRateLimit")}
                    disabled={noBackup && !autoRateLimit}
                    description={t("accounts.poolAutoRateLimitDesc")}
                    checked={autoRateLimit}
                    onChange={setAutoRateLimit}
                  />
                  <WizardToggleRow
                    title={t("accounts.poolAutoAuth")}
                    disabled={noBackup && !autoAuth}
                    description={t("accounts.poolAutoAuthDesc")}
                    checked={autoAuth}
                    onChange={setAutoAuth}
                  />
                  {client.bindings && scopeLabel ? (
                    <WizardToggleRow
                      title={t("accountChoice.apply", { name: scopeLabel })}
                      description={previousName ? `${previousName} → ${name}` : name}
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
                {supported
                  ? `${t("accountChoice.preview")} · ${[...route, t("accountChoice.ends")].join(" → ")}${route.length < 2 ? ` · ${t("accountChoice.noBackup")}` : ""}`
                  : t("accountChoice.upgrade")}
                {backup?.candidates.some((item) => item.excluded === "transfer_consent") && (
                  <div>{t("accountChoice.needsConsent")}</div>
                )}
                {backup?.candidates.some((item) => item.excluded === "organization") && (
                  <div>{t("accountChoice.org")}</div>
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
          <WizardFooter
            onBack={() => setStep(0)}
            backDisabled={busy || Boolean(pendingBinding)}
            onCancel={close}
            cancelDisabled={busy}
            primaryType="button"
            primaryLabel={
              pendingBinding
                ? t("accountChoice.retryBinding")
                : bindAsDefault && scopeLabel
                  ? t("accountChoice.apply", { name: scopeLabel })
                  : t("accountChoice.saveOnly")
            }
            primaryDisabled={busy || !canSave}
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
  pools: readonly AccountPool[];
  profiles: readonly AgentProfile[];
  credentials: readonly HostCredential[];
  bindings: readonly ExecutorBinding[];
  executors: readonly ExecutorInfo[];
  quotas?: readonly UsageExecutorQuota[];
  projects: readonly Project[];
  workspaces: readonly Workspace[];
}

export function AccountPoolsSection({
  api,
  targetClient,
  canAuth,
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
  const [probingPoolId, setProbingPoolId] = useState<string | null>(null);
  const [clearingKey, setClearingKey] = useState<string | null>(null);

  const openNewPool = () => {
    openAccountPoolWizard(api, {
      client: targetClient,
      executors,
      profiles,
      credentials,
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
      existingPools: pools,
      projects,
      workspaces,
      bindings,
      existing: pool,
    });
  };

  const toggleDefaultPool = async (pool: AccountPool, isDefault: boolean) => {
    if (!targetClient.bindings) return;
    const execName = execDisplayName(pool.executor, executors);
    const before = bindings.find(
      (binding) => binding.executor === pool.executor && binding.scope.kind === "executor_default",
    );
    if (
      !(await api.overlays.confirm({
        title: pool.name,
        body: t("accountChoice.impact", { scope: t("accounts.scopeDefault"), executor: execName }),
        ok: t(isDefault ? "accountChoice.inherit" : "accounts.poolBindDefault"),
      }))
    )
      return;
    try {
      if (isDefault) {
        const existing = bindings.find(
          (b) =>
            b.executor === pool.executor &&
            b.scope.kind === "executor_default" &&
            b.target.kind === "account_pool" &&
            b.target.poolId === pool.id,
        );
        if (existing) await targetClient.bindings.remove(existing.id, existing.updatedAt);
        api.overlays.toast(t("accounts.poolUnboundDefaultToast", { executor: execName }), { kind: "ok" });
      } else {
        await targetClient.bindings.upsert({
          executor: pool.executor,
          scope: { kind: "executor_default" },
          expectedRevision: before?.updatedAt ?? null,
          target: { kind: "account_pool", poolId: pool.id },
        });
        api.overlays.toast(t("accounts.poolBoundDefaultToast", { name: pool.name, executor: execName }), {
          kind: "ok",
        });
      }
    } catch (err) {
      api.overlays.toast(formatUserError(err, t), { kind: "err" });
    }
  };

  const addScopedPoolBinding = async (
    pool: AccountPool,
    scope:
      | { kind: "project"; projectId: string; label: string }
      | { kind: "workspace"; workspaceId: string; label: string },
  ) => {
    if (!targetClient.bindings) return;
    const before = bindings.find(
      (binding) =>
        binding.executor === pool.executor &&
        (scope.kind === "project"
          ? binding.scope.kind === "project" && binding.scope.projectId === scope.projectId
          : binding.scope.kind === "workspace" && binding.scope.workspaceId === scope.workspaceId),
    );
    if (
      !(await api.overlays.confirm({
        title: pool.name,
        body: t("accountChoice.impact", { scope: scope.label, executor: pool.executor }),
        ok: t("common.save"),
      }))
    )
      return;
    try {
      await targetClient.bindings.upsert({
        executor: pool.executor,
        expectedRevision: before?.updatedAt ?? null,
        scope:
          scope.kind === "project"
            ? { kind: "project", projectId: scope.projectId }
            : { kind: "workspace", workspaceId: scope.workspaceId },
        target: { kind: "account_pool", poolId: pool.id },
      });
      api.overlays.toast(t("accounts.scopeBindingSaved", { scope: scope.label, agent: pool.name }), {
        kind: "ok",
      });
    } catch (err) {
      api.overlays.toast(formatUserError(err, t), { kind: "err" });
    }
  };

  const removeScopedBinding = async (bindingId: string) => {
    if (!targetClient.bindings) return;
    try {
      const before = bindings.find((item) => item.id === bindingId);
      if (
        !before ||
        !(await api.overlays.confirm({
          title: t("accountChoice.inherit"),
          body: t("accountChoice.impact", {
            scope: t(before.scope.kind === "project" ? "accounts.scopeProject" : "accounts.scopeWorkspace"),
            executor: before.executor,
          }),
          ok: t("accountChoice.inherit"),
        }))
      )
        return;
      await targetClient.bindings.remove(bindingId, before.updatedAt);
    } catch (err) {
      api.overlays.toast(formatUserError(err, t), { kind: "err" });
    }
  };

  const probePool = async (pool: AccountPool) => {
    if (!targetClient.pools || probingPoolId) return;
    setProbingPoolId(pool.id);
    try {
      await targetClient.pools.probe(pool.id, { force: true });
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
      await targetClient.pools.clearCooldown(pool.id, memberId);
      api.overlays.toast(t("accounts.poolCooldownClearedToast", { member: memberTitle }), { kind: "ok" });
    } catch (err) {
      api.overlays.toast(formatUserError(err, t), { kind: "err" });
    } finally {
      setClearingKey(null);
    }
  };

  const deletePool = async (pool: AccountPool) => {
    if (!targetClient.pools) return;
    const ok = await api.overlays.confirm({
      title: t("accounts.poolDeleteConfirmTitle"),
      body: t("accounts.poolDeleteConfirmBody", { name: pool.name }),
      ok: t("common.delete"),
      danger: true,
    });
    if (!ok) return;
    try {
      await targetClient.pools.remove(pool.id);
      api.overlays.toast(t("accounts.poolDeletedToast", { name: pool.name }), { kind: "ok" });
    } catch (err) {
      api.overlays.toast(formatUserError(err, t), { kind: "err" });
    }
  };

  const now = useAccountClock({ profiles, executors, quotas, pools });

  return (
    <SetSection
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
        {pools.length === 0 ? (
          <div className="set-row acct-profiles-empty">
            <span className="set-sub">{t("accounts.poolsEmpty")}</span>
          </div>
        ) : (
          pools.map((pool) => {
            const current = executors
              .find((item) => rawExecId(item.id) === pool.executor)
              ?.auth?.accounts.filter((item) => item.isActive);
            const policyScope = pool.policy?.scope;
            const plan = previewAccountPool(pool, {
              now,
              profile: (id) => profiles.find((entry) => entry.id === id),
              credential: (id) => credentials.find((entry) => entry.id === id),
              native: current?.length === 1 ? current[0] : null,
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
                  icon: "check",
                  checked: isDefault,
                  run: () => void toggleDefaultPool(pool, isDefault),
                });
                if (projects.length > 0 || workspaces.length > 0) {
                  items.push({
                    label: t("accounts.profileScopeAssign"),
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
              items.push({
                label: t("accounts.poolEdit"),
                icon: "edit",
                run: () => openEditPool(pool),
              });
              items.push({ sep: true });
              items.push({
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
                      {(!pool.policy ||
                        plan.candidates.some((item) => item.excluded && item.excluded !== "disabled")) && (
                        <span className="set-status att">{t("accountChoice.review")}</span>
                      )}
                      <span className="ag-prov-badge">
                        {plan.backup?.eligible.length
                          ? t("accountChoice.backups", { count: plan.backup.eligible.length })
                          : t("accountChoice.noBackup")}
                      </span>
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
                        disabled={probingPoolId === pool.id}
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
                  {pool.members.map((member, idx) => {
                    const info = describeTarget(
                      member.target,
                      profiles,
                      credentials,
                      t,
                      member.label,
                      pool.executor,
                      executors,
                    );
                    const health = pool.health?.[member.id];
                    const status = effectiveHealthStatus(member, health, now);
                    const excluded = plan.candidates[idx]?.excluded;
                    const limits = memberLimits(member, pool.executor, info.profile, executors, quotas);
                    const quota = limits && quotaSummary(t, locale, limits, null, now);
                    const cooldownKey = `${pool.id}:${member.id}`;
                    return (
                      <div className="acct-pool-member" key={member.id} data-pool-member-id={member.id}>
                        <span className="acct-pool-rank">#{idx + 1}</span>
                        <div className="acct-pool-member-info">
                          <span className="acct-pool-member-title">{info.title}</span>
                          <span className="acct-pool-member-sub">{info.subtitle}</span>
                        </div>
                        {quota ? (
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
                          {excluded && excluded !== "cooling_down" ? (
                            <span className="set-status att">{exclusionLabel(excluded, t)}</span>
                          ) : status === "unknown" ? (
                            <span className="ag-prov-badge">{t("usage.quotasStatusUnknown")}</span>
                          ) : status === "healthy" ? (
                            <span className="set-status ok">{t("accounts.poolStatusHealthy")}</span>
                          ) : status === "cooling_down" ? (
                            <span className="set-status att">
                              {t("accounts.poolStatusCoolingDown", {
                                time: formatCooldownClock(health?.cooldownUntil, locale),
                              })}
                            </span>
                          ) : status === "invalid" ? (
                            <span className="set-status err">{t("accounts.poolStatusInvalid")}</span>
                          ) : (
                            <span className="ag-prov-badge">{t("accounts.poolStatusDisabled")}</span>
                          )}
                          {canAuth && targetClient.pools && status === "cooling_down" ? (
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
