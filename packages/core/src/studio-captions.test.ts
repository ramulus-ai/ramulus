import { expect, it } from "vitest";
import { type StudioClip, StudioSpeech, StudioTimeline, studioDuration } from "./studio.ts";
import {
  studioCaptionAlignment,
  studioCaptionForRange,
  studioCaptionPages,
  studioCaptionPosition,
} from "./studio-captions.ts";
import { studioProtectionReduced } from "./studio-effects.ts";
import { studioApplyStyle, studioStyleFrom } from "./studio-style.ts";
import { studioCutSentence, studioReviewTranscript, studioTranscriptSuggestions } from "./studio-transcript.ts";

const take = { id: "a", durationMs: 10000, hasAudio: true, screen: "demo.mp4", markers: [], width: 640, height: 360 };
const sentence: StudioSpeech = {
  take: "a",
  startMs: 500,
  endMs: 2500,
  text: "Open um 保存。",
  words: [
    { text: "Open", startMs: 500, endMs: 1100 },
    { text: "um", startMs: 1200, endMs: 1400 },
    { text: "保存", startMs: 1500, endMs: 2500 },
  ],
};
const clip: StudioClip = { id: "c", take: "a", startMs: 500, endMs: 2500, rate: 1, caption: sentence.text };
const timeline: StudioTimeline = { clips: [clip], aspect: "source", fps: 30 };
const style = { theme: "light", size: "large", position: "top", emphasis: true } as const;
const input = { timeline, take, speech: [sentence] };

it("leaves legacy timelines untouched, strictly gates v2 caption fields and carries only style in a preset", () => {
  expect(StudioTimeline.parse(timeline)).toEqual(timeline);
  const styled = { ...timeline, captionStyle: style };
  expect(StudioTimeline.safeParse(styled).success).toBe(false);
  const v2 = StudioTimeline.parse({ ...styled, schemaVersion: 2, effects: [] });
  for (const patch of [{ position: "outside" }, { size: 512 }, { font: "external" }, { emphasis: "yes" }]) {
    expect(StudioTimeline.safeParse({ ...v2, captionStyle: { ...style, ...patch } }).success).toBe(false);
  }
  const preset = studioStyleFrom(v2, "Words");
  expect(preset.values.captionStyle).toEqual(style);
  expect(JSON.stringify(preset)).not.toContain("Open");
  expect(StudioTimeline.parse(studioApplyStyle(timeline, preset)).captionStyle).toEqual(style);
  expect(studioCaptionPosition(clip, false, 1, [sentence.text], style)).toBe("top");
  expect(studioCaptionPosition({ ...clip, zoom: { x: 0.5, y: 1, scale: 2 } }, false, 1, [sentence.text])).toBe("top");
  expect(studioCaptionPosition(clip, false, 1, [sentence.text])).toBe("bottom");
  const zoom = {
    kind: "zoom" as const,
    id: "z",
    origin: "manual" as const,
    x: 0.5,
    y: 0.45,
    scale: 2,
    parts: [{ clipId: "c", fromMs: 500, toMs: 1200 }],
  };
  const crop = { ...clip, crop: { x: 0, y: 0, width: 1, height: 0.5 } };
  expect(studioCaptionPosition(crop, false, 1, [sentence.text], undefined, undefined, [zoom])).toBe("top");
  expect(
    studioCaptionPosition({ ...crop, startMs: 1200 }, false, 1, [sentence.text], undefined, undefined, [zoom]),
  ).toBe("bottom");
  expect(
    studioCaptionPosition(crop, false, 1, [sentence.text], undefined, undefined, [{ ...zoom, enabled: false }]),
  ).toBe("bottom");
});

