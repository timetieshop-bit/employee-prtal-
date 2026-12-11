// webview-preload.js
// Runs inside every page in the embedded <webview>, before the page's own
// scripts. Implements an INTERNAL clipboard: copy/cut/paste work inside the
// portal, but go through an in-app buffer instead of the OS clipboard — so
// nothing can be copied from the portal to another app, or pasted in from one.
// Drag-and-drop, the right-click menu, DevTools and screenshots stay blocked.

// A marker so a web page can tell it is running inside the Employee Portal and
// adapt (e.g. open a URL as an in-app tab via window.open(httpsUrl) instead of
// the blank-first popup trick, which the portal turns into a separate window).
// Non-enumerable so a page can still check them by name, but they don't show up when
// a bot-detector enumerates window's own properties looking for anomalies.
try {
  Object.defineProperty(window, '__EP_APP', { value: true, enumerable: false, configurable: true });
  Object.defineProperty(window, '__EMPLOYEE_PORTAL', { value: true, enumerable: false, configurable: true });
} catch (_) { try { window.__EP_APP = true; window.__EMPLOYEE_PORTAL = true; } catch (__) {} }

// ============================================================
// SharedArrayBuffer sanity (THE big one that blocked Allstate).
// The app force-enables SAB app-wide via the 'SharedArrayBuffer' feature switch (its
// softphone audio needs it) — but that also exposes window.SharedArrayBuffer inside
// these embedded websites even though they are NOT cross-origin isolated. In a real
// Chrome/Edge, SharedArrayBuffer ONLY exists when self.crossOriginIsolated === true;
// SAB present + crossOriginIsolated false is an impossible combo and a hard bot
// signal (exactly what the standalone test browser, which lacks this switch, never
// shows). So on a non-isolated page we remove SharedArrayBuffer, making the site see
// precisely what normal Chrome exposes. Runs FIRST, before any page/sensor script.
// The app's own renderer (phones) is unaffected — this preload only runs in webviews.
try {
  if (!self.crossOriginIsolated && typeof SharedArrayBuffer !== 'undefined') {
    let gone = false;
    try { gone = delete window.SharedArrayBuffer; } catch (_) {}
    if (!gone || typeof window.SharedArrayBuffer !== 'undefined') {
      try { Object.defineProperty(window, 'SharedArrayBuffer', { get: () => undefined, configurable: true }); } catch (_) {}
    }
  }
} catch (_) {}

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
  try {
    const def = (obj, prop, getter) => {
      try { Object.defineProperty(obj, prop, { get: getter, configurable: true }); } catch (_) {}
    };
    // Install a navigator signal on the INSTANCE (an own accessor that shadows the
    // native prototype getter — this ALWAYS succeeds, because navigator is an
    // ordinary extensible object) AND, as a bonus, on the prototype. Defining ONLY
    // on Navigator.prototype is unreliable: if that native accessor is ever made
    // non-configurable — a page served from bfcache/disk on relogin, or an anti-bot
    // script that locks the prototype after reading it — the redefine is silently
    // rejected (swallowed below) and the page falls back to the NATIVE value
    // (navigator.webdriver === true, Electron userAgentData brands, etc.). The
    // instance accessor never has that problem. This is the single difference from
    // the standalone proxy-test browser, which defines on the instance and passes
    // every time; the fingerprint dumps showed this app alternating between the
    // spoofed values (prototype redefine succeeded) and raw natives (it was
    // rejected). Defining on the instance makes it deterministic.
    const defNav = (prop, getter) => { def(navigator, prop, getter); def(Navigator.prototype, prop, getter); };
    const ua = navigator.userAgent || '';
    const m = ua.match(/Chrome\/(\d+)\.(\d+)\.(\d+)\.(\d+)/);
    const major = (m && m[1]) || (ua.match(/Chrome\/(\d+)/) || [])[1] || '126';
    const fullVer = m ? `${m[1]}.${m[2]}.${m[3]}.${m[4]}` : `${major}.0.0.0`;

    // 1) navigator.webdriver = false (belt-and-suspenders with the Chromium switch)
    defNav('webdriver', () => false);

    // 2) navigator.userAgentData aligned to Microsoft Edge on Windows (no "Electron")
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
        mobile: false, model: '', platform: 'Windows', platformVersion: '15.0.0',
        uaFullVersion: fullVer, wow64: false,
      }),
      toJSON: () => ({ brands, mobile: false, platform: 'Windows' }),
    };
    defNav('userAgentData', () => uaData);

    // navigator.languages present
    if (!navigator.languages || !navigator.languages.length) defNav('languages', () => ['en-US', 'en']);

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
      defNav('plugins', () => pArr);
      const mArr = mimes.slice();
      mArr.item = (i) => mArr[i] || null; mArr.namedItem = (n) => mimes.find((mm) => mm.type === n) || null;
      defNav('mimeTypes', () => mArr);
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

    // Re-assert the two highest-signal flags (webdriver, userAgentData) on the
    // instance a few times, very early, so they survive a page that deletes our
    // own property or restores the native prototype accessor before fingerprinting.
    // Cheap, idempotent, and only touches the navigator instance.
    const reassert = () => {
      try { def(navigator, 'webdriver', () => false); } catch (_) {}
      try { def(navigator, 'userAgentData', () => uaData); } catch (_) {}
    };
    try { Promise.resolve().then(reassert); } catch (_) {}
    try { requestAnimationFrame(reassert); } catch (_) {}
    try { setTimeout(reassert, 0); } catch (_) {}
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
// Noise cancellation is DELIBERATELY NOT wired into websites. It applies only to the
// three softphones (inbound, Phone 1, Phone 2), which run through their own audio
// pipeline (InboundAudio / NativeAudio), not this webview. Earlier this preload
// overrode navigator.mediaDevices.getUserMedia to inject an NC gate into any site
// that used the mic — but overriding getUserMedia is a tamper signal that bot walls
// (e.g. Allstate's Akamai sensor) can detect, and websites here are text/forms, not
// voice, so there is nothing to clean. getUserMedia is now left 100% native on
// websites, exactly like the standalone test browser that passes cleanly.
// ============================================================
