// Tier-4 frosted glass modal for previewing video, audio, and PDF chat attachments
// via signed HTTP Range stream tickets (with Blob fallback over Relay/fixtures).
import type { AttachmentRef } from "@ramulus/core";
import { Suspense, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { formatUserError } from "../../errors.ts";
import { useHostStore } from "../../host.tsx";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { saveClientFile } from "../../platform-io.ts";
import { ShellContext } from "../../shell/context.ts";
import { recoverableLazy } from "../../ui/lazy-chunk.tsx";
import { type MenuItem, useOverlays } from "../../ui/overlays.tsx";
import { PreviewStatus } from "../preview/Controls.tsx";
import { PreviewHeaderProvider, usePreviewHeaderHost } from "../preview/header-slot.tsx";
import { formatImageBytes } from "./image-format.ts";

const MediaPreview = recoverableLazy(() => import("../preview/MediaPreview.tsx"));
const PdfPreview = recoverableLazy(() => import("../preview/PdfPreview.tsx"));

export type AttachmentPreviewKind = "video" | "audio" | "pdf";

export function attachmentPreviewKind(att: AttachmentRef): AttachmentPreviewKind | null {
  const mime = att.mime.toLowerCase();
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  if (mime === "application/pdf" || /\.pdf$/i.test(att.name)) return "pdf";
  return null;
}

type LoadedAttachment =
  | { kind: "stream"; url: string; size: number; mime: string }
  | { kind: "range"; size: number; mime: string }
  | { kind: "blob"; blob: Blob };

export function AttachmentPreviewModal({
  attachment,
  onClose,
  onOpenFile,
}: {
  attachment: AttachmentRef | null;
  onClose: () => void;
  onOpenFile?: ((path: string) => void) | undefined;
}) {
  const t = useT();
  const shell = useContext(ShellContext);
  const host = useHostStore();
  const overlays = useOverlays();
  const headerHost = usePreviewHeaderHost();
  const moreRef = useRef<HTMLButtonElement>(null);
  const [loaded, setLoaded] = useState<LoadedAttachment | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  const previewKind = attachment ? attachmentPreviewKind(attachment) : null;

  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt triggers manual reload retries
  useEffect(() => {
    if (!attachment || !previewKind) {
      setLoaded(null);
      setError(null);
      return;
    }
    const ac = new AbortController();
    let active = true;
    setLoaded(null);
    setError(null);

    const run = async () => {
      try {
        if (typeof host.client.createAttachmentStreamTicket === "function") {
          const ticket = await host.client.createAttachmentStreamTicket(attachment.id, ac.signal);
          if (!active || ac.signal.aborted) return;
          if (ticket?.url) {
            setLoaded({ kind: "stream", url: ticket.url, size: ticket.size, mime: ticket.mime });
            return;
          }
        }
        // Over Relay (no direct stream ticket), stream PDF attachments on demand via 256 KiB Range 206 chunks.
        if (
          previewKind === "pdf" &&
          typeof host.client.readAttachmentRange === "function" &&
          (attachment.size > 0 || typeof host.client.probeAttachment === "function")
        ) {
          let totalSize = attachment.size;
          let acceptRanges = totalSize > 0;
          if (typeof host.client.probeAttachment === "function") {
            const probed = await host.client.probeAttachment(attachment.id, ac.signal).catch(() => null);
            if (!active || ac.signal.aborted) return;
            if (probed) {
              totalSize = probed.size;
              acceptRanges = probed.acceptRanges;
            }
          }
          if (totalSize > 0 && acceptRanges) {
            setLoaded({ kind: "range", size: totalSize, mime: attachment.mime || "application/pdf" });
            return;
          }
        }
        if (!host.client.readAttachment) {
          throw new Error("attachment_read_unavailable");
        }
        const blob = await host.client.readAttachment(attachment.id, { variant: "full", signal: ac.signal });
        if (!active || ac.signal.aborted) return;
        setLoaded({ kind: "blob", blob });
      } catch (err: unknown) {
        if (!active || ac.signal.aborted) return;
        setError(formatUserError(err, t));
      }
    };

    void run();
    return () => {
      active = false;
      ac.abort();
    };
  }, [attachment, attempt, host.client, previewKind, t]);

  useEffect(() => {
    if (!attachment) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [attachment, onClose]);

  const retry = useCallback(() => setAttempt((n) => n + 1), []);

  const readPdfRange = useMemo(() => {
    const reader = host.client.readAttachmentRange;
    if (!attachment || previewKind !== "pdf" || typeof reader !== "function") return undefined;
    return (range: { start: number; end: number }, signal: AbortSignal) => reader(attachment.id, range, signal);
  }, [attachment, host.client.readAttachmentRange, previewKind]);

  const handleDownload = useCallback(() => {
    if (!attachment || !loaded) return;
    const platform = shell?.platform;
    if (loaded.kind === "blob") {
      void saveClientFile(
        { filename: attachment.name, blob: loaded.blob, ...(attachment.mime ? { mimeType: attachment.mime } : {}) },
        platform,
      );
      return;
    }
    if (loaded.kind === "stream") {
      void saveClientFile(
        { filename: attachment.name, url: loaded.url, ...(loaded.mime ? { mimeType: loaded.mime } : {}) },
        platform,
      );
      return;
    }
    if (host.client.readAttachment) {
      void host.client
        .readAttachment(attachment.id, { variant: "full" })
        .then((blob) =>
          saveClientFile(
            { filename: attachment.name, blob, ...(attachment.mime ? { mimeType: attachment.mime } : {}) },
            platform,
          ),
        )
        .catch((err: unknown) => overlays.toast(formatUserError(err, t), { kind: "err" }));
    }
  }, [attachment, host.client, loaded, overlays, shell?.platform, t]);

  if (!attachment || !previewKind || typeof document === "undefined") return null;

  const iconName = previewKind === "video" ? "film" : previewKind === "audio" ? "volume" : "file";
  const showMore = headerHost.hasMenuItems || Boolean(loaded);

  const openMoreMenu = () => {
    if (!moreRef.current) return;
    const viewerItems = headerHost.getMenuItems();
    const items: MenuItem[] = [
      ...viewerItems,
      ...(viewerItems.length > 0 && loaded ? [{ sep: true as const }] : []),
      ...(loaded
        ? [
            {
              label: t("preview.download"),
              icon: "download" as const,
              run: handleDownload,
            },
          ]
        : []),
    ];
    if (items.length > 0) overlays.menu(moreRef.current, items, { align: "end" });
  };

  return createPortal(
    <PreviewHeaderProvider value={headerHost.contextValue}>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: backdrop dismisses attachment preview modal */}
      <div
        className="att-preview-backdrop"
        role="presentation"
        onClick={(e) => {
          if (e.target === e.currentTarget) onClose();
        }}
      >
        <div
          className={`att-preview-modal is-${previewKind}`}
          role="dialog"
          aria-modal="true"
          aria-label={attachment.name}
        >
          <div className="att-preview-head">
            <span className="att-preview-ic" aria-hidden="true">
              <Icon name={iconName} cls="sm" />
            </span>
            <span className="att-preview-title ell" title={`${attachment.name} · ${formatImageBytes(attachment.size)}`}>
              {attachment.name}
            </span>
            <span className="preview-tools-spacer" />
            <div className="fv-slot" ref={headerHost.slotRef} />
            {attachment.sourcePath && onOpenFile ? (
              <button
                type="button"
                className="btn xs ghost"
                onClick={() => {
                  onClose();
                  if (attachment.sourcePath) onOpenFile(attachment.sourcePath);
                }}
              >
                <Icon name="externalLink" cls="xs" />
                {t("file.view")}
              </button>
            ) : null}
            {showMore ? (
              <button
                ref={moreRef}
                type="button"
                className="ibtn sm"
                aria-label={t("common.more")}
                data-tip={t("common.more")}
                onClick={openMoreMenu}
              >
                <Icon name="more" cls="sm" />
              </button>
            ) : null}
            <button
              type="button"
              className="ibtn sm"
              aria-label={t("common.close")}
              data-tip={t("common.close")}
              onClick={onClose}
            >
              <Icon name="x" cls="sm" />
            </button>
          </div>

          <div className="att-preview-body">
            {error ? (
              <PreviewStatus error={error} retry={retry} />
            ) : !loaded ? (
              <PreviewStatus skeletonKind={previewKind} />
            ) : (
              <Suspense fallback={<PreviewStatus skeletonKind={previewKind} />}>
                {previewKind === "pdf" ? (
                  loaded.kind === "stream" ? (
                    <PdfPreview
                      streamUrl={loaded.url}
                      streamSize={loaded.size}
                      readRange={readPdfRange}
                      name={attachment.name}
                      retry={retry}
                      onDownload={handleDownload}
                    />
                  ) : loaded.kind === "range" ? (
                    <PdfPreview
                      streamSize={loaded.size}
                      readRange={readPdfRange}
                      name={attachment.name}
                      retry={retry}
                      onDownload={handleDownload}
                    />
                  ) : (
                    <PdfPreview file={loaded.blob} name={attachment.name} retry={retry} onDownload={handleDownload} />
                  )
                ) : loaded.kind === "stream" ? (
                  <MediaPreview
                    streamUrl={loaded.url}
                    streamSize={loaded.size}
                    mime={loaded.mime}
                    kind={previewKind}
                    name={attachment.name}
                    retry={retry}
                    compact
                  />
                ) : loaded.kind === "blob" ? (
                  <MediaPreview
                    blob={loaded.blob}
                    mime={attachment.mime}
                    kind={previewKind}
                    name={attachment.name}
                    retry={retry}
                    compact
                  />
                ) : null}
              </Suspense>
            )}
          </div>
        </div>
      </div>
    </PreviewHeaderProvider>,
    document.body,
  );
}
