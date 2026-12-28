import type { HostClient } from "@ramulus/client";
import { type NativeDeviceAction, NativeSnapshotName, type NativeSnapshots } from "@ramulus/core";
import { useEffect, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useShell } from "../shell/context.ts";
import { formDialog } from "../ui/form-dialog.tsx";

import { type ArtworkReader, DeviceArtwork } from "./DeviceArtwork.tsx";

type Snapshot = Extract<NativeDeviceAction, { kind: "snapshot" }>;
type Props = {
  artwork?: ArtworkReader;
  id: string;
  avd: string;
  read: NonNullable<NonNullable<HostClient["nativeDevices"]>["snapshots"]>;
  visible: boolean;
  busy: boolean;
  perform: (action: Snapshot, onSuccess: () => void) => Promise<void>;
};

export function DeviceSnapshots({ id, avd, read, visible, busy, perform, artwork }: Props) {
  const t = useT();
  const { overlays } = useShell();
  const locale = useLocale();
  const date = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
  const [entries, setEntries] = useState<NativeSnapshots["snapshots"]>([]);
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const [pending, setPending] = useState<Snapshot | null>(null);
  const disabled = busy || !!pending || state !== "ready";
  useEffect(() => {
    if (!visible || state !== "loading" || busy) return;
    const controller = new AbortController();
    const { signal } = controller;
    queueMicrotask(async () => {
      if (signal.aborted) return;
      try {
        const { snapshots } = await read(id, avd, signal);
        if (!signal.aborted) {
          setEntries(snapshots);
          setState("ready");
        }
      } catch {
        if (!signal.aborted) setState("error");
      }
    });
    return () => controller.abort();
  }, [id, avd, read, visible, state, busy]);

  async function run(operation: Snapshot["operation"], name: string) {
    if (disabled) return;
    if (
      operation !== "save" &&
      !(await overlays.confirm({
        title: t(operation === "load" ? "mobileTools.restoreSnapshot" : "mobileTools.deleteSnapshot"),
        body: t(operation === "load" ? "mobileTools.restoreWarning" : "mobileTools.deleteSnapshotWarning", {
          name,
          device: avd,
        }),
        ok: t(operation === "load" ? "mobileTools.restoreSnapshot" : "mobileTools.deleteSnapshot"),
        danger: true,
      }))
    )
      return;
    const action: Snapshot = { id, avd, name, kind: "snapshot", operation };
    setPending(action);
    try {
      await perform(action, () =>
        overlays.toast(
          t(
            operation === "save"
              ? "mobileTools.snapshotSaved"
              : operation === "load"
                ? "mobileTools.snapshotRestored"
                : "mobileTools.snapshotDeleted",
            { name },
          ),
        ),
      );
    } finally {
      setPending(null);
      setState("loading");
    }
  }

  function create() {
    formDialog(overlays, {
      title: t("mobileTools.createSnapshot"),
      sub: avd,
      fields: [{ id: "name", label: t("mobileTools.snapshotName"), maxLength: 64 }],
      ok: t("mobileTools.createSnapshot"),
      submit: async ({ name }) => {
        const value = name?.trim() ?? "";
        if (!NativeSnapshotName.safeParse(value).success)
          return { field: "name", message: t("mobileTools.snapshotInvalid") };
        if (entries.some(({ name }) => name.toLowerCase() === value.toLowerCase()))
          return { field: "name", message: t("mobileTools.snapshotDuplicate") };
        void run("save", value);
        return null;
      },
    });
  }
  const retry = t(state === "error" ? "common.retry" : "right.refresh");
  return (
    <section className="device-journal device-apps device-snapshots" aria-label={t("mobileTools.snapshots")}>
      <div className="device-app-heading">
        <strong>{t("mobileTools.snapshots")}</strong>
        <button
          className="ibtn"
          type="button"
          aria-label={retry}
          data-tip={retry}
          disabled={busy || state === "loading" || !!pending}
          onClick={() => setState("loading")}
        >
          {state === "loading" ? <span className="spin" /> : <Icon name="reload" />}
        </button>
        <button type="button" className="btn" disabled={disabled} onClick={create}>
          <Icon name="plus" cls="sm" />
          {t("mobileTools.createSnapshot")}
        </button>
      </div>
      {pending && (
        <div className="device-snapshot-progress" role="status">
          <span className="spin" />
          <span className="ell">
            {t(
              pending.operation === "save"
                ? "mobileTools.savingSnapshot"
                : pending.operation === "load"
                  ? "mobileTools.restoringSnapshot"
                  : "mobileTools.deletingSnapshot",
              { name: pending.name },
            )}
          </span>
        </div>
      )}
      {state === "error" && (
        <span role="alert" className="device-issue">
          {t("mobileTools.snapshotFailed")}
        </span>
      )}
      {!entries.length && state === "ready" && !pending && (
        <div className="device-app-empty" role="status">
          <Icon name="clock" />
          <strong>{t("mobileTools.noSnapshots")}</strong>
        </div>
      )}
      {!!entries.length && (
        <div className="device-app-scroll">
          <div className="device-choices">
            {entries.map(({ name, savedAt }) => (
              <div className="device-entry" key={name}>
                <div className="device-choice">
                  <DeviceArtwork
                    key={savedAt ?? name}
                    read={savedAt === undefined ? undefined : artwork}
                    visible={visible && state === "ready"}
                    target={{ kind: "snapshotImage", id, avd, name, savedAt: savedAt ?? 0 }}
                  >
                    <span className="device-snapshot-icon">
                      <Icon name="clock" />
                    </span>
                  </DeviceArtwork>
                  <span>
                    <b className="ell" dir="auto" data-tip={name}>
                      {name}
                    </b>
                    {savedAt !== undefined && (
                      <small>
                        <time dateTime={new Date(savedAt).toISOString()}>{date.format(savedAt)}</time>
                      </small>
                    )}
                  </span>
                </div>
                <button
                  type="button"
                  className="ibtn"
                  aria-label={`${t("mobileTools.restoreSnapshot")} · ${name}`}
                  data-tip={t("mobileTools.restoreSnapshot")}
                  disabled={disabled}
                  onClick={() => void run("load", name)}
                >
                  <Icon name="undo" />
                </button>
                <button
                  type="button"
                  className="ibtn"
                  aria-label={`${t("mobileTools.deleteSnapshot")} · ${name}`}
                  data-tip={t("mobileTools.deleteSnapshot")}
                  disabled={disabled}
                  onClick={() => void run("delete", name)}
                >
                  <Icon name="trash" />
                </button>
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
