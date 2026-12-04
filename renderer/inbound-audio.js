// Renderer audio bridge for the inbound ACD phone (third phone). Independent of
// NativeAudio (Phone 2) so an inbound call has its own mic capture + speaker
// path. Mic frames (Int16 @8k) go to the main process (→ RTP to the queue
// service); decoded RTP audio from the service plays back here.
window.InboundAudio = (function () {
  let ctx = null, micNode = null, spkNode = null, micStream = null, micSource = null, started = false;
  let pcmTap = null; // optional tap on the caller PCM for live captions
  let ncOn = false, ncThr = 20; // voice-gate: enabled + threshold in meter-% (0..100)
  let micLevelFns = [];            // UI meter callbacks (fan-out: inbound panel + global modal)
  // Standalone mic monitor so the agent can test the mic + noise cancellation when
  // NOT on a live call (it opens its own mic → gate worklet → meter, no RTP).
  let monCtx = null, monStream = null, monSource = null, monNode = null;
  let spkDiag = null; // last playback-health report from the speaker worklet

  // Off-main-thread audio pipeline (Fix A). A Web Worker receives decoded call audio
  // straight from the Electron main process (via a dedicated MessagePort) and writes
  // it into a SharedArrayBuffer ring that the speaker worklet drains on the audio
  // thread. This keeps playback alive even when the renderer main thread is busy with
  // web pages, captions or GC. Falls back to the postMessage path when SAB is off.
  let inbPort = null;            // MessagePort from main (frame source), captured below
  let spkFeeder = null;          // the feeder Web Worker
  let sabBuf = null, sabCtrl = null, sabReady = null, sabMode = false;
  let sabWatchFrames = 0, sabWatchLastWrite = -1; // watchdog: audio arriving via IPC but SAB not advancing → port chain dead → fall back (-1 = baseline not yet primed)
  const SAB_RING = 16384;        // ring capacity in samples (power of two) ~2 s @ 8 kHz

  // The main process relays the dedicated audio port through the preload, which
  // forwards it here as a transferred MessagePort. Capture it for the feeder worker.
  try {
    window.addEventListener('message', (e) => {
      if (e && e.data && e.data.__inbAudioPort && e.ports && e.ports[0]) inbPort = e.ports[0];
    });
  } catch (_) {}

  // Build the shared-memory pipeline once (reused across calls). Resolves true only
  // when the feeder worker confirms it's running; false → caller uses the IPC path.
  function ensureSab() {
    if (!inbPort || typeof SharedArrayBuffer !== 'function') return Promise.resolve(false); // retry on a later start()
    if (sabReady) return sabReady;
    sabReady = new Promise((resolve) => {
      try {
        sabBuf = new SharedArrayBuffer(8 + SAB_RING * 2); // [writeCount,readCount] Int32 + Int16 data
        sabCtrl = new Int32Array(sabBuf, 0, 2);
        spkFeeder = new Worker('vendor/spk-feeder.js');
        let done = false;
        const to = setTimeout(() => { if (!done) { done = true; resolve(false); } }, 1500);
        spkFeeder.onmessage = (ev) => { if (ev.data === 'ready' && !done) { done = true; clearTimeout(to); resolve(true); } };
        spkFeeder.onerror = () => { if (!done) { done = true; clearTimeout(to); resolve(false); } };
        spkFeeder.postMessage({ sab: sabBuf, ring: SAB_RING, port: inbPort }, [inbPort]);
        inbPort = null; // transferred to the worker
      } catch (_) { resolve(false); }
    });
    return sabReady;
  }

  function pushNoiseCancel() {
    if (micNode) { try { micNode.port.postMessage({ ncOn, ncThr }); } catch (_) {} }
    if (monNode) { try { monNode.port.postMessage({ ncOn, ncThr }); } catch (_) {} }
  }
  function emitLevel(d) { if (d && d.lvl !== undefined) { for (const fn of micLevelFns) { try { fn(d.lvl); } catch (_) {} } return true; } return false; }

  if (window.portal && window.portal.onInboundAudio) {
    window.portal.onInboundAudio((buf) => {
      try {
        const u8 = (buf instanceof Uint8Array) ? buf : new Uint8Array(buf.buffer || buf);
        const pcm = new Int16Array(u8.buffer, u8.byteOffset, Math.floor(u8.byteLength / 2));
        if (pcmTap) { try { pcmTap(pcm.slice()); } catch (_) {} } // caption tap (works in both modes)
        if (sabMode) {
          // Playback goes through the SAB pipeline; this IPC path is tap-only. But use
          // it as a watchdog: a frame just arrived here, so the call has live audio —
          // confirm the feeder worker is also receiving it (SAB write counter moving).
          // If audio flows via IPC yet the SAB is frozen, the dedicated port chain is
          // dead; fall back to this postMessage path so the agent never hears silence.
          if (++sabWatchFrames >= 25) { // ~0.5 s
            const wc = sabCtrl ? Atomics.load(sabCtrl, 0) : 0;
            if (sabWatchLastWrite >= 0 && wc === sabWatchLastWrite) { // only after a primed baseline, so startup isn't a false trip
              sabMode = false;
              try { spkNode && spkNode.port.postMessage({ sabOff: true }); } catch (_) {}
              try { window.portal && window.portal.inboundAudioSab && window.portal.inboundAudioSab(false); } catch (_) {}
              try { window.portal && window.portal.acdLog && window.portal.acdLog('audio-path: SAB stalled — fell back to postMessage', 'warn'); } catch (_) {}
            }
            sabWatchLastWrite = wc; sabWatchFrames = 0;
          }
          return;
        }
        if (!spkNode) return;
        const copy = pcm.slice();
        spkNode.port.postMessage(copy, [copy.buffer]);
      } catch (_) {}
    });
  }

  async function start() {
    if (started) return true;
    try {
      // Run at the device's NATIVE sample rate. The worklets now do proper
      // band-limited (windowed-sinc) resampling 8k↔native in both directions, so we
      // no longer need to force an 8 kHz context. Forcing 8k only worked on devices
      // that accepted it; on the rest it silently fell back to 48k + a crude
      // resampler, which was the device-dependent distortion. Native rate + a real
      // resampler is clean on every machine (what softphones/Zoom do).
      ctx = new AudioContext();
      if (ctx.state === 'suspended') await ctx.resume();
      // One-time environment probe (Fix A prerequisite check). Reports to the admin
      // ACD logs whether SharedArrayBuffer is actually available in this build — the
      // foundation for moving audio off the renderer main thread. No DevTools needed.
      if (!window.__inbAudioProbed) {
        window.__inbAudioProbed = true;
        let sab = false; try { sab = (typeof SharedArrayBuffer === 'function') && !!new SharedArrayBuffer(8); } catch (_) { sab = false; }
        let coi = false; try { coi = (self.crossOriginIsolated === true); } catch (_) {}
        try { window.portal && window.portal.acdLog && window.portal.acdLog('audio-env: SAB=' + sab + ' COI=' + coi + ' ctxRate=' + ctx.sampleRate, 'info'); } catch (_) {}
      }
      await ctx.audioWorklet.addModule('vendor/spk-worklet.js');
      await ctx.audioWorklet.addModule('vendor/mic-worklet.js');
      spkNode = new AudioWorkletNode(ctx, 'spk-8k', { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [1] });
      spkNode.port.onmessage = (e) => { if (e.data && e.data.diag) spkDiag = e.data.diag; };
      spkNode.connect(ctx.destination);
      // Engage the off-main-thread pipeline if SharedArrayBuffer + the port are ready.
      // Order matters: tell main to feed the port (so the SAB fills) BEFORE switching
      // the worklet to SAB-read, to avoid a gap at the handover. On any failure we stay
      // on the postMessage path — zero regression.
      sabMode = false;
      try {
        if (await ensureSab()) {
          Atomics.store(sabCtrl, 1, Atomics.load(sabCtrl, 0)); // drop any stale buffered audio; start "now"
          if (window.portal && window.portal.inboundAudioSab) await window.portal.inboundAudioSab(true);
          spkNode.port.postMessage({ sab: sabBuf, ring: SAB_RING }); // worklet → SAB-read mode
          sabMode = true;
        }
      } catch (_) { sabMode = false; }
      try { window.portal && window.portal.acdLog && window.portal.acdLog('audio-path: ' + (sabMode ? 'sab (off main thread)' : 'fallback postMessage'), 'info'); } catch (_) {}
      micStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
      });
      micSource = ctx.createMediaStreamSource(micStream);
      micNode = new AudioWorkletNode(ctx, 'mic-8k', { numberOfInputs: 1, numberOfOutputs: 0 });
      micNode.port.onmessage = (e) => {
        const f = e.data;
        if (emitLevel(f)) return; // a meter-level message, not an audio frame
        try { window.portal.inboundMic(new Uint8Array(f.buffer, f.byteOffset, f.byteLength)); } catch (_) {}
      };
      micSource.connect(micNode);
      pushNoiseCancel(); // apply the current noise-cancellation setting to the new mic node
      started = true;
      return true;
    } catch (e) { stop(); return false; }
  }

  function stop() {
    started = false;
    sabMode = false;
    // Return the main process to the IPC path; keep the feeder worker + SAB alive so
    // the next call re-engages instantly without rebuilding the pipeline.
    try { window.portal && window.portal.inboundAudioSab && window.portal.inboundAudioSab(false); } catch (_) {}
    try { micSource && micSource.disconnect(); } catch (_) {}
    try { micNode && micNode.disconnect(); } catch (_) {}
    try { spkNode && spkNode.disconnect(); } catch (_) {}
    try { micStream && micStream.getTracks().forEach((t) => t.stop()); } catch (_) {}
    try { ctx && ctx.close(); } catch (_) {}
    ctx = null; micNode = null; spkNode = null; micStream = null; micSource = null;
  }

  // Turn the mic meter on/off on whichever mic node is live (call or monitor).
  function setMeter(on) {
    if (micNode) { try { micNode.port.postMessage({ meter: on }); } catch (_) {} }
    if (monNode) { try { monNode.port.postMessage({ meter: on }); } catch (_) {} }
  }

  // Start a standalone mic monitor for testing when not on a call. If a call is
  // already running, we just meter that instead of opening a second mic.
  async function startMonitor() {
    if (started) { setMeter(true); return true; }
    if (monCtx) { setMeter(true); return true; }
    try {
      monCtx = new AudioContext(); // native rate; the mic worklet resamples to 8k with proper anti-aliasing
      if (monCtx.state === 'suspended') await monCtx.resume();
      await monCtx.audioWorklet.addModule('vendor/mic-worklet.js');
      monStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
      });
      monSource = monCtx.createMediaStreamSource(monStream);
      monNode = new AudioWorkletNode(monCtx, 'mic-8k', { numberOfInputs: 1, numberOfOutputs: 0 });
      monNode.port.postMessage({ ncOn, ncThr, meter: true });
      monNode.port.onmessage = (e) => { emitLevel(e.data); }; // ignore audio frames, use only levels
      monSource.connect(monNode);
      return true;
    } catch (e) { stopMonitor(); return false; }
  }
  function stopMonitor() {
    try { monSource && monSource.disconnect(); } catch (_) {}
    try { monNode && monNode.disconnect(); } catch (_) {}
    try { monStream && monStream.getTracks().forEach((t) => t.stop()); } catch (_) {}
    try { monCtx && monCtx.close(); } catch (_) {}
    monCtx = null; monStream = null; monSource = null; monNode = null;
    if (started) setMeter(false); // if a call is running, stop its metering too
  }

  return {
    start, stop, isStarted: () => started, setPcmTap: (fn) => { pcmTap = fn || null; },
    // Calibrated voice gate. on = enabled; thr = threshold in meter-% units (0..100).
    setNoiseCancel: (on, thr) => {
      ncOn = !!on;
      if (typeof thr === 'number') ncThr = Math.max(0, Math.min(100, thr));
      pushNoiseCancel();
    },
    getNoiseCancel: () => ({ on: ncOn, thr: ncThr }),
    setMicLevel: (fn) => { if (typeof fn === 'function' && micLevelFns.indexOf(fn) === -1) micLevelFns.push(fn); },
    startMonitor, stopMonitor, setMeter,
    // Playback-health diagnostics for the Settings panel: the device's native
    // audio sample rate (any rate is fine now — the worklets band-limit-resample
    // properly), plus underrun / hard-skip counts and current buffer depth. The
    // health signal to watch is underruns/skips, not the rate.
    getDiag: () => ({ rate: (ctx || monCtx) ? (ctx || monCtx).sampleRate : 0, under: spkDiag ? spkDiag.under : 0, trim: spkDiag ? spkDiag.trim : 0, ms: spkDiag ? spkDiag.avail : 0, path: sabMode ? 'sab' : 'pm', stretch: spkDiag ? (spkDiag.stretch || 0) : 0, squeeze: spkDiag ? (spkDiag.squeeze || 0) : 0 }),
  };
})();
