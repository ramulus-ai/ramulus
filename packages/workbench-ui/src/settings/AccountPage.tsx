// Settings › Ramulus Account: dedicated home for optional Ramulus Account sign-in,
// profile & plan, local Host binding, cross-links to Hosts/Sync/Notifications/Devices,
// device-code approvals, linked OAuth providers, active Cloud sessions, and account deletion.
import { useT } from "../i18n.tsx";
import { PageHead } from "./controls.tsx";
import { RamulusAccountCard } from "./host/RamulusAccountCard.tsx";
import type { SettingPageId } from "./registry.ts";

export function AccountPage({
  onNavigate,
}: {
  onNavigate?: ((id: SettingPageId, key?: string) => void) | undefined;
} = {}) {
  const t = useT();
  return (
    <>
      <PageHead title={t("set.account")} lead={t("set.account.lead")} />
      <div className="set-section" data-setting="cloudAccount.title">
        <RamulusAccountCard
          mode="account"
          onNavigate={onNavigate}
          onPaired={(hostId) => onNavigate?.("host", hostId)}
        />
      </div>
    </>
  );
}
