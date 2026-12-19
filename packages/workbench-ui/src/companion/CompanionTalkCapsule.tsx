import type { CompanionStreamPhase, CompanionSummary, CompanionTurn } from "@ramulus/core";
import { Icon } from "../icons.tsx";
import type { ShellApi } from "../shell/api.ts";
import { useShell } from "../shell/context.ts";
import type { MenuItem } from "../ui/overlays.tsx";
import { CompanionActivityLabel, turnActivityItems } from "./CompanionActivityLabel.tsx";
import { CompanionAvatar } from "./CompanionAvatar.tsx";
import { useLiveCompanionPose } from "./companion-motion.ts";
import { resolveCompanionDisplayStatus } from "./display-status.ts";
import { openCompanionViewTab } from "./keys.ts";

export interface CompanionTalkCapsuleProps {
  companion: CompanionSummary;
  turns: readonly CompanionTurn[];
  phase: CompanionStreamPhase | null;
  online: boolean;
  pendingPermissions: number;
  quiet: boolean;
  onSearch: () => void;
}

export function talkMenuItems(api: ShellApi, companionId: string, onSearch: () => void): MenuItem[] {
  return [
    { label: api.t("companion.search.label"), icon: "search", run: onSearch },
    {
      label: api.t("companion.studio.title"),
      icon: "palette",
      run: () => openCompanionViewTab(api, "studio", { companionId }),
    },
    {
      label: api.t("companion.view.settings"),
      icon: "sliders",
      run: () => openCompanionViewTab(api, "settings", { companionId }),
    },
  ];
}

/** Scope the portrait, live activity and menu to this Talk pane, including split views. */
export function CompanionTalkCapsule({
  companion,
  turns,
  phase,
  online,
  pendingPermissions,
  quiet,
  onSearch,
}: CompanionTalkCapsuleProps) {
  const api = useShell();
  const { companionId, appearance, name } = companion;
  const status = resolveCompanionDisplayStatus(companion, {
    connection: online ? "live" : "offline",
    phase,
    quiet,
    pendingPermissions,
  });
  const pose = useLiveCompanionPose(companionId, status.pose, turns);
  return (
    <button
      type="button"
      className="companion-talk-capsule"
      aria-haspopup="menu"
      aria-label={`${name} · ${api.t("common.more")}`}
      onClick={(event) => {
        const items = talkMenuItems(api, companionId, onSearch);
        if (phase) items.unshift(...turnActivityItems(api, phase), { sep: true });
        api.overlays.menu(event.currentTarget, items, { align: "center", side: "bottom" });
      }}
    >
      <CompanionAvatar
        companionId={companionId}
        appearance={appearance}
        motion="hero"
        followWork
        state={pose}
        size={30}
      />
      <CompanionActivityLabel name={name} status={status} phase={phase} />
      <Icon name="chev" cls="xs companion-talk-chevron" />
    </button>
  );
}
