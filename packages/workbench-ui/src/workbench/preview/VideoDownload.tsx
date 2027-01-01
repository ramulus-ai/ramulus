import { useEffect, useMemo, useSyncExternalStore } from "react";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import type { SaveClientFileMode } from "../../platform.ts";
import { MediaTransfer } from "../rich/media-transfer.ts";

export function useVideoTransfer(key: string | null) {
  const transfer = useMemo(() => (key ? new MediaTransfer() : undefined), [key]);
  useEffect(() => () => transfer?.cancel(), [transfer]);
  return transfer;
}

// Subscribe here so progress updates never re-render the file or its player.
export function VideoDownload({
  transfer,
  fullscreen = false,
  inline = false,
  save,
}: {
  transfer: MediaTransfer;
  fullscreen?: boolean;
  inline?: boolean;
  save?: (mode: SaveClientFileMode) => void;
}) {
  const t = useT();
  const progress = useSyncExternalStore(transfer.subscribe, transfer.getSnapshot);
  if (!progress)
    return save && (inline || fullscreen) ? (
      <button
        className={inline ? "btn sm primary" : "preview-video-download preview-hud-btn"}
        type="button"
        aria-label={t("preview.download")}
        onClick={() => save("downloads")}
      >
        <Icon name="download" cls={inline ? "sm" : ""} />
        {inline ? t("preview.download") : null}
      </button>
    ) : null;
  const paused = progress.state === "paused" || progress.state === "interrupted";
  const status = {
    running: "browser.downloading",
    paused: "state.paused",
    interrupted: "state.interrupted",
    retrying: "live.retrying",
    saving: "file.saving",
  } as const;
  const label = t(status[progress.state]);
  const percent = Math.floor((100 * progress.received) / progress.size);
  const actionClass = inline ? "ibtn" : "preview-hud-btn";
  return (
    <div className={inline ? "preview-inline-pager" : "preview-video-download is-active"}>
      <span className="num">
        {label} {percent}%
      </span>
      {progress.state !== "saving" ? (
        <>
          <button
            className={actionClass}
            type="button"
            aria-label={t(paused ? "updater.resumeDownload" : "preview.pause")}
            onClick={() => (paused ? transfer.resume() : transfer.pause())}
          >
            <Icon name={paused ? "play" : "pause"} />
          </button>
          <button
            className={actionClass}
            type="button"
            aria-label={t("common.cancel")}
            onClick={() => transfer.cancel()}
          >
            <Icon name="x" />
          </button>
        </>
      ) : null}
    </div>
  );
}
