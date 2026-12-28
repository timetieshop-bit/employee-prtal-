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
// Browser-fidelity normalization (injected into the page's MAIN world)
// The webview now runs with STANDARD contextIsolation (so Salesforce Lightning boots),
// so this isolated-world preload can't touch the page's own window/navigator directly.
// Electron omits window.chrome and can leave navigator.languages empty, which — with
// the Chrome UA we send — reads as an automated client and can trip false "confirm
// you're not a bot" walls (e.g. Google search). We restore just those two, by injecting
// a tiny document-start <script> that runs in the page's own world before its scripts.
// SKIPPED entirely on Salesforce/Aura hosts, which must keep a pristine realm.
// navigator.webdriver stays native-false via --disable-blink-features=AutomationControlled
// (main.js); userAgentData / plugins / WebGL are left native (honest beats a detected lie).
// ============================================================
(() => {
  try {
    const host = (location.hostname || '').toLowerCase();
    // Keep Salesforce Lightning realms completely untouched (this is the host set that
    // only boots in a clean, unmodified JS realm).
    if (/(^|\.)(myentergy\.com|entergy\.com|force\.com|salesforce\.com|salesforce-sites\.com|lightning\.com|forceusercontent\.com|sfdcstatic\.com|site\.com)$/i.test(host)) return;
    const code =
      '(function(){' +
        'try{if(!window.chrome){window.chrome={runtime:{}};}else if(!window.chrome.runtime){window.chrome.runtime={};}}catch(e){}' +
        'try{if(!navigator.languages||!navigator.languages.length){' +
          'Object.defineProperty(Navigator.prototype,"languages",{get:function(){return ["en-US","en"];},configurable:true});' +
        '}}catch(e){}' +
      '})();';
    const s = document.createElement('script');
    s.textContent = code;
    (document.documentElement || document.head || document).appendChild(s);
    s.remove();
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
