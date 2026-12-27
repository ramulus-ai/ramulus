import { randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type StudioProject,
  type StudioTimeline,
  studioRequestByteLimit,
  studioRequestFits,
  studioTimelineV2,
} from "@ramulus/core";
import { afterEach, beforeEach, expect, it } from "vitest";
import { checkStudioLocks, StudioEditReviews } from "./edit-policy.ts";
import { StudioStore } from "./store.ts";

const owner = { kind: "browser", actorId: "studio-local" } as const;
let root: string, store: StudioStore, project: StudioProject;
const timeline: StudioTimeline = {
  fps: 120,
  aspect: "source",
  clips: [
    {
      id: "c",
      take: "t",
      startMs: 250,
      endMs: 1250,
      rate: 1.5,
      zoom: { x: 0.3, y: 0.6, scale: 2, style: "loupe" },
      masks: [{ kind: "cover", x: 0, y: 0, width: 0.4, height: 0.2 }],
    },
  ],
};
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "studio-revision-"));
  store = new StudioStore(join(root, "host"), "w", root);
  project = await store.save(
    {
      id: `vs-${randomUUID()}`,
      workspaceId: "w",
      version: 0,
      updatedAt: 0,
      status: "ready",
      title: "Draft",
      takes: [
        { id: "t", screen: "sample.mp4", durationMs: 2000, width: 1280, height: 720, markers: [], hasAudio: false },
      ],
      markers: [],
      warnings: [],
      speech: [],
      timeline,
    },
    true,
  );
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it("keeps exact legacy bytes, committed history and an independent rollback copy after a failed upgrade", async () => {
  const folder = join(store.directory, project.id);
  const current = join(folder, "current.json");
  const old = `${JSON.stringify(project, null, 2)}\n`;
  await writeFile(current, old);
  const version = join(folder, "v2.json");
  await mkdir(version);
  const updated = { ...project, timeline: studioTimelineV2(timeline) };
  expect(await store.get(project.id)).toEqual(project);
  expect(await readFile(current, "utf8")).toBe(old);
  await expect(store.save(updated, true)).rejects.toThrow();
  const reopened = new StudioStore(join(root, "host"), "w", root);
  expect((await reopened.get(project.id)).version).toBe(1);
  expect(await readFile(current, "utf8")).toBe(old);
  const backup = join(folder, "legacy-v1.json");
  expect(await readFile(backup, "utf8")).toBe(old);
  await rm(version, { recursive: true });
  // Emulate termination after atomic history rename but before publishing current.json.
  await writeFile(version, JSON.stringify({ ...updated, version: 2 }));
  await expect(reopened.get(project.id, 2)).rejects.toMatchObject({ code: "studio_not_found" });
  const saved = await reopened.save(updated, true);
  expect(await reopened.get(project.id, 1)).toEqual(project);
  expect(await reopened.get(project.id, 2)).toEqual(saved);
  const rollback = new StudioStore(join(root, "rollback"), "w", root);
  const target = join(rollback.directory, project.id);
  await mkdir(target, { recursive: true });
  await copyFile(backup, join(target, "current.json"));
  expect(await rollback.get(project.id)).toEqual(project);
  expect(await reopened.get(project.id)).toEqual(saved);
  await writeFile(version, JSON.stringify(project));
  await expect(reopened.get(project.id, 2)).rejects.toMatchObject({ code: "studio_not_found" });
});

it("isolates malformed and unsupported records without replacing them with stale legacy files", async () => {
  const damaged = [
    "{",
    { ...timeline, clips: [null] },
    { ...timeline, schemaVersion: 3 },
    { ...studioTimelineV2(timeline), effects: [{ kind: "future" }] },
  ];
  const files = new Map<string, string>();
  const ids = [];
  for (const [i, value] of damaged.entries()) {
    const id = `vs-${randomUUID()}`;
    ids.push(id);
    const legacy = join(store.legacyDirectory, id);
    await mkdir(legacy, { recursive: true });
    const raw = typeof value === "string" ? value : JSON.stringify({ ...project, id, timeline: value });
    const directory = i === 0 ? legacy : join(store.directory, id);
    if (directory !== legacy) {
      await mkdir(directory, { recursive: true });
      files.set(join(legacy, "current.json"), JSON.stringify({ ...project, id }));
    }
    files.set(join(directory, "current.json"), raw);
  }
  for (const [path, raw] of files) await writeFile(path, raw);
  expect(await store.list()).toEqual([project]);
  for (const [path, raw] of files) expect(await readFile(path, "utf8")).toBe(raw);
  for (const id of ids) {
    await expect(store.get(id)).rejects.toThrow();
    expect(await store.has(id)).toBe(true);
  }
});

