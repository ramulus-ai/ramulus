import { type LibraryEntry, NativeSyncExecutorStatus, type NativeSyncProblem, NativeSyncStatus } from "@ramulus/core";
import { expect, it } from "vitest";
import {
  inheritsParentTarget,
  pluginSkillDeliveries,
  readsSharedSkill,
  targetDetails,
  unavailablePluginPin,
} from "./target-catalog.ts";

const skill: LibraryEntry = {
  id: "host~review",
  createdAt: 10,
  revision: 2,
  targets: [{ executor: "claude", workspaceId: null }],
  resource: { kind: "skill", name: "review", text: "Review", description: "Review" },
};
const target = (workspaceId: string | null, shared?: boolean) => ({
  installed: true,
  id: "codex",
  logo: "codex",
  name: "Codex",
  native: NativeSyncExecutorStatus.parse({
    executor: "codex",
    installed: true,
    enabled: true,
    readsSharedSkills: true,
    supportedKinds: ["skill"],
    paths: {},
    appliedCount: 1,
    lastSyncedAt: 15,
    appliedItems: [{ kind: "skill", entryId: "review", entryKey: "review", workspaceId, syncedAt: 15, shared }],
  }),
});
it("recognizes shared receipts only in their scope, separately from direct assignments", () => {
  expect(readsSharedSkill(skill, target(null, true), true)).toBe(true);
  expect(readsSharedSkill(skill, target(null, false), true)).toBe(false);
  expect(readsSharedSkill(skill, target(null), true)).toBe(true);
  expect(readsSharedSkill(skill, target(null), false)).toBe(false);
  expect(readsSharedSkill(skill, target("one", true), false, "host~one")).toBe(true);
  expect(readsSharedSkill(skill, target("one", true), true, "host~two")).toBe(false);
  expect(readsSharedSkill(skill, target("one", true), true)).toBe(false);
  expect(readsSharedSkill({ ...skill, createdAt: 16 }, target(null, true), true)).toBe(false);
});
it("uses the parent Agent's effective targets for a launch profile", () => {
  const profile = { installed: true, id: "@profile/claude/team", logo: "claude", name: "Claude · Team", profile: true };
  expect(inheritsParentTarget(skill, profile)).toBe(true);
  expect(
    inheritsParentTarget(
      { ...skill, targets: [...skill.targets, { executor: "claude", workspaceId: "one", mode: "disable" }] },
      profile,
      "one",
    ),
  ).toBe(false);
  expect(inheritsParentTarget(skill, { ...profile, profile: false })).toBe(false);
});

it("associates a file-level issue with all affected instruction targets only in their active workspace and set", () => {
  const entry: LibraryEntry = {
    ...skill,
    resource: { kind: "instruction", name: "Design", text: "Keep it simple", order: 1, setId: "team" },
    targets: [
      { workspaceId: "host~one", executor: "pi" },
      { workspaceId: "host~two", executor: "pi" },
    ],
  };
  const pi = { ...target("one"), id: "pi", logo: "pi", name: "Pi" };
  const file = "/project/AGENTS.override.md";
  const status = NativeSyncStatus.parse({
    enabled: true,
    lastSyncedAt: null,
    backups: [],
    backupsDir: "",
    executors: [pi.native],
    problems: [
      {
        id: "test-conflict",
        kind: "instruction",
        executor: "codex",
        affectedExecutors: ["codex", "pi"],
        instructionIssue: "shared_path",
        entryId: null,
        path: file,
        workspaceId: "one",
        name: "AGENTS.override.md",
        message: "A conflicting target",
        code: "unsupported_format",
        detectedAt: 16,
      },
    ],
  });
  const details = (workspace: string, setId: string) =>
    targetDetails((key) => key, pi, entry.resource, workspace, status, entry, setId);
  expect(details("host~one", "team")).toMatchObject({ problem: "library.protect.shared", path: file });
  expect(details("host~two", "team").problem).toBeUndefined();
  expect(details("host~one", "other").problem).toBeUndefined();
  for (const issue of status.problems) issue.affectedExecutors = ["codex"];
  expect(details("host~one", "team").problem).toBeUndefined();
});

