import { type PluginDraft, type PluginEditReference, pluginSourceChanges, verifyPluginBundle } from "@ramulus/core";
import { type ComponentProps, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { hashSource } from "./community-files.ts";
import { type PluginTarget, sendPlugin, usePluginMutation } from "./connection.ts";
import { hasUnsavedSource } from "./draft-edits.ts";
import { PluginProblem } from "./PluginView.tsx";
import { FileChange } from "./SourceReview.tsx";
import { SourceDependencies } from "./VersionChanges.tsx";

type Props = {
  target: PluginTarget;
  original: PluginEditReference;
  draft: PluginDraft;
  offline: boolean;
  openOriginal: (id: string) => void;
};

/** The conversation edits an independent copy. Only an operator can compare
 * it with the saved base and conditionally replace the original sources. */
export function AgentChanges({ target, original, draft, offline, openOriginal }: Props) {
  const t = useT();
  const locale = useLocale();
  const { api, workspaceId, sourceHost, session } = target;
  const { busy, perform, failure } = usePluginMutation();
  const [review, setReview] = useState<ComponentProps<typeof FileChange>["review"] & { revision: number }>();
  const [saved, setSaved] = useState(false);
  const matching =
    sourceHost?.hostId === original.hostId &&
    sourceHost?.dataEpoch === original.dataEpoch &&
    workspaceId === original.workspaceId;
  if (!target.operator || !matching || !draft.sourceDigest) return null;
  const disabled = busy || offline || !target.online;
  const compare = () =>
    void perform(async () => {
      setReview(undefined);
      if (hasUnsavedSource(target, original.draftId)) throw Error("draft_conflict");
      const [head, next] = await Promise.all([
        api.editingBase(workspaceId, original.draftId, session),
        api.exportSource(workspaceId, draft.draftId, draft.revision, session),
      ]);
      await verifyPluginBundle(next, hashSource);
      session.throwIfAborted();
      if (next.sourceDigest !== draft.sourceDigest) throw Error("digest_mismatch");
      if (
        head.hostId !== original.hostId ||
        head.dataEpoch !== original.dataEpoch ||
        head.draftId !== original.draftId ||
        head.workspaceId !== workspaceId
      )
        throw Error("scope_changed");
      if (head.sourceDigest === next.sourceDigest) return setSaved(true);
      const base = await api.exportSource(workspaceId, original.draftId, head.revision, session);
      await verifyPluginBundle(base, hashSource);
      session.throwIfAborted();
      if (base.sourceDigest !== head.sourceDigest) throw Error("draft_conflict");
      const delta = pluginSourceChanges(base.files, next.files);
      setReview({
        revision: head.revision,
        base,
        next,
        paths: [...delta.deletes, ...delta.files.map((f) => f.path)].sort(),
        overwritten: [],
      });
    });
  const save = () =>
    void perform(async () => {
      if (!review || hasUnsavedSource(target, original.draftId)) throw Error("draft_conflict");
      session.throwIfAborted();
      if (
        review.revision !== original.revision ||
        review.next.sourceDigest !== draft.sourceDigest ||
        review.base.sourceDigest !== original.sourceDigest
      )
        throw Error("draft_conflict");
      const result = await sendPlugin(target, "plugin.draft.applyCopy", {
        workspaceId,
        original,
        draftId: draft.draftId,
        revision: draft.revision,
        sourceDigest: review.next.sourceDigest,
      });
      if (
        result.draftId !== original.draftId ||
        result.revision !== String(original.revision + 1) ||
        result.sourceDigest !== draft.sourceDigest
      )
        throw Error("outcome_unknown");
      setReview(undefined);
      setSaved(true);
    });
  const saveSeparate = () =>
    void perform(async () => {
      const result = await sendPlugin(target, "plugin.draft.fork", {
        workspaceId,
        draftId: draft.draftId,
        revision: draft.revision,
        title: `${t("plugins.agentCopy")} · ${draft.title}`.slice(0, 128).replace(/[\uD800-\uDBFF]$/, ""),
      });
      if (!result.draftId || result.revision !== "1" || result.sourceDigest !== draft.sourceDigest)
        throw Error("outcome_unknown");
      openOriginal(result.draftId);
    });
  const previewed =
    (draft.status === "ready" || draft.status === "proposed") && draft.previewRevision === draft.revision;
  const conflict =
    failure === "draft_conflict" ||
    failure === "not_found" ||
    (!failure &&
      review &&
      (review.revision !== original.revision || review.base.sourceDigest !== original.sourceDigest));
  return (
    <div className="plugin-stack plugin-entry">
      {previewed && review ? (
        <>
          <strong>
            {t("plugins.originalDraft")} · {t("plugins.revision", { n: review.revision.toLocaleString(locale) })}
          </strong>
          <SourceDependencies from={review.base} to={review.next} />
          {review.paths.map((path) => (
            <FileChange path={path} review={review} key={path} />
          ))}
        </>
      ) : null}
      {busy ? <span role="status">{t("common.loading")}</span> : null}
      {saved ? (
        <span role="status">{t("plugins.agentApplied")}</span>
      ) : conflict ? (
        <span role="status" className="plugin-warning">
          {t("plugins.agentConflict")}
        </span>
      ) : failure ? (
        <PluginProblem reason={failure} refresh={compare} />
      ) : null}
      <div className="plugin-line">
        {conflict ? (
          <button type="button" className="btn sm primary" disabled={disabled} onClick={saveSeparate}>
            {t("plugins.updateCopy")}
          </button>
        ) : null}
        {previewed && draft.sourceDigest !== original.sourceDigest && !saved && !conflict && !failure ? (
          !review ? (
            <button type="button" className="btn sm primary" disabled={disabled} onClick={compare}>
              {t("plugins.reviewAgent")}
            </button>
          ) : (
            <button type="button" className="btn sm primary" disabled={disabled} onClick={save}>
              {t("plugins.applyAgent")}
            </button>
          )
        ) : null}
        <button type="button" className="btn sm" disabled={disabled} onClick={() => openOriginal(original.draftId)}>
          {t("plugins.openSourceDraft")}
        </button>
      </div>
    </div>
  );
}
