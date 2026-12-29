import { isSpecFsWorkspaceId, unscopeIdentifier } from "@ramulus/core";
import { useState } from "react";
import { Icon } from "../../icons.tsx";
import { openHtmlPreviewTab } from "../../platform-io.ts";
import { useShell } from "../../shell/context.ts";
import { applyPreviewHtmlCsp } from "../rich/InlineHtmlCard.tsx";
import { isLocalMediaHost } from "../rich/image-policy.ts";

export function OpenHtmlButton({
  ws,
  path,
  text,
  useDraft,
}: {
  ws: string;
  path: string;
  text: string | null;
  useDraft: boolean;
}) {
  const { host, platform, overlays, t } = useShell();
  const [busy, setBusy] = useState(false);
  const web = platform.kind === "web";
  const open = platform.openHtmlFile;
  if (!web && !open) return null;

  const label = t(web ? "links.newTab" : "browser.openExternal");
  const local = !web && !useDraft && !isSpecFsWorkspaceId(ws) && isLocalMediaHost(host, ws);
  // A snapshot must use the same complete revision as the preview, including Relay consent.
  const needsPreview = !local && text === null;
  const launch = async () => {
    if (local && open) {
      const hostId = host.scopeForResource?.(ws)?.hostId ?? host.getState().host?.id;
      if (!hostId) return false;
      return open({ kind: "local", hostId, workspaceId: unscopeIdentifier(ws), path });
    }
    if (text === null) return false;
    const html = applyPreviewHtmlCsp(text, true);
    if (web) return openHtmlPreviewTab(path.split("/").pop() || path, html);
    return open?.({ kind: "snapshot", html });
  };

  return (
    <button
      type="button"
      className="ibtn sm file-quick-action fv-open-html"
      aria-label={label}
      data-tip={needsPreview ? t("file.browserNeedsPreview") : label}
      disabled={busy || needsPreview}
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
