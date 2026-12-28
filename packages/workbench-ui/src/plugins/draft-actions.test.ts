import type { PluginDraft, PluginInstallation, PluginProposal } from "@ramulus/core";
import { expect, it } from "vitest";
import { draftActions } from "./draft-actions.ts";

const scope = { workspaceId: "w-1", draftId: "pd-1" };
const digest = "a".repeat(64);
const draft: PluginDraft = {
  ...scope,
  revision: 3,
  status: "failed",
  title: "Count",
  files: [],
  previewRevision: 2,
  previewDigest: digest,
  previewAction: "open",
  scriptActions: ["open", "bump"],
};
const proposal: PluginProposal = {
  ...scope,
  revision: 2,
  digest,
  requestedActions: ["open", "bump"],
  proposalId: "pp-1",
  entry: "script",
  source: "state",
  expiresAt: 100,
  expectedGeneration: 0,
};
const installation: PluginInstallation = {
  installationId: scope.draftId,
  workspaceId: scope.workspaceId,
  origin: "private",
  entry: "script",
  title: "Count",
  digest,
  generation: 1,
  status: "active",
  actions: ["bump"],
};
const choice = { revision: 2, digest, actions: ["open"] };
const empty = { installation: null, proposal: null };

it("offers only the successful sample action until a scoped proposal exists", () => {
  expect(draftActions(draft, empty, null, 1)).toEqual({ actions: ["open"], installed: false, review: null });
  expect(draftActions(draft, { ...empty, proposal }, null, 1)).toMatchObject({
    actions: ["open", "bump"],
    review: proposal,
  });
  for (const stale of [
    { draftId: "different" },
    { workspaceId: "elsewhere" },
    { digest: "b".repeat(64) },
    { expiresAt: 1 },
    { revision: 3 },
    { requestedActions: ["other"] },
  ]) {
    expect(draftActions(draft, { ...empty, proposal: { ...proposal, ...stale } }, null, 1)).toMatchObject({
      actions: ["open"],
      review: null,
    });
  }
});

it("keeps the operator's narrower scope through updates and never accepts an empty selection", () => {
  const data = { ...empty, proposal };
  expect(draftActions(draft, data, choice, 1)).toMatchObject({ actions: ["open"], review: null });
  expect(draftActions(draft, data, { ...choice, actions: [] }, 1)).toMatchObject({ actions: [], review: null });
  const next = { ...proposal, proposalId: "pp-new", requestedActions: ["open"] };
  expect(draftActions(draft, { ...data, proposal: next }, choice, 1).review).toEqual(next);
  expect(draftActions(draft, data, { ...choice, digest: "b".repeat(64) }, 1).actions).toEqual(["open", "bump"]);
});

it("keeps an earlier proposal separate until the operator selects a new action", () => {
  const prior = { ...proposal, revision: 1, digest: "b".repeat(64) };
  const data = { ...empty, proposal: prior };
  expect(draftActions(draft, data, null, 1)).toMatchObject({ actions: ["open"], review: prior });
  expect(draftActions(draft, data, choice, 1).review).toBeNull();
  // The next successful checkpoint must not restore the old, wider proposal.
  const earlierChoice = { revision: prior.revision, digest: prior.digest, actions: ["bump"] };
  expect(draftActions(draft, data, earlierChoice, 1).review).toBeNull();
});

it("keeps installed choices across revisions, requiring a fresh decision for replacements", () => {
  const data = { installation, proposal };
  expect(draftActions(draft, data, null, 1)).toEqual({ actions: ["bump"], installed: true, review: null });
  expect(draftActions(draft, data, choice, 1)).toMatchObject({ actions: ["open"], installed: false, review: null });
  const revised = { ...draft, previewDigest: "c".repeat(64) };
  expect(draftActions(revised, data, choice, 1)).toMatchObject({ actions: ["bump"], installed: false });
  expect(draftActions({ ...revised, scriptActions: ["open"] }, data, null, 1).actions).toEqual([]);
  const pinned = { installation: { ...installation, pinned: true }, proposal: { ...proposal, expectedGeneration: 1 } };
  expect(draftActions(draft, pinned, null, 1)).toEqual({ actions: ["bump"], installed: true, review: null });
});

it("keeps recipe review available without script metadata", () => {
  const recipe = { ...draft };
  delete recipe.scriptActions;
  const p = { ...proposal, requestedActions: ["open"] };
  delete p.entry;
  expect(draftActions(recipe, { ...empty, proposal: p }, null, 1)).toMatchObject({ actions: ["open"], review: p });
});
