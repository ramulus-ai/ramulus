// Opened HTML files and Companion artifacts support local interaction in an opaque-origin sandbox.
import { type ReactNode, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { ShellContext, useTabHidden } from "../../shell/context.ts";
import { useResizeBoxFreeze } from "../../shell/use-resize-freeze.ts";
import { foldSubmenu, type MenuItem } from "../../ui/overlays.tsx";
import { applyPreviewHtmlCsp } from "../rich/InlineHtmlCard.tsx";
import { formatImageBytes } from "../rich/image-format.ts";
import { saveMediaFile } from "../rich/media-actions.ts";
import { useSandboxedFrameSrc } from "../rich/use-sandbox-frame.ts";
import { PreviewStatus } from "./Controls.tsx";
import DocumentPreview from "./DocumentPreview.tsx";
import { PreviewHeaderControls, usePreviewHeaderMenu } from "./header-slot.tsx";
import { embeddedDownload, htmlDownloadBridge } from "./html-download.ts";

type HtmlRenderMode = "sandbox" | "reader";
type HtmlViewport = "full" | "tablet" | "phone";

const VIEWPORT_WIDTH: Record<HtmlViewport, number | null> = {
  full: null,
  tablet: 820,
  phone: 390,
};

interface HtmlPreviewProps {
  html: string;
  status?: ReactNode;
  ws: string;
  path: string;
  paneId?: string | undefined;
  fullPath?: string | undefined;
  sourceBranch?: string | null | undefined;
  canSendSelection?: boolean | undefined;
}

interface HtmlDocumentProps extends HtmlPreviewProps {
  scriptsAllowed: boolean;
  toggleScripts: () => void;
}

export default function HtmlPreview({ status, ...props }: HtmlPreviewProps) {
  // Keep static mode even when a new revision must wait for its original bytes.
  const [scriptsAllowed, setScriptsAllowed] = useState(true);
  return (
    status ?? (
      <HtmlDocument
        {...props}
        scriptsAllowed={scriptsAllowed}
        toggleScripts={() => setScriptsAllowed((allowed) => !allowed)}
      />
    )
  );
}

function HtmlDocument({
  html,
  ws,
  path,
  paneId,
  fullPath,
  sourceBranch,
  canSendSelection,
  scriptsAllowed,
  toggleScripts,
}: HtmlDocumentProps) {
  const t = useT();
  const shell = useContext(ShellContext);
  const [mode, setMode] = useState<HtmlRenderMode>("sandbox");
  const [viewport, setViewport] = useState<HtmlViewport>("full");
  const frameRef = useRef<HTMLIFrameElement>(null);
  const width = VIEWPORT_WIDTH[viewport];
  const hasScripts = useMemo(() => /<script[\s/>]|\son[a-z]+\s*=|<a\s[^>]*\bdownload\b/i.test(html), [html]);
  const scriptsEnabled = hasScripts && scriptsAllowed && mode === "sandbox";
  const { sandboxedHtml, bridge } = useMemo(() => {
    const bridge = scriptsEnabled ? htmlDownloadBridge() : null;
    return { sandboxedHtml: applyPreviewHtmlCsp(html, scriptsEnabled, bridge?.script), bridge };
  }, [html, scriptsEnabled]);
  const frameSource = useSandboxedFrameSrc(sandboxedHtml, { useProtocol: scriptsEnabled });
  useResizeBoxFreeze(frameRef, mode === "sandbox" && width === null && !frameSource.pending);
  const filename = path.split("/").at(-1) ?? path;
  const hidden = useTabHidden();
  useEffect(() => {
    if (!shell || !bridge || hidden) return;
    let pending = false;
    let disposed = false;
    const receive = async (event: MessageEvent) => {
      const frame = frameRef.current;
      if (
        !frame ||
        !event.source ||
        event.source !== frame.contentWindow ||
        pending ||
        event.data?.ramulusFileDownload !== bridge.id
      )
        return;
      const file = embeddedDownload(event.data.name, event.data.data);
      if (!file) {
        shell.overlays.toast(t("media.downloadFailed"), { kind: "err" });
        return;
      }
      pending = true;
      try {
        const accepted = await shell.overlays.confirm({
          title: t("common.download"),
          body: `${file.filename} · ${formatImageBytes(file.blob.size)}`,
          ok: t("common.download"),
          focusCancel: true,
        });
        if (!accepted || disposed || frameRef.current !== frame) return;
        await saveMediaFile({
          ...file,
          mimeType: file.blob.type,
          platform: shell.platform,
          overlays: shell.overlays,
          t,
        });
      } finally {
        pending = false;
      }
    };
    window.addEventListener("message", receive);
    return () => {
      disposed = true;
      window.removeEventListener("message", receive);
    };
  }, [bridge, shell, t, hidden]);

  const viewportItems: MenuItem[] = [
    {
      label: t("preview.viewportFull"),
      icon: "monitor",
      checked: viewport === "full",
      run: () => setViewport("full"),
    },
    {
      label: `${t("preview.viewportTablet")} (820px)`,
      icon: "tablet",
      checked: viewport === "tablet",
      run: () => setViewport("tablet"),
    },
    {
      label: `${t("preview.viewportPhone")} (390px)`,
      icon: "phone",
      checked: viewport === "phone",
      run: () => setViewport("phone"),
    },
  ];

  const buildMenu = (): MenuItem[] => [
    {
      label: t("preview.htmlSandbox"),
      checked: mode === "sandbox",
      run: () => setMode("sandbox"),
    },
    {
      label: t("preview.htmlReader"),
      checked: mode === "reader",
      run: () => setMode("reader"),
    },
    ...(mode === "sandbox" && hasScripts
      ? [{ label: t(scriptsAllowed ? "rich.html.disableScripts" : "rich.html.enableScripts"), run: toggleScripts }]
      : []),
    ...(mode === "sandbox" ? foldSubmenu(t("preview.viewport"), "monitor", viewportItems) : []),
  ];

  usePreviewHeaderMenu("html", buildMenu);

  const viewportIcon = viewport === "tablet" ? "tablet" : viewport === "phone" ? "phone" : "monitor";
  const viewportLabel =
    viewport === "tablet"
      ? t("preview.viewportTablet")
      : viewport === "phone"
        ? t("preview.viewportPhone")
        : t("preview.viewportFull");

  return (
    <div className="preview-body">
      <PreviewHeaderControls standaloneMenu={buildMenu}>
        {mode === "sandbox" ? (
          <button
            type="button"
            className={width !== null ? "btn xs ghost preview-vp-btn num" : "ibtn sm"}
            aria-label={t("preview.viewport")}
            aria-haspopup="menu"
            data-tip={viewportLabel}
            onClick={(e) => {
              if (shell) {
                shell.overlays.menu(e.currentTarget, viewportItems, { align: "end" });
              } else {
                setViewport((cur) => (cur === "full" ? "tablet" : cur === "tablet" ? "phone" : "full"));
              }
            }}
          >
            <Icon name={viewportIcon} cls="sm" />
            {width !== null ? <span>{width}px</span> : null}
          </button>
        ) : null}
      </PreviewHeaderControls>

      <div
        className="preview-scroll preview-html-stage"
        data-framed={width !== null ? "true" : undefined}
        data-device={viewport}
        style={mode === "sandbox" ? undefined : { display: "none" }}
        aria-hidden={mode !== "sandbox" || undefined}
      >
        <div
          className="preview-html-device"
          data-framed={width !== null ? "true" : undefined}
          style={width !== null ? { width: `${width}px` } : undefined}
        >
          {width !== null ? (
            <div className="preview-html-bezel" aria-hidden="true">
              <span className="preview-html-dots">
                <i />
                <i />
                <i />
              </span>
              <span className="preview-html-addr mono ell">{filename}</span>
              <span className="preview-meta num">{width}px</span>
            </div>
          ) : null}
          {frameSource.pending ? (
            <PreviewStatus skeletonKind="document" />
          ) : (
            <iframe
              key={scriptsEnabled ? "scripts" : "static"}
              ref={frameRef}
              title={path}
              className="preview-html-frame"
              sandbox={scriptsEnabled ? "allow-scripts allow-forms" : ""}
              referrerPolicy="no-referrer"
              srcDoc={frameSource.srcDoc}
              src={frameSource.src}
            />
          )}
        </div>
      </div>
      {mode === "reader" ? (
        <DocumentPreview
          html={html}
          ws={ws}
          path={path}
          paneId={paneId}
          fullPath={fullPath}
          sourceBranch={sourceBranch}
          canSendSelection={canSendSelection}
          compactToolbar
        />
      ) : null}
    </div>
  );
}
