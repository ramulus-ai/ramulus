/* global AudioWorkletProcessor, registerProcessor, sampleRate */

class RamulusComputerPcmRing extends AudioWorkletProcessor {
  constructor({ processorOptions }) {
    super();
    this.cap = Math.max(4096, Math.round(sampleRate * 0.25));
    this.left = new Float32Array(this.cap);
    this.right = new Float32Array(this.cap);
    this.readIdx = 0;
    this.writeIdx = 0;
    this.available = 0;
    this.primed = false;
    this.targetLead = Math.round(sampleRate * processorOptions.targetLead);
    this.maxBuffered = Math.round(sampleRate * processorOptions.maxLatency);
    this.fadeSamples = 64;
    this.fadeInRemaining = 0;
    this.lastL = 0;
    this.lastR = 0;
    this.port.onmessage = (ev) => {
      const msg = ev.data;
      if (!msg) return;
      if (msg.type === "reset") {
        this.readIdx = 0;
        this.writeIdx = 0;
        this.available = 0;
        this.primed = false;
        this.fadeInRemaining = 0;
        this.lastL = 0;
        this.lastR = 0;
        return;
      }
      if (msg.type !== "pcm" || !msg.buffer) return;
      const pcm = new Int16Array(msg.buffer, msg.byteOffset || 0, msg.length || 0);
      const channels = msg.channels === 1 ? 1 : 2;
      const frames = Math.floor(pcm.length / channels);
      if (frames <= 0) return;
      // If backlog exceeds max latency, advance read pointer to targetLead with a micro-fade.
      if (this.available + frames > this.maxBuffered) {
        const drop = Math.min(this.available, this.available + frames - this.targetLead);
        this.readIdx = (this.readIdx + drop) % this.cap;
        this.available -= drop;
        this.fadeInRemaining = this.fadeSamples;
      }
      const writable = Math.min(frames, this.cap - this.available);
      let w = this.writeIdx;
      for (let i = 0; i < writable; i++) {
        const l = pcm[i * channels] / 32768;
        const r = channels === 2 ? pcm[i * channels + 1] / 32768 : l;
        this.left[w] = l;
        this.right[w] = r;
        w++;
        if (w >= this.cap) w = 0;
      }
      this.writeIdx = w;
      this.available += writable;
      if (!this.primed && this.available >= this.targetLead) {
        this.primed = true;
        this.fadeInRemaining = this.fadeSamples;
      }
    };
  }
  process(_inputs, outputs) {
    const out = outputs[0];
    if (!out || out.length === 0) return true;
    const outL = out[0];
    const outR = out.length > 1 ? out[1] : null;
    const n = outL.length;
    if (!this.primed || this.available === 0) {
      // Smoothly decay residual sample to zero to avoid underrun clicks.
      for (let i = 0; i < n; i++) {
        this.lastL *= 0.85;
        this.lastR *= 0.85;
        outL[i] = Math.abs(this.lastL) < 1e-5 ? 0 : this.lastL;
        if (outR) outR[i] = Math.abs(this.lastR) < 1e-5 ? 0 : this.lastR;
      }
      this.primed = false;
      return true;
    }
    let r = this.readIdx;
    for (let i = 0; i < n; i++) {
      if (this.available > 0) {
        let sL = this.left[r];
        let sR = this.right[r];
        r++;
        if (r >= this.cap) r = 0;
        this.available--;
        if (this.fadeInRemaining > 0) {
          const t = 1 - this.fadeInRemaining / this.fadeSamples;
          const gain = 0.5 - 0.5 * Math.cos(Math.PI * t);
          sL = this.lastL * (1 - gain) + sL * gain;
          sR = this.lastR * (1 - gain) + sR * gain;
          this.fadeInRemaining--;
        }
        this.lastL = sL;
        this.lastR = sR;
        outL[i] = sL;
        if (outR) outR[i] = sR;
      } else {
        this.lastL *= 0.85;
        this.lastR *= 0.85;
        outL[i] = this.lastL;
        if (outR) outR[i] = this.lastR;
        this.primed = false;
      }
    }
    this.readIdx = r;
    return true;
  }
}
registerProcessor("ramulus-computer-pcm-ring", RamulusComputerPcmRing);
