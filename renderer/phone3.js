// Third softphone — a SECOND SignalWire line over JsSIP (WSS/WebRTC). A faithful
// clone of the primary Phone 1 UI (Keypad / Contacts / Recents, caller-ID picker,
// in-call overlay, minimized bar) on its own independent JsSIP UA, so all phones
// can be on a call at once. Config comes from the server as `phone3` (a separate
// SignalWire trunk, gated per user by sip3_enabled). NO dialer on this phone.
//
// Isolation notes vs phone.js:
//   • every element id is phone3-* / ph3-*, and its own audio sink is #sip-remote-3;
//   • class-based lookups (.ph-tab) are scoped to THIS panel so they never touch
//     Phone 1's tabs/panes;
//   • WSS-only (no native-UDP branch — that backend is owned by Phone 2) and no
//     auto-dialer line and no live-caption tap (owned by the Phone 1 controller).
(function () {
  const $ = (id) => document.getElementById(id);
  const panel = $('phone3-panel');
  const btn = $('phone3-btn');
  if (!panel || !btn) return;

  let cfg = null;
  let ua = null, session = null;
  let registered = false, inCall = false;
  let muted = false, held = false;
  let timerInt = null, callStart = 0;
  let building = false;
  let callerId = '';
  let callerIds = [];
  let contacts = [];
  let activePeer = '';      // number currently being called
  let dialAnsweredAt = 0;   // when the current outbound call was answered

  const hasLib = () => (!!(window.JsSIP && window.JsSIP.UA) && !window.__sipMissing);
  const available = () => !!cfg && hasLib();

  // ---------- config ----------
  function setConfig(c) {
    const changed = JSON.stringify(c || null) !== JSON.stringify(cfg);
    cfg = c || null;
    if (!cfg) { teardown(); btn.hidden = true; panel.hidden = true; return; }
    btn.hidden = false;
    const label = cfg.label || 'Phone 3';
    btn.title = label;
    const bt = $('phone3-btn-tx'); if (bt) bt.textContent = label;
    const tt = $('phone3-title'); if (tt) tt.textContent = label;
    callerIds = Array.isArray(cfg.callerIds) ? cfg.callerIds : [];
    contacts = Array.isArray(cfg.contacts) ? cfg.contacts : [];
    loadCallerId();
    renderSimMenu();
    renderContacts();
    renderRecents();
    if (changed) { teardown(); ensureUA(); }
  }

  // ---------- caller ID (SIM) ----------
  function cidKey() { return 'phone3Cid:' + (cfg ? cfg.user + '@' + cfg.domain : ''); }
  function loadCallerId() {
    let v = '';
    try { v = localStorage.getItem(cidKey()) || ''; } catch (_) {}
    if (callerIds.length) {
      const m = callerIds.find((c) => c.number === v);
      callerId = m ? m.number : callerIds[0].number;
    } else {
      callerId = v || (cfg && cfg.callerId) || '';
    }
    paintSim();
  }
  function saveCallerId(v) {
    callerId = (v || '').trim();
    try { localStorage.setItem(cidKey(), callerId); } catch (_) {}
    paintSim(); renderSimMenu();
  }
  function paintSim() {
    const named = callerIds.find((c) => c.number === callerId);
    const nm = $('phone3-sim-name'), nu = $('phone3-sim-num');
    if (nm) nm.textContent = named ? named.label || named.number : (callerId || 'Default');
    if (nu) nu.textContent = named && named.label ? ' · ' + named.number : (named ? '' : '');
  }
  function renderSimMenu() {
    const menu = $('phone3-sim-menu');
    if (!menu) return;
    menu.innerHTML = '';
    callerIds.forEach((c) => {
      const b = document.createElement('button');
      b.className = 'ph-sim-opt' + (c.number === callerId ? ' active' : '');
      b.innerHTML = '<b></b><span></span>';
      b.querySelector('b').textContent = c.label || c.number;
      b.querySelector('span').textContent = c.label ? c.number : '';
      b.addEventListener('click', () => { saveCallerId(c.number); menu.hidden = true; });
      menu.appendChild(b);
    });
    const custom = document.createElement('div');
    custom.className = 'ph-sim-custom';
    custom.innerHTML = '<input id="phone3-cid" type="text" inputmode="tel" placeholder="Custom caller ID" autocomplete="off" /><button id="phone3-cid-save">Set</button>';
    menu.appendChild(custom);
    custom.querySelector('#phone3-cid').value = callerIds.some((c) => c.number === callerId) ? '' : callerId;
    custom.querySelector('#phone3-cid-save').addEventListener('click', () => {
      const v = custom.querySelector('#phone3-cid').value.trim();
      if (v) { saveCallerId(v); menu.hidden = true; }
    });
  }

  // ---------- contacts ----------
  function initials(name) {
    const p = (name || '').trim().split(/\s+/).filter(Boolean);
    if (!p.length) return '#';
    return (p[0][0] + (p[1] ? p[1][0] : '')).toUpperCase();
  }
  function contactName(num) {
    const c = contacts.find((x) => (x.number || '').replace(/\D/g, '') === (num || '').replace(/\D/g, ''));
    return c ? c.name : '';
  }
  let contactQuery = '';
  function renderContacts() {
    const list = $('phone3-contacts-list'), empty = $('phone3-contacts-empty');
    if (!list) return;
    const q = contactQuery.trim().toLowerCase();
    const filtered = q
      ? contacts.filter((c) => (c.name || '').toLowerCase().includes(q) || (c.number || '').replace(/\s/g, '').includes(q.replace(/\s/g, '')))
      : contacts;
    list.innerHTML = '';
    if (empty) { empty.hidden = filtered.length > 0; empty.textContent = (q && !filtered.length) ? 'No matches.' : 'No contacts yet.'; }
    filtered.forEach((c) => {
      const row = document.createElement('div');
      row.className = 'ph-row';
      row.innerHTML = '<span class="ph-ava"></span><div class="ph-row-main"><div class="ph-row-nm"></div><div class="ph-row-nu"></div></div><button class="ph-row-call" title="Call">' +
        '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6.6 10.8a15 15 0 0 0 6.6 6.6l2.2-2.2a1 1 0 0 1 1-.25 11 11 0 0 0 3.4.55 1 1 0 0 1 1 1V20a1 1 0 0 1-1 1A17 17 0 0 1 3 4a1 1 0 0 1 1-1h3.3a1 1 0 0 1 1 1 11 11 0 0 0 .55 3.4 1 1 0 0 1-.25 1z"/></svg></button>';
      row.querySelector('.ph-ava').textContent = initials(c.name);
      row.querySelector('.ph-row-nm').textContent = c.name;
      row.querySelector('.ph-row-nu').textContent = c.number;
      row.addEventListener('click', () => { $('phone3-number').value = c.number; switchPane('keypad'); });
      row.querySelector('.ph-row-call').addEventListener('click', (e) => { e.stopPropagation(); $('phone3-number').value = c.number; placeCall(); });
      list.appendChild(row);
    });
  }

  // ---------- recents ----------
  function recentsKey() { return 'phone3Recents:' + (cfg ? cfg.user : ''); }
  function loadRecents() { try { return JSON.parse(localStorage.getItem(recentsKey()) || '[]'); } catch (_) { return []; } }
  function addRecent(num, dur) {
    if (!num) return;
    const list = loadRecents();
    list.unshift({ num, name: contactName(num), dur: dur || 0, ts: Date.now() });
    try { localStorage.setItem(recentsKey(), JSON.stringify(list.slice(0, 40))); } catch (_) {}
    renderRecents();
  }
  function timeAgo(ts) {
    const s = Math.floor((Date.now() - ts) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return Math.floor(s / 60) + 'm ago';
    if (s < 86400) return Math.floor(s / 3600) + 'h ago';
    return Math.floor(s / 86400) + 'd ago';
  }
  function fmtDur(d) { return d ? (Math.floor(d / 60) + ':' + String(d % 60).padStart(2, '0')) : ''; }
  function renderRecents() {
    const list = $('phone3-recents-list'), empty = $('phone3-recents-empty');
    if (!list) return;
    const items = loadRecents();
    list.innerHTML = '';
    if (empty) empty.hidden = items.length > 0;
    items.forEach((r) => {
      const row = document.createElement('div');
      row.className = 'ph-row';
      row.innerHTML = '<span class="ph-ava out">↗</span><div class="ph-row-main"><div class="ph-row-nm"></div><div class="ph-row-nu"></div></div><button class="ph-row-call" title="Call again">' +
        '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6.6 10.8a15 15 0 0 0 6.6 6.6l2.2-2.2a1 1 0 0 1 1-.25 11 11 0 0 0 3.4.55 1 1 0 0 1 1 1V20a1 1 0 0 1-1 1A17 17 0 0 1 3 4a1 1 0 0 1 1-1h3.3a1 1 0 0 1 1 1 11 11 0 0 0 .55 3.4 1 1 0 0 1-.25 1z"/></svg></button>';
      row.querySelector('.ph-row-nm').textContent = r.name || r.num;
      row.querySelector('.ph-row-nu').textContent = (r.name ? r.num + ' · ' : '') + timeAgo(r.ts) + (r.dur ? ' · ' + fmtDur(r.dur) : '');
      row.addEventListener('click', () => { $('phone3-number').value = r.num; switchPane('keypad'); });
      row.querySelector('.ph-row-call').addEventListener('click', (e) => { e.stopPropagation(); $('phone3-number').value = r.num; placeCall(); });
      list.appendChild(row);
    });
  }

  try { setConfig(window.portal.phone3Config ? window.portal.phone3Config() : null); } catch (_) {}
  if (window.portal && window.portal.onPhone3Config) window.portal.onPhone3Config(setConfig);

  // ---------- SIP bring-up (WSS only) ----------
  async function ensureUA() {
    if (ua || building || !cfg) return;
    if (!hasLib() && window.__sipReady) { setStatus('Loading phone…'); try { await window.__sipReady; } catch (_) {} }
    if (!hasLib()) { setStatus(window.__sipMissing ? 'Phone library failed to load' : 'Phone unavailable'); return; }
    building = true;
    try {
      const socket = new window.JsSIP.WebSocketInterface(cfg.ws);
      ua = new window.JsSIP.UA({
        sockets: [socket],
        uri: 'sip:' + cfg.user + '@' + cfg.domain,
        authorization_user: cfg.authUser || cfg.user,
        password: cfg.password,
        display_name: cfg.displayName || cfg.user,
        register: true,
        session_timers: false,
      });
      ua.on('connecting', () => setStatus('Connecting…'));
      ua.on('connected', () => setStatus('Registering…'));
      ua.on('disconnected', () => { setReg(false); setStatus('Reconnecting…'); });
      ua.on('registered', () => setReg(true));
      ua.on('unregistered', () => setReg(false));
      ua.on('registrationFailed', (e) => { setReg(false); setStatus('Register failed' + (e && e.cause ? ': ' + e.cause : '')); });
      ua.on('newRTCSession', (data) => {
        const s = data.session;
        if (s.direction !== 'outgoing') { try { s.terminate(); } catch (_) {} return; }
        const attach = (pc) => {
          try {
            pc.addEventListener('track', (ev) => {
              if (ev.streams && ev.streams[0]) {
                const el = $('sip-remote-3'); if (el) el.srcObject = ev.streams[0];
              }
            });
          } catch (_) {}
        };
        s.on('peerconnection', (e) => attach(e.peerconnection));
        if (s.connection) attach(s.connection);
      });
      setStatus('Connecting…');
      ua.start();
    } catch (e) { setStatus('Could not start phone'); ua = null; }
    finally { building = false; }
  }
  function teardown() {
    if (timerInt) { clearInterval(timerInt); timerInt = null; }
    if (session) { try { session.terminate(); } catch (_) {} session = null; }
    if (ua) { try { ua.stop(); } catch (_) {} ua = null; }
    registered = false; inCall = false; setReg(false);
  }

  // ---------- UI state ----------
  function setReg(v) {
    registered = v;
    // Both dots (topbar pill + panel header) carry the phone3-specific class.
    document.querySelectorAll('.phone3-dot').forEach((d) => {
      d.className = 'phone3-dot' + (v ? ' on' : ''); d.title = v ? 'Registered' : 'Not registered';
    });
    const tx = $('phone3-reg-tx'); if (tx) tx.textContent = v ? 'Ready' : 'Offline';
    if (v) setStatus('Ready');
  }
  function setStatus(t) { const s = $('phone3-status'); if (s) s.textContent = t; }
  function setState(t) { const s = $('phone3-state'); if (s) s.textContent = t; }

  function switchPane(which) {
    if (inCall) return; // tabs locked during a call
    ['keypad', 'contacts', 'recents'].forEach((p) => {
      const pane = $('ph3-pane-' + p); if (pane) pane.hidden = p !== which;
    });
    panel.querySelectorAll('.ph-tab').forEach((t) => t.classList.toggle('active', t.dataset.pane === which));
    const menu = $('phone3-sim-menu'); if (menu) menu.hidden = true;
  }

  function showCall(peer, state) {
    inCall = true; activePeer = peer;
    $('phone3-incall').hidden = false;
    $('phone3-peer').textContent = contactName(peer) || peer || 'Call';
    $('phone3-incall-ava').textContent = contactName(peer) ? initials(contactName(peer)) : '#';
    setState(state);
    const dw = $('phone3-dtmf-wrap'); if (dw) dw.hidden = false;
    const kt = $('phone3-keypad-toggle'); if (kt) kt.classList.add('active');
    paintMute(); paintHold(); paintMini();
  }
  function endCall() {
    const dur = (inCall && callStart) ? Math.floor((Date.now() - callStart) / 1000) : 0;
    if (activePeer) addRecent(activePeer, dur);
    inCall = false; muted = false; held = false; session = null; activePeer = '';
    stopTimer();
    $('phone3-incall').hidden = true;
    const d = $('phone3-dtmf'); if (d) d.value = '';
    paintMute(); paintHold(); paintMini();
    setStatus(registered ? 'Ready' : 'Offline');
  }
  function startTimer() {
    if (timerInt) return;
    callStart = Date.now();
    timerInt = setInterval(() => {
      const s = Math.floor((Date.now() - callStart) / 1000);
      const txt = String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
      $('phone3-timer').textContent = txt;
      const mt = $('phone3-mini-timer'); if (mt) mt.textContent = txt;
    }, 500);
  }
  function stopTimer() {
    if (timerInt) { clearInterval(timerInt); timerInt = null; }
    $('phone3-timer').textContent = '00:00';
    const mt = $('phone3-mini-timer'); if (mt) mt.textContent = '00:00';
  }

  function minimize() { panel.hidden = true; $('phone3-mini').hidden = false; paintMini(); }
  function expand() { $('phone3-mini').hidden = true; panel.hidden = false; }
  function paintMini() {
    $('phone3-mini-mute').hidden = !inCall;
    $('phone3-mini-hangup').hidden = !inCall;
    $('phone3-mini-peer').textContent = inCall ? (contactName(activePeer) || activePeer || 'On call') : (cfg && cfg.label || 'Phone 3');
    $('phone3-mini-timer').hidden = !inCall;
  }

  // ---------- actions ----------
  async function placeCall() {
    const num = ($('phone3-number').value || '').replace(/[^\d*#+]/g, '');
    if (!num) return;
    if (!ua) await ensureUA();
    if (!ua) { setStatus(available() ? 'Not connected yet' : 'Phone unavailable'); return; }
    if (!registered) { setStatus('Not registered yet'); return; }
    try {
      showCall(num, 'Calling…');
      const extraHeaders = [];
      const useCid = callerId;
      if (useCid) {
        const cc = useCid.replace(/[^\d+*#]/g, '');
        extraHeaders.push('P-Asserted-Identity: <sip:' + cc + '@' + cfg.domain + '>');
        extraHeaders.push('X-Caller-ID: ' + cc);
      }
      session = ua.call('sip:' + num + '@' + cfg.domain, {
        eventHandlers: {
          progress: () => { setState('Ringing…'); },
          confirmed: () => { setState('In call'); startTimer(); dialAnsweredAt = Date.now(); },
          ended: () => { dialAnsweredAt = 0; endCall(); },
          failed: (e) => { setStatus('Call failed' + (e && e.cause ? ': ' + e.cause : '')); dialAnsweredAt = 0; endCall(); },
        },
        mediaConstraints: { audio: true, video: false },
        pcConfig: { iceServers: cfg.iceServers || [] },
        extraHeaders,
      });
      // Force G.711 (PCMU) on our outgoing offer so SignalWire never transcodes
      // from Opus 48kHz (billed per-minute). Only touches our local SDP; DTMF
      // (telephone-event) is preserved so keypad tones still work.
      try {
        session.on('sdp', (e) => {
          if (e && e.originator === 'local') {
            try { e.sdp = preferG711(e.sdp); } catch (_) {}
          }
        });
      } catch (_) {}
    } catch (e) { setStatus('Call failed'); endCall(); }
  }

  // Rewrite an SDP offer to advertise only G.711 (PCMU/PCMA) + DTMF, PCMU first.
  function preferG711(sdp) {
    if (!sdp || sdp.indexOf('m=audio') === -1) return sdp;
    const nl = sdp.indexOf('\r\n') !== -1 ? '\r\n' : '\n';
    const lines = sdp.split(/\r?\n/);
    const mIdx = lines.findIndex((l) => l.indexOf('m=audio') === 0);
    if (mIdx === -1) return sdp;

    const nameOf = {};
    for (const l of lines) {
      const m = l.match(/^a=rtpmap:(\d+)\s+([A-Za-z0-9.\-]+)\//);
      if (m) nameOf[m[1]] = m[2].toLowerCase();
    }

    const mParts = lines[mIdx].split(' ');
    const head = mParts.slice(0, 3);
    const pts = mParts.slice(3);

    const pcmu = pts.filter((pt) => nameOf[pt] === 'pcmu');
    const pcma = pts.filter((pt) => nameOf[pt] === 'pcma');
    const dtmf = pts.filter((pt) => nameOf[pt] === 'telephone-event');
    const g711 = pcmu.concat(pcma);
    if (!g711.length) return sdp;

    const keep = g711.concat(dtmf);
    const keepSet = new Set(keep);
    lines[mIdx] = head.concat(keep).join(' ');
    const out = lines.filter((l) => {
      const m = l.match(/^a=(?:rtpmap|fmtp|rtcp-fb):(\d+)\b/);
      if (m && !keepSet.has(m[1])) return false;
      return true;
    });
    return out.join(nl);
  }
  function hangup() {
    if (session) { try { session.terminate(); } catch (_) {} }
    endCall();
  }
  function toggleMute() {
    if (!inCall) return;
    muted = !muted;
    if (session) { try { muted ? session.mute({ audio: true }) : session.unmute({ audio: true }); } catch (_) {} }
    paintMute();
  }
  function paintMute() {
    const b = $('phone3-mute');
    if (b) { b.classList.toggle('active', muted); b.querySelector('.ctl-ic').textContent = muted ? '🔇' : '🎙️'; b.querySelector('.ctl-tx').textContent = muted ? 'Muted' : 'Mute'; }
    const m = $('phone3-mini-mute'); if (m) { m.textContent = muted ? '🔇' : '🎙️'; m.classList.toggle('active', muted); }
  }
  function toggleHold() {
    if (!session || !inCall) return;
    held = !held;
    try { held ? session.hold() : session.unhold(); } catch (_) {}
    paintHold();
  }
  function paintHold() {
    const b = $('phone3-hold'); if (!b) return;
    b.classList.toggle('active', held);
    b.querySelector('.ctl-ic').textContent = held ? '▶️' : '⏸';
    b.querySelector('.ctl-tx').textContent = held ? 'Resume' : 'Hold';
  }
  let toneTimer = null;
  function flashTone(label) {
    setState(label);
    if (toneTimer) clearTimeout(toneTimer);
    toneTimer = setTimeout(() => { if (inCall) setState(held ? 'On hold' : 'In call'); }, 1100);
  }
  function sendTones(raw) {
    const tones = String(raw || '').replace(/[^0-9*#A-Da-d]/g, '');
    if (!tones || !inCall) return;
    if (session) { try { session.sendDTMF(tones, { duration: 160, interToneGap: 120 }); } catch (_) {} }
    flashTone(tones.length > 1 ? 'Tones: ' + tones : 'Tone ' + tones);
  }
  function press(k) {
    if (inCall) sendTones(k);
    else $('phone3-number').value += k;
  }
  function sendDtmfString(str) { sendTones(str); }

  // ---------- wiring ----------
  btn.addEventListener('click', () => {
    panel.hidden = !panel.hidden;
    if (!panel.hidden) { $('phone3-mini').hidden = true; ensureUA(); }
  });
  $('phone3-close').addEventListener('click', () => { panel.hidden = true; $('phone3-mini').hidden = true; });
  $('phone3-min-btn').addEventListener('click', minimize);
  $('phone3-mini-expand').addEventListener('click', expand);
  $('phone3-mini-mute').addEventListener('click', toggleMute);
  $('phone3-mini-hangup').addEventListener('click', hangup);
  $('phone3-call').addEventListener('click', placeCall);
  $('phone3-hangup').addEventListener('click', hangup);
  $('phone3-mute').addEventListener('click', toggleMute);
  $('phone3-hold').addEventListener('click', toggleHold);
  $('phone3-back').addEventListener('click', () => { const el = $('phone3-number'); el.value = el.value.slice(0, -1); });
  $('phone3-keypad').addEventListener('click', (e) => { const b = e.target.closest('button[data-k]'); if (b) press(b.dataset.k); });
  $('phone3-number').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); placeCall(); } });

  // Tabs (scoped to this panel)
  panel.querySelectorAll('.ph-tab').forEach((t) => t.addEventListener('click', () => switchPane(t.dataset.pane)));

  // SIM picker
  $('phone3-sim').addEventListener('click', (e) => { e.stopPropagation(); const m = $('phone3-sim-menu'); if (m) m.hidden = !m.hidden; });
  document.addEventListener('click', (e) => {
    const m = $('phone3-sim-menu');
    if (m && !m.hidden && e.target !== $('phone3-sim') && !$('phone3-sim').contains(e.target) && !m.contains(e.target)) m.hidden = true;
  });

  // In-call keypad toggle + DTMF
  const kpToggle = $('phone3-keypad-toggle');
  if (kpToggle) kpToggle.addEventListener('click', () => { const w = $('phone3-dtmf-wrap'); if (w) w.hidden = !w.hidden; kpToggle.classList.toggle('active', w && !w.hidden); });
  const dtmfPad = $('phone3-dtmf-pad');
  if (dtmfPad) dtmfPad.addEventListener('click', (e) => { const b = e.target.closest('button[data-dt]'); if (b) sendDtmfString(b.dataset.dt); });
  $('phone3-dtmf-send').addEventListener('click', () => { sendDtmfString($('phone3-dtmf').value); $('phone3-dtmf').value = ''; });
  $('phone3-dtmf').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); sendDtmfString(e.target.value); e.target.value = ''; } });

  // Minimized call bar: draggable; position remembered.
  const mini = $('phone3-mini');
  if (mini) {
    try {
      const p = JSON.parse(localStorage.getItem('phone3MiniPos') || 'null');
      if (p) { mini.style.left = p.left + 'px'; mini.style.top = p.top + 'px'; mini.style.right = 'auto'; mini.style.bottom = 'auto'; }
    } catch (_) {}
    mini.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button')) return;
      const r = mini.getBoundingClientRect();
      mini.style.left = r.left + 'px'; mini.style.top = r.top + 'px'; mini.style.right = 'auto'; mini.style.bottom = 'auto';
      const offX = e.clientX - r.left, offY = e.clientY - r.top;
      try { mini.setPointerCapture(e.pointerId); } catch (_) {}
      mini.classList.add('dragging');
      const move = (ev) => {
        mini.style.left = Math.min(Math.max(0, ev.clientX - offX), window.innerWidth - 60) + 'px';
        mini.style.top = Math.min(Math.max(0, ev.clientY - offY), window.innerHeight - 30) + 'px';
      };
      const up = () => {
        mini.classList.remove('dragging');
        document.removeEventListener('pointermove', move); document.removeEventListener('pointerup', up);
        try { const rr = mini.getBoundingClientRect(); localStorage.setItem('phone3MiniPos', JSON.stringify({ left: Math.round(rr.left), top: Math.round(rr.top) })); } catch (_) {}
      };
      document.addEventListener('pointermove', move); document.addEventListener('pointerup', up);
      e.preventDefault();
    });
  }

  // Contacts search
  const search = $('phone3-contact-search');
  if (search) search.addEventListener('input', (e) => { contactQuery = e.target.value; renderContacts(); });

  // Draggable window by its header; position remembered.
  const head = panel.querySelector('.ph-head');
  if (head) {
    try {
      const p = JSON.parse(localStorage.getItem('phone3PanelPos') || 'null');
      if (p) { panel.classList.add('floating'); panel.style.left = p.left + 'px'; panel.style.top = p.top + 'px'; panel.style.right = 'auto'; panel.style.bottom = 'auto'; }
    } catch (_) {}
    head.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button')) return;
      const r = panel.getBoundingClientRect();
      panel.classList.add('floating');
      panel.style.left = r.left + 'px'; panel.style.top = r.top + 'px'; panel.style.right = 'auto'; panel.style.bottom = 'auto';
      const offX = e.clientX - r.left, offY = e.clientY - r.top;
      try { head.setPointerCapture(e.pointerId); } catch (_) {}
      head.classList.add('dragging');
      const move = (ev) => {
        panel.style.left = Math.min(Math.max(0, ev.clientX - offX), window.innerWidth - 60) + 'px';
        panel.style.top = Math.min(Math.max(0, ev.clientY - offY), window.innerHeight - 40) + 'px';
      };
      const up = () => {
        head.classList.remove('dragging');
        document.removeEventListener('pointermove', move); document.removeEventListener('pointerup', up);
        try { const rr = panel.getBoundingClientRect(); localStorage.setItem('phone3PanelPos', JSON.stringify({ left: Math.round(rr.left), top: Math.round(rr.top) })); } catch (_) {}
      };
      document.addEventListener('pointermove', move); document.addEventListener('pointerup', up);
      e.preventDefault();
    });
  }
})();
