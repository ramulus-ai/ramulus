import {
  type StudioAudioBus,
  type StudioAudioPlan,
  type StudioAudioWindow,
  studioAudio,
  studioFadeGain,
} from "@ramulus/core";
import dynamicsUrl from "./studio-dynamics.js?url&no-inline";

export type MonitorBus = StudioAudioBus | "output";
export function createMixMonitor() {
  const listeners = new Set<() => void>();
  const quiet = { primary: 0, system: 0, background: 0, output: 0 };
  let levels = quiet;
  return {
    read: () => levels,
    subscribe: (fn: () => void) => {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    publish(next = quiet) {
      if (next === levels) return;
      levels = next;
      for (const fn of listeners) fn();
    },
  };
}
export type MixMonitor = ReturnType<typeof createMixMonitor>;

export type MixSource = {
  bus: StudioAudioBus;
  window?: StudioAudioWindow;
  element: HTMLMediaElement;
};

function tapBuffer(context: BaseAudioContext) {
  const { click: c, sampleRate } = studioAudio;
  const buffer = context.createBuffer(1, Math.round(sampleRate * c.duration), sampleRate);
  const pcm = buffer.getChannelData(0);
  for (let i = 0; i < pcm.length; i++) {
    const t = i / sampleRate;
    pcm[i] =
      c.level * Math.exp(-c.decay * t) * (Math.sin(2 * Math.PI * c.low * t) + Math.sin(2 * Math.PI * c.high * t));
  }
  return buffer;
}

function setWindow(gain: AudioParam, w: StudioAudioWindow, at: number, now: number) {
  if (at >= w.toMs) return;
  const { region: r } = w;
  const length = r.outMs - r.inMs;
  const when = (ms: number) => now + (ms - at) / 1000;
  const begin = Math.max(w.fromMs, at);
  const offset = w.offsetMs + begin - w.fromMs;
  const end = w.offsetMs + w.toMs - w.fromMs;
  gain.setValueAtTime(w.gain * studioFadeGain(r, offset), when(begin));
  for (const pos of [r.fadeInMs ?? 0, length - (r.fadeOutMs ?? 0), end]) {
    if (pos <= offset || pos > end) continue;
    gain.linearRampToValueAtTime(w.gain * studioFadeGain(r, pos), when(w.fromMs + pos - w.offsetMs));
  }
  gain.setValueAtTime(0, when(w.toMs));
}

// One graph per mounted editor, never a simultaneous direct element route.
// Keep the master analyser upstream of the device so measurements and
// peak warnings are independent of the user's speaker volume.
export class StudioMixer {
  readonly context: AudioContext;
  readonly output: AnalyserNode;
  private readonly meters: Record<MonitorBus, AnalyserNode>;
  private readonly inputs: Record<StudioAudioBus, GainNode>;
  private readonly levels: Record<StudioAudioBus, GainNode>;
  private readonly media = new WeakMap<HTMLMediaElement, GainNode>();
  private readonly taps = new Set<AudioBufferSourceNode>();
  private readonly monitor: MixMonitor;
  private readonly samples = new Float32Array(4096);
  private gate: AudioWorkletNode | undefined;
  private compressor: AudioWorkletNode | undefined;
  private loading: Promise<void> | undefined;
  private lastRead = -Infinity;
  private tap: AudioBuffer | undefined;

  constructor(context: AudioContext, monitor: MixMonitor) {
    this.context = context;
    this.monitor = monitor;
    const gains = () => ({
      primary: context.createGain(),
      system: context.createGain(),
      background: context.createGain(),
    });
    this.inputs = gains();
    this.levels = gains();
    this.output = context.createAnalyser();
    this.meters = {
      primary: context.createAnalyser(),
      system: context.createAnalyser(),
      background: context.createAnalyser(),
      output: this.output,
    };
    this.output.fftSize = this.samples.length;
    this.output.connect(context.destination);
    for (const key of ["primary", "system", "background"] as const) {
      const input = this.inputs[key],
        level = this.levels[key],
        meter = this.meters[key];
      meter.fftSize = this.samples.length;
      level.connect(meter);
      meter.connect(this.output);
      input.connect(level);
    }
  }

  private releaseProcessor(key: "gate" | "compressor") {
    const node = this[key];
    if (!node) return;
    this[key] = undefined;
    node.onprocessorerror = null;
    node.disconnect();
    node.port.close();
  }

  async prepare(plan: StudioAudioPlan, fail: () => void) {
    const ac = this.context;
    if (ac.state !== "running") await ac.resume();
    if (!plan.denoise && !plan.ducking) return;
    this.loading ??= ac.audioWorklet.addModule(dynamicsUrl).catch((error) => {
      this.loading = undefined;
      throw error;
    });
    await this.loading;
    if (ac.state === "closed") return;
    const dynamics = (gate: boolean) => {
      const node = new AudioWorkletNode(ac, "ramulus-studio-dynamics", {
        numberOfInputs: gate ? 1 : 2,
        numberOfOutputs: 1,
        outputChannelCount: [2],
        processorOptions: gate ? studioAudio.gate : studioAudio.duck,
      });
      // A failed worklet always outputs silence. Retry needs a new node
      // on the same context so the existing media element sources survive.
      const key = gate ? "gate" : "compressor";
      node.onprocessorerror = () => {
        if (this[key] !== node) return;
        this.releaseProcessor(key);
        fail();
      };
      return node;
    };
    this.gate ??= dynamics(true);
    this.compressor ??= dynamics(false);
  }

  private route(plan: StudioAudioPlan, solo?: StudioAudioBus) {
    const { primary, background: bed } = this.inputs;
    const { primary: voice, background } = this.levels;
    primary.disconnect();
    bed.disconnect();
    this.gate?.disconnect();
    this.compressor?.disconnect();
    // The primary also keys the compressor. Disconnect the previous key
    // before reconnecting so multiple edits cannot double its amplitude.
    voice.disconnect();
    voice.connect(this.meters.primary);
    if (plan.denoise && this.gate) primary.connect(this.gate).connect(voice);
    else primary.connect(voice);
    if (plan.ducking && this.compressor) {
      bed.connect(this.compressor, 0, 0);
      voice.connect(this.compressor, 0, 1);
      this.compressor.connect(background);
    } else bed.connect(background);
    voice.gain.value = solo && solo !== "primary" ? 0 : plan.primaryGain;
    background.gain.value = solo && solo !== "background" ? 0 : 1;
    this.levels.system.gain.value = solo && solo !== "system" ? 0 : plan.systemGain;
  }

  detach(element: HTMLMediaElement) {
    this.media.get(element)?.disconnect();
    element.muted = true;
  }

  schedule(plan: StudioAudioPlan, sources: MixSource[], at: number, solo?: StudioAudioBus) {
    this.cancelTaps();
    this.route(plan, solo);
    const now = this.context.currentTime;
    for (const { element, window: w, bus } of sources) {
      let input = this.media.get(element);
      if (!input) {
        input = this.context.createGain();
        this.context.createMediaElementSource(element).connect(input);
        this.media.set(element, input);
      }
      input.disconnect();
      input.connect(this.inputs[bus]);
      const gain = input.gain;
      gain.cancelScheduledValues(now);
      gain.setValueAtTime(0, now);
      // Muted narration must not open the gate across the next cut.
      if (bus === "primary" && !plan.primaryGain) continue;
      if (w) setWindow(gain, w, at, now);
      else if (at < plan.lengthMs) {
        gain.setValueAtTime(1, now);
        if (bus === "primary")
          for (const v of plan.voiceovers) {
            if (v.toMs <= at) continue;
            gain.setValueAtTime(0, now + Math.max(0, v.fromMs - at) / 1000);
            gain.setValueAtTime(1, now + (v.toMs - at) / 1000);
          }
        gain.setValueAtTime(0, now + (plan.lengthMs - at) / 1000);
      }
      element.muted = false;
    }
    if (solo) return;
    for (const ms of plan.taps) {
      if (ms < at) continue;
      const source = this.context.createBufferSource();
      this.tap ??= tapBuffer(this.context);
      source.buffer = this.tap;
      source.connect(this.output);
      source.onended = () => {
        source.disconnect();
        this.taps.delete(source);
      };
      this.taps.add(source);
      source.start(now + (ms - at) / 1000);
      source.stop(now + (plan.lengthMs - at) / 1000);
    }
  }

  private cancelTaps() {
    for (const tap of this.taps) {
      tap.stop();
      tap.disconnect();
    }
    this.taps.clear();
  }

  pause() {
    this.cancelTaps();
    this.monitor.publish();
  }
  sample() {
    if (this.context.currentTime - this.lastRead < 0.06) return;
    this.lastRead = this.context.currentTime;
    const levels = { primary: 0, system: 0, background: 0, output: 0 };
    for (const bus of ["primary", "system", "background", "output"] as const) {
      const meter = this.meters[bus];
      meter.getFloatTimeDomainData(this.samples);
      let peak = 0;
      for (const sample of this.samples) peak = Math.max(peak, Math.abs(sample));
      levels[bus] = peak;
    }
    this.monitor.publish(levels);
  }
  dispose() {
    this.pause();
    this.releaseProcessor("gate");
    this.releaseProcessor("compressor");
    this.output.disconnect();
    void this.context.close();
  }
}
