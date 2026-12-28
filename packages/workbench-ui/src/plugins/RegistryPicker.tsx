import {
  type PluginRegistryEntry,
  type PluginRegistryMode,
  type PluginRegistryPage,
  type PluginRegistryReview,
  pluginRepository,
  verifyPluginBundle,
} from "@ramulus/core";
import { useEffect, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { openExternalUrl } from "../platform-io.ts";
import { useShell } from "../shell/context.ts";
import { storeBuild } from "./channel.ts";
import { hashSource } from "./community-files.ts";
import type { PluginTarget } from "./connection.ts";

export async function reviewRegistry(target: PluginTarget, page: PluginRegistryPage, entry: PluginRegistryEntry) {
  const { registry } = page;
  const result = await target.api.prepareRegistry(
    target.workspaceId,
    { revision: registry.revision, id: entry.id, bundleDigest: entry.bundleDigest },
    target.session,
  );
  const { ticket, origin, bundle } = result;
  if (
    entry.sourceDigest !== bundle.sourceDigest ||
    entry.title !== bundle.title ||
    entry.files !== bundle.files.length ||
    ticket.files !== entry.files ||
    ticket.sourceDigest !== entry.sourceDigest ||
    ticket.title !== entry.title ||
    (registry.revision === 0
      ? origin !== undefined
      : !origin ||
        origin.kind !== "registry" ||
        origin.repository !== pluginRepository ||
        origin.repositoryId !== registry.repositoryId ||
        origin.ownerId !== registry.ownerId ||
        origin.commit !== registry.commit ||
        origin.sourceDigest !== entry.sourceDigest ||
        origin.path !== entry.id)
  )
    throw Error("scope_changed");
  await verifyPluginBundle(bundle, hashSource);
  if ((await hashSource(JSON.stringify(bundle))) !== entry.bundleDigest) throw Error("digest_mismatch");
  target.session.throwIfAborted();
  return result;
}

function Contribute() {
  const t = useT();
  const { platform } = useShell();
  return (
    <button
      className="btn sm"
      type="button"
      onClick={() => openExternalUrl(`https://github.com/${pluginRepository}`, platform)}
    >
      {t("plugins.contribute")}
    </button>
  );
}

export function RegistryPicker({
  target,
  disabled,
  choose,
}: {
  target: PluginTarget;
  disabled: boolean;
  choose: (source: () => Promise<PluginRegistryReview>) => void;
}) {
  const t = useT();
  const locale = useLocale();
  const [query, setQuery] = useState("");
  const [page, setPage] = useState<PluginRegistryPage>();
  const [request, setRequest] = useState<{ mode: PluginRegistryMode }>({ mode: "local" });
  const [loading, setLoading] = useState(false),
    [error, setError] = useState(false);
  const { session, api, workspaceId, operator, online } = target;
  useEffect(() => {
    if (storeBuild || !operator || !online) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, session]);
    setLoading(true);
    setError(false);
    // A superseded render must not consume the session's single read slot.
    void Promise.resolve()
      .then(() => {
        signal.throwIfAborted();
        return api.registry(workspaceId, request.mode, signal);
      })
      .then(
        (next) => {
          if (signal.aborted) return;
          setPage(next);
          if (next.online && request.mode === "local") setRequest({ mode: "automatic" });
        },
        () => {
          if (!signal.aborted) setError(true);
        },
      )
      .finally(() => {
        if (!signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [request, session, api, workspaceId, operator, online]);
  if (storeBuild || !operator) return null;
  const entries = page?.registry.entries.filter(({ title, path, summary, attribution }) =>
    [title, path, summary, attribution].some((s) => s.toLowerCase().includes(query.trim().toLowerCase())),
  );
  const time = (n: number) => new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short" }).format(n);
  return (
    <>
      {page?.online ? (
        <div className="plugin-line">
          <button
            type="button"
            className="btn sm"
            aria-pressed={page.status === "bundled"}
            disabled={loading || disabled}
            onClick={() => setRequest({ mode: "bundled" })}
          >
            {t("plugins.bundledOnly")}
          </button>
          <button
            type="button"
            className="btn sm"
            disabled={loading || disabled}
            onClick={() =>
              setRequest({ mode: request.mode === "local" || request.mode === "bundled" ? "automatic" : "refresh" })
            }
          >
            {t("plugins.refreshGithub")}
          </button>
          <Contribute />
        </div>
      ) : null}
      {loading ? <span role="status">{t("common.loading")}</span> : null}
      {page?.checkedAt ? (
        <span className="plugin-caption">{t("plugins.registryChecked", { time: time(page.checkedAt) })}</span>
      ) : null}
      {error || page?.status === "offline" ? (
        <div className="plugin-line">
          <span role="status" className="plugin-warning">
            {t("plugins.registryFailed")}
          </span>
          <button
            type="button"
            className="btn sm"
            disabled={loading || disabled}
            onClick={() => setRequest({ ...request })}
          >
            {t("right.refresh")}
          </button>
        </div>
      ) : null}
      {page?.retryAt ? (
        <span role="status" className="plugin-warning">
          {t("plugins.githubRetry", { time: time(page.retryAt) })}
        </span>
      ) : null}
      {page && entries ? (
        <>
          <input
            type="search"
            className="input"
            placeholder={t("shell.search")}
            aria-label={t("shell.search")}
            value={query}
            onChange={(e) => setQuery(e.currentTarget.value)}
          />
          {entries.length === 0 ? <span role="status">{t("plugins.empty")}</span> : null}
          {entries.map((entry) => (
            <div className="plugin-entry plugin-line" key={entry.id}>
              <div className="plugin-grow">
                <strong dir="auto">{entry.title}</strong>
                <div dir="auto">{entry.summary}</div>
                <div className="plugin-caption">
                  <bdi>{entry.attribution}</bdi> · {entry.license} · <code dir="ltr">{entry.path}</code>
                </div>
                {entry.risks.includes("tool.invoke") ? (
                  <span className="plugin-warning">{t("plugins.operationProgram")}</span>
                ) : null}
                {entry.risks.includes("connector.call") ? (
                  <span className="plugin-warning">{t("plugins.operationHealth")}</span>
                ) : null}
                {entry.risks.includes("host.full") ? (
                  <span className="plugin-warning">{t("plugins.systemAccess")}</span>
                ) : null}
              </div>
              <button
                type="button"
                className="btn sm"
                disabled={disabled || loading}
                aria-label={`${t("plugins.openCopy")} · ${entry.title}`}
                onClick={() => choose(() => reviewRegistry(target, page, entry))}
              >
                {t("plugins.openCopy")}
              </button>
            </div>
          ))}
        </>
      ) : null}
    </>
  );
}
