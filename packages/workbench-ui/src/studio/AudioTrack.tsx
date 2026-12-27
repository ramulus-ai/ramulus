import { type StudioAudioBus, type StudioMix, type StudioTake, studioAudioEnd, studioAudioPlan } from "@ramulus/core";
import { type CSSProperties, memo, useSyncExternalStore } from "react";
import { type T, useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { Seg } from "../settings/controls.tsx";
import type { EffectRange } from "./effects.ts";
import { type Playhead, type segments, timecode } from "./timeline.ts";

export const audioIcons = { primary: "mic", system: "monitor", background: "volume" } as const;
type AudioTarget = StudioAudioBus | `voice-${number}`;
type AudioBlock = EffectRange & {
  target: AudioTarget;
  source: "mic" | "embedded" | "system" | "background" | "voice";
  muted: boolean;
  locked: boolean;
};
export type AudioRow = { bus: StudioAudioBus; blocks: AudioBlock[] };
// An added asset runs on the output clock. A video cut alone does not split it.
function appendRegion(blocks: AudioBlock[], block: AudioBlock) {
  const last = blocks.at(-1);
  if (
    last &&
    last.target === block.target &&
    last.endMs === block.startMs &&
    last.locked === block.locked &&
    last.muted === block.muted
  ) {
    last.endMs = block.endMs;
  } else blocks.push(block);
}

function currentBlock(blocks: AudioBlock[], ms: number) {
  let lo = 0,
    hi = blocks.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((blocks[mid]?.endMs ?? Infinity) <= ms) lo = mid + 1;
    else hi = mid;
  }
  const block = blocks[lo];
  return block && block.startMs <= ms ? block : undefined;
}

const label = (t: T, bus: StudioAudioBus) => t(`studio.mix.${bus}`);

// Use the same output clock as the mixer. A punch-in replaces the corresponding
// part of the main source, even when it crosses a cut or a playback-rate change.
export function audioRows(
  spans: ReturnType<typeof segments>["spans"],
  takes: Map<string, StudioTake>,
  mix: StudioMix | undefined,
): AudioRow[] {
  const primary: AudioBlock[] = [],
    system: AudioBlock[] = [],
    background: AudioBlock[] = [];
  for (const { clip, start, end } of spans) {
    const take = takes.get(clip.take);
    if (!take) continue;
    const plan = studioAudioPlan(mix ? { mix } : {}, take, clip, start);
    const locked = !!clip.locked;
    const original = (startMs: number, endMs: number) => {
      if (plan.sources.primary && endMs > startMs)
        primary.push({
          startMs,
          endMs,
          source: plan.sources.embedded ? "embedded" : "mic",
          target: "primary",
          locked,
          muted: !plan.primaryGain,
        });
    };
    let cursor = start;
    for (const { region } of plan.voiceovers) {
      const from = Math.max(start, region.startMs);
      const to = Math.min(end, studioAudioEnd(region));
      original(cursor, from);
      appendRegion(primary, {
        startMs: from,
        endMs: to,
        source: "voice",
        target: `voice-${region.startMs}`,
        muted: !plan.primaryGain,
        locked,
      });
      cursor = to;
    }
    original(cursor, end);
    if (plan.sources.system)
      system.push({ startMs: start, endMs: end, source: "system", target: "system", locked, muted: !plan.systemGain });
    // Muting silences a background window in the mixer. Keep it selectable here.
    if (mix?.background) {
      const startMs = Math.max(start, mix.background.startMs);
      const endMs = Math.min(end, studioAudioEnd(mix.background));
      if (endMs > startMs)
        appendRegion(background, {
          startMs,
          endMs,
          source: "background",
          target: "background",
          locked,
          muted: !plan.background,
        });
    }
  }
  const rows: AudioRow[] = [
    { bus: "primary", blocks: primary },
    { bus: "system", blocks: system },
    { bus: "background", blocks: background },
  ];
  return rows.filter((row) => row.blocks.length);
}

