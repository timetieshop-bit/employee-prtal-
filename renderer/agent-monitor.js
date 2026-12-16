// agent-monitor.js — on-demand supervisor microphone monitoring (agent side).
//
// Runs in the portal renderer. When a wallboard supervisor starts listening to
// THIS agent, the main process (which does the authenticated polling) tells us via
// window.portal.onAgentMon(true). We then open our OWN getUserMedia microphone
// stream — completely independent of the SIP softphone — encode it to 8 kHz G.711
// µ-law, and push ~256 ms chunks back through window.portal.agentMonChunk(). When
// monitoring stops we release the mic immediately.
//
// This module NEVER touches inbound-core.js or any SIP/RTP code. It is a separate
// capture that exists only while a supervisor is actively listening.
(function agentMonitor() {
  if (!window.portal || !window.portal.onAgentMon || !window.portal.agentMonChunk) return;

  var active = false, stream = null, ctx = null, src = null, proc = null, mute = null;

  // ---- G.711 µ-law encoder (matches the wallboard's ulawToLinear decoder) ----
  function encodeMuLaw(s16) {
    var BIAS = 0x84, CLIP = 32635;
    var sign = (s16 >> 8) & 0x80;
    if (sign) s16 = -s16;
    if (s16 > CLIP) s16 = CLIP;
    s16 += BIAS;
    var exponent = 7;
    for (var expMask = 0x4000; (s16 & expMask) === 0 && exponent > 0; exponent--, expMask >>= 1) {}
    var mantissa = (s16 >> (exponent + 3)) & 0x0F;
    return (~(sign | (exponent << 4) | mantissa)) & 0xFF;
  }

  function toBase64(u8) {
    var s = '';
    for (var i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]);
    return btoa(s);
  }

  // Resample the mic (at the context's native rate, e.g. 48 kHz) down to 8 kHz with
  // linear interpolation, carrying the fractional read position across blocks so
  // there are no seams. We capture at the NATIVE rate — not a forced 8 kHz context —
  // so Chromium's echo canceller stays effective (forcing an 8 kHz context can
  // bypass it, which let the agent's speaker audio bleed into the monitor = echo).
  var inRate = 48000, ratio = 6, resPos = 0;
  function onAudio(ev) {
    if (!active) return;
    var f = ev.inputBuffer.getChannelData(0);        // Float32 @ native rate
    var out = [];
    while (resPos < f.length) {
      var i0 = resPos | 0, frac = resPos - i0;
      var s = (i0 + 1 < f.length) ? (f[i0] * (1 - frac) + f[i0 + 1] * frac) : f[i0];
      if (s > 1) s = 1; else if (s < -1) s = -1;
      var s16 = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7FFF);
      out.push(encodeMuLaw(s16));
      resPos += ratio;
    }
    resPos -= f.length;                              // carry remainder to next block
    if (out.length) {
      var u8 = new Uint8Array(out);
      try { window.portal.agentMonChunk(toBase64(u8)); } catch (e) {}
    }
  }

  function start() {
    if (active) return;
    active = true;
    navigator.mediaDevices.getUserMedia({
      // Keep echo cancellation + noise suppression ON; turn auto-gain OFF so residual
      // room/echo isn't pumped up between words.
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: false, channelCount: 1 },
      video: false
    }).then(function (st) {
      if (!active) { try { st.getTracks().forEach(function (t) { t.stop(); }); } catch (e) {} return; }
      stream = st;
      // Native-rate context so the mic's echo canceller works; we downsample in JS.
      ctx = new (window.AudioContext || window.webkitAudioContext)();
      if (ctx.state === 'suspended') { try { ctx.resume(); } catch (e) {} }
      inRate = ctx.sampleRate || 48000;
      ratio  = inRate / 8000;
      resPos = 0;
      src  = ctx.createMediaStreamSource(stream);
      proc = ctx.createScriptProcessor(4096, 1, 1);
      proc.onaudioprocess = onAudio;
      // Route through a muted gain node so nothing is ever played back to the agent.
      mute = ctx.createGain(); mute.gain.value = 0;
      src.connect(proc); proc.connect(mute); mute.connect(ctx.destination);
    }).catch(function () { active = false; });
  }

  function stop() {
    active = false;
    try { if (proc) { proc.onaudioprocess = null; proc.disconnect(); } } catch (e) {}
    try { if (src) src.disconnect(); } catch (e) {}
    try { if (mute) mute.disconnect(); } catch (e) {}
    try { if (ctx) ctx.close(); } catch (e) {}
    try { if (stream) stream.getTracks().forEach(function (t) { t.stop(); }); } catch (e) {}
    proc = src = mute = ctx = stream = null;
  }

  // The main process relays the monitored state (from its poll AND from each
  // push reply). true -> start capturing; false -> release the mic.
  window.portal.onAgentMon(function (on) { if (on) start(); else stop(); });
})();
