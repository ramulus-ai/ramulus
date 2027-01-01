// Tool approvals use the shared card. Native confirmations only acknowledge the user's own action.
import {
  type ApprovalRiskTier,
  type CompanionPendingPermission,
  classifyApprovalRisk,
  redactApprovalText,
} from "@ramulus/core";
import { useMemo, useState } from "react";
import { formatUserError } from "../errors.ts";
import type { CommandOutcome } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { useShell } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";
import { type ApprovalActionOption, ApprovalRequestCard } from "../ui/ApprovalRequestCard.tsx";
import { writeClipboardText } from "../workbench/actions.tsx";
import { approvalGuidanceKey, approvalReason, approvalSummary } from "../workbench/model/approval-guidance.ts";
import { companionActionError } from "./companion-failure.ts";

export interface CompanionPermissionCardProps {
  permission: CompanionPendingPermission;
  compact?: boolean;
  onAnswer: (turnId: string, requestId: string, decision: "allow" | "deny") => Promise<CommandOutcome | void>;
}

const VALID_TIERS = new Set<ApprovalRiskTier>(["read", "write", "execute", "high_risk"]);

export function CompanionPermissionCard({ permission, compact = false, onAnswer }: CompanionPermissionCardProps) {
  const t = useT();
  const api = useShell();
  const [busy, setBusy] = useState<"allow" | "deny" | null>(null);

  const risk = useMemo(
    () =>
      permission.confirmation
        ? null
        : (permission.risk ??
          classifyApprovalRisk({
            title: permission.action,
            command: permission.command,
            detail: permission.detail,
          })),
    [permission.action, permission.command, permission.confirmation, permission.detail, permission.risk],
  );

  const submit = async (decision: "allow" | "deny") => {
    if (busy) return;
    setBusy(decision);
    triggerHaptic(api.platform, api.ui, decision === "deny" ? "warning" : "selection");
    try {
      const outcome = await onAnswer(permission.turnId, permission.requestId, decision);
      if (outcome && outcome.receipt?.status !== "accepted") {
        const code = outcome.receipt?.error?.code;
        const message =
          code === "not_found" || code === "invalid_state"
            ? t("companion.permission.unavailable")
            : companionActionError(outcome, t);
        api.overlays.toast(message, { kind: "err" });
      }
    } catch (err) {
      api.overlays.toast(formatUserError(err, t), { kind: "err" });
    } finally {
      setBusy(null);
    }
  };

  // Native confirmations may contain a one-time URL. Keep it selectable as plain
  // text and separate the user's completion signal from tool permission grants.
  if (!risk) {
    const acceptLabel = /https?:\/\//iu.test(permission.detail ?? "") ? t("question.urlAccept") : t("common.confirm");
    const target = permission.command || permission.risk?.command || permission.risk?.targetPaths?.join("\n");
    return (
      <section
        className={`card ask approval-card companion-confirmation${compact ? " is-compact" : ""}`}
        aria-label={t("companion.permission.title")}
      >
        <h5>{permission.action}</h5>
        {permission.detail ? <p>{permission.detail}</p> : null}
        {target && !permission.action.includes(target) && !permission.detail?.includes(target) ? (
          <p className="mono">{redactApprovalText(target)}</p>
        ) : null}
        <div className="acts approval-acts">
          {(["allow", "deny"] as const).map((decision) => (
            <button
              key={decision}
              type="button"
              className={`btn ${decision === "allow" ? "primary" : "approval-reject-btn"} ${compact ? "xs" : "sm"}`}
              disabled={busy !== null}
              aria-busy={busy === decision || undefined}
              onClick={() => void submit(decision)}
            >
              {busy === decision ? <span className="spin" /> : null}
              {decision === "allow" ? acceptLabel : t("question.urlDecline")}
            </button>
          ))}
        </div>
      </section>
    );
  }

  const riskTier: ApprovalRiskTier = VALID_TIERS.has(risk.riskTier as ApprovalRiskTier)
    ? (risk.riskTier as ApprovalRiskTier)
    : "execute";
  const summaryText = approvalSummary(risk, permission.action, t);
  const command = risk.command || permission.command || null;
  const techDetail = permission.detail || risk.technicalDetail || null;
  const actions: ApprovalActionOption[] = [
    {
      id: "allow",
      label: t("companion.permission.allowOnce"),
      hint: t("approval.optHint.allowOnce"),
      icon: "check",
      variant: "primary",
      busy: busy === "allow",
      disabled: busy !== null,
      onClick: () => void submit("allow"),
    },
    {
      id: "deny",
      label: t("companion.permission.deny"),
      hint: t("approval.optHint.deny"),
      icon: "x",
      variant: "reject",
      busy: busy === "deny",
      disabled: busy !== null,
      onClick: () => void submit("deny"),
    },
  ];

  return (
    <ApprovalRequestCard
      riskTier={riskTier}
      summary={summaryText}
      reason={approvalReason(permission.detail, command)}
      guide={t(approvalGuidanceKey(riskTier))}
      command={command}
      targetPaths={risk.targetPaths}
      cwd={risk.cwd}
      technicalDetail={techDetail !== command ? techDetail : null}
      compact={compact}
      actions={actions}
      onCopy={(text) => {
        void writeClipboardText(text).then((ok) => {
          if (ok) api.overlays.toast(t("msg.copied"));
        });
      }}
      ariaLabel={t("companion.permission.title")}
    />
  );
}
