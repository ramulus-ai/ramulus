import {
  type PluginDirectoryReview,
  type PluginDraft,
  type PluginSourceBundle,
  type PluginSourceOrigin,
  pluginSourceChanges,
  samePluginSource,
  verifyPluginBundle,
} from "@ramulus/core";
import { useState } from "react";
import { useT } from "../i18n.tsx";
import { Disclosure } from "../ui/Disclosure.tsx";
import { hashSource } from "./community-files.ts";
import { type PluginTarget, sendPlugin, usePluginMutation } from "./connection.ts";
import { reviewDirectory } from "./DirectoryPicker.tsx";
import { GithubPicker, type GithubReview } from "./GithubPicker.tsx";
import { PluginDiff } from "./PluginDiff.tsx";
import { reviewRegistry } from "./RegistryPicker.tsx";
import { SourcePicker } from "./SourcePicker.tsx";

type UpstreamReview = GithubReview | PluginDirectoryReview;
const originLabel = (origin: PluginSourceOrigin) =>
  origin.kind === "directory"
    ? [origin.name, origin.id].join(" · ")
    : [origin.repository, origin.path, origin.commit.slice(0, 12)].join(" · ");
type Review = {
  upstream?: UpstreamReview;
  ancestor?: PluginSourceBundle;
  base: PluginSourceBundle;
  next: PluginSourceBundle;
  paths: string[];
};

function FileChange({ path, review }: { path: string; review: Review }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const before = review.base.files.find((file) => file.path === path);
  const original = review.ancestor?.files.find((file) => file.path === path);
  const after = review.next.files.find((file) => file.path === path);
  return (
    <Disclosure
      mono
      summary={<bdi>{path}</bdi>}
      trailing={t(!before ? "plugins.reviewAdd" : !after ? "plugins.reviewRemove" : "plugins.fileModified")}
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

/** The parent owns saving so the editor cannot become dirty during commit.
 * Selecting a file only compares local bytes with an authorized export. */
export function PackageUpdate({
  target,
  draft,
  disabled,
  commit,
}: {
  target: PluginTarget;
  draft: PluginDraft;
  disabled: boolean;
  commit: (save: () => Promise<void>) => void;
}) {
  const t = useT();
  const { perform, busy, failure } = usePluginMutation();
  const [review, setReview] = useState<Review>();
  const { api, workspaceId, sourceHost, session } = target;
  const { draftId, revision, sourceDigest, sourceOrigin } = draft;
  if (!sourceHost || !sourceDigest || !target.operator) return null;
  const compare = (read: () => Promise<PluginSourceBundle>, upstream?: UpstreamReview) =>
    void perform(() => inspect(read, upstream));
  const inspect = async (read: () => Promise<PluginSourceBundle>, upstream?: UpstreamReview) => {
    if (disabled) return;
    setReview(undefined);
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
        previous.revision === revision
          ? base
          : await api.exportSource(workspaceId, draftId, previous.revision, session);
      await verifyPluginBundle(ancestor, hashSource);
      if (ancestor.sourceDigest !== previous.sourceDigest) throw Error("draft_conflict");
    }
    // A local edit alone must never count as a new upstream version.
    const delta =
      ancestor?.sourceDigest === next.sourceDigest
        ? { deletes: [], files: [] }
        : pluginSourceChanges(base.files, next.files);
    session.throwIfAborted();
    setReview({
      ...(upstream && ancestor ? { upstream, ancestor } : {}),
      base,
      next,
      paths: [...delta.deletes, ...delta.files.map((file) => file.path)].sort(),
    });
  };
  const save = async () => {
    if (!review || disabled || !review.paths.length || busy) throw Error("draft_conflict");
    session.throwIfAborted();
    const { next } = review;
    const ticket = review.upstream?.ticket ?? (await api.prepareSource(workspaceId, JSON.stringify(next), session));
    if (ticket.sourceDigest !== next.sourceDigest || ticket.files !== next.files.length || ticket.title !== next.title)
      throw Error("digest_mismatch");
    const result = await sendPlugin(target, "plugin.draft.import", {
      workspaceId,
      handle: ticket.handle,
      sourceDigest: ticket.sourceDigest,
      replace: { draftId, revision, sourceDigest, ...sourceHost },
    });
    if (
      result.draftId !== draftId ||
      result.revision !== String(revision + 1) ||
      result.sourceDigest !== next.sourceDigest
    )
      throw Error("outcome_unknown");
  };
  return (
    <div className="plugin-stack">
      {sourceOrigin ? (
        <>
          <div className="plugin-caption">
            <bdi dir="ltr">{originLabel(sourceOrigin)}</bdi>
          </div>
          {sourceOrigin.kind !== "author" ? (
            <button
              type="button"
              className="btn sm"
              disabled={disabled || busy}
              onClick={() =>
                void perform(async () => {
                  if (sourceOrigin.kind === "directory") {
                    const result = await reviewDirectory(target, sourceOrigin);
                    return inspect(async () => result.bundle, result);
                  }
                  const page = await api.registry(workspaceId, "refresh", session);
                  const entry = page.registry.entries.find((e) => e.id === sourceOrigin.path);
                  if (!entry || page.status === "offline" || page.status === "limited") throw Error("draft_conflict");
                  const review = await reviewRegistry(target, page, entry);
                  if (!review.origin) throw Error("draft_conflict");
                  return inspect(async () => review.bundle, { ...review, origin: review.origin, status: "ready" });
                })
              }
            >
              {t("plugins.reviewUpdate")}
            </button>
          ) : (
            <GithubPicker
              target={target}
              disabled={disabled || busy}
              ready={(review) => compare(async () => review.bundle, review)}
            />
          )}
        </>
      ) : null}
      <SourcePicker compare disabled={disabled || busy} choose={compare} />
      {busy ? <span role="status">{t("common.loading")}</span> : null}
      {failure ? (
        <span role="status" className="plugin-warning">
          {t(
            ["source_ref_invalid", "draft_conflict", "consent_expired", "scope_changed"].includes(failure)
              ? "plugins.reviewStale"
              : "plugins.importInvalid",
          )}
        </span>
      ) : null}
      {review ? (
        <>
          {review.paths.length ? (
            <>
              <strong dir="auto">{review.next.title}</strong>
              {review.upstream ? (
                <bdi className="plugin-caption" dir="ltr">
                  {originLabel(review.upstream.origin)}
                </bdi>
              ) : null}
              <div className="plugin-caption">{t("plugins.replaceSourceNotice")}</div>
              {review.paths.map((path) => (
                <FileChange key={path} path={path} review={review} />
              ))}
            </>
          ) : (
            <span role="status">{t("genui.kit.noChanges")}</span>
          )}
          <div className="plugin-line">
            {review.paths.length ? (
              <button className="btn sm primary" type="button" disabled={disabled || busy} onClick={() => commit(save)}>
                {t("plugins.savePreview")}
              </button>
            ) : null}
            <button type="button" className="btn sm" onClick={() => setReview(undefined)}>
              {t("common.cancel")}
            </button>
          </div>
        </>
      ) : null}
    </div>
  );
}
