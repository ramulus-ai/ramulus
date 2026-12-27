import { useCallback, useEffect, useRef, useState } from "react";
import { isStudioDesktop } from "./camera.ts";
import { recorder } from "./float.ts";

export type MicInput = { id: string; label: string };

export async function microphoneInputs() {
  const devices = await navigator.mediaDevices.enumerateDevices();
  return devices
    .filter(
      (d) =>
        d.kind === "audioinput" && d.deviceId && d.label && d.deviceId !== "default" && d.deviceId !== "communications",
    )
    .slice(0, 128)
    .map(({ deviceId: id, label }) => ({ id, label }));
}

export function microphoneIssue(error?: unknown) {
  const name = error && typeof error === "object" && "name" in error ? error.name : "";
  return name === "NotAllowedError" || name === "SecurityError" ? "studio.mix.micDenied" : "studio.micLost";
}

export function useMicPreview(onError: (issue: ReturnType<typeof microphoneIssue>) => void, selectable = false) {
  const [inputs, setInputs] = useState<MicInput[]>([]);
  const [id, setId] = useState("");
  const current = useRef<MediaStreamTrack | undefined>(undefined);
  const [enabled, setEnabled] = useState(false);
  const [label, setLabel] = useState("");
  const [pending, setPending] = useState(false);
  const meter = useRef<HTMLMeterElement>(null);
  const generation = useRef(0);
  const cleanup = useRef<() => void>(() => {});
  const close = useCallback(() => {
    generation.current++;
    current.current = undefined;
    cleanup.current();
    cleanup.current = () => {};
  }, []);
  useEffect(() => close, [close]);
  const end = useCallback(() => {
    close();
    setEnabled(false);
    setPending(false);
  }, [close]);
  const toggle = async (checked: boolean, deviceId = "") => {
    end();
    if (!checked) return;
    const token = generation.current;
    if (!isStudioDesktop()) return setEnabled(true);
    setPending(true);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: deviceId ? { deviceId: { exact: deviceId } } : true,
        video: false,
      });
      const stop = () => {
        for (const track of stream.getTracks()) track.stop();
      };
      if (token !== generation.current) {
        stop();
        return;
      }
      cleanup.current = stop;
      const mic = stream.getAudioTracks()[0];
      if (!mic || mic.readyState !== "live" || mic.enabled === false) throw Error();
      current.current = mic;
      const lost = () => {
        if (token !== generation.current) return;
        end();
        setId("");
        onError("studio.micLost");
      };
      mic.addEventListener("ended", lost);
      let revision = 0;
      const actualId = mic.getSettings?.().deviceId;
      if (deviceId && actualId && actualId !== deviceId) return lost();
      const refresh = async () => {
        const request = ++revision;
        const list = await microphoneInputs().catch(() => []);
        if (token !== generation.current || request !== revision) return;
        if (
          deviceId &&
          (!list.some((input) => input.id === deviceId && input.label === mic.label) ||
            list.filter((input) => input.label === mic.label).length !== 1)
        )
          return lost();
        if (
          !deviceId &&
          actualId &&
          actualId !== "default" &&
          actualId !== "communications" &&
          !list.some((input) => input.id === actualId)
        )
          return lost();
        setInputs(list);
      };
      if (selectable) {
        await refresh();
        if (token !== generation.current) return;
        navigator.mediaDevices.addEventListener("devicechange", refresh);
        cleanup.current = () => {
          navigator.mediaDevices.removeEventListener("devicechange", refresh);
          stop();
        };
      }
      const release = cleanup.current;
      const context = new AudioContext();
      cleanup.current = () => {
        release();
        void context.close();
      };
      if (context.state === "suspended") await context.resume();
      if (token !== generation.current) return;
      if (context.state === "closed" || context.state === "suspended" || mic.readyState !== "live") throw Error();
      const analyser = context.createAnalyser();
      analyser.fftSize = 1024;
      const source = context.createMediaStreamSource(stream);
      source.connect(analyser);
      const samples = new Float32Array(analyser.fftSize);
      const id = setInterval(() => {
        if (!meter.current) return;
        analyser.getFloatTimeDomainData(samples);
        let power = 0;
        for (const n of samples) power += n * n;
        meter.current.value = Math.min(1, Math.sqrt(power / samples.length) * 6);
        recorder()?.meter?.(meter.current.value);
      }, 100);
      cleanup.current = () => {
        clearInterval(id);
        source.disconnect();
        release();
        void context.close();
      };
      setId(deviceId);
      setLabel(mic.label);
      setEnabled(true);
    } catch (error) {
      if (token === generation.current) {
        end();
        setId("");
        onError(microphoneIssue(error));
      }
    } finally {
      if (token === generation.current) setPending(false);
    }
  };
  return {
    meter,
    inputs,
    id,
    live: () =>
      !isStudioDesktop() ||
      (current.current?.readyState === "live" && current.current.enabled !== false && !current.current.muted),
    label: enabled ? label : "",
    enabled,
    pending,
    toggle,
    end,
  };
}
