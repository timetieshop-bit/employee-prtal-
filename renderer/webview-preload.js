// webview-preload.js
// Runs inside every page in the embedded <webview>, before the page's own
// scripts. Implements an INTERNAL clipboard: copy/cut/paste work inside the
// portal, but go through an in-app buffer instead of the OS clipboard — so
// nothing can be copied from the portal to another app, or pasted in from one.
// Drag-and-drop, the right-click menu, DevTools and screenshots stay blocked.

// A marker so a web page can tell it is running inside the Employee Portal and
// adapt (e.g. open a URL as an in-app tab via window.open(httpsUrl) instead of
// the blank-first popup trick, which the portal turns into a separate window).
try { window.__EP_APP = true; window.__EMPLOYEE_PORTAL = true; } catch (_) {}

// ============================================================
// Allstate / Akamai fix (0.9.114). The app enables SharedArrayBuffer app-wide
// (command-line flag in main.js) so the softphone can hand call audio to the
// speaker worklet over shared memory. Side effect: BROWSED pages then see
// `SharedArrayBuffer` defined WITHOUT `crossOriginIsolated` — a state that is
// IMPOSSIBLE in a real Chrome (Chrome gates SAB behind cross-origin isolation).
// Anti-bot sensors read that one-liner as a tampered/non-standard browser; it is
// what hard-blocked Allstate where the same proxy in real Chrome passed. Browsed
// sites never need SAB, so we delete it here (guest world only). The softphone's
// own window is NOT a webview and keeps SAB — call audio is unaffected. V8 exposes
// built-in globals as configurable, so delete fully removes it: afterwards both
// `typeof SharedArrayBuffer === 'undefined'` and `'SharedArrayBuffer' in window ===
// false`, exactly like a real Chrome that is not cross-origin isolated.
try { delete globalThis.SharedArrayBuffer; } catch (_) {}

