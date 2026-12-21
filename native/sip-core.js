// Native SIP/UDP + RTP softphone engine (main process). Speaks SIP directly to a
// raw trunk over UDP (REGISTER with digest auth, INVITE/SDP/ACK/BYE) and carries
// G.711 audio over RTP — no WebRTC, no WSS, no media server. Audio PCM is bridged
// to/from the renderer window. Outbound calling only.
const dgram = require('dgram');
const os = require('os');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const g711 = require('./g711.js');

const rnd = (n) => crypto.randomBytes(n).toString('hex');
const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');

function primaryIPv4() {
  const ifs = os.networkInterfaces();
  let best = '127.0.0.1';
  for (const name of Object.keys(ifs)) {
    for (const a of ifs[name]) {
      if (a.family === 'IPv4' && !a.internal) {
        if (!/^169\.254\./.test(a.address)) return a.address;
        best = a.address;
      }
    }
  }
  return best;
}

// --- minimal SIP message parser ---
function parseMsg(str) {
  const idx = str.indexOf('\r\n\r\n');
  const head = idx >= 0 ? str.slice(0, idx) : str;
  const body = idx >= 0 ? str.slice(idx + 4) : '';
  const lines = head.split('\r\n');
  const first = lines.shift();
  const headers = {};
  for (const line of lines) {
    const c = line.indexOf(':');
    if (c < 0) continue;
    const k = line.slice(0, c).trim().toLowerCase();
    const v = line.slice(c + 1).trim();
    if (headers[k] === undefined) headers[k] = v;
    else headers[k] += ',' + v;
  }
  const m = /^SIP\/2\.0\s+(\d+)\s+(.*)$/.exec(first);
  return { first, status: m ? parseInt(m[1], 10) : null, reason: m ? m[2] : '', headers, body, raw: str };
}

function parseAuth(h) {
  // WWW-Authenticate / Proxy-Authenticate "Digest realm=..., nonce=..., qop=..."
  const out = { scheme: 'Digest' };
  const re = /(\w+)=(?:"([^"]*)"|([^,\s]+))/g; let m;
  while ((m = re.exec(h))) out[m[1].toLowerCase()] = m[2] !== undefined ? m[2] : m[3];
  return out;
}

// --- STUN (RFC 5389) public-address discovery ---
// Softphones like eyeBeam put their *public* (post-NAT) address in SIP Via/Contact
// and SDP so a trunk that doesn't honor rport still routes replies/media back.
// Without this, a client behind NAT advertises its private LAN IP and the trunk's
// responses vanish — exactly the "no response from trunk" symptom.
const STUN_MAGIC = 0x2112a442;
function stunRequest() {
  const buf = Buffer.alloc(20);
  buf.writeUInt16BE(0x0001, 0);         // Binding Request
  buf.writeUInt16BE(0x0000, 2);         // length 0
  buf.writeUInt32BE(STUN_MAGIC, 4);     // magic cookie
  crypto.randomBytes(12).copy(buf, 8);  // transaction id
  return buf;
}
function isStun(buf) {
  return buf.length >= 20 && buf.readUInt32BE(4) === STUN_MAGIC && (buf[0] & 0xc0) === 0;
}
function parseStunMapped(buf) {
  let off = 20;
  while (off + 4 <= buf.length) {
    const type = buf.readUInt16BE(off);
    const len = buf.readUInt16BE(off + 2);
    const v = off + 4;
    if ((type === 0x0020 || type === 0x0001) && buf[v + 1] === 0x01) { // (XOR-)MAPPED-ADDRESS, IPv4
      let port = buf.readUInt16BE(v + 2);
      let ip;
      if (type === 0x0020) {
        port ^= (STUN_MAGIC >>> 16);
        const r = (buf.readUInt32BE(v + 4) ^ STUN_MAGIC) >>> 0;
        ip = [(r >>> 24) & 0xff, (r >>> 16) & 0xff, (r >>> 8) & 0xff, r & 0xff].join('.');
      } else {
        ip = [buf[v + 4], buf[v + 5], buf[v + 6], buf[v + 7]].join('.');
      }
      return { ip, port: port & 0xffff };
    }
    off = v + len + ((len % 4) ? 4 - (len % 4) : 0);
  }
  return null;
}
// Discover the public mapping of an already-bound UDP socket. The socket's own
// message handler must forward STUN replies to sock._stunCb (see handlers below).
function stunDiscover(sock, host, port, cb) {
  let done = false;
  const finish = (res) => { if (done) return; done = true; sock._stunCb = null; cb(res); };
  try {
    require('dns').lookup(host, { family: 4 }, (err, addr) => {
      if (err || !addr) return finish(null);
      sock._stunCb = (buf) => finish(parseStunMapped(buf));
      const send = () => { try { sock.send(stunRequest(), port, addr); } catch (_) {} };
      send();
      setTimeout(() => { if (!done) send(); }, 350); // one retry
      setTimeout(() => finish(null), 1200);          // give up → caller uses local IP
    });
  } catch (_) { finish(null); }
}

