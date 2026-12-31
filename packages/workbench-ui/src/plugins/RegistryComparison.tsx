import {
  type PluginDraft,
  type PluginRegistryCopy,
  type PluginRegistryEntry,
  type PluginRegistryPage,
  pluginRepository,
} from "@ramulus/core";
import { useEffect, useRef, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { type PluginTarget, usePluginMutation } from "./connection.ts";
import { hasUnsavedSource } from "./draft-edits.ts";
import { reviewRegistry } from "./registry-review.ts";
import { compareSources, type Review, ReviewChanges, saveReview } from "./SourceReview.tsx";

export type RegistrySelection = {
  page: PluginRegistryPage;
  entry: PluginRegistryEntry;
  copy: PluginRegistryCopy;
  invalidated?: true;
};

type Props = {
  target: PluginTarget;
  selection: RegistrySelection;
  stale: boolean;
  disabled: boolean;
  close: (refresh: boolean) => void;
  retry: () => void;
  select: (id: string) => void;
};

// Only an explicit comparison opens files. The list carries no source and grants
// no permission to replace a draft, even when its displayed title is identical.
export function RegistryComparison({ target, selection, stale, disabled, close, select, retry }: Props) {
  const t = useT();
  const locale = useLocale();
  const { api, workspaceId, session } = target;
  const { copy, entry, page } = selection;
  const [ready, setReady] = useState<{ draft: PluginDraft; review: Review }>();
  const [problem, setProblem] = useState<"changed" | "read" | "dirty">();
  const { perform, busy, failure } = usePluginMutation();
  const panel = useRef<HTMLDivElement>(null);
  const consumed = useRef(false);
  useEffect(() => {
    // Loading can grow a short progress row into a multi-file comparison.
    if (ready && panel.current === document.activeElement) panel.current?.scrollIntoView?.({ block: "nearest" });
  }, [ready]);
  useEffect(() => {
    if (stale) return;
    panel.current?.focus({ preventScroll: true });
    panel.current?.scrollIntoView?.({ block: "nearest" });
    const controller = new AbortController();
    const signal = AbortSignal.any([session, controller.signal]);
    let ticket: Review["upstream"];
    const release = () => {
      if (ticket && !consumed.current) void api.releaseSource(workspaceId, ticket.ticket, session).catch(() => {});
      ticket = undefined;
    };
    const inspect = async () => {
      await Promise.resolve();
      signal.throwIfAborted();
      if (hasUnsavedSource(target, copy.draftId)) return setProblem("dirty");
      const draft = await api.draft(workspaceId, copy.draftId, signal);
      signal.throwIfAborted();
      const from = draft.sourceOrigin;
      if (
        draft.draftId !== copy.draftId ||
        draft.workspaceId !== workspaceId ||
        draft.revision !== copy.revision ||
        draft.sourceDigest !== copy.sourceDigest ||
        from?.kind !== "registry" ||
        from.repository !== pluginRepository ||
        from.ownerId !== page.registry.ownerId ||
        from.repositoryId !== page.registry.repositoryId ||
        from.path !== entry.id ||
        from.path !== copy.entryId ||
        from.sourceDigest !== copy.baselineDigest ||
        from.commit !== copy.commit
      )
        return setProblem("changed");
      const result = await reviewRegistry(target, page, entry, signal);
      if (!result.origin) {
        void api.releaseSource(workspaceId, result.ticket, session).catch(() => {});
        return setProblem("changed");
      }
      ticket = { ...result, origin: result.origin, status: "ready" };
      signal.throwIfAborted();
      const review = await compareSources({ ...target, session: signal }, draft, async () => result.bundle, ticket);
      signal.throwIfAborted();
      if (!review.paths.length) release();
      setReady({ draft, review });
    };
    void inspect().catch((err) => {
      release();
      if (!signal.aborted)
        setProblem(
          ["scope_changed", "registry_conflict", "draft_conflict", "consent_expired"].includes(
            err?.code ?? err?.message,
          )
            ? "changed"
            : "read",
        );
    });
    return () => {
      controller.abort();
      release();
    };
  }, [api, session, workspaceId, target, copy, entry, page, stale]);
  const expired = failure === "consent_expired";
  const changed = !busy && (stale || problem === "changed" || (!!failure && !expired));
  return (
    <div className="plugin-entry plugin-stack plugin-registry-review" tabIndex={-1} ref={panel}>
      <div className="plugin-line">
        <strong className="plugin-grow">
          {t("plugins.registry.compare")} · {t("plugins.revision", { n: copy.revision.toLocaleString(locale) })} ·{" "}
          <code>{copy.commit.slice(0, 12)}</code>
        </strong>
        {!ready || problem || changed ? (
          <button type="button" className="btn sm" disabled={busy} onClick={() => close(changed || problem === "read")}>
            {t("plugins.registry.closeReview")}
          </button>
        ) : null}
      </div>
      {problem || changed ? (
        <span role="status" className="plugin-warning">
          {t(
            failure === "outcome_unknown"
              ? "plugins.unknown"
              : problem === "dirty"
                ? "plugins.registry.unsaved"
                : changed
                  ? "plugins.registry.draftChanged"
                  : "plugins.registryFailed",
          )}
        </span>
      ) : ready ? (
        <ReviewChanges
          target={target}
          draft={ready.draft}
          review={ready.review}
          expired={expired}
          retry={retry}
          disabled={disabled || busy}
          cancel={() => close(false)}
          commit={(asCopy) =>
            void perform(async () => {
              if (hasUnsavedSource(target, copy.draftId)) return setProblem("dirty");
              const id = await saveReview(
                target,
                ready.draft,
                ready.review,
                () => {
                  consumed.current = true;
                },
                asCopy,
              );
              if (!session.aborted) select(id ?? copy.draftId);
            })
          }
        />
      ) : (
        <span role="status">{t("common.loading")}</span>
      )}
      {busy ? <span role="status">{t("common.loading")}</span> : null}
    </div>
  );
}
