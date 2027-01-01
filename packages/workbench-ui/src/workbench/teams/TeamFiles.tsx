import { FileConflictError, HostRequestError } from "@ramulus/client";
import type { FileContent } from "@ramulus/core";
import { useLayoutEffect, useMemo } from "react";
import { useT } from "../../i18n.tsx";
import { useHostResource } from "../../model/use-host-resource.ts";
import { useShell, useTabHidden } from "../../shell/context.ts";
import {
  hydrateFileSession,
  reloadFileSession,
  saveFileDraft,
  setFileDraftByKey,
  useFileSessionByKey,
} from "../model/file-sessions.ts";
import { ScopedTextFile } from "../preview/TextFile.tsx";
import { errorText } from "./error.ts";
import { teamFileHandoff } from "./files.ts";
import { currentTeamGrant, type TeamSession, teamTab, teamTarget } from "./sessions.ts";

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
  const api = useShell();
  const { connection, resources, view } = session;
  const send = teamFileHandoff(api, tabKey, session);
  const { id } = teamTarget(tabKey);
  const ws = teamTab(id, workspace);
  const key = `file:${tabKey}`;
  const writable = view.level === "collaborate" && view.capabilities?.fileWrite;
  const draft = useFileSessionByKey(tabKey);
  const scope = useMemo(() => ({ resources }), [resources]);
  const hidden = useTabHidden();
  const formatError = (e: unknown) =>
    e instanceof HostRequestError && e.status === 413 ? t("team.textOnly") : errorText(t, e);
  const { data, error, refresh, refreshing } = useHostResource(
    scope,
    key,
    (signal) => connection.files(workspace, path, signal),
    { enabled: !offline && !hidden, sizeOf: (file) => (file.text?.length ?? 0) * 2, formatError },
  );
  const current = () => currentTeamGrant(api, id, session);
  useLayoutEffect(() => {
    if (writable && data?.text != null && data.version && data.size !== undefined)
      hydrateFileSession(
        ws,
        { path, text: data.text, version: data.version, size: data.size, truncated: false },
        tabKey,
      );
  }, [writable, data, ws, path, tabKey]);
  function prime(content: FileContent) {
    resources.prime(
      key,
      { entries: [], text: content.text, version: content.version, size: content.size },
      { sizeOf: () => content.size * 2 },
    );
  }
  function replace(content: FileContent) {
    if (!current()) return;
    prime(content);
    reloadFileSession(ws, content, tabKey);
  }
  async function reload() {
    if (!draft?.dirty) return refresh();
    if (
      !(await api.overlays.confirm({
        title: t("file.reloadDiscardTitle"),
        body: t("file.reloadDiscardBody"),
        ok: t("file.reloadDiscardOk"),
        danger: true,
      })) ||
      !current()
    )
      return;
    if (await refresh()) {
      const file = resources.peek<typeof data>(key)?.data;
      if (file?.text != null && file.version && file.size !== undefined)
        replace({ path, text: file.text, version: file.version, size: file.size, truncated: false });
    }
  }
  async function save(force = false) {
    if (!writable || !draft?.dirty || draft.saving || !current()?.view.capabilities?.fileWrite) return;
    if (offline) return api.overlays.toast(t("file.offlineSaveHint"), { kind: "info" });
    const result = await saveFileDraft(tabKey, async (text, version) => {
      try {
        // An explicit overwrite accepts the version the member has reviewed,
        // never an unobserved subsequent edit by another member.
        return await connection.writeFile(workspace, path, text, {
          expectedVersion: force && draft.conflict ? draft.conflict.version : version,
        });
      } catch (reason) {
        if (reason instanceof FileConflictError) throw reason;
        throw new Error(formatError(reason));
      }
    });
    if (!current()) return;
    if (result.ok) {
      prime(result.content);
      api.overlays.toast(t("file.savedToast", { name: path.split("/").at(-1) ?? path }), { kind: "ok" });
    } else if (!result.conflict) api.overlays.toast(result.error, { kind: "err" });
  }
  const editor =
    writable && draft
      ? {
          session: draft,
          save,
          reload: replace,
          change: (next: string, sync = false) => setFileDraftByKey(tabKey, next, { syncEditor: sync }),
        }
      : undefined;
  return (
    <ScopedTextFile
      path={path}
      text={editor?.session.draftText ?? data?.text ?? undefined}
      editor={editor}
      error={
        editor?.session.dirty
          ? ""
          : (error ?? (data?.text === null ? t("team.textOnly") : !data && offline ? t("team.disconnected") : ""))
      }
      reload={offline ? undefined : () => void reload()}
      refreshing={refreshing}
      add={send && (() => send(path))}
      onSendSelection={send && ((selection) => send(path, selection))}
    />
  );
}
