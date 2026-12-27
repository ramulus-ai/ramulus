import { type StudioAudioRegion, studioAudio } from "@ramulus/core";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { encodeWavPcm16, startStreamLevelMeter } from "../workbench/audio-wav.ts";
import type { SoundControls } from "./AudioInspector.tsx";
import { timecode } from "./timeline.ts";
import { type MicInput, microphoneInputs, microphoneIssue } from "./use-mic-preview.ts";

type Timing = Pick<StudioAudioRegion, "startMs" | "inMs" | "outMs" | "durationMs">;
type Draft = { samples: Float32Array; timing: Timing };

export function Voiceover({
  sound,
  confirm,
  total,
  busy,
  trim,
}: {
  sound: SoundControls;
  total: number;
  busy: boolean;
  confirm: (blob: Blob, timing: Timing) => Promise<boolean>;
  trim: (r: Timing, update: (r: Timing) => void) => ReactNode;
}) {
  const t = useT(),
    locale = useLocale();
  const [draft, setDraft] = useState<Draft>();
  const [preview, setPreview] = useState<{
    blob: Blob;
    url: string;
    silent: boolean;
    samples: Float32Array;
    from: number;
    to: number;
  }>();
  const [devices, setDevices] = useState<MicInput[]>([]);
  // Empty string is an explicit system default. A lost device needs a new choice.
  const { voiceoverDevice: device, setVoiceoverDevice: setDevice } = sound;
  const [phase, setPhase] = useState<"ready" | "pending" | "recording" | "decoding">("ready");
  const [error, setError] = useState<ReturnType<typeof microphoneIssue>>();
  const level = useRef<HTMLMeterElement>(null);
  const token = useRef(0);
  const release = useRef<(() => void) | undefined>(undefined);
  const stop = useRef<(() => void) | undefined>(undefined);
  const player = useRef<HTMLAudioElement>(null);
  const cancel = useCallback(() => {
    token.current++;
    release.current?.();
    release.current = undefined;
    stop.current = undefined;
    setPhase("ready");
  }, []);
  useEffect(() => cancel, [cancel]);
  useEffect(() => {
    if (sound.paused) {
      cancel();
      player.current?.pause();
    }
  }, [sound.paused, cancel]);
  useEffect(() => {
    // Enumeration only returns named inputs if permission is already granted.
    let revision = 0;
    const refresh = () => {
      const request = ++revision;
      void microphoneInputs()
        .then((inputs) => {
          if (request !== revision) return;
          setDevices(inputs);
          if (device && !inputs.some((d) => d.id === device)) {
            if (phase === "pending" || phase === "recording") cancel();
            setDevice(null);
            setError("studio.micLost");
          }
        })
        .catch(() => {});
    };
    refresh();
    navigator.mediaDevices?.addEventListener?.("devicechange", refresh);
    return () => {
      revision++;
      navigator.mediaDevices?.removeEventListener?.("devicechange", refresh);
    };
  }, [cancel, device, phase, setDevice]);
  const samples = draft?.samples;
  const from = draft?.timing.inMs,
    to = draft?.timing.outMs;
  const selected =
    preview && preview.samples === samples && preview.from === from && preview.to === to ? preview : undefined;
  useEffect(() => {
    if (!samples || from === undefined || to === undefined) {
      setPreview(undefined);
      return;
    }
    // Encode just the accepted interval for both local audition and import.
    // Do not upload discarded speech or re-encode the entire take while scrubbing.
    let url: string | undefined;
    const timer = setTimeout(() => {
      const rate = studioAudio.sampleRate;
      const interval = samples.subarray((from * rate) / 1000, (to * rate) / 1000);
      const blob = encodeWavPcm16(interval, rate);
      // A live device can still emit only zeros. Warn for the chosen interval
      // without preventing the operator from deliberately replacing speech with silence.
      const silent = !interval.some((sample) => Math.abs(sample) >= 1 / 32768);
      url = URL.createObjectURL(blob);
      setPreview({ samples, from, to, blob, url, silent });
    }, 120);
    return () => {
      clearTimeout(timer);
      if (url) URL.revokeObjectURL(url);
    };
  }, [samples, from, to]);

  const record = async () => {
    if (device === null) return;
    sound.stop();
    player.current?.pause();
    const startMs = Math.max(0, Math.min(total - 1, Math.round(sound.at())));
    cancel();
    setError(undefined);
    setPhase("pending");
    const generation = token.current;
    const live = () => token.current === generation;
    const lost = (error?: unknown) => {
      if (!live()) return;
      cancel();
      setError(microphoneIssue(error));
    };
    const disconnected = () => {
      if (!live()) return;
      // A replacement default input also needs an explicit choice.
      setDevice(null);
      lost();
    };
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          noiseSuppression: false,
          autoGainControl: false,
          echoCancellation: false,
          ...(device ? { deviceId: { exact: device } } : {}),
        },
        video: false,
      });
      const mic = stream.getAudioTracks()[0];
      const close = () => {
        mic?.removeEventListener("ended", disconnected);
        for (const track of stream.getTracks()) track.stop();
      };
      if (!live()) return close();
      release.current = close;
      const actual = mic?.getSettings?.().deviceId;
      if (
        !mic ||
        mic.readyState !== "live" ||
        mic.enabled === false ||
        mic.muted ||
        (device && actual && actual !== device)
      )
        return disconnected();
      mic.addEventListener("ended", disconnected);
      const recorder = new MediaRecorder(stream);
      const parts: Blob[] = [];
      const meter = startStreamLevelMeter(stream, (value) => {
        if (level.current) level.current.value = value;
      });
      const end = () => {
        if (recorder.state === "recording") recorder.stop();
      };
      stop.current = end;
      const timer = setTimeout(end, Math.min(total - startMs, 300_000));
      release.current = () => {
        clearTimeout(timer);
        end();
        meter?.();
        close();
      };
      recorder.onerror = lost;
      recorder.ondataavailable = (e) => {
        if (live() && e.data.size) parts.push(e.data);
      };
      recorder.onstop = async () => {
        if (!live()) return;
        release.current?.();
        release.current = undefined;
        setPhase("decoding");
        try {
          // WebM live captures often lack duration metadata. Store seekable
          // unprocessed WAV in the library only after the operator confirms.
          const raw = await new Blob(parts, { type: recorder.mimeType }).arrayBuffer();
          const pcm = await new OfflineAudioContext(1, 1, studioAudio.sampleRate).decodeAudioData(raw);
          if (!live()) return;
          const durationMs = Math.floor(pcm.duration * 1000);
          if (durationMs < 1) return lost();
          setDraft({
            samples: pcm.getChannelData(0),
            timing: { startMs, inMs: 0, outMs: Math.min(total - startMs, durationMs), durationMs },
          });
          setPhase("ready");
        } catch {
          lost();
        }
      };
      recorder.start();
      setPhase("recording");
    } catch (error) {
      if (error instanceof DOMException && (error.name === "NotFoundError" || error.name === "OverconstrainedError"))
        return disconnected();
      lost(error);
    }
  };
  const inputError = device === null ? "studio.mix.reselectMic" : error;
  return (
    <>
      {devices.length || device === null ? (
        <label>
          {t("studio.mix.input")}
          <select
            className="input"
            disabled={busy || phase !== "ready"}
            value={device ?? "default"}
            onChange={(e) => {
              setError(undefined);
              setDevice(e.currentTarget.value);
            }}
          >
            {device === null ? (
              <option value="default" disabled>
                {t("studio.mix.selectMic")}
              </option>
            ) : null}
            <option value="">{t("studio.mix.defaultInput")}</option>
            {devices.map((d) => (
              <option value={d.id} key={d.id}>
                {d.label}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      {inputError ? <span role="alert">{t(inputError)}</span> : null}
      {phase === "ready" ? (
        <button
          type="button"
          className="btn sm"
          disabled={busy || sound.paused || !total || device === null}
          onClick={() => void record()}
        >
          {t("studio.mix.record")}
        </button>
      ) : (
        <>
          {phase === "recording" ? (
            <>
              <meter ref={level} min={0} max={1} value={0} aria-label={t("studio.mic")} />
              <button className="btn" type="button" onClick={() => stop.current?.()}>
                {t("studio.mix.finish")}
              </button>
            </>
          ) : (
            <span role="status">{t("studio.mix.preparing")}</span>
          )}
          <button className="btn sm" type="button" onClick={cancel}>
            {t("common.cancel")}
          </button>
        </>
      )}
      {draft && phase === "ready" ? (
        <>
          <audio controls src={selected?.url} ref={player} onPlay={sound.stop}>
            <track kind="captions" />
          </audio>
          {trim(draft.timing, (timing) => setDraft({ ...draft, timing }))}
          {selected?.silent ? <span role="alert">{t("studio.silent_audio")}</span> : null}
          <span>
            {t("studio.mix.confirmHint", {
              start: timecode(draft.timing.startMs, locale, "ms"),
              end: timecode(draft.timing.startMs + draft.timing.outMs - draft.timing.inMs, locale, "ms"),
            })}
          </span>
          <div className="vs-row">
            <button className="btn sm" type="button" disabled={busy} onClick={() => setDraft(undefined)}>
              {t("common.cancel")}
            </button>
            <button
              className="btn sm"
              type="button"
              disabled={!selected || busy || draft.timing.startMs + draft.timing.outMs - draft.timing.inMs > total}
              onClick={async () => {
                if (!selected) return;
                player.current?.pause();
                const length = selected.to - selected.from;
                if (
                  await confirm(selected.blob, {
                    startMs: draft.timing.startMs,
                    inMs: 0,
                    outMs: length,
                    durationMs: length,
                  })
                )
                  setDraft(undefined);
              }}
            >
              {t("studio.mix.confirm")}
            </button>
          </div>
        </>
      ) : null}
    </>
  );
}
