// autodial.js — client-side progressive auto-dialer.
//
// Fills the agent's idle time with outbound calls, WITHOUT touching inbound logic:
// it only dials Phone 1 (SignalWire) when the agent is Active, auto-dial is on,
// and both the inbound phone and Phone 1 are idle. Around each outbound call it
// pauses inbound (via window.Inbound) so the ACD never routes a queue call into an
// agent who is mid auto-dial, then resumes. Inbound always wins: if a queue call
// is up, the dialer simply doesn't pull a lead.
//
// Flow:  idle --next--> dialing --answered--> connected --ended--> dispo --pick--> idle
//                           \--failed/no-answer--> (auto-report) --> idle
(function autodial() {
  const P = window.portal;
  const $ = (id) => document.getElementById(id);
  if (!$('ad-wrap')) return;

  const DISPOSITIONS = [
    ['sale', 'Sale'], ['interested', 'Interested'], ['callback', 'Callback'],
    ['not_interested', 'Not interested'], ['wrong_number', 'Wrong number'],
    ['dnc', 'Do not call'], ['other', 'Other'],
  ];
  const POLL_MS = 2000;       // how often we check whether we can dial
  const DIAL_TIMEOUT_MS = 60000;  // give up on a call that never answers/fails
  const DISPO_TIMEOUT_MS = 45000; // auto-dispose if the agent walks away

  let enabled = false;
  let state = 'off';          // off | idle | dialing | connected | dispo
  let lead = null, campaign = null;
  let ourCall = false;        // true only while a dialer-placed call is live
  let nextDialAt = 0;         // cooldown gate
  let dialTimer = null, dispoTimer = null;
  let answered = false, lastDuration = 0;

  const toggle = $('ad-toggle');

  function setStatus(txt, cls) {
    const el = $('ad-status'); if (!el) return;
    el.textContent = txt; el.className = 'ad-status' + (cls ? ' ' + cls : '');
  }
  function showLead() {
    const box = $('ad-lead');
    if (!lead) { box.hidden = true; return; }
    box.hidden = false;
    $('ad-lead-name').textContent = lead.name || 'Lead';
    $('ad-lead-phone').textContent = lead.phone || '';
    let meta = 'Attempt ' + ((lead.attempts || 0)) + (campaign ? ' · ' + campaign.name : '');
    if (lead.data && typeof lead.data === 'object') {
      const extra = Object.keys(lead.data).map((k) => lead.data[k]).filter(Boolean).slice(0, 2).join(' · ');
      if (extra) meta += ' · ' + extra;
    }
    $('ad-lead-meta').textContent = meta;
  }
  function showDispo(on) {
    const box = $('ad-dispo');
    if (!on) { box.hidden = true; box.innerHTML = ''; return; }
    box.hidden = false;
    box.innerHTML = DISPOSITIONS.map((d) => `<button class="ad-dispo-btn" data-k="${d[0]}">${d[1]}</button>`).join('');
  }
  function clearTimers() {
    if (dialTimer) { clearTimeout(dialTimer); dialTimer = null; }
    if (dispoTimer) { clearTimeout(dispoTimer); dispoTimer = null; }
  }

  function eligible() {
    return !!(window.Phone1 && window.Inbound &&
      window.Inbound.isActive() && !window.Inbound.isOnCall() &&
      window.Phone1.registered() && !window.Phone1.busy());
  }

  async function pullAndDial() {
    state = 'dialing';
    let res;
    try { res = await P.dialerNext(); } catch (_) { res = { ok: false }; }
    if (!enabled) { state = 'idle'; return; }               // toggled off while fetching
    if (!res || !res.ok) { setStatus('Server error — retrying', 'warn'); state = 'idle'; nextDialAt = Date.now() + 8000; return; }
    if (!res.lead) {
      if (res.reason === 'not_enabled') { setStatus('Not enabled for auto-dial', 'warn'); enabled = false; if (toggle) toggle.checked = false; state = 'off'; return; }
      setStatus('No leads to dial — waiting', 'idle'); state = 'idle'; nextDialAt = Date.now() + 6000; return;
    }
    lead = res.lead; campaign = res.campaign || null; answered = false; lastDuration = 0;
    showLead();
    setStatus('Calling ' + (lead.name || lead.phone) + '…', 'live');
    ourCall = true;
    // Pause inbound for the duration of this outbound call (resumed in finish()).
    try { window.Inbound.pauseForOutbound(); } catch (_) {}
    clearTimers();
    dialTimer = setTimeout(() => { if (ourCall) { try { window.Phone1.hangup(); } catch (_) {} finish('no_answer', ''); } }, DIAL_TIMEOUT_MS);
    try { window.Phone1.dial(lead.phone, campaign ? campaign.caller_id : ''); } catch (_) { finish('failed', ''); }
  }

  function mapCause(cause) {
    const c = String(cause || '').toLowerCase();
    if (c.indexOf('busy') !== -1) return 'busy';
    if (c.indexOf('no answer') !== -1 || c.indexOf('timeout') !== -1 || c.indexOf('cancel') !== -1 || c.indexOf('expire') !== -1) return 'no_answer';
    if (c.indexOf('not found') !== -1 || c.indexOf('unavailable') !== -1 || c.indexOf('reject') !== -1 || c.indexOf('incompatible') !== -1) return 'failed';
    return 'no_answer';
  }

  async function finish(result, disposition) {
    clearTimers();
    const sendLead = lead; const dur = lastDuration;
    const rate = (campaign && campaign.dial_rate ? campaign.dial_rate : 5);
    ourCall = false; showDispo(false);
    try { if (sendLead) await P.dialerResult({ lead_id: sendLead.id, result, disposition: disposition || '', answered: answered ? 1 : 0, duration: dur }); } catch (_) {}
    try { window.Inbound.resumeAfterOutbound(); } catch (_) {}
    lead = null; campaign = null; answered = false; lastDuration = 0;
    $('ad-lead').hidden = true;
    state = 'idle';
    nextDialAt = Date.now() + rate * 1000;
    if (enabled) setStatus('Ready — next call shortly', 'idle'); else setStatus('Off');
  }

  // ---- Phone 1 call events (only act on OUR dialer calls) ----
  function onPhoneEvent(ev) {
    if (!ourCall) return;
    if (ev.type === 'ringing') { setStatus('Ringing ' + (lead ? (lead.name || lead.phone) : '') + '…', 'live'); }
    else if (ev.type === 'answered') { answered = true; state = 'connected'; setStatus('On call — pick an outcome', 'live'); showDispo(true); if (dialTimer) { clearTimeout(dialTimer); dialTimer = null; } }
    else if (ev.type === 'ended') {
      if (answered) {
        lastDuration = ev.duration || 0;
        state = 'dispo'; setStatus('Call ended — pick an outcome', 'warn'); showDispo(true);
        dispoTimer = setTimeout(() => { if (state === 'dispo') finish('connected', 'other'); }, DISPO_TIMEOUT_MS);
      } else { finish('no_answer', ''); }
    }
    else if (ev.type === 'failed') { finish(mapCause(ev.cause), ''); }
  }

  // ---- disposition buttons ----
  $('ad-dispo').addEventListener('click', (e) => {
    const b = e.target.closest('.ad-dispo-btn'); if (!b) return;
    const k = b.dataset.k;
    // connected result + chosen disposition
    finish('connected', k);
  });

  // ---- toggle ----
  if (toggle) toggle.addEventListener('change', () => {
    enabled = toggle.checked;
    if (enabled) { state = (state === 'off') ? 'idle' : state; nextDialAt = Date.now(); setStatus('Ready', 'idle'); }
    else { if (state === 'idle' || state === 'off') { state = 'off'; setStatus('Off'); } else setStatus('Finishing current call…', 'warn'); }
  });

  if (window.Phone1 && window.Phone1.onEvent) window.Phone1.onEvent(onPhoneEvent);

  // ---- main loop ----
  setInterval(() => {
    if (!enabled) return;
    if (state !== 'idle') return;
    if (Date.now() < nextDialAt) return;
    if (!eligible()) { setStatus(window.Inbound && window.Inbound.isOnCall() ? 'Inbound call in progress' : 'Waiting (set phone Active)', 'idle'); return; }
    pullAndDial();
  }, POLL_MS);
})();
