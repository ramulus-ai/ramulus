import {
  type StudioAudioBus,
  type StudioAudioWindow,
  type StudioClip,
  type StudioTake,
  type StudioTimeline,
  studioAudio,
  studioAudioPlan,
} from "@ramulus/core";
import { type RefObject, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { type MixMonitor, type MixSource, StudioMixer } from "./audio-mixer.ts";
import { MediaRetry, useStudioMedia } from "./studio-media.tsx";

type Input = Omit<MixSource, "element"> & { key: string; path: string };
type Mounted = { element: HTMLAudioElement; playable: boolean; fail: () => void };
type Register = (key: string, track: Mounted) => () => void;

function Track({
  workspace,
  path,
  id,
  register,
  stop,
  playing,
  label,
}: {
  workspace: string;
  path: string;
  id: string;
  register: Register;
  stop: () => void;
  playing: boolean;
  label: string;
}) {
  const media = useStudioMedia(workspace, path, "track");
  const audio = useRef<HTMLAudioElement>(null);
  const [loaded, setLoaded] = useState<string>();
  useLayoutEffect(() => {
    const element = audio.current;
    if (element && media?.fail)
      return register(id, { element, playable: loaded === media.url || element.readyState >= 2, fail: media.fail });
  }, [register, id, media, loaded]);
  useEffect(() => {
    if (playing && media?.error) stop();
  }, [media?.error, stop, playing]);
  if (media?.error) return <MediaRetry media={media} label={label} />;
  return media?.url ? (
    <audio
      ref={audio}
      crossOrigin="anonymous"
      muted
      preload="auto"
      src={media.url}
      onCanPlay={() => setLoaded(media.url)}
      onError={media.fail}
    >
      <track kind="captions" />
    </audio>
  ) : null;
}

export function usePreviewAudio({
  workspace,
  video,
  take,
  clip,
  timeline,
  startMs,
  clicks,
  index,
  monitor,
  solo,
  playing,
  setPlaying,
}: {
  workspace: string;
  video: RefObject<HTMLVideoElement | null>;
  take: StudioTake;
  clip: StudioClip;
  timeline: StudioTimeline;
  startMs: number;
  clicks: readonly { ms: number }[] | undefined;
  index: number;
  monitor: MixMonitor;
  solo: StudioAudioBus | undefined;
  playing: boolean;
  setPlaying: (value: boolean) => void;
}) {
  const t = useT(),
    locale = useLocale();
  const { mix, clickSound } = timeline;
  const plan = useMemo(
    () => studioAudioPlan({ mix, clickSound }, take, clip, startMs, clicks),
    [mix, clickSound, take, clip, startMs, clicks],
  );
  const inputs = useMemo(() => {
    const list: Input[] = [];
    const { primary, embedded, system } = plan.sources;
    if (primary && !embedded) list.push({ key: "mic", path: primary, bus: "primary" });
    if (system && system !== take.screen) list.push({ key: "system", path: system, bus: "system" });
    const add = (w: StudioAudioWindow, bus: StudioAudioBus) =>
      list.push({
        key: bus === "background" ? bus : `${bus}-${w.region.startMs}`,
        path: w.region.path,
        bus,
        window: w,
      });
    for (const window of plan.voiceovers) add(window, "primary");
    if (plan.background) add(plan.background, "background");
    return list;
  }, [plan, take.screen]);
  const [mounted, setMounted] = useState(new Map<string, Mounted>());
  const mixer = useRef<StudioMixer | null>(null);
  const register = useCallback<Register>((key, track) => {
    setMounted((m) => new Map(m).set(key, track));
    return () => {
      track.element.pause();
      mixer.current?.detach(track.element);
      setMounted((m) => {
        const next = new Map(m);
        next.delete(key);
        return next;
      });
    };
  }, []);
  const stop = useCallback(() => setPlaying(false), [setPlaying]);
  const [prepared, setPrepared] = useState<"basic" | "dynamics">();
  const [failed, setFailed] = useState(false);
  const fail = useCallback(() => {
    stop();
    setPrepared(undefined);
    setFailed(true);
  }, [stop]);
  const sources = useMemo(
    () =>
      inputs.flatMap((input) => {
        const track = mounted.get(input.key);
        return track ? [{ ...input, ...track }] : [];
      }),
    [inputs, mounted],
  );
  const needsAudio = !!(plan.sources.primary || plan.sources.system || inputs.length || plan.taps.length);
  const ready =
    !failed &&
    sources.length === inputs.length &&
    sources.every((s) => s.playable) &&
    (!needsAudio || (prepared && (!(plan.denoise || plan.ducking) || prepared === "dynamics")));
  useEffect(() => {
    if (!playing || !needsAudio || failed) return;
    let live = true;
    async function prepare() {
      mixer.current ??= new StudioMixer(new AudioContext({ sampleRate: studioAudio.sampleRate }), monitor);
      const graph = mixer.current;
      await graph.prepare(plan, fail);
      if (live) setPrepared((old) => (old === "dynamics" || plan.denoise || plan.ducking ? "dynamics" : "basic"));
    }
    void prepare().catch(() => {
      if (live) fail();
    });
    return () => {
      live = false;
    };
  }, [playing, needsAudio, failed, monitor, plan, fail]);

  useEffect(
    () => () => {
      mixer.current?.dispose();
      mixer.current = null;
    },
    [],
  );

  // Keep the video decoder running through live fader, solo and mute changes.
  // A new clock origin (seek, buffer, clip change) cancels pending click nodes
  // and reschedules ramps relative to the actual resumed media time.
  const syncRef = useRef<((el: HTMLVideoElement, hold: boolean) => void) | undefined>(undefined);
  const sync = useCallback((el: HTMLVideoElement, hold: boolean) => syncRef.current?.(el, hold), []);
  const held = useRef(true);
  useLayoutEffect(() => {
    let origin: number | undefined;
    const update = (el: HTMLVideoElement, hold: boolean) => {
      held.current = hold;
      const at = (el.currentTime * 1000 - clip.startMs) / clip.rate;
      const graph = mixer.current;
      if (hold) {
        origin = undefined;
        graph?.pause();
      } else if (graph && ready) {
        const now = graph.context.currentTime * 1000;
        if (origin === undefined || Math.abs(now - at - origin) > 65) {
          origin = now - at;
          const routes: MixSource[] = [...sources];
          if (plan.sources.embedded || plan.sources.system === take.screen) {
            routes.push({ bus: plan.sources.embedded ? "primary" : "system", element: el });
          } else graph.detach(el);
          try {
            graph.schedule(plan, routes, Math.max(0, at), solo);
          } catch {
            fail();
            return;
          }
        }
        graph.sample();
      }
      for (const { element: input, window: w, fail } of sources) {
        // Seeking every paused soundtrack needlessly issues a Range read per
        // pointer sample. Align to the held video once playback is requested.
        if (hold && !playing && el.paused) {
          if (!input.paused) input.pause();
          continue;
        }
        const time = w ? (w.sourceMs + at - w.fromMs) / 1000 : el.currentTime;
        const active = !w || (at >= w.fromMs && at < w.toMs);
        if (!active || time < 0 || time >= input.duration) {
          input.pause();
          continue;
        }
        const rate = w ? 1 : clip.rate;
        if (
          (hold || !input.seeking) &&
          Math.abs(time - input.currentTime) > (hold ? 0.0005 : 0.055 * Math.min(rate, 1))
        )
          input.currentTime = time;
        if (input.playbackRate !== rate) input.playbackRate = rate;
        input.preservesPitch = true;
        if (hold) input.pause();
        else if (input.paused)
          void input.play().catch((e) => {
            if (e?.name !== "AbortError") fail();
          });
      }
    };
    syncRef.current = update;
    if (video.current && ready && playing)
      update(video.current, held.current || video.current.paused || video.current.seeking);
    return () => {
      syncRef.current = undefined;
    };
  }, [ready, playing, plan, solo, sources, take.screen, clip, video, fail]);

  const label = t("studio.edit.segment", { n: (index + 1).toLocaleString(locale) });
  return {
    ready,
    sync,
    tracks: (
      <>
        {inputs.map((input) => (
          <Track
            key={input.key + input.path}
            workspace={workspace}
            path={input.path}
            id={input.key}
            register={register}
            stop={stop}
            playing={playing}
            label={
              label +
              " · " +
              t(
                input.bus === "system"
                  ? "studio.mix.system"
                  : input.bus === "background"
                    ? "studio.mix.background"
                    : input.window
                      ? "studio.mix.voice"
                      : "studio.mic",
              )
            }
          />
        ))}
        {failed ? (
          <MediaRetry
            media={{
              error: t("studio.mix.playbackError"),
              retry: () => {
                setFailed(false);
                setPlaying(true);
              },
            }}
            label={label}
          />
        ) : null}
      </>
    ),
  };
}
