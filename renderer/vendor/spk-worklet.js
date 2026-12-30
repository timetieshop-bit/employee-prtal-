// Speaker worklet: receives 8 kHz Int16 PCM frames (decoded RTP) from the main
// thread, buffers them through an adaptive jitter buffer with DRIFT COMPENSATION,
// and resamples to the audio-context rate for playback.
//
// RESAMPLING: playback is upsampled 8 kHz -> context rate with a band-limited
// WINDOWED-SINC interpolator (48 taps), flat across the telephony band.
//
// JITTER CONCEALMENT (the glitch fix): when a late packet leaves the buffer
// momentarily empty (jitter spike), the old code hard-muted to silence and waited
// to rebuild — which is exactly the click/gap the agent heard on a jittery path.
// Now, on a brief starve, we CONCEAL: continue the voice by repeating its last
// pitch period with a gentle decay (classic PLC), then OVERLAP-ADD back to the real
// audio the instant packets resume. A short jitter gap becomes a near-inaudible
// blur instead of a click. Only a SUSTAINED outage (> ~80 ms) falls back to silence
// + re-prime, because repeating longer than that sounds robotic. This hides the
// symptom gracefully; the root cure for a jittery path is still a closer server.

function _sinc(x) { if (Math.abs(x) < 1e-9) return 1; const p = Math.PI * x; return Math.sin(p) / p; }
function _black(t, half) { if (Math.abs(t) > half) return 0; const x = (t + half) / (2 * half); return 0.42 - 0.5 * Math.cos(2 * Math.PI * x) + 0.08 * Math.cos(4 * Math.PI * x); }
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

    this.SUB = 512; this.taps = 48; this.half = this.taps / 2;
    this.tbl = _buildKernel(0.5, this.taps, this.SUB);

    // Buffer depth. IMPORTANT: the target MUST be a depth the link can actually
    // sustain, otherwise the playout sits permanently below the LOW mark and fires
    // _stretch() on almost every quantum to chase a level it can never reach — and
    // that continuous time-stretching is itself heard as distortion (it was: a
    // 1000 ms target on a link that equilibrates near ~450 ms meant non-stop
    // stretching on every call, on every machine). We target a realistic ~350 ms
    // cushion so the buffer rests quietly between LOW and HIGH and the discrete
    // pitch-period corrections only fire for genuine jitter spikes. `prime` still
    // adapts upward (toward CEIL) if a path really does need more, and relaxes back
    // down when stable. The real long-term cure for a long path is still a media
    // server closer to the agents + a NetEQ-style drift estimator.
    this.FLOOR = 3200;  // 400 ms @ 8k — floor the buffer relaxes down to
    this.CEIL  = 7200;  // 900 ms — headroom it can grow to during a bad jitter spell
    this.prime = 4000;  // 500 ms target cushion — enough to ride this path's jitter
                        // bursts (so it doesn't starve → mute), low enough that the
                        // ±1% rate-warp holds it without time-stretching (no glitches)
    this.playing = false;
    this.stable = 0;

    // Concealment state.
    this.concealing = false;
    this.concealP = 80;          // detected pitch period (samples @8k)
    this.concealGain = 1;        // decaying amplitude during a conceal event
    this.concealElapsed = 0;     // samples concealed in the current event
    this.CONCEAL_MAX = 640;      // 80 ms — beyond this, give up to silence
    this.OLA = 64;               // 8 ms overlap-add when real audio resumes (longer = seam-free)

    // Diagnostics: "gaps" = starvation events (now concealed), "trim" = overflow skips.
    this.under = 0; this.trim = 0; this.diagN = 0;
    this.stretchN = 0; this.squeezeN = 0; // adaptive playout: pitch periods inserted / dropped

    // Off-main-thread ingestion (Fix A): when handed a SharedArrayBuffer ring, pull
    // frames straight from it on the audio thread instead of via port messages, so a
    // busy renderer main thread can't starve playback.
    this.sabMode = false; this.sabData = null; this.sabCtrl = null; this.sabMask = 0;

    this.port.onmessage = (e) => {
      const d = e.data;
      if (d && d.sab) { // switch to shared-memory ingestion
        this.sabCtrl = new Int32Array(d.sab, 0, 2);   // [writeCount, readCount]
        this.sabData = new Int16Array(d.sab, 8, d.ring);
        this.sabMask = d.ring - 1;
        this.sabMode = true;
        return;
      }
      if (d && d.sabOff) { this.sabMode = false; return; } // watchdog fell back → resume port ingestion
      if (this.sabMode) return; // frames now arrive via the SAB ring, not the port
      // d is an Int16Array @8k from here on.
      if (this.concealing) {
        // Real audio resumed mid-conceal: overlap-add the incoming onset onto a
        // short continuation of the concealed waveform, so there's no seam/click.
        const P = this.concealP, olap = Math.min(this.OLA, d.length);
        for (let i = 0; i < d.length; i++) {
          let s = d[i] / 32768;
          if (i < olap) {
            const cont = this.buf[(this.w - P + i + this.size) % this.size] * this.concealGain;
            const a = i / olap;
            s = cont * (1 - a) + s * a;
          }
          this.buf[this.w] = s;
          this.w = (this.w + 1) % this.size;
          if (this.w === this.r) this.r = (this.r + 1) % this.size;
        }
        this.concealing = false; this.concealGain = 1; this.concealElapsed = 0;
        return;
      }
      for (let i = 0; i < d.length; i++) {
        this.buf[this.w] = d[i] / 32768;
        this.w = (this.w + 1) % this.size;
        if (this.w === this.r) this.r = (this.r + 1) % this.size; // overflow: drop oldest
      }
    };
  }
  _avail() { return (this.w - this.r + this.size) % this.size; }

  // Estimate the pitch period of the most recent audio by normalised autocorrelation
  // (lags 40–160 samples = ~50–200 Hz). Run once per conceal event (cheap, rare).
  _pitch() {
    const N = 256, minP = 40, maxP = 160;
    let best = 80, bestScore = -1e9;
    for (let lag = minP; lag <= maxP; lag++) {
      let c = 0, e = 0;
      for (let i = 0; i < N; i++) {
        const a = this.buf[(this.w - 1 - i + this.size) % this.size];
        const b = this.buf[(this.w - 1 - i - lag + this.size) % this.size];
        c += a * b; e += b * b;
      }
      const score = e > 1e-6 ? c / Math.sqrt(e) : 0;
      if (score > bestScore) { bestScore = score; best = lag; }
    }
    return best;
  }

  // Append ~one pitch period of concealment into the ring: continue the waveform
  // one period back, with a per-period decay so it fades if the gap drags on.
  _conceal() {
    if (this.concealElapsed === 0) {
      this.concealP = this._pitch();
      this.concealGain = 1;
      this.concealing = true;
      this.under++;                 // count one glitch EVENT (not per sample)
    }
    const P = this.concealP;
    for (let i = 0; i < P && this.concealElapsed < this.CONCEAL_MAX; i++) {
      const src = (this.w - P + this.size) % this.size;
      this.buf[this.w] = this.buf[src] * this.concealGain;
      this.w = (this.w + 1) % this.size;
      if (this.w === this.r) this.r = (this.r + 1) % this.size;
      this.concealElapsed++;
    }
    this.concealGain *= 0.88; // ~ -1.1 dB per period
  }

  // Drain everything the feeder worker has written into the SharedArrayBuffer ring
  // into our playout buffer. Runs on the audio thread each quantum, so it's immune to
  // renderer-main-thread stalls. Mirrors the port path (incl. the conceal overlap-add
  // on recovery) so timbre is identical to the postMessage mode.
  _drainSab() {
    const w = Atomics.load(this.sabCtrl, 0);
    let r = Atomics.load(this.sabCtrl, 1);
    let avail = w - r;
    if (avail <= 0) return;
    const data = this.sabData, mask = this.sabMask;
    if (this.concealing) {
      const P = this.concealP, olap = Math.min(this.OLA, avail);
      for (let k = 0; k < olap; k++) {
        let s = data[r & mask] / 32768;
        const cont = this.buf[(this.w - P + k + this.size) % this.size] * this.concealGain;
        const a = k / olap;
        s = cont * (1 - a) + s * a;
        this.buf[this.w] = s; this.w = (this.w + 1) % this.size;
        if (this.w === this.r) this.r = (this.r + 1) % this.size;
        r++; avail--;
      }
      this.concealing = false; this.concealGain = 1; this.concealElapsed = 0;
    }
    while (avail > 0) {
      this.buf[this.w] = data[r & mask] / 32768;
      this.w = (this.w + 1) % this.size;
      if (this.w === this.r) this.r = (this.r + 1) % this.size; // overflow: drop oldest
      r++; avail--;
    }
    Atomics.store(this.sabCtrl, 1, r);
  }

  // --- Adaptive playout (time-stretch), the smooth alternative to dropping/silencing ---
  // EXPAND: append one real pitch period at the tail (full level) so the buffer gains
  // ~T samples of cushion before it can run dry. The next real frame is overlap-added
  // onto it (via the concealing flag) so the join is seamless — no gap, no fake audio.
  _stretch() {
    const T = this._pitch();
    for (let i = 0; i < T; i++) {
      const src = (this.w - T + this.size) % this.size;
      this.buf[this.w] = this.buf[src];
      this.w = (this.w + 1) % this.size;
      if (this.w === this.r) this.r = (this.r + 1) % this.size;
    }
    this.concealP = T; this.concealing = true; this.concealGain = 1; this.concealElapsed = 0;
    this.stretchN++;
  }
  // COMPRESS: drop one pitch period, easing the seam with a short overlap-add so
  // removing ~T samples is inaudible. Keeps the buffer from growing (which otherwise
  // forces a dropped chunk and rising latency).
  _squeeze() {
    // Crossfade the WHOLE dropped pitch period (not just 64 samples) so a long,
    // low-pitched period joins without a step/click at the far edge of the fade.
    const T = this._pitch();
    const W = (this._avail() > 2 * T + this.half + 2) ? T : Math.min(T, 64);
    for (let i = 0; i < W; i++) {
      const cur = (this.r + i) % this.size;
      const tgt = (this.r + T + i) % this.size;
      const a = i / W;
      this.buf[tgt] = this.buf[cur] * (1 - a) + this.buf[tgt] * a;
    }
    this.r = (this.r + T) % this.size;
    this.squeezeN++;
  }

  process(_inputs, outputs) {
    const out = outputs[0] && outputs[0][0];
    if (!out) return true;
    if (this.sabMode && this.sabData) this._drainSab();

    // Last-resort overflow guard — should essentially never fire now that we compress
    // smoothly below (HIGH is kept strictly under HARD across the whole prime range,
    // so the smooth _squeeze always runs first). Only a runaway buffer trips it.
    const HARD = this.prime + 4000; // target + 500 ms
    if (this._avail() > HARD) {
      // Drop the excess, but CROSSFADE the seam instead of a raw read-pointer jump —
      // a hard splice here is a guaranteed click/tick whenever a jitter burst trips it.
      const nr = (this.r + (this._avail() - this.prime)) % this.size;
      const W = 48;
      for (let i = 0; i < W; i++) {
        const a = i / W;
        const o = (this.r + i) % this.size;   // tail of the discarded audio
        const t = (nr + i) % this.size;        // start of what we jump to
        this.buf[t] = this.buf[o] * (1 - a) + this.buf[t] * a;
      }
      this.r = nr; this.trim++;
    }

    this.diagN += out.length;
    if (this.diagN >= sampleRate * 2) {
      this.diagN = 0;
      this.port.postMessage({ diag: { under: this.under, trim: this.trim, stretch: this.stretchN, squeeze: this.squeezeN, avail: Math.round(this._avail() / 8), mode: this.sabMode ? 'sab' : 'pm' } });
    }

    if (!this.playing) {
      // Resume as soon as a SMALL cushion is back — not the full (possibly grown)
      // `prime`. Waiting to refill the whole target after a starve is what turned a
      // brief under-run into seconds of silence; restarting at ~200 ms makes it a
      // short blur instead, then the buffer refills gently back up to `prime`.
      const RESTART = Math.min(this.prime, 1600); // 200 ms @ 8k
      if (this._avail() >= RESTART) this.playing = true;
      else { for (let n = 0; n < out.length; n++) out[n] = 0; return true; }
    }

    // Keep the buffer centred on `prime`: insert/drop ONE pitch period (overlap-added,
    // inaudible) when it drifts past the low/high marks, instead of letting it hit
    // empty (silence) or overflow. This absorbs the pipeline's timing wobble + clock
    // drift the way WebRTC's NetEQ does — the actual fix for the remaining glitches.
    {
      const lvl = this._avail();
      const LOW = (this.prime * 0.5) | 0;        // half the target → top up smoothly before it can run dry
      const HIGH = (this.prime + 2800) | 0;      // ~350 ms above target, and always < HARD (prime+4000),
                                                 // so the smooth squeeze fires before the hard splice ever can
      if (lvl > HIGH) this._squeeze();
      else if (lvl < LOW && lvl > this.half + 8) this._stretch();
    }

    // Hold the buffer near `prime` with a GENTLE continuous playback-rate nudge
    // (±1% max) so the smooth controller does most of the work and the discrete
    // insert/drop corrections stay rare. At rest (buffer ≈ target) err≈0 → no warp.
    const err = (this._avail() - this.prime) / this.prime;
    const adj = Math.max(-0.01, Math.min(0.01, err * 0.06));
    const step = this.step * (1 + adj);

    for (let n = 0; n < out.length; n++) {
      if (this._avail() <= this.half + 1) {
        // Buffer starved. Conceal (smooth) rather than hard-mute, unless the outage
        // is sustained — then fall back to silence + re-prime.
        if (this.concealElapsed < this.CONCEAL_MAX) {
          this._conceal();
          if (this._avail() <= this.half + 1) { out[n] = 0; continue; } // safety
          n--; continue; // retry this output sample now that we have source audio
        }
        for (let m = n; m < out.length; m++) out[m] = 0;
        this.playing = false; this.stable = 0;
        // Nudge the target up GENTLY (and capped) so we ride the next burst a little
        // better — but never let repeated starves spiral `prime` (and the delay, and
        // the refill-wait) upward without bound, which is what made the drops grow
        // longer the more they happened.
        this.prime = Math.min(this.CEIL, this.prime + 120); // +15 ms, capped at CEIL (900 ms)
        break;
      }
      let p = (this.phase * this.SUB) | 0; if (p >= this.SUB) p = this.SUB - 1;
      const row = this.tbl[p];
      let acc = 0;
      for (let j = 0; j < this.taps; j++) {
        const idx = (this.r - this.half + 1 + j + this.size) % this.size;
        acc += this.buf[idx] * row[j];
      }
      // Soft-limit the interpolator output. A band-limited sinc interpolator RINGS
      // and overshoots past ±1.0 on sharp consonants (plosives/sibilants); the audio
      // context then HARD-clips those peaks to ±1.0, which is heard as a tick/"spark".
      // A gentle knee near the rails keeps the peak inside ±1.0 (no hard clip) while
      // leaving everything below 0.97 completely untouched — transparent on normal speech.
      if (acc > 0.97) acc = 0.97 + 0.03 * Math.tanh((acc - 0.97) / 0.03);
      else if (acc < -0.97) acc = -0.97 - 0.03 * Math.tanh((-acc - 0.97) / 0.03);
      out[n] = acc;
      this.phase += step;
      while (this.phase >= 1) { this.phase -= 1; this.r = (this.r + 1) % this.size; }
      if (++this.stable > sampleRate * 8) { this.stable = 0; if (this.prime > this.FLOOR) this.prime -= 80; }
    }
    return true;
  }
}
registerProcessor('spk-8k', SpkProcessor);
