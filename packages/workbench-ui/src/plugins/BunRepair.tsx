import type { PluginInstallation } from "@ramulus/core";
import { useLocale, useT } from "../i18n.tsx";
import { Disclosure } from "../ui/Disclosure.tsx";
import type { PluginTarget } from "./connection.ts";

type Repair = NonNullable<PluginInstallation["bunRepair"]>;

// This is an explanation of the Host's availability decision. Never infer it
// from a disabled button or let the hint disable another action.
export function localBunRepair(item: PluginInstallation, target: PluginTarget, offline: boolean): Repair | undefined {
  const hint = item.bunRepair;
  if (
    !hint ||
    offline ||
    !target.online ||
    target.session.aborted ||
    !target.operator ||
    target.remoteName ||
    item.workspaceId !== target.workspaceId ||
    item.origin !== "private" ||
    item.dataLocked ||
    (item.unavailable && item.unavailable !== "isolation_unavailable")
  )
    return;
  const actions = item.actions.filter(
    (id) => hint.actions.includes(id) && (item.unavailable || item.unavailableActions?.includes(id)),
  );
  if (actions.length) return { distribution: hint.distribution, actions };
}

export function BunRepair({ hint, showActions = false }: { hint: Repair; showActions?: boolean }) {
  const t = useT();
  const locale = useLocale();
  const selfManaged = hint.distribution === "self-managed";
  return (
    <div className="plugin-line">
      <span role="status" className="plugin-warning">
        {t("plugins.bunMissing")}
        {showActions ? (
          <>
            {" "}
            · <bdi>{new Intl.ListFormat(locale).format(hint.actions)}</bdi>
          </>
        ) : null}
      </span>
      <Disclosure summary={t("plugins.bunRepair")} bodyClassName="plugin-stack">
        <span>{t(selfManaged ? "plugins.bunRepairSelf" : "plugins.bunRepairDesktop")}</span>
        {selfManaged ? (
          <pre className="plugin-source" dir="ltr">
            <code>pnpm --filter @ramulus/host plugins:bun</code>
            {"\n"}
            <code>node start.mjs plugin-bun</code>
          </pre>
        ) : null}
      </Disclosure>
    </div>
  );
}
