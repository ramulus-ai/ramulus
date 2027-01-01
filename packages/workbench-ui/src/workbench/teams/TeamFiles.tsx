import { Suspense, useEffect, useState } from "react";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { InspectorLoading } from "../InspectorLoading.tsx";
import { FilePreviewHeader } from "../preview/Controls.tsx";
import { PreviewHeaderProvider, usePreviewHeaderHost } from "../preview/header-slot.tsx";
import { SourcePreview } from "../preview/lazy-previews.ts";
import { errorText } from "./error.ts";
import type { TeamSession } from "./sessions.ts";
import "../preview/preview.css";

export function TeamFile({
  session: { connection },
  workspace,
  path,
}: {
  session: TeamSession;
  workspace: string;
  path: string;
}) {
  const t = useT();
  const header = usePreviewHeaderHost();
  const name = path.split("/").at(-1) ?? path;
  const [text, setText] = useState<string>();
  const [error, setError] = useState("");
  const [request, retry] = useState({ path });
  useEffect(() => {
    const ctrl = new AbortController();
    setError("");
    setText(undefined);
    void connection
      .files(workspace, request.path, ctrl.signal)
      .then((file) => {
        if (ctrl.signal.aborted) return;
        if (file.text === null) setError(t("team.textOnly"));
        else setText(file.text);
      })
      .catch((e) => {
        if (!ctrl.signal.aborted) setError(e?.status === 413 ? t("team.textOnly") : errorText(t, e));
      });
    return () => ctrl.abort();
  }, [connection, workspace, request, t]);
  return (
    <PreviewHeaderProvider value={header.contextValue}>
      <div className="file-preview">
        <FilePreviewHeader header={header} name={name} dir={path.slice(0, -name.length)} title={path} resetKey={path}>
          <button type="button" className="ibtn sm" aria-label={t("team.refresh")} onClick={() => retry({ path })}>
            <Icon name="reload" />
          </button>
        </FilePreviewHeader>
        {error ? (
          <div className="notice err" role="alert">
            {error}
          </div>
        ) : text === undefined ? (
          <InspectorLoading label={t("file.loading")} />
        ) : (
          <Suspense fallback={<InspectorLoading label={t("file.loading")} />}>
            <SourcePreview path={path} text={text} editable={false} canSendSelection={false} />
          </Suspense>
        )}
      </div>
    </PreviewHeaderProvider>
  );
}