it("propagates filesystem errors when listing projects", async () => {
  await mkdir(join(store.directory, `vs-${randomUUID()}`, "current.json"), { recursive: true });
  await expect(store.list()).rejects.toMatchObject({ code: "EISDIR" });
});

it("keeps locked child effects across deletion of an earlier legacy clip and rejects edits to them", () => {
  const clip = timeline.clips[0]!;
  const locked = { ...clip, id: "b".repeat(100), locked: true };
  const before = { ...timeline, clips: [{ ...clip, id: `${"b".repeat(99)}a` }, locked, clip] };
  const after = { ...timeline, clips: [locked, clip] };
  const upgraded = studioTimelineV2(after);
  const children = (t: StudioTimeline) => studioTimelineV2(t).effects.filter((e) => e.parts[0]?.clipId === locked.id);
  expect(children(after)).toEqual(children(before));
  expect(children(after)).toHaveLength(2);
  for (const next of [after, upgraded]) {
    expect(() => checkStudioLocks(before, next, false)).not.toThrow();
    expect(() => checkStudioLocks(before, next, true)).not.toThrow();
  }
  for (const changed of [
    { ...locked, masks: [] },
    { ...locked, zoom: { ...locked.zoom!, scale: 3 } },
  ])
    expect(() => checkStudioLocks(before, { ...after, clips: [changed, clip] }, true)).toThrow("studio_locked");
  expect(() => checkStudioLocks(before, timeline, true)).toThrow("studio_locked");
  const renamed = { ...upgraded, effects: upgraded.effects.map((e, i) => (i ? e : { ...e, id: "new" })) };
  expect(() => checkStudioLocks(upgraded, renamed, true)).toThrow("studio_locked");
});

it("requires one scoped confirmation for an explicit unlock followed by edits", () => {
  const base = studioTimelineV2(timeline);
  const prior = { ...project, timeline: { ...base, clips: base.clips.map((c) => ({ ...c, locked: true })) } };
  const after = { ...base, clips: base.clips.map((c) => ({ ...c, locked: false, rate: 2 })) };
  const input = { action: "save", id: prior.id, version: prior.version, timeline: after } as const;
  const reviews = new StudioEditReviews();
  expect(() => reviews.validate(prior, input, owner)).toThrow("studio_locked");
  expect(() => reviews.prepare(prior, after, owner)).toThrow("studio_locked");
  expect(() =>
    reviews.prepare(prior, { ...after, clips: after.clips.map((c) => ({ ...c, locked: true })) }, owner, true),
  ).toThrow("studio_locked");
  const reviewId = reviews.prepare(prior, after, owner, true);
  const reviewed = { ...input, reviewId };
  expect(() => reviews.validate(prior, reviewed, { ...owner, actorId: "other" })).toThrow("studio_locked");
  expect(() => reviews.validate(prior, { ...reviewed, timeline: { ...after, normalize: true } }, owner)).toThrow(
    "studio_locked",
  );
  expect(() => reviews.validate({ ...prior, version: 2 }, reviewed, owner)).toThrow("studio_locked");
  reviews.validate(prior, reviewed, owner);
  expect(() => reviews.validate(prior, reviewed, owner)).toThrow("studio_locked");
});

it("measures the complete UTF-8 request including operation metadata at four MiB", () => {
  const request = { action: "save" as const, id: "v", version: 1, timeline: { ...timeline, wallpaper: "" } };
  const bytes = studioRequestByteLimit - JSON.stringify(request).length;
  request.timeline.wallpaper = "图".repeat(Math.floor(bytes / 3)) + "a".repeat(bytes % 3);
  expect(studioRequestFits(request)).toBe(true);
  expect(studioRequestFits({ ...request, operationId: "retry" })).toBe(false);
});
