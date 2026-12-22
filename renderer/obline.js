// obline.js — the agent's OUTBOUND LINE for the voice-broadcast (press-1) feature.
//
// A dedicated JsSIP phone that registers to the in-house OUTBOUND switch over its
// own WSS (/obws) — separate from the manual Phone 1 (SignalWire) and the inbound
// phone. When the agent turns the dialer Active, this registers and advertises the
// agent as available; when the broadcast switch connects a customer who pressed the
// connect key, it arrives here as an incoming call, is auto-answered, and shown in
// the dialer pane with the disposition buttons. Nothing in phone.js/autodial.js is
// touched — this only READS the Active/Pause buttons to know when to be available.
(function obline() {
  const P = window.portal;
  const $ = (id) => document.getElementById(id);
  if (!P || !P.broadcastIdentity) return;

  let ua = null, ident = null, enabled = false, hbTimer = null;
  let curSession = null, curMeta = null;

  const DISPOSITIONS = [
    ['sale', 'Sale'], ['interested', 'Interested'], ['callback', 'Callback'],
    ['not_interested', 'Not interested'], ['wrong_number', 'Wrong number'],
    ['dnc', 'Do not call'], ['other', 'Other'],
  ];

  // ---------- UI (a card injected into the auto-dialer pane) ----------
  function pane() { return $('ph-pane-autodial') || document.body; }
  function card() {
    let c = $('ob-card');
    if (!c) {
      c = document.createElement('div');
      c.id = 'ob-card'; c.className = 'ob-card'; c.hidden = true;
      c.innerHTML = `
        <div class="ob-top"><span class="ob-badge">📣 Broadcast call</span><span id="ob-state" class="ob-state">—</span></div>
        <div class="ob-lead"><div class="ad2-ava" id="ob-ava">#</div>
          <div class="ad2-lead-main"><div class="ad2-name" id="ob-name">Customer</div>
            <div class="ad2-phone" id="ob-phone"></div><div class="ad2-meta" id="ob-meta"></div></div>
          <div class="ad2-timer" id="ob-timer">00:00</div></div>
        <div class="ob-ctls"><button class="ad2-ctl" id="ob-mute"><span class="ad2-ctl-ic">🎙️</span><span class="ad2-ctl-tx">Mute</span></button>
          <button class="ad2-ctl danger" id="ob-end"><span class="ad2-ctl-ic">📵</span><span class="ad2-ctl-tx">End</span></button></div>
        <div class="ad2-dispo-wrap"><div class="ad2-dispo-ttl">Call outcome</div><div class="ad2-dispo" id="ob-dispo"></div></div>`;
      pane().appendChild(c);
      c.querySelector('#ob-dispo').innerHTML = DISPOSITIONS.map((d) => `<button class="ad2-dispo-btn" data-k="${d[0]}">${d[1]}</button>`).join('');
      c.querySelector('#ob-dispo').addEventListener('click', (e) => { const b = e.target.closest('.ad2-dispo-btn'); if (b) finish(b.dataset.k); });
      c.querySelector('#ob-end').addEventListener('click', () => { if (curSession) try { curSession.terminate(); } catch (_) {} });
      c.querySelector('#ob-mute').addEventListener('click', () => toggleMute());
    }
    return c;
  }
  const initials = (n) => (String(n || '').trim().split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase() || '#');
  let tmr = null, tmrStart = 0;
  function startTimer() { tmrStart = Date.now(); if (tmr) return; tmr = setInterval(() => { const s = Math.floor((Date.now() - tmrStart) / 1000); const t = $('ob-timer'); if (t) t.textContent = String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0'); }, 500); }
  function stopTimer() { if (tmr) { clearInterval(tmr); tmr = null; } const t = $('ob-timer'); if (t) t.textContent = '00:00'; }
  function showCard(meta) {
    const c = card(); c.hidden = false;
    $('ob-name').textContent = meta.caller || 'Customer';
    $('ob-phone').textContent = meta.caller || '';
    $('ob-ava').textContent = initials(meta.caller);
    $('ob-meta').textContent = meta.campaign ? ('Campaign ' + meta.campaign) : 'Voice broadcast';
    $('ob-state').textContent = 'Connected';
    try { pane().hidden = false; } catch (_) {}
  }
  function hideCard() { const c = $('ob-card'); if (c) c.hidden = true; stopTimer(); }
  function toggleMute() {
    if (!curSession) return;
    const b = $('ob-mute'); const muted = b.classList.toggle('active');
    try { muted ? curSession.mute({ audio: true }) : curSession.unmute({ audio: true }); } catch (_) {}
    b.querySelector('.ad2-ctl-ic').textContent = muted ? '🔇' : '🎙️';
    b.querySelector('.ad2-ctl-tx').textContent = muted ? 'Muted' : 'Mute';
  }

  // ---------- registration ----------
  async function enable() {
    if (enabled) return;
    let r; try { r = await P.broadcastIdentity(); } catch (_) { r = null; }
    if (!r || !r.ok || !r.enabled || !r.sip || !r.sip.wss || !r.sip.ext) return; // not opted in / not configured
    ident = r;
    if (!window.JsSIP || !window.JsSIP.UA) return;
    try {
      const domain = (function () { try { return new URL(r.sip.wss).host; } catch (_) { return r.sip.host || 'outbound'; } })();
      const socket = new window.JsSIP.WebSocketInterface(r.sip.wss);
      ua = new window.JsSIP.UA({
        sockets: [socket],
        uri: 'sip:' + r.sip.ext + '@' + domain,
        authorization_user: r.sip.ext,
        password: r.sip.secret,
        display_name: r.sip.ext,
        register: true,
        session_timers: false,
        user_agent: 'EmplPortalOutboundLine/1.0',
      });
      ua.on('newRTCSession', (e) => { if (e.originator === 'remote') onIncoming(e.session, e.request); });
      ua.start();
      enabled = true;
      beat(true);
      if (hbTimer) clearInterval(hbTimer);
      hbTimer = setInterval(() => beat(true), 20000); // keep the Active flag fresh
    } catch (_) { ua = null; }
  }
  function disable() {
    enabled = false;
    beat(false);
    if (hbTimer) { clearInterval(hbTimer); hbTimer = null; }
    // Let any live call finish; just stop registering/being available.
    if (ua && !curSession) { try { ua.stop(); } catch (_) {} ua = null; }
  }
  function beat(active) { try { P.broadcastActive(active); } catch (_) {} }

  // ---------- incoming broadcast call ----------
  function onIncoming(session, request) {
    // This UA is dedicated to the outbound switch — every call it receives IS a
    // press-1 connect, so answer unconditionally. (Do NOT gate on the X-Broadcast
    // header: some SIP stacks don't expose custom headers via getHeader, and
    // rejecting here made the switch re-ring in a tight loop.)
    if (curSession) { try { session.terminate({ status_code: 486 }); } catch (_) {} return; } // already on one
    curSession = session;
    const gh = (n) => { try { return (request && request.getHeader) ? request.getHeader(n) : null; } catch (_) { return null; } };
    curMeta = {
      campaign: gh('X-Campaign') ? decodeURIComponent(gh('X-Campaign')) : '',
      lead: gh('X-Lead') ? decodeURIComponent(gh('X-Lead')) : '',
      caller: gh('X-Caller') || '',
    };
    const attach = (pc) => { try { pc.addEventListener('track', (ev) => { if (ev.streams && ev.streams[0]) { const el = $('sip-remote-ob'); if (el) el.srcObject = ev.streams[0]; } }); } catch (_) {} };
    session.on('peerconnection', (e) => attach(e.peerconnection));
    session.on('accepted', () => { showCard(curMeta); startTimer(); });
    session.on('confirmed', () => { showCard(curMeta); startTimer(); });
    session.on('ended', () => endSession());
    session.on('failed', (e) => { try { console.warn('[obline] call failed', e && e.cause); } catch (_) {} endSession(); });
    try {
      session.answer({ mediaConstraints: { audio: true, video: false }, pcConfig: { iceServers: [] } });
      if (session.connection) attach(session.connection);
      showCard(curMeta);
    } catch (err) { try { console.error('[obline] answer failed', err); } catch (_) {} endSession(); }
  }
  function endSession() {
    hideCard();
    curSession = null; curMeta = null;
    const b = $('ob-mute'); if (b) { b.classList.remove('active'); b.querySelector('.ad2-ctl-ic').textContent = '🎙️'; b.querySelector('.ad2-ctl-tx').textContent = 'Mute'; }
    if (!enabled && ua) { try { ua.stop(); } catch (_) {} ua = null; } // disabled while on a call — now clean up
  }
  async function finish(dispo) {
    const meta = curMeta;
    try { if (meta) await P.broadcastDispo({ lead_id: meta.lead, campaign_id: meta.campaign, disposition: dispo }); } catch (_) {}
    if (curSession) { try { curSession.terminate(); } catch (_) {} }
    endSession();
  }

  // ---------- hook the dialer Active/Pause (from autodial.js) ----------
  function wireActive() {
    const act = $('ad-active'), pau = $('ad-pause');
    if (act) act.addEventListener('click', enable);
    if (pau) pau.addEventListener('click', disable);
    // If the pane isn't present yet, retry shortly (scripts load in order, but be safe).
    if (!act && !pau) setTimeout(wireActive, 800);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wireActive); else wireActive();
})();