// ============================================================
// Browser-fidelity normalization
// The embedded browser is driven by a human agent, but Electron leaks a few JS
// signals (Electron brands in navigator.userAgentData, no window.chrome, empty
// plugins, a software-WebGL vendor) that, combined with the Chrome UA we send,
// read as "automated client" and trip false "confirm you're not a bot" walls on
// ordinary sites. These shims present the Chromium consistently as the ordinary
// Chrome it is built on. They run in the page's own world (contextIsolation is
// off for the webview) before the page's scripts. Nothing here hides that a real
// person is browsing — it removes a self-inflicted inconsistency.
// ============================================================
(() => {
  // Fingerprint-fidelity shims. These help general sites (Google) see a consistent
  // Chrome. The v0.9.109 test proved they are NOT what blocks Allstate (disabling them
  // changed nothing there), so they're left ON. The redundant navigator.webdriver
  // override was removed separately (native false via disabled AutomationControlled).
  // Restored ON after the 0.9.113 bisect: these present a consistent Chrome identity so
  // ordinary sites don't see the raw "Electron" userAgentData/brands. They are NOT the
  // Allstate fix (0.9.109 proved that) — the SharedArrayBuffer removal above is — but
  // without them the UA says Edge while userAgentData says Electron, an inconsistency
  // worth avoiding now that the real blocker is handled.
  const FIDELITY_SHIMS = true;
  if (!FIDELITY_SHIMS) return;
  try {
    const def = (obj, prop, getter) => {
      try { Object.defineProperty(obj, prop, { get: getter, configurable: true }); } catch (_) {}
    };
    const ua = navigator.userAgent || '';
    // The UA STRING is reduced (Chrome/<major>.0.0.0) like modern browsers, but the
    // high-entropy client hints must still report the REAL full build — reporting the
    // reduced "x.0.0.0" there is itself a tell. Pull the real build from the runtime.
    let realFull = '';
    try { realFull = (typeof process !== 'undefined' && process.versions && process.versions.chrome) || ''; } catch (_) {}
    const major = (ua.match(/Chrome\/(\d+)/) || [])[1] || realFull.split('.')[0] || '126';
    const fullVer = realFull || `${major}.0.0.0`;

    // navigator.webdriver is left NATIVE: the app disables Blink's AutomationControlled
    // feature, so it already reports false through the real native getter. Redefining it
    // here would swap that for a detectable JS getter — the exact "stealth automation"
    // tell anti-fraud sensors (e.g. Allstate's) look for.

    // navigator.userAgentData aligned to Microsoft Edge on Windows (no "Electron")
    const brands = [
      { brand: 'Chromium', version: major },
      { brand: 'Microsoft Edge', version: major },
      { brand: 'Not.A/Brand', version: '24' },
    ];
    const uaData = {
      brands,
      mobile: false,
      platform: 'Windows',
      getHighEntropyValues: () => Promise.resolve({
        architecture: 'x86', bitness: '64', brands,
        fullVersionList: brands.map((b) => ({ brand: b.brand, version: b.brand === 'Not.A/Brand' ? '24.0.0.0' : fullVer })),
        mobile: false, model: '', platform: 'Windows', platformVersion: '10.0.0',
        uaFullVersion: fullVer, wow64: false,
      }),
      toJSON: () => ({ brands, mobile: false, platform: 'Windows' }),
    };
    def(Navigator.prototype, 'userAgentData', () => uaData);

    // navigator.languages — always ['en-US','en'] to match real Chrome exactly (the
    // native Electron value is just ['en-US'], a small but real mismatch).
    def(Navigator.prototype, 'languages', () => ['en-US', 'en']);

    // 3) window.chrome (runtime / app / csi / loadTimes) like real Chrome
    if (!window.chrome) window.chrome = {};
    const c = window.chrome;
    if (!c.runtime) c.runtime = {};
    if (!c.app) c.app = { isInstalled: false,
      InstallState: { DISABLED: 'disabled', INSTALLED: 'installed', NOT_INSTALLED: 'not_installed' },
      RunningState: { CANNOT_RUN: 'cannot_run', READY_TO_RUN: 'ready_to_run', RUNNING: 'running' } };
    if (!c.csi) c.csi = function () { return { onloadT: Date.now(), startE: Date.now(), pageT: 0, tran: 15 }; };
    if (!c.loadTimes) c.loadTimes = function () {
      const t = Date.now() / 1000;
      return { requestTime: t, startLoadTime: t, commitLoadTime: t, finishDocumentLoadTime: t,
        finishLoadTime: t, firstPaintTime: t, firstPaintAfterLoadTime: 0, navigationType: 'Other',
        wasFetchedViaSpdy: true, wasNpnNegotiated: true, npnNegotiatedProtocol: 'h2',
        wasAlternateProtocolAvailable: false, connectionInfo: 'h2' };
    };

    // 4) Non-empty plugins + mimeTypes (PDF viewer), like a real Chrome
    try {
      const mimes = [
        { type: 'application/pdf', suffixes: 'pdf', description: 'Portable Document Format' },
        { type: 'text/pdf', suffixes: 'pdf', description: 'Portable Document Format' },
      ];
      const mkPlugin = (name) => {
        const p = { name, description: 'Portable Document Format', filename: 'internal-pdf-viewer', length: mimes.length };
        mimes.forEach((mm, i) => { p[i] = mm; });
        p.item = (i) => p[i] || null; p.namedItem = (n) => mimes.find((mm) => mm.type === n) || null;
        return p;
      };
      const plugins = ['PDF Viewer', 'Chrome PDF Viewer', 'Chromium PDF Viewer',
        'Microsoft Edge PDF Viewer', 'WebKit built-in PDF'].map(mkPlugin);
      mimes.forEach((mm) => { mm.enabledPlugin = plugins[0]; });
      const pArr = plugins.slice();
      pArr.item = (i) => pArr[i] || null; pArr.namedItem = (n) => plugins.find((p) => p.name === n) || null; pArr.refresh = () => {};
      def(Navigator.prototype, 'plugins', () => pArr);
      const mArr = mimes.slice();
      mArr.item = (i) => mArr[i] || null; mArr.namedItem = (n) => mimes.find((mm) => mm.type === n) || null;
      def(Navigator.prototype, 'mimeTypes', () => mArr);
    } catch (_) {}

    // 5) Permissions API consistency: notifications state matches Notification.permission
    try {
      if (navigator.permissions && navigator.permissions.query) {
        const orig = navigator.permissions.query.bind(navigator.permissions);
        navigator.permissions.query = (d) => {
          if (d && d.name === 'notifications') {
            return Promise.resolve({ state: (window.Notification && Notification.permission) || 'prompt', onchange: null });
          }
          return orig(d);
        };
      }
    } catch (_) {}

    // 6) WebGL vendor/renderer: only replace a software (SwiftShader) value — real
    //    GPUs pass through unchanged — so it never reports the headless renderer.
    try {
      const VENDOR = 'Google Inc. (Intel)';
      const RENDERER = 'ANGLE (Intel, Intel(R) UHD Graphics 630 Direct3D11 vs_5_0 ps_5_0, D3D11)';
      const patchGL = (proto) => {
        if (!proto || !proto.getParameter) return;
        const gp = proto.getParameter;
        proto.getParameter = function (p) {
          const v = gp.call(this, p);
          if (p === 37445 && /swiftshader/i.test(String(v))) return VENDOR;   // UNMASKED_VENDOR_WEBGL
          if (p === 37446 && /swiftshader/i.test(String(v))) return RENDERER; // UNMASKED_RENDERER_WEBGL
          return v;
        };
      };
      if (window.WebGLRenderingContext) patchGL(WebGLRenderingContext.prototype);
      if (window.WebGL2RenderingContext) patchGL(WebGL2RenderingContext.prototype);
    } catch (_) {}
  } catch (_) {}
})();

