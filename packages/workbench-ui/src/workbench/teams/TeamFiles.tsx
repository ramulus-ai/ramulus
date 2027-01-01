import { HostRequestError } from "@ramulus/client";
import { useMemo } from "react";
import { useT } from "../../i18n.tsx";
import { useHostResource } from "../../model/use-host-resource.ts";
import { useShell, useTabHidden } from "../../shell/context.ts";
import { ReadOnlyTextFile } from "../preview/TextFile.tsx";
import { errorText } from "./error.ts";
import { teamFileHandoff } from "./files.ts";
import type { TeamSession } from "./sessions.ts";
export function TeamFile({
  session,
  tabKey,
  offline,
  workspace,
  path,
}: {
  session: TeamSession;
  tabKey: string;
  offline: boolean;
  workspace: string;
  path: string;
}) {
  const t = useT();
  const { connection, resources } = session;
  const send = teamFileHandoff(useShell(), tabKey, session);
  // Keep cache identity stable across snapshot refreshes, and drop it with the grant.
  const scope = useMemo(() => ({ resources }), [resources]);
  const hidden = useTabHidden();
  const { data, error, refresh, refreshing } = useHostResource(
    scope,
    `file:${tabKey}`,
    (signal) => connection.files(workspace, path, signal),
    {
      enabled: !offline && !hidden,
      sizeOf: (file) => (file.text?.length ?? 0) * 2,
      formatError: (e) => (e instanceof HostRequestError && e.status === 413 ? t("team.textOnly") : errorText(t, e)),
    },
  );
  return (
    <ReadOnlyTextFile
      path={path}
      text={data?.text ?? undefined}
      error={error ?? (data?.text === null ? t("team.textOnly") : !data && offline ? t("team.disconnected") : "")}
      reload={offline ? undefined : () => void refresh()}
      refreshing={refreshing}
      add={send && (() => send(path))}
      onSendSelection={send && ((selection) => send(path, selection))}
    />
  );
}