class SipPhone extends EventEmitter {
  constructor(cfg) {
    super();
    this.cfg = cfg; // {server, port, user, authUser, password, domain, displayName, callerId}
    // Most trunks (and eyeBeam here) dial bare digits like 18002908206 — a leading
    // "+" makes the trunk's dial-plan miss and silently drop the INVITE. So strip
    // formatting AND the "+" by default. Set keepPlus:true only for a trunk that
    // genuinely wants E.164 with "+".
    this.keepPlus = !!cfg.keepPlus;
    // Match eyeBeam's exact User-Agent (captured from its log) — some trunks only
    // accept known softphone UAs.
    this.ua = (cfg.userAgent && String(cfg.userAgent).trim()) || 'eyeBeam release 1003l stamp 30936';
    // Account identity (From/Contact user) must match EXACTLY how the trunk
    // provisioned it. eyeBeam sends the full "User name" verbatim with only spaces
    // percent-encoded, e.g. "+1 (231) 999-9091" -> "+1%20(231)%20999-9091" (parens,
    // "+" and "-" left literal). Stripping it to bare digits made the trunk not
    // recognize the account and silently drop our INVITE.
    this.user = this._id(cfg.user);
    this.authUser = (cfg.authUser && String(cfg.authUser).trim()) ? String(cfg.authUser).trim() : this.user;
    this.localIp = primaryIPv4();
    // Public (post-NAT) address, learned via STUN at startup. Falls back to local.
    this.pubIp = null; this.pubPort = 0;
    this.stunEnabled = cfg.stun !== false;
    // STUN server may arrive as "host" or "host:port"; blank → public default.
    let sh = (cfg.stunServer && String(cfg.stunServer).trim()) || '';
    let sp = parseInt(cfg.stunPort, 10) || 0;
    if (sh.indexOf(':') !== -1) { const parts = sh.split(':'); sh = parts[0]; sp = parseInt(parts[1], 10) || sp; }
    this.stunHost = sh || 'stun.l.google.com';
    this.stunPort = sp || 19302;
    this.sock = null;
    this.rtp = null;
    this.registered = false;
    this.callId = null;     // current INVITE dialog Call-ID
    this.regCallId = rnd(8) + '@' + this.localIp;
    this.cseq = { REGISTER: 1, INVITE: 1, BYE: 1, INFO: 1 };
    this.fromTag = rnd(6);
    this.rinstance = rnd(16); // stable per-session Contact id, like eyeBeam
    this.dialog = null;     // active call dialog state
    this.regTimer = null;
    this._regConfirm = null;   // fast-retry timer for an unconfirmed refresh REGISTER
    this._refreshTries = 0;
    this._lastRegOk = 0;       // ms timestamp of the last 200 OK to a REGISTER
    this._lastRecover = 0;     // ms timestamp of the last forced recovery (cooldown)
    this._supTimer = null;     // supervisor: auto-recovers a stuck/stale registration
    this.pendingAuth = {};  // last auth challenge per method
    // Signalling transport: 'udp' (direct, default) or 'ws' (SIP tunnelled over a
    // secure WebSocket to the VPS bridge, which relays it to the trunk). The ISP
    // DPI-drops raw SIP but not HTTPS, so wss slips past — exactly how the inbound
    // phone already works. RTP/media stays ALWAYS direct UDP (STUN); only the SIP
    // signalling needs hiding, so audio is unaffected.
    this.wsUrl = (cfg.wssUrl && /^wss?:\/\//i.test(cfg.wssUrl)) ? String(cfg.wssUrl).trim() : '';
    this.wsMode = !!this.wsUrl;
    this.ws = null; this._wsReconn = null; this._stopped = false;
    // RFC 7118 pseudo-host for Via/Contact when tunnelling: there is no local SIP
    // socket address to advertise, and the bridge relays the trunk's replies back
    // down the same WebSocket.
    this.wsHost = rnd(8) + '.invalid';
  }

  // ---------- transport ----------
  // SIP socket message handler: route STUN replies to the pending discovery
  // callback, everything else to the SIP parser.
  _attachSip(sock) {
    sock.on('message', (buf, rinfo) => {
      if (sock._stunCb && isStun(buf)) { this.emit('debug', '← STUN reply (' + buf.length + 'B)'); sock._stunCb(buf); return; }
      const s = buf.toString('utf8');
      this.emit('debug', '← ' + s.split('\r\n')[0] + '  (' + buf.length + 'B from ' + (rinfo ? rinfo.address + ':' + rinfo.port : '?') + ')');
      // Dump the headers of an INVITE 18x/2xx that carries Record-Route/Contact,
      // so the dialog's real routing is visible for in-dialog (ACK/BYE) debugging.
      if (/record-route/i.test(s) && /\bCSeq:\s*\d+\s+INVITE/i.test(s)) {
        this.emit('debug', '--- received dialog response ---\n' + s.split('\r\n\r\n')[0] + '\n--- end ---');
      }
      this._onSip(s);
    });
  }
  start() {
    this._stopped = false;
    this._lastRegOk = Date.now();   // grace window before the supervisor may act
    this._startSupervisor();
    // WS signalling mode: no local SIP UDP socket; connect the secure WebSocket to
    // the bridge and register/ready on open. (Media still opens its own UDP+STUN
    // socket per call in RtpSession, so audio is direct and unaffected.)
    if (this.wsMode) { this._wsConnect(); return; }
    this.sock = dgram.createSocket('udp4');
    this._attachSip(this.sock);
    this.sock.on('error', (e) => this.emit('status', 'socket error: ' + e.message));
    // Fire once the socket is actually bound. Use the 'listening' event (not a
    // bind callback) so this is reliable for an OS-assigned port.
    this.sock.once('listening', () => {
      this.localPort = this.sock.address().port;
      this.emit('status', 'bound udp ' + this.localIp + ':' + this.localPort);
      this._discoverThenReady();
    });
    // Bind an OS-assigned (ephemeral) port, exactly like eyeBeam — it uses a
    // random high port (e.g. 28156), NOT 5060. Many trunks/SBCs silently DROP
    // SIP arriving from source port 5060 as anti-scanner protection, and the
    // trunk honors rport so it replies to wherever we actually send from.
    try { this.sock.bind(); } catch (e) { this.emit('status', 'bind failed: ' + (e && e.message)); }
  }
  // ---- secure WebSocket signalling transport (mirrors inbound-core) ----
  // Carries SIP inside TLS/443 to the VPS bridge, which relays it to the trunk,
  // so the ISP's SIP-DPI never sees it. Reconnects on drop and re-registers.
  _wsConnect() {
    if (this._stopped) return;
    let WS;
    try { WS = require('ws'); }
    catch (e) { this.emit('status', 'ws module missing'); this.emit('registerFailed', 'ws module missing'); return; }
    this.emit('status', 'connecting (wss) to ' + this.wsUrl + ' …');
    let ws;
    try { ws = new WS(this.wsUrl, 'sip', { handshakeTimeout: 12000, perMessageDeflate: false }); }
    catch (e) { this._wsRetry(); return; }
    this.ws = ws;
    ws.on('open', () => { this.emit('status', 'wss connected'); this._ready(); });
    ws.on('message', (data) => { try { this._onSip(data.toString('utf8')); } catch (_) {} });
    ws.on('error', () => {}); // 'close' always follows; retry handled there
    ws.on('close', () => {
      this.ws = null; this.registered = false;
      if (!this._stopped) this._wsRetry();
    });
  }
  _wsRetry() {
    if (this._stopped || this._wsReconn) return;
    this.emit('status', 'wss link lost — reconnecting in 5s…');
    this._wsReconn = setTimeout(() => { this._wsReconn = null; if (!this._stopped) this._wsConnect(); }, 5000);
  }

  // Learn our public address via STUN (like eyeBeam's Topology tab), then go
  // ready / register. STUN failure is non-fatal — we fall back to the local IP.
  _discoverThenReady() {
    const go = () => this._ready();
    if (!this.stunEnabled) return go();
    this.emit('status', 'discovering public address (STUN ' + this.stunHost + ')…');
    stunDiscover(this.sock, this.stunHost, this.stunPort, (res) => {
      if (res && res.ip) {
        this.pubIp = res.ip; this.pubPort = res.port;
        this.emit('status', 'public address ' + res.ip + ':' + res.port + ' (NAT) — advertising this to the trunk');
      } else {
        this.emit('status', 'STUN gave no answer — using local IP ' + this.localIp + ' (set/check STUN server if calls don’t connect)');
      }
      go();
    });
  }
  _ready() {
    // Outbound-only trunks (eyeBeam-style, "Register with domain" unchecked):
    // never REGISTER. Mark ready right away; each INVITE authenticates itself
    // against the trunk's 401/407 challenge (handled in _onInviteResp).
    if (this.cfg.register === false) {
      this.registered = true;
      this.emit('status', this.wsMode
        ? 'ready (outbound-only, signalling over wss)'
        : 'ready (outbound-only, local port ' + this.localPort + ', advertising ' + this.advIp() + ':' + this.advPort() + ')');
      this.emit('registered');
      return;
    }
    this._regAuthTries = 0;
    this._armRegWatchdog();
    this.register();
  }
  // If the trunk never answers REGISTER (UDP blocked, wrong server/port, or the
  // trunk is silent), don't leave the UI stuck on "Connecting…" forever. One
  // retry, then surface a clear failure.
  _armRegWatchdog() {
    if (this._regWatch) clearTimeout(this._regWatch);
    this._regWatch = setTimeout(() => {
      if (this.registered) return;
      if ((this._regRetries || 0) < 1) {
        this._regRetries = (this._regRetries || 0) + 1;
        this.emit('status', 'no response — retrying REGISTER');
        this._armRegWatchdog();
        this.register();
      } else {
        this.emit('registerFailed', 'no response from trunk (check server, port, firewall/UDP)');
      }
    }, 8000);
  }
  _clearRegWatch() { if (this._regWatch) { clearTimeout(this._regWatch); this._regWatch = null; } }
  // A periodic registration refresh (keep-alive for the server's binding). Unlike
  // the initial register, a refresh must survive a dropped packet without waiting a
  // whole cycle — so it confirms a 2xx came back and fast-retries if not.
  _refresh() {
    this._refreshTries = 0;
    this._regAuthTries = 0;
    this._sendRegister(3600);
    this._armRegConfirm();
  }
  _armRegConfirm() {
    if (this._regConfirm) clearTimeout(this._regConfirm);
    // Expect a 2xx shortly after a refresh REGISTER. On a lossy link (or a NAT that
    // just rebound our port) the REGISTER or its 200 can be dropped; rather than let
    // the server's binding lapse until the next refresh cycle — which is what put
    // agents into the "registration expired" churn — resend quickly a few times.
    // This runs even while we still believe we're registered, because the goal is
    // to keep the SERVER's binding alive, not our local flag.
    this._regConfirm = setTimeout(() => {
      this._regConfirm = null;
      if ((this._refreshTries || 0) >= 4) {
        // This refresh cycle failed outright. Reflect reality in the UI (don't leave a
        // stale "Ready") — the 25s regTimer keeps soft-retrying and the supervisor will
        // force a full link recovery if it stays down.
        if (this.registered) { this.registered = false; this.emit('registerFailed', 'refresh failed — recovering'); }
        return;
      }
      this._refreshTries = (this._refreshTries || 0) + 1;
      this.emit('status', 'REGISTER refresh unconfirmed — fast retry ' + this._refreshTries);
      this._regAuthTries = 0;
      this._sendRegister(3600);
      this._armRegConfirm();
    }, 5000);
  }
  _clearRegConfirm() { if (this._regConfirm) { clearTimeout(this._regConfirm); this._regConfirm = null; } this._refreshTries = 0; }

  // Supervisor: a safety net that guarantees the phone never stays stuck "offline"
  // waiting for a human to exit + re-login. If no REGISTER has been confirmed (a 200)
  // for too long — refreshes silently failing, the trunk gone quiet, a wedged nonce,
  // or a half-dead wss link — it forces a full recovery automatically.
  _startSupervisor() {
    if (this._supTimer) return;
    this._supTimer = setInterval(() => {
      if (this._stopped || this.cfg.register === false) return;
      if (this.dialog) return;  // never disturb a live call
      const sinceOk = Date.now() - (this._lastRegOk || 0);
      const sinceTry = Date.now() - (this._lastRecover || 0);
      if (sinceOk > 70000 && sinceTry > 20000) {   // ~70s stale, at most once per 20s
        this._lastRecover = Date.now();
        this.emit('status', 'registration stale ' + Math.round(sinceOk / 1000) + 's — auto-recovering');
        if (this.registered) { this.registered = false; this.emit('registerFailed', 'registration lapsed — recovering'); }
        this.forceRegister();
      }
    }, 15000);
  }
  _stopSupervisor() { if (this._supTimer) { clearInterval(this._supTimer); this._supTimer = null; } }

  // Force a fresh registration right now. Used by the supervisor and by the manual
  // "Re-register" button. In wss mode it rebuilds the link (the strongest recovery,
  // equivalent to a re-login) unless a call is up, in which case it just re-REGISTERs
  // over the existing link so the call isn't torn down.
  forceRegister() {
    if (this._stopped) return;
    this._regRetries = 0; this._regAuthTries = 0; this._refreshTries = 0;
    this._clearRegConfirm();
    this._lastRecover = Date.now();
    if (this.wsMode) {
      if (this.dialog && this.ws && this.ws.readyState === 1) {
        this.emit('status', 're-registering (call active)'); this._armRegWatchdog(); this.register(); return;
      }
      this.emit('status', 're-registering (reconnecting link)…');
      if (this._wsReconn) { clearTimeout(this._wsReconn); this._wsReconn = null; }
      try { this.ws && this.ws.close(); } catch (_) {}
      this.ws = null;
      this._wsConnect();   // on open → _ready() → register()
      return;
    }
    if (!this.sock) { this.start(); return; }  // UDP mode: restart if the socket is gone
    this.emit('status', 're-registering…');
    this._armRegWatchdog();
    this.register();
  }
  _send(msg) {
    try {
      if (this.wsMode) {
        if (this.ws && this.ws.readyState === 1 /* OPEN */) {
          this.ws.send(msg);
          this.emit('debug', '→ ' + msg.split('\r\n')[0] + '  (' + Buffer.byteLength(msg) + 'B → wss)');
        } else {
          this.emit('debug', '→ SEND SKIPPED (wss not open): ' + msg.split('\r\n')[0]);
        }
        return;
      }
      this.sock.send(Buffer.from(msg, 'utf8'), this.cfg.port || 5060, this.cfg.server);
      this.emit('debug', '→ ' + msg.split('\r\n')[0] + '  (' + Buffer.byteLength(msg) + 'B → ' + this.cfg.server + ':' + (this.cfg.port || 5060) + ')');
    } catch (e) { this.emit('debug', '→ SEND FAILED: ' + (e && e.message)); }
  }
  stop() {
    this._stopped = true;
    this.hangup();
    this._clearRegWatch();
    this._clearRegConfirm();
    this._stopSupervisor();
    if (this.regTimer) clearInterval(this.regTimer);
    if (this._wsReconn) { clearTimeout(this._wsReconn); this._wsReconn = null; }
    // Only un-REGISTER if we actually registered (not in outbound-only mode).
    if (this.registered && this.cfg.register !== false) this._sendRegister(0); // unregister
    if (this.wsMode) { setTimeout(() => { try { this.ws && this.ws.close(); } catch (_) {} this.ws = null; }, 150); }
    else { setTimeout(() => { try { this.sock && this.sock.close(); } catch (_) {} }, 150); }
    this.registered = false;
  }

  // ---------- helpers ----------
  // Account identity (From/Contact/AOR user) for SIP URIs. The user part MUST be
  // RFC 3261-valid: spaces, parentheses and dashes are NOT allowed there, and a
  // strict trunk (Kamailio/OpenSIPS/Asterisk) silently DROPS any message whose
  // From/Contact URI it can't parse — no 100, no 407, no reply at all. That is
  // exactly the "no response to INVITE/REGISTER" symptom on trunk 45.132.15.84.
  // So reduce the provisioned number to clean E.164 digits with an optional
  // leading "+", e.g. "+1 (231) 999-9091" -> "+12319999091". Digest auth still
  // uses authUser (aitech) separately, so this only cleans the presented identity.
  _id(s) { return String(s || '').trim().replace(/[^\d+]/g, ''); }
  // Dialed number (Request-URI/To user): drop formatting AND the leading "+"
  // (unless keepPlus) — trunk dial plans want bare digits like 18002908206.
  _num(s) {
    let v = String(s || '').replace(/[^\d+*#]/g, '');
    if (!this.keepPlus) v = v.replace(/^\+/, '');
    return v;
  }
  // Public mapping (STUN) when known, else local. Used ONLY for Contact + media.
  advIp() { return this.pubIp || this.localIp; }
  advPort() { return this.pubPort || this.localPort; }
  // Via carries the LOCAL (private) IP + port, exactly like eyeBeam. A public IP
  // in the Via that doesn't match the real source looks like spoofing to a
  // NAT-aware switch (ConnexCS) and gets dropped; a private IP forces it to use
  // rport and reply to our actual source, which always reaches us.
  _via(branch) {
    // WS mode: advertise the RFC 7118 pseudo-host over transport WS; the bridge
    // relays the trunk's reply back down the socket, so there is no IP/port here.
    if (this.wsMode) return `Via: SIP/2.0/WS ${this.wsHost};branch=z9hG4bK${branch};rport`;
    return `Via: SIP/2.0/UDP ${this.localIp}:${this.localPort};branch=z9hG4bK${branch};rport`;
  }
  // Build the dialog route set from a response's Record-Route headers. A UAC
  // takes them in REVERSE order (RFC 3261 §12.1.2). In-dialog ACK/BYE/INFO must
  // echo these as Route: headers or an SBC like ConnexCS can't match the dialog
  // (symptoms: retransmitted 200 OK, "500 Unable To Match Dialog" on BYE).
  _captureRoutes(d, msg) {
    if (!d || d._routesSet) return;
    const h = msg.headers['record-route'];
    if (!h) return;
    const m = h.match(/<[^>]+>/g);
    if (m && m.length) { d.routeSet = m.slice().reverse(); d._routesSet = true; }
  }
  _routeLines(d) { return (d && d.routeSet) ? d.routeSet.map((r) => `Route: ${r}`) : []; }
  // Contact advertises the PUBLIC (STUN) address + a stable rinstance, so the
  // switch knows where to route in-dialog/inbound traffic. eyeBeam does the same.
  _contact() {
    // WS mode: Contact carries the pseudo-host + transport=ws; in-dialog requests
    // (ACK/BYE) from the trunk route back through the bridge over the WebSocket.
    if (this.wsMode) return `<sip:${this.user}@${this.wsHost};transport=ws;rinstance=${this.rinstance}>`;
    return `<sip:${this.user}@${this.advIp()}:${this.advPort()};rinstance=${this.rinstance}>`;
  }
  _aor() { return `sip:${this.user}@${this.cfg.domain}`; }

  _authHeader(method, uri, challenge, headerName) {
    const user = this.authUser;
    const ha1 = md5(`${user}:${challenge.realm}:${this.cfg.password}`);
    const ha2 = md5(`${method}:${uri}`);
    let response, extra = '';
    if (challenge.qop) {
      const nc = '00000001'; const cnonce = rnd(8);
      response = md5(`${ha1}:${challenge.nonce}:${nc}:${cnonce}:auth:${ha2}`);
      extra = `, qop=auth, nc=${nc}, cnonce="${cnonce}"`;
    } else {
      response = md5(`${ha1}:${challenge.nonce}:${ha2}`);
    }
    const opaque = challenge.opaque ? `, opaque="${challenge.opaque}"` : '';
    const algo = challenge.algorithm ? `, algorithm=${challenge.algorithm}` : '';
    return `${headerName}: Digest username="${user}", realm="${challenge.realm}", nonce="${challenge.nonce}", uri="${uri}", response="${response}"${algo}${opaque}${extra}`;
  }

  // ---------- REGISTER ----------
  register() { this._regAuthTries = 0; this._sendRegister(3600); }
  _sendRegister(expires, auth) {
    const branch = rnd(8);
    const uri = `sip:${this.cfg.domain}`;
    const cseq = this.cseq.REGISTER++;
    const dn = this.cfg.displayName || this.user;
    let lines = [
      `REGISTER ${uri} SIP/2.0`,
      this._via(branch),
      `Max-Forwards: 70`,
      `Contact: ${this._contact()}`,
      `To: "${dn}" <${this._aor()}>`,
      `From: "${dn}" <${this._aor()}>;tag=${this.fromTag}`,
      `Call-ID: ${this.regCallId}`,
      `CSeq: ${cseq} REGISTER`,
      `Expires: ${expires}`,
      `Allow: INVITE, ACK, CANCEL, OPTIONS, BYE, REFER, NOTIFY, MESSAGE, SUBSCRIBE, INFO`,
      `User-Agent: ${this.ua}`,
    ];
    if (auth) lines.push(auth);
    lines.push('Content-Length: 0', '', '');
    this._regBranch = branch; this._regExpires = expires;
    const hdrEnd = lines.indexOf('');
    this.emit('debug', '--- full REGISTER ---\n' + lines.slice(0, hdrEnd >= 0 ? hdrEnd : lines.length).join('\n') + '\n--- end ---');
    this._send(lines.join('\r\n'));
  }

  // ---------- INVITE (outbound call) ----------
  call(number, callerId) {
    const dest = this._num(number);
    if (!dest) return;
    this.hangup(); // one call at a time
    // Caller ID for THIS call: the UI-picked number if given, else the trunk
    // default. Kept on the dialog so the From is identical across INVITE/ACK/BYE
    // (a mismatched From breaks the dialog). Auth still uses authUser (aitech).
    const cid = (callerId && String(callerId).trim()) || this.cfg.callerId || '';
    const fromUser = cid ? this._id(cid) : this.user;
    const fromName = cid || this.cfg.displayName || this.user;
    this.rtp = new RtpSession(this.localIp, (pcm) => this.emit('audio', pcm),
      { enabled: this.stunEnabled, host: this.stunHost, port: this.stunPort });
    this.rtp.open(() => {
      this.dialog = {
        number: dest, callId: rnd(10) + '@' + this.localIp, branch: rnd(8),
        cseq: this.cseq.INVITE++, toTag: null, state: 'calling',
        uri: `sip:${dest}@${this.cfg.domain}`,
        fromUser, fromName,
      };
      this.callId = this.dialog.callId;
      this._sendInvite();
      this.emit('status', 'calling ' + dest + ' via ' + this.cfg.server + ':' + (this.cfg.port || 5060) + ' from ' + this.localIp + ':' + this.localPort);
      this._armInviteWatch();
    });
  }

  // No SIP reply to our INVITE means the trunk never heard us (UDP blocked, wrong
  // server/port) or we can't receive its reply (another softphone like eyeBeam is
  // holding UDP 5060, which this trunk replies to). Retransmit once, then fail
  // clearly instead of hanging on "Calling…" forever.
  _armInviteWatch() {
    this._clearCallWatch();
    this._inviteWatch = setTimeout(() => {
      const d = this.dialog; if (!d || d.state !== 'calling' || d._gotResp) return;
      if (!d._reinvited) {
        d._reinvited = true;
        this.emit('status', 'no reply yet — resending INVITE');
        this._sendInvite(d._lastAuth);
        this._inviteWatch = setTimeout(() => {
          const dd = this.dialog; if (!dd || dd.state !== 'calling' || dd._gotResp) return;
          this.emit('failed', this.wsMode
            ? 'no response from trunk (via wss bridge). Check the VPS bridge (pm2 logs acd-ws) and that the trunk is reachable from the VPS.'
            : 'no response from trunk (port ' + this.localPort + '). Close any other softphone (eyeBeam) so this phone can use UDP 5060, and check the trunk IP/port and firewall.');
          this._clearCallWatch();
          if (this.rtp) { this.rtp.close(); this.rtp = null; }
          this.dialog = null;
        }, 6000);
      }
    }, 6000);
  }
  // Trunk replied (so it's reachable) but never gave a final answer.
  _armAnswerWatch() {
    this._clearCallWatch();
    this._answerWatch = setTimeout(() => {
      const d = this.dialog; if (!d || (d.state !== 'calling' && d.state !== 'ringing')) return;
      this.emit('failed', 'no answer — trunk reachable but the call was not answered or routed');
      this._clearCallWatch();
      if (this.rtp) { this.rtp.close(); this.rtp = null; }
      this.dialog = null;
    }, 32000);
  }
  _clearCallWatch() {
    if (this._inviteWatch) { clearTimeout(this._inviteWatch); this._inviteWatch = null; }
    if (this._answerWatch) { clearTimeout(this._answerWatch); this._answerWatch = null; }
  }
  _sendInvite(auth) {
    const d = this.dialog; if (!d) return;
    // Per-call From identity (UI-picked caller ID or trunk default), kept on the dialog.
    const fromUser = d.fromUser || (this.cfg.callerId ? this._id(this.cfg.callerId) : this.user);
    const fromName = d.fromName || this.cfg.displayName || fromUser;
    const sdp = this.rtp.offerSdp();
    let lines = [
      `INVITE ${d.uri} SIP/2.0`,
      this._via(d.branch),
      `Max-Forwards: 70`,
      `From: "${fromName}" <sip:${fromUser}@${this.cfg.domain}>;tag=${this.fromTag}`,
      `To: "${d.number}" <${d.uri}>`,
      `Call-ID: ${d.callId}`,
      `CSeq: ${d.cseq} INVITE`,
      `Contact: ${this._contact()}`,
      `Allow: INVITE, ACK, CANCEL, OPTIONS, BYE, REFER, NOTIFY, MESSAGE, SUBSCRIBE, INFO`,
      `Content-Type: application/sdp`,
      `User-Agent: ${this.ua}`,
    ];
    if (auth) lines.push(auth);
    lines.push(`Content-Length: ${Buffer.byteLength(sdp)}`, '', sdp);
    const msg = lines.join('\r\n');
    this.emit('debug', '--- full INVITE ---\n' + lines.slice(0, lines.indexOf('') >= 0 ? lines.indexOf('') : lines.length).join('\n') + '\n--- (SDP omitted) ---');
    this._send(msg);
  }
  _sendAck(d, toTagLine, uri) {
    // ACK for a 2xx uses a new branch; for non-2xx reuse INVITE branch.
    const lines = [
      `ACK ${uri} SIP/2.0`,
      this._via(d.ackBranch || d.branch),
      `Max-Forwards: 70`,
      ...this._routeLines(d),
      `From: <sip:${(d && d.fromUser) || this.user}@${this.cfg.domain}>;tag=${this.fromTag}`,
      toTagLine,
      `Call-ID: ${d.callId}`,
      `CSeq: ${d.cseq} ACK`,
      `Content-Length: 0`, '', '',
    ];
    this._send(lines.join('\r\n'));
  }

  // ---------- hangup ----------
  hangup() {
    const d = this.dialog;
    this._clearCallWatch();
    if (this.rtp) { this.rtp.close(); this.rtp = null; }
    if (!d) return;
    if (d.state === 'answered') this._sendBye(d);
    else if (d.state === 'calling' || d.state === 'ringing') this._sendCancel(d);
    this.dialog = null; this.callId = null;
  }
  _sendBye(d, auth) {
    const cseq = this.cseq.BYE++;
    const lines = [
      `BYE ${d.remoteTarget || d.uri} SIP/2.0`,
      this._via(rnd(8)),
      `Max-Forwards: 70`,
      ...this._routeLines(d),
      `From: <sip:${(d && d.fromUser) || this.user}@${this.cfg.domain}>;tag=${this.fromTag}`,
      `To: <${d.uri}>` + (d.toTag ? `;tag=${d.toTag}` : ''),
      `Call-ID: ${d.callId}`,
      `CSeq: ${cseq} BYE`,
    ];
    if (auth) lines.push(auth);
    lines.push('Content-Length: 0', '', '');
    d._byeCseq = cseq;
    this._send(lines.join('\r\n'));
  }
  _sendCancel(d) {
    const lines = [
      `CANCEL ${d.uri} SIP/2.0`,
      this._via(d.branch),
      `Max-Forwards: 70`,
      `From: <sip:${(d && d.fromUser) || this.user}@${this.cfg.domain}>;tag=${this.fromTag}`,
      `To: <${d.uri}>`,
      `Call-ID: ${d.callId}`,
      `CSeq: ${d.cseq} CANCEL`,
      `Content-Length: 0`, '', '',
    ];
    this._send(lines.join('\r\n'));
  }

  // ---------- DTMF ----------
  // Default is RFC-2833 (telephone-event in the RTP stream) — which is what offerSdp
  // advertises (payload 101) and what the trunk negotiated, so it's delivered
  // reliably. The old SIP-INFO path (application/dtmf-relay) is kept as a fallback:
  // set cfg.dtmfMode = 'info' to use only INFO, or 'both' to send both. The previous
  // behaviour was INFO-only against an RFC-2833 SDP, which is why digits landed only
  // intermittently.
  sendDtmf(digits) {
    const d = this.dialog; if (!d || d.state !== 'answered') return;
    const mode = (this.cfg && this.cfg.dtmfMode) || 'rfc2833';
    const clean = String(digits).replace(/[^0-9*#A-Da-d]/g, '');
    for (const dg of clean) {
      if (mode === 'rfc2833' || mode === 'both') { if (this.rtp) this.rtp.queueDtmf(dg); }
      if (mode === 'info' || mode === 'both') { this._sendInfoDtmf(d, dg); }
    }
  }
  _sendInfoDtmf(d, dg) {
    const body = `Signal=${dg}\r\nDuration=160\r\n`;
    const cseq = this.cseq.INFO++;
    const lines = [
      `INFO ${d.remoteTarget || d.uri} SIP/2.0`,
      this._via(rnd(8)),
      `Max-Forwards: 70`,
      ...this._routeLines(d),
      `From: <sip:${(d && d.fromUser) || this.user}@${this.cfg.domain}>;tag=${this.fromTag}`,
      `To: <${d.uri}>` + (d.toTag ? `;tag=${d.toTag}` : ''),
      `Call-ID: ${d.callId}`,
      `CSeq: ${cseq} INFO`,
      `Content-Type: application/dtmf-relay`,
      `Content-Length: ${Buffer.byteLength(body)}`, '', body,
    ];
    this._send(lines.join('\r\n'));
  }

  writeMic(pcm) { if (this.rtp) this.rtp.writePcm(pcm); }
  mute(on) { if (this.rtp) this.rtp.muted = !!on; }

  // ---------- incoming SIP ----------
  _onSip(str) {
    const msg = parseMsg(str);
    // Log every inbound SIP line so the trunk's actual replies are visible
    // (e.g. "← SIP/2.0 407 …" vs "← SIP/2.0 404 No Route") — essential for
    // diagnosing per-number routing like toll-free.
    try { this.emit('debug', '← ' + ((str.split('\r\n')[0] || '').trim())); } catch (_) {}
    // Incoming requests (BYE, OPTIONS)
    if (msg.status === null) { this._onRequest(msg); return; }

    const cseqH = msg.headers['cseq'] || '';
    const method = (cseqH.split(/\s+/)[1] || '').toUpperCase();

    if (method === 'REGISTER') return this._onRegisterResp(msg);
    if (method === 'INVITE') return this._onInviteResp(msg, cseqH);
    if (method === 'BYE' || method === 'CANCEL' || method === 'INFO') return; // acks of our requests
  }

  _onRegisterResp(msg) {
    if (msg.status === 401 || msg.status === 407) {
      // Guard against an endless auth loop when credentials are wrong: the trunk
      // keeps answering 401 to every signed REGISTER. Try once (occasionally
      // twice for a stale nonce), then give a clear "rejected" failure.
      this._regAuthTries = (this._regAuthTries || 0) + 1;
      if (this._regAuthTries > 2) {
        this._clearRegWatch();
        // Already registered (this was a refresh)? A stale-nonce / transient auth wall
        // mustn't drop the UI offline mid-call — reset and let the 25s regTimer retry.
        if (this.registered) { this._regAuthTries = 0; return this.emit('status', 'REGISTER refresh auth retry exhausted — still registered; will retry'); }
        return this.emit('registerFailed', 'auth rejected — check username / auth username / password');
      }
      const h = msg.headers['www-authenticate'] || msg.headers['proxy-authenticate'];
      if (!h) { this._clearRegWatch(); return this.emit('registerFailed', 'no auth header'); }
      const ch = parseAuth(h);
      const hdr = msg.status === 407 ? 'Proxy-Authorization' : 'Authorization';
      const auth = this._authHeader('REGISTER', `sip:${this.cfg.domain}`, ch, hdr);
      this._sendRegister(this._regExpires, auth);
      return;
    }
    if (msg.status >= 200 && msg.status < 300) {
      this._clearRegWatch();
      this._regAuthTries = 0; this._regRetries = 0;
      this._lastRegOk = Date.now();   // binding confirmed — reset the supervisor clock
      if (this._regExpires === 0) { this.registered = false; return; }
      if (!this.registered) { this.registered = true; this.emit('registered'); }
      // Honor the lifetime the trunk actually granted (Expires header, or the
      // Contact's expires= param) and refresh at ~80% of it, so the binding the
      // trunk needs to accept our calls never lapses between calls.
      let granted = 300;
      const eh = (msg.headers['expires'] || '').trim();
      if (/^\d+$/.test(eh)) granted = parseInt(eh, 10);
      else { const m = /expires=(\d+)/i.exec(msg.headers['contact'] || ''); if (m) granted = parseInt(m[1], 10); }
      if (!(granted > 0)) granted = 300;
      // Refresh FAR below the granted lifetime so a lost REGISTER is not fatal.
      // Previously this was 80% of the grant (~96s for a 120s grant) — only ~24s of
      // margin, so a SINGLE dropped REGISTER on a lossy link let the binding lapse
      // and the agent "went offline" / dropped out of routing. Cap the refresh at
      // 25s: with a 120s server expiry that's ~4 tries before it could ever lapse,
      // and the fast-retry below recovers a dropped one within seconds on top.
      const refreshMs = Math.max(10, Math.min(Math.floor(granted * 0.8), granted - 5, 25)) * 1000;
      this._refreshTries = 0;
      if (this._regConfirm) { clearTimeout(this._regConfirm); this._regConfirm = null; }
      if (this.regTimer) clearInterval(this.regTimer);
      this.regTimer = setInterval(() => this._refresh(), refreshMs);
      this.emit('status', 'registered (expires ' + granted + 's, refresh ' + Math.round(refreshMs / 1000) + 's)');
      return;
    }
    if (msg.status >= 400) {
      this._clearRegWatch();
      // A transient error on a REFRESH (a 500 from the trunk, a nonce hiccup, etc.)
      // must NOT flip the phone to "Offline": we're already registered, the call is
      // live, and the 25s regTimer + fast-retry recover it. Only surface a failure for
      // an INITIAL registration. (Previously ANY >=400 emitted registerFailed but left
      // registered=true, so the following 200 OK didn't re-emit 'registered' and the
      // UI stayed stuck Offline mid-call — exactly the 500-then-200 in the trace.)
      if (!this.registered) { this.emit('registerFailed', msg.status + ' ' + (msg.reason || '')); }
      else { this.emit('status', 'REGISTER refresh got ' + msg.status + ' — ignoring (still registered; regTimer will retry)'); }
    }
  }

  _onInviteResp(msg, cseqH) {
    const d = this.dialog; if (!d) return;
    d._gotResp = true;                 // trunk is reachable — not a silent-drop case
    // capture To-tag + the dialog route set (from the first response carrying it)
    const toH = msg.headers['to'] || '';
    const tt = /tag=([^;>\s]+)/.exec(toH); if (tt) d.toTag = tt[1];
    this._captureRoutes(d, msg);

    if (msg.status === 401 || msg.status === 407) {
      // ACK the challenge, then re-INVITE with auth.
      this._ackNonOk(d, msg);
      const h = msg.headers['www-authenticate'] || msg.headers['proxy-authenticate'];
      const ch = parseAuth(h || '');
      const hdr = msg.status === 407 ? 'Proxy-Authorization' : 'Authorization';
      d.branch = rnd(8); d.cseq = this.cseq.INVITE++;
      const auth = this._authHeader('INVITE', d.uri, ch, hdr);
      d._lastAuth = auth; d._reinvited = false; d._gotResp = false;
      this.emit('status', 'authenticating with trunk…');
      this._sendInvite(auth);
      this._armInviteWatch();          // wait for the authed INVITE's response
      return;
    }
    if (msg.status === 100) { this.emit('status', 'trunk reachable (100 Trying)…'); this._armAnswerWatch(); return; }
    if (msg.status === 180 || msg.status === 183) {
      if (d.state === 'calling') { d.state = 'ringing'; this.emit('ringing'); }
      this._armAnswerWatch();
      return;
    }
    if (msg.status >= 200 && msg.status < 300) {
      this._clearCallWatch();
      // Parse SDP answer, ACK, start media.
      const remote = parseSdp(msg.body);
      const ct = /<([^>]+)>/.exec(msg.headers['contact'] || '');
      d.remoteTarget = ct ? ct[1] : d.uri;
      d.ackBranch = rnd(8);
      const toTagLine = `To: <${d.uri}>` + (d.toTag ? `;tag=${d.toTag}` : '');
      this._sendAck(d, toTagLine, d.remoteTarget);
      if (remote && this.rtp) {
        this.rtp.setRemote(remote.ip, remote.port, remote.payload);
        this.rtp.startSending();
      }
      if (d.state !== 'answered') { d.state = 'answered'; this.emit('answered'); }
      return;
    }
    if (msg.status >= 300) {
      this._clearCallWatch();
      this._ackNonOk(d, msg);
      this.emit('failed', msg.status + ' ' + msg.reason);
      if (this.rtp) { this.rtp.close(); this.rtp = null; }
      this.dialog = null;
    }
  }
  _ackNonOk(d, msg) {
    const toH = msg.headers['to'] || `<${d.uri}>`;
    const lines = [
      `ACK ${d.uri} SIP/2.0`,
      this._via(d.branch),
      `Max-Forwards: 70`,
      `From: <sip:${(d && d.fromUser) || this.user}@${this.cfg.domain}>;tag=${this.fromTag}`,
      `To: ${toH.replace(/^To:\s*/i, '')}`,
      `Call-ID: ${d.callId}`,
      `CSeq: ${d.cseq} ACK`,
      `Content-Length: 0`, '', '',
    ];
    this._send(lines.join('\r\n'));
  }

  _onRequest(msg) {
    const method = (msg.first.split(/\s+/)[0] || '').toUpperCase();
    const resp200 = (extra) => {
      const lines = [
        'SIP/2.0 200 OK',
        'Via: ' + (msg.headers['via'] || ''),
        'From: ' + (msg.headers['from'] || ''),
        'To: ' + (msg.headers['to'] || ''),
        'Call-ID: ' + (msg.headers['call-id'] || ''),
        'CSeq: ' + (msg.headers['cseq'] || ''),
      ].concat(extra || []).concat(['Content-Length: 0', '', '']);
      this._send(lines.join('\r\n'));
    };
    if (method === 'OPTIONS') return resp200(['Contact: ' + this._contact()]);
    if (method === 'BYE') {
      resp200();
      if (this.rtp) { this.rtp.close(); this.rtp = null; }
      this.dialog = null; this.callId = null;
      this.emit('ended', 'remote hangup');
      return;
    }
    if (method === 'INFO' || method === 'NOTIFY') return resp200();
    if (method === 'ACK') return; // nothing
    // Unknown request: 200 to be polite
    resp200();
  }
}

// --- SDP parse (answer) ---
function parseSdp(body) {
  if (!body) return null;
  let ip = null, port = null, payload = 0;
  const mline = /m=audio\s+(\d+)\s+RTP\/AVP\s+([\d\s]+)/.exec(body);
  if (mline) { port = parseInt(mline[1], 10); const pts = mline[2].trim().split(/\s+/).map(Number); payload = pts.includes(0) ? 0 : (pts.includes(8) ? 8 : pts[0]); }
  const cline = /c=IN IP4\s+([\d.]+)/.exec(body);
  if (cline) ip = cline[1];
  if (!port || !ip) return null;
  return { ip, port, payload };
}

// --- RTP session (G.711) ---
class RtpSession {
  constructor(localIp, onPcm, stunOpts) {
    this.localIp = localIp; this.onPcm = onPcm;
    this.pubIp = null; this.pubPort = 0;
    this.stun = stunOpts || { enabled: false };
    this.sock = null; this.localPort = 0;
    this.remoteIp = null; this.remotePort = 0; this.payload = 0; // 0=PCMU 8=PCMA
    this.seq = Math.floor(Math.random() * 65535);
    this.ts = Math.floor(Math.random() * 2 ** 31);
    this.ssrc = Math.floor(Math.random() * 2 ** 31);
    this.txQueue = []; this.txTimer = null; this.muted = false;
    this._latched = false;
    this._txSamples = 0;                 // queued send-backlog, for jitter/latency control
    this.dtmfPayload = 101;              // RFC-2833 telephone-event PT (what offerSdp advertises)
    this._dtmfQ = [];                    // queued DTMF events to emit in-RTP
    this._dtmfCur = null;                // event currently being sent
    this._dtmfGap = 0;                   // inter-digit silence ticks
  }
  advIp() { return this.pubIp || this.localIp; }
  advPort() { return this.pubPort || this.localPort; }
  _attach(sock) {
    sock.on('message', (buf, rinfo) => {
      if (sock._stunCb && isStun(buf)) { sock._stunCb(buf); return; }
      this._recv(buf, rinfo);
    });
  }
  open(cb) {
    const finish = () => {
      this.localPort = this.sock.address().port;
      if (this.stun && this.stun.enabled) {
        stunDiscover(this.sock, this.stun.host, this.stun.port, (res) => {
          if (res && res.ip) { this.pubIp = res.ip; this.pubPort = res.port; }
          cb && cb();
        });
      } else { cb && cb(); }
    };
    this.sock = dgram.createSocket('udp4');
    this._attach(this.sock);
    this.sock.on('error', () => {});
    const tryBind = () => {
      const p = 10000 + (Math.floor(Math.random() * 10000) * 2 % 20000); // even-ish
      this.sock.bind(p, finish);
    };
    this.sock.once('error', () => { try { this.sock.close(); } catch (_) {} this.sock = dgram.createSocket('udp4'); this._attach(this.sock); this.sock.bind(finish); });
    tryBind();
  }
  offerSdp() {
    const sid = Math.floor(Math.random() * 1e9);
    // Use the LOCAL (private) IP + RTP port in the SDP, like eyeBeam. The switch's
    // media server latches onto wherever our RTP actually arrives from (comedia),
    // and our _recv() latches onto its source too — so audio flows through NAT
    // without advertising a possibly-wrong STUN port here.
    return [
      'v=0',
      `o=- ${sid} ${sid} IN IP4 ${this.localIp}`,
      's=-',
      `c=IN IP4 ${this.localIp}`,
      't=0 0',
      `m=audio ${this.localPort} RTP/AVP 0 8 101`,
      'a=rtpmap:0 PCMU/8000',
      'a=rtpmap:8 PCMA/8000',
      'a=rtpmap:101 telephone-event/8000',
      'a=fmtp:101 0-16',
      'a=sendrecv', '',
    ].join('\r\n');
  }
  setRemote(ip, port, payload) { this.remoteIp = ip; this.remotePort = port; this.payload = payload === 8 ? 8 : 0; this._latched = false; }
  writePcm(pcm) { // Int16Array, 8kHz mono; chunked into 160-sample frames
    if (!this.remoteIp) return;
    this.txQueue.push(pcm);
    this._txSamples += pcm.length;
    // Bound the send backlog. The mic worklet runs on the precise 8 kHz audio clock
    // while the 20 ms send timer drifts slightly slower, so without this the queue —
    // and the mouth-to-ear delay the customer hears — grows without limit over a call
    // (and bursty delivery turns into choppy/garbled outbound audio). When the backlog
    // passes 200 ms, drop the oldest audio down to ~50 ms: latency snaps back and stays
    // there, with only a brief, rare resync. (Same fix the inbound switch already uses.)
    const HIGH = 1600, LOW = 400; // samples @ 8kHz → 200ms high-water, 50ms target
    if (this._txSamples > HIGH) {
      while (this._txSamples > LOW && this.txQueue.length > 1) this._txSamples -= this.txQueue.shift().length;
    }
  }
  queueDtmf(digit) { // RFC-2833: queue a telephone-event to emit in the RTP stream
    const MAP = { '0': 0, '1': 1, '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7, '8': 8, '9': 9, '*': 10, '#': 11, 'A': 12, 'B': 13, 'C': 14, 'D': 15 };
    const ev = MAP[String(digit).toUpperCase()];
    if (ev === undefined) return;
    this._dtmfQ.push({ event: ev, total: 10, tick: 0, tsBase: 0 }); // ~200ms tone, last 3 packets carry the end bit
  }
  _sendDtmfPacket(ev) {
    if (!this.remoteIp) return;
    const marker = ev.tick === 0;                       // first packet of the event
    const endBit = ev.tick >= ev.total - 3;             // last 3 packets = end (retransmitted for reliability)
    const dur = Math.min((ev.tick + 1) * 160, ev.total * 160);
    const pkt = Buffer.allocUnsafe(16);
    pkt[0] = 0x80;
    pkt[1] = (marker ? 0x80 : 0x00) | (this.dtmfPayload & 0x7f); // marker bit + telephone-event PT
    pkt.writeUInt16BE(this.seq & 0xffff, 2); this.seq = (this.seq + 1) & 0xffff;
    pkt.writeUInt32BE(ev.tsBase >>> 0, 4);              // SAME timestamp for every packet of one event
    pkt.writeUInt32BE(this.ssrc >>> 0, 8);
    pkt[12] = ev.event & 0x0f;                          // event (digit)
    pkt[13] = (endBit ? 0x80 : 0x00) | 0x0a;            // E bit + volume (-10 dBm0)
    pkt.writeUInt16BE(dur & 0xffff, 14);                // duration so far, in timestamp units
    try { this.sock.send(pkt, this.remotePort, this.remoteIp); } catch (_) {}
  }
  startSending() {
    if (this.txTimer) return;
    this.txTimer = setInterval(() => {
      // DTMF (RFC-2833) has priority over audio: while a digit is playing we send
      // telephone-event packets in place of audio frames, on the same seq/ssrc, with
      // the timestamp frozen for the whole event — exactly as the SDP promises.
      if (this._dtmfCur) {
        this._sendDtmfPacket(this._dtmfCur);
        if (++this._dtmfCur.tick >= this._dtmfCur.total) {
          this.ts = (this._dtmfCur.tsBase + this._dtmfCur.total * 160) >>> 0; // advance past the event
          this._dtmfCur = null; this._dtmfGap = 2;      // short gap so repeated digits don't merge
        }
        return;
      }
      if (this._dtmfGap > 0) { this._dtmfGap--; }        // this tick is an inter-digit gap (send silence/audio)
      else if (this._dtmfQ.length) {
        this._dtmfCur = this._dtmfQ.shift();
        this._dtmfCur.tsBase = this.ts; this._dtmfCur.tick = 0;
        this._sendDtmfPacket(this._dtmfCur); this._dtmfCur.tick = 1;
        return;
      }
      // assemble a 160-sample (20ms) audio frame
      let frame = new Int16Array(160); let off = 0;
      while (off < 160 && this.txQueue.length) {
        const q = this.txQueue[0];
        const n = Math.min(q.length, 160 - off);
        frame.set(q.subarray(0, n), off); off += n; this._txSamples -= n;
        if (n < q.length) { this.txQueue[0] = q.subarray(n); } else this.txQueue.shift();
      }
      if (this._txSamples < 0) this._txSamples = 0;
      if (this.muted) frame = new Int16Array(160);      // if underrun, the rest stays silence
      this._sendFrame(frame);
    }, 20);
  }
  _sendFrame(pcm) {
    if (!this.remoteIp) return;
    const enc = this.payload === 8 ? g711.encodeAlaw(pcm) : g711.encodeUlaw(pcm);
    const pkt = Buffer.allocUnsafe(12 + enc.length);
    pkt[0] = 0x80; pkt[1] = this.payload & 0x7f;
    pkt.writeUInt16BE(this.seq & 0xffff, 2); this.seq = (this.seq + 1) & 0xffff;
    pkt.writeUInt32BE(this.ts >>> 0, 4); this.ts = (this.ts + 160) >>> 0;
    pkt.writeUInt32BE(this.ssrc >>> 0, 8);
    enc.copy(pkt, 12);
    try { this.sock.send(pkt, this.remotePort, this.remoteIp); } catch (_) {}
  }
  _recv(buf, rinfo) {
    if (buf.length < 12) return;
    // Symmetric RTP (comedia): trunks behind their own NAT/SBC often send media
    // from an address different from the one in their SDP. Latch onto wherever
    // the audio actually comes from so return audio reaches them.
    if (rinfo && rinfo.address && (this.remoteIp !== rinfo.address || this.remotePort !== rinfo.port)) {
      this.remoteIp = rinfo.address; this.remotePort = rinfo.port; this._latched = true;
    }
    const pt = buf[1] & 0x7f;
    const payload = buf.subarray(12);
    let pcm;
    if (pt === 8) pcm = g711.decodeAlaw(payload);
    else if (pt === 0) pcm = g711.decodeUlaw(payload);
    else return; // ignore DTMF/comfort-noise payloads
    if (this.onPcm) this.onPcm(pcm);
  }
  close() {
    if (this.txTimer) { clearInterval(this.txTimer); this.txTimer = null; }
    try { this.sock && this.sock.close(); } catch (_) {}
    this.sock = null; this.remoteIp = null; this.txQueue = [];
  }
}

module.exports = { SipPhone };