it("maps verified mixed-language words through source trim and rate, leaving real gaps unhighlighted", () => {
  const page = studioCaptionPages({ ...clip, rate: 2 }, input.speech, style, 30, 30)[0];
  expect(page?.runs.map((r) => [r.from, r.to, r.mark?.offset])).toEqual([
    [0, 9, 0],
    [9, 11, undefined],
    [11, 14, 5],
    [14, 15, undefined],
    [15, 30, 8],
  ]);
  expect(studioCaptionPages({ ...clip, startMs: 1300 }, input.speech, style, 30, 36)[0]?.runs[0]).toMatchObject({
    from: 0,
    to: 3,
    mark: { offset: 0 },
  });
  for (const words of [
    [
      { text: "Open", startMs: 500, endMs: 1200 },
      { text: "保存", startMs: 1100, endMs: 2500 },
    ],
    [{ text: "Open", startMs: 0, endMs: 1200 }],
    [{ text: "wrong", startMs: 500, endMs: 700 }],
    [{ text: "Open", startMs: 900, endMs: 800 }],
    [...(sentence.words ?? [])].reverse(),
  ]) {
    expect(StudioSpeech.safeParse({ ...sentence, words }).success).toBe(false);
    expect(studioCaptionPages(clip, [{ ...sentence, words }], style, 30, 60)[0]?.runs).toEqual([{ from: 0, to: 60 }]);
  }
  expect(studioCaptionAlignment({ ...clip, caption: "Open 3" }, input.speech)).toBeUndefined();
  expect(studioCaptionPages(clip, [], style, 30, 60)[0]?.runs).toEqual([{ from: 0, to: 60 }]);
  expect(studioCaptionPages(clip, input.speech, undefined, 30, 60)[0]?.runs).toEqual([{ from: 0, to: 60 }]);
});

it("slices the source text and marks together for a saved trim, with or without word emphasis", () => {
  const right = { ...clip, startMs: 1100 };
  for (const emphasis of [true, false]) {
    const pages = studioCaptionPages(right, input.speech, { emphasis }, 30, 42);
    expect(pages.map((p) => p.lines)).toEqual([["um 保存。"]]);
    expect(pages.flatMap((p) => p.runs.flatMap((r) => r.mark?.offset ?? []))).toEqual(emphasis ? [0, 3] : []);
  }
  expect(studioCaptionPages({ ...right, endMs: 1200 }, input.speech, style, 30, 3)).toEqual([]);
  expect(studioCaptionForRange({ ...right, caption: "um 保存。" }, input.speech, clip)?.text).toBe(sentence.text);
  expect(studioCaptionForRange(clip, input.speech, { startMs: 1100, endMs: 1400 })?.text).toBe("um");
  expect(studioCaptionPages({ ...right, caption: "My correction" }, input.speech, style, 30, 42)).toEqual([
    { from: 0, to: 42, lines: ["My correction"], runs: [{ from: 0, to: 42 }] },
  ]);
  for (const cues of [
    [],
    [{ ...sentence, words: undefined }],
    [{ ...sentence, take: "another" }],
    [{ ...sentence, words: sentence.words?.slice(1) }],
    [sentence, sentence],
  ]) {
    expect(studioCaptionPages(right, cues, style, 30, 42)).toEqual([
      { from: 0, to: 42, lines: [sentence.text], runs: [{ from: 0, to: 42 }] },
    ]);
  }
});

it("keeps rejected items dismissed after serialization and trims only the timed filler on acceptance", () => {
  const id = studioTranscriptSuggestions(input)[0]?.id ?? "";
  expect(id).toBeTruthy();
  const dismissed = StudioTimeline.parse(JSON.parse(JSON.stringify(studioReviewTranscript(input, id, "reject"))));
  expect(dismissed.clips).toEqual([clip]);
  expect(studioTranscriptSuggestions({ ...input, timeline: dismissed })).toEqual([]);
  expect(studioReviewTranscript({ ...input, timeline: dismissed }, id, "accept")).toBeUndefined();
  const accepted = StudioTimeline.parse(studioReviewTranscript(input, id, "accept"));
  expect(accepted.clips).toMatchObject([
    { id: "c", startMs: 500, endMs: 1200, caption: "Open" },
    { startMs: 1400, endMs: 2500, caption: "保存。" },
  ]);
  for (const c of accepted.clips) expect(studioCaptionAlignment(c, input.speech)).toHaveLength(1);
  expect(studioDuration(accepted)).toBe(1800);
  expect(studioTranscriptSuggestions({ ...input, timeline: accepted })).toEqual([]);
  expect(timeline.clips).toEqual([clip]);
});

