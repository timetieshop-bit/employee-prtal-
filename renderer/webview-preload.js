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

// DEBUG BISECTION: on Salesforce-family hosts, skip ALL fidelity/clipboard/autofill
// shims so the page runs in a pristine browser environment. If myentergy renders
// with this on, the breakage is one of our shims (and we narrow it); if it STILL
// fails, the preload is not the cause. The page-error forwarder stays active either
// way so the diagnostics panel keeps working.
function epPristine() {
  try {
    return /(^|\.)(myentergy\.com|entergy\.com|force\.com|salesforce\.com|salesforce-sites\.com|lightning\.com|forceusercontent\.com|sfdcstatic\.com|site\.com)$/.test((location.hostname || '').toLowerCase());
  } catch (_) { return false; }
}
// Surface the bisection state on window so the diagnostics probe can read it
// (the function above is module-scoped and not visible to executeJavaScript).
try { if (epPristine()) Object.defineProperty(window, '__EP_PRISTINE', { value: true, enumerable: false, configurable: true }); } catch (_) {}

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
  if (!epPristine() && !self.crossOriginIsolated && typeof SharedArrayBuffer !== 'undefined') {
    // Hide SAB on non-isolated pages so the fingerprint matches normal Chrome
    // (SAB only exists there when crossOriginIsolated). CRITICAL: only by actually
    // REMOVING the property. We must NEVER replace it with a getter that returns
    // undefined — that leaves ('SharedArrayBuffer' in window) === true while the
    // value is undefined, an impossible state real Chrome never shows. Sites that
    // feature-detect via `in` then use the value as a constructor break on it:
    // Salesforce Aura did exactly this (`new window.SharedArrayBuffer()`), throwing
    // "f is not a function" and rendering a blank page. If the property can't be
    // deleted on this engine, LEAVE IT NATIVE — a working page beats a perfect
    // fingerprint, and a real (callable) constructor keeps those sites working.
    try { delete window.SharedArrayBuffer; } catch (_) {}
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
  if (epPristine()) return; // bisection: pristine env on Salesforce hosts
  try {
    // Strip Node/CommonJS globals that can leak into the page world under
    // contextIsolation:false. UMD bundles (including Salesforce Aura) detect
    // `module`/`require`/`process` and take a CommonJS branch meant for Node, which
    // throws "f is not a function" in a browser and leaves the page blank. These are
    // never real browser globals, so removing them just restores a clean page world.
    // (The preload keeps its own lexical `require`, so this doesn't affect us.)
    ['module', 'exports', 'require', 'process', 'global', 'Buffer', '__dirname', '__filename'].forEach((k) => {
      try { if (k in window) { try { delete window[k]; } catch (_) { try { window[k] = undefined; } catch (__) {} } } } catch (_) {}
    });
    const def = (obj, prop, getter) => {
      try { Object.defineProperty(obj, prop, { get: getter, configurable: true }); } catch (_) {}
    };
    // Install navigator signals on Navigator.prototype ONLY — exactly where real
    // Chrome keeps them. Defining them as OWN properties of the navigator instance
    // (an earlier attempt) is itself a bot tell: real Chrome has no own 'webdriver'
    // on the instance, so an instance copy makes navigator.hasOwnProperty('webdriver')
    // true and flips the intoli "WebDriver" test to "present (failed)". Prototype
    // placement matches a genuine browser and passes.
    const defNav = (prop, getter) => { def(Navigator.prototype, prop, getter); };
    const ua = navigator.userAgent || '';
    const m = ua.match(/Chrome\/(\d+)\.(\d+)\.(\d+)\.(\d+)/);
    const major = (m && m[1]) || (ua.match(/Chrome\/(\d+)/) || [])[1] || '126';
    const fullVer = m ? `${m[1]}.${m[2]}.${m[3]}.${m[4]}` : `${major}.0.0.0`;

    // navigator.webdriver is left to the --disable-blink-features=AutomationControlled
    // switch (main.js), which makes it NATIVE false — no JS getter for a lie-detector
    // (CreepJS / reCAPTCHA) to flag.

    // 2) navigator.userAgentData is intentionally NOT overridden. Electron's NATIVE
    //    userAgentData already reports clean "Chromium" brands (no "Electron"), and
    //    it is identical in the main frame AND in Web/Service Workers. A JS override
    //    runs ONLY in the main frame, so forcing an "Edge" brand here made the main
    //    thread say "Microsoft Edge" while workers still said "Chromium" — a
    //    main-vs-worker contradiction that reCAPTCHA flags. Leaving it native keeps
    //    every context consistent (which is the whole point).

    // navigator.languages present
    if (!navigator.languages || !navigator.languages.length) defNav('languages', () => ['en-US', 'en']);

    // window.chrome: Electron omits it; add ONLY the minimal `runtime` object a
    // normal Chrome page exposes. We no longer fabricate csi / loadTimes / app —
    // those hand-written functions are non-native and get flagged as lies.
    try {
      if (!window.chrome) window.chrome = { runtime: {} };
      else if (!window.chrome.runtime) window.chrome.runtime = {};
      // Salesforce Experience (Aura) calls the legacy window.chrome.loadTimes() /
      // csi() timing APIs that real Chrome still exposes. Our minimal stub omitted
      // them, so Aura's bootstrap hit "f is not a function" and the page stayed
      // blank. Provide them (and chrome.app) on Salesforce hosts, matching real
      // Chrome. Scoped to these hosts so other sites keep the lean fingerprint.
      const _h = (location.hostname || '').toLowerCase();
      if (/(^|\.)(myentergy\.com|entergy\.com|force\.com|salesforce\.com|salesforce-sites\.com|lightning\.com|forceusercontent\.com|sfdcstatic\.com|site\.com)$/.test(_h)) {
        if (typeof window.chrome.loadTimes !== 'function') window.chrome.loadTimes = function () { return {}; };
        if (typeof window.chrome.csi !== 'function') window.chrome.csi = function () { return { onloadT: Date.now(), startE: Date.now(), pageT: 0, tran: 15 }; };
        if (!window.chrome.app) window.chrome.app = { isInstalled: false, InstallState: { DISABLED: 'disabled', INSTALLED: 'installed', NOT_INSTALLED: 'not_installed' }, RunningState: { CANNOT_RUN: 'cannot_run', READY_TO_RUN: 'ready_to_run', RUNNING: 'running' }, getDetails: function () { return null; }, getIsInstalled: function () { return false; }, runningState: function () { return 'cannot_run'; } };
      }
    } catch (_) {}

    // plugins / mimeTypes / permissions / WebGL / userAgentData are all left NATIVE.
    // Electron already exposes a real PDF-viewer PluginArray, a genuine ANGLE/Intel
    // WebGL string (these machines have a real GPU), native permissions.query and
    // clean "Chromium" userAgentData. The previous JS overrides replaced each with a
    // non-native getter/function or a plain Array, which a lie-detector (CreepJS /
    // reCAPTCHA) catches and PENALISES — e.g. CreepJS reported the fake plugins as
    // "blocked". Honest native values score better than detected lies, and Allstate
    // is held by the proxy now, not by these shims.

  } catch (_) {}
})();