(() => {
  let ipc = null;
  try { ipc = require('electron').ipcRenderer; } catch (_) { ipc = null; }

  // Google apps (Sheets/Docs) manage copy/paste and cell selection themselves via
  // the page's own clipboard handling. Our capture-phase interceptor was calling
  // preventDefault on 'copy', which made Ctrl+C copy BLANK and broke drag-select.
  // On Google domains we step aside completely and let the native clipboard work.
  const HOST = (location.hostname || '').toLowerCase();
  const NATIVE_CLIP = /(^|\.)google\.com$/.test(HOST);

  // Clipboard isolation on? (server flag). Fail safe = on.
  const lockOn = () => {
    if (NATIVE_CLIP) return false;          // never intercept on Google apps
    if (!ipc) return true;
    try { return ipc.sendSync('clip:lock'); } catch (_) { return true; }
  };
  const selectionText = () => {
    try { return String(window.getSelection ? window.getSelection() : ''); } catch (_) { return ''; }
  };
  // Text being copied — the normal selection, or (for "copy" buttons that select
  // a hidden input/textarea and run execCommand) the focused field's selection.
  const grabText = () => {
    const s = selectionText();
    if (s) return s;
    try {
      const el = document.activeElement;
      if (el && (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') && typeof el.value === 'string') {
        const a = el.selectionStart, b = el.selectionEnd;
        if (a != null && b != null && b > a) return el.value.substring(a, b);
        if (el.value) return el.value;
      }
    } catch (_) {}
    return '';
  };

  const hardStop = (e) => { e.preventDefault(); e.stopImmediatePropagation(); return false; };

  // ---- Copy / cut / paste → internal buffer ----
  window.addEventListener('copy', (e) => {
    if (!lockOn()) return;                 // isolation off → native behaviour
    const s = grabText();
    hardStop(e);
    try { if (e.clipboardData) e.clipboardData.clearData(); } catch (_) {}
    if (s && ipc) ipc.send('clip:set', s);
  }, true);

  window.addEventListener('cut', (e) => {
    if (!lockOn()) return;
    const s = grabText();
    hardStop(e);
    try { if (e.clipboardData) e.clipboardData.clearData(); } catch (_) {}
    if (s && ipc) ipc.send('clip:set', s);
    try { document.execCommand('delete'); } catch (_) {}
  }, true);

  window.addEventListener('paste', (e) => {
    if (!lockOn()) return;
    hardStop(e);
    let t = '';
    // Prefer the in-app buffer; fall back to the OS clipboard so text from a
    // website "copy" button can be pasted into fields inside the app.
    if (ipc) { try { t = ipc.sendSync('clip:paste') || ''; } catch (_) {} }
    if (t) { try { document.execCommand('insertText', false, t); } catch (_) {} }
  }, true);

  // ---- Always blocked: cross-app drag, legacy clipboard variants ----
  // (Right-click is allowed now — a real browser context menu is shown by the
  //  main process.)
  ['dragstart', 'drop', 'dragover', 'beforecopy', 'beforecut', 'beforepaste']
    .forEach((ev) => window.addEventListener(ev, (e) => {
      if (NATIVE_CLIP) return;              // Google apps: leave drag/selection native
      if (!lockOn() && (ev === 'beforecopy' || ev === 'beforecut' || ev === 'beforepaste')) return;
      hardStop(e);
    }, true));

  // ---- Keys: block print, PrintScreen and DevTools (NOT copy/paste/select) ----
  window.addEventListener('keydown', (e) => {
    const k = (e.key || '').toLowerCase();
    const mod = e.ctrlKey || e.metaKey;
    if (k === 'printscreen') return hardStop(e);
    if (mod && k === 'p') return hardStop(e);
    if (k === 'f12') return hardStop(e);
    if (mod && e.shiftKey && ['i', 'j', 'c'].includes(k)) return hardStop(e);
  }, true);
})();

// ============================================================
// Basic form autofill — remembers non-sensitive text field values locally and
// suggests them via a native datalist. Passwords, card, CVV, OTP, PIN and SSN
// fields are never captured.
// ============================================================
(() => {
  let ipc = null;
  try { ipc = require('electron').ipcRenderer; } catch (_) { return; }
  const SENSITIVE = /pass|cvv|cvc|card|ccnum|cc-num|credit|security|secret|ssn|social|otp|\bpin\b/i;
  const host = (location && location.hostname) || '';
  const fieldKey = (el) => String(el.name || el.id || el.getAttribute('autocomplete') || '').trim();
  const eligible = (el) => {
    if (!el || el.tagName !== 'INPUT') return false;
    const t = (el.type || 'text').toLowerCase();
    if (!['text', 'email', 'tel', 'search', 'url', ''].includes(t)) return false;
    const k = fieldKey(el);
    if (!k) return false;
    if (SENSITIVE.test(k) || SENSITIVE.test(t) || SENSITIVE.test(el.className || '')) return false;
    return true;
  };

  document.addEventListener('focusin', (e) => {
    const el = e.target;
    if (!eligible(el) || el.__afAttached) return;
    el.__afAttached = true;
    let vals = [];
    try { vals = ipc.sendSync('autofill:get', { host, field: fieldKey(el) }) || []; } catch (_) {}
    if (!vals.length) return;
    try {
      const id = '__af_' + Math.random().toString(36).slice(2);
      const dl = document.createElement('datalist');
      dl.id = id;
      vals.forEach((v) => { const o = document.createElement('option'); o.value = v; dl.appendChild(o); });
      (document.body || document.documentElement).appendChild(dl);
      el.setAttribute('list', id);
    } catch (_) {}
  }, true);

  const save = (el) => {
    if (!eligible(el)) return;
    const v = String(el.value || '').trim();
    if (v.length < 2 || v.length > 200) return;
    try { ipc.send('autofill:set', { host, field: fieldKey(el), value: v }); } catch (_) {}
  };
  document.addEventListener('change', (e) => save(e.target), true);
  document.addEventListener('submit', (e) => {
    try { (e.target.querySelectorAll ? e.target.querySelectorAll('input') : []).forEach(save); } catch (_) {}
  }, true);
})();

// ============================================================
// Per-user password vault: autofill this user's saved login for the site, and
// offer to save a new/updated password when they sign in. Passwords live
// encrypted on the server; nothing is stored in the page or on disk here.
// ============================================================
(() => {
  let ipc = null;
  try { ipc = require('electron').ipcRenderer; } catch (_) { return; }
  const host = (location.hostname || '').toLowerCase();
  if (!host) return;

  const isPassword = (el) => el && el.tagName === 'INPUT' && String(el.type || '').toLowerCase() === 'password';
  function findUsernameField(pwField) {
    const scope = pwField.form || document;
    const inputs = Array.from(scope.querySelectorAll('input'));
    const pwIdx = inputs.indexOf(pwField);
    const cands = inputs.filter((el, i) => (pwIdx === -1 || i < pwIdx) && ['text', 'email', 'tel', ''].includes(String(el.type || 'text').toLowerCase()));
    const hint = /user|email|login|account|phone|mobile|identifier/i;
    let best = null;
    for (const el of cands) {
      const key = (el.name || '') + ' ' + (el.id || '') + ' ' + (el.getAttribute('autocomplete') || '');
      if (hint.test(key)) best = el;
    }
    return best || cands[cands.length - 1] || null;
  }
  function setVal(el, v) {
    if (!el) return;
    try {
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
      setter.call(el, v);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    } catch (_) { try { el.value = v; } catch (_) {} }
  }

  let filled = false;
  async function tryAutofill() {
    if (filled) return;
    const pw = document.querySelector('input[type="password"]');
    if (!pw) return;
    let creds = [];
    try { creds = await ipc.invoke('vault:lookup', host); } catch (_) {}
    if (!creds || !creds.length) return;
    const c = creds[0];
    const uf = findUsernameField(pw);
    if (uf && c.username) setVal(uf, c.username);
    setVal(pw, c.password);
    filled = true;
  }

  function capture(scope) {
    try {
      const pw = scope && scope.querySelector ? scope.querySelector('input[type="password"]') : null;
      if (!pw || !pw.value) return;
      const uf = findUsernameField(pw);
      ipc.send('vault:offer', { host, username: uf ? uf.value : '', password: pw.value });
    } catch (_) {}
  }
  // Save on submit, and on Enter pressed inside a password field (button logins).
  window.addEventListener('submit', (e) => { if (e.target) capture(e.target); }, true);
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && isPassword(e.target)) { const f = e.target.form || document; setTimeout(() => capture(f), 0); }
  }, true);

  const run = () => tryAutofill();
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run, { once: true });
  else run();
  setTimeout(tryAutofill, 1500); // SPA login forms that render late
  setTimeout(tryAutofill, 3500);
})();

