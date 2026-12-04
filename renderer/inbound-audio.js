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
        if (pcmTap) { try { pcmTap(pcm.slice()); } catch (_) {} }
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
    getDiag: () => ({ rate: (ctx || monCtx) ? (ctx || monCtx).sampleRate : 0, under: spkDiag ? spkDiag.under : 0, trim: spkDiag ? spkDiag.trim : 0, ms: spkDiag ? spkDiag.avail : 0 }),
  };
})();
