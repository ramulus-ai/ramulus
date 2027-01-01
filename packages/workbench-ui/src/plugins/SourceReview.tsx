import {
  overwrittenPluginEdits,
  type PluginDirectoryReview,
  type PluginDraft,
  type PluginSourceAccess,
  type PluginSourceBundle,
  type PluginSourceOrigin,
  pluginSourceChanges,
  samePluginSource,
  verifyPluginBundle,
} from "@ramulus/core";
import { useEffect, useState } from "react";
import { useT } from "../i18n.tsx";
import { Disclosure } from "../ui/Disclosure.tsx";
import { hashSource } from "./community-files.ts";
import { type PluginTarget, sendPlugin } from "./connection.ts";
import type { GithubReview } from "./GithubPicker.tsx";
import { PluginDiff } from "./PluginDiff.tsx";
import { ActionChanges, SourceDependencies } from "./VersionChanges.tsx";

export type UpstreamReview = GithubReview | PluginDirectoryReview;
export const originLabel = (origin: PluginSourceOrigin) =>
  origin.kind === "directory"
    ? [origin.name, origin.id].join(" · ")
    : [origin.repository, origin.path, origin.commit.slice(0, 12)].join(" · ");
export type Review = {
  upstream?: UpstreamReview;
  ancestor?: PluginSourceBundle;
  base: PluginSourceBundle;
  next: PluginSourceBundle;
  paths: string[];
  overwritten: string[];
};

export function FileChange({ path, review }: { path: string; review: Review }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const before = review.base.files.find((file) => file.path === path);
  const original = review.ancestor?.files.find((file) => file.path === path);
  const after = review.next.files.find((file) => file.path === path);
  return (
    <Disclosure
      mono
      summary={<bdi>{path}</bdi>}
      trailing={t(
        review.overwritten.includes(path)
          ? "plugins.reviewLocal"
          : !before
            ? "plugins.reviewAdd"
            : !after
              ? "plugins.reviewRemove"
              : "plugins.fileModified",
      )}
      open={open}
      onToggle={setOpen}
    >
      {open && review.ancestor && before?.blobId !== original?.blobId ? (
        <div className="plugin-stack">
          <strong>{t("plugins.localEdits")}</strong>
          <PluginDiff before={original?.source ?? ""} after={before?.source ?? ""} />
          <strong>{t("plugins.githubChanges")}</strong>
        </div>
      ) : null}
      {open ? <PluginDiff before={before?.source ?? ""} after={after?.source ?? ""} /> : null}
    </Disclosure>
  );
}

export async function compareSources(
  target: PluginTarget,
  draft: PluginDraft,
  read: () => Promise<PluginSourceBundle>,
  upstream?: UpstreamReview,
): Promise<Review> {
  const { api, workspaceId, session } = target;
  const { draftId, revision, sourceDigest, sourceOrigin } = draft;
  const next = await read();
  session.throwIfAborted();
  const base = await api.exportSource(workspaceId, draftId, revision, session);
  await verifyPluginBundle(base, hashSource);
  if (sourceDigest !== base.sourceDigest) throw Error("draft_conflict");
  const previous = sourceOrigin;
  let ancestor: PluginSourceBundle | undefined;
  if (upstream) {
    if (!previous || !samePluginSource(previous, upstream.origin)) throw Error("draft_conflict");
    ancestor =
      previous.revision === revision ? base : await api.exportSource(workspaceId, draftId, previous.revision, session);
    await verifyPluginBundle(ancestor, hashSource);
    if (ancestor.sourceDigest !== previous.sourceDigest) throw Error("draft_conflict");
  }
  // A local edit alone must never count as a new upstream version.
  const delta =
    ancestor?.sourceDigest === next.sourceDigest
      ? { deletes: [], files: [] }
      : pluginSourceChanges(base.files, next.files);
  session.throwIfAborted();
  return {
    ...(upstream && ancestor ? { upstream, ancestor } : {}),
    base,
    next,
    overwritten: ancestor ? overwrittenPluginEdits(ancestor.files, base.files, next.files) : [],
    paths: [...delta.deletes, ...delta.files.map((file) => file.path)].sort(),
  };
}

export async function saveReview(
  target: PluginTarget,
  draft: PluginDraft,
  review: Review,
  consumed: () => void,
  copy = false,
) {
  const { api, workspaceId, session, sourceHost } = target;
  const { draftId, revision, sourceDigest } = draft;
  if (!sourceHost || !sourceDigest || !review.paths.length || !target.operator) throw Error("draft_conflict");
  session.throwIfAborted();
  const { next } = review;
  const ticket = review.upstream?.ticket ?? (await api.prepareSource(workspaceId, JSON.stringify(next), session));
  if (ticket.sourceDigest !== next.sourceDigest || ticket.files !== next.files.length || ticket.title !== next.title)
    throw Error("digest_mismatch");
  // The command and its receipt now own the ticket, even if this view closes.
  consumed();
  const result = await sendPlugin(target, "plugin.draft.import", {
    workspaceId,
    handle: ticket.handle,
    sourceDigest: ticket.sourceDigest,
    ...(!copy
      ? {
          replace: {
            draftId,
            revision,
            sourceDigest,
            ...sourceHost,
            ...(review.overwritten.length && review.ancestor ? { reviewedBaseline: review.ancestor.sourceDigest } : {}),
          },
        }
      : {}),
  });
  if (
    !result.draftId ||
    result.sourceDigest !== next.sourceDigest ||
    result.revision !== String(copy ? 1 : revision + 1)
  )
    throw Error("outcome_unknown");
  if (copy ? result.draftId === draftId : result.draftId !== draftId) throw Error("outcome_unknown");
  return copy ? result.draftId : undefined;
}

