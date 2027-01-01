import { type PluginRegistryPage, pluginRepository } from "@ramulus/core";
import { useContext, useEffect, useRef, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { openExternalUrl } from "../platform-io.ts";
import { ShellContext } from "../shell/context.ts";
import type { PluginTarget } from "./connection.ts";
import { hasUnsavedSource } from "./draft-edits.ts";
import { RegistryComparison, type RegistrySelection } from "./RegistryComparison.tsx";

type Props = {
  target: PluginTarget;
  entryId: string;
  draftId: string;
  revision: number;
  installedDigest: string;
  pinned: boolean;
  disabled: boolean;
  openDraft: (id: string) => void;
};

// A check only refreshes the index. Fetch the source on an explicit comparison,
// then use the same reviewed draft and installation flow as Discover.
export function InstalledRegistry({
  target,
  entryId,
  draftId,
  revision,
  installedDigest,
  pinned,
  disabled,
  openDraft,
}: Props) {
  const t = useT();
  const locale = useLocale();
  const platform = useContext(ShellContext)?.platform;
  const request = useRef<AbortController | undefined>(undefined);
  const [result, setResult] = useState<PluginRegistryPage | "failed" | "loading">();
  const [selection, setSelection] = useState<RegistrySelection>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => () => request.current?.abort(), []);
  const check = async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const signal = AbortSignal.any([controller.signal, target.session]);
    setResult("loading");
    try {
      const page = await target.api.registry(target.workspaceId, "refresh", signal);
      if (!signal.aborted) setResult(page);
    } catch {
      if (!signal.aborted) setResult("failed");
    }
  };

  if (selection)
    return (
      <RegistryComparison
        key={attempt}
        target={target}
        selection={selection}
        stale={false}
        disabled={disabled}
        retry={() => setAttempt((n) => n + 1)}
        close={(changed) => {
          setSelection(undefined);
          if (changed) setResult(undefined);
        }}
        select={openDraft}
      />
    );
  const page = typeof result === "object" ? result : undefined;
  const copy = page?.local?.copies.find((row) => row.draftId === draftId && row.entryId === entryId);
  const entry = page?.registry.entries.find((row) => row.id === entryId);
  const dirty = hasUnsavedSource(target, draftId);
  function status() {
    if (!result || result === "loading") return null;
    if (copy?.removed)
      return (
        <>
          <span className="plugin-warning">{t("plugins.registryRemoved")}</span>
          <button
            type="button"
            className="btn sm"
            onClick={() => openExternalUrl(`https://github.com/${pluginRepository}/security/advisories`, platform)}
          >
            {t("plugins.registryAdvisories")}
          </button>
        </>
      );
    if (page?.retryAt)
      return t("plugins.githubRetry", {
        time: new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "medium" }).format(page.retryAt),
      });
    if (page?.status !== "current") return t("plugins.registry.checkFailed");
    if (!copy || copy.revision !== revision || !entry) return t("plugins.registry.draftChanged");
    if (dirty) return t("plugins.registry.unsaved");
    if (copy.sourceDigest === entry.sourceDigest && installedDigest !== copy.sourceDigest)
      return t("plugins.registry.saved");
    if (entry.sourceDigest === copy.baselineDigest || entry.sourceDigest === copy.sourceDigest)
      return t("plugins.registry.unchanged");
    return (
      <>
        <strong>{t("plugins.registry.changed")}</strong>
        <button
          type="button"
          className="btn sm primary"
          disabled={disabled}
          onClick={() => setSelection({ page, copy, entry })}
        >
          {t("plugins.registry.compare")}
        </button>
        {pinned ? <span>{t("plugins.pinnedRecovery", { action: t("plugins.unpin") })}</span> : null}
      </>
    );
  }
  return (
    <>
      <button type="button" className="btn sm" disabled={disabled || result === "loading"} onClick={() => void check()}>
        <Icon name="reload" cls="sm" />
        {t(result === "loading" ? "common.loading" : "plugins.refreshGithub")}
      </button>
      {result && result !== "loading" ? (
        <div className="plugin-line plugin-caption" role="status">
          {status()}
        </div>
      ) : null}
    </>
  );
}
