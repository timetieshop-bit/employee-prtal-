// Mic capture worklet: resamples the context audio down to 8 kHz mono and posts
// 160-sample (20 ms) Int16 frames to the main thread for RTP transmission.
//
// DOWNSAMPLING (the audio-quality fix): the old code used a box average (a crude
// low-pass), which let tones above the 4 kHz telephony Nyquist fold back into the
// voice band at only ~ -10 dB — audible aliasing on sibilants and background noise.
// It now uses a band-limited WINDOWED-SINC decimator (anti-alias cutoff at 4 kHz),
// which attenuates out-of-band energy to ~ -74 dB. This runs at the device's native
// rate, so it's correct on every machine instead of relying on the browser doing the
// downsample for us (which only happened when a forced 8 kHz context was accepted).
//
// It also hosts a CALIBRATED VOICE GATE ("active noise cancellation"). The agent
// sets an absolute loudness threshold (a line on the mic meter): sound LOUDER than
// the line passes through untouched; anything quieter is cut. It gates on loudness
// only (no spectrum reshaping) so the voice tone is never altered. The gate runs on
// the 8 kHz output, exactly as before, so its calibration is unchanged.

function _sinc(x) { if (Math.abs(x) < 1e-9) return 1; const p = Math.PI * x; return Math.sin(p) / p; }
function _black(t, half) { if (Math.abs(t) > half) return 0; const x = (t + half) / (2 * half); return 0.42 - 0.5 * Math.cos(2 * Math.PI * x) + 0.08 * Math.cos(4 * Math.PI * x); }

// Streaming polyphase windowed-sinc resampler (here: context rate -> 8 kHz).
class SincDown {
  constructor(inRate, outRate, Z) {
    this.ratio = inRate / outRate;              // input samples advanced per output
    const fc = 0.5 * Math.min(1, outRate / inRate); // anti-alias cutoff (cycles/input-sample)
    this.taps = 2 * Math.ceil(Z / (2 * fc));
    this.half = this.taps / 2; this.SUB = 512;
    this.tbl = [];
    for (let p = 0; p < this.SUB; p++) {
      const frac = p / this.SUB, row = new Float32Array(this.taps); let sum = 0;
      for (let j = 0; j < this.taps; j++) { const t = (j - this.half + 1) - frac; const c = 2 * fc * _sinc(2 * fc * t) * _black(t, this.half); row[j] = c; sum += c; }
      for (let j = 0; j < this.taps; j++) row[j] /= sum;
      this.tbl.push(row);
    }
    let R = this.taps * 2 + 512, s = 1; while (s < R) s <<= 1; // power-of-two ring
    this.RING = s; this.mask = s - 1;
    this.ring = new Float32Array(this.RING);
    this.inCount = 0;  // absolute input samples written
    this.outPos = 0;   // absolute input position of the next output sample (float)
  }
  push(s) { this.ring[this.inCount & this.mask] = s; this.inCount++; }
  ready() { return this.outPos + this.half <= this.inCount - 1; }
  pull() {
    const base = Math.floor(this.outPos);
    let p = ((this.outPos - base) * this.SUB) | 0; if (p >= this.SUB) p = this.SUB - 1;
    const row = this.tbl[p]; let acc = 0;
    for (let j = 0; j < this.taps; j++) { const idx = base - this.half + 1 + j; const s = (idx >= 0) ? this.ring[idx & this.mask] : 0; acc += s * row[j]; }
    this.outPos += this.ratio;
    return acc;
  }
}

class MicProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    // Band-limited downsample to 8 kHz. Z=16 → ~192 taps at 48 kHz, which keeps the
    // passband flat across the telephony band (to ~3.6 kHz) with −70 dB alias
    // rejection. A shorter filter rolled off the top of the voice band. CPU is trivial.
    this.rs = new SincDown(sampleRate, 8000, 16);
    this.frame = new Int16Array(160);
    this.n = 0;

    this.ncOn = false;   // gate enabled
    this.ncThr = 20;     // threshold, in METER-% units (0..100), matching the UI meter
    this.env = 0;        // envelope follower of the raw mic
    this.open = false;   // gate state (with hysteresis)
    this.gain = 1;       // smoothed gate gain
    this.meter = false;  // post raw input level for the UI meter + calibration
    this.peak = 0; this.lvlN = 0;
    this.port.onmessage = (e) => {
      const d = e.data || {};
      if (typeof d.ncOn === 'boolean') this.ncOn = d.ncOn;
      if (typeof d.ncThr === 'number') this.ncThr = Math.max(0, Math.min(100, d.ncThr));
      if (typeof d.meter === 'boolean') { this.meter = d.meter; this.peak = 0; this.lvlN = 0; }
    };
  }
  _gate(x) {
    const a = x < 0 ? -x : x;
    // Envelope: quick to rise (don't clip onsets), slower to fall.
    this.env += (a - this.env) * (a > this.env ? 0.25 : 0.02);
    const envPct = this.env * 320; // same scale as the UI meter (amp → %)
    // Hysteresis: open above the line, close only once it drops well under it.
    if (!this.open && envPct > this.ncThr) this.open = true;
    else if (this.open && envPct < this.ncThr * 0.7) this.open = false;
    const target = this.open ? 1 : 0.04; // near-silent when closed
    const rate = target > this.gain ? 0.1 : 0.0018; // open fast, close slow (no chop)
    this.gain += (target - this.gain) * rate;
    return x * this.gain;
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch || ch.length === 0) return true;
    for (let i = 0; i < ch.length; i++) {
      this.rs.push(ch[i]);
      while (this.rs.ready()) {
        let avg = this.rs.pull(); // one band-limited 8 kHz sample
        // Meter the RAW input (before the gate) so the agent can set the line
        // between their voice level and the background level.
        if (this.meter) {
          const m = avg < 0 ? -avg : avg;
          if (m > this.peak) this.peak = m;
          if (++this.lvlN >= 800) { this.port.postMessage({ lvl: this.peak }); this.peak = 0; this.lvlN = 0; } // ~100ms
        }
        if (this.ncOn) avg = this._gate(avg);
        let v = avg * 32767;
        if (v > 32767) v = 32767; else if (v < -32768) v = -32768;
        this.frame[this.n++] = v | 0;
        if (this.n === 160) { this.port.postMessage(this.frame.slice()); this.n = 0; }
      }
    }
    return true;
  }
}
registerProcessor('mic-8k', MicProcessor);