// --- DEBUG: forward page JS errors / rejections / resource failures to the
//     on-screen diagnostics panel so we can see why a page renders blank. ---
(() => {
  let ipc = null;
  try { ipc = require('electron').ipcRenderer; } catch (_) { ipc = null; }
  if (!ipc) return;
  const send = (kind, msg, extra) => { try { ipc.send('wv:pageerror', { kind, msg: String(msg == null ? '' : msg), extra: String(extra || '') }); } catch (_) {} };
  window.addEventListener('error', (e) => {
    const tgt = e && e.target;
    if (tgt && tgt !== window && tgt.tagName) {
      send('RES-FAIL', (tgt.tagName || '') + ' ' + (tgt.src || tgt.href || '')); // img/script/link failed to load
    } else {
      const stk = e && e.error && e.error.stack ? e.error.stack.split('\n').slice(0, 3).join(' | ') : '';
      send('PAGE-ERR', (e && e.message) || 'error', (e && e.filename ? e.filename.split('/').pop() + ':' + e.lineno : '') + (stk ? '  ' + stk : ''));
    }
  }, true);
  window.addEventListener('unhandledrejection', (e) => {
    const r = e && e.reason;
    send('PROMISE-REJECT', (r && (r.message || r)) || 'unhandledrejection', r && r.stack ? r.stack.split('\n').slice(0, 3).join(' | ') : '');
  });
})();

(() => {
  let ipc = null;
  try { ipc = require('electron').ipcRenderer; } catch (_) { ipc = null; }
  if (epPristine()) return; // bisection: pristine env on Salesforce hosts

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
