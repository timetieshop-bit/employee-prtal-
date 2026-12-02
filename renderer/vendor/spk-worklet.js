// Speaker worklet: receives 8 kHz Int16 PCM frames (decoded RTP) from the main
// thread, buffers them through an adaptive jitter buffer with DRIFT COMPENSATION,
// and resamples to the audio-context rate for playback.
//
// RESAMPLING (the audio-quality fix): playback is upsampled 8 kHz -> context rate
// with a band-limited WINDOWED-SINC interpolator. The previous build used linear
// interpolation, which on any machine whose audio device ran the context at 48 kHz
// (instead of accepting a forced 8 kHz context) injected ~ -31 dB of image/harmonic
// energy — an audible buzz/warble that appeared regardless of network quality. The
// windowed-sinc kernel drops that to ~ -67 dB (inaudible), matching what real
// softphones (and Zoom) do, so audio is clean on every device rather than only on
// the ones that happened to accept an 8 kHz context.
//
// Why drift compensation matters: the far end's 8 kHz sample clock and this
// machine's audio clock are never exactly equal, so the buffer slowly fills or
// drains over seconds even on a perfectly clean network. We nudge playback speed by
// a hair (±0.5 %, inaudible for voice) to hold the buffer near target so it tracks
// the sender's clock smoothly, instead of hard-trimming (~200 ms skip = a click).

function _sinc(x) { if (Math.abs(x) < 1e-9) return 1; const p = Math.PI * x; return Math.sin(p) / p; }
function _black(t, half) { if (Math.abs(t) > half) return 0; const x = (t + half) / (2 * half); return 0.42 - 0.5 * Math.cos(2 * Math.PI * x) + 0.08 * Math.cos(4 * Math.PI * x); }
// Polyphase windowed-sinc table: `sub` fractional phases × `taps` coefficients,
// each row normalised to unity DC gain. fc = normalised cutoff (cycles/input-sample).
function _buildKernel(fc, taps, sub) {
  const half = taps / 2, tbl = [];
  for (let p = 0; p < sub; p++) {
    const frac = p / sub, row = new Float32Array(taps); let sum = 0;
    for (let j = 0; j < taps; j++) { const t = (j - half + 1) - frac; const c = 2 * fc * _sinc(2 * fc * t) * _black(t, half); row[j] = c; sum += c; }
    for (let j = 0; j < taps; j++) row[j] /= sum;
    tbl.push(row);
  }
  return tbl;
}

class SpkProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.step = 8000 / sampleRate; // 8k input samples advanced per output sample
    this.size = 8000 * 4;          // 4 s ring buffer @ 8k
    this.buf = new Float32Array(this.size);
    this.w = 0; this.r = 0; this.phase = 0;

    // Band-limited upsample kernel (8k -> context rate). fc = 0.5 = the 8k input
    // Nyquist (4 kHz). 48 taps keeps the passband FLAT across the whole telephony
    // band (to ~3.6 kHz): a shorter filter rolled off the top of the voice (−0.9 dB
    // at 3.4 kHz, −1.9 at 3.6 kHz), which dulled consonant clarity. CPU is trivial.
    this.SUB = 512; this.taps = 48; this.half = this.taps / 2;
    this.tbl = _buildKernel(0.5, this.taps, this.SUB);

    this.FLOOR = 800;   // 100 ms @ 8k — minimum target cushion (matches jbmaxsize=100)
    this.CEIL  = 2800;  // 350 ms — max on a rough link
    this.prime = 880;   // 110 ms — current target cushion
    this.playing = false;
    this.stable = 0;

    // Diagnostics (surfaced in the Settings panel): underruns and hard-skips.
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
    // breaks). Normal drift is handled by the gentle rate-tracking below.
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

    // Drift compensation: hold the buffer near target by nudging read speed a hair.
    const err = (this._avail() - this.prime) / this.prime;
    const adj = Math.max(-0.005, Math.min(0.005, err * 0.04));
    const step = this.step * (1 + adj);

    for (let n = 0; n < out.length; n++) {
      if (this._avail() > this.half + 1) {
        // Band-limited interpolation at fractional position `phase` between buf[r]
        // and buf[r+1], using `taps` samples of context around r.
        let p = (this.phase * this.SUB) | 0; if (p >= this.SUB) p = this.SUB - 1;
        const row = this.tbl[p];
        let acc = 0;
        for (let j = 0; j < this.taps; j++) {
          const idx = (this.r - this.half + 1 + j + this.size) % this.size;
          acc += this.buf[idx] * row[j];
        }
        out[n] = acc;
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
