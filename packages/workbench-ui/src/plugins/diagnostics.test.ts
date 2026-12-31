import type { PluginDetails } from "@ramulus/core";
import { expect, it } from "vitest";
import { diagnosticFile, runOutcome } from "./diagnostics.ts";

it("includes values only after opt-in and never exports identities, timestamps or rollback tokens", () => {
  const digest = "d".repeat(64);
  const data: PluginDetails = {
    seq: 1,
    installation: {
      installationId: "local",
      workspaceId: "personal",
      generation: 3,
      digest,
      origin: "private",
      title: "secret title",
      status: "active",
      actions: ["open"],
    },
    source: "state",
    agents: [{ name: "Agent name", id: "agent" }],
    storedBytes: 12,
    privateState: { counter: 12 },
    preservedState: { other: 25 },
    preferences: { tests: true },
    stateKeys: { counter: "total" },
    history: [
      {
        generation: 1,
        digest,
        source: "state",
        actions: ["open"],
        stateChange: { renamed: [{ from: "counter", to: "total" }], visible: [], hidden: [], review: "a".repeat(64) },
      },
    ],
    recent: [
      {
        generation: 3,
        digest,
        actionId: "open",
        runId: "run-secret",
        trace: { invocation: "b".repeat(24), sourceRevision: 2, firstResultMs: 158 },
        startedAt: 18440000,
        status: "outcome_unknown",
        mode: "read",
        effect: "model",
        outcome: "unknown",
      },
    ],
  };
  const run = data.recent![0]!;
  expect(runOutcome({ ...run, status: "succeeded" })).toBe("plans.status.unknown");
  expect(runOutcome({ ...run, status: "succeeded", outcome: "declined" })).toBe("plugins.declined");
  expect(runOutcome({ ...run, status: "succeeded", outcome: "failed" })).toBe("state.failed");
  expect(runOutcome({ ...run, outcome: "confirmed" })).toBe("plans.status.unknown");
  const redacted = diagnosticFile(data, false);
  const local = diagnosticFile(data, true);
  expect(redacted).not.toMatch(/counter|other|total|tests|preferences|State/);
  expect(JSON.parse(local)).toMatchObject({
    privateState: { counter: 12 },
    preservedState: { other: 25 },
    preferences: { tests: true },
  });
  for (const text of [local, redacted]) {
    expect(text).not.toMatch(/personal|secret|Agent name|18440000|review|aaaaaaaa/);
    expect(JSON.parse(text).recent).toMatchObject([
      {
        effect: "model",
        outcome: "unknown",
        trace: { invocation: "b".repeat(24), sourceRevision: 2, firstResultMs: 158 },
      },
    ]);
  }
  Object.assign(run.trace!, { lease: "private-lease" });
  expect(JSON.parse(diagnosticFile(data, false)).recent[0]).not.toHaveProperty("trace");
});
