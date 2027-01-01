import type { Receipt } from "@ramulus/core";
import { draftKey, type ShellApi } from "../shell/api.ts";

export function openEmptyDraft(api: Pick<ShellApi, "openTab">, workspaceId: string) {
  // Never reuse the current pane's saved draft or invoke automatic stash restoration.
  api.openTab(draftKey(workspaceId), { dest: "workbench", forceWorkspace: true });
}

export function reviewCarriedCreate(
  api: Pick<ShellApi, "openTab" | "t"> & { overlays: Pick<ShellApi["overlays"], "dialog"> },
  workspaceId: string,
  receipt: Receipt,
  destination: string | undefined,
): Promise<boolean> {
  const { t, overlays } = api;
  const result = receipt.result;
  const through = Number(result?.through);
  const canConfirm =
    receipt.status === "rejected" &&
    receipt.error?.code === "handoff_confirmation_required" &&
    !!destination &&
    !!result?.confirmCommandId &&
    Number.isSafeInteger(through) &&
    through > 0;
  const billing =
    result?.billing === "metered"
      ? t("accountChoice.paidFilter")
      : result?.billing === "subscription"
        ? t("carriedCreate.subscription")
        : t("accountChoice.billing");
  return new Promise((resolve) => {
    overlays.dialog(
      (close) => (
        <div className="dlg-confirm-body">
          <div className="dlg-confirm-copy">
            {canConfirm && destination
              ? t("carriedCreate.body", { name: destination, through, billing })
              : t("carriedCreate.blocked")}
          </div>
          <button
            type="button"
            className="link-btn"
            onClick={() => {
              close();
              openEmptyDraft(api, workspaceId);
            }}
          >
            {t("accountChoice.newChat")}
          </button>
        </div>
      ),
      {
        title: canConfirm ? t("carriedCreate.title") : t("carriedCreate.unavailable"),
        cls: "confirm",
        onClose: () => resolve(false),
        foot: (close) => (
          <>
            <button type="button" className="btn ghost" data-dialog-autofocus onClick={close}>
              {t("common.cancel")}
            </button>
            {canConfirm && (
              <button
                type="button"
                className="btn primary"
                onClick={() => {
                  resolve(true);
                  close();
                }}
              >
                {t("carriedCreate.sendOnce")}
              </button>
            )}
          </>
        ),
      },
    );
  });
}
