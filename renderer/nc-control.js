// nc-control.js — ONE global noise-cancel (voice gate) for the whole app.
//
// Scope:
//   • Inbound phone   → InboundAudio.setNoiseCancel  (mic-worklet gate @8k)
//   • Phone 1 / 2     → NativeAudio.setNoiseCancel    (same mic-worklet gate)
//   • Any in-app site → main process broadcasts the setting to the webview preload,
//                       which gates getUserMedia with an inlined 'nc-gate' worklet.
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
    try { window.portal && window.portal.ncSet && window.portal.ncSet(state.on, state.thr); } catch (_) {} // → main → webview pages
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
  let modal = null, rangeEl = null, valEl = null, fillEl = null, markEl = null, dbEl = null;
  let floorAmp = 1, voiceAmp = 0, haveLevel = false;

  function buildModal() {
    if (modal) return;
    modal = document.createElement('div');
    modal.className = 'modal nc-modal';
    modal.hidden = true;
    modal.innerHTML =
      '<div class="modal-card nc-card" role="dialog" aria-label="Noise cancellation" style="max-width:460px">' +
        '<div class="inb-settings-head">' +
          '<span class="inb-settings-title">Noise cancellation · all phones &amp; sites</span>' +
          '<button id="nc-close" class="inb-ic" title="Close">✕</button>' +
        '</div>' +
        '<div class="inb-settings-body">' +
          '<div class="inb-set-row">' +
            '<div class="inb-set-top"><span class="inb-set-label">Voice gate</span><span id="nc-val" class="inb-set-val">Off</span></div>' +
            '<input id="nc-range" class="inb-range" type="range" min="0" max="100" step="1" value="0" title="Only sound louder than the line is sent">' +
            '<div class="inb-range-scale"><span>Off · passes everything</span><span>Only loud/close voice</span></div>' +
          '</div>' +
          '<div class="inb-set-row">' +
            '<div class="inb-set-top"><span class="inb-set-label">🎙 Mic level</span><span id="nc-db-now" class="inb-set-val">— dB</span></div>' +
            '<div class="inb-meter"><div id="nc-meter-fill" class="inb-meter-fill"></div><div id="nc-meter-mark" class="inb-meter-mark"></div></div>' +
            '<div id="nc-db" class="inb-set-hint">Speak normally to measure your levels…</div>' +
          '</div>' +
          '<div class="inb-set-row">' +
            '<div class="inb-set-hint">Set the line <em>above</em> the noise-floor dB and <em>below</em> your voice dB. Applies to the inbound phone, Phone 1 &amp; 2, and any website that uses your mic inside the app.</div>' +
          '</div>' +
        '</div>' +
      '</div>';
    document.body.appendChild(modal);
    // backdrop click + close
    modal.addEventListener('click', (e) => { if (e.target === modal) closeModal(); });
    modal.querySelector('#nc-close').addEventListener('click', closeModal);
    rangeEl = modal.querySelector('#nc-range');
    valEl = modal.querySelector('#nc-val');
    fillEl = modal.querySelector('#nc-meter-fill');
    markEl = modal.querySelector('#nc-meter-mark');
    dbEl = modal.querySelector('#nc-db');
    const dbNow = modal.querySelector('#nc-db-now');
    rangeEl.addEventListener('input', () => { set(parseInt(rangeEl.value, 10) || 0); paintModal(); });

    // live meter + dB tracking, fed by the shared mic monitor
    try {
      window.InboundAudio && window.InboundAudio.setMicLevel((lvl) => {
        haveLevel = true;
        const pct = Math.max(0, Math.min(100, lvl * 320));
        if (fillEl) { fillEl.style.width = pct + '%'; fillEl.classList.toggle('blocked', state.thr > 0 && pct < state.thr); }
        // noise floor: drops fast to quiet, rises very slowly; voice: rises fast to peaks, decays slowly
        floorAmp += (lvl - floorAmp) * (lvl < floorAmp ? 0.25 : 0.0008);
        voiceAmp += (lvl - voiceAmp) * (lvl > voiceAmp ? 0.25 : 0.01);
        if (dbNow) dbNow.textContent = dbTxt(lvl);
        if (dbEl) dbEl.innerHTML =
          'Now <b>' + dbTxt(lvl) + '</b> · noise floor <b>' + dbTxt(floorAmp) + '</b> · your voice <b>' + dbTxt(voiceAmp) + '</b> · line at <b>' + dbTxt(lineAmp(state.thr)) + '</b>';
      });
    } catch (_) {}
  }

  function paintModal() {
    if (!rangeEl) return;
    rangeEl.value = state.thr;
    rangeEl.style.setProperty('--fill', state.thr + '%');
    if (valEl) valEl.textContent = state.thr === 0 ? 'Off' : 'Line at ' + state.thr + '%';
    if (markEl) { markEl.style.left = state.thr + '%'; markEl.classList.toggle('on', state.thr > 0); }
  }

  function openModal() {
    buildModal();
    paintModal();
    modal.hidden = false;
    floorAmp = 1; voiceAmp = 0; haveLevel = false;
    try { window.InboundAudio && window.InboundAudio.startMonitor(); } catch (_) {}
  }
  function closeModal() {
    if (!modal) return;
    modal.hidden = true;
    try { window.InboundAudio && window.InboundAudio.stopMonitor(); } catch (_) {}
    if (fillEl) fillEl.style.width = '0%';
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
