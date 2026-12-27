import {
  type StudioAudioRegion,
  type StudioMix,
  studioAudioEnd,
  studioCanReplaceVoiceover,
  studioReplaceVoiceover,
  studioTrimAudio,
  studioVoiceoverLimit,
} from "@ramulus/core";
import { useEffect, useRef, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { useShell } from "../shell/context.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { WizardToggleList, WizardToggleRow } from "../ui/Wizard.tsx";
import type { SoundControls } from "./AudioInspector.tsx";
import { AudioInterval, audioInterval } from "./AudioTrack.tsx";
import { Slider } from "./EditorTools.tsx";
import { timecode } from "./timeline.ts";
import { Voiceover } from "./Voiceover.tsx";

type Timing = Pick<StudioAudioRegion, "startMs" | "inMs" | "outMs" | "durationMs">;

function Trim<T extends Timing>({
  region: r,
  change,
  total,
}: {
  region: T;
  change: (patch: Timing) => void;
  total: number;
}) {
  const t = useT();
  return (
    <>
      <Slider
        title={t("studio.mix.start")}
        max={Math.max(0, total - 1)}
        step={1}
        value={r.startMs}
        change={(startMs) => change({ ...r, startMs })}
      />
      <Slider
        title={t("studio.mix.in")}
        max={r.outMs - 1}
        step={1}
        value={r.inMs}
        change={(inMs) => change({ ...r, inMs })}
      />
      <Slider
        title={t("studio.mix.out")}
        min={r.inMs + 1}
        max={r.durationMs ?? r.outMs}
        step={1}
        value={r.outMs}
        change={(outMs) => change({ ...r, outMs })}
      />
    </>
  );
}

function Fades({ region: r, change }: { region: StudioAudioRegion; change: (v: StudioAudioRegion) => void }) {
  const t = useT();
  const length = r.outMs - r.inMs;
  return (
    <>
      <Slider
        title={t("studio.mix.fadeIn")}
        max={length - (r.fadeOutMs ?? 0)}
        step={1}
        value={r.fadeInMs ?? 0}
        change={(fadeInMs) => change({ ...r, fadeInMs, fadeInRamp: undefined })}
      />
      <Slider
        title={t("studio.mix.fadeOut")}
        max={length - (r.fadeInMs ?? 0)}
        step={1}
        value={r.fadeOutMs ?? 0}
        change={(fadeOutMs) => change({ ...r, fadeOutMs, fadeOutRamp: undefined })}
      />
    </>
  );
}

export function AudioRegions({
  sound,
  mix,
  set,
  total,
}: {
  sound: SoundControls;
  mix: StudioMix;
  set: (next: StudioMix) => void;
  total: number;
}) {
  const { host } = useShell();
  const t = useT(),
    locale = useLocale();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const upload = useRef<AbortController | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const latest = useRef({ mix, set });
  latest.current = { mix, set };
  const bed = mix.background;
  const voices = mix.voiceovers ?? [];
  useEffect(() => () => upload.current?.abort(), []);
  async function add(blob: Blob, name: string, timing?: Timing) {
    if (upload.current) return false;
    if (timing && !studioCanReplaceVoiceover(latest.current.mix, timing)) {
      setError(t("studio.mix.limit"));
      return false;
    }
    const ac = new AbortController();
    upload.current = ac;
    setBusy(true);
    setError("");
    try {
      const asset = await host.client.studioImportAsset(sound.workspace, blob, name, ac.signal);
      if (ac.signal.aborted) return false;
      const { durationMs, path } = asset;
      if (asset.kind !== "audio" || !asset.hasAudio || !durationMs) throw Error();
      const { mix: current, set: apply } = latest.current;
      if (timing) {
        if (durationMs < timing.outMs) throw Error();
        try {
          apply(studioReplaceVoiceover(current, { ...timing, durationMs, path }));
        } catch {
          setError(t("studio.mix.limit"));
          return false;
        }
      } else {
        const old = current.background;
        const inMs = old?.inMs ?? 0;
        if (durationMs <= inMs) {
          setError(t("studio.mix.relinkTooShort"));
          return false;
        }
        const outMs = Math.min(durationMs, old?.outMs ?? durationMs);
        if (old && outMs < old.outMs) setError(t("studio.mix.relinkTrimmed", { end: timecode(outMs, locale, "ms") }));
        const background = studioTrimAudio(old ?? { path, startMs: 0, inMs, outMs, gainDb: -18 }, {
          path,
          durationMs,
          inMs,
          outMs,
        });
        apply({ ...current, background });
      }
      return true;
    } catch {
      if (!ac.signal.aborted) setError(t("studio.mix.importError"));
      return false;
    } finally {
      if (!ac.signal.aborted) setBusy(false);
      upload.current = null;
    }
  }
  return (
    <>
      <section className="vse-channel" aria-label={t("studio.mix.voice")}>
        <strong>{t("studio.mix.voice")}</strong>
        <Voiceover
          sound={sound}
          busy={busy}
          total={total}
          confirm={(blob, timing) => add(blob, "voiceover.wav", timing)}
          trim={(region, update) => <Trim region={region} total={total} change={update} />}
        />
        {voices.length >= studioVoiceoverLimit ? <span>{t("studio.mix.limit")}</span> : null}
        {voices.map((voice, index) => {
          const update = (r: StudioAudioRegion) => set({ ...mix, voiceovers: voices.with(index, r) });
          return (
            <Disclosure
              key={voice.path + voice.startMs}
              className={`vse-voice-${voice.startMs}`}
              bodyClassName="vs-stack"
              summary={audioInterval({ startMs: voice.startMs, endMs: studioAudioEnd(voice) }, locale)}
            >
              <Slider
                title={t("studio.mix.gain", { name: t("studio.mix.voice") })}
                min={-60}
                max={12}
                step={0.1}
                value={voice.gainDb ?? 0}
                change={(gainDb) => update({ ...voice, gainDb })}
              />
              <Fades region={voice} change={update} />
              <button
                type="button"
                className="btn sm"
                onClick={() => set({ ...mix, voiceovers: voices.toSpliced(index, 1) })}
              >
                {t("studio.mix.restoreDry")}
              </button>
            </Disclosure>
          );
        })}
      </section>
      <section className="vse-channel" data-mix-control="material" aria-label={t("studio.mix.material")}>
        <input
          type="file"
          hidden
          ref={input}
          accept="audio/*"
          onChange={(e) => {
            const file = e.currentTarget.files?.[0];
            e.currentTarget.value = "";
            if (file) void add(file, file.name);
          }}
        />
        <button type="button" className="btn" disabled={busy || total < 1} onClick={() => input.current?.click()}>
          {t(bed ? "studio.mix.relink" : "studio.mix.add")}
        </button>
        {bed ? (
          <>
            <strong>{bed.path.split("/").at(-1)}</strong>
            {sound.row?.bus === "background" ? (
              <AudioInterval row={sound.row} clock={sound.clock} at={sound.at} />
            ) : null}
            <Trim
              region={bed}
              total={total}
              change={(patch) => set({ ...mix, background: studioTrimAudio(bed, patch) })}
            />
            <Fades region={bed} change={(background) => set({ ...mix, background })} />
            <WizardToggleList>
              <WizardToggleRow
                icon="volume"
                title={t("studio.mix.duck")}
                checked={!!mix.ducking}
                onChange={(ducking) => set({ ...mix, ducking })}
              />
            </WizardToggleList>
            <button
              type="button"
              className="btn sm"
              disabled={busy}
              onClick={() => {
                if (sound.solo === "background") sound.setSolo(undefined);
                set({ ...mix, background: undefined, backgroundMuted: undefined, ducking: undefined });
              }}
            >
              {t("common.delete")}
            </button>
          </>
        ) : null}
      </section>
      {busy ? <span role="status">{t("studio.mix.importing")}</span> : null}
      {error ? <span role="alert">{error}</span> : null}
    </>
  );
}
