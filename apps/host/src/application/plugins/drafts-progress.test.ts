import { PluginDraft, type PluginDraft as PluginDraftType } from "@ramulus/core";
import { describe, expect, it } from "vitest";
import { withDraftProgress } from "./drafts.ts";

const draft = (status: PluginDraftType["status"]): PluginDraftType => ({
  draftId: "draft-progress",
  workspaceId: "workspace-progress",
  title: "Progress",
  revision: 1,
  status,
  files: [],
});

describe("draft build progress", () => {
  it("keeps a monotonic ordinal across checking, building and sampling", () => {
    const checking = withDraftProgress(draft("checking"), undefined, "sources");
    const building = withDraftProgress(draft("building"), checking, "types");
    const sampling = withDraftProgress(draft("sampling"), building, "sample");

    expect(checking.progress).toEqual({ phase: "checking", detail: "sources", completed: 1, total: 3, ordinal: 1 });
    expect(building.progress).toEqual({ phase: "building", detail: "types", completed: 2, total: 3, ordinal: 2 });
    expect(sampling.progress).toEqual({ phase: "sampling", detail: "sample", completed: 3, total: 3, ordinal: 3 });
  });

  it("does not advance the ordinal when a phase is persisted again", () => {
    const building = withDraftProgress(draft("building"), withDraftProgress(draft("checking")), "types");
    const repeated = withDraftProgress(draft("building"), building);

    expect(repeated.progress).toEqual({ phase: "building", detail: "types", completed: 2, total: 3, ordinal: 2 });
  });

  it("persists only bounded detail keys while a phase is repeated", () => {
    const building = withDraftProgress(draft("building"), undefined, "finalizing");
    const repeated = withDraftProgress(draft("building"), building);
    expect(repeated.progress?.detail).toBe("finalizing");
    expect(() => PluginDraft.parse(repeated)).not.toThrow();
  });

  it("removes progress after the build leaves an active phase", () => {
    const building = withDraftProgress(draft("building"));
    expect(withDraftProgress({ ...draft("ready"), progress: building.progress }, building)).not.toHaveProperty(
      "progress",
    );
  });
});
