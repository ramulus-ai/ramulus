import type { PluginActivity, PluginDraft } from "@ramulus/core";

export type DraftActionChoice = { revision: number; digest: string; actions: string[] };

function sameSelection(a: string[], b: string[]) {
  return a.length === b.length && a.every((id) => b.includes(id));
}

/** A human selection refers to exactly one successful preview. A subsequent
 * agent proposal cannot silently restore actions the operator turned off. */
export function draftActions(
  draft: PluginDraft,
  data: Pick<PluginActivity, "proposal" | "installation">,
  choice: DraftActionChoice | null,
  now = Date.now(),
) {
  const { previewRevision, previewDigest, previewAction, scriptActions } = draft;
  const { installation, proposal } = data;
  const current = choice && choice.revision === previewRevision && choice.digest === previewDigest ? choice : null;
  const here =
    installation?.installationId === draft.draftId && installation.workspaceId === draft.workspaceId
      ? installation
      : null;
  const available = scriptActions ?? (previewAction ? [previewAction] : []);
  const latest =
    proposal &&
    !here?.pinned &&
    proposal.draftId === draft.draftId &&
    proposal.workspaceId === draft.workspaceId &&
    proposal.expiresAt > now &&
    (!here || proposal.expectedGeneration === here.generation)
      ? proposal
      : null;
  const matches =
    latest &&
    latest.revision === previewRevision &&
    latest.digest === previewDigest &&
    latest.requestedActions.every((id) => available.includes(id));
  const selected =
    current?.actions ??
    (matches ? latest.requestedActions : here && scriptActions ? here.actions : previewAction ? [previewAction] : []);
  const actions = available.filter((id) => selected.includes(id));
  // An older revision has its own comparison preview. Hide its approval
  // when editing this version, even if the two happen to share action ids.
  const older = latest && previewRevision && latest.revision < previewRevision && !choice;
  const review = older || (matches && sameSelection(actions, latest.requestedActions)) ? latest : null;
  const installed =
    here?.status === "active" &&
    here.digest === previewDigest &&
    (!scriptActions || sameSelection(actions, here.actions));
  return { actions, installed, review };
}
