// @vitest-environment node
import type { StudioClip, StudioPointerSample, StudioSpeech, StudioTake } from "@ramulus/core";
import { describe, expect, it } from "vitest";
import { applyStudioMarkers } from "./markers.ts";

const take: StudioTake = {
  id: "a",
  screen: "screen.mp4",
  mic: "mic.wav",
  screenStartedAtMs: 1200,
  markers: [],
  durationMs: 30000,
  width: 1280,
  height: 720,
  hasAudio: true,
};
const redo = "剪辑标记，上一句重来";
const zoom = "剪辑标记，放大这里";
const keep = "剪辑标记，保留这一段";
const block = "剪辑标记，刚才是隐私";
function fixture(...lines: string[]) {
  const speech: StudioSpeech[] = lines.map((text, i) => ({
    take: "a",
    startMs: i * 2000,
    endMs: i * 2000 + 1500,
    text,
  }));
  const clips: StudioClip[] = speech.map(({ take, startMs, endMs, text }, i) => ({
    take,
    startMs,
    endMs,
    caption: text,
    rate: 1,
    id: String(i),
  }));
  return { clips, speech };
}

function mark(clips: StudioClip[], speech: StudioSpeech[], takes: StudioTake[], events: StudioPointerSample[] = []) {
  const { timeline, ...out } = applyStudioMarkers(
    { clips, aspect: "source", fps: 30 },
    speech,
    takes,
    new Map([[take.id, events]]),
  );
  return { ...out, clips: timeline.clips };
}

describe("opt-in Studio spoken editing markers", () => {
  it("removes only verified repeat speech while keeping unique frames and the source untouched", () => {
    const { clips, speech } = fixture("支持 3 种模式。", redo, "支持 3 种模式");
    const before = structuredClone(clips);
    const out = mark(clips, speech, [take]);
    expect(out.private).toBe(false);
    expect(out.warnings).toEqual([]);
    expect(clips).toEqual(before);
    expect(out.clips.map((c) => [c.startMs, c.caption, c.muted, c.locked])).toEqual([
      [0, undefined, true, true],
      [2000, undefined, true, true],
      [4000, "支持 3 种模式", undefined, true],
    ]);
    expect(mark(out.clips, speech, [take])).toEqual(out);
  });
  it("gives explicit retention priority and normalizes punctuation", () => {
    const { clips, speech } = fixture("我的讲解", "剪辑 标记, 保留这一段！");
    const out = mark(clips, speech, [take]);
    expect(out.clips[0]).toEqual({ ...clips[0], locked: true });
    expect(out.clips[1]?.muted).toBe(true);
    expect(out.warnings).toEqual([]);
  });
  it("uses only nearby unambiguous focus evidence without copying local clip timings", () => {
    const { clips, speech } = fixture("看这里", zoom, "点击测试");
    // A rough cut retains the two silent gaps as part of the same occurrence.
    const before = clips[0],
      marker = clips[1],
      after = clips[2];
    if (!before || !marker || !after) throw new Error();
    const continuous = [
      before,
      { ...before, id: "gap", startMs: 1500, endMs: 2000 },
      marker,
      { ...after, id: "gap2", startMs: 3500, endMs: 4000 },
      after,
    ];
    const press = { kind: "down" as const, ms: 500, x: 0.75, y: 0.4 };
    const out = mark(continuous, speech, [take], [press]);
    expect(out.clips[2]?.zoom).toEqual({ x: 0.75, y: 0.4, scale: 1.45 });
    expect(out.clips[2]?.muted).toBe(true);
    for (const events of [
      [press, { ...press, ms: 4100, x: 0.1 }],
      [press, { ms: 700, kind: "leave" as const }],
      [{ ...press, kind: "move" as const }],
    ]) {
      expect(mark(continuous, speech, [take], events).clips).toEqual(continuous);
    }
    expect(mark(clips, speech, [take], [press]).clips).toEqual(clips);
    before.zoom = { x: 0.75, y: 0.4, scale: 1.45, startMs: 250, endMs: 500 };
    expect(mark(continuous, speech, [take]).clips).toEqual(continuous);
    before.locked = true;
    expect(mark(continuous, speech, [take], [press]).clips).toEqual(continuous);
  });
  it.each([["最多 3 人", redo, "最多 4 人"], ["有权限", redo, "没有权限"], ["A", redo], [zoom], [keep]])(
    "preserves ambiguous speech %#",
    (...lines) => {
      const { clips, speech } = fixture(...lines);
      expect(mark(clips, speech, [take])).toEqual({
        clips,
        warnings: ["studio_marker_review"],
        private: false,
      });
    },
  );
  it("blocks sending and exporting the whole project before any other edits, including missing or locked spans", () => {
    const { clips, speech } = fixture("重点", keep, block);
    const untouched = clips.slice(0, 2);
    expect(mark(untouched, speech, [take])).toEqual({
      clips: untouched,
      warnings: ["studio_marker_private"],
      private: true,
    });
    expect(
      mark(
        clips.map((c) => ({ ...c, locked: true })),
        speech,
        [take],
      ).private,
    ).toBe(true);
  });
  it("ignores ordinary conversation and imported subtitles, including sidecars attached to mic imports", () => {
    const plain = fixture(
      "刚才是隐私",
      "请说剪辑标记，刚才是隐私",
      "剪辑标记，打开网页",
      "剪辑标记，放大这里，然后删除",
    );
    expect(mark(plain.clips, plain.speech, [take])).toEqual({
      clips: plain.clips,
      warnings: [],
      private: false,
    });
    const { clips, speech } = fixture(block);
    for (const t of [
      { ...take, mic: undefined },
      { ...take, screenStartedAtMs: undefined },
      { ...take, id: "b" },
    ]) {
      expect(mark(clips, speech, [t])).toEqual({ clips, warnings: [], private: false });
    }
  });
  it("never overwrites locks or edits, reuses another take or removes a manual flag", () => {
    const { clips, speech } = fixture("完整", redo, "完整");
    for (const changed of [{ locked: true }, { caption: "手工编辑" }, { rate: 2 }, { take: "b" }]) {
      const modified = clips.map((c, i) => (i === 0 ? { ...c, ...changed } : c));
      expect(mark(modified, speech, [take]).clips).toEqual(modified);
    }
    expect(mark(clips, speech, [{ ...take, markers: [500] }]).clips).toEqual(clips);
    expect(mark(clips, [...speech].reverse(), [take]).clips).toEqual(clips);
  });
});
