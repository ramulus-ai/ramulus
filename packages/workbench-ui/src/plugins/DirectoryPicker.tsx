import {
  type PluginDirectoryPage,
  type PluginDirectoryReview,
  type PluginDirectorySelection,
  pluginSourceTitle,
  verifyPluginBundle,
} from "@ramulus/core";
import { useState } from "react";
import { useT } from "../i18n.tsx";
import { storeBuild } from "./channel.ts";
import { hashSource } from "./community-files.ts";
import { type PluginTarget, usePluginMutation } from "./connection.ts";
import { SourceButton } from "./SourceButton.tsx";

export async function reviewDirectory(
  target: PluginTarget,
  { sourceId, id }: PluginDirectorySelection,
  signal = target.session,
) {
  const result = await target.api.prepareDirectory(target.workspaceId, { sourceId, id }, signal);
  const { bundle, ticket, origin } = result;
  try {
    signal.throwIfAborted();
    if (
      origin.sourceId !== sourceId ||
      origin.id !== id ||
      origin.sourceDigest !== bundle.sourceDigest ||
      ticket.sourceDigest !== bundle.sourceDigest ||
      ticket.title !== bundle.title ||
      ticket.files !== bundle.files.length
    )
      throw Error("digest_mismatch");
    await verifyPluginBundle(bundle, hashSource);
    signal.throwIfAborted();
    return result;
  } catch (error) {
    void target.api.releaseSource(target.workspaceId, ticket, target.session).catch(() => {});
    throw error;
  }
}

export function DirectoryPicker({
  target,
  disabled,
  compact,
  choose,
  onOpen,
}: {
  target: PluginTarget;
  disabled: boolean;
  compact?: boolean;
  onOpen: (value: boolean) => void;
  choose: (read: () => Promise<PluginDirectoryReview>) => void;
}) {
  const t = useT(),
    { busy, failure, perform } = usePluginMutation();
  const [page, setPage] = useState<PluginDirectoryPage>();
  if (storeBuild || !target.operator || !target.online) return null;
  const fetchPage = (after?: string) =>
    void perform(async () => {
      const next = await target.api.directory(target.workspaceId, after, target.session);
      target.session.throwIfAborted();
      if (after && page?.sourceId !== next.sourceId) throw Error("scope_changed");
      onOpen(true);
      setPage(after && page ? { ...next, entries: [...page.entries, ...next.entries] } : next);
    });
  return (
    <div className="plugin-stack">
      <div className={page || compact ? "plugin-line" : "plugin-directory-start"}>
        {page ? <strong dir="auto">{page.name}</strong> : null}
        <SourceButton
          label={t(page ? "right.refresh" : "plugins.privateDirectory")}
          hint={page || compact ? undefined : t("plugins.privateDirectoryHint")}
          icon="lock"
          disabled={disabled || busy}
          onClick={() => fetchPage()}
        />
        {page ? (
          <button
            type="button"
            className="btn sm"
            disabled={busy}
            onClick={() => {
              setPage(undefined);
              onOpen(false);
            }}
          >
            {t("shell.back")}
          </button>
        ) : null}
      </div>
      {busy ? <span role="status">{t("common.loading")}</span> : null}
      {failure ? (
        <span role="status" className="plugin-warning">
          {t("plugins.registryFailed")}
        </span>
      ) : null}
      {page?.entries.length === 0 ? <span role="status">{t("plugins.empty")}</span> : null}
      {page?.entries.map((entry) => (
        <div key={entry.id} className="plugin-entry plugin-line">
          <strong className="plugin-grow" dir="auto">
            {pluginSourceTitle(entry.id)}
          </strong>
          <button
            type="button"
            className="btn sm"
            disabled={disabled || busy}
            aria-label={`${t("plugins.openCopy")} · ${entry.id}`}
            onClick={() => choose(() => reviewDirectory(target, { sourceId: page.sourceId, id: entry.id }))}
          >
            {t("plugins.openCopy")}
          </button>
        </div>
      ))}
      {page?.next ? (
        <button className="btn sm" type="button" disabled={disabled || busy} onClick={() => fetchPage(page.next)}>
          {t("plugins.moreEntries")}
        </button>
      ) : null}
    </div>
  );
}
