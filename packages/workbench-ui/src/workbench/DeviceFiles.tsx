import { type HostClient, newCommandId } from "@ramulus/client";
import {
  NATIVE_DOWNLOADS,
  NATIVE_FILE_MAX_BYTES,
  NativeFileName,
  type NativeFiles,
  type NativeResult,
} from "@ramulus/core";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { Icon, InlineFileIcon } from "../icons.tsx";
import { waitNative } from "../native-operation.ts";
import { saveClientFileDetailed } from "../platform-io.ts";
import { useShell } from "../shell/context.ts";
import { DeviceLoading, DeviceRefresh } from "./DeviceStatus.tsx";

type Transfer = { kind: "upload"; file: File } | { kind: "download"; name: string };
type Phase = "uploading" | "downloading" | "writing" | "checking" | "cancelling";
type Props = {
  devices: NonNullable<HostClient["nativeDevices"]>;
  instance: string;
  id: string;
  avd: string;
  visible: boolean;
  dropped: File | null;
  consume: () => void;
  setBusy: (busy: boolean) => void;
};
const nameOf = (job: Transfer) => (job.kind === "upload" ? job.file.name : job.name);
export function DeviceFiles({ devices, instance, id, avd, visible, dropped, consume, setBusy }: Props) {
  const t = useT();
  const api = useShell();
  const locale = useLocale();
  const picker = useRef<HTMLInputElement>(null);
  const [files, setFiles] = useState<NativeFiles["files"] | null>(null);
  const [state, update] = useState<"loading" | "ready" | "error">("loading");
  const [job, setJob] = useState<Transfer | null>(null);
  const [phase, setPhase] = useState<Phase>("uploading");
  const [failure, setFailure] = useState<"unknown" | "conflict" | "transferFailed" | null>(null);
  const running = useRef<AbortController | null>(null);
  const busy = !!job && !failure;
  const list = devices.files;
  useEffect(() => {
    if (!visible || !list || state !== "loading") return;
    const controller = new AbortController();
    const { signal } = controller;
    queueMicrotask(async () => {
      if (signal.aborted) return;
      try {
        const result = await list(id, avd, signal);
        if (!signal.aborted) {
          setFiles(result.files);
          update("ready");
        }
      } catch {
        if (!signal.aborted) update("error");
      }
    });
    return () => controller.abort();
  }, [visible, id, avd, list, state]);
  useEffect(
    () => () => {
      running.current?.abort();
      setBusy(false);
    },
    [setBusy],
  );

  async function begin(task: Transfer) {
    if (
      running.current ||
      !visible ||
      state !== "ready" ||
      files === null ||
      !devices.upload ||
      !devices.download ||
      !devices.cancelUpload
    )
      return;
    const name = nameOf(task);
    if (!NativeFileName.safeParse(name).success || (task.kind === "upload" && task.file.size > NATIVE_FILE_MAX_BYTES)) {
      api.overlays.toast(t("mobileTools.invalidFile"));
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    running.current = controller;
    setBusy(true);
    setJob(task.kind === "download" ? task : null);
    setFailure(null);
    setPhase(task.kind === "upload" ? "uploading" : "downloading");
    let failed: typeof failure = null;
    try {
      if (task.kind === "download") {
        const blob = await devices.download(id, avd, name, signal);
        signal.throwIfAborted();
        const saved = await saveClientFileDetailed({ blob, filename: name }, api.platform);
        if (saved.canceled) return;
        if (!saved.saved) throw new Error("failed");
        api.overlays.toast(t("media.savedToast", { name: saved.filename ?? name }));
        return;
      }
      const replace = files.some((file) => file.name === name);
      if (
        !(await api.overlays.confirm({
          title: t(replace ? "mobileTools.replace" : "mobileTools.upload"),
          body: t("mobileTools.fileTarget", { device: avd, path: `${NATIVE_DOWNLOADS}/${name}` }),
          ok: t(replace ? "mobileTools.replace" : "mobileTools.upload"),
          danger: replace,
        })) ||
        signal.aborted
      )
        return;
      setJob(task);
      const key = { instance, commandId: newCommandId() };
      // Cancel only this upload. Still resolve its receipt if the final
      // rename won the race with the user's cancellation.
      const cancel = () => void devices.cancelUpload?.(key).catch(() => {});
      signal.addEventListener("abort", cancel, { once: true });
      try {
        let receipt: NativeResult | undefined;
        try {
          receipt = await devices.upload(
            { ...key, id, avd, name, ...(replace ? { replace: true as const } : {}) },
            task.file,
            signal,
          );
        } catch {
          // A lost response can only be recovered using its original key.
        }
        const result = await waitNative(
          devices,
          key,
          "upload",
          AbortSignal.timeout(105000),
          receipt,
          ({ transfer }) => {
            if (!signal.aborted && transfer && transfer !== "cancelled") setPhase(transfer);
          },
        );
        if (result.state === "ok") api.overlays.toast(t("mobileTools.uploaded", { name }));
        else if (result.transfer !== "cancelled") {
          if (result.state === "unknown") failed = "unknown";
          else if (result.state === "conflict") failed = "conflict";
          else failed = "transferFailed";
        }
      } finally {
        signal.removeEventListener("abort", cancel);
        update("loading");
      }
    } catch {
      if (!signal.aborted) failed = "transferFailed";
    } finally {
      running.current = null;
      setBusy(false);
      setFailure(failed);
      if (!failed) setJob(null);
    }
  }
  const accept = useEffectEvent((file: File) => {
    consume();
    void begin({ kind: "upload", file });
  });
  useEffect(() => {
    if (dropped && visible && state === "ready" && !busy) accept(dropped);
  }, [dropped, state, visible, busy]);
  const disabled = !visible || busy || state !== "ready";
  function size(bytes: number) {
    const unit = bytes >= 1000000 ? "megabyte" : bytes >= 1000 ? "kilobyte" : "byte";
    return new Intl.NumberFormat(locale, {
      style: "unit",
      unit,
      unitDisplay: "short",
      maximumFractionDigits: 1,
    }).format(bytes / (unit === "megabyte" ? 1000000 : unit === "kilobyte" ? 1000 : 1));
  }
  return (
    <section className="device-journal device-apps device-files" aria-label={t("mobileTools.files")}>
      <div className="device-app-heading">
        <div className="device-file-target">
          <strong className="ell">{avd}</strong>
          <span className="ell" dir="ltr">
            {NATIVE_DOWNLOADS}
          </span>
        </div>
        <DeviceRefresh
          pending={state === "loading"}
          hasData={files !== null}
          retry={state === "error"}
          disabled={!visible || busy}
          onRefresh={() => update("loading")}
        />
        <input
          hidden
          ref={picker}
          type="file"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) void begin({ kind: "upload", file });
          }}
        />
        <button type="button" className="btn" disabled={disabled} onClick={() => picker.current?.click()}>
          <Icon name="plus" cls="sm" />
          {t("mobileTools.upload")}
        </button>
      </div>
      {state === "error" && (
        <div className="device-issue" role="alert">
          {t("mobileTools.filesFailed")}
          <button type="button" className="btn sm" onClick={() => update("loading")}>
            {t("common.retry")}
          </button>
        </div>
      )}
      {job && (
        <div className="device-file-status" role={failure ? "alert" : "status"}>
          {!failure && <span className="spin" />}
          <span>{t(`mobileTools.${failure ?? (phase === "checking" ? "verifyFile" : phase)}`)}</span>
          <span className="ell" dir="auto">
            {nameOf(job)}
          </span>
          {failure ? (
            <>
              {failure !== "unknown" && (
                <button type="button" className="btn sm" disabled={disabled} onClick={() => void begin(job)}>
                  {t("common.retry")}
                </button>
              )}
              <button
                type="button"
                className="ibtn"
                aria-label={t("common.close")}
                onClick={() => {
                  setJob(null);
                  setFailure(null);
                }}
              >
                <Icon name="x" />
              </button>
            </>
          ) : (
            <button
              type="button"
              className="btn sm"
              disabled={phase === "cancelling"}
              onClick={() => {
                setPhase("cancelling");
                running.current?.abort();
              }}
            >
              {t("common.cancel")}
            </button>
          )}
        </div>
      )}
      {state === "loading" && !files && <DeviceLoading kind="files" />}
      {files && !files.length && state !== "error" && !job && (
        <div className="device-app-empty" role="status">
          <Icon name="folder" />
          <strong>{t("mobileTools.dropFile")}</strong>
        </div>
      )}
      {!!files?.length && (
        <div className="device-app-scroll">
          <div className="device-choices">
            {files.map((file) => (
              <div className="device-entry" key={file.name}>
                <div className="device-choice">
                  <span className="device-snapshot-icon">
                    <InlineFileIcon path={file.name} />
                  </span>
                  <span>
                    <b className="ell" dir="auto" data-tip={file.name}>
                      {file.name}
                    </b>
                    <small>{size(file.size)}</small>
                  </span>
                </div>
                <button
                  type="button"
                  className="ibtn"
                  aria-label={`${t("mobileTools.download")} · ${file.name}`}
                  data-tip={t(file.size > NATIVE_FILE_MAX_BYTES ? "mobileTools.invalidFile" : "mobileTools.download")}
                  disabled={disabled || file.size > NATIVE_FILE_MAX_BYTES}
                  onClick={() => void begin({ kind: "download", name: file.name })}
                >
                  <Icon name="download" />
                </button>
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
