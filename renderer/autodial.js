// autodial.js — outbound auto-dialer, a 2nd phone living inside the Phone 1 panel.
//
// It is independent of both the inbound ACD and the manual Phone 1 dialer: it owns
// its own SignalWire session through window.DialerLine, so the agent can be on an
// auto-dial call and still place a manual call on the same phone (both live).
//
// Active/Pause (default Pause) gates the loop. When Active and the line is free it
// pulls the next lead (dialer_next), dials it, and on connect shows Hold/Mute/End +
// a disposition picker. Non-connects (busy/no-answer/failed) are auto-reported.
(function autodial() {
  const P = window.portal;
  const $ = (id) => document.getElementById(id);
  const pane = $('ph-pane-autodial');
  if (!pane || !P || !P.dialerNext) return;

  const DISPOSITIONS = [
    ['sale', 'Sale'], ['interested', 'Interested'], ['callback', 'Callback'],
    ['not_interested', 'Not interested'], ['wrong_number', 'Wrong number'],
    ['dnc', 'Do not call'], ['other', 'Other'],
  ];
  const POLL_MS = 1500;
  const DIAL_TIMEOUT_MS = 60000;   // abandon a call that never connects/fails
  const DISPO_TIMEOUT_MS = 45000;  // auto-dispose if the agent walks away

  let enabled = false;                 // Active?  (default Pause)
  let state = 'idle';                  // idle | dialing | connected | dispo
  let lead = null, campaign = null;
  let answered = false, lastDuration = 0, pendingDispo = null;
  let nextDialAt = 0;
  let dialTimer = null, dispoTimer = null, tick = null;

  // ---------- small helpers ----------
  const initials = (n) => (String(n || '').trim().split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase() || '#');
  function clearTimers() {
    if (dialTimer) { clearTimeout(dialTimer); dialTimer = null; }
    if (dispoTimer) { clearTimeout(dispoTimer); dispoTimer = null; }
  }
  function setStateChip() {
    const c = $('ad2-state'); if (!c) return;
    const live = window.DialerLine && window.DialerLine.busy();
    if (live) { c.textContent = 'On call'; c.className = 'ad2-state-chip live'; }
    else if (enabled) { c.textContent = 'Active'; c.className = 'ad2-state-chip active'; }
    else { c.textContent = 'Paused'; c.className = 'ad2-state-chip paused'; }
    const dot = $('ph-ad-live');
    if (dot) { dot.hidden = !(live || enabled); dot.className = 'ph-ad-live' + (live ? ' call' : ''); }
  }
  function setStatus(html, cls) {
    const el = $('ad-status'); if (!el) return;
    el.innerHTML = html; el.className = 'ad2-status' + (cls ? ' ' + cls : '');
  }
  function showCallUI(on) {
    $('ad-call').hidden = !on;
    $('ad-idle').hidden = on;
  }
  function paintLead() {
    if (!lead) return;
    $('ad-ava').textContent = initials(lead.name || lead.phone);
    $('ad-lead-name').textContent = lead.name || 'Lead';
    $('ad-lead-phone').textContent = lead.phone || '';
    let meta = 'Attempt ' + (lead.attempts || 0) + (campaign ? ' · ' + campaign.name : '');
    if (lead.data && typeof lead.data === 'object') {
      const extra = Object.keys(lead.data).map((k) => lead.data[k]).filter(Boolean).slice(0, 2).join(' · ');
      if (extra) meta += ' · ' + extra;
    }
    $('ad-lead-meta').textContent = meta;
  }
  function setCallState(txt) { const e = $('ad-call-state'); if (e) e.textContent = txt; }
  function showCtls(on) { $('ad-ctls').hidden = !on; }
  function showDispo(on) {
    const wrap = $('ad-dispo-wrap'); const box = $('ad-dispo');
    if (!on) { wrap.hidden = true; box.innerHTML = ''; return; }
    wrap.hidden = false;
    box.innerHTML = DISPOSITIONS.map((d) => `<button class="ad2-dispo-btn" data-k="${d[0]}">${d[1]}</button>`).join('');
  }

  // ---------- call timer ----------
  let tmr = null, tmrStart = 0;
  function startTimer() { tmrStart = Date.now(); if (tmr) return; tmr = setInterval(() => { const s = Math.floor((Date.now() - tmrStart) / 1000); $('ad-timer').textContent = String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0'); }, 500); }
  function stopTimer() { if (tmr) { clearInterval(tmr); tmr = null; } $('ad-timer').textContent = '00:00'; }

  // ---------- pane open/close ----------
  function openPane() { pane.hidden = false; }
  function closePane() { pane.hidden = true; }
  const openBtn = $('phone-ad-open');
  if (openBtn) openBtn.addEventListener('click', openPane);
  const backBtn = $('ad-back'); if (backBtn) backBtn.addEventListener('click', closePane);
  // Switching to a bottom phone tab closes the dialer overlay.
  document.querySelectorAll('.ph-tab').forEach((t) => t.addEventListener('click', closePane));

  // ---------- Active / Pause ----------
  function setEnabled(on) {
    enabled = !!on;
    $('ad-active').classList.toggle('on', enabled);
    $('ad-pause').classList.toggle('on', !enabled);
    if (enabled) { nextDialAt = Date.now(); if (state === 'idle') setStatus('Active — finding the next lead…', 'go'); $('ad-idle-sub').textContent = 'Dialing automatically while Active.'; }
    else { if (state === 'idle') setStatus('Paused — press <b>Active</b> to start dialing.'); $('ad-idle-sub').textContent = 'Turn on Active to pull the next lead.'; }
    setStateChip();
  }
  $('ad-active').addEventListener('click', () => setEnabled(true));
  $('ad-pause').addEventListener('click', () => setEnabled(false));

  // ---------- in-call controls ----------
  $('ad-mute').addEventListener('click', () => {
    if (!window.DialerLine) return;
    const m = !window.DialerLine.muted(); window.DialerLine.mute(m);
    const b = $('ad-mute'); b.classList.toggle('active', m);
    b.querySelector('.ad2-ctl-ic').textContent = m ? '🔇' : '🎙️';
    b.querySelector('.ad2-ctl-tx').textContent = m ? 'Muted' : 'Mute';
  });
  $('ad-hold').addEventListener('click', () => {
    if (!window.DialerLine) return;
    const h = !window.DialerLine.held(); window.DialerLine.hold(h);
    const b = $('ad-hold'); b.classList.toggle('active', h);
    b.querySelector('.ad2-ctl-tx').textContent = h ? 'Resume' : 'Hold';
    setCallState(h ? 'On hold' : 'In call');
  });
  $('ad-hangup').addEventListener('click', () => { if (window.DialerLine && window.DialerLine.busy()) window.DialerLine.hangup(); });

  // ---------- disposition ----------
  $('ad-dispo').addEventListener('click', (e) => {
    const b = e.target.closest('.ad2-dispo-btn'); if (!b) return;
    const k = b.dataset.k; clearTimers();
    if (window.DialerLine && window.DialerLine.busy()) { pendingDispo = k; setCallState('Ending…'); window.DialerLine.hangup(); }
    else finish('connected', k);
  });

  // ---------- dial / finish ----------
  async function pullAndDial() {
    state = 'dialing';
    let res; try { res = await P.dialerNext(); } catch (_) { res = { ok: false }; }
    if (!enabled) { state = 'idle'; return; }
    if (!res || !res.ok) { setStatus('Server error — retrying…', 'warn'); state = 'idle'; nextDialAt = Date.now() + 8000; return; }
    if (!res.lead) {
      if (res.reason === 'not_enabled') { setStatus('This account is not enabled for auto-dial.', 'warn'); setEnabled(false); return; }
      setStatus('No leads to dial — waiting…', 'idle'); state = 'idle'; nextDialAt = Date.now() + 6000; return;
    }
    lead = res.lead; campaign = res.campaign || null; answered = false; lastDuration = 0; pendingDispo = null;
    showCallUI(true); showCtls(false); showDispo(false); stopTimer();
    paintLead(); setCallState('Calling…'); setStatus('', '');
    clearTimers();
    dialTimer = setTimeout(() => { if (window.DialerLine && window.DialerLine.busy()) window.DialerLine.hangup(); else finish('no_answer', ''); }, DIAL_TIMEOUT_MS);
    try { window.DialerLine.dial(lead.phone, campaign ? campaign.caller_id : ''); } catch (_) { finish('failed', ''); }
    setStateChip();
  }

  function mapCause(c) {
    c = String(c || '').toLowerCase();
    if (c.indexOf('busy') !== -1) return 'busy';
    if (c.indexOf('no answer') !== -1 || c.indexOf('timeout') !== -1 || c.indexOf('cancel') !== -1 || c.indexOf('expire') !== -1) return 'no_answer';
    if (c.indexOf('not found') !== -1 || c.indexOf('unavailable') !== -1 || c.indexOf('reject') !== -1 || c.indexOf('not_registered') !== -1) return 'failed';
    return 'no_answer';
  }

  async function finish(result, disposition) {
    clearTimers(); stopTimer();
    const sendLead = lead, dur = lastDuration;
    const rate = (campaign && campaign.dial_rate ? campaign.dial_rate : 5);
    showCtls(false); showDispo(false); showCallUI(false);
    try { if (sendLead) await P.dialerResult({ lead_id: sendLead.id, result, disposition: disposition || '', answered: answered ? 1 : 0, duration: dur }); } catch (_) {}
    lead = null; campaign = null; answered = false; lastDuration = 0; pendingDispo = null;
    state = 'idle'; nextDialAt = Date.now() + rate * 1000;
    if (enabled) setStatus('Logged ' + labelFor(disposition || result) + ' — next call shortly…', 'go');
    else setStatus('Paused — press <b>Active</b> to start dialing.');
    setStateChip();
  }
  function labelFor(k) { const d = DISPOSITIONS.find((x) => x[0] === k); return d ? d[1].toLowerCase() : (k || 'call'); }

  // ---------- DialerLine events ----------
  function onEvent(ev) {
    switch (ev.type) {
      case 'calling': state = 'dialing'; setCallState('Calling…'); setStateChip(); break;
      case 'ringing': setCallState('Ringing…'); break;
      case 'answered':
        answered = true; state = 'connected'; if (dialTimer) { clearTimeout(dialTimer); dialTimer = null; }
        openPane(); // bring the live auto-dial call forward for the agent
        setCallState('In call'); startTimer(); showCtls(true); showDispo(true);
        setStatus('Connected — talk, then pick an outcome.', 'go'); setStateChip();
        break;
      case 'ended':
        lastDuration = ev.duration || lastDuration;
        if (!answered) { finish('no_answer', ''); }
        else if (pendingDispo) { finish('connected', pendingDispo); }
        else {
          state = 'dispo'; stopTimer(); showCtls(false); showDispo(true);
          setCallState('Call ended'); setStatus('Call ended — pick an outcome.', 'warn');
          dispoTimer = setTimeout(() => { if (state === 'dispo') finish('connected', 'other'); }, DISPO_TIMEOUT_MS);
          setStateChip();
        }
        break;
      case 'failed':
        if (!answered) finish(mapCause(ev.cause), '');
        break;
    }
  }
  if (window.DialerLine && window.DialerLine.onEvent) window.DialerLine.onEvent(onEvent);

  // ---------- main loop ----------
  tick = setInterval(() => {
    if (!enabled || state !== 'idle') return;
    if (Date.now() < nextDialAt) return;
    if (!window.DialerLine) return;
    if (!window.DialerLine.ready()) {
      setStatus(window.DialerLine.registered() ? 'Line busy — waiting…' : 'Phone not registered yet — waiting…', 'idle');
      return;
    }
    pullAndDial();
  }, POLL_MS);

  setEnabled(false); // default Pause
})();