it("resolves a workspace file from its exact instruction-set record and a Skill path from its own receipt", () => {
  const entry: LibraryEntry = {
    ...skill,
    resource: { kind: "instruction", name: "Design", text: "Keep it simple", order: 1, setId: "team" },
    targets: [{ workspaceId: "host~one", executor: "codex" }],
  };
  const agent = target("one");
  const file = "/project/AGENTS.override.md";
  const status = NativeSyncStatus.parse({
    enabled: true,
    lastSyncedAt: null,
    backups: [],
    backupsDir: "",
    executors: [agent.native],
    problems: [],
    instructionFiles: [
      { executor: "codex", workspaceId: "two", setId: "team", path: "wrong-scope" },
      { executor: "codex", workspaceId: "one", setId: "default", path: "wrong-set" },
      { executor: "pi", workspaceId: "one", setId: "team", path: "wrong-agent" },
      { executor: "codex", workspaceId: "one", setId: "team", path: file },
    ],
  });
  expect(targetDetails((k) => k, agent, entry.resource, "host~one", status, entry, "team").path).toBe(file);
  expect(targetDetails((k) => k, agent, entry.resource, "host~one", status, entry, "default").path).toBeUndefined();
  expect(
    targetDetails(
      (k) => k,
      agent,
      entry.resource,
      "host~one",
      { ...status, instructionFiles: undefined },
      entry,
      "team",
    ).path,
  ).toBeUndefined();
  const item = agent.native.appliedItems?.[0];
  if (!item) throw Error("Missing fixture receipt");
  item.path = "/project/.agents/skills/review";
  expect(
    targetDetails((k) => k, agent, skill.resource, "host~one", status, { ...skill, targets: entry.targets }).path,
  ).toBe(item.path);
});

it("only reports delivery for the requested plugin revision, including a target pin", () => {
  const agent = target(null);
  const entry = { ...skill, pluginBundle: "review-kit", targets: [{ executor: "codex", workspaceId: null }] };
  const applied = agent.native.appliedItems![0]!;
  const details = (item: LibraryEntry) => targetDetails((k) => k, agent, item.resource, null, null, item);
  expect(details(entry).hint).toContain("library.delivery.written");
  applied.revision = 1;
  expect(details(entry).hint).toContain("library.delivery.pending");
  expect(details(entry).hint).not.toContain("library.delivery.written");
  expect(details({ ...entry, targets: [{ executor: "codex", workspaceId: null, pinnedRevision: 1 }] }).hint).toContain(
    "library.delivery.written",
  );
  applied.waitingForTurn = true;
  expect(details(entry).hint).toContain("library.delivery.afterTurn");
  expect(details(entry).hint).not.toMatch(/pending|written/);
  delete applied.waitingForTurn;
  applied.revision = 2;
  expect(details(entry).hint).toContain("library.delivery.written");
});

it("explains conflicting plugin pins only to the affected workspace and executors", () => {
  const entry = { ...skill, pluginBundle: "review-kit", targets: [{ workspaceId: "host~one", executor: "codex" }] };
  const agent = target("one", true);
  const path = "/repo/.agents/skills/review";
  const status = NativeSyncStatus.parse({
    enabled: true,
    lastSyncedAt: 15,
    backupsDir: "",
    backups: [],
    executors: [agent.native],
    problems: [
      {
        id: "pin",
        name: "review",
        kind: "skill",
        entryId: "review",
        executor: "shared-agents",
        workspaceId: "one",
        path,
        pluginSkill: true,
        skillIssue: "shared_revision",
        affectedExecutors: ["codex", "opencode"],
        code: "unsupported_format",
        message: "Pin",
        detectedAt: 16,
      },
    ],
  });
  const details = (workspace: string) => targetDetails((k) => k, agent, entry.resource, workspace, status, entry);
  expect(details("host~one")).toMatchObject({ problem: "plugins.sharedRevisionHelp", path });
  expect(details("host~two").problem).toBeUndefined();
  delete status.problems[0]!.skillIssue;
  status.problems[0]!.unavailableRevision = 2;
  expect(details("host~one")).toMatchObject({ problem: "plugins.missingRevisionHelp", path });
  status.problems[0]!.affectedExecutors = ["opencode"];
  expect(details("host~one").problem).toBeUndefined();
});

