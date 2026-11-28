// Renderer audio bridge for the inbound ACD phone (third phone). Independent of
// NativeAudio (Phone 2) so an inbound call has its own mic capture + speaker
// path. Mic frames (Int16 @8k) go to the main process (→ RTP to the queue
// service); decoded RTP audio from the service plays back here.
window.InboundAudio = (function () {
  let ctx = null, micNode = null, spkNode = null, micStream = null, micSource = null, started = false;
  let pcmTap = null; // optional tap on the caller PCM for live captions
  let ncOn = false, ncLevel = 0.5; // active noise-cancellation (mic gate) state
  let onMicLevel = null;           // UI meter callback
  // Standalone mic monitor so the agent can test the mic + noise cancellation when
  // NOT on a live call (it opens its own mic → gate worklet → meter, no RTP).
  let monCtx = null, monStream = null, monSource = null, monNode = null;

  function pushNoiseCancel() {
    if (micNode) { try { micNode.port.postMessage({ ncOn, ncLevel }); } catch (_) {} }
    if (monNode) { try { monNode.port.postMessage({ ncOn, ncLevel }); } catch (_) {} }
  }
  function emitLevel(d) { if (d && d.lvl !== undefined) { if (onMicLevel) { try { onMicLevel(d.lvl); } catch (_) {} } return true; } return false; }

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
      // Run the whole pipeline at 8 kHz so the browser's high-quality resampler
      // does the mic downsample (device rate → 8k) with proper anti-aliasing,
      // instead of our naive one. This removes the grainy distortion on the
      // agent→customer path. Falls back to the default rate if 8k isn't allowed
      // (the worklets still resample, now with a box low-pass).
      try { ctx = new AudioContext({ sampleRate: 8000 }); }
      catch (_) { ctx = new AudioContext(); }
      if (ctx.state === 'suspended') await ctx.resume();
      await ctx.audioWorklet.addModule('vendor/spk-worklet.js');
      await ctx.audioWorklet.addModule('vendor/mic-worklet.js');
      spkNode = new AudioWorkletNode(ctx, 'spk-8k', { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [1] });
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
      try { monCtx = new AudioContext({ sampleRate: 8000 }); } catch (_) { monCtx = new AudioContext(); }
      if (monCtx.state === 'suspended') await monCtx.resume();
      await monCtx.audioWorklet.addModule('vendor/mic-worklet.js');
      monStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
      });
      monSource = monCtx.createMediaStreamSource(monStream);
      monNode = new AudioWorkletNode(monCtx, 'mic-8k', { numberOfInputs: 1, numberOfOutputs: 0 });
      monNode.port.postMessage({ ncOn, ncLevel, meter: true });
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
    // Active noise cancellation (mic gate). on = enabled; level 0..1 = strength.
    setNoiseCancel: (on, level) => {
      ncOn = !!on;
      if (typeof level === 'number') ncLevel = Math.max(0, Math.min(1, level));
      pushNoiseCancel();
    },
    getNoiseCancel: () => ({ on: ncOn, level: ncLevel }),
    setMicLevel: (fn) => { onMicLevel = fn || null; },
    startMonitor, stopMonitor, setMeter,
  };
})();
