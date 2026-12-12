import { describe, expect, it } from "vitest";
import {
  Assignment,
  CapabilityRoutingRecommendResponse,
  CapabilityRoutingSettings,
  CapabilitySlotBinding,
  DEFAULT_LIBRARY_SETTINGS,
  GraphNodeSummary,
  Item,
  LibraryProfile,
  LibrarySettings,
  LibrarySkill,
  LibrarySuite,
  ProfilePackage,
  RoleArchetype,
  Routes,
  RoutingSource,
  SuiteCategory,
  SuitePackage,
  SuitePreview,
  SuiteStarter,
} from "./index.ts";

const DIGEST = `sha256:${"a".repeat(64)}`;

describe("skills-meta and package extensions", () => {
  it("validates RoleArchetype, SuiteCategory, and SuiteStarter contracts", () => {
    expect(RoleArchetype.options).toEqual(["planner", "scout", "builder", "critic", "chronicler"]);
    expect(SuiteCategory.options).toEqual(["delivery", "quality", "knowledge", "multi-host"]);

    const starter = SuiteStarter.parse({
      label: "  Triage failing test  ",
      prompt: "  Investigate why auth middleware rejects valid bearer tokens.  ",
    });
    expect(starter).toEqual({
      label: "Triage failing test",
      prompt: "Investigate why auth middleware rejects valid bearer tokens.",
    });

    expect(() => SuiteStarter.parse({ label: " ", prompt: "valid" })).toThrow();
    expect(() => SuiteStarter.parse({ label: "ok", prompt: "a".repeat(401) })).toThrow();
  });

  it("extends ProfilePackage and SuitePackage with routing metadata and delivery default", () => {
    const profile = ProfilePackage.parse({
      kind: "profile",
      name: "regression-verifier",
      source: "suite",
      version: "1.0.0",
      digest: DIGEST,
      description: "Verifies fixes heterogeneously",
      entryMarkdown: "# Verifier",
      archetype: "critic",
      executor: null,
      preferHeterogeneousFrom: ["surgeon"],
      requiredHostTags: ["  computer:ready  "],
    });
    expect(profile.archetype).toBe("critic");
    expect(profile.executor).toBeNull();
    expect(profile.preferHeterogeneousFrom).toEqual(["surgeon"]);
    expect(profile.requiredHostTags).toEqual(["computer:ready"]);

    const defaultSuite = SuitePackage.parse({
      kind: "suite",
      name: "coding",
      source: "builtin",
      version: "1.0.0",
      digest: DIGEST,
      description: "Standard coding suite",
      entryMarkdown: "# Coding",
      orchestration: {
        schemaVersion: 1,
        mode: "worktree-fanout",
        entryProfile: "regression-verifier",
      },
      profiles: [profile],
    });
    expect(defaultSuite.category).toBe("delivery");

    const qualitySuite = SuitePackage.parse({
      kind: "suite",
      name: "ui-craft-loop",
      source: "builtin",
      version: "1.0.0",
      digest: DIGEST,
      description: "Visual UI loop",
      category: "quality",
      whenToUse: "  Use for UI layout polish and visual QA.  ",
      starters: [{ label: "Audit responsive layout", prompt: "Inspect desktop and mobile screenshots." }],
      entryMarkdown: "# UI Craft Loop",
      orchestration: {
        schemaVersion: 1,
        mode: "hub-spoke",
        entryProfile: "regression-verifier",
      },
      profiles: [profile],
    });
    expect(qualitySuite.category).toBe("quality");
    expect(qualitySuite.whenToUse).toBe("Use for UI layout polish and visual QA.");
    expect(qualitySuite.starters).toHaveLength(1);
    expect(() =>
      SuitePackage.parse({
        ...qualitySuite,
        starters: Array.from({ length: 5 }, (_, i) => ({ label: `S${i}`, prompt: `Prompt ${i}` })),
      }),
    ).toThrow();
  });

  it("extends LibraryProfile and LibrarySuite while keeping LibrarySuite.category optional for persisted entries", () => {
    const libProfile = LibraryProfile.parse({
      kind: "profile",
      name: "qa-verifier",
      description: "Checks rendered UI and flows",
      text: "# QA Verifier",
      archetype: "critic",
      executor: "claude",
      preferHeterogeneousFrom: ["ui-builder"],
      requiredHostTags: ["computer:ready"],
    });
    expect(libProfile.archetype).toBe("critic");
    expect(libProfile.executor).toBe("claude");
    expect(libProfile.preferHeterogeneousFrom).toEqual(["ui-builder"]);
    expect(libProfile.requiredHostTags).toEqual(["computer:ready"]);

    const legacyLibSuite = LibrarySuite.parse({
      kind: "suite",
      name: "custom-suite",
      description: "Legacy suite without category",
      text: "# Custom Suite",
      orchestration: {
        schemaVersion: 1,
        mode: "hub-spoke",
        entryProfile: "qa-verifier",
      },
      profiles: [libProfile],
    });
    expect(legacyLibSuite.category).toBeUndefined();

    const modernLibSuite = LibrarySuite.parse({
      ...legacyLibSuite,
      category: "multi-host",
      whenToUse: "Cross-host offloading",
      starters: [{ label: "Run remote tests", prompt: "Execute tests on peer host." }],
    });
    expect(modernLibSuite.category).toBe("multi-host");
    expect(modernLibSuite.whenToUse).toBe("Cross-host offloading");
    expect(modernLibSuite.starters).toHaveLength(1);

    const legacyLibSkill = LibrarySkill.parse({
      kind: "skill",
      name: "legacy-skill",
      description: "Legacy skill without domain",
      text: "# Legacy Skill",
    });
    expect(legacyLibSkill.domain).toBeUndefined();

    const modernLibSkill = LibrarySkill.parse({
      kind: "skill",
      name: "ramulus-worktree",
      description: "Worktree skill",
      text: "# Worktree Skill",
      domain: "worktree",
    });
    expect(modernLibSkill.domain).toBe("worktree");
  });
});

