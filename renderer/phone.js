// Softphone over JsSIP (WSS/WebRTC). A real-dialer UI: Keypad / Contacts / Recents
// tabs, caller-ID "SIM" picker under the dial button, fixed-height frame, and an
// in-call overlay. Connection + caller IDs + contacts come from the server. Live
// captions are owned by the unified top-bar control (window.TopCaptions); this
// module just feeds it the call audio when asked.
(function () {
  const $ = (id) => document.getElementById(id);
  const panel = $('phone-panel');
  const btn = $('phone-btn');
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
  let remoteStream = null;
  let activePeer = '';      // number currently being called
  let wantTap = false;      // captions controller has asked us to capture call audio
  let dialerCid = null;     // one-shot caller-ID override (auto-dialer)
  let dialAnsweredAt = 0;   // when the current outbound call was answered
  const phoneEvtCbs = [];   // (legacy) manual-call listeners
  function emitPhone(type, data) { for (const cb of phoneEvtCbs) { try { cb(Object.assign({ type }, data || {})); } catch (_) {} } }

  // ---- Auto-dialer line: a 2nd, independent SignalWire session on the same UA ----
  // Separate from the manual phone above (own session, own mute/hold, own audio
  // sink #sip-remote-ad) so an auto-dial call and a manual call can both be live.
  let adSession = null, adMuted = false, adHeld = false, adAnsweredAt = 0, adPlacing = false;
  const adEvtCbs = [];
  function emitAD(type, data) { for (const cb of adEvtCbs) { try { cb(Object.assign({ type }, data || {})); } catch (_) {} } }

  const isNative = () => !!(cfg && cfg.transport === 'udp');
  const hasLib = () => isNative() ? true : (!!(window.JsSIP && window.JsSIP.UA) && !window.__sipMissing);
  const available = () => !!cfg && hasLib();

  // ---- Native (UDP) backend events (kept for the future parallel UDP phone) ----
  if (window.portal && window.portal.onNativeEvent) {
    window.portal.onNativeEvent((m) => {
      if (!isNative()) return;
      switch (m.ev) {
        case 'registered': setReg(true); break;
        case 'registerFailed': setReg(false); setStatus('Register failed' + (m.arg ? ': ' + m.arg : '')); break;
        case 'ringing': setState('Ringing…'); emitPhone('ringing'); break;
        case 'answered': setState('In call'); startTimer(); dialAnsweredAt = Date.now(); emitPhone('answered'); break;
        case 'ended': emitPhone('ended', { answered: !!dialAnsweredAt, duration: dialAnsweredAt ? Math.round((Date.now() - dialAnsweredAt) / 1000) : 0 }); dialAnsweredAt = 0; endCall(); break;
        case 'failed': setStatus('Call failed' + (m.arg ? ': ' + m.arg : '')); emitPhone('failed', { cause: m.arg || '' }); dialAnsweredAt = 0; endCall(); break;
      }
    });
  }

  // ---------- config ----------
  function setConfig(c) {
    const changed = JSON.stringify(c || null) !== JSON.stringify(cfg);
    cfg = c || null;
    if (!cfg) { teardown(); btn.hidden = true; panel.hidden = true; return; }
    btn.hidden = false;
    callerIds = Array.isArray(cfg.callerIds) ? cfg.callerIds : [];
    contacts = Array.isArray(cfg.contacts) ? cfg.contacts : [];
    loadCallerId();
    renderSimMenu();
    renderContacts();
    renderRecents();
    if (changed) { teardown(); ensureUA(); }
  }

  // ---------- caller ID (SIM) ----------
  function cidKey() { return 'phoneCid:' + (cfg ? cfg.user + '@' + cfg.domain : ''); }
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
    const nm = $('phone-sim-name'), nu = $('phone-sim-num');
    if (nm) nm.textContent = named ? named.label || named.number : (callerId || 'Default');
    if (nu) nu.textContent = named && named.label ? ' · ' + named.number : (named ? '' : '');
  }
  function renderSimMenu() {
    const menu = $('phone-sim-menu');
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
    // Custom entry
    const custom = document.createElement('div');
    custom.className = 'ph-sim-custom';
    custom.innerHTML = '<input id="phone-cid" type="text" inputmode="tel" placeholder="Custom caller ID" autocomplete="off" /><button id="phone-cid-save">Set</button>';
    menu.appendChild(custom);
    custom.querySelector('#phone-cid').value = callerIds.some((c) => c.number === callerId) ? '' : callerId;
    custom.querySelector('#phone-cid-save').addEventListener('click', () => {
      const v = custom.querySelector('#phone-cid').value.trim();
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
    const list = $('phone-contacts-list'), empty = $('phone-contacts-empty');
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
      row.addEventListener('click', () => { $('phone-number').value = c.number; switchPane('keypad'); });
      row.querySelector('.ph-row-call').addEventListener('click', (e) => { e.stopPropagation(); $('phone-number').value = c.number; placeCall(); });
      list.appendChild(row);
    });
  }

  // ---------- recents ----------
  function recentsKey() { return 'phoneRecents:' + (cfg ? cfg.user : ''); }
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
    const list = $('phone-recents-list'), empty = $('phone-recents-empty');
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
      row.addEventListener('click', () => { $('phone-number').value = r.num; switchPane('keypad'); });
      row.querySelector('.ph-row-call').addEventListener('click', (e) => { e.stopPropagation(); $('phone-number').value = r.num; placeCall(); });
      list.appendChild(row);
    });
  }

  try { setConfig(window.portal.phoneConfig ? window.portal.phoneConfig() : null); } catch (_) {}
  if (window.portal && window.portal.onPhoneConfig) window.portal.onPhoneConfig(setConfig);

  // ---------- SIP bring-up ----------
  let nativeStarted = false;
  async function ensureUA() {
    if (isNative()) {
      if (nativeStarted) return;
      nativeStarted = true; setStatus('Connecting…');
      try { await window.portal.nativeStart(cfg); } catch (_) { setStatus('Could not start phone'); nativeStarted = false; }
      return;
    }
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
        // adPlacing is set synchronously by the dialer right before ua.call(), so
        // the auto-dial call's audio lands in its own element and is kept out of
        // the manual stream / caption tap.
        const toAd = adPlacing;
        const sinkId = toAd ? 'sip-remote-ad' : 'sip-remote';
        const attach = (pc) => {
          try {
            pc.addEventListener('track', (ev) => {
              if (ev.streams && ev.streams[0]) {
                const el = $(sinkId); if (el) el.srcObject = ev.streams[0];
                if (!toAd) { remoteStream = ev.streams[0]; if (wantTap) startWssTap(); }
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
    stopTap();
    if (window.TopCaptions) window.TopCaptions.callEnded(capTap);
    if (nativeStarted) { try { window.NativeAudio && window.NativeAudio.stop(); } catch (_) {} try { window.portal.nativeStop(); } catch (_) {} nativeStarted = false; }
    if (session) { try { session.terminate(); } catch (_) {} session = null; }
    if (adSession) { try { adSession.terminate(); } catch (_) {} adSession = null; }
    if (ua) { try { ua.stop(); } catch (_) {} ua = null; }
    registered = false; inCall = false; setReg(false);
  }

  // ---------- UI state ----------
  function setReg(v) {
    registered = v;
    // Two dots share the .phone-dot class: the topbar Phone pill and the panel header.
    document.querySelectorAll('.phone-dot').forEach((d) => {
      d.className = 'phone-dot' + (v ? ' on' : ''); d.title = v ? 'Registered' : 'Not registered';
    });
    const tx = $('phone-reg-tx'); if (tx) tx.textContent = v ? 'Ready' : 'Offline';
    if (v) setStatus('Ready');
  }
  function setStatus(t) { const s = $('phone-status'); if (s) s.textContent = t; }
  function setState(t) { const s = $('phone-state'); if (s) s.textContent = t; }

  function switchPane(which) {
    if (inCall) return; // tabs locked during a call
    ['keypad', 'contacts', 'recents'].forEach((p) => {
      const pane = $('ph-pane-' + p); if (pane) pane.hidden = p !== which;
    });
    document.querySelectorAll('.ph-tab').forEach((t) => t.classList.toggle('active', t.dataset.pane === which));
    const menu = $('phone-sim-menu'); if (menu) menu.hidden = true;
  }

  function showCall(peer, state) {
    inCall = true; activePeer = peer;
    $('phone-incall').hidden = false;
    $('phone-peer').textContent = contactName(peer) || peer || 'Call';
    $('phone-incall-ava').textContent = contactName(peer) ? initials(contactName(peer)) : '#';
    setState(state);
    // Show the DTMF dialpad by default so IVR tones are one tap away.
    const dw = $('phone-dtmf-wrap'); if (dw) dw.hidden = false;
    const kt = $('phone-keypad-toggle'); if (kt) kt.classList.add('active');
    paintMute(); paintHold(); paintMini();
  }
  function endCall() {
    const dur = (inCall && callStart) ? Math.floor((Date.now() - callStart) / 1000) : 0;
    if (activePeer) addRecent(activePeer, dur);
    inCall = false; muted = false; held = false; session = null; remoteStream = null; activePeer = ''; dialerCid = null;
    stopTap();
    if (window.TopCaptions) window.TopCaptions.callEnded(capTap);
    stopTimer();
    $('phone-incall').hidden = true;
    const d = $('phone-dtmf'); if (d) d.value = '';
    paintMute(); paintHold(); paintMini();
    setStatus(registered ? 'Ready' : 'Offline');
  }
  function startTimer() {
    if (timerInt) return;
    callStart = Date.now();
    timerInt = setInterval(() => {
      const s = Math.floor((Date.now() - callStart) / 1000);
      const txt = String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
      $('phone-timer').textContent = txt;
      const mt = $('phone-mini-timer'); if (mt) mt.textContent = txt;
    }, 500);
  }
  function stopTimer() {
    if (timerInt) { clearInterval(timerInt); timerInt = null; }
    $('phone-timer').textContent = '00:00';
    const mt = $('phone-mini-timer'); if (mt) mt.textContent = '00:00';
  }

  function minimize() { panel.hidden = true; $('phone-mini').hidden = false; paintMini(); }
  function expand() { $('phone-mini').hidden = true; panel.hidden = false; }
  function paintMini() {
    $('phone-mini-mute').hidden = !inCall;
    $('phone-mini-hangup').hidden = !inCall;
    $('phone-mini-peer').textContent = inCall ? (contactName(activePeer) || activePeer || 'On call') : 'Phone';
    $('phone-mini-timer').hidden = !inCall;
  }

  // ---------- actions ----------
  async function placeCall() {
    const num = ($('phone-number').value || '').replace(/[^\d*#+]/g, '');
    if (!num) return;
    if (isNative()) {
      await ensureUA();
      if (!registered) { setStatus('Not registered yet'); return; }
      showCall(num, 'Calling…');
      emitPhone('calling', { peer: num });
      if (window.TopCaptions) window.TopCaptions.callStarted(8000, capTap);
      try { await window.NativeAudio.start(); } catch (_) {}
      try { await window.portal.nativeCall(num); } catch (e) { setStatus('Call failed'); emitPhone('failed', { cause: 'local' }); endCall(); }
      return;
    }
    if (!ua) await ensureUA();
    if (!ua) { setStatus(available() ? 'Not connected yet' : 'Phone unavailable'); return; }
    if (!registered) { setStatus('Not registered yet'); return; }
    try {
      showCall(num, 'Calling…');
      if (window.TopCaptions) window.TopCaptions.callStarted(16000, capTap);
      const extraHeaders = [];
      const useCid = dialerCid || callerId;
      if (useCid) {
        const cc = useCid.replace(/[^\d+*#]/g, '');
        extraHeaders.push('P-Asserted-Identity: <sip:' + cc + '@' + cfg.domain + '>');
        extraHeaders.push('X-Caller-ID: ' + cc);
      }
      emitPhone('calling', { peer: num });
      session = ua.call('sip:' + num + '@' + cfg.domain, {
        eventHandlers: {
          progress: () => { setState('Ringing…'); emitPhone('ringing'); },
          confirmed: () => { setState('In call'); startTimer(); dialAnsweredAt = Date.now(); emitPhone('answered'); },
          ended: () => { emitPhone('ended', { answered: !!dialAnsweredAt, duration: dialAnsweredAt ? Math.round((Date.now() - dialAnsweredAt) / 1000) : 0 }); dialAnsweredAt = 0; endCall(); },
          failed: (e) => { setStatus('Call failed' + (e && e.cause ? ': ' + e.cause : '')); emitPhone('failed', { cause: (e && e.cause) || '' }); dialAnsweredAt = 0; endCall(); },
        },
        mediaConstraints: { audio: true, video: false },
        pcConfig: { iceServers: cfg.iceServers || [] },
        extraHeaders,
      });
      // Force G.711 (PCMU) on our outgoing offer so SignalWire never transcodes
      // from Opus 48kHz (which is billed per-minute). Only touches our local SDP;
      // DTMF (telephone-event) is preserved so keypad tones still work.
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
  // Removes Opus and any other audio codec so the far end can't pick one that
  // forces transcoding. Returns the original SDP unchanged if no G.711 is present
  // (so we never accidentally break a call).
  function preferG711(sdp) {
    if (!sdp || sdp.indexOf('m=audio') === -1) return sdp;
    const nl = sdp.indexOf('\r\n') !== -1 ? '\r\n' : '\n';
    const lines = sdp.split(/\r?\n/);
    const mIdx = lines.findIndex((l) => l.indexOf('m=audio') === 0);
    if (mIdx === -1) return sdp;

    // payload type -> codec name (lowercased)
    const nameOf = {};
    for (const l of lines) {
      const m = l.match(/^a=rtpmap:(\d+)\s+([A-Za-z0-9.\-]+)\//);
      if (m) nameOf[m[1]] = m[2].toLowerCase();
    }

    const mParts = lines[mIdx].split(' ');
    const head = mParts.slice(0, 3); // "m=audio", port, proto
    const pts = mParts.slice(3);

    const pcmu = pts.filter((pt) => nameOf[pt] === 'pcmu');
    const pcma = pts.filter((pt) => nameOf[pt] === 'pcma');
    const dtmf = pts.filter((pt) => nameOf[pt] === 'telephone-event');
    const g711 = pcmu.concat(pcma);
    if (!g711.length) return sdp; // nothing to force — leave offer intact

    const keep = g711.concat(dtmf);           // PCMU, PCMA, then DTMF
    const keepSet = new Set(keep);

    lines[mIdx] = head.concat(keep).join(' ');

    // Drop rtpmap/fmtp/rtcp-fb lines belonging to removed payload types.
    const out = lines.filter((l) => {
      const m = l.match(/^a=(?:rtpmap|fmtp|rtcp-fb):(\d+)\b/);
      if (m && !keepSet.has(m[1])) return false;
      return true;
    });
    return out.join(nl);
  }
  function hangup() {
    if (isNative()) { try { window.portal.nativeHangup(); } catch (_) {} try { window.NativeAudio.stop(); } catch (_) {} endCall(); return; }
    if (session) { try { session.terminate(); } catch (_) {} }
    endCall();
  }
  function toggleMute() {
    if (!inCall) return;
    muted = !muted;
    if (isNative()) { try { window.portal.nativeMute(muted); } catch (_) {} }
    else if (session) { try { muted ? session.mute({ audio: true }) : session.unmute({ audio: true }); } catch (_) {} }
    paintMute();
  }
  function paintMute() {
    const b = $('phone-mute');
    if (b) { b.classList.toggle('active', muted); b.querySelector('.ctl-ic').textContent = muted ? '🔇' : '🎙️'; b.querySelector('.ctl-tx').textContent = muted ? 'Muted' : 'Mute'; }
    const m = $('phone-mini-mute'); if (m) { m.textContent = muted ? '🔇' : '🎙️'; m.classList.toggle('active', muted); }
  }
  function toggleHold() {
    if (!session || !inCall || isNative()) return;
    held = !held;
    try { held ? session.hold() : session.unhold(); } catch (_) {}
    paintHold();
  }
  function paintHold() {
    const b = $('phone-hold'); if (!b) return;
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
  // Send one or more DTMF tones in exact order (RFC2833 over RTP).
  function sendTones(raw) {
    const tones = String(raw || '').replace(/[^0-9*#A-Da-d]/g, '');
    if (!tones || !inCall) return;
    if (isNative()) {
      try { window.portal.nativeDtmf(tones); } catch (_) {}
    } else if (session) {
      try { session.sendDTMF(tones, { duration: 160, interToneGap: 120 }); } catch (_) {}
    }
    flashTone(tones.length > 1 ? 'Tones: ' + tones : 'Tone ' + tones);
  }
  function press(k) {
    if (inCall) sendTones(k);                 // during a call, keypad taps are DTMF
    else $('phone-number').value += k;        // before a call, build the number
  }
  function sendDtmfString(str) { sendTones(str); }

  // ---------- caption audio tap (driven by window.TopCaptions) ----------
  let capCtx = null, capSrc = null, capProc = null;
  function f32ToPcm16(f32, inRate, outRate) {
    const ratio = inRate / outRate, outLen = Math.floor(f32.length / ratio), out = new Int16Array(outLen);
    for (let i = 0; i < outLen; i++) { const s = Math.max(-1, Math.min(1, f32[Math.floor(i * ratio)] || 0)); out[i] = s < 0 ? s * 0x8000 : s * 0x7fff; }
    return out;
  }
  function startWssTap() {
    if (!remoteStream || capCtx) return;
    try {
      capCtx = new (window.AudioContext || window.webkitAudioContext)();
      capSrc = capCtx.createMediaStreamSource(remoteStream);
      capProc = capCtx.createScriptProcessor(4096, 1, 1);
      const inRate = capCtx.sampleRate;
      capProc.onaudioprocess = (e) => { if (window.TopCaptions) window.TopCaptions.pushExternal(f32ToPcm16(e.inputBuffer.getChannelData(0), inRate, 16000)); };
      capSrc.connect(capProc); capProc.connect(capCtx.destination);
    } catch (_) {}
  }
  function startTap() {
    wantTap = true;
    if (isNative()) { try { window.NativeAudio && window.NativeAudio.setPcmTap((i16) => { if (window.TopCaptions) window.TopCaptions.pushExternal(i16); }); } catch (_) {} }
    else startWssTap();
  }
  function stopTap() {
    wantTap = false;
    try { window.NativeAudio && window.NativeAudio.setPcmTap(null); } catch (_) {}
    try { capProc && capProc.disconnect(); } catch (_) {} capProc = null;
    try { capSrc && capSrc.disconnect(); } catch (_) {} capSrc = null;
    try { capCtx && capCtx.close(); } catch (_) {} capCtx = null;
  }
  // This outbound call's caption tap; passed to the controller so it can focus
  // captions on this call even when an inbound call is already live.
  const capTap = { start: startTap, stop: stopTap };
  // Let the unified caption controller start/stop our audio capture on demand.
  if (window.TopCaptions && window.TopCaptions.registerPhone) {
    window.TopCaptions.registerPhone(capTap);
  }

  // ---------- wiring ----------
  btn.addEventListener('click', () => {
    panel.hidden = !panel.hidden;
    if (!panel.hidden) { $('phone-mini').hidden = true; ensureUA(); }
  });
  $('phone-close').addEventListener('click', () => { panel.hidden = true; $('phone-mini').hidden = true; });
  $('phone-min-btn').addEventListener('click', minimize);
  $('phone-mini-expand').addEventListener('click', expand);
  $('phone-mini-mute').addEventListener('click', toggleMute);
  $('phone-mini-hangup').addEventListener('click', hangup);
  $('phone-call').addEventListener('click', placeCall);
  $('phone-hangup').addEventListener('click', hangup);
  $('phone-mute').addEventListener('click', toggleMute);
  $('phone-hold').addEventListener('click', toggleHold);
  $('phone-back').addEventListener('click', () => { const el = $('phone-number'); el.value = el.value.slice(0, -1); });
  $('phone-keypad').addEventListener('click', (e) => { const b = e.target.closest('button[data-k]'); if (b) press(b.dataset.k); });
  $('phone-number').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); placeCall(); } });

  // Tabs
  document.querySelectorAll('.ph-tab').forEach((t) => t.addEventListener('click', () => switchPane(t.dataset.pane)));

  // SIM picker
  $('phone-sim').addEventListener('click', (e) => { e.stopPropagation(); const m = $('phone-sim-menu'); if (m) m.hidden = !m.hidden; });
  document.addEventListener('click', (e) => {
    const m = $('phone-sim-menu');
    if (m && !m.hidden && e.target !== $('phone-sim') && !$('phone-sim').contains(e.target) && !m.contains(e.target)) m.hidden = true;
  });

  // In-call keypad toggle + DTMF
  const kpToggle = $('phone-keypad-toggle');
  if (kpToggle) kpToggle.addEventListener('click', () => { const w = $('phone-dtmf-wrap'); if (w) w.hidden = !w.hidden; kpToggle.classList.toggle('active', w && !w.hidden); });
  // Dialpad: each tap sends that one tone immediately (one by one).
  const dtmfPad = $('phone-dtmf-pad');
  if (dtmfPad) dtmfPad.addEventListener('click', (e) => { const b = e.target.closest('button[data-dt]'); if (b) sendDtmfString(b.dataset.dt); });
  $('phone-dtmf-send').addEventListener('click', () => { sendDtmfString($('phone-dtmf').value); $('phone-dtmf').value = ''; });
  $('phone-dtmf').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); sendDtmfString(e.target.value); e.target.value = ''; } });

  // Minimized call bar: draggable anywhere, position remembered (bottom-left default).
  const mini = $('phone-mini');
  if (mini) {
    try {
      const p = JSON.parse(localStorage.getItem('phoneMiniPos') || 'null');
      if (p) { mini.style.left = p.left + 'px'; mini.style.top = p.top + 'px'; mini.style.right = 'auto'; mini.style.bottom = 'auto'; }
    } catch (_) {}
    mini.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button')) return; // let the buttons work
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
        try { const rr = mini.getBoundingClientRect(); localStorage.setItem('phoneMiniPos', JSON.stringify({ left: Math.round(rr.left), top: Math.round(rr.top) })); } catch (_) {}
      };
      document.addEventListener('pointermove', move); document.addEventListener('pointerup', up);
      e.preventDefault();
    });
  }

  // Contacts search
  const search = $('phone-contact-search');
  if (search) search.addEventListener('input', (e) => { contactQuery = e.target.value; renderContacts(); });

  // Make the whole phone window draggable by its header (position remembered).
  const head = panel.querySelector('.ph-head');
  if (head) {
    try {
      const p = JSON.parse(localStorage.getItem('phonePanelPos') || 'null');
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
        try { const rr = panel.getBoundingClientRect(); localStorage.setItem('phonePanelPos', JSON.stringify({ left: Math.round(rr.left), top: Math.round(rr.top) })); } catch (_) {}
      };
      document.addEventListener('pointermove', move); document.addEventListener('pointerup', up);
      e.preventDefault();
    });
  }

  // ===== Dialer line control surface (used by autodial.js) =====
  // A 2nd SignalWire session on the same registration, fully independent of the
  // manual phone: its own call, mute, hold and audio sink. SignalWire/WSS only.
  function adDial(num, cid) {
    const n = String(num || '').replace(/[^\d*#+]/g, '');
    if (!n) { emitAD('failed', { cause: 'bad_number' }); return; }
    if (isNative()) { emitAD('failed', { cause: 'native_unsupported' }); return; }
    if (!ua) { ensureUA(); }
    if (!ua || !registered) { emitAD('failed', { cause: 'not_registered' }); return; }
    if (adSession) { emitAD('failed', { cause: 'busy' }); return; }
    const extraHeaders = [];
    const useCid = (cid || callerId || '').replace(/[^\d+*#]/g, '');
    if (useCid) {
      extraHeaders.push('P-Asserted-Identity: <sip:' + useCid + '@' + cfg.domain + '>');
      extraHeaders.push('X-Caller-ID: ' + useCid);
    }
    adMuted = false; adHeld = false; adAnsweredAt = 0;
    emitAD('calling', { peer: n });
    try {
      adPlacing = true; // routes this session's audio to #sip-remote-ad (see newRTCSession)
      adSession = ua.call('sip:' + n + '@' + cfg.domain, {
        eventHandlers: {
          progress: () => emitAD('ringing'),
          confirmed: () => { adAnsweredAt = Date.now(); emitAD('answered'); },
          ended: () => { emitAD('ended', { answered: !!adAnsweredAt, duration: adAnsweredAt ? Math.round((Date.now() - adAnsweredAt) / 1000) : 0 }); adAnsweredAt = 0; adSession = null; adMuted = false; adHeld = false; },
          failed: (e) => { emitAD('failed', { cause: (e && e.cause) || '' }); adAnsweredAt = 0; adSession = null; adMuted = false; adHeld = false; },
        },
        mediaConstraints: { audio: true, video: false },
        pcConfig: { iceServers: cfg.iceServers || [] },
        extraHeaders,
      });
      // Same G.711 forcing as the manual line so SignalWire never transcodes Opus.
      try { adSession.on('sdp', (e) => { if (e && e.originator === 'local') { try { e.sdp = preferG711(e.sdp); } catch (_) {} } }); } catch (_) {}
    } catch (e) { emitAD('failed', { cause: 'local' }); adSession = null; }
    finally { adPlacing = false; }
  }
  function adHangup() { if (adSession) { try { adSession.terminate(); } catch (_) {} } }
  function adSetMute(m) { adMuted = !!m; if (adSession) { try { adMuted ? adSession.mute({ audio: true }) : adSession.unmute({ audio: true }); } catch (_) {} } }
  function adSetHold(h) { adHeld = !!h; if (adSession) { try { adHeld ? adSession.hold() : adSession.unhold(); } catch (_) {} } }

  window.DialerLine = {
    dial: adDial,
    hangup: adHangup,
    mute: adSetMute, muted: function () { return !!adMuted; },
    hold: adSetHold, held: function () { return !!adHeld; },
    busy: function () { return !!adSession; },
    ready: function () { return !!registered && !adSession && !isNative(); },
    registered: function () { return !!registered; },
    onEvent: function (cb) { if (typeof cb === 'function') adEvtCbs.push(cb); },
  };
})();
