// Guided Companion Delegation Wizard (.dlg.wiz) using shared WizardOptionCard primitives
// for local & Peer Host Companions.
import type { CompanionSummary } from "@ramulus/core";
import { DEFAULT_COMPANION_APPEARANCE } from "@ramulus/core";
import { formatTime } from "@ramulus/i18n/runtime";
import { useEffect, useMemo, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import type { ShellApi } from "../shell/api.ts";
import { triggerHaptic } from "../shell/environment.ts";
import { EmptyState } from "../ui/EmptyState.tsx";
import { WizardFooter, WizardHead, WizardOptionCard, WizardOptionGroup, WizardSection } from "../ui/Wizard.tsx";
import { CompanionAvatar } from "./CompanionAvatar.tsx";
import {
  type CompanionDelegationTarget,
  rawCompanionId,
  useCompanionDelegations,
  useCompanionsDirectory,
} from "./use-companion.ts";

interface CompanionDelegationWizardProps {
  companionId: string;
  matterId?: string | null | undefined;
  initialTitle?: string | undefined;
  onCancel: () => void;
  onStarted?: ((delegationId: string) => void) | undefined;
}

type DelegationOption = CompanionDelegationTarget | CompanionSummary;

function targetSelectionKey(tgt: Pick<DelegationOption, "hostId" | "companionId">): string {
  return `${tgt.hostId}:${rawCompanionId(tgt.companionId)}`;
}

function isTargetEligible(tgt: DelegationOption): boolean {
  return "eligible" in tgt ? tgt.eligible !== false : true;
}

function CompanionDelegationWizard({
  companionId,
  matterId,
  initialTitle,
  onCancel,
  onStarted,
}: CompanionDelegationWizardProps) {
  const t = useT();
  const locale = useLocale();
  const { allCompanions, hostGroups } = useCompanionsDirectory();
  const {
    targets,
    targetState,
    originHostId: currentHostId,
    loadingTargets,
    refreshTargets,
    startDelegation,
  } = useCompanionDelegations(companionId);

  const [title, setTitle] = useState(initialTitle ?? "");
  const [brief, setBrief] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void refreshTargets();
  }, [refreshTargets]);

  const rawSelfId = rawCompanionId(companionId);
  const options = useMemo<DelegationOption[]>(() => {
    const isSelf = (tgt: Pick<DelegationOption, "hostId" | "companionId">) =>
      rawCompanionId(tgt.companionId) === rawSelfId && (!currentHostId || tgt.hostId === currentHostId);
    if (targetState === "failed") {
      // A local summary cannot establish eligibility on a remote Host.
      return allCompanions.filter((c) => c.hostId === currentHostId && c.status === "active" && !isSelf(c));
    }
    return targets.filter((tgt) => !isSelf(tgt));
  }, [allCompanions, currentHostId, rawSelfId, targets, targetState]);

  // Companions from one directory share a timestamp. Format it once per snapshot.
  const catalogTimes = useMemo(() => {
    const times = new Map<number, string>();
    for (const { local, catalogUpdatedAt } of targets) {
      if (!local && catalogUpdatedAt !== undefined && !times.has(catalogUpdatedAt)) {
        times.set(catalogUpdatedAt, formatTime(catalogUpdatedAt, locale));
      }
    }
    return times;
  }, [locale, targets]);

  const members = useMemo(() => new Map(allCompanions.map((c) => [targetSelectionKey(c), c])), [allCompanions]);
  const hostNames = useMemo(() => new Map(hostGroups.map((group) => [group.hostId, group.hostName])), [hostGroups]);
  const retryable =
    targetState === "failed" ||
    targets.some((target) => !target.local && target.catalogStale && target.transportMode === "peer_direct");
  const [selectedTargetKey, setSelectedTargetKey] = useState<string>("");
  const firstEligible = useMemo(() => options.find(isTargetEligible) ?? null, [options]);
  const activeTarget = useMemo(() => {
    if (selectedTargetKey) {
      const hit = options.find((o) => targetSelectionKey(o) === selectedTargetKey && isTargetEligible(o));
      // A refresh must never redirect an explicit selection to a different peer.
      return hit ?? null;
    }
    return firstEligible;
  }, [firstEligible, options, selectedTargetKey]);
  const activeTargetKey = activeTarget ? targetSelectionKey(activeTarget) : "";

  const canSubmit = Boolean(
    !loadingTargets && activeTarget && isTargetEligible(activeTarget) && title.trim() && brief.trim() && !busy,
  );

  const handleSubmit = async () => {
    if (!canSubmit || !activeTarget) return;
    setBusy(true);
    setError(null);
    try {
      const res = await startDelegation({
        toCompanion: {
          hostId: activeTarget.hostId,
          dataEpoch: activeTarget.dataEpoch,
          companionId: rawCompanionId(activeTarget.companionId),
        },
        title: title.trim(),
        brief: brief.trim(),
        ...(matterId ? { matterId } : {}),
      });
      if (res.error) {
        setError(res.error);
        return;
      }
      const delId = (res.receipt?.result as { delegationId?: string } | undefined)?.delegationId ?? "";
      onStarted?.(delId);
      onCancel();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="wiz-form">
      <div className="wiz-body">
        <WizardHead title={t("companion.delegate.wizardTitle")} sub={t("companion.delegate.wizardSub")} />

        {error ? (
          <div className="notice err" role="alert">
            <Icon name="info" cls="xs" />
            <span>{error}</span>
          </div>
        ) : null}

        <WizardSection
          title={t("companion.delegate.title")}
          aside={
            <button
              type="button"
              className="btn xs ghost"
              disabled={loadingTargets || busy}
              onClick={() => void refreshTargets(true)}
            >
              <Icon name="reload" cls="xs" />
              {retryable ? t("common.retry") : t("companion.action.refresh")}
            </button>
          }
        >
          {targetState === "failed" ? (
            <div className="notice err" role="alert">
              {t("state.failed")}
            </div>
          ) : null}
          {options.length === 0 ? (
            loadingTargets || targetState === "idle" ? (
              <div role="status">{t("common.loading")}</div>
            ) : targetState === "failed" ? null : (
              <EmptyState surface="rail" scene="companion" title={t("companion.delegate.noTargets")} />
            )
          ) : (
            <WizardOptionGroup mode="radio" label={t("companion.delegate.title")}>
              {options.map((tgt) => {
                const key = targetSelectionKey(tgt);
                const full = members.get(key);
                const hostName = ("hostName" in tgt && tgt.hostName) || hostNames.get(tgt.hostId) || tgt.hostId;
                const transport = "transportMode" in tgt ? tgt.transportMode : "local";
                const eligible = isTargetEligible(tgt);
                const ineligibleReason = "ineligibleReason" in tgt ? tgt.ineligibleReason : null;
                const badge =
                  transport === "local"
                    ? t("companion.delegate.localBadge")
                    : `${hostName} · ${t(`companion.delegate.mode.${transport}`)}`;
                const remote = "local" in tgt && !tgt.local ? tgt : null;
                const time =
                  remote?.catalogUpdatedAt === undefined ? undefined : catalogTimes.get(remote.catalogUpdatedAt);
                const freshness = time
                  ? t(
                      remote?.catalogStale ? "companion.delegate.catalogStaleAt" : "companion.delegate.catalogUpdated",
                      { time },
                    )
                  : remote?.catalogStale
                    ? t("companion.delegate.catalogStale")
                    : null;
                const description = [badge, freshness, !eligible && ineligibleReason].filter(Boolean).join(" · ");
                return (
                  <WizardOptionCard
                    key={key}
                    selected={activeTargetKey === key}
                    disabled={!eligible}
                    onSelect={() => {
                      if (eligible) setSelectedTargetKey(key);
                    }}
                    leading={
                      <CompanionAvatar
                        companionId={full?.companionId}
                        appearance={full?.appearance ?? DEFAULT_COMPANION_APPEARANCE}
                        size={32}
                      />
                    }
                    title={tgt.name}
                    description={description}
                    compact
                  />
                );
              })}
            </WizardOptionGroup>
          )}
        </WizardSection>

        <WizardSection title={t("companion.delegate.titleLabel")}>
          <input
            className="input"
            value={title}
            placeholder={t("companion.delegate.titlePlaceholder")}
            onChange={(e) => setTitle(e.target.value)}
          />
        </WizardSection>

        <WizardSection title={t("companion.delegate.briefLabel")}>
          <textarea
            className="input"
            rows={4}
            value={brief}
            placeholder={t("companion.delegate.briefPlaceholder")}
            onChange={(e) => setBrief(e.target.value)}
          />
        </WizardSection>
      </div>

      <WizardFooter
        onCancel={onCancel}
        primaryType="button"
        primaryLabel={t("companion.delegate.start")}
        primaryDisabled={!canSubmit}
        onPrimary={() => void handleSubmit()}
      />
    </div>
  );
}

export function openCompanionDelegationWizard(
  api: ShellApi,
  opts: {
    companionId: string;
    matterId?: string | null | undefined;
    initialTitle?: string | undefined;
    onStarted?: ((delegationId: string) => void) | undefined;
  },
): void {
  triggerHaptic(api.platform, api.ui, "selection");
  api.overlays.dialog(
    (close) => (
      <CompanionDelegationWizard
        companionId={opts.companionId}
        matterId={opts.matterId}
        initialTitle={opts.initialTitle}
        onCancel={close}
        onStarted={opts.onStarted}
      />
    ),
    {
      title: api.t("companion.delegate.wizardTitle"),
      cls: "wiz",
    },
  );
}
