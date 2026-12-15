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

  function onAudio(ev) {
    if (!active) return;
    var f = ev.inputBuffer.getChannelData(0);        // Float32 PCM @ 8 kHz
    var out = new Uint8Array(f.length);
    for (var i = 0; i < f.length; i++) {
      var x = f[i];
      if (x > 1) x = 1; else if (x < -1) x = -1;
      var s16 = x < 0 ? Math.round(x * 0x8000) : Math.round(x * 0x7FFF);
      out[i] = encodeMuLaw(s16);
    }
    try { window.portal.agentMonChunk(toBase64(out)); } catch (e) {}
  }

  function start() {
    if (active) return;
    active = true;
    navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: false
    }).then(function (st) {
      if (!active) { try { st.getTracks().forEach(function (t) { t.stop(); }); } catch (e) {} return; }
      stream = st;
      // Dedicated 8 kHz context — Chromium resamples the mic to this rate, so the
      // ScriptProcessor already hands us 8 kHz samples; no manual downsampling.
      ctx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 8000 });
      if (ctx.state === 'suspended') { try { ctx.resume(); } catch (e) {} }
      src  = ctx.createMediaStreamSource(stream);
      proc = ctx.createScriptProcessor(2048, 1, 1);   // ~256 ms per block @ 8 kHz
      proc.onaudioprocess = onAudio;
      // Route through a muted gain node so nothing is ever played back to the agent
      // (we never write the output buffer, but this guarantees no feedback).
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
