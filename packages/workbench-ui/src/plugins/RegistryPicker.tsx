import { isPluginRunExpiry, observePlugins } from "@ramulus/client";
import {
  type PluginInstallation,
  type PluginRegistryCopy,
  type PluginRegistryEntry,
  type PluginRegistryMode,
  type PluginRegistryPage,
  type PluginRegistryReview,
  pluginRepository,
} from "@ramulus/core";
import { useContext, useEffect, useRef, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { openExternalUrl } from "../platform-io.ts";
import { ShellContext } from "../shell/context.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { pluginCopyId } from "./change-routes.ts";
import { storeBuild } from "./channel.ts";
import type { PluginTarget } from "./connection.ts";
import { hasUnsavedSource } from "./draft-edits.ts";
import { RegistryComparison, type RegistrySelection } from "./RegistryComparison.tsx";
import { reviewRegistry } from "./registry-review.ts";
import "./registry-picker.css";

function Contribute() {
  const t = useT();
  const platform = useContext(ShellContext)?.platform;
  return (
    <button
      className="btn sm plugin-registry-contribute"
      type="button"
      onClick={() => openExternalUrl(`https://github.com/${pluginRepository}/blob/main/CONTRIBUTING.md`, platform)}
    >
      {t("plugins.contribute")}
      <Icon name="externalLink" cls="plugin-registry-icon sm" />
    </button>
  );
}

const pageSize = 32;

export type RegistryNavigation = {
  select: (id: string) => void;
  installed?: PluginInstallation[] | undefined;
  manage?: ((id: string) => void) | undefined;
};
type Props = RegistryNavigation & {
  target: PluginTarget;
  disabled: boolean;
  canCompare: boolean;
  choose: (source: () => Promise<PluginRegistryReview>, onFailure: () => void, entry: PluginRegistryEntry) => void;
};

function Risks({ entry }: { entry: PluginRegistryEntry }) {
  const t = useT();
  return (
    <div className="plugin-registry-risks">
      {entry.risks.includes("tool.invoke") ? (
        <span className="plugin-warning">{t("plugins.operationProgram")}</span>
      ) : null}
      {entry.risks.includes("connector.call") ? (
        <span className="plugin-warning">{t("plugins.operationHealth")}</span>
      ) : null}
      {entry.risks.includes("network.request") ? (
        <span className="plugin-warning">{t("plugins.operationPublic")}</span>
      ) : null}
      {entry.risks.includes("host.full") ? <span className="plugin-warning">{t("plugins.systemAccess")}</span> : null}
    </div>
  );
}

export function RegistryPicker({ target, disabled, choose, select, installed, manage, canCompare }: Props) {
  const t = useT();
  const locale = useLocale();
  const platform = useContext(ShellContext)?.platform;
  const [query, setQuery] = useState("");
  const [mine, setMine] = useState(false);
  const [limit, setLimit] = useState(pageSize);
  const [page, setPage] = useState<PluginRegistryPage>();
  const [selection, setSelection] = useState<RegistrySelection>();
  const [attempt, setAttempt] = useState(0);
  const [pendingRead, setPendingRead] = useState(false);
  const [request, setRequest] = useState<{ mode: PluginRegistryMode; background?: boolean }>({ mode: "local" });
  const [loading, setLoading] = useState(false),
    [error, setError] = useState(false);
  const { api, session, workspaceId, operator, online } = target;
  const returnFocus = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (!selection && returnFocus.current) {
      returnFocus.current.focus();
      returnFocus.current = null;
    }
  }, [selection]);
  const localMode = request.mode === "bundled" ? "bundled" : "local";
  const seq = page?.local?.seq;
  useEffect(() => {
    if (storeBuild || !operator || !online) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, session]);
    setLoading(true);
    setError(false);
    void Promise.resolve()
      .then(() => {
        signal.throwIfAborted();
        return api.registry(workspaceId, request.mode, signal);
      })
      .then(
        (next) => {
          if (signal.aborted) return;
          setPage(next);
          if (!request.background) setLimit(pageSize);
        },
        () => {
          if (signal.aborted) return;
          setError(true);
          setPage(undefined);
        },
      )
      .finally(() => {
        if (!signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [request, session, api, workspaceId, operator, online]);
  // Join the existing draft stream. An event must never replay an online check
  // or redownload a source. The cursor also covers changes during a list read.
  useEffect(() => {
    if (storeBuild || !operator || !online || seq === undefined || !api.session || loading || error) return;
    return observePlugins(api, workspaceId, seq, (update, ended) => {
      if (session.aborted) return;
      if (ended) {
        setPage(undefined);
        setError(true);
        setSelection(undefined);
        return;
      }
      if (!update) return;
      const policy = update.events.some((e) => e.type === "plugin.access.changed" && !isPluginRunExpiry(e));
      if (policy || update.reset) {
        setPage(undefined);
        setSelection(undefined);
        setPendingRead(true);
      } else if (update.events.some((e) => e.type === "plugin.draft.changed")) {
        setSelection((current) =>
          current &&
          update.events.some((e) => e.type === "plugin.draft.changed" && e.resourceId === current.copy.draftId)
            ? { ...current, invalidated: true }
            : current,
        );
        setPendingRead(true);
      }
    });
  }, [seq, session, api, workspaceId, operator, online, loading, error]);
  // The source download and a list read share one slot on the Host. Coalesce
  // background changes until the current import or review releases it.
  useEffect(() => {
    if (!pendingRead || selection || disabled || loading || !online) return;
    setPendingRead(false);
    setRequest({ mode: localMode, background: true });
  }, [pendingRead, selection, disabled, loading, online, localMode]);
  if (storeBuild || !operator || !online) return null;
  const reload = () => {
    setPendingRead(false);
    setPage(undefined);
    setRequest({ mode: localMode });
  };
  const term = query.trim().toLowerCase();
  const byId = new Map(
    installed?.filter((i) => i.origin === "private" && i.status !== "removed").map((i) => [i.installationId, i]),
  );
  const byEntry = new Map<string, PluginRegistryCopy[]>();
  const removed: PluginRegistryCopy[] = [];
  // Bundled catalogs are subsets. Keep other imports reachable without claiming
  // the community has withdrawn them or offering a silent downgrade.
  const outside: PluginRegistryCopy[] = [];
  const listed = mine ? new Set(page?.registry.entries.map((entry) => entry.id)) : undefined;
  const matches = (...values: string[]) => !term || values.some((v) => v.toLowerCase().includes(term));
  for (const copy of page?.local?.copies ?? []) {
    if (copy.removed) {
      if (matches(copy.title, copy.entryId)) removed.push(copy);
      continue;
    }
    if (listed && !listed.has(copy.entryId)) {
      if (matches(copy.title, copy.entryId)) outside.push(copy);
      continue;
    }
    const list = byEntry.get(copy.entryId) ?? [];
    list.push(copy);
    byEntry.set(copy.entryId, list);
  }
  const installedFirst = (a: PluginRegistryCopy, b: PluginRegistryCopy) =>
    Number(byId.has(b.draftId)) - Number(byId.has(a.draftId));
  for (const copies of byEntry.values()) copies.sort(installedFirst);
  removed.sort(installedFirst);
  outside.sort(installedFirst);
  const entries = page?.registry.entries.filter((entry) => {
    const copies = byEntry.get(entry.id);
    return (
      (!mine || copies) &&
      (matches(entry.id, entry.title, entry.path, entry.summary, entry.attribution) ||
        copies?.some((c) => matches(c.title)))
    );
  });
  const blocked = disabled || loading;
  const time = (n: number) => new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short" }).format(n);
  const localCopy = (copy: PluginRegistryCopy, entry?: PluginRegistryEntry, compact = false) => {
    const item = byId.get(copy.draftId);
    const changed =
      entry &&
      page &&
      page.status !== "bundled" &&
      copy.baselineDigest !== entry.sourceDigest &&
      copy.sourceDigest !== entry.sourceDigest;
    const unsaved = hasUnsavedSource(target, copy.draftId);
    return (
      <div key={copy.draftId} className="plugin-registry-copy">
        <div className="plugin-line plugin-caption">
          {compact ? (
            <>
              <bdi>{copy.title}</bdi>
              <code>{pluginCopyId(copy.draftId)}</code>
            </>
          ) : null}
          {item ? <span>{t("plugins.installedGeneration", { n: item.generation.toLocaleString(locale) })}</span> : null}
          <span>
            {t("plugins.originalDraft")} · {t("plugins.revision", { n: copy.revision.toLocaleString(locale) })}
          </span>
          {copy.sourceDigest !== copy.baselineDigest ? <span>{t("plugins.reviewLocal")}</span> : null}
          {changed ? <strong className="plugin-registry-changed">{t("plugins.registry.changed")}</strong> : null}
        </div>
        {changed && item?.pinned ? (
          <span className="plugin-caption">{t("plugins.pinnedRecovery", { action: t("plugins.unpin") })}</span>
        ) : null}
        {changed && unsaved ? (
          <span className="plugin-caption" role="status">
            {t("plugins.registry.unsaved")}
          </span>
        ) : null}
        <div className="plugin-line">
          {changed && canCompare && !unsaved ? (
            <button
              type="button"
              disabled={blocked}
              className="btn sm plugin-registry-action"
              onClick={(event) => {
                returnFocus.current = event.currentTarget;
                setSelection({ entry, copy, page });
              }}
            >
              {t("plugins.registry.compare")}
            </button>
          ) : null}
          {item && manage ? (
            <button type="button" className="btn sm" disabled={blocked} onClick={() => manage(copy.draftId)}>
              {t("plugins.registry.manage")}
            </button>
          ) : null}
          <button type="button" className="btn sm" disabled={blocked} onClick={() => select(copy.draftId)}>
            {t(item ? "plugins.openSourceDraft" : "plugins.continueDraft")}
          </button>
        </div>
      </div>
    );
  };
  const stale =
    selection &&
    (selection.invalidated ||
      !page ||
      page.registry.revision !== selection.page.registry.revision ||
      !page.local?.copies.some(
        (copy) =>
          copy.draftId === selection.copy.draftId &&
          copy.revision === selection.copy.revision &&
          copy.sourceDigest === selection.copy.sourceDigest &&
          !copy.removed,
      ));
  return (
    <>
      {selection ? (
        <RegistryComparison
          key={attempt}
          retry={() => setAttempt((n) => n + 1)}
          target={target}
          selection={selection}
          stale={!!stale}
          disabled={disabled || loading}
          close={(refresh) => {
            setSelection(undefined);
            if (refresh || stale) reload();
          }}
          select={select}
        />
      ) : null}
      <div className="plugin-registry-catalog plugin-stack" hidden={!!selection}>
        {loading && !request.background ? <span role="status">{t("common.loading")}</span> : null}
        {page ? (
          <div className="plugin-line plugin-caption plugin-registry-heading">
            <strong>
              {t(
                page.status === "bundled"
                  ? "plugins.registry.bundled"
                  : page.status === "current"
                    ? "plugins.registry.current"
                    : "plugins.registry.cached",
              )}{" "}
              · {t("plugins.revision", { n: page.registry.revision.toLocaleString(locale) })}
            </strong>
            {page.checkedAt ? <span>{t("plugins.registryChecked", { time: time(page.checkedAt) })}</span> : null}
          </div>
        ) : null}
        {error || page?.status === "offline" ? (
          <div className="plugin-line">
            <span role="status" className="plugin-warning">
              {t("plugins.registryFailed")}
            </span>
            {error ? (
              <button type="button" className="btn sm" disabled={blocked} onClick={reload}>
                {t("plugins.registry.retry")}
              </button>
            ) : null}
          </div>
        ) : null}
        {page?.retryAt ? (
          <span role="status" className="plugin-warning">
            {t("plugins.githubRetry", { time: time(page.retryAt) })}
          </span>
        ) : null}
        {page?.online ? (
          <div className="plugin-line plugin-registry-tools">
            {page.indexOnly ? (
              <span className="plugin-caption">{t("plugins.registryIndexOnly")}</span>
            ) : (
              <button
                type="button"
                className="btn sm"
                aria-pressed={page.status === "bundled"}
                disabled={blocked}
                onClick={() => setRequest({ mode: "bundled" })}
              >
                {t("plugins.bundledOnly")}
              </button>
            )}
            <button type="button" className="btn sm" disabled={blocked} onClick={() => setRequest({ mode: "refresh" })}>
              <Icon name="reload" cls="plugin-registry-icon sm" />
              {t("plugins.refreshGithub")}
            </button>
            <Contribute />
          </div>
        ) : null}

        {page && entries ? (
          <div className="plugin-registry-results">
            <div className="plugin-line plugin-registry-filters">
              <div className="plugin-registry-search">
                <Icon name="search" cls="plugin-registry-icon" />
                <input
                  type="search"
                  className="input"
                  placeholder={t("shell.search")}
                  aria-label={t("shell.search")}
                  value={query}
                  onChange={(e) => {
                    setQuery(e.currentTarget.value);
                    setLimit(pageSize);
                  }}
                />
              </div>
              {mine || page.local?.copies.length ? (
                <button
                  type="button"
                  className="btn sm"
                  aria-pressed={mine}
                  disabled={blocked}
                  onClick={() => {
                    setMine(!mine);
                    setLimit(pageSize);
                  }}
                >
                  {t("plugins.registry.status")}
                </button>
              ) : null}
            </div>
            {removed.length ? (
              <div className="plugin-entry plugin-stack">
                <strong>{t("plugins.registry.removedTitle")}</strong>
                <div className="plugin-warning">{t("plugins.registryRemoved")}</div>
                {removed.map((copy) => localCopy(copy, undefined, true))}
                <button
                  className="btn sm"
                  type="button"
                  onClick={() =>
                    openExternalUrl(`https://github.com/${pluginRepository}/security/advisories`, platform)
                  }
                >
                  {t("plugins.registryAdvisories")}
                </button>
              </div>
            ) : null}
            {outside.length ? (
              <div className="plugin-entry plugin-stack">
                <strong>{t("plugins.registry.copies", { n: outside.length.toLocaleString(locale) })}</strong>
                {outside.map((copy) => localCopy(copy, undefined, true))}
              </div>
            ) : null}
            {!entries.length && !removed.length && !outside.length ? (
              <span className="plugin-registry-empty" role="status">
                {t(term ? "plugins.registry.noResults" : mine ? "plugins.registry.noCopies" : "plugins.empty")}
              </span>
            ) : null}
            {entries.length ? (
              <div className="plugin-registry-grid">
                {entries.slice(0, limit).map((entry) => {
                  const copies = byEntry.get(entry.id) ?? [];
                  const [first, ...other] = copies;
                  const importDraft = () => choose(() => reviewRegistry(target, page, entry), reload, entry);
                  return (
                    <div className="plugin-entry plugin-registry-card" key={entry.id}>
                      <strong className="plugin-registry-name">
                        <Icon name={entry.files > 1 ? "folder" : "code"} cls="plugin-registry-icon" />
                        <bdi>{entry.title}</bdi>
                      </strong>
                      <div className="plugin-registry-summary" dir="auto">
                        {entry.summary}
                      </div>
                      <Risks entry={entry} />
                      <div className="plugin-line plugin-registry-credit">
                        <span className="plugin-caption plugin-grow">
                          <bdi>{entry.attribution}</bdi> · {entry.license}
                        </span>
                        {!first ? (
                          <button
                            type="button"
                            className="btn sm plugin-registry-action"
                            disabled={blocked}
                            aria-label={`${t("plugins.openCopy")} · ${entry.title} · ${entry.attribution}`}
                            onClick={importDraft}
                          >
                            {t("plugins.openCopy")}
                          </button>
                        ) : null}
                      </div>
                      {first ? localCopy(first, entry, first.title !== entry.title) : null}
                      <Disclosure
                        summary={
                          other.length
                            ? t("plugins.registry.copies", { n: copies.length.toLocaleString(locale) })
                            : t("plugins.registry.details")
                        }
                      >
                        <div className="plugin-stack plugin-caption">
                          {other.map((copy) => localCopy(copy, entry, true))}
                          <bdi dir="ltr">
                            {pluginRepository} · <code>{entry.path}</code>
                            {page.registry.commit ? ` · ${page.registry.commit.slice(0, 12)}` : null}
                          </bdi>
                          <span>
                            {t("plugins.registry.digest")} · <code dir="ltr">{entry.sourceDigest}</code>
                          </span>
                          {first ? (
                            <button className="btn sm" type="button" disabled={blocked} onClick={importDraft}>
                              {t("plugins.registry.another")}
                            </button>
                          ) : null}
                        </div>
                      </Disclosure>
                    </div>
                  );
                })}
              </div>
            ) : null}
            {entries.length > limit ? (
              <button type="button" className="btn sm" disabled={blocked} onClick={() => setLimit(limit + pageSize)}>
                {t("plugins.moreEntries")}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </>
  );
}