// ============================================================
// Hide the Google top-bar account controls (Gmail / Images / apps grid /
// Sign in) on Google pages — account sign-in isn't available in the portal, so
// these just confuse. Search itself is untouched.
// ============================================================
(() => {
  try {
    const h = (location.hostname || '').toLowerCase();
    if (!/(^|\.)google\.[a-z.]+$/.test(h)) return;
    const css =
      '#gb, #gbw, #gbwa, #gbar, ' +
      'a[href^="https://mail.google.com/"], a[href*="//mail.google.com/"], ' +
      'a[aria-label="Google apps"], a[aria-label="Sign in"], ' +
      'a[href*="imghp"], a[href*="ServiceLogin"], a[href*="accounts.google.com/ServiceLogin"], ' +
      'a[href*="accounts.google.com/AccountChooser"] { display: none !important; }';
    const style = document.createElement('style');
    style.setAttribute('data-ep', 'hide-gbar');
    style.textContent = css;
    const mount = () => { try { (document.head || document.documentElement).appendChild(style); } catch (_) {} };
    mount();
    if (!document.head) document.addEventListener('DOMContentLoaded', mount, { once: true });
  } catch (_) {}
})();

// ============================================================
// Global noise cancellation for websites: when the app's gate is ON, route any
// mic the page requests through a loudness gate before the page receives it, so
// web dialers / meetings opened in the portal get the same cleaned mic as our
// phones. Fully fail-safe: any error (or gate OFF) hands back the untouched mic.
// ============================================================
(() => {
  let ipc = null;
  try { ipc = require('electron').ipcRenderer; } catch (_) { return; }
  const md = navigator.mediaDevices;
  if (!md || !md.getUserMedia) return;

  let nc = { on: false, thr: 0 };
  try { nc = ipc.sendSync('nc:get') || nc; } catch (_) {}
  const gates = new Set();
  try { ipc.on('nc:update', (_e, s) => { nc = s || nc; gates.forEach((g) => { try { g.update(nc); } catch (_) {} }); }); } catch (_) {}

  // The gate worklet (native rate, pass-through). Same loudness gate the phones
  // use (env*320 threshold scale, hysteresis), with time constants rate-matched.
  const workletSrc =
    "class NCGate extends AudioWorkletProcessor{constructor(){super();this.env=0;this.open=false;this.gain=1;this.ncOn=true;this.ncThr=20;" +
    "var r=8000/sampleRate;this.rR=1-Math.pow(0.75,r);this.rF=1-Math.pow(0.98,r);this.gO=1-Math.pow(0.9,r);this.gC=1-Math.pow(0.9982,r);" +
    "this.port.onmessage=function(e){var d=e.data||{};if(typeof d.ncOn==='boolean')this.ncOn=d.ncOn;if(typeof d.ncThr==='number')this.ncThr=Math.max(0,Math.min(100,d.ncThr));}.bind(this);}" +
    "process(inputs,outputs){var inp=inputs[0],outp=outputs[0];if(!inp||!inp.length||!outp||!outp.length)return true;var inCh=inp[0],n=inCh.length;" +
    "for(var i=0;i<n;i++){var x=inCh[i],a=x<0?-x:x;this.env+=(a-this.env)*(a>this.env?this.rR:this.rF);var p=this.env*320;" +
    "if(!this.open&&p>this.ncThr)this.open=true;else if(this.open&&p<this.ncThr*0.7)this.open=false;" +
    "var t=(!this.ncOn)?1:(this.open?1:0.04);var rt=t>this.gain?this.gO:this.gC;this.gain+=(t-this.gain)*rt;" +
    "for(var c=0;c<outp.length;c++){var ic=inp[c]||inCh;outp[c][i]=ic[i]*this.gain;}}return true;}}registerProcessor('nc-gate',NCGate);";
  let workletUrl = null;
  try { workletUrl = URL.createObjectURL(new Blob([workletSrc], { type: 'application/javascript' })); } catch (_) {}

  // Install the wrapper on MediaDevices.prototype (NOT as an own property of the
  // instance) and give it a native-looking name + toString, so this doesn't read as a
  // tampered navigator to bot walls — which was tripping reCAPTCHA on ordinary
  // searches. Falls back to a plain instance override if the prototype is locked.
  const gumProto = (window.MediaDevices && MediaDevices.prototype) || Object.getPrototypeOf(md);
  const origGUM = (gumProto && gumProto.getUserMedia) || md.getUserMedia;
  if (typeof origGUM !== 'function') return;
  const wrapped = async function getUserMedia(constraints) {
    const stream = await origGUM.call(this || md, constraints);
    try {
      if (!nc.on || !(nc.thr > 0) || !constraints || !constraints.audio || !workletUrl) return stream;
      const aTracks = stream.getAudioTracks();
      if (!aTracks.length) return stream;
      const AC = window.AudioContext || window.webkitAudioContext;
      const ctx = new AC();
      await ctx.audioWorklet.addModule(workletUrl);
      const src = ctx.createMediaStreamSource(new MediaStream(aTracks));
      const gate = new AudioWorkletNode(ctx, 'nc-gate');
      gate.port.postMessage({ ncOn: true, ncThr: nc.thr });
      const dest = ctx.createMediaStreamDestination();
      src.connect(gate); gate.connect(dest);
      const out = dest.stream;
      stream.getVideoTracks().forEach((t) => out.addTrack(t)); // keep camera untouched
      const holder = { update: (s) => { try { gate.port.postMessage({ ncOn: !!s.on, ncThr: s.thr }); } catch (_) {} } };
      gates.add(holder);
      const cleanup = () => { try { aTracks.forEach((t) => t.stop()); } catch (_) {} try { ctx.close(); } catch (_) {} gates.delete(holder); };
      const outAudio = out.getAudioTracks()[0];
      if (outAudio) { const os = outAudio.stop.bind(outAudio); outAudio.stop = function () { try { os(); } catch (_) {} cleanup(); }; }
      aTracks.forEach((t) => t.addEventListener('ended', cleanup));
      return out;
    } catch (_) {
      return stream; // fail safe: the page always gets a working mic
    }
  };
  // Make the wrapper indistinguishable from the native method.
  try { Object.defineProperty(wrapped, 'toString', { value: () => 'function getUserMedia() { [native code] }', configurable: true, writable: true }); } catch (_) {}
  try {
    Object.defineProperty(gumProto, 'getUserMedia', { value: wrapped, writable: true, enumerable: false, configurable: true });
  } catch (_) {
    try { md.getUserMedia = wrapped; } catch (_) {}
  }
})();
