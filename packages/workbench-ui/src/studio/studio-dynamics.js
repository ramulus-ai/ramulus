/* global AudioWorkletProcessor, registerProcessor, sampleRate */

// Peak-linked stereo envelope. The gate expands quiet input downwards,
// the compressor follows the primary input on its second (sidechain) port.
// Studio's FFmpeg filters use the same hard knee, ratio and time constants.
class StudioDynamics extends AudioWorkletProcessor {
  constructor({ processorOptions: settings }) {
    super();
    this.settings = settings;
    this.envelope = 0;
    this.attack = Math.min(1, 4000 / (sampleRate * settings.attack));
    this.release = Math.min(1, 4000 / (sampleRate * settings.release));
  }
  process(inputs, outputs) {
    const signal = inputs[0],
      output = outputs[0];
    const { range, threshold, ratio } = this.settings;
    const key = range ? signal : inputs[1];
    let envelope = this.envelope;
    for (let i = 0; i < output[0].length; i++) {
      const peak = Math.max(Math.abs(key[0]?.[i] ?? 0), Math.abs(key[1]?.[i] ?? 0));
      envelope += (peak - envelope) * (peak > envelope ? this.attack : this.release);
      let gain = 1;
      if (range && envelope < threshold) gain = Math.max(range, (envelope / threshold) ** (ratio - 1));
      if (!range && envelope > threshold) gain = (threshold / envelope) ** (1 - 1 / ratio);
      for (let ch = 0; ch < output.length; ch++) output[ch][i] = (signal[ch]?.[i] ?? signal[0]?.[i] ?? 0) * gain;
    }
    this.envelope = envelope;
    return true;
  }
}
registerProcessor("ramulus-studio-dynamics", StudioDynamics);