describe("capability routing contracts and LibrarySettings compatibility", () => {
  it("defaults CapabilitySlotBinding to executor: null, model: null, effort: null, fallback: 'inherit'", () => {
    expect(CapabilitySlotBinding.parse({})).toEqual({
      executor: null,
      model: null,
      effort: null,
      fallback: "inherit",
    });

    expect(CapabilitySlotBinding.parse({ executor: "codex" })).toEqual({
      executor: "codex",
      model: null,
      effort: null,
      fallback: "inherit",
    });
  });

  it("supports partial-slot z.partialRecord parsing on CapabilityRoutingSettings", () => {
    const parsed = CapabilityRoutingSettings.parse({
      slots: {
        scout: { executor: "gemini" },
        critic: { executor: "claude", fallback: "any-ready" },
      },
      suiteOverrides: {
        coding: {
          reviewer: { executor: "codex", model: "gpt-5", effort: "high" },
        },
      },
    });

    expect(parsed.enabled).toBe(true);
    expect(parsed.preferHeterogeneousReview).toBe(true);
    expect(parsed.slots.scout).toEqual({
      executor: "gemini",
      model: null,
      effort: null,
      fallback: "inherit",
    });
    expect(parsed.slots.critic).toEqual({
      executor: "claude",
      model: null,
      effort: null,
      fallback: "any-ready",
    });
    expect(parsed.slots.builder).toBeUndefined();
    expect(parsed.suiteOverrides.coding?.reviewer).toEqual({
      executor: "codex",
      model: "gpt-5",
      effort: "high",
      fallback: "inherit",
    });
  });

  it("parses legacy LibrarySettings JSON lacking capabilityRouting cleanly", () => {
    const legacyJson = {
      activeInstructionSetId: "default",
      instructionSets: [{ id: "default", name: "Default" }],
      mcpRouter: { enabled: false, onDemandOver: 10, allTools: false, codeMode: true, note: "" },
      skillRouter: { enabled: false, generateSlashStubs: true },
      nativeSync: {
        enabled: false,
        skillDelivery: "link",
        sharedAgentsSkillsDir: false,
        includeBuiltinSkills: false,
        executors: {},
      },
    };
    const res = LibrarySettings.safeParse(legacyJson);
    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.data.capabilityRouting).toEqual(DEFAULT_LIBRARY_SETTINGS.capabilityRouting);
      expect(res.data.capabilityRouting).toEqual({
        enabled: true,
        preferHeterogeneousReview: true,
        slots: {},
        suiteOverrides: {},
      });
    }
  });

  it("validates SuitePreview, CapabilityRoutingRecommendResponse, orchestration/item extensions, and Routes", () => {
    expect(RoutingSource.options).toEqual([
      "explicit",
      "suite-override",
      "profile",
      "capability-slot",
      "heterogeneous-review",
      "inherited",
      "degraded-fallback",
    ]);

    const preview = SuitePreview.parse({
      suite: "coding",
      category: "delivery",
      mode: "worktree-fanout",
      entryProfile: "coordinator",
      workspaceId: "ws_1",
      parentExecutor: "claude",
      readyExecutorCount: 2,
      roles: [
        {
          role: "coordinator",
          description: "Leads the work",
          access: "workspace",
          archetype: "planner",
          isEntry: true,
          resolvedExecutor: "claude",
          resolvedModel: null,
          resolvedEffort: null,
          routingSource: "inherited",
          routingReason: "Inherited from parent (claude)",
          heterogeneousWith: null,
          degradedReason: null,
          ready: true,
        },
        {
          role: "reviewer",
          description: "Reviews changes",
          access: "read-only",
          archetype: "critic",
          isEntry: false,
          resolvedExecutor: "codex",
          resolvedModel: null,
          resolvedEffort: null,
          routingSource: "heterogeneous-review",
          routingReason: "Heterogeneous review avoiding worker (claude)",
          heterogeneousWith: "worker",
          degradedReason: null,
          ready: true,
          requiredHostTags: ["git"],
        },
      ],
    });
    expect(preview.roles[0]?.requiredHostTags).toEqual([]);
    expect(preview.roles[1]?.heterogeneousWith).toBe("worker");

    const rec = CapabilityRoutingRecommendResponse.parse({
      readyExecutors: ["codex", "claude"],
      recommended: {
        enabled: true,
        preferHeterogeneousReview: true,
        slots: {
          builder: { executor: "codex" },
          critic: { executor: "claude" },
        },
        suiteOverrides: {},
      },
      rationale: {
        builder: "Codex ready for implementation",
        critic: "Claude differs from builder",
      },
    });
    expect(rec.recommended.slots.builder?.model).toBeNull();
    expect(rec.recommended.slots.critic?.effort).toBeNull();
    expect(rec.rationale.planner).toBeUndefined();

    const assignment = Assignment.parse({
      id: "asgn_1",
      coordinationId: "cord_1",
      rootAgent: { hostId: "h_1", dataEpoch: "e_1", agentId: "a_root", workspaceId: "ws_1" },
      parentAssignmentId: null,
      fromAgent: { hostId: "h_1", dataEpoch: "e_1", agentId: "a_root", workspaceId: "ws_1" },
      toAgent: null,
      targetHostId: "h_1",
      targetWorkspaceId: "ws_1",
      scope: "same-workspace",
      depth: 1,
      title: "Review PR",
      profile: "reviewer",
      archetype: "critic",
      executor: "claude",
      model: null,
      effort: null,
      routingSource: "heterogeneous-review",
      routingReason: "Avoids worker",
      heterogeneousWith: "worker",
      degradedReason: null,
      context: { objective: "Review diff" },
      status: "queued",
      runId: null,
      latestReportId: null,
      dispatchCommandId: null,
      createdAt: 1,
      updatedAt: 1,
      completedAt: null,
    });
    expect(assignment.archetype).toBe("critic");
    expect(assignment.routingSource).toBe("heterogeneous-review");

    const node = GraphNodeSummary.parse({
      id: "asgn_1",
      kind: "assignment",
      assignmentId: "asgn_1",
      agentId: null,
      hostId: "h_1",
      hostName: "Local",
      workspaceId: "ws_1",
      workspaceName: "repo",
      branch: "main",
      title: "Review PR",
      profile: "reviewer",
      archetype: "critic",
      executor: "claude",
      routingSource: "capability-slot",
      routingReason: "Capability slot (critic)",
      heterogeneousWith: null,
      degradedReason: null,
      depth: 1,
      scope: "same-workspace",
      state: "queued",
      attention: null,
      gate: "auto",
      latestReportStatus: null,
      latestReportSummary: null,
      elapsedMs: null,
    });
    expect(node.routingSource).toBe("capability-slot");

    const delegationItem = Item.parse({
      id: "itm_1",
      agentId: "a_root",
      turnId: "turn_1",
      order: 0,
      createdAt: 1,
      kind: "delegation",
      assignmentId: "asgn_1",
      coordinationId: "cord_1",
      targetAgentId: null,
      targetWorkspaceId: "ws_1",
      targetHostId: "h_1",
      scope: "same-workspace",
      title: "Review PR",
      profile: "reviewer",
      archetype: "critic",
      executor: "claude",
      routingSource: "degraded-fallback",
      routingReason: "Fallback to claude",
      heterogeneousWith: null,
      degradedReason: "codex needs sign-in",
      status: "queued",
    });
    expect(delegationItem.kind).toBe("delegation");
    if (delegationItem.kind === "delegation") {
      expect(delegationItem.degradedReason).toBe("codex needs sign-in");
    }

    expect(Routes.suitePreview("my suite")).toBe("/api/suites/my%20suite/preview");
    expect(Routes.libraryRoutingRecommend).toBe("/api/library/routing/recommend");
  });
});
