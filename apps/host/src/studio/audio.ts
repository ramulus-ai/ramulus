import {
  type StudioAudioWindow,
  type StudioClip,
  type StudioTake,
  type StudioTimeline,
  studioAudio,
  studioAudioPlan,
  studioGain,
  studioMixDynamics,
} from "@ramulus/core";

export interface AudioPart {
  clip: StudioClip;
  startMs: number;
  samples: number;
  file: string;
  status?: "audible" | "muted" | "absent";
}

interface Graph {
  input(path: string, startMs: number): string;
  add(source: string, filter: string): string;
  filters: string[];
}

const { sampleRate, gate, duck, click } = studioAudio;
export const audioSamples = (ms: number) => Math.round((ms * sampleRate) / 1000);
export const fitAudio = (count: number) =>
  `apad=whole_len=${count},atrim=end_sample=${count},asettb=1/${sampleRate},asetpts=N`;
const dynamics = (d: typeof gate | typeof duck) =>
  `threshold=${d.threshold}:ratio=${d.ratio}:attack=${d.attack}:release=${d.release}:knee=1:detection=peak:link=maximum`;

// Give each part the same stream order, including silent and muted parts.
// The muxer can then concatenate the PCM without resetting either envelope.
function audioBuses({ mix }: StudioTimeline) {
  const { denoise, ducking } = studioMixDynamics(mix);
  return { separate: denoise || ducking, denoise, ducking };
}

export function audioOutputMaps(timeline: StudioTimeline) {
  const { separate, ducking } = audioBuses(timeline);
  return ["-map", "[a]", ...(separate ? ["-map", "[narration]"] : []), ...(ducking ? ["-map", "[bed]"] : [])];
}

// Apply dynamics on the programme clock in both loudness passes. All input
// timestamps are rebuilt from samples, including clips with fractional cuts.
export function programmeAudio(timeline: StudioTimeline, input: number, tail: string) {
  const { separate, ducking, denoise } = audioBuses(timeline);
  if (!separate) return ["-map", `${input}:a:0`, "-af", tail];
  const { mix } = timeline;
  const clock = `asettb=1/${sampleRate},asetpts=N`;
  const volume = mix?.mode === "custom" ? studioGain(mix.primaryDb) : 1;
  const reduce = denoise ? `,agate=${dynamics(gate)}:range=${gate.range}` : "";
  const graph = [
    `[${input}:a:0]${clock}[rest]`,
    `[${input}:a:1]${clock}${reduce},volume=${volume}${ducking ? ",asplit[key]" : ""}[voice]`,
  ];
  if (ducking) {
    graph.push(`[${input}:a:2]${clock}[bed]`, `[bed][key]sidechaincompress=${dynamics(duck)}[lowered]`);
  }
  graph.push(`[rest][voice]${ducking ? "[lowered]" : ""}amix=inputs=${ducking ? 3 : 2}:normalize=0,${tail}[mixed]`);
  return ["-filter_complex", graph.join(";"), "-map", "[mixed]"];
}

