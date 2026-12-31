import { CommandOutcomeUnknownError, type HostClient, HostRequestError } from "@ramulus/client";
import type { AccountSummary, AgentProfile, displayedLogin, ExecutorInfo } from "@ramulus/core";
import { formatUserError } from "../../errors.ts";
import type { ShellApi } from "../../shell/api.ts";
import { loginActionError, loginActions } from "../../workbench/model/login-action.ts";

/** Keep ordinary labels short. Only expose additional identifiers when two
 * sign-ins would otherwise have the same visible name and organization. */
export function loginScopeLabel(item: AccountSummary, accounts: readonly AccountSummary[]) {
  const scope = (a: AccountSummary) => a.orgOrWorkspace || a.organizationId || a.workspaceAccountId;
  const name = (a: AccountSummary) => a.email || a.displayName || a.id;
  const matches = accounts.filter(
    (a) => a.provider === item.provider && name(a) === name(item) && scope(a) === scope(item),
  );
  const label = scope(item);
  const differs = (a: AccountSummary) =>
    a.organizationId !== item.organizationId || a.workspaceAccountId !== item.workspaceAccountId;
  const extra = matches.some(differs) ? [item.organizationId, item.workspaceAccountId] : [];
  if (matches.some((a) => !differs(a) && a.id !== item.id)) extra.push(item.id);
  return [label, ...extra].filter((value, index, all) => value && all.indexOf(value) === index).join(" · ");
}

/** Both settings panels use the same reviewed destination and pending receipt journal. */
export async function changeReviewedLogin(options: {
  api: ShellApi;
  targetClient: HostClient;
  exec: ExecutorInfo;
  rawId: string;
  hostName: string;
  location: NonNullable<ReturnType<typeof displayedLogin>>;
  active: AccountSummary;
  account: AccountSummary;
  switchTo?: AccountSummary | undefined;
  setBusy: (id: string | null) => void;
  onSuccess?: () => void;
  sharedDefault?: () => string | null;
  onCheck: (profile?: AgentProfile) => Promise<void>;
}) {
  const { api, targetClient, exec, rawId, location, active, account, switchTo } = options;
  const auth = targetClient.agentAuth;
  if (!auth) return;
  const t = api.t;
  if (auth.confirmLogin && !exec.accountLifecycle?.loginReceipt) {
    api.overlays.toast(t("accountChoice.upgrade"), { kind: "err" });
    return;
  }
  const { profile, localOnly, review } = location;
  const actions = loginActions(api, targetClient);
  const accounts = [...(exec.auth?.accounts ?? []), active, account, ...(switchTo ? [switchTo] : [])];
  const label = (item: AccountSummary) =>
    [item.provider, item.email ?? item.displayName ?? item.id, loginScopeLabel(item, accounts)]
      .filter(Boolean)
      .join(" · ");
  const body = switchTo
    ? profile
      ? t("accounts.profileAction.switchProfile", { profile: profile.name, from: label(active), to: label(switchTo) })
      : t("accountChoice.sharedBody", {
          host: options.hostName,
          executor: exec.name,
          from: label(active),
          to: label(switchTo),
        })
    : localOnly
      ? t("auth.disconnectMagpieNote")
      : profile
        ? t("accounts.profileAction.profileLogout", {
            host: options.hostName,
            profile: profile.name,
            account: label(account),
          })
        : t("accounts.profileAction.sharedLogout", { host: options.hostName, account: label(account) });
  const ok = await api.overlays.confirm({
    title: switchTo
      ? t("accounts.switchAccount")
      : localOnly
        ? t("auth.disconnectMagpie")
        : t("accounts.logoutConfirmTitle", { name: exec.name }),
    body,
    ok: switchTo ? t("accounts.switchAccount") : localOnly ? t("host.disconnect") : t("accounts.logout"),
    danger: !switchTo,
  });
  if (!ok) return;
  options.setBusy(rawId);
  let changed = false;
  try {
    const result = await actions
      .perform(
        rawId,
        switchTo ? "switch" : localOnly ? "disconnect" : "logout",
        (...options) =>
          switchTo
            ? auth.switchAccount(
                rawId,
                {
                  profileId: profile?.id ?? null,
                  accountId: switchTo.id,
                  provider: switchTo.provider,
                  organizationId: switchTo.organizationId ?? null,
                  workspaceAccountId: switchTo.workspaceAccountId ?? null,
                  expectedActiveAccountId: active.id,
                  expectedActiveProvider: active.provider,
                  expectedActiveOrganizationId: active.organizationId ?? null,
                  expectedActiveWorkspaceAccountId: active.workspaceAccountId ?? null,
                  review,
                },
                ...options,
              )
            : auth.logout(
                rawId,
                account.provider,
                account.id,
                profile?.id ?? null,
                {
                  ...review,
                  targetOrganizationId: account.organizationId ?? null,
                  targetWorkspaceAccountId: account.workspaceAccountId ?? null,
                },
                ...options,
              ),
        profile?.id ?? null,
      )
      .catch((err: unknown) => {
        if (err instanceof HostRequestError && err.code === "account_changed") {
          changed = true;
          return null;
        }
        if (
          err instanceof CommandOutcomeUnknownError ||
          (err instanceof HostRequestError && err.code === "outcome_unknown")
        )
          return null;
        throw err;
      });
    if (auth.confirmLogin && !actions.current()) {
      api.overlays.toast(t("accounts.profileAction.changed"), { kind: "err" });
      return;
    }
    if (result?.ok && result.readback === "observed" && Boolean(result.localOnly) === localOnly) {
      const detail = switchTo && !profile ? options.sharedDefault?.() : null;
      api.overlays.toast(
        switchTo
          ? profile
            ? t("accounts.profileAction.switched", { account: label(switchTo) })
            : [
                t("accountChoice.changed", { account: label(switchTo) }),
                detail && t("newAgent.authEffectiveDefault", { detail }),
              ]
                .filter(Boolean)
                .join(" · ")
          : localOnly
            ? t("accounts.profileAction.disconnected", { name: exec.name })
            : t("accounts.logoutOk", { name: profile?.name ?? exec.name }),
        { kind: "ok" },
      );
      options.onSuccess?.();
      return;
    }
    const check = await api.overlays.confirm({
      title: t("accounts.profileProbe"),
      body: changed
        ? t("accounts.profileAction.changed")
        : result?.readback === "mismatch" && result.actual
          ? t("accounts.profileAction.mismatch", { account: label(result.actual) })
          : t("accounts.profileAction.unknown"),
      ok: t("accounts.profileProbe"),
    });
    if (check && (!auth.confirmLogin || actions.current())) {
      await options.onCheck(profile);
    }
  } catch (err) {
    api.overlays.toast(loginActionError(err, t) ?? formatUserError(err, t), { kind: "err" });
  } finally {
    options.setBusy(null);
  }
}
