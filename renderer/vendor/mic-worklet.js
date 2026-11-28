// Mic capture worklet: resamples the context audio down to 8 kHz mono and posts
// 160-sample (20 ms) Int16 frames to the main thread for RTP transmission.
//
// It also hosts a CALIBRATED VOICE GATE ("active noise cancellation"). The agent
// sets an absolute loudness threshold (a line on the mic meter): sound LOUDER than
// the line passes through untouched; anything quieter is cut. Because a close/
// headset mic makes the agent's own voice much louder than background keyboard,
// video or distant chatter, a line set above the background level and below the
// agent's voice lets the agent through while removing the rest. It's a fixed line,
// not an adaptive one, so it never drifts into cutting the agent. It gates on
// loudness only (no spectrum reshaping) so the voice tone is never altered.
class MicProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / 8000; // input samples per 8k output sample
    this.frame = new Int16Array(160);
    this.n = 0;
    this.acc = 0; this.accN = 0; this.outPos = 0;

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
    // Hysteresis: open above the line, close only once it drops well under it, so
    // the gate doesn't flutter when the voice sits right at the threshold.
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
      this.acc += ch[i]; this.accN++;
      this.outPos += 1;
      if (this.outPos >= this.ratio) {
        this.outPos -= this.ratio;
        let avg = this.acc / (this.accN || 1);
        // Meter the RAW input (before the gate) so the agent can see both their
        // voice level AND the background level, and set the line between them.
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
        this.acc = 0; this.accN = 0;
      }
    }
    return true;
  }
}
registerProcessor('mic-8k', MicProcessor);
