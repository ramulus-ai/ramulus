import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useT } from "../../i18n.tsx";
import type { bindingActions } from "./binding-actions.ts";
import type { PendingPoolReview } from "./binding-review.ts";
import { missingCreationReceipt, PendingPoolCreation, poolCreateReviews } from "./pool-create-review.ts";

type Context = Parameters<typeof bindingActions>[0];

// The account center supplies the selected binding client. Never default a
// directory selection to the local Host when its client has disappeared.
function selectedClient(host: Context["api"]["host"], bindings: ReturnType<typeof bindingActions>["client"]) {
  if (!bindings) return;
  const { directory } = host;
  if (!directory) return host.client.bindings === bindings ? host.client : undefined;
  for (const row of host.getState().hostSources ?? []) {
    const candidate = directory.clientForHost?.(row.key);
    if (candidate?.bindings === bindings) return candidate;
  }
}

// Keep pending operations visible above the filters, even when the pool section is hidden.
// Deleting the last pool must leave a way to verify its outcome.
export function PoolReviewNotices({
  owner,
  api,
  pools,
  targetClient,
}: {
  owner: ReturnType<typeof bindingActions>;
  api: Context["api"];
  pools: Context["pools"];
  targetClient?: Context["targetClient"];
}) {
  const t = useT();
  const [checking, setChecking] = useState<string>();
  const { receipts, client } = owner;
  const pending = useSyncExternalStore(
    receipts?.subscribe ?? (() => () => {}),
    () => receipts?.poolSnapshot(),
    () => undefined,
  );
  const selected = targetClient ?? selectedClient(api.host, client);
  const creations = useMemo(
    () => (selected && (receipts || targetClient) ? poolCreateReviews(api, selected) : undefined),
    [api, selected, receipts, targetClient],
  );
  const [restored, setRestored] = useState<{ source: typeof creations; rows: PendingPoolCreation[] | null }>();
  useEffect(() => {
    if (!creations) return;
    let generation = 0;
    const refresh = () => {
      const read = ++generation;
      void creations.list().then(
        (rows) => {
          if (read === generation) setRestored({ source: creations, rows });
        },
        () => {
          if (read === generation) setRestored({ source: creations, rows: null });
        },
      );
    };
    const unsubscribe = creations.subscribe(refresh);
    refresh();
    return () => {
      generation++;
      unsubscribe();
    };
  }, [creations]);
  const rows = restored && creations?.current() && restored.source === creations ? restored.rows : [];
  const check = async (item: PendingPoolReview | PendingPoolCreation) => {
    setChecking(item.commandId);
    try {
      await item.recover();
      const message = t("accountAction.confirmed");
      api.overlays.toast(
        item instanceof PendingPoolCreation ? [t("accounts.poolWizardTitleNew"), message].join(" · ") : message,
        { kind: "ok" },
      );
    } catch (error) {
      const missing = item instanceof PendingPoolCreation && missingCreationReceipt(error, item.commandId);
      api.overlays.toast(
        missing ? t("accountAction.poolRetryGuide") : t("accountAction.checkChange", { id: item.commandId }),
        { kind: "err" },
      );
    } finally {
      setChecking(undefined);
    }
  };
  const notices = [...(pending ?? []), ...(rows ?? [])].map((item) => (
    <div className="notice account-review-pending" role="status" key={item.commandId}>
      <span>
        {item instanceof PendingPoolCreation
          ? [t("accounts.poolWizardTitleNew"), item.executor].join(" · ")
          : [
              t(item.action === "removePool" ? "accounts.poolDeleteConfirmTitle" : "accounts.poolEdit"),
              pools.find((pool) => pool.id === item.poolId)?.name ?? item.poolName,
            ].join(" · ")}
        {" · "}
        {t("accountAction.checkChange", { id: item.commandId })}
      </span>
      <button
        className="btn xs"
        type="button"
        disabled={
          !!checking ||
          !(item instanceof PendingPoolCreation
            ? selected?.pools?.confirmCreate
            : client?.recoverReview || client?.confirmReview)
        }
        onClick={() => void check(item)}
      >
        {checking === item.commandId ? t("common.loading") : t("accountAction.checkReceipt")}
      </button>
    </div>
  ));
  return (
    <>
      {rows === null && (
        <div className="notice" role="status">
          {t("accountAction.storageUnavailable")}
        </div>
      )}
      {notices}
    </>
  );
}
