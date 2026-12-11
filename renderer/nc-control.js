// nc-control.js — ONE global noise-cancel (voice gate) for the whole app.
//
// Scope:
//   • Inbound phone   → InboundAudio.setNoiseCancel  (mic-worklet gate @8k)
//   • Phone 1 / 2     → NativeAudio.setNoiseCancel    (same mic-worklet gate)
// NOTE: NC is intentionally NOT applied to in-app websites anymore. Overriding a
// site's getUserMedia was a bot-detection tamper signal (it broke Allstate), and the
// sites used here are text/forms, not voice. NC is phones-only.
//
// This module is the single source of truth for { on, threshold }. The threshold is
// 0–100 = the line on the mic meter (same scale the gate uses: env*320). 0 = off.
//
// The top-bar ⊘ button opens a modal that mirrors the inbound phone's Mic & Noise
// panel, PLUS a dB readout (live level, measured noise floor, measured voice level,
// and the dB the line currently sits at) so the agent can place the line precisely.
window.NoiseControl = (function () {
  const KEY = 'nc-global';
  const subs = [];
  let state = load();

  function clamp(v) { return Math.max(0, Math.min(100, v | 0)); }
  function load() {
    let thr = 0;
    try {
      const g = localStorage.getItem(KEY);
      if (g !== null && g !== undefined) thr = clamp(parseInt(g, 10) || 0);
      else { const old = localStorage.getItem('inb-nc'); if (old !== null) thr = clamp(parseInt(old, 10) || 0); } // migrate from the per-phone value
    } catch (_) {}
    return { on: thr > 0, thr };
  }
  function save() { try { localStorage.setItem(KEY, String(state.thr)); } catch (_) {} }

  function apply() {
    try { window.InboundAudio && window.InboundAudio.setNoiseCancel(state.on, state.thr); } catch (_) {}
    try { window.NativeAudio && window.NativeAudio.setNoiseCancel(state.on, state.thr); } catch (_) {}
    // NC is phones-only now — deliberately NOT broadcast to in-app websites (overriding
    // their getUserMedia tripped Allstate's bot wall).
    for (const fn of subs) { try { fn({ ...state }); } catch (_) {} }
    paintButton();
  }
  function set(thr) {
    const t = clamp(thr);
    state = { on: t > 0, thr: t };
    save(); apply();
  }

  // ---- amplitude → dBFS helpers (lvl is 0..1 peak amplitude from the meter) ----
  function db(amp) { return 20 * Math.log10(Math.max(amp, 1e-5)); }
  function dbTxt(amp) { const v = db(amp); return (v <= -99 ? '−∞' : (v >= 0 ? '0' : Math.round(v))) + ' dB'; }
  // the line (threshold %) corresponds to amplitude thr/320 (meter uses lvl*320)
  function lineAmp(thr) { return thr / 320; }

  // ---------------------------------------------------------------- top-bar button
  let btn = null;
  function paintButton() {
    if (!btn) btn = document.getElementById('nc-btn');
    if (!btn) return;
    btn.classList.toggle('on', state.thr > 0);
    btn.setAttribute('aria-pressed', state.thr > 0 ? 'true' : 'false');
    btn.title = state.thr > 0 ? ('Noise cancel: line at ' + state.thr + '%') : 'Noise cancel: off';
  }

  // ---------------------------------------------------------------- modal
  let modal = null, rangeEl = null, valEl = null, fillEl = null, markEl = null, markDbEl = null, dbEl = null, dbNow = null;
  let floorAmp = 1, voiceAmp = 0, healthTimer = null;

  // Self-contained styling so the card is a solid, polished panel regardless of
  // the app's modal CSS (it was rendering transparent before).
  function injectStyle() {
    if (document.getElementById('nc-style')) return;
    const s = document.createElement('style');
    s.id = 'nc-style';
    s.textContent =
      '.nc-modal.modal{position:fixed;inset:0;z-index:10000;display:flex;align-items:center;justify-content:center;background:rgba(10,14,20,.55);backdrop-filter:blur(3px);-webkit-backdrop-filter:blur(3px);}' +
      '.nc-modal[hidden]{display:none;}' +
      '.nc-card{width:460px;max-width:calc(100vw - 32px);max-height:calc(100vh - 56px);overflow:auto;background:#fff;color:#1b2026;border:1px solid #e6e9ee;border-radius:18px;box-shadow:0 30px 80px rgba(0,0,0,.45);}' +
      '.nc-card .nc-head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:16px 20px;border-bottom:1px solid #eef1f5;}' +
      '.nc-card .nc-title{font-weight:700;font-size:15px;letter-spacing:-.01em;}' +
      '.nc-card .nc-close{background:transparent;border:0;font-size:20px;line-height:1;cursor:pointer;color:#8a929c;border-radius:8px;padding:2px 6px;}' +
      '.nc-card .nc-close:hover{background:#f1f3f6;color:#3a414b;}' +
      '.nc-card .nc-body{padding:18px 20px 22px;display:flex;flex-direction:column;gap:20px;}' +
      '.nc-row{display:flex;flex-direction:column;gap:9px;}' +
      '.nc-top{display:flex;align-items:center;justify-content:space-between;}' +
      '.nc-label{font-weight:600;font-size:13px;color:#2a313a;}' +
      '.nc-val{font-weight:700;font-size:13px;color:#16a34a;background:#e9f7ef;padding:2px 10px;border-radius:999px;}' +
      '.nc-scale{display:flex;justify-content:space-between;font-size:11px;color:#8a929c;}' +
      '.nc-hint{font-size:12px;line-height:1.5;color:#5a636e;}' +
      '.nc-hint b{color:#2a313a;}' +
      '.nc-range{width:100%;accent-color:#16a34a;height:6px;}' +
      '.nc-meter{position:relative;height:14px;border-radius:7px;background:#eef1f5;overflow:visible;margin-top:14px;}' +
      '.nc-fill{height:100%;border-radius:7px;background:linear-gradient(90deg,#16a34a,#22c55e);width:0%;transition:width .05s linear;}' +
      '.nc-fill.blocked{background:linear-gradient(90deg,#9aa3ad,#b6bec7);}' +
      '.nc-mark{position:absolute;top:-3px;bottom:-3px;width:2px;background:#e5484d;left:0%;}' +
      '.nc-markdb{position:absolute;top:-19px;transform:translateX(-50%);font-size:11px;font-weight:700;color:#e5484d;white-space:nowrap;pointer-events:none;}';
    document.head.appendChild(s);
  }

  function buildModal() {
    if (modal) return;
    injectStyle();
    modal = document.createElement('div');
    modal.className = 'modal nc-modal';
    modal.hidden = true;
    modal.innerHTML =
      '<div class="nc-card" role="dialog" aria-label="Noise cancellation">' +
        '<div class="nc-head">' +
          '<span class="nc-title">Noise cancellation · all phones &amp; sites</span>' +
          '<button id="nc-close" class="nc-close" title="Close">✕</button>' +
        '</div>' +
        '<div class="nc-body">' +
          '<div class="nc-row">' +
            '<div class="nc-top"><span class="nc-label">Voice gate</span><span id="nc-val" class="nc-val">Off</span></div>' +
            '<input id="nc-range" class="nc-range" type="range" min="0" max="100" step="1" value="0" title="Only sound louder than the line is sent">' +
            '<div class="nc-scale"><span>Off · passes everything</span><span>Only loud/close voice</span></div>' +
          '</div>' +
          '<div class="nc-row">' +
            '<div class="nc-top"><span class="nc-label">🎙 Mic level</span><span id="nc-db-now" class="nc-val" style="color:#2563eb;background:#eaf1fe">— dB</span></div>' +
            '<div class="nc-meter"><div id="nc-fill" class="nc-fill"></div><div id="nc-mark" class="nc-mark"></div><div id="nc-markdb" class="nc-markdb"></div></div>' +
            '<div id="nc-db" class="nc-hint">Speak normally to measure your levels…</div>' +
          '</div>' +
          '<div class="nc-row">' +
            '<div class="nc-top"><span class="nc-label">Audio health</span></div>' +
            '<div id="nc-audio-diag" class="nc-hint">—</div>' +
          '</div>' +
          '<div class="nc-row">' +
            '<div class="nc-hint">Set the line <em>above</em> the noise-floor dB and <em>below</em> your voice dB. Applies to the inbound phone, Phone 1 &amp; 2, and any website that uses your mic inside the app.</div>' +
          '</div>' +
        '</div>' +
      '</div>';
    document.body.appendChild(modal);
    modal.addEventListener('click', (e) => { if (e.target === modal) closeModal(); });
    modal.querySelector('#nc-close').addEventListener('click', closeModal);
    rangeEl = modal.querySelector('#nc-range');
    valEl = modal.querySelector('#nc-val');
    fillEl = modal.querySelector('#nc-fill');
    markEl = modal.querySelector('#nc-mark');
    markDbEl = modal.querySelector('#nc-markdb');
    dbEl = modal.querySelector('#nc-db');
    dbNow = modal.querySelector('#nc-db-now');
    rangeEl.addEventListener('input', () => { set(parseInt(rangeEl.value, 10) || 0); paintModal(); });

    // Live meter + dB tracking, fed by the shared mic monitor.
    try {
      window.InboundAudio && window.InboundAudio.setMicLevel((lvl) => {
        const pct = Math.max(0, Math.min(100, lvl * 320));
        if (fillEl) { fillEl.style.width = pct + '%'; fillEl.classList.toggle('blocked', state.thr > 0 && pct < state.thr); }
        floorAmp += (lvl - floorAmp) * (lvl < floorAmp ? 0.25 : 0.0008); // noise floor
        voiceAmp += (lvl - voiceAmp) * (lvl > voiceAmp ? 0.25 : 0.01);   // voice peaks
        if (dbNow) dbNow.textContent = dbTxt(lvl);
        if (dbEl) dbEl.innerHTML =
          'Now <b>' + dbTxt(lvl) + '</b> · noise floor <b>' + dbTxt(floorAmp) + '</b> · your voice <b>' + dbTxt(voiceAmp) + '</b> · line at <b>' + dbTxt(lineAmp(state.thr)) + '</b>';
      });
    } catch (_) {}
  }

  function paintModal() {
    if (!rangeEl) return;
    rangeEl.value = state.thr;
    const dbLine = dbTxt(lineAmp(state.thr));
    if (valEl) valEl.textContent = state.thr === 0 ? 'Off' : 'Line at ' + dbLine;
    if (markEl) markEl.style.left = state.thr + '%';
    if (markDbEl) { markDbEl.style.left = state.thr + '%'; markDbEl.style.display = state.thr > 0 ? 'block' : 'none'; markDbEl.textContent = dbLine; }
  }

  function refreshHealth() {
    const el = document.getElementById('nc-audio-diag'); if (!el) return;
    let d = null; try { d = window.InboundAudio && window.InboundAudio.getDiag(); } catch (_) {}
    if (!d || !d.rate) { el.textContent = 'Start a call to measure playback health.'; return; }
    const h = (d.under + d.trim) === 0 ? 'clean' : (d.under + d.trim) < 5 ? 'minor glitches' : '⚠ check network';
    el.innerHTML = 'Sample rate <b>' + d.rate + ' Hz</b> (' + h + ') · buffer ' + d.ms + 'ms · underruns ' + d.under + ' · skips ' + d.trim;
  }

  function openModal() {
    buildModal();
    paintModal();
    modal.hidden = false;
    floorAmp = 1; voiceAmp = 0;
    try { window.InboundAudio && window.InboundAudio.startMonitor(); } catch (_) {}
    refreshHealth(); if (healthTimer) clearInterval(healthTimer); healthTimer = setInterval(refreshHealth, 1500);
  }
  function closeModal() {
    if (!modal) return;
    modal.hidden = true;
    try { window.InboundAudio && window.InboundAudio.stopMonitor(); } catch (_) {}
    if (fillEl) fillEl.style.width = '0%';
    if (healthTimer) { clearInterval(healthTimer); healthTimer = null; }
  }

  // ---------------------------------------------------------------- init
  function init() {
    btn = document.getElementById('nc-btn');
    if (btn) btn.addEventListener('click', () => { modal && !modal.hidden ? closeModal() : openModal(); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && modal && !modal.hidden) closeModal(); });
    paintButton();
    apply(); // push the loaded setting to every surface at startup
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();

  return {
    get: () => ({ ...state }),
    set,                                   // set(threshold 0..100)
    onChange: (fn) => { if (typeof fn === 'function') subs.push(fn); },
    open: openModal,
  };
})();
