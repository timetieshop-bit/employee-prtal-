// obline.js — the agent's OUTBOUND LINE for the voice-broadcast (press-1) feature.
//
// It drives a dedicated NATIVE phone (a second InboundPhone in the main process,
// registered to the /obws switch over plain-RTP SIP-over-WS — NOT WebRTC/JsSIP,
// which the switch's G.711 offer can't negotiate). When the agent turns the dialer
// Active this registers + advertises availability; when the switch connects a press-1
// customer, it arrives as an incoming call, is auto-answered, and shown in the dialer
// pane with Mute / Hold / End + dispositions. Audio runs through OblineAudio.
// Nothing in phone.js / autodial.js / inbound is touched — it only READS the
// Active/Pause buttons to know when to be available.
(function obline() {
  const P = window.portal;
  const $ = (id) => document.getElementById(id);
  const pane = $('ph-pane-autodial');
  if (!pane || !P || !P.oblineStart) return;

  const DISPOSITIONS = [
    ['not_interested', 'Not interested'], ['sale', 'Sale'],
  ];

  let enabled = false, started = false, hbTimer = null, onCall = false, curCaller = '', curLeadName = '', curLead = null;

  // ---------- UI card ----------
  function card() {
    let c = $('ob-card');
    if (!c) {
      c = document.createElement('div');
      c.id = 'ob-card'; c.className = 'ob-card'; c.hidden = true;
      c.innerHTML = `
        <div class="ob-top"><span class="ob-badge">📣 Broadcast call</span><span id="ob-state" class="ob-state">—</span></div>
        <div id="ob-wait" class="ob-wait" hidden></div>
        <div class="ob-lead"><div class="ad2-ava" id="ob-ava">#</div>
          <div class="ad2-lead-main"><div class="ad2-name" id="ob-name">Customer</div>
            <div class="ad2-phone" id="ob-phone"></div></div>
          <div class="ad2-timer" id="ob-timer">00:00</div></div>
        <div id="ob-lead-details" class="ob-lead-details" hidden></div>
        <div class="ob-ctls"><button class="ad2-ctl" id="ob-mute"><span class="ad2-ctl-ic">🎙️</span><span class="ad2-ctl-tx">Mute</span></button>
          <button class="ad2-ctl" id="ob-hold"><span class="ad2-ctl-ic">⏸</span><span class="ad2-ctl-tx">Hold</span></button>
          <button class="ad2-ctl danger" id="ob-end"><span class="ad2-ctl-ic">📵</span><span class="ad2-ctl-tx">End</span></button></div>
        <div class="ad2-dispo-wrap"><div class="ad2-dispo-ttl">Call outcome</div><div class="ad2-dispo" id="ob-dispo"></div></div>`;
      pane.appendChild(c);
      c.querySelector('#ob-dispo').innerHTML = DISPOSITIONS.map((d) => `<button class="ad2-dispo-btn" data-k="${d[0]}">${d[1]}</button>`).join('');
      c.querySelector('#ob-dispo').addEventListener('click', (e) => { const b = e.target.closest('.ad2-dispo-btn'); if (b) finish(b.dataset.k); });
      c.querySelector('#ob-end').addEventListener('click', () => { P.oblineHangup(); });
      c.querySelector('#ob-mute').addEventListener('click', () => toggleMute());
      c.querySelector('#ob-hold').addEventListener('click', () => toggleHold());
    }
    return c;
  }
  const initials = (n) => (String(n || '').trim().replace(/[^\d]/g, '').slice(-2) || '#');
  let tmr = null, tmrStart = 0;
  function startTimer() { tmrStart = Date.now(); if (tmr) return; tmr = setInterval(() => { const s = Math.floor((Date.now() - tmrStart) / 1000); const t = $('ob-timer'); if (t) t.textContent = String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0'); }, 500); }
  function stopTimer() { if (tmr) { clearInterval(tmr); tmr = null; } const t = $('ob-timer'); if (t) t.textContent = '00:00'; }
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[m]));
  const labelize = (k) => String(k).replace(/[_-]+/g, ' ').replace(/\b\w/g, (m) => m.toUpperCase());
  // Render whatever lead fields THIS lead actually has — nothing is shown for a
  // field the lead doesn't carry (a number-only lead shows just the number, no
  // empty "Name"/"Address" rows).
  function renderLead() {
    const name = (curLeadName || '').trim();
    const nm = $('ob-name'); const ph = $('ob-phone'); const av = $('ob-ava');
    if (nm) nm.textContent = name || curCaller || 'Customer';
    if (ph) ph.textContent = name ? (curCaller || '') : ''; // if we have a name, the number goes on the second line; otherwise the name line already shows the number
    if (av) av.textContent = initials(name || curCaller);
    const det = $('ob-lead-details'); if (!det) return;
    const lead = (curLead && typeof curLead === 'object') ? curLead : {};
    const order = ['address', 'address2', 'city', 'state', 'zip', 'zipcode', 'postal', 'email', 'company', 'dob', 'notes'];
    const rows = []; const seen = {};
    const add = (k, v) => { if (v == null) return; v = String(v).trim(); if (!v) return; rows.push([labelize(k), v]); };
    for (const k of order) { if (lead[k] != null) { add(k, lead[k]); seen[k] = 1; } }
    for (const k of Object.keys(lead)) { if (!seen[k] && k !== 'name' && k !== 'number') add(k, lead[k]); }
    det.innerHTML = rows.map(([l, v]) => `<div class="ob-ld-row"><span class="ob-ld-l">${esc(l)}</span><span class="ob-ld-v">${esc(v)}</span></div>`).join('');
    det.hidden = rows.length === 0;
  }
  function showCard(state) {
    const c = card(); c.hidden = false;
    renderLead();
    $('ob-state').textContent = state || 'Connected';
    try { pane.hidden = false; } catch (_) {}
  }
  function hideCard() { const c = $('ob-card'); if (c) c.hidden = true; stopTimer(); }
  let muted = false, held = false;
  function toggleMute() { muted = !muted; P.oblineMute(muted); const b = $('ob-mute'); if (b) { b.classList.toggle('active', muted); b.querySelector('.ad2-ctl-ic').textContent = muted ? '🔇' : '🎙️'; b.querySelector('.ad2-ctl-tx').textContent = muted ? 'Muted' : 'Mute'; } }
  function toggleHold() { held = !held; P.oblineHold(held); const b = $('ob-hold'); if (b) { b.classList.toggle('active', held); b.querySelector('.ad2-ctl-tx').textContent = held ? 'Resume' : 'Hold'; } $('ob-state').textContent = held ? 'On hold' : 'Connected'; }

  // ---------- phone events ----------
  if (P.onOblineEvent) P.onOblineEvent((ev) => {
    if (!ev) return;
    if (ev.type === 'incoming') {
      curCaller = ev.caller || '';
      curLeadName = ev.leadName || '';
      curLead = (ev.lead && typeof ev.lead === 'object') ? ev.lead : null;
      onCall = true; muted = false; held = false;
      try { window.OblineAudio && window.OblineAudio.start(); } catch (_) {}
      P.oblineAnswer();
      showCard('Connecting…');
    } else if (ev.type === 'answered') {
      onCall = true; showCard('Connected'); startTimer(); beat(true); // refresh on-hold count now
    } else if (ev.type === 'ended' || ev.type === 'failed') {
      endSession();
    }
  });
  function endSession() {
    hideCard();
    onCall = false; curCaller = ''; curLeadName = ''; curLead = null; muted = false; held = false;
    updateWaiting(0);
    const m = $('ob-mute'); if (m) { m.classList.remove('active'); m.querySelector('.ad2-ctl-ic').textContent = '🎙️'; m.querySelector('.ad2-ctl-tx').textContent = 'Mute'; }
    const h = $('ob-hold'); if (h) { h.classList.remove('active'); h.querySelector('.ad2-ctl-tx').textContent = 'Hold'; }
    try { window.OblineAudio && window.OblineAudio.stop(); } catch (_) {}
    if (!enabled) P.oblineStop();
  }
  async function finish(dispo) {
    try { await P.broadcastDispo({ disposition: dispo }); } catch (_) {}
    P.oblineHangup();
    endSession();
  }

  // ---------- register / availability ----------
  async function enable() {
    if (enabled) return;
    let r; try { r = await P.broadcastIdentity(); } catch (_) { r = null; }
    if (!r || !r.ok || !r.enabled || !r.sip || !r.sip.ext || !r.sip.wss) return; // not opted in / not configured
    const sip = r.sip;
    const cfg = { ext: sip.ext, secret: sip.secret, serviceHost: sip.host || (function () { try { return new URL(sip.wss).hostname; } catch (_) { return ''; } })(), servicePort: sip.port || 5090, wssUrl: sip.wss };
    const res = await P.oblineStart(cfg);
    if (!res || !res.ok) return;
    enabled = true; started = true;
    beat(true);
    if (hbTimer) clearInterval(hbTimer);
    hbTimer = setInterval(() => beat(true), 4000); // also refreshes the live on-hold count
  }
  function disable() {
    enabled = false;
    beat(false);
    if (hbTimer) { clearInterval(hbTimer); hbTimer = null; }
    if (!onCall) { try { P.oblineStop(); } catch (_) {} started = false; } // keep a live call; deregister when idle
  }
  async function beat(active) { try { const r = await P.broadcastActive(active); updateWaiting(r && r.waiting); } catch (_) {} }
  function updateWaiting(n) {
    const el = $('ob-wait'); if (!el) return;
    n = parseInt(n, 10) || 0;
    if (onCall && n > 0) { el.hidden = false; el.innerHTML = '<span class="ob-wait-dot"></span><b>' + n + '</b> ' + (n === 1 ? 'caller' : 'callers') + ' waiting on hold'; }
    else el.hidden = true;
  }

  // ---------- hook the dialer Active/Pause (from autodial.js) ----------
  function wireActive() {
    const act = $('ad-active'), pau = $('ad-pause');
    if (act) act.addEventListener('click', enable);
    if (pau) pau.addEventListener('click', disable);
    if (!act && !pau) setTimeout(wireActive, 800);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wireActive); else wireActive();
})();
