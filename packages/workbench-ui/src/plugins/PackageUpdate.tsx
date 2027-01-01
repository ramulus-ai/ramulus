import { type PluginDraft, type PluginSourceBundle, pluginRepository } from "@ramulus/core";
import { useCallback, useContext, useLayoutEffect, useRef, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { openExternalUrl } from "../platform-io.ts";
import { ShellContext } from "../shell/context.ts";
import { type PluginTarget, usePluginMutation } from "./connection.ts";
import { reviewDirectory } from "./DirectoryPicker.tsx";
import { hasUnsavedSource } from "./draft-edits.ts";
import { GithubPicker } from "./GithubPicker.tsx";
import { reviewRegistry } from "./registry-review.ts";
import { SourcePicker } from "./SourcePicker.tsx";
import {
  compareSources,
  originLabel,
  type Review,
  ReviewChanges,
  saveReview,
  type UpstreamReview,
} from "./SourceReview.tsx";

/** The parent owns saving so the editor cannot become dirty during commit.
 * Selecting a file only compares local bytes with an authorized export. */
type UpdateProps = {
  target: PluginTarget;
  disabled: boolean;
  commit: (save: () => Promise<string | undefined>) => void;
} & (
  | { draft: PluginDraft; features: readonly string[]; installed?: never }
  | { installed: { draftId: string; revision: number; kind: "directory" | "author" }; draft?: never; features?: never }
);

export function PackageUpdate({ target, disabled, commit, installed, draft: editor, features }: UpdateProps) {
  const t = useT();
  const { perform, busy, failure, clearFailure } = usePluginMutation();
  const [review, setReview] = useState<Review>();
  const [notice, setNotice] = useState<"removed" | "offline" | "unchanged" | number>();
  const locale = useLocale();
  const platform = useContext(ShellContext)?.platform;
  const { api, workspaceId, sourceHost, session } = target;
  const [opened, setOpened] = useState<PluginDraft>();
  const panel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!opened) return;
    panel.current?.focus({ preventScroll: true });
    panel.current?.scrollIntoView?.({ block: "nearest" });
  }, [opened]);
  const draft = editor ?? opened;
  const request = useRef<AbortController | undefined>(undefined);
  const sourceOrigin = draft?.sourceOrigin;
  const available =
    installed ||
    (sourceOrigin &&
      features?.includes(
        sourceOrigin.kind === "directory"
          ? "private-directory"
          : sourceOrigin.kind === "author"
            ? "github-source"
            : "static-registry",
      ));
  const pending = useRef<UpstreamReview["ticket"] | undefined>(undefined);
  const release = useCallback(() => {
    request.current?.abort();
    request.current = undefined;
    const ticket = pending.current;
    pending.current = undefined;
    if (ticket) void api.releaseSource(workspaceId, ticket, session).catch(() => {});
  }, [api, workspaceId, session]);
  const reset = useCallback(() => {
    release();
    setReview(undefined);
    setNotice(undefined);
    clearFailure();
  }, [release, clearFailure]);
  const close = useCallback(() => {
    reset();
    setOpened(undefined);
  }, [reset]);
  useLayoutEffect(() => {
    close();
    session.addEventListener("abort", close, { once: true });
    return () => {
      session.removeEventListener("abort", close);
      release();
    };
  }, [session, close, release]);
  const unavailable = disabled || !target.online || !target.operator || !sourceHost || session.aborted;
  useLayoutEffect(() => {
    if (unavailable) close();
  }, [unavailable, close]);
  if (!sourceHost || !target.operator || (editor && !editor.sourceDigest)) return null;

  // Resolve the editable head on demand. Merely expanding an installation must
  // never open a file, contact a source or use a fork's credit as a binding.
  const start = (file?: () => Promise<PluginSourceBundle>) =>
    void perform(async () => {
      close();
      const controller = new AbortController();
      request.current = controller;
      const signal = AbortSignal.any([session, controller.signal]);
      const scope = { ...target, session: signal };
      try {
        if (installed && hasUnsavedSource(target, installed.draftId)) throw Error("unsaved");
        const current = editor ?? (await api.draft(workspaceId, installed.draftId, signal));
        signal.throwIfAborted();
        const sourceOrigin = current.sourceOrigin;
        if (installed) {
          if (
            current.draftId !== installed.draftId ||
            current.revision !== installed.revision ||
            current.workspaceId !== workspaceId ||
            !current.sourceDigest ||
            sourceOrigin?.kind !== installed.kind
          )
            throw Error("draft_conflict");
          if (hasUnsavedSource(target, installed.draftId)) throw Error("unsaved");
          if (sourceOrigin.kind === "author") return setOpened(current);
        }
        const inspect = async (read: () => Promise<PluginSourceBundle>, upstream?: UpstreamReview) => {
          pending.current = upstream?.ticket;
          signal.throwIfAborted();
          const result = await compareSources(scope, current, read, upstream);
          signal.throwIfAborted();
          if (!result.paths.length) release();
          if (installed) setOpened(current);
          setReview(result);
        };
        if (file) return await inspect(file);
        if (!sourceOrigin || sourceOrigin.kind === "author") throw Error("draft_conflict");
        if (sourceOrigin.kind === "directory") {
          const result = await reviewDirectory(target, sourceOrigin, signal);
          return await inspect(async () => result.bundle, result);
        }
        const page = await api.registry(workspaceId, "refresh", signal);
        signal.throwIfAborted();
        // Only a freshly verified list for this repository can establish removal.
        if (page.status !== "current") return setNotice(page.retryAt ?? "offline");
        const { registry } = page;
        if (
          sourceOrigin.repository !== pluginRepository ||
          registry.repositoryId !== sourceOrigin.repositoryId ||
          registry.ownerId !== sourceOrigin.ownerId
        )
          throw Error("scope_changed");
        const entry = registry.entries.find((e) => e.id === sourceOrigin.path);
        if (!entry) return setNotice("removed");
        if (entry.sourceDigest === sourceOrigin.sourceDigest) return setNotice("unchanged");
        const review = await reviewRegistry(target, page, entry, signal);
        if (!review.origin) throw Error("draft_conflict");
        await inspect(async () => review.bundle, { ...review, origin: review.origin, status: "ready" });
      } catch (error) {
        const cancelled = signal.aborted;
        release();
        if (!cancelled) throw error;
      }
    });
  const check = (
    <button type="button" className="btn sm" disabled={unavailable || busy} onClick={() => start()}>
      {installed ? <Icon name="reload" cls="sm" /> : null}
      {t(
        installed
          ? busy
            ? "common.loading"
            : installed.kind === "directory"
              ? "plugins.checkDirectory"
              : "plugins.compareAuthor"
          : "plugins.reviewUpdate",
      )}
    </button>
  );
  const issue = failure ? (
    <span role="status" className="plugin-warning">
      {t(
        failure === "unsaved"
          ? "plugins.registry.unsaved"
          : failure === "draft_conflict" || failure === "consent_expired"
            ? "plugins.reviewStale"
            : (installed?.kind ?? sourceOrigin?.kind) === "directory"
              ? "plugins.directoryUnavailable"
              : ["source_ref_invalid", "scope_changed"].includes(failure)
                ? "plugins.reviewStale"
                : "plugins.importInvalid",
      )}
    </span>
  ) : null;
  if (!draft)
    return (
      <>
        {check}
        {issue}
      </>
    );
  return (
    <div
      ref={panel}
      tabIndex={installed ? -1 : undefined}
      className={installed ? "plugin-entry plugin-stack plugin-registry-review" : "plugin-stack"}
    >
      {installed ? (
        <div className="plugin-line">
          <strong className="plugin-grow">
            {t("plugins.registry.compare")} · {t("plugins.revision", { n: draft.revision.toLocaleString(locale) })}
          </strong>
          {!review ? (
            <button type="button" className="btn sm" disabled={disabled} onClick={close}>
              {t("plugins.registry.closeReview")}
            </button>
          ) : null}
        </div>
      ) : null}
      {sourceOrigin && available ? (
        <>
          {!installed &&
          (draft.provenance?.kind !== sourceOrigin.kind ||
            draft.provenance.sourceDigest !== sourceOrigin.sourceDigest) ? (
            <div className="plugin-caption">
              <bdi dir="ltr">{originLabel(sourceOrigin)}</bdi>
            </div>
          ) : null}
          {sourceOrigin.kind !== "author" ? (
            installed ? null : (
              check
            )
          ) : (
            <GithubPicker
              target={target}
              disabled={disabled || busy}
              invalidate={reset}
              ready={async ({ review, signal, take }) => {
                const result = await compareSources(
                  { ...target, session: signal },
                  draft,
                  async () => review.bundle,
                  review,
                );
                signal.throwIfAborted();
                if (result.paths.length) pending.current = take().ticket;
                setReview(result);
              }}
            />
          )}
        </>
      ) : null}
      {!installed ? <SourcePicker compare disabled={unavailable || busy} choose={start} onExcess={reset} /> : null}
      {busy ? <span role="status">{t("common.loading")}</span> : null}
      {notice === "removed" ? (
        <div className="plugin-line">
          <span role="status" className="plugin-warning">
            {t("plugins.registryRemoved")}
          </span>
          <button
            className="btn sm"
            type="button"
            onClick={() => openExternalUrl(`https://github.com/${pluginRepository}/security/advisories`, platform)}
          >
            {t("plugins.registryAdvisories")}
          </button>
        </div>
      ) : notice === "unchanged" ? (
        <span role="status">{t("genui.kit.noChanges")}</span>
      ) : notice !== undefined ? (
        <span role="status" className="plugin-warning">
          {typeof notice === "number"
            ? t("plugins.githubRetry", {
                time: new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short" }).format(notice),
              })
            : t("plugins.registryFailed")}
        </span>
      ) : null}
      {issue}
      {review ? (
        <ReviewChanges
          target={target}
          draft={draft}
          review={review}
          disabled={busy || disabled}
          commit={(copy) =>
            commit(() =>
              saveReview(
                target,
                draft,
                review,
                () => {
                  pending.current = undefined;
                  setReview(undefined);
                },
                copy,
              ),
            )
          }
          cancel={installed ? close : reset}
        />
      ) : null}
    </div>
  );
}