it("keeps manual text, numbers, negations, clicks, markers, ambiguous tokens and locked edits out of suggestions", () => {
  const id = studioTranscriptSuggestions(input)[0]?.id ?? "";
  for (const text of ["3", "五", "not", "不", "never", "don’t", "no"]) {
    const cue = {
      ...sentence,
      text: `${text} um 保存。`,
      words: [{ text, startMs: 500, endMs: 1100 }, ...(sentence.words ?? []).slice(1)],
    };
    expect(
      studioTranscriptSuggestions({
        ...input,
        speech: [cue],
        timeline: { ...timeline, clips: [{ ...clip, caption: cue.text }] },
      }),
    ).toEqual([]);
  }
  const locked: StudioTimeline = {
    ...timeline,
    schemaVersion: 2,
    effects: [
      {
        id: "zoom",
        kind: "zoom",
        origin: "manual",
        x: 0,
        y: 0,
        scale: 2,
        locked: true,
        parts: [{ clipId: "c", fromMs: 500, toMs: 700 }],
      },
    ],
  };
  for (const modified of [
    { ...input, timeline: locked },
    { ...input, take: { ...take, markers: [1300] } },
    { ...input, take: { ...take, events: "recorded.ndjson" } },
    { ...input, take: { ...take, shortcuts: [{ ms: 1150, endMs: 1300, action: "save" as const }] } },
    {
      ...input,
      timeline: { ...timeline, clips: [{ ...clip, cursorHidden: true }] },
      events: [{ kind: "down" as const, x: 0, y: 0, ms: 1250 }],
    },
    { ...input, events: [{ kind: "down" as const, x: 0, y: 0, ms: 1200 }] },
    { ...input, speech: [{ ...sentence, words: undefined }] },
    ...[{ locked: true }, { caption: "Manual" }, { caption: "" }, { muted: true }, { rate: 2 }].map((patch) => ({
      ...input,
      timeline: { ...timeline, clips: [{ ...clip, ...patch }] },
    })),
  ]) {
    expect(studioReviewTranscript(modified, id, "accept")).toBeUndefined();
    expect(studioTranscriptSuggestions(modified)).toEqual([]);
  }
  expect(studioCutSentence(locked, clip, { ...sentence, endMs: 1300 })).toBeUndefined();
  expect(studioCutSentence(timeline, clip, sentence)).toBeUndefined();
});

it("uses only the chosen occurrence for pause cuts and speeds up probable input waits without deleting the source", () => {
  const empty = { ...clip, id: "gap", startMs: 2500, endMs: 7000, caption: undefined };
  const cues = [sentence, { take: "a", startMs: 7000, endMs: 7800, text: "Result" }];
  const project = { ...timeline, clips: [clip, empty, { ...empty, id: "copy", locked: true }] };
  const events = [{ kind: "down" as const, x: 0.3, y: 0.6, ms: 3100, shape: "text" as const }];
  const long = { ...input, speech: cues, timeline: project, events };
  const item = studioTranscriptSuggestions(long).find((s) => s.kind === "input");
  expect(item).toMatchObject({ clipId: "gap", fromMs: 2660, toMs: 6840, startMs: 2160, endMs: 6340, rate: 2 });
  expect(studioTranscriptSuggestions({ ...long, events: [] }).at(-1)?.kind).toBe("gap");
  const next = StudioTimeline.parse(studioReviewTranscript(long, item?.id ?? "", "accept"));
  expect(next.clips.slice(1, 4)).toMatchObject([
    { startMs: 2500, endMs: 2660, rate: 1 },
    { startMs: 2660, endMs: 6840, rate: 2 },
    { startMs: 6840, endMs: 7000, rate: 1 },
  ]);
  expect(next.clips.at(-1)).toEqual(project.clips.at(-1));
  expect(studioDuration(project) - studioDuration(next)).toBe(2090);
  const short = {
    ...long,
    events: [],
    speech: [sentence, { ...sentence, startMs: 3800, endMs: 7000, text: "Result", words: undefined }],
  };
  const pause = studioTranscriptSuggestions(short).find((s) => s.kind === "pause");
  const cut = StudioTimeline.parse(studioReviewTranscript(short, pause?.id ?? "", "accept"));
  expect(studioDuration(project) - studioDuration(cut)).toBe(980);
  expect(studioTranscriptSuggestions({ ...short, timeline: cut }).some((s) => s.kind === "pause")).toBe(false);
});