// Graph inputs have already been scoped by StudioStore. Never put a filename,
// asset identifier or any user text into a filter expression.
export function audioGraph(
  g: Graph,
  part: AudioPart,
  take: StudioTake,
  timeline: StudioTimeline,
  clicks: readonly { ms: number }[],
  files?: ReadonlyMap<string, string>,
) {
  const { clip, startMs } = part;
  const plan = studioAudioPlan(timeline, take, clip, startMs, clicks);
  const pad = fitAudio(part.samples);
  // Quantize absolute edges once. A rate change can place a cut between two
  // samples. Both the dry mute and its replacement must use the same edge.
  const start = audioSamples(startMs);
  const localSample = (ms: number) => audioSamples(startMs + ms) - start;
  const sampleWindow = (w: StudioAudioWindow) => ({ ...w, from: localSample(w.fromMs), to: localSample(w.toMs) });
  const voiceovers = plan.voiceovers.map(sampleWindow).filter((w) => w.from < w.to);
  const background = plan.background && sampleWindow(plan.background);
  const audio = (src: string, length: number, speed = 1) => {
    const chain = [
      `atrim=start=0:end=${length / 1000}`,
      // Web Audio duplicates mono into both speakers. FFmpeg's default
      // mono-to-stereo matrix would attenuate one mono track by 3 dB.
      "aformat=sample_fmts=fltp",
      "pan=stereo|c0=FL+FC+0.707*BL+0.707*SL|c1=FR+FC+0.707*BR+0.707*SR",
      `aresample=${sampleRate}:first_pts=0`,
      "asetpts=PTS-STARTPTS",
    ];
    let rate = speed;
    while (rate > 2) {
      chain.push("atempo=2");
      rate /= 2;
    }
    while (rate < 0.5) {
      chain.push("atempo=0.5");
      rate *= 2;
    }
    if (rate !== 1) chain.push(`atempo=${rate}`);
    return g.add(src, chain.join(","));
  };
  const region = (w: ReturnType<typeof sampleWindow>) => {
    const path = files?.get(w.region.path);
    if (!path) throw new Error("studio_audio_unavailable");
    const { inMs, outMs, fadeInMs, fadeOutMs, fadeInRamp: head, fadeOutRamp: tail } = w.region;
    const length = w.to - w.from;
    const offset = start + w.from - audioSamples(w.region.startMs);
    const sourceMs = ((audioSamples(inMs) + offset) * 1000) / sampleRate;
    const source = audio(`${g.input(path, sourceMs)}:a:0`, (length * 1000) / sampleRate);
    const offsetMs = (offset * 1000) / sampleRate;
    const gain = [String(w.gain)];
    if (fadeInMs) gain.push(`clip((t*1000+${offsetMs + (head?.offsetMs ?? 0)})/${head?.durationMs ?? fadeInMs},0,1)`);
    if (fadeOutMs) {
      const remaining = outMs - inMs - offsetMs + (tail?.offsetMs ?? 0);
      gain.push(`clip((${remaining}-t*1000)/${tail?.durationMs ?? fadeOutMs},0,1)`);
    }
    // Resampling can add a final sample. Keep it out of the following dry interval.
    return g.add(source, `atrim=end_sample=${length},aeval='val(ch)*${gain.join("*")}':c=same,adelay=${w.from}S:all=1`);
  };
  const mix = (channels: string[]) =>
    channels.length === 1
      ? channels[0]
      : channels.length
        ? g.add(channels.join("]["), `amix=inputs=${channels.length}:duration=longest:normalize=0`)
        : undefined;
  const { separate, ducking } = audioBuses(timeline);
  const channels: string[] = [];
  let primary: string | undefined;
  if (plan.primaryGain) {
    const narration: string[] = [];
    if (plan.sources.primary) {
      const src = plan.sources.embedded ? "0" : g.input(plan.sources.primary, clip.startMs);
      let dry = audio(`${src}:a:0`, clip.endMs - clip.startMs, clip.rate);
      if (voiceovers.length) {
        const replace = voiceovers.map((w) => `gte(n,${w.from})*lt(n,${w.to})`);
        dry = g.add(dry, `aeval='val(ch)*not(${replace.join("+")})':c=same`);
      }
      narration.push(dry);
    }
    narration.push(...voiceovers.map(region));
    primary = mix(narration);
    if (primary && !separate) channels.push(g.add(primary, `volume=${plan.primaryGain}`));
  }
  if (plan.sources.system && plan.systemGain) {
    const src = plan.sources.system === take.screen ? "0" : g.input(plan.sources.system, clip.startMs);
    const system = audio(`${src}:a:0`, clip.endMs - clip.startMs, clip.rate);
    channels.push(g.add(system, `volume=${plan.systemGain}`));
  }
  const bed = background && background.from < background.to ? region(background) : undefined;
  if (bed && !ducking) channels.push(bed);
  for (const [i, ms] of plan.taps.entries()) {
    const wave = `${click.level}*exp(-${click.decay}*t)*(sin(2*PI*${click.low}*t)+sin(2*PI*${click.high}*t))`;
    g.filters.push(
      `aevalsrc='${wave}':s=${sampleRate}:d=${click.duration},adelay=${localSample(ms)}S:all=1,pan=stereo|c0=c0|c1=c0[tap${i}]`,
    );
    channels.push(`tap${i}`);
  }
  const sum = mix(channels);
  // All streams must have the exact same number of samples. Keep floating
  // point through concatenation, including boosts above full scale.
  function output(source: string | undefined, name: string) {
    const input = source ? `[${source}]` : `anullsrc=r=${sampleRate}:cl=stereo,`;
    g.filters.push(`${input}${pad}[${name}]`);
  }
  output(sum, "a");
  if (separate) output(primary, "narration");
  if (ducking) output(bed, "bed");
  return sum || primary || bed ? "audible" : clip.muted || plan.hasSource ? "muted" : "absent";
}
