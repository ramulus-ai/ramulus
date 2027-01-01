import { useEffect, useState } from "react";
import { useT } from "../../i18n.tsx";
import { useShell } from "../../shell/context.ts";
import { ReadOnlyTextFile } from "../preview/TextFile.tsx";
import { errorText } from "./error.ts";
import { teamFileHandoff } from "./files.ts";
import type { TeamSession } from "./sessions.ts";
export function TeamFile({
  session,
  tabKey,
  workspace,
  path,
}: {
  session: TeamSession;
  tabKey: string;
  workspace: string;
  path: string;
}) {
  const t = useT();
  const { connection } = session;
  const send = teamFileHandoff(useShell(), tabKey, session);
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
    <ReadOnlyTextFile
      path={path}
      text={text}
      error={error}
      reload={() => retry({ path })}
      add={send && (() => send(path))}
      onSendSelection={send && ((selection) => send(path, selection))}
    />
  );
}
