import { HostRequestError, type HostStore } from "@ramulus/client";
import { type FileContent, MAX_TEXT_PREVIEW_BYTES } from "@ramulus/core";
import { useMemo, useState } from "react";
import { useT } from "../../i18n.tsx";
import { useHostResource } from "../../model/use-host-resource.ts";
import { completePreviewText } from "../model/file-preload.ts";
import { formatImageBytes } from "../rich/image-format.ts";
import { type PreviewSkeletonKind, PreviewStatus } from "./Controls.tsx";

/** Resolve a read-only preview without ever hydrating the editor with more than its prefix. */
export function useTextPreview(
  host: HostStore,
  ws: string,
  file: FileContent | null,
  visible: boolean,
  live: boolean,
  skeletonKind: PreviewSkeletonKind,
  refreshFile: () => Promise<boolean>,
) {
  const t = useT();
  const [consent, setConsent] = useState<string | null>(null);
  const complete = useMemo(() => (file ? completePreviewText(file) : null), [file]);
  const missing = file?.truncated && file.text !== null && complete === null;
  const overLimit = file && file.size > MAX_TEXT_PREVIEW_BYTES;
  const revision = missing && !overLimit ? JSON.stringify([ws, file.path, file.version]) : null;
  const allowLarge = revision !== null && consent === revision;
  // Old Hosts and source-first opens may only have the editor prefix. Fetch a single intact
  // revision, never splice a second request onto potentially stale bytes.
  const original = useHostResource<string | false>(
    host,
    revision && `textPreview:${revision}`,
    async (signal) => {
      if (!file) throw new Error(t("file.error"));
      try {
        const blob = await host.client.readFilePreview(ws, file.path, signal, undefined, {
          download: true,
          allowLarge,
          expectedSize: file.size,
          expectedVersion: file.version,
        });
        signal.throwIfAborted();
        if (blob.size !== file.size) throw new Error(t("file.error"));
        const text = await blob.text();
        signal.throwIfAborted();
        // Legacy Hosts can ignore expectedVersion. Blob.text strips the BOM and a legacy
        // editor prefix may end inside a multibyte character.
        const prefix = file.text?.replace(/^\ufeff/, "").replace(/\ufffd$/, "");
        if (prefix && !text.startsWith(prefix)) throw new HostRequestError(409, "file_changed", t("file.error"));
        return text;
      } catch (err) {
        if (!allowLarge && err instanceof HostRequestError && err.code === "relay_large_media") return false;
        throw err;
      }
    },
    {
      enabled: live && visible,
      staleTimeMs: -1,
      sizeOf: (data) => (typeof data === "string" ? data.length * 2 : 0),
    },
  );
  if (overLimit) {
    const error = t("preview.fileLimit", { size: formatImageBytes(MAX_TEXT_PREVIEW_BYTES) });
    return { text: null, status: <PreviewStatus title={file.path.split("/").at(-1)} tone="info" error={error} /> };
  }
  if (!missing) return { text: complete, status: null };
  if (typeof original.data === "string") return { text: original.data, status: null };
  if (!live) return { text: null, status: <PreviewStatus tone="info" error={t("host.disconnected")} /> };
  if (original.data === false && !allowLarge) {
    return {
      text: null,
      status: (
        <PreviewStatus
          title={t("preview.relayLargeMediaTitle")}
          tone="info"
          error={`${file.path.split("/").at(-1)} · ${formatImageBytes(file.size)}`}
          extraActions={
            <button
              type="button"
              className="btn sm primary"
              onClick={() => {
                setConsent(revision);
                void original.refresh();
              }}
            >
              {t("preview.relayLargeMediaLoad")}
            </button>
          }
        />
      ),
    };
  }
  if (original.error) {
    // A changed file invalidates the metadata used for the download as well.
    const changed = original.errorCode === "file_changed";
    const retry = changed ? refreshFile : original.refresh;
    return {
      text: null,
      status: (
        <PreviewStatus
          title={file.path.split("/").at(-1)}
          tone={changed ? "info" : "error"}
          error={original.error}
          retry={() => void retry()}
        />
      ),
    };
  }
  return { text: null, status: <PreviewStatus skeletonKind={skeletonKind} /> };
}