// Compare only a staged upstream revision. Local file selections stay on this
// device until Save. A missing baseline or failed check can never imply parity.
function useDeclaredAccess(
  { api, workspaceId, session }: PluginTarget,
  draft: PluginDraft,
  review: Review,
  expired: boolean,
) {
  const ticket = review.upstream?.ticket;
  const { draftId, revision } = draft;
  const baseDigest = review.base.sourceDigest;
  const sourceDigest = review.next.sourceDigest;
  const handle =
    !expired &&
    review.paths.length &&
    ticket?.compareAccess &&
    ticket.sourceDigest === sourceDigest &&
    draft.previewRevision === revision &&
    draft.sourceDigest === baseDigest
      ? ticket.handle
      : undefined;
  const [result, setResult] = useState<{ handle: string; actions: PluginSourceAccess["actions"] | null }>();
  useEffect(() => {
    if (!handle) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([session, controller.signal]);
    // A lost response must not indefinitely block a draft-only save.
    const timer = setTimeout(() => {
      if (signal.aborted) return;
      controller.abort();
      setResult({ handle, actions: null });
    }, 16000);
    const compare = async () => {
      try {
        await Promise.resolve();
        signal.throwIfAborted();
        const access = await api.compareSource(
          workspaceId,
          { handle, draftId, revision, baseDigest, sourceDigest },
          signal,
        );
        if (!signal.aborted) setResult({ handle, actions: access.actions });
      } catch {
        if (!signal.aborted) setResult({ handle, actions: null });
      } finally {
        clearTimeout(timer);
      }
    };
    void compare();
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [api, workspaceId, session, handle, draftId, revision, baseDigest, sourceDigest]);
  return !handle || session.aborted ? null : result?.handle === handle ? result.actions : undefined;
}

export function ReviewChanges({
  target,
  draft,
  review,
  disabled,
  commit,
  cancel,
  expired = false,
  retry,
}: {
  target: PluginTarget;
  draft: PluginDraft;
  review: Review;
  disabled: boolean;
  commit: (copy: boolean) => void;
  cancel: () => void;
  expired?: boolean;
  retry?: () => void;
}) {
  const t = useT();
  const deadline = review.upstream?.ticket.expiresAt;
  const [elapsed, setElapsed] = useState<number>();
  useEffect(() => {
    if (!deadline || !review.paths.length) return;
    const timer = setTimeout(() => setElapsed(deadline), Math.max(0, deadline - Date.now()));
    return () => clearTimeout(timer);
  }, [deadline, review.paths.length]);
  const needsReview = expired || !!(deadline && (elapsed === deadline || deadline <= Date.now()));
  const actions = useDeclaredAccess(target, draft, review, needsReview);
  const submit = (copy: boolean) => {
    if (deadline && deadline <= Date.now()) setElapsed(deadline);
    else commit(copy);
  };
  return (
    <>
      {review.paths.length ? (
        <>
          <strong dir="auto">{review.next.title}</strong>
          {review.upstream ? (
            <bdi className="plugin-caption" dir="ltr">
              {originLabel(review.upstream.origin)}
            </bdi>
          ) : null}
          <div className={review.overwritten.length ? "plugin-warning" : "plugin-caption"}>
            {t(review.overwritten.length ? "plugins.keepLocalNotice" : "plugins.replaceSourceNotice")}
          </div>
          <SourceDependencies from={review.base} to={review.next} />
          {actions === undefined ? (
            <span className="plugin-caption" role="status">
              {t("plugins.checkSource")}…
            </span>
          ) : actions?.length ? (
            <ActionChanges actions={actions} declared />
          ) : (
            <span className="plugin-caption">
              {t(actions ? "plugins.changes.sameDeclarations" : "plugins.changes.sourceHint")}
            </span>
          )}
          {review.paths.map((path) => (
            <FileChange key={path} path={path} review={review} />
          ))}
        </>
      ) : (
        <span role="status">{t("genui.kit.noChanges")}</span>
      )}
      <div className="plugin-line">
        {needsReview && review.paths.length ? (
          <>
            <span className="plugin-warning" role="status">
              {t("plugins.reviewExpired")}
            </span>
            {retry ? (
              <button type="button" className="btn sm primary" disabled={disabled} onClick={retry}>
                {t("plugins.reviewUpdate")}
              </button>
            ) : null}
          </>
        ) : review.paths.length && review.overwritten.length ? (
          <>
            <button
              className="btn sm primary"
              type="button"
              disabled={disabled || actions === undefined}
              onClick={() => submit(true)}
            >
              {t("plugins.updateCopy")}
            </button>
            <button
              className="btn sm"
              type="button"
              disabled={disabled || actions === undefined}
              onClick={() => submit(false)}
            >
              {t("plugins.reviewReplace")}
            </button>
          </>
        ) : review.paths.length ? (
          <button
            className="btn sm primary"
            type="button"
            disabled={disabled || actions === undefined}
            onClick={() => submit(false)}
          >
            {t("plugins.savePreview")}
          </button>
        ) : null}
        <button type="button" className="btn sm" disabled={disabled} onClick={cancel}>
          {t("common.cancel")}
        </button>
      </div>
    </>
  );
}
