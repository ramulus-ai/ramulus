import { describe, expect, it } from "vitest";
import {
  buildSpecContextBundle,
  buildSpecRevisionPrompt,
  buildSpecScaffold,
  buildUpgradeScaffold,
  canTransitionSpecStatus,
  discoverSpecEntries,
  mergeDeltaIntoMainSpec,
  validateSpecChange,
} from "./index.ts";

describe("@ramulus/spec", () => {
  it("discovers generic Markdown files alongside structured changes/specs/archive layouts", () => {
    const res = discoverSpecEntries([
      {
        relPath: "rfc-cache.md",
        content: "# Cache RFC\n\n- [ ] [#T1] Add cache\n",
        sizeBytes: 38,
        digest: "d1",
      },
      {
        relPath: "changes/add-auth/spec.md",
        content: "---\ntitle: Add Auth\nstatus: review\n---\n# Add Auth\n- [x] [#T1] Design\n",
        sizeBytes: 70,
        digest: "d2",
      },
      {
        relPath: "specs/auth/spec.md",
        content: "# Auth\n\n### Login\nMust verify token.\n",
        sizeBytes: 42,
        digest: "d3",
      },
      {
        relPath: "archive/2026-old/proposal.md",
        content: "# Old Change\n",
        sizeBytes: 13,
        digest: "d4",
      },
    ]);

    expect(res.layoutHint).toBe("structured");
    expect(res.entries).toHaveLength(4);
    expect(res.entries.find((e) => e.relPath === "rfc-cache.md")?.mode).toBe("generic");
    expect(res.entries.find((e) => e.slug === "add-auth")).toMatchObject({
      mode: "quick",
      segment: "changes",
      taskTotal: 1,
      taskDone: 1,
      frontmatterStatus: "review",
    });
    expect(res.entries.find((e) => e.segment === "specs")?.slug).toBe("auth");
    expect(res.entries.find((e) => e.segment === "archive")?.slug).toBe("2026-old");
  });

  it("scaffolds quick and structured changes and upgrades progressively without overwriting", () => {
    const quick = buildSpecScaffold({ title: "Fast Search", mode: "quick", summary: "FTS5 search" });
    expect(quick.files).toHaveLength(1);
    expect(quick.primaryFile).toBe("changes/fast-search/spec.md");

    const upgrade = buildUpgradeScaffold({
      title: "Fast Search",
      slug: quick.slug,
      currentRelPath: quick.relPath,
      existingRelPaths: new Set([quick.primaryFile, "changes/fast-search/design.md"]),
    });
    expect(upgrade.files.map((f) => f.relPath)).not.toContain("changes/fast-search/design.md");
    expect(upgrade.files.some((f) => f.relPath.endsWith("tasks.md"))).toBe(true);
    expect(canTransitionSpecStatus("draft", "approved")).toBe(true);
    expect(canTransitionSpecStatus("archived", "implementing")).toBe(false);
  });

  it("merges delta specs idempotently into main specs with clean unified diff", () => {
    const main = "# Auth\n\n## Requirements\n\n### Token Expiry\n\nExpire in 1h.\n\n### Legacy Flow\n\nOld flow.\n";
    const delta = [
      "# Delta",
      "## ADDED Requirements",
      "### Refresh Rotation",
      "Rotate refresh token on every use.",
      "## MODIFIED Requirements",
      "### Token Expiry",
      "Expire in 15m.",
      "## REMOVED Requirements",
      "### Legacy Flow",
    ].join("\n");

    const first = mergeDeltaIntoMainSpec({
      targetMainPath: "specs/auth/spec.md",
      domainName: "Auth",
      mainMarkdown: main,
      deltaMarkdown: delta,
    });
    expect(first.mergedMarkdown).toContain("### Refresh Rotation");
    expect(first.mergedMarkdown).toContain("Expire in 15m.");
    expect(first.mergedMarkdown).not.toContain("### Legacy Flow");
    expect(first.diff.status).toBe("modified");

    // Idempotency invariant: applying same delta again leaves merged output unchanged.
    const second = mergeDeltaIntoMainSpec({
      targetMainPath: "specs/auth/spec.md",
      domainName: "Auth",
      mainMarkdown: first.mergedMarkdown,
      deltaMarkdown: delta,
    });
    expect(second.mergedMarkdown).toBe(first.mergedMarkdown);
    expect(second.diff.status).toBe("unchanged");
  });

  it("produces soft lint warnings, reference-first ContextBundle, and revision prompt", () => {
    const change = {
      id: "chg_1",
      sourceId: "src_1",
      slug: "add-auth",
      mode: "quick" as const,
      status: "draft" as const,
      segment: "changes" as const,
      title: "Add Auth",
      relPath: "changes/add-auth",
      primaryFile: "changes/add-auth/spec.md",
      linkedWorkspaceId: null,
      linkedAgentIds: [],
      coordinationId: null,
      taskTotal: 1,
      taskDone: 0,
      openCommentCount: 1,
      files: [],
      archivedAt: null,
      archiveSummary: null,
      updatedAt: 1,
    };
    const content = [
      "# Add Auth",
      "## Objective",
      "Build token rotation with verified anchors and clean audit logs.",
      "## Acceptance Criteria",
      "- Rotation gate verifies all sessions",
      "## Tasks",
      "- [ ] [#T1] Build rotation gate",
      "Broken link [missing](./nope.md)",
    ].join("\n");

    const report = validateSpecChange({
      change,
      files: [{ relPath: change.primaryFile, content }],
      allSourcePaths: new Set([change.primaryFile]),
      openComments: 1,
      hasActiveAgents: false,
    });
    expect(report.issues.some((i) => i.code === "broken_doc_link")).toBe(true);
    expect(report.suggestedStatus).toBe("review");

    const bundle = buildSpecContextBundle({
      change,
      files: [{ relPath: change.primaryFile, content }],
    });
    expect(bundle.refs.some((r) => r.kind === "spec")).toBe(true);
    expect(bundle.acceptanceCriteria.length).toBeGreaterThan(0);

    const prompt = buildSpecRevisionPrompt({
      change,
      relPath: change.primaryFile,
      threads: [
        {
          id: "th_1",
          sourceId: "src_1",
          relPath: change.primaryFile,
          changeId: "chg_1",
          status: "open",
          kind: "change_request",
          anchor: { lineStart: 3, lineEnd: 3, quote: "token rotation", prefix: "", suffix: "" },
          messages: [
            {
              id: "m1",
              authorKind: "human",
              authorId: "op",
              authorLabel: "You",
              body: "Mention Git Drift",
              createdAt: 1,
            },
          ],
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    });
    expect(prompt).toContain("PLANNING BOUNDARY");
    expect(prompt).toContain("th_1");
  });
});
