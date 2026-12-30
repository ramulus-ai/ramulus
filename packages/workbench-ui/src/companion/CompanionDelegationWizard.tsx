// Guided Companion Delegation Wizard (.dlg.wiz) using shared WizardOptionCard primitives
// for local & Peer Host Companions.
import { newCommandId } from "@ramulus/client";
import type { CompanionSummary } from "@ramulus/core";
import { DEFAULT_COMPANION_APPEARANCE } from "@ramulus/core";
import { useMemo, useState } from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import type { ShellApi } from "../shell/api.ts";
import { triggerHaptic } from "../shell/environment.ts";
import { useDialogDismiss } from "../ui/overlays.tsx";
import { WizardFooter, WizardHead, WizardOptionCard, WizardOptionGroup, WizardSection } from "../ui/Wizard.tsx";
import { CompanionAvatar } from "./CompanionAvatar.tsx";
import {
  type CompanionDelegationTarget,
  companionWorkError,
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

function targetSelectionKey(tgt: DelegationOption): string {
  return JSON.stringify([tgt.hostId, tgt.dataEpoch, rawCompanionId(tgt.companionId)]);
}

function isTargetEligible(tgt: DelegationOption): boolean {
  return tgt.status === "active" && (!("eligible" in tgt) || tgt.eligible);
}

function CompanionDelegationWizard({
  companionId,
  matterId,
  initialTitle,
  onCancel,
  onStarted,
}: CompanionDelegationWizardProps) {
  const t = useT();
  const { allCompanions, hostGroups } = useCompanionsDirectory();
  const { targets, targetState, refreshTargets, startDelegation } = useCompanionDelegations(companionId, {
    chooseTarget: true,
  });

  const [title, setTitle] = useState(initialTitle ?? "");
  const [brief, setBrief] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [selectedTargetKey, setSelectedTargetKey] = useState("");
  const [pendingId, setPendingId] = useState<string | null>(null);
  const locked = busy || !!pendingId;
  useDialogDismiss(() => busy);

  const currentHostId = allCompanions.find((c) => c.companionId === companionId)?.hostId;
  const rawSelfId = rawCompanionId(companionId);
  // Directory entries let the user start choosing during a slow read. Only
  // the returned eligibility for that exact Host, epoch and Companion can authorize Send.
  const options = useMemo<DelegationOption[]>(() => {
    const candidates = targetState === "loading" ? allCompanions : targetState === "ready" ? targets : [];
    return candidates.filter(
      (c) => c.status !== "archived" && !(rawCompanionId(c.companionId) === rawSelfId && c.hostId === currentHostId),
    );
  }, [allCompanions, currentHostId, rawSelfId, targets, targetState]);
  const selection = options.find((o) => targetSelectionKey(o) === selectedTargetKey && isTargetEligible(o));
  const activeTarget = targetState === "ready" && currentHostId ? selection : undefined;
  const lostTarget = targetState === "ready" && selectedTargetKey && !activeTarget;
  const noTargets = targetState === "ready" && !options.some(isTargetEligible);
  const canSubmit = Boolean(activeTarget && title.trim() && brief.trim() && !busy);

  const handleSubmit = async () => {
    if (!activeTarget || !canSubmit) return;
    setBusy(true);
    setError(null);
    try {
      const commandId = pendingId ?? newCommandId();
      const res = await startDelegation(
        {
          toCompanion: {
            hostId: activeTarget.hostId,
            dataEpoch: activeTarget.dataEpoch,
            companionId: rawCompanionId(activeTarget.companionId),
          },
          title: title.trim(),
          brief: brief.trim(),
          ...(matterId ? { matterId } : {}),
        },
        commandId,
      );
      const code = res.receipt?.error?.code;
      const unknown = res.transportUnknown || code === "outcome_unknown";
      setPendingId(unknown ? commandId : null);
      if (
        !unknown &&
        (code === "conflict" || code === "invalid_state" || code === "archived" || code === "workspace_unavailable")
      ) {
        // Eligibility may change again between the read and the command.
        setSelectedTargetKey("");
        setError(t("companion.delegate.chooseAgain"));
        void refreshTargets();
        return;
      }
      if (res.error || unknown) {
        setError(companionWorkError(t, res));
        return;
      }
      const delId = res.receipt?.result?.delegationId ?? "";
      onStarted?.(delId);
      onCancel();
    } catch {
      setError(t("err.generic"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="wiz-form companion-task-form">
      <div className="wiz-body">
        <WizardHead title={t("companion.delegate.wizardTitle")} sub={t("companion.delegate.wizardSub")} />

        {error ? (
          <div className="notice err" role="alert">
            <Icon name="info" cls="xs" />
            <span>{error}</span>
          </div>
        ) : null}

        <WizardSection title={t("companion.delegate.title")}>
          {targetState === "loading" ? <span role="status">{t("common.loading")}</span> : null}
          {lostTarget || noTargets || targetState === "error" ? (
            <div
              role={noTargets && !lostTarget ? "status" : "alert"}
              className={noTargets && !lostTarget ? "notice" : "notice err"}
            >
              {t(
                lostTarget
                  ? "companion.delegate.chooseAgain"
                  : noTargets
                    ? "companion.delegate.noTargets"
                    : "companion.delegate.loadFailed",
              )}
              <button
                type="button"
                className="btn xs"
                onClick={() => {
                  setSelectedTargetKey("");
                  setError(null);
                  void refreshTargets();
                }}
              >
                {t("common.retry")}
              </button>
            </div>
          ) : null}
          {options.length > 0 ? (
            <WizardOptionGroup mode="radio" label={t("companion.delegate.title")}>
              {options.map((tgt) => {
                const key = targetSelectionKey(tgt);
                const full = allCompanions.find((c) => targetSelectionKey(c) === key);
                const hostName =
                  ("hostName" in tgt && tgt.hostName) ||
                  hostGroups.find((g) => g.hostId === tgt.hostId)?.hostName ||
                  tgt.hostId;
                const eligible = isTargetEligible(tgt);
                const badge =
                  "transportMode" in tgt
                    ? tgt.transportMode === "local"
                      ? t("companion.delegate.localBadge")
                      : `${hostName} · ${t(`companion.delegate.mode.${tgt.transportMode}`)}`
                    : hostName;
                const description = eligible
                  ? badge
                  : `${badge} · ${t(tgt.status === "active" ? "companion.delegate.unavailable" : `companion.status.${tgt.status}`)}`;
                return (
                  <WizardOptionCard
                    key={key}
                    selected={!!selection && selectedTargetKey === key}
                    disabled={!eligible || locked}
                    onSelect={() => {
                      setSelectedTargetKey(key);
                      setError(null);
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
          ) : null}
        </WizardSection>

        <WizardSection title={t("companion.delegate.titleLabel")}>
          <input
            className="input"
            value={title}
            maxLength={160}
            readOnly={locked}
            aria-label={t("companion.delegate.titleLabel")}
            placeholder={t("companion.delegate.titlePlaceholder")}
            onChange={(e) => setTitle(e.target.value)}
          />
        </WizardSection>

        <WizardSection title={t("companion.delegate.briefLabel")}>
          <textarea
            className="input"
            rows={4}
            value={brief}
            maxLength={8000}
            readOnly={locked}
            aria-label={t("companion.delegate.briefLabel")}
            placeholder={t("companion.delegate.briefPlaceholder")}
            onChange={(e) => setBrief(e.target.value)}
          />
        </WizardSection>
      </div>

      <WizardFooter
        onCancel={onCancel}
        primaryType="button"
        primaryLabel={
          selection ? t("companion.delegate.sendTo", { name: selection.name }) : t("companion.delegate.start")
        }
        primaryBusy={busy}
        cancelDisabled={busy}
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