it("preserves subsequent timed edits and per-instance rejections when a prior cut changes the right clip id", () => {
  const cue = {
    ...sentence,
    endMs: 3500,
    text: "Open um 保存 呃 Done",
    words: [
      ...(sentence.words ?? []),
      { text: "呃", startMs: 2600, endMs: 2800 },
      { text: "Done", startMs: 2900, endMs: 3500 },
    ],
  };
  const source = { ...clip, caption: cue.text, endMs: 3500 };
  const review = { take, speech: [cue], timeline: { ...timeline, clips: [source, { ...source, id: "repeat" }] } };
  const [first, second] = studioTranscriptSuggestions(review);
  if (!first || !second) throw Error("missing fillers");
  const cut = StudioTimeline.parse(studioReviewTranscript(review, first.id, "accept"));
  expect(cut.clips.map((c) => c.caption)).toEqual(["Open", "保存 呃 Done", cue.text]);
  const remaining = studioTranscriptSuggestions({ ...review, timeline: cut });
  expect(remaining).toHaveLength(3);
  const both = StudioTimeline.parse(
    studioReviewTranscript({ ...review, timeline: cut }, remaining[0]?.id ?? "", "accept"),
  );
  expect(both.clips.map((c) => c.caption)).toEqual(["Open", "保存", "Done", cue.text]);
  const rejected = StudioTimeline.parse(studioReviewTranscript(review, second.id, "reject"));
  const after = StudioTimeline.parse(studioReviewTranscript({ ...review, timeline: rejected }, first.id, "accept"));
  expect(studioTranscriptSuggestions({ ...review, timeline: after }).map((s) => s.clipId)).toEqual([
    "repeat",
    "repeat",
  ]);
});

it("requires actual text-cursor evidence before suggesting a wait in silent material", () => {
  const silent = {
    timeline: { ...timeline, clips: [{ ...clip, startMs: 0, endMs: 10000, caption: undefined }] },
    speech: [],
    take: { ...take, hasAudio: false },
  };
  const down = { kind: "down" as const, x: 0.1, y: 0.2, ms: 1000, shape: "text" as const };
  const done = { ...down, ms: 6500, shape: "arrow" as const };
  expect(studioTranscriptSuggestions({ ...silent, events: [down, done] })).toMatchObject([{ kind: "input", rate: 2 }]);
  expect(studioTranscriptSuggestions({ ...silent, events: [down, { kind: "leave", ms: 3500 }, done] })).toEqual([]);
  expect(studioTranscriptSuggestions(silent)).toEqual([]);
});

it("keeps manual captions and intersections of covering effects across a deliberate sentence cut", () => {
  const manual = { ...clip, caption: "Do not cut 3", startMs: 0, endMs: 6000 };
  const t: StudioTimeline = {
    ...timeline,
    clips: [manual],
    schemaVersion: 2,
    effects: [
      {
        kind: "cover",
        id: "cover",
        origin: "manual",
        extent: "clip",
        x: 0,
        y: 0,
        width: 1,
        height: 1,
        parts: [{ clipId: "c", fromMs: 0, toMs: 6000 }],
      },
    ],
  };
  const cut = StudioTimeline.parse(studioCutSentence(t, manual, sentence));
  expect(cut.clips.map((c) => c.caption)).toEqual([manual.caption, manual.caption]);
  expect(cut.effects).toHaveLength(2);
  expect(studioProtectionReduced(t, cut)).toBe(false);
});
