import type { PluginDraft, PluginInstallation, PluginProposal } from "@ramulus/core";
import { expect, it } from "vitest";
import { canResumeText, draftActions, inlineInstall } from "./draft-actions.ts";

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

it("resumes only the exact disabled single text action after undo", () => {
  const ready = {
    ...draft,
    revision: 2,
    status: "ready" as const,
    textActions: [{ actionId: "open", maxBytes: 16384 }],
    scriptActions: ["open"],
    actionPermissions: [{ id: "open", uses: [] }],
  };
  const item = { ...installation, status: "disabled" as const, actions: ["open"] };
  expect(canResumeText(ready, item)).toBe(true);
  for (const patch of [
    { workspaceId: "elsewhere" },
    { installationId: "different" },
    { digest: "b".repeat(64) },
    { status: "quarantined" as const },
    { actions: ["open", "bump"] },
    { dataLocked: true as const },
    { unavailable: "isolation_unavailable" as const },
  ])
    expect(canResumeText(ready, { ...item, ...patch })).toBe(false);
  for (const patch of [
    { revision: 3 },
    { actionPermissions: undefined },
    { actionPermissions: [{ id: "open", uses: ["host.full" as const] }] },
    { scriptActions: ["open", "extra"] },
    { previewAction: "other" },
    { textActions: undefined },
    { textActions: [{ actionId: "bump", maxBytes: 16384 }] },
  ])
    expect(canResumeText({ ...ready, ...patch }, item)).toBe(false);
});

it("uses the reviewed Install button only for a fresh sample with explicit empty permissions", () => {
  const ready = { ...draft, revision: 2, status: "ready" as const };
  const item: PluginProposal = {
    ...proposal,
    source: "sample",
    requestedActions: ["open"],
    capabilities: [],
    actionPermissions: [{ id: "open", uses: [] }],
  };
  expect(inlineInstall(ready, item)).toBe(true);
  expect(inlineInstall(draft, item)).toBe(false);
  for (const change of [
    { actionPermissions: undefined },
    { capabilities: undefined },
    { actionPermissions: [{ id: "open", uses: ["host.full" as const] }] },
    { capabilities: ["workspace.changes.read" as const] },
    { expectedGeneration: 1 },
    { requestedActions: ["open", "bump"] },
    { retainedBytes: 0 },
    { digest: "b".repeat(64) },
    { workspaceId: "other" },
    { revision: 1 },
    { stateConflict: true as const },
  ])
    expect(inlineInstall(ready, { ...item, ...change })).toBe(false);
});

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
