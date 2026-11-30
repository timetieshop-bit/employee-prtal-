// Speaker worklet: receives 8 kHz Int16 PCM frames (decoded RTP) from the main
// thread, buffers them through an adaptive jitter buffer with DRIFT COMPENSATION,
// and resamples to the audio context rate for playback.
//
// Why drift compensation matters: the far end's 8 kHz sample clock and this
// machine's audio clock are never exactly equal, so the buffer slowly fills or
// drains over seconds even on a perfectly clean network. The old code let it hit a
// hard trim (skip ~200 ms at once) or an underrun — each an audible click/glitch
// that recurs every time the drift accumulates. Instead we now nudge playback
// speed by a hair (±0.5 %, inaudible for voice) to hold the buffer near target, so
// it tracks the sender's clock smoothly and those periodic glitches disappear.
class SpkProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.step = 8000 / sampleRate; // 8k input samples advanced per output sample
    this.size = 8000 * 4;          // 4 s ring buffer @ 8k
    this.buf = new Float32Array(this.size);
    this.w = 0; this.r = 0; this.phase = 0;

    this.FLOOR = 800;   // 100 ms @ 8k — minimum target cushion (matches jbmaxsize=100)
    this.CEIL  = 2800;  // 350 ms — max on a rough link
    this.prime = 880;   // 110 ms — current target cushion
    this.playing = false;
    this.stable = 0;

    // Diagnostics (surfaced in the Settings panel so we can see what's happening
    // without DevTools): how many underruns and hard-skips have occurred.
    this.under = 0; this.trim = 0; this.diagN = 0;

    this.port.onmessage = (e) => {
      const d = e.data; // Int16Array @8k
      for (let i = 0; i < d.length; i++) {
        this.buf[this.w] = d[i] / 32768;
        this.w = (this.w + 1) % this.size;
        if (this.w === this.r) this.r = (this.r + 1) % this.size; // overflow: drop oldest
      }
    };
  }
  _avail() { return (this.w - this.r + this.size) % this.size; }
  process(_inputs, outputs) {
    const out = outputs[0] && outputs[0][0];
    if (!out) return true;

    // Hard safety cap only for GROSS overruns (keeps latency bounded if something
    // breaks). Normal drift is handled by the gentle rate-tracking below, never a
    // hard skip — a hard skip is the click/glitch we're removing.
    const HARD = this.prime + 2400; // target + 300 ms
    if (this._avail() > HARD) { this.r = (this.r + (this._avail() - this.prime)) % this.size; this.trim++; }

    // Report diagnostics ~ every 2 s.
    this.diagN += out.length;
    if (this.diagN >= sampleRate * 2) {
      this.diagN = 0;
      this.port.postMessage({ diag: { under: this.under, trim: this.trim, avail: Math.round(this._avail() / 8) } }); // avail in ms
    }

    if (!this.playing) {
      if (this._avail() >= this.prime) this.playing = true;
      else { for (let n = 0; n < out.length; n++) out[n] = 0; return true; }
    }

    // Drift compensation: hold the buffer near target by nudging the read speed a
    // hair. err>0 → too full → play slightly faster; err<0 → too empty → slower.
    // Capped at ±0.5 % so the pitch shift is inaudible for speech.
    const err = (this._avail() - this.prime) / this.prime;
    const adj = Math.max(-0.005, Math.min(0.005, err * 0.04));
    const step = this.step * (1 + adj);

    for (let n = 0; n < out.length; n++) {
      if (this._avail() > 2) {
        const a = this.buf[this.r];
        const b = this.buf[(this.r + 1) % this.size];
        out[n] = a + (b - a) * this.phase;
        this.phase += step;
        while (this.phase >= 1) { this.phase -= 1; this.r = (this.r + 1) % this.size; }
        if (++this.stable > sampleRate * 8) { this.stable = 0; if (this.prime > this.FLOOR) this.prime -= 80; }
      } else {
        for (let m = n; m < out.length; m++) out[m] = 0;
        this.playing = false; this.stable = 0; this.under++;
        this.prime = Math.min(this.CEIL, this.prime + 240);
        break;
      }
    }
    return true;
  }
}
registerProcessor('spk-8k', SpkProcessor);
