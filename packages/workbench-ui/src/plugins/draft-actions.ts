import type { PluginActivity, PluginDraft, PluginProposal } from "@ramulus/core";

export type DraftActionChoice = { revision: number; digest: string; actions: string[] };

/** Undo keeps the installation. Resume only the approved text action shown
 * in this card. A different selection or version needs the normal review. */
export function canResumeText(draft: PluginDraft, item: NonNullable<PluginActivity["installation"]>) {
  return (
    item.status === "disabled" &&
    item.entry === "script" &&
    item.origin === "private" &&
    !item.dataLocked &&
    !item.unavailable &&
    !item.view &&
    item.installationId === draft.draftId &&
    item.workspaceId === draft.workspaceId &&
    item.digest === draft.previewDigest &&
    draft.status === "ready" &&
    draft.revision === draft.previewRevision &&
    draft.textActions?.some((action) => action.actionId === draft.previewAction) === true &&
    draft.scriptActions?.length === 1 &&
    draft.scriptActions[0] === draft.previewAction &&
    draft.actionPermissions?.length === 1 &&
    draft.actionPermissions[0]?.id === draft.previewAction &&
    draft.actionPermissions[0]?.uses.length === 0 &&
    item.actions.length === 1 &&
    item.actions[0] === draft.previewAction
  );
}

/** The reviewed Install button is the confirmation for a new, permission-free
 * text action. Still require the Host proposal, prepare and activate steps. */
export function inlineInstall(draft: PluginDraft, proposal: PluginProposal) {
  return (
    proposal.workspaceId === draft.workspaceId &&
    proposal.draftId === draft.draftId &&
    proposal.revision === draft.revision &&
    proposal.revision === draft.previewRevision &&
    proposal.digest === draft.previewDigest &&
    proposal.expectedGeneration === 0 &&
    proposal.source === "sample" &&
    proposal.entry === "script" &&
    proposal.requestedActions.length === 1 &&
    proposal.requestedActions[0] === draft.previewAction &&
    proposal.capabilities?.length === 0 &&
    proposal.actionPermissions?.length === 1 &&
    proposal.actionPermissions[0]?.id === draft.previewAction &&
    proposal.actionPermissions[0]?.uses.length === 0 &&
    proposal.retainedBytes === undefined &&
    !proposal.stateChange &&
    !proposal.stateKeys &&
    !proposal.stateConflict &&
    !proposal.systemReview
  );
}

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
