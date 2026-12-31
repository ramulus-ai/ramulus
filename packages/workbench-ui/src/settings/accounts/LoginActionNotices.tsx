import { type HostClient, LoginNotAppliedError } from "@ramulus/client";
import { useEffect, useMemo, useState } from "react";
import { useT } from "../../i18n.tsx";
import type { ShellApi } from "../../shell/api.ts";
import { loginActions, type PendingLoginAction, subscribeLoginActions } from "../../workbench/model/login-action.ts";

export function LoginActionNotices({ api, client }: { api: ShellApi; client: HostClient }) {
  const t = useT();
  const actions = useMemo(() => loginActions(api, client), [api, client]);
  const [rows, setRows] = useState<PendingLoginAction[]>([]);
  const [checking, setChecking] = useState<string>();
  const [unresolved, setUnresolved] = useState<string>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let generation = 0;
    const refresh = () => {
      const read = ++generation;
      void actions.list().then(
        (next) => {
          if (read !== generation || !actions.current()) return;
          setRows(next);
          setFailed(false);
        },
        () => {
          if (read === generation && actions.current()) setFailed(true);
        },
      );
    };
    const unsubscribe = subscribeLoginActions(refresh);
    refresh();
    return () => {
      generation++;
      unsubscribe();
    };
  }, [actions]);

  async function check(id: string) {
    setChecking(id);
    try {
      const result = await actions.check(id);
      if (!actions.current()) return;
      api.overlays.toast(
        result.readback === "mismatch"
          ? t("accounts.profileAction.receiptMismatch")
          : result.localOnly
            ? t("accounts.profileAction.receiptLocal")
            : t("accounts.profileAction.receiptObserved"),
        { kind: "info" },
      );
      setUnresolved(undefined);
    } catch (error) {
      if (!actions.current()) return;
      if (error instanceof LoginNotAppliedError && error.commandId === id) {
        setUnresolved(undefined);
        api.overlays.toast(t("accounts.profileAction.receiptRejected"), { kind: "info" });
      } else setUnresolved(id);
    } finally {
      setChecking(undefined);
    }
  }

  async function stopTracking(id: string) {
    const ok = await api.overlays.confirm({
      title: t("accounts.profileAction.stopTracking"),
      body: t("accounts.profileAction.stopBody"),
      ok: t("accounts.profileAction.stopTracking"),
      danger: true,
    });
    if (!ok || !actions.current()) return;
    try {
      await actions.stopTracking(id);
    } catch {
      if (actions.current()) api.overlays.toast(t("accountAction.checkChange", { id }), { kind: "err" });
    }
  }

  if (!actions.current()) return null;
  if (failed)
    return (
      <div className="notice" role="status">
        {t("accountAction.storageUnavailable")}
      </div>
    );
  return rows.map(({ commandId, executor, action }) => (
    <div
      className="notice account-review-pending account-login-status"
      role="status"
      key={commandId}
      data-command-id={commandId}
      title={t("accountAction.checkChange", { id: commandId })}
    >
      <span>
        {executor} ·{" "}
        {action === "switch"
          ? t("accounts.switchAccount")
          : action === "disconnect"
            ? t("auth.disconnectMagpie")
            : t("accounts.logout")}
        {" · "}
        {t("accounts.profileAction.awaitingReceipt")}
        {rows.some((item) => item.executor === executor && item.action === action && item.commandId !== commandId) &&
          ` · ${commandId.slice(-8)}`}
      </span>
      <button type="button" className="btn xs" disabled={!!checking} onClick={() => void check(commandId)}>
        {checking === commandId ? t("common.loading") : t("accountAction.checkReceipt")}
      </button>
      {unresolved === commandId && (
        <>
          <span>{t("accounts.profileAction.unknown")}</span>
          <button type="button" className="btn xs" disabled={!!checking} onClick={() => void stopTracking(commandId)}>
            {t("accounts.profileAction.stopTracking")}
          </button>
        </>
      )}
    </div>
  ));
}