it("unpins only a single known plugin target that can follow latest, using its current entry revision", () => {
  const pin = { workspaceId: "host~one", executor: "codex", pinnedRevision: 2 };
  const global = { workspaceId: null, executor: "codex" };
  const entry = { ...skill, revision: 4, pluginBundle: "review-kit", targets: [global, pin] };
  const active: NativeSyncProblem = {
    id: "pin",
    kind: "skill",
    name: "review",
    entryId: "review",
    workspaceId: "one",
    executor: "shared-agents",
    affectedExecutors: ["codex"],
    pluginSkill: true,
    unavailableRevision: 2,
    path: "/repo/.agents/skills/review",
    code: "io_error",
    message: "Pin",
    detectedAt: 16,
  };
  expect(unavailablePluginPin(active, [entry])).toEqual({
    entryId: "host~review",
    revision: 4,
    target: { workspaceId: "host~one", executor: "codex" },
    inherit: true,
  });
  expect(unavailablePluginPin(active, [{ ...entry, targets: [pin] }])).toEqual({
    entryId: "host~review",
    revision: 4,
    target: { workspaceId: "host~one", executor: "codex", pinnedRevision: 0 },
  });
  for (const other of [
    { ...active, affectedExecutors: ["codex", "opencode"] },
    { ...active, affectedExecutors: ["opencode"] },
    { ...active, workspaceId: "two" },
    { ...active, entryId: "another" },
    { ...active, unavailableRevision: 3 },
    { ...active, pluginSkill: undefined },
  ])
    expect(unavailablePluginPin(other, [entry])).toBeUndefined();
  for (const other of [
    { ...entry, disabled: true },
    { ...entry, offHere: true },
    { ...entry, targets: [global] },
    { ...entry, targets: [{ ...global, pinnedRevision: 1 }, pin] },
    { ...entry, targets: [{ ...pin, mode: "disable" as const }] },
  ])
    expect(unavailablePluginPin(active, [other])).toBeUndefined();
  const pinned = { ...entry, targets: [{ ...global, pinnedRevision: 2 }, pin] };
  expect(unavailablePluginPin({ ...active, workspaceId: undefined, executor: "codex" }, [pinned])).toEqual({
    entryId: "host~review",
    revision: 4,
    target: { ...global, pinnedRevision: 0 },
  });
  expect(unavailablePluginPin({ ...active, workspaceId: undefined }, [pinned])).toBeUndefined();
});

it("keeps native failures scoped to the owning Host while other executors advance", () => {
  const a = target(null).native;
  const entry = {
    ...skill,
    pluginBundle: "review-kit",
    targets: [
      { workspaceId: null, executor: "claude" },
      { workspaceId: null, executor: "codex" },
    ],
  };
  a.appliedItems![0]!.revision = 2;
  const status = NativeSyncStatus.parse({
    enabled: true,
    lastSyncedAt: 15,
    backupsDir: "",
    backups: [],
    executors: [a, { ...a, executor: "claude", appliedItems: [] }],
    problems: [
      {
        id: "skill:claude:review",
        executor: "claude",
        kind: "skill",
        entryId: "review",
        name: "review",
        path: "/home/.claude/skills/review",
        code: "user_modified",
        message: "Example",
        detectedAt: 15,
      },
    ],
  });
  const project = () => Object.fromEntries(pluginSkillDeliveries([entry], status, "host"));
  expect(project()).toEqual({ claude: "conflict", codex: "written" });
  expect(pluginSkillDeliveries([entry], status, "other").size).toBe(0);
  status.executors[0]!.skillRouterState = "routed";
  expect(project()).toEqual({ claude: "conflict", codex: "written" });
  const receipt = status.executors[0]!.appliedItems![0]!;
  delete receipt.revision;
  expect(project()).toEqual({ claude: "conflict" });
  receipt.revision = 2;
  status.problems = [];
  expect(project()).toEqual({ claude: "pending", codex: "written" });
  entry.revision = 3;
  expect(project()).toEqual({ claude: "pending", codex: "pending" });
  receipt.waitingForTurn = true;
  expect(project()).toEqual({ claude: "pending", codex: "waiting" });
  receipt.workspaceId = "project";
  expect(project()).toEqual({ claude: "pending" });
  const scoped = { ...entry, targets: [{ executor: "codex", workspaceId: "host~project" }] };
  expect(Object.fromEntries(pluginSkillDeliveries([scoped], status, "host"))).toEqual({ codex: "waiting" });
  status.enabled = false;
  expect(project()).toEqual({});
});
