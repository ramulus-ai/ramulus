import type { PluginDraft, PluginRun } from "@ramulus/core";
import { expect, it } from "vitest";
import { sampleLifetime, sampleRow, sampleSnapshot, textSample } from "./sample-snapshot.ts";

it("matches only the exact bundled text input and known results", () => {
  const input = "Atlas\nMaple\nAtlas\natlas\nCedar";
  for (const result of [input, "Atlas\nMaple\natlas\nCedar", "Atlas\nMaple\nCedar"]) {
    expect(textSample(input, result)).toEqual({ input, result });
    expect(textSample(`${input} private`, result)).toBeUndefined();
    expect(textSample(input, `${result} private`)).toBeUndefined();
  }
  expect(textSample(input, undefined)).toBeUndefined();
});

const draft: PluginDraft = {
  draftId: "draft",
  workspaceId: "workspace",
  revision: 4,
  status: "failed",
  title: "My draft",
  files: [],
  previewRevision: 3,
  previewAction: "open",
  runId: "sample",
};
const run: PluginRun = {
  workspaceId: "workspace",
  installationId: "draft",
  generation: 3,
  actionId: "open",
  mode: "sample",
  runId: "sample",
  status: "succeeded",
  result: { secret: "not public" },
  sampleInput: { query: "not public" },
  frame: {
    protocol: 1,
    generation: 3,
    revision: 2,
    instance: "sample",
    root: {
      kind: "panel",
      title: "not public",
      key: "root",
      children: [
        { kind: "input", event: "callback", key: "f", label: "not public", value: "not public" },
        { kind: "text", key: "t", text: "not public" },
        { kind: "meter", key: "x", label: "private.ts", value: 3 },
        { kind: "meter", key: "z", label: "ui/Panel.tsx", value: 57 },
        {
          kind: "list",
          key: "items",
          children: [
            { kind: "meter", key: "a", label: "src/summary.test.ts", value: 36 },
            { kind: "meter", key: "b", label: "src/summary.ts", value: 29, area: "staged" },
            { kind: "meter", key: "c", label: "src/summary.ts", value: 29 },
          ],
        },
      ],
    },
  },
};
const expired: PluginRun = { ...run, frame: undefined, diagnostic: { code: "stale_frame", retry: "refresh" } };
it("keeps only bundled sample indexes with their original observation time after a callback expires", () => {
  const { signal } = new AbortController();
  const saved = sampleSnapshot(null, signal, draft, run, 12, true)!;
  expect(saved.rows.map((i) => sampleRow(i)?.lines)).toEqual([36, 29]);
  expect(JSON.stringify(saved)).not.toMatch(/public|private|summary|callback|secret/);
  expect(sampleSnapshot(saved, signal, draft, run, 13, true)).toBe(saved);
  expect(sampleSnapshot(saved, signal, draft, expired, 14, true)).toBe(saved);
  expect(sampleSnapshot(saved, signal, draft, run, 15, false)).toBe(saved);
  expect(sampleSnapshot(saved, signal, draft, expired, 11, false)).toBeNull();
  expect(sampleSnapshot(saved, signal, draft, expired, 12 + sampleLifetime, true)).toBeNull();
  expect(sampleSnapshot(null, signal, draft, run, 15, false)).toBeNull();
});
it("does not retain mismatched, unsupported, real or revoked views across drafts or authorizations", () => {
  const controller = new AbortController();
  const { signal } = controller;
  const saved = sampleSnapshot(null, signal, draft, run, 12, true)!;
  for (const change of [
    { mode: "read" as const },
    { runId: "removed" },
    { installationId: "other" },
    { workspaceId: "other" },
    { generation: 4 },
    { actionId: "review" },
    { diagnostic: { code: "incompatible_contract" as const, retry: "refresh" as const } },
  ]) {
    expect(sampleSnapshot(saved, signal, draft, { ...run, ...change }, 14, true)).toBeNull();
  }
  expect(sampleSnapshot(saved, signal, draft, null, 14, true)).toBeNull();
  expect(sampleSnapshot(saved, new AbortController().signal, draft, expired, 14, true)).toBeNull();
  controller.abort();
  expect(sampleSnapshot(saved, signal, draft, expired, 14, true)).toBeNull();
});
