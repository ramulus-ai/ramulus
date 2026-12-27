import {
  type StudioAudioBus,
  type StudioClip,
  type StudioMix,
  type StudioProject,
  type StudioTake,
  type StudioTimeline,
  studioAudioSources,
  studioDuration,
  studioMixLevels,
} from "@ramulus/core";
import { useEffect, useState, useSyncExternalStore } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { Seg } from "../settings/controls.tsx";
import { WizardToggleList, WizardToggleRow } from "../ui/Wizard.tsx";
import { AudioRegions } from "./AudioRegions.tsx";
import { AudioInterval, type AudioRow } from "./AudioTrack.tsx";
import type { MixMonitor, MonitorBus } from "./audio-mixer.ts";
import { Slider } from "./EditorTools.tsx";
import type { Playhead } from "./timeline.ts";
import "./audio.css";

export type SoundControls = {
  enabled: boolean;
  workspace: string;
  monitor: MixMonitor;
  voiceoverDevice: string | null;
  setVoiceoverDevice: (device: string | null) => void;
  row: AudioRow | undefined;
  clock: Playhead;
  solo: StudioAudioBus | undefined;
  setSolo: (v: StudioAudioBus | undefined) => void;
  at: () => number;
  stop: () => void;
  paused: boolean;
};

function Level({ monitor, bus, label }: { monitor: MixMonitor; bus: MonitorBus; label: string }) {
  const t = useT(),
    locale = useLocale();
  const levels = useSyncExternalStore(monitor.subscribe, monitor.read);
  const peak = levels[bus];
  const [over, setOver] = useState(false);
  const clipping = bus === "output" && peak >= 1;
  useEffect(() => {
    if (clipping) {
      setOver(true);
      return;
    }
    if (!over) return;
    const timer = setTimeout(() => setOver(false), 3000);
    return () => clearTimeout(timer);
  }, [clipping, over]);
  return (
    <>
      <div className="vse-level">
        <meter aria-label={label} min={0} max={1} value={Math.min(1, peak)} />
        <output aria-live="off">
          {peak > 0 ? (20 * Math.log10(peak)).toLocaleString(locale, { maximumFractionDigits: 1 }) : "−∞"} dB
        </output>
      </div>
      {over ? <strong role="alert">{t("studio.mix.clipWarning")}</strong> : null}
    </>
  );
}

function preset(mix: StudioMix, mode: StudioMix["mode"], both: boolean): StudioMix {
  if (mode === "custom") return { ...mix, mode, ...studioMixLevels(mix, both) };
  if (mix.mode !== "custom") return { ...mix, mode };
  const { primaryDb: _p, systemDb: _s, ...options } = mix;
  return { ...options, mode };
}

