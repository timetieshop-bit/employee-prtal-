// Mic capture worklet: resamples the context audio down to 8 kHz mono and posts
// 160-sample (20 ms) Int16 frames to the main thread for RTP transmission.
//
// It also hosts an optional NOISE GATE / EXPANDER ("active noise cancellation").
// This suppresses background sound by LOUDNESS, not by reshaping the voice
// spectrum: when the agent's voice is above the threshold the gate is fully open
// and the voice passes through completely untouched (no tone change, no
// "voice-changer" artefacts) — only quieter/farther sound (room noise, distant
// chatter) is attenuated. The level raises the bar a sound must clear to get
// through, so a higher level only lets closer/louder voice pass, exactly as a
// physical "speak right into the mic" gate would.
class MicProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / 8000; // input samples per 8k output sample (1 at an 8k ctx)
    this.frame = new Int16Array(160);
    this.n = 0;
    this.acc = 0; this.accN = 0; this.outPos = 0; // box-average accumulator

    this.ncOn = false;     // gate enabled
    this.ncLevel = 0.5;    // 0..1 strength (threshold + cut depth)
    this.env = 0;          // signal envelope follower
    this.noise = 0.0005;   // background-floor estimate
    this.gain = 1;         // current smoothed gate gain
    this.meter = false;    // post output level for the UI mic meter
    this.peak = 0; this.lvlN = 0;
    this.port.onmessage = (e) => {
      const d = e.data || {};
      if (typeof d.ncOn === 'boolean') this.ncOn = d.ncOn;
      if (typeof d.ncLevel === 'number') this.ncLevel = Math.max(0, Math.min(1, d.ncLevel));
      if (typeof d.meter === 'boolean') { this.meter = d.meter; this.peak = 0; this.lvlN = 0; }
    };
  }
  _gate(x) {
    const a = x < 0 ? -x : x;
    // Envelope: quick to rise (don't clip word onsets), slower to fall.
    this.env += (a - this.env) * (a > this.env ? 0.25 : 0.01);
    // Background floor: rises very slowly, settles toward the quiet level between words.
    if (this.env < this.noise) this.noise += (this.env - this.noise) * 0.0015;
    else this.noise += (this.env - this.noise) * 0.0002;
    const L = this.ncLevel;
    // Higher level → higher bar above the noise floor (closer/louder voice only).
    const thr = Math.max(this.noise * (2.5 + L * 18), 0.001 + L * 0.02);
    const floorGain = 0.35 * (1 - L); // higher level → deeper cut (→ 0 at max)
    const target = this.env > thr ? 1 : floorGain;
    // Open fast so speech isn't clipped; close slowly so trailing speech / natural
    // decay isn't chopped (which would sound choppy).
    const rate = target > this.gain ? 0.08 : 0.0015;
    this.gain += (target - this.gain) * rate;
    return x * this.gain;
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch || ch.length === 0) return true;
    // Average each decimation window (a box low-pass) rather than point-sampling,
    // so downsampling doesn't fold high frequencies into the voice band as
    // distortion. At an 8 kHz context (ratio≈1) each window is one sample → a
    // clean copy; the browser already anti-aliased on the way in.
    for (let i = 0; i < ch.length; i++) {
      this.acc += ch[i]; this.accN++;
      this.outPos += 1;
      if (this.outPos >= this.ratio) {
        this.outPos -= this.ratio;
        let avg = this.acc / (this.accN || 1);
        if (this.ncOn) avg = this._gate(avg);
        if (this.meter) {
          const m = avg < 0 ? -avg : avg;
          if (m > this.peak) this.peak = m;
          if (++this.lvlN >= 800) { this.port.postMessage({ lvl: this.peak }); this.peak = 0; this.lvlN = 0; } // ~100ms @8k
        }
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