export function audioInterval(range: EffectRange, locale: string) {
  const { startMs, endMs } = range;
  const length = new Intl.NumberFormat(locale, {
    style: "unit",
    unit: "second",
    unitDisplay: "narrow",
    maximumFractionDigits: 3,
  }).format((endMs - startMs) / 1000);
  return `${timecode(startMs, locale, "ms")} – ${timecode(endMs, locale, "ms")} · ${length}`;
}

export function AudioInterval({ row, clock, at }: { row: AudioRow; clock: Playhead; at: () => number }) {
  const locale = useLocale();
  const block = useSyncExternalStore(clock.subscribe, () => currentBlock(row.blocks, at()));
  return block ? <span className="vse-audio-time">{audioInterval(block, locale)}</span> : null;
}

export type AudioSelection = { bus: StudioAudioBus; target: AudioTarget };

export function AudioSelector({
  rows,
  bus,
  choose,
}: {
  rows: AudioRow[];
  bus: StudioAudioBus;
  choose: (bus: StudioAudioBus) => void;
}) {
  const t = useT();
  return (
    <Seg
      className="vse-audio-selector"
      value={bus}
      label={t("studio.edit.audio")}
      onChange={choose}
      options={rows.map(
        (row) =>
          [
            row.bus,
            <span key={row.bus} title={label(t, row.bus)}>
              <Icon name={audioIcons[row.bus]} cls="sm" />
              <span className="sr-only">{label(t, row.bus)}</span>
            </span>,
          ] as const,
      )}
    />
  );
}

export const AudioTrack = memo(function AudioTrack({
  row,
  total,
  visible,
  blocked,
  clock,
  readTime,
  choose,
  focused,
}: {
  row: AudioRow;
  total: number;
  visible: EffectRange;
  blocked: boolean;
  clock: Playhead;
  readTime: () => number;
  choose: (selection: AudioSelection, ms: number) => void;
  focused: boolean;
}) {
  const t = useT(),
    locale = useLocale();
  const names = {
    mic: t("studio.mic"),
    embedded: t("studio.mix.embedded"),
    voice: t("studio.mix.voice"),
    system: t("studio.mix.system"),
    background: t("studio.mix.background"),
  };
  const active = useSyncExternalStore(clock.subscribe, () => {
    if (!focused) return;
    return currentBlock(row.blocks, readTime());
  });
  return (
    <div className={`vse-lane vse-audio-row vse-audio-${row.bus}`} data-focused={focused}>
      {row.blocks.map((b) => {
        if (b.endMs <= visible.startMs || b.startMs >= visible.endMs) return null;
        const name = names[b.source];
        const text = [
          name,
          `${timecode(b.startMs, locale, "ms")} – ${timecode(b.endMs, locale, "ms")}`,
          t(b.locked ? "studio.effect.locked" : "studio.effect.unlocked"),
          b.muted ? t("studio.mix.muted") : "",
        ]
          .filter(Boolean)
          .join(" · ");
        return (
          <button
            key={b.startMs}
            type="button"
            className="vse-track"
            disabled={blocked}
            data-audio={b.target}
            data-start={b.startMs}
            data-end={b.endMs}
            data-bus={row.bus}
            data-source={b.source}
            data-muted={b.muted}
            data-empty="false"
            aria-pressed={b === active}
            aria-label={text}
            title={text}
            style={
              {
                "--from": `${(100 * b.startMs) / total}%`,
                "--length": `${(100 * (b.endMs - b.startMs)) / total}%`,
              } as CSSProperties
            }
            onClick={(e) => {
              if (!e.detail) choose({ bus: row.bus, target: b.target }, b.startMs);
            }}
          >
            <span className="vse-tag">
              {b.locked ? <Icon name="lock" cls="xs" /> : null}
              {b.muted ? <Icon name="mute" cls="xs" /> : null}
              <span className="ell">{name}</span>
            </span>
          </button>
        );
      })}
    </div>
  );
});
