import { isSpecFsWorkspaceId, unscopeIdentifier } from "@ramulus/core";
import { useState } from "react";
import { Icon } from "../../icons.tsx";
import { openHtmlPreviewTab } from "../../platform-io.ts";
import { useShell } from "../../shell/context.ts";
import { isLocalMediaHost } from "../rich/image-policy.ts";

// Snapshots are self-contained. In particular, relative URLs must never resolve
// against the authenticated Workbench or fetch another file from the staging area.
const SNAPSHOT_CSP =
  "default-src 'none'; base-uri 'none'; form-action 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:";

export function OpenHtmlButton({
  ws,
  path,
  text,
  truncated,
  useDraft,
}: {
  ws: string;
  path: string;
  text: string;
  truncated: boolean;
  useDraft: boolean;
}) {
  const { host, platform, overlays, t } = useShell();
  const [busy, setBusy] = useState(false);
  const web = platform.kind === "web";
  const open = platform.openHtmlFile;
  if (!web && !open) return null;

  const label = t(web ? "links.newTab" : "browser.openExternal");
  const snapshot = async () => {
    // The normal text endpoint only returns the beginning of large files.
    let html = text;
    if (truncated && !useDraft) {
      const original = await host.client.readFilePreview(ws, path, undefined, undefined, {
        download: true,
        allowLarge: true,
      });
      html = await original.text();
    }
    const body = html.replace(/^\uFEFF?\s*<!doctype\b[^>]*>/i, "");
    return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${SNAPSHOT_CSP}">${body}`;
  };
  const launch = async () => {
    if (web) return openHtmlPreviewTab(path.split("/").pop() || path, t("file.loading"), snapshot);
    if (!open) return false;
    if (!useDraft && !isSpecFsWorkspaceId(ws) && isLocalMediaHost(host, ws)) {
      const hostId = host.scopeForResource?.(ws)?.hostId ?? host.getState().host?.id;
      if (!hostId) return false;
      return open({ kind: "local", hostId, workspaceId: unscopeIdentifier(ws), path });
    }
    return open({ kind: "snapshot", html: await snapshot() });
  };

  return (
    <button
      type="button"
      className="ibtn sm file-quick-action fv-open-html"
      aria-label={label}
      data-tip={label}
      disabled={busy}
      aria-busy={busy || undefined}
      onClick={async () => {
        setBusy(true);
        const opened = await launch().catch(() => false);
        setBusy(false);
        if (!opened) overlays.toast(t("file.openBrowserFailed"), { kind: "err" });
      }}
    >
      {busy ? <span className="spin" /> : <Icon name="externalLink" cls="sm" />}
    </button>
  );
}