export function AudioInspector({
  sound,
  project,
  timeline,
  take,
  clip,
  change,
  replace,
}: {
  sound: SoundControls;
  project: StudioProject;
  timeline: StudioTimeline;
  take: StudioTake;
  clip: StudioClip;
  change: (patch: Partial<StudioTimeline>) => void;
  replace: (patch: Partial<StudioClip>) => void;
}) {
  const t = useT();
  const mix = timeline.mix ?? { mode: "legacy" };
  const tracks = project.takes.map(studioAudioSources);
  const active = studioAudioSources(take);
  const primary = tracks.some((r) => r.primary) || !!mix.voiceovers?.length;
  const system = tracks.some((r) => r.system);
  const dual = tracks.some((r) => r.primary && r.system);
  const both = active.system ? !!active.primary : dual;
  const levels = studioMixLevels(mix, both);
  const set = (next: StudioMix) => change({ mix: next });
  const names = {
    primary: t("studio.mix.primary"),
    system: t("studio.mix.system"),
    background: t("studio.mix.background"),
  };
  const sources = [
    ...(project.takes.some((r) => r.mic) ? [t("studio.mic")] : []),
    ...(tracks.some((r) => r.embedded) ? [t("studio.mix.embedded")] : []),
    ...(mix.voiceovers?.length ? [t("studio.mix.voice")] : []),
  ];
  function channel(bus: StudioAudioBus) {
    const label = names[bus];
    const muted = bus === "primary" ? mix.primaryMuted : bus === "system" ? mix.systemMuted : mix.backgroundMuted;
    const value =
      bus === "primary" ? levels.primaryDb : bus === "system" ? levels.systemDb : (mix.background?.gainDb ?? 0);
    const adjust = (gain: number, reset = false) => {
      if (bus === "background" && mix.background)
        set({ ...mix, background: { ...mix.background, gainDb: gain }, ...(reset ? { backgroundMuted: false } : {}) });
      else {
        const gainKey = bus === "primary" ? "primaryDb" : "systemDb";
        const muteKey = bus === "primary" ? "primaryMuted" : "systemMuted";
        if (reset && mix.mode !== "custom") set({ ...mix, [muteKey]: false });
        else set({ ...mix, ...levels, mode: "custom", [gainKey]: gain, ...(reset ? { [muteKey]: false } : {}) });
      }
    };
    return (
      <section className="vse-channel" data-mix-control={bus} aria-label={label}>
        <strong>{label}</strong>
        {bus !== "background" && sound.row?.bus === bus ? (
          <AudioInterval row={sound.row} clock={sound.clock} at={sound.at} />
        ) : null}
        {bus === "primary" ? <span>{sources.join(" · ")}</span> : null}
        <Level monitor={sound.monitor} bus={bus} label={label} />
        <Slider
          title={t("studio.mix.gain", { name: label })}
          min={-60}
          max={12}
          step={0.1}
          value={value}
          change={adjust}
        />
        <div className="vs-row">
          <button
            className="btn sm"
            type="button"
            aria-pressed={!!muted}
            onClick={() => set({ ...mix, [`${bus}Muted`]: !muted })}
          >
            {t("studio.mute")}
          </button>
          <button
            className="btn sm"
            type="button"
            aria-pressed={sound.solo === bus}
            title={t("studio.mix.soloHint")}
            onClick={() => sound.setSolo(sound.solo === bus ? undefined : bus)}
          >
            {t("studio.mix.solo")}
          </button>
          <button
            className="btn sm"
            type="button"
            onClick={() => adjust(bus === "system" ? studioMixLevels(undefined, both).systemDb : 0, true)}
          >
            {t("studio.mix.reset")}
          </button>
        </div>
      </section>
    );
  }

  return (
    <>
      <WizardToggleList>
        <WizardToggleRow
          title={t("studio.mix.muteClip")}
          checked={!!clip.muted}
          onChange={(muted) => replace({ muted })}
          icon="volume"
        />
        <WizardToggleRow
          title={t("studio.normalize")}
          checked={timeline.normalize !== false}
          onChange={(normalize) => change({ normalize })}
          icon="mic"
        />
      </WizardToggleList>
      {timeline.normalize !== false ? <span>{t("studio.mix.normalizeHint")}</span> : null}
      {timeline.format === "gif" ? <span>{t("studio.gif_no_audio")}</span> : null}
      {project.warnings.includes("studio_audio_missing") ? (
        <span role="alert">{t("studio.studio_audio_missing")}</span>
      ) : null}
      {!primary && !system && !mix.background ? <span>{t("studio.mix.empty")}</span> : null}
      {clip.muted ? <span>{t("studio.mix.muted")}</span> : null}
      <Level monitor={sound.monitor} bus="output" label={t("studio.mix.output")} />
      {sound.enabled ? (
        <>
          {primary || system ? (
            <div className="vse-options">
              <Seg
                label={t("studio.mix.mode")}
                value={mix.mode}
                options={[
                  ["legacy", t("studio.mix.legacy")],
                  ["equal", t("studio.mix.equal")],
                  ["custom", t("studio.mix.custom")],
                ]}
                onChange={(mode) => set(preset(mix, mode, both))}
              />
            </div>
          ) : null}
          {mix.mode === "legacy" && dual && tracks.some((r) => r.system && !r.primary) ? (
            <span>{t("studio.mix.projectGain")}</span>
          ) : null}
          {sound.solo ? <span role="status">{t("studio.mix.soloHint")}</span> : null}
          {primary ? (
            <>
              {channel("primary")}
              {project.takes.some((r) => r.mic && r.hasAudio) ||
              (tracks.some((r) => r.embedded) && project.takes.some((r) => r.mic)) ? (
                <span>{t("studio.mix.fallback")}</span>
              ) : null}
              <WizardToggleList>
                <WizardToggleRow
                  icon="mic"
                  title={t("studio.mix.denoise")}
                  description={t("studio.mix.denoiseHint")}
                  checked={!!mix.denoise}
                  onChange={(denoise) => set({ ...mix, denoise })}
                />
              </WizardToggleList>
            </>
          ) : null}
          {system ? channel("system") : null}
          {mix.background ? channel("background") : null}
          <AudioRegions mix={mix} set={set} sound={sound} total={Math.floor(studioDuration(timeline))} />
        </>
      ) : (
        <span>{t("studio.mix.upgrade")}</span>
      )}
    </>
  );
}
