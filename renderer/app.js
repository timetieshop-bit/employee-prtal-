// Surface any uncaught renderer error to the server log instead of letting it
// silently blank the UI — so a bad value in one user's data is visible and
// fixable rather than a mystery crash.
window.addEventListener('error', function (e) {
  try { if (window.portal && window.portal.acdLog) window.portal.acdLog('renderer error: ' + (e && e.message) + ' @ ' + (e && e.filename) + ':' + (e && e.lineno), 'error'); } catch (_) {}
});
window.addEventListener('unhandledrejection', function (e) {
  try { if (window.portal && window.portal.acdLog) window.portal.acdLog('renderer promise rejection: ' + (e && e.reason && (e.reason.stack || e.reason.message || e.reason)), 'error'); } catch (_) {}
});

// Show the app version everywhere it's displayed — the clearest proof an update
// actually applied (the number changes after an update).
(() => {
  const v = (window.portal && window.portal.appVersion) ? window.portal.appVersion() : '';
  const label = v ? 'v' + v : '';
  const a = document.getElementById('app-version');
  const b = document.getElementById('app-version-top');
  if (a) a.textContent = label;
  if (b) { b.textContent = label; if (label) b.hidden = false; } // show the build in the top bar
})();

// --- Pre-login update gate ---
// While the app checks/downloads an update on launch, hold the login button and
// show what's happening. If an update installs, the app relaunches on its own.
(() => {
  const box = document.getElementById('update-box');
  const statusEl = document.getElementById('update-status');
  const pctEl = document.getElementById('update-pct');
  const fill = document.getElementById('update-fill');
  const btn = document.getElementById('login-submit');
  const user = document.getElementById('username');
  const pass = document.getElementById('password');
  if (!box || !window.portal || !window.portal.onUpdateStatus) return;
  const MSG = {
    checking: 'Checking for updates…',
    downloading: 'Downloading update…',
    installing: 'Installing update — the app will restart…',
  };
  let watchdog = null;
  const lockForm = (on) => {
    [user, pass].forEach((f) => { if (f) f.disabled = on; });
    if (btn) { btn.disabled = on; btn.textContent = on ? 'Please wait…' : 'Sign in'; }
  };
  const release = () => {
    box.hidden = true;
    if (fill) { fill.classList.remove('indet'); fill.style.width = '0%'; }
    if (pctEl) pctEl.textContent = '';
    lockForm(false);
  };
  const setIndeterminate = () => {
    if (!fill) return;
    fill.classList.add('indet');
    if (pctEl) pctEl.textContent = '';
  };
  window.portal.onUpdateStatus((status) => {
    if (status === 'ready') { if (watchdog) clearTimeout(watchdog); release(); return; }
    box.hidden = false;
    if (statusEl) statusEl.textContent = MSG[status] || '';
    if (btn) btn.textContent = status === 'installing' ? 'Updating…' : 'Please wait…';
    lockForm(true);
    // Checking / installing have no percentage — show an indeterminate sweep.
    if (status !== 'downloading') setIndeterminate();
    // Don't let a stalled check, slow download, or FAILED install trap the user
    // on the login screen. A normal install restarts the app well within these
    // windows; if it doesn't (e.g. the installer was blocked/quarantined by
    // Defender), we release the gate so they can sign in with the current build.
    if (watchdog) clearTimeout(watchdog);
    watchdog = setTimeout(release, status === 'installing' ? 25000 : 20000);
  });
  if (window.portal.onUpdateProgress) {
    window.portal.onUpdateProgress((pct) => {
      box.hidden = false;
      lockForm(true);
      const v = Math.round(pct);
      if (statusEl) statusEl.textContent = MSG.downloading;
      if (fill) { fill.classList.remove('indet'); fill.style.width = v + '%'; }
      if (pctEl) pctEl.textContent = v + '%';
      // Active download — keep extending the watchdog so it won't fire mid-download.
      if (watchdog) clearTimeout(watchdog);
      watchdog = setTimeout(release, 30000);
    });
  }
})();

// --- New-message sound + desktop notification ---
let audioCtx = null;
let lastUnreadTotal = null;
// Browsers suspend audio until the user interacts with the page, which made the
// ping fire only "sometimes". Create + resume the context on the first gesture so
// it's always ready, and re-request notification permission up front.
function unlockAudio() {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
  } catch (_) {}
}
['pointerdown', 'keydown', 'click'].forEach((ev) =>
  window.addEventListener(ev, unlockAudio, { once: false, passive: true }));
try {
  if (window.Notification && Notification.permission === 'default') Notification.requestPermission();
} catch (_) {}

function playPing() {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    const o = audioCtx.createOscillator(), g = audioCtx.createGain();
    o.connect(g); g.connect(audioCtx.destination);
    o.type = 'triangle';
    o.frequency.setValueAtTime(880, audioCtx.currentTime);
    o.frequency.setValueAtTime(1245, audioCtx.currentTime + 0.11);
    o.frequency.setValueAtTime(880, audioCtx.currentTime + 0.22);
    g.gain.setValueAtTime(0.0001, audioCtx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.6, audioCtx.currentTime + 0.01); // louder
    g.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + 0.42);
    o.start(); o.stop(audioCtx.currentTime + 0.43);
  } catch (_) {}
}
function notifyIncoming(title, body) {
  playPing();
  try {
    const away = document.getElementById('chat-panel').hidden || !document.hasFocus();
    if (away && window.Notification && Notification.permission === 'granted') {
      new Notification(title, { body: body ? String(body).slice(0, 120) : '', silent: true });
    }
  } catch (_) {}
}
// In-app long card notification for new messages — reliable regardless of OS
// notification quirks. Plays a ping, slides a card in at the top, auto-hides.
let msgToastTimer = null;
function showMsgToast(title, body, onClick) {
  playPing();
  const el = document.getElementById('msg-toast');
  if (!el) { notifyIncoming(title, body); return; }
  const t = document.getElementById('msg-toast-title');
  const b = document.getElementById('msg-toast-body');
  if (t) t.textContent = title;
  if (b) b.textContent = body ? String(body).slice(0, 140) : '';
  el.hidden = false;
  requestAnimationFrame(() => el.classList.add('show'));
  el.onclick = () => { hideMsgToast(); if (onClick) try { onClick(); } catch (_) {} };
  if (msgToastTimer) clearTimeout(msgToastTimer);
  msgToastTimer = setTimeout(hideMsgToast, 7000);
  // Best-effort OS notification too (works when the window is in the background).
  try {
    const away = document.getElementById('chat-panel').hidden || !document.hasFocus();
    if (away && window.Notification && Notification.permission === 'granted') {
      new Notification(title, { body: body ? String(body).slice(0, 120) : '', silent: true });
    }
  } catch (_) {}
}
function hideMsgToast() {
  const el = document.getElementById('msg-toast');
  if (!el) return;
  el.classList.remove('show');
  setTimeout(() => { el.hidden = true; }, 460); // match the slide-up transition
}

// In-app confirm dialog. Used instead of the native window.confirm(), which in this
// kiosk window blurs the app and leaves inputs (chat box, exit password) unable to
// receive typing. Returns a Promise<boolean>. Esc = cancel, Enter = confirm.
function appConfirm(message, opts) {
  opts = opts || {};
  const title = opts.title || 'Please confirm';
  const okLabel = opts.ok || 'OK';
  const cancelLabel = opts.cancel || 'Cancel';
  return new Promise((resolve) => {
    const modal = document.createElement('div');
    modal.className = 'modal app-confirm';
    modal.innerHTML =
      '<div class="exit-card">' +
        '<h2>' + escapeHtml(title) + '</h2>' +
        '<p class="muted">' + escapeHtml(message) + '</p>' +
        '<div class="exit-actions">' +
          '<button type="button" class="secondary-btn ac-cancel">' + escapeHtml(cancelLabel) + '</button>' +
          '<button type="button" class="ac-ok">' + escapeHtml(okLabel) + '</button>' +
        '</div>' +
      '</div>';
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); done(false); }
      else if (e.key === 'Enter') { e.preventDefault(); done(true); }
    };
    const done = (v) => {
      document.removeEventListener('keydown', onKey, true);
      try { modal.remove(); } catch (_) {}
      resolve(v);
    };
    modal.querySelector('.ac-cancel').addEventListener('click', () => done(false));
    modal.querySelector('.ac-ok').addEventListener('click', () => done(true));
    modal.addEventListener('mousedown', (e) => { if (e.target === modal) done(false); });
    document.addEventListener('keydown', onKey, true);
    document.body.appendChild(modal);
    const okBtn = modal.querySelector('.ac-ok');
    if (okBtn) setTimeout(() => { try { okBtn.focus(); } catch (_) {} }, 0);
  });
}

// Friendly one-line preview of a message for toasts/notifications. A voice note's
// stored body is JSON metadata ({"d":5,"m":"audio/webm"}); never show that raw.
function msgPreviewText(dl) {
  if (!dl) return '';
  const b = String(dl.body || '');
  if (dl.kind === 'voice' || /"m"\s*:\s*"audio\//i.test(b) || /^\s*audio\/[a-z0-9.+-]+\s*$/i.test(b)) {
    return '🎤 Voice message';
  }
  return b;
}
// Escape HTML, then highlight #tags and @mentions.
function renderBody(text) {
  return escapeHtml(text).replace(/(^|\s)([#@][\w-]+)/g,
    (m, pre, tag) => `${pre}<span class="chat-tag ${tag[0] === '#' ? 'hash' : 'at'}">${tag}</span>`);
}

// --- View elements ---
const loginView = document.getElementById('login-view');
const portalView = document.getElementById('portal-view');
const loginForm = document.getElementById('login-form');
const loginError = document.getElementById('login-error');

// Admin "Quick out": the main process force-logged us out. Reload back to the login
// screen (cleanest reset of all portal state) and show why on the login screen.
try {
  if (window.portal && window.portal.onForceLogout) {
    window.portal.onForceLogout(() => {
      try { sessionStorage.setItem('ep_forced_out', '1'); } catch (_) {}
      try { location.reload(); } catch (_) {}
    });
  }
  if (sessionStorage.getItem('ep_forced_out') === '1') {
    sessionStorage.removeItem('ep_forced_out');
    if (loginError) {
      loginError.textContent = 'You were signed out by an administrator.';
      loginError.hidden = false;
    }
  }
} catch (_) {}

// ---------- Inactivity warning (full-screen) ----------
(() => {
  const overlay = document.getElementById('inactivity-overlay');
  if (!overlay || !window.portal || !window.portal.onInactivityWarn) return;
  const ring = document.getElementById('inact-ring-fg');
  const countEl = document.getElementById('inact-count');
  const titleEl = document.getElementById('inact-title');
  const subEl = document.getElementById('inact-sub');
  const footEl = document.getElementById('inact-foot');
  const btn = document.getElementById('inact-btn');
  const R = 52, CIRC = 2 * Math.PI * R;
  const TOTAL = 15; // seconds to confirm
  if (ring) { ring.style.strokeDasharray = String(CIRC); ring.style.strokeDashoffset = '0'; }

  let timer = null, deadline = 0, awayMode = false, startedAt = 0;

  function clear() { if (timer) { clearInterval(timer); timer = null; } }
  function hide() { overlay.hidden = true; overlay.classList.remove('away'); clear(); awayMode = false; }
  function enterAway() {
    awayMode = true; clear();
    overlay.classList.add('away');
    if (titleEl) titleEl.textContent = 'You’ve been marked away';
    if (subEl) subEl.textContent = 'You were away from your desk. Press the button when you’re back to return to work.';
    if (countEl) countEl.textContent = '—';
    if (ring) ring.style.strokeDashoffset = String(CIRC);
    if (footEl) footEl.textContent = 'Your away time is being recorded.';
    if (btn) btn.textContent = 'I’m back';
  }
  function startCountdown() {
    awayMode = false; overlay.classList.remove('away');
    if (titleEl) titleEl.textContent = 'Are you still there?';
    if (subEl) subEl.textContent = 'We haven’t seen any activity for a while. Tap the button to confirm you’re at your desk.';
    if (footEl) footEl.textContent = 'You’ll be marked away if you don’t confirm in time.';
    if (btn) btn.textContent = 'I’m active, just no work right now';
    deadline = Date.now() + TOTAL * 1000;
    const tick = () => {
      const left = Math.max(0, deadline - Date.now());
      if (countEl) countEl.textContent = String(Math.ceil(left / 1000));
      if (ring) ring.style.strokeDashoffset = String(CIRC * (1 - left / (TOTAL * 1000)));
      if (left <= 0) enterAway();
    };
    tick();
    clear();
    timer = setInterval(tick, 100);
  }

  window.portal.onInactivityWarn((d) => {
    startedAt = (d && d.startedAt) || Date.now();
    overlay.hidden = false;
    startCountdown();
  });
  window.portal.onInactivityClear(() => hide());
  if (btn) btn.addEventListener('click', () => {
    try { window.portal.inactivityAck(awayMode, startedAt); } catch (_) {}
    hide();
  });
})();
const whoName = document.getElementById('who-name');
const shiftClock = document.getElementById('shift-clock');

// --- Browser / tabs ---
const views = document.getElementById('views');
const address = document.getElementById('address');
const HOME_URL = 'https://www.google.com';
// Like Chrome: a new/home tab sits on the Google homepage. On it the address bar
// is shown empty (placeholder only) and the bookmarks bar stays visible. Google
// appends ?zx=<ts> and a trailing slash to its homepage, so match by host + root
// path and ignore the query string — otherwise the tab would stop looking "home"
// the instant Google finished loading (which hid the bookmarks bar and revealed
// the URL). This is the single source of truth used everywhere.
function isHomeUrl(u) {
  if (!u || u === 'about:blank') return true;
  try {
    const x = new URL(u);
    return /(^|\.)google\.[a-z.]+$/i.test(x.hostname) && (x.pathname === '/' || x.pathname === '');
  } catch (_) { return false; }
}
function addrFor(u) { return isHomeUrl(u) ? '' : (u || ''); }
let tabs = [];        // { id, view, title, url, loading }
let activeId = null;  // id of the visible tab
let tabSeq = 0;

let shiftTimer = null;
let heartbeatTimer = null;
let pendingLogin = null; // login result held while the consent screen is shown

// ---------- Auth ----------
loginForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  loginError.hidden = true;

  const username = document.getElementById('username').value.trim();
  const password = document.getElementById('password').value;

  const res = await window.portal.login(username, password);
  if (!res.ok) {
    if (res.error === 'network') {
      loginError.textContent = 'Cannot reach the server. Check your connection and try again.';
    } else if (res.error === 'outside_shift') {
      const w = res.shift && res.shift.window ? ` Your shift is ${res.shift.window}.` : '';
      loginError.textContent = `You can only sign in during your shift hours.${w}`;
    } else {
      loginError.textContent = 'Invalid username or password';
    }
    loginError.hidden = false;
    return;
  }

  // First-time users must accept the monitoring notice before the portal opens.
  if (res.needConsent) {
    pendingLogin = res;
    showConsent(res.consentText);
    return;
  }
  enterPortal(res);
});

// ---------- Consent ----------
const consentView = document.getElementById('consent-view');
const consentBody = document.getElementById('consent-body');

function showConsent(text) {
  consentBody.textContent = text || 'This device is monitored while the portal is running.';
  loginView.hidden = true;
  consentView.hidden = false;
}

document.getElementById('consent-agree').addEventListener('click', async () => {
  await window.portal.acceptConsent();
  consentView.hidden = true;
  if (pendingLogin) { enterPortal(pendingLogin); pendingLogin = null; }
});

document.getElementById('consent-decline').addEventListener('click', () => {
  // Declining closes the app.
  window.close();
});

// ---------- Enter the portal ----------
let policy = { blocklist: [], allowlist: [], blockedApps: [] };
let features = {};
let myUserId = null;
let hasExitPassword = false;
let shiftEndMs = 0;

function enterPortal(res) {
  loggedInUser = res.username || '';
  whoName.textContent = res.fullName || res.username;
  if (res.role) myRole = res.role;
  // Reveal the admin-only "Live agents" supervision tool.
  const svBtn = document.getElementById('sv-btn');
  if (svBtn) svBtn.hidden = (myRole !== 'admin');
  // Admin-only Minimize: lets an admin step out to the allowed apps (the app blocker
  // still closes anything not whitelisted on the server). Uses the same exit password.
  const minBtn = document.getElementById('minimize-btn');
  if (minBtn) minBtn.hidden = (myRole !== 'admin');
  policy = res.policy || policy;
  features = res.features || features;
  hasExitPassword = !!res.hasExitPassword;
  if (res.shiftName) document.getElementById('shift-label').textContent = res.shiftName;

  loginView.hidden = true;
  consentView.hidden = true;
  portalView.hidden = false;

  // Only now does the embedded browser start loading — nothing is fetched
  // through the proxy until the employee has signed in. Restore the tabs this
  // user had open last time so they don't have to reopen everything.
  if (!tabs.length) restoreTabs();

  startShiftClock(res);
  startHeartbeat();
  startChat();
  startActivityPoll();
  if (window.cameraMonitor) window.cameraMonitor.apply(features);
  try { if (window.Notification && Notification.permission === 'default') Notification.requestPermission(); } catch (_) {}
}

// ---------- Heartbeat (keeps the employee shown as online) ----------
function startHeartbeat() {
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  window.portal.heartbeat();
  const iv = Math.max(10000, Number(features.heartbeatMs) || 45000);
  heartbeatTimer = setInterval(() => window.portal.heartbeat(), iv);
}

// The main process pushes updated policy + flags after each server poll, so
// site lists and timings change live without a re-login.
window.portal.onPolicyUpdate((data) => {
  if (!data) return;
  if (data.policy) policy = data.policy;
  if (data.features) {
    const prev = features.heartbeatMs;
    features = data.features;
    if (features.heartbeatMs !== prev) startHeartbeat();
    if (window.cameraMonitor) window.cameraMonitor.apply(features);
  }
});

// ---------- Shift countdown (authoritative from the server) ----------
function startShiftClock(res) {
  // Work out how much time is left from the server's own clock, then count
  // down locally. Subtracting two server timestamps cancels any timezone
  // difference, so the remaining time is correct regardless of PC timezone.
  const toMs = (s) => (s ? new Date(String(s).replace(' ', 'T')).getTime() : 0);
  // Prefer the explicit shift end from the server; fall back to start + 8h.
  let endMs;
  if (res.shiftEndsAt) {
    endMs = toMs(res.shiftEndsAt);
  } else {
    endMs = toMs(res.shiftStart) + 8 * 3600 * 1000;
  }
  const remainingAtLogin = endMs - toMs(res.serverNow);
  const localEnd = Date.now() + remainingAtLogin;

  // Remember the shift end and tell the main process (it lets the window close
  // without a password once the shift is over).
  shiftEndMs = localEnd;
  window.portal.setShiftEnd(localEnd);

  // "Late by…" — server-computed, fixed at the FIRST login of the shift-day.
  // Re-logins after stepping out add to "away", not to lateness.
  const lateEl = document.getElementById('shift-late');
  const lateMin = Math.max(0, Number(res.lateMinutes) || 0);
  const awayMin = Math.max(0, Number(res.awayMinutes) || 0);
  const parts = [];
  if (lateMin >= 1) parts.push('⏱ Late ' + fmtMin(lateMin));
  if (awayMin >= 1) parts.push('⇠ Away ' + fmtMin(awayMin));
  if (parts.length) { lateEl.textContent = parts.join('  ·  '); lateEl.hidden = false; }
  else lateEl.hidden = true;

  if (shiftTimer) clearInterval(shiftTimer);
  let endedNotified = false;

  const tick = () => {
    const remaining = localEnd - Date.now();
    if (remaining <= 0) {
      shiftClock.textContent = 'Shift ended';
      shiftClock.classList.add('done');
      if (!endedNotified) {
        endedNotified = true;
        // Warn, but let them finish (per policy).
        showWarn('Your shift has ended. You can finish up and close the portal.');
      }
      clearInterval(shiftTimer);
      return;
    }
    shiftClock.textContent = formatHMS(remaining);
  };

  tick();
  shiftTimer = setInterval(tick, 1000);
}

function formatHMS(ms) {
  const totalSec = Math.floor(ms / 1000);
  const h = String(Math.floor(totalSec / 3600)).padStart(2, '0');
  const m = String(Math.floor((totalSec % 3600) / 60)).padStart(2, '0');
  const s = String(totalSec % 60).padStart(2, '0');
  return `${h}:${m}:${s}`;
}

// Short "2h 15m" / "45m" form for the late indicator.
function fmtHM(ms) {
  const min = Math.floor(ms / 60000);
  const h = Math.floor(min / 60), m = min % 60;
  return h ? `${h}h ${m}m` : `${m}m`;
}
function fmtMin(min) {
  min = Math.max(0, Math.floor(min));
  const h = Math.floor(min / 60), m = min % 60;
  return h ? `${h}h ${m}m` : `${m}m`;
}

// ---------- Open-tab persistence (restore the workspace on next login) ----------
let loggedInUser = '';
function tabsKey() { return 'openTabs:' + loggedInUser; }
// An anti-bot "honeypot" trap URL must never be persisted or restored. When a site
// (e.g. Allstate/Akamai) decides a session looks automated, it redirects the page
// to a dead trap such as https://data.allstate.com/529001/robots.txt?x=<bank>#hashish.
// did-navigate then captures that trap as the tab's URL; if we save it, the NEXT
// login reopens the trap directly and the tab is stuck before it ever loads a real
// page ("works on a fresh compile, broken after relogin"). A robots.txt file is
// never a page a human browses to, so treat any robots.txt navigation as a trap.
function isTrapUrl(u) {
  try {
    const p = new URL(u).pathname.toLowerCase();
    return p === '/robots.txt' || p.endsWith('/robots.txt');
  } catch (_) { return false; }
}
function persistTabs() {
  if (!loggedInUser) return;
  try {
    // Only ordinary web tabs — never the protected (server-assigned sheet) tabs,
    // whose URLs are resolved per-session and must stay hidden — and never a trap.
    const urls = tabs
      .filter((t) => !t.protected && t.url && /^https?:/i.test(t.url) && !isTrapUrl(t.url))
      .map((t) => t.url);
    localStorage.setItem(tabsKey(), JSON.stringify(urls.slice(0, 15)));
  } catch (_) {}
}
function restoreTabs() {
  let urls = [];
  try { urls = JSON.parse(localStorage.getItem(tabsKey()) || '[]') || []; } catch (_) {}
  urls = (Array.isArray(urls) ? urls : [])
    .filter((u) => /^https?:/i.test(u) && !isTrapUrl(u))
    .slice(0, 15);
  if (urls.length) urls.forEach((u, i) => createTab(u, i === 0));
  else createTab(HOME_URL);
}

// ======================= TABS =======================
// The bookmarks bar is shown ONLY on a new/home tab, so staff open bookmarks in a
// fresh tab rather than navigating away from the page they're working on.
// (isHomeUrl is defined once, above — it treats the Google homepage, including
// its ?zx=… query, as "home" so the bar doesn't vanish once Google loads.)
function updateBookmarksBar() {
  const bar = document.getElementById('bookmarks-bar');
  if (!bar) return;
  const t = activeTab();
  bar.hidden = !(t && isHomeUrl(t.url));
}
function activeTab() { return tabs.find((t) => t.id === activeId) || null; }
function activeView() { const t = activeTab(); return t ? t.view : null; }

// Turn address-bar text into a real URL (or a Google search).
function toTarget(value) {
  const v = value.trim();
  if (!v) return null;
  const looksLikeUrl = /^(https?:\/\/)/i.test(v) || /^[\w-]+(\.[\w-]+)+(\/\S*)?$/.test(v);
  return looksLikeUrl
    ? (/^https?:\/\//i.test(v) ? v : `https://${v}`)
    : `https://www.google.com/search?q=${encodeURIComponent(v)}`;
}

function createTab(url = HOME_URL, activate = true, opts = {}) {
  const id = ++tabSeq;
  const view = document.createElement('webview');
  view.setAttribute('partition', 'persist:work'); // shared proxied, locked session
  // Allow pages to open popups/target=_blank; the main process intercepts them
  // (window-open handler) and we turn each into a new in-app tab via nav:external.
  view.setAttribute('allowpopups', '');
  view.className = 'view';
  view.style.display = 'none';
  views.appendChild(view);

  // A "protected" tab holds a server-assigned Google Sheet: the address bar
  // shows the sheet NAME (never the URL), stays read-only, and the bookmark star
  // is hidden, so the processor can use the sheet without seeing its link.
  const tab = {
    id, view, title: opts.displayName || 'New tab', url, loading: true,
    protected: !!opts.protected, displayName: opts.displayName || '',
  };
  tabs.push(tab);

  view.addEventListener('page-title-updated', (e) => {
    // Protected tabs keep the sheet name as their title (don't leak the doc's own title).
    if (!tab.protected) tab.title = e.title || tab.title;
    renderTabs();
  });
  view.addEventListener('page-favicon-updated', (e) => {
    if (e.favicons && e.favicons.length) { tab.favicon = e.favicons[0]; renderTabs(); }
  });
  view.addEventListener('did-start-loading', () => {
    tab.loading = true; renderTabs(); if (tab.id === activeId) setLoadbar();
  });
  view.addEventListener('did-stop-loading', () => {
    tab.loading = false; renderTabs(); if (tab.id === activeId) setLoadbar();
    // Protected sheet tabs are a server-assigned destination — never a violation.
    if (!tab.protected) maybeCaptureViolation(tab); // capture AFTER the page has painted
  });
  view.addEventListener('did-navigate', (e) => {
    // Akamai bot-wall auto-recovery. On the FIRST visit to an Akamai-fronted page
    // (e.g. Allstate quick-pay) the challenge can bounce the frame to a robots.txt
    // "honeypot" URL and freeze the page; a second load passes because the _abck
    // cookie is now warm — which is why a manual refresh fixes it. Detect that
    // bounce and re-load the page the user actually asked for, automatically, so the
    // agent never sees the dead honeypot. Bounded retries prevent any loop, and the
    // address bar is kept on the real URL rather than flashing the honeypot.
    if (isTrapUrl(e.url) && tab._intended && !isTrapUrl(tab._intended) && (tab._trapTries || 0) < 2) {
      tab._trapTries = (tab._trapTries || 0) + 1;
      tab.url = tab._intended;
      if (id === activeId) applyAddrForTab(tab);
      var want = tab._intended;
      setTimeout(function () {
        try { if (tab.view && tabs.indexOf(tab) !== -1) tab.view.src = want; } catch (_) {}
      }, 500);
      return;
    }
    tab.url = e.url;
    if (id === activeId) { applyAddrForTab(tab); refreshStar(); updateBookmarksBar(); reportActiveSite(); }
    if (!tab.protected) checkSiteFor(tab, e.url);
    persistTabs();
  });
  view.addEventListener('did-navigate-in-page', (e) => {
    // Same honeypot guard as did-navigate, in case the bounce arrives as an in-page
    // URL change: keep the address bar on the real page and re-load it.
    if (isTrapUrl(e.url) && tab._intended && !isTrapUrl(tab._intended) && (tab._trapTries || 0) < 2) {
      tab._trapTries = (tab._trapTries || 0) + 1;
      tab.url = tab._intended;
      if (id === activeId) applyAddrForTab(tab);
      var want = tab._intended;
      setTimeout(function () {
        try { if (tab.view && tabs.indexOf(tab) !== -1) tab.view.src = want; } catch (_) {}
      }, 500);
      return;
    }
    tab.url = e.url;
    if (id === activeId) { applyAddrForTab(tab); refreshStar(); updateBookmarksBar(); reportActiveSite(); }
  });
  view.addEventListener('found-in-page', (e) => {
    if (id === activeId && e.result) updateFindCount(e.result);
  });
  // Clipboard isolation is handled by the webview preload (runs before page
  // scripts), so nothing extra is injected here.

  tab._intended = url; tab._trapTries = 0;   // for Akamai honeypot auto-recovery
  view.src = url;
  if (activate) activateTab(id); else renderTabs();
  if (!tab.protected) persistTabs();
  return tab;
}

// Set the address bar for a tab: a protected (sheet) tab shows its name and
// locks the bar; a normal tab shows the URL and unlocks it.
function applyAddrForTab(t) {
  if (t && t.protected) {
    address.value = t.displayName || t.title || 'Sheet';
    address.readOnly = true;
    address.classList.add('protected');
    if (addrBm) addrBm.hidden = true;
  } else {
    // Don't clobber what the user is typing: only sync the address to the tab's URL
    // when they aren't actively editing it. Otherwise a freshly opened tab finishing
    // its load (did-navigate / did-stop-loading) would erase what they just typed.
    if (document.activeElement !== address) {
      address.value = t ? addrFor(t.url) : '';
    }
    address.readOnly = false;
    address.classList.remove('protected');
    if (addrBm) addrBm.hidden = false;
  }
}

// Tell the main process which site is in the foreground, so it can route that
// tab's whole context (its third-party chat/sensor domains too) through the proxy
// when the site is a proxied one, and keep other sites (e.g. Google) direct.
function reportActiveSite() {
  try {
    const t = activeTab();
    let host = '';
    if (t && t.url) { try { host = new URL(t.url).hostname; } catch (_) {} }
    if (window.portal && window.portal.activeSite) window.portal.activeSite(host);
  } catch (_) {}
}

function activateTab(id) {
  activeId = id;
  for (const t of tabs) t.view.style.display = (t.id === id ? 'flex' : 'none');
  const t = activeTab();
  applyAddrForTab(t);
  updateBookmarksBar();
  if (typeof refreshStar === 'function' && !(t && t.protected)) refreshStar();
  hideWarn();
  document.getElementById('blocked-overlay').hidden = true;
  setLoadbar();
  renderTabs();
  reportActiveSite();
}

function setLoadbar() {
  const t = activeTab();
  document.getElementById('loadbar').hidden = !(t && t.loading);
}

function closeTab(id) {
  const idx = tabs.findIndex((t) => t.id === id);
  if (idx === -1) return;
  const [t] = tabs.splice(idx, 1);
  try { t.view.remove(); } catch (_) {}
  persistTabs();
  if (!tabs.length) { createTab(HOME_URL); return; } // always keep at least one
  if (activeId === id) activateTab(tabs[Math.max(0, idx - 1)].id);
  else renderTabs();
}

let tabNewEl = null; // the "+" button; kept as a reference so it survives re-renders
// The app's own icon (an atom on a dark disc), used as the tab icon when a site has no
// favicon or its favicon fails to load. Rendered as an <img> with a data-URI (reliable),
// not inline <svg> via innerHTML (which showed blank).
const FAV_ATOM_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="16" height="16">' +
  '<circle cx="12" cy="12" r="11.3" fill="#1b2430"/>' +
  '<g fill="none" stroke="#9fd0ff" stroke-width="1.1">' +
  '<ellipse cx="12" cy="12" rx="9" ry="3.4"/>' +
  '<ellipse cx="12" cy="12" rx="9" ry="3.4" transform="rotate(60 12 12)"/>' +
  '<ellipse cx="12" cy="12" rx="9" ry="3.4" transform="rotate(120 12 12)"/>' +
  '</g><circle cx="12" cy="12" r="1.9" fill="#d7ecff"/></svg>';
let FAV_DEFAULT_URI = '';
try { FAV_DEFAULT_URI = 'data:image/svg+xml;base64,' + btoa(FAV_ATOM_SVG); } catch (_) {}
const FAV_DEFAULT_IMG = '<img class="tab-fav tab-fav-default" src="' + FAV_DEFAULT_URI + '" />';
// Broken favicon → swap its src to our default (clear onerror first to avoid a loop).
window.__favFallback = function (img) {
  try { img.onerror = null; img.classList.add('tab-fav-default'); img.src = FAV_DEFAULT_URI; } catch (_) {}
};

function renderTabs() {
  const strip = document.getElementById('tabs');
  if (!tabNewEl) tabNewEl = document.getElementById('tab-new');
  strip.innerHTML = '';
  for (const t of tabs) {
    const el = document.createElement('div');
    el.className = 'tab' + (t.id === activeId ? ' active' : '');
    const title = (t.title || 'New tab').trim() || 'New tab';
    el.innerHTML =
      `${t.loading
        ? '<span class="tab-dot loading"></span>'
        : (t.favicon
          ? `<img class="tab-fav" src="${escapeHtml(t.favicon)}" onerror="window.__favFallback(this)" />`
          : FAV_DEFAULT_IMG)}
       <span class="tab-title">${escapeHtml(title)}</span>
       <span class="tab-close" title="Close tab">×</span>`;
    el.title = title;
    el.addEventListener('click', (e) => {
      if (e.target.classList.contains('tab-close')) { e.stopPropagation(); closeTab(t.id); }
      else activateTab(t.id);
    });
    strip.appendChild(el);
  }
  // Keep "+" as the last child, directly after the last tab — consistent placement.
  if (tabNewEl) strip.appendChild(tabNewEl);
}

// ---------- Address bar + nav buttons (act on the active tab) ----------
function navigate(input) {
  const t0 = activeTab();
  if (t0 && t0.protected) return; // address bar is locked on sheet tabs
  const target = toTarget(input);
  if (!target) return;
  const t = activeTab();
  if (t) {
    // Instant feedback: don't wait for did-start-loading (which can lag).
    t.loading = true;
    renderTabs();
    setLoadbar();
    t._intended = target; t._trapTries = 0;   // for Akamai honeypot auto-recovery
    t.view.src = target;
  } else {
    createTab(target);
  }
}

address.addEventListener('keydown', (e) => { if (e.key === 'Enter') navigate(address.value); });

// ---------- Server-assigned Google Sheets (processors) ----------
let mySheets = [];
const sheetsBtn = document.getElementById('btn-sheets');
const sheetsMenu = document.getElementById('sheets-menu');

function renderSheets() {
  if (sheetsBtn) sheetsBtn.hidden = !(mySheets && mySheets.length);
  if (!sheetsMenu) return;
  sheetsMenu.innerHTML = '';
  for (const s of mySheets) {
    const item = document.createElement('button');
    item.className = 'sheets-item';
    item.textContent = s.name;
    item.title = s.name;
    item.addEventListener('click', () => { sheetsMenu.hidden = true; openSheet(s); });
    sheetsMenu.appendChild(item);
  }
}

if (sheetsBtn) sheetsBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  if (!sheetsMenu) return;
  if (sheetsMenu.hidden) {
    const r = sheetsBtn.getBoundingClientRect();
    sheetsMenu.style.top = Math.round(r.bottom + 4) + 'px';
    sheetsMenu.style.left = Math.round(r.left) + 'px';
    sheetsMenu.hidden = false;
  } else {
    sheetsMenu.hidden = true;
  }
});
// Close the menu when clicking elsewhere.
document.addEventListener('click', (e) => {
  if (sheetsMenu && !sheetsMenu.hidden && e.target !== sheetsBtn && !sheetsMenu.contains(e.target)) {
    sheetsMenu.hidden = true;
  }
});

// Open one assigned sheet in a protected tab. The real URL is resolved by the
// main process just-in-time and loaded straight into the webview; the address
// bar only ever shows the sheet's name.
async function openSheet(s) {
  if (!s || !s.id) return;
  // If it's already open in a protected tab, just focus it.
  const existing = tabs.find((t) => t.protected && t.sheetId === s.id);
  if (existing) { activateTab(existing.id); return; }
  let res = null;
  try { res = await portal.sheetUrl(s.id); } catch (_) {}
  if (!res || !res.ok || !res.url) {
    alert('Could not open "' + s.name + '". Please try again.');
    return;
  }
  const tab = createTab(res.url, true, { protected: true, displayName: s.name });
  tab.sheetId = s.id;
}

if (window.portal && portal.onSheetsList) portal.onSheetsList((list) => { mySheets = list || []; renderSheets(); });
try { mySheets = (window.portal && portal.sheetsList && portal.sheetsList()) || []; } catch (_) { mySheets = []; }
renderSheets();

// ---- Bookmarks ----
const SEED_BOOKMARKS = [];
// One-time cleanup: strip the two legacy default bookmarks that used to be seeded,
// so they disappear for installs that already have them saved in localStorage.
const LEGACY_BOOKMARK_HOSTS = ['paypeico.com', 'btsdialer.com'];
function loadBookmarks() {
  let list = null;
  try {
    const raw = localStorage.getItem('bookmarks');
    if (raw) list = JSON.parse(raw);
  } catch (_) {}
  if (!Array.isArray(list)) {
    try { localStorage.setItem('bookmarks', JSON.stringify(SEED_BOOKMARKS)); } catch (_) {}
    return SEED_BOOKMARKS.slice();
  }
  if (!localStorage.getItem('bm_legacy_cleaned')) {
    const cleaned = list.filter((b) => !LEGACY_BOOKMARK_HOSTS.some((h) => String(b && b.url || '').includes(h)));
    try { localStorage.setItem('bm_legacy_cleaned', '1'); } catch (_) {}
    if (cleaned.length !== list.length) { try { localStorage.setItem('bookmarks', JSON.stringify(cleaned)); } catch (_) {} }
    list = cleaned;
  }
  return list;
}
function saveBookmarks(list) { try { localStorage.setItem('bookmarks', JSON.stringify(list)); } catch (_) {} }
let bmMenuEl = null;
function closeBmMenu() { if (bmMenuEl) { bmMenuEl.remove(); bmMenuEl = null; } }
document.addEventListener('click', closeBmMenu);
function openBmMenu(anchor, index) {
  closeBmMenu();
  const menu = document.createElement('div');
  menu.className = 'bm-menu';
  menu.innerHTML = '<button class="bm-menu-item" data-a="rename">✏️ Rename</button>' +
    '<button class="bm-menu-item del" data-a="remove">🗑 Remove</button>';
  document.body.appendChild(menu);
  const r = anchor.getBoundingClientRect();
  menu.style.top = Math.round(r.bottom + 4) + 'px';
  menu.style.left = Math.round(r.left) + 'px';
  menu.addEventListener('click', (e) => e.stopPropagation());
  menu.querySelector('[data-a="remove"]').addEventListener('click', () => {
    const cur = loadBookmarks(); cur.splice(index, 1); saveBookmarks(cur); closeBmMenu(); renderBookmarks(); refreshStar();
  });
  menu.querySelector('[data-a="rename"]').addEventListener('click', () => { closeBmMenu(); startRename(index); });
  bmMenuEl = menu;
}
function startRename(index) {
  const wrap = document.getElementById('bm-list');
  const chip = wrap && wrap.children[index];
  if (!chip) return;
  const b = loadBookmarks()[index];
  if (!b) return;
  chip.classList.add('editing');
  chip.innerHTML = '';
  const input = document.createElement('input');
  input.className = 'bm-rename';
  input.value = b.name;
  input.maxLength = 40;
  chip.appendChild(input);
  input.focus(); input.select();
  let done = false;
  const commit = (save) => {
    if (done) return; done = true;
    if (save) { const v = input.value.trim(); if (v) { const cur = loadBookmarks(); if (cur[index]) { cur[index].name = v; saveBookmarks(cur); } } }
    renderBookmarks();
  };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') commit(true); else if (e.key === 'Escape') commit(false); });
  input.addEventListener('blur', () => commit(true));
}
function renderBookmarks() {
  const list = loadBookmarks();
  const wrap = document.getElementById('bm-list');
  if (!wrap) return;
  wrap.innerHTML = '';
  list.forEach((b, i) => {
    const letter = ((b.name || '?').trim()[0] || '?').toUpperCase();
    const el = document.createElement('span');
    el.className = 'bm-chip';
    el.innerHTML = `<button class="bm-open" title="${escapeHtml(b.url)}"><span class="bm-fav">${escapeHtml(letter)}</span><span class="bm-nm">${escapeHtml(b.name)}</span></button>` +
      `<button class="bm-kebab" title="Options" aria-label="Bookmark options">⋮</button>`;
    el.querySelector('.bm-open').addEventListener('click', () => navigate(b.url));
    el.querySelector('.bm-kebab').addEventListener('click', (e) => { e.stopPropagation(); openBmMenu(el, i); });
    wrap.appendChild(el);
  });
}
// The exact URL currently loaded in the active tab (the real deep link, not just
// the domain). Falls back to the tab record or the address field.
function currentPageUrl() {
  const v = activeView();
  try { if (v && typeof v.getURL === 'function') { const u = v.getURL(); if (u && !/^about:/.test(u)) return u; } } catch (_) {}
  const t = activeTab();
  if (t && t.url && !/^about:/.test(t.url)) return t.url;
  return address.value || '';
}
function bookmarkName(url) {
  const t = activeTab();
  if (t && t.title && t.title !== url && !/^https?:\/\//.test(t.title)) return t.title.slice(0, 28);
  try {
    const u = new URL(url);
    const path = (u.pathname + u.search).replace(/\/$/, '');
    const host = u.hostname.replace(/^www\./, '');
    return (path && path !== '' ? host + path : host).slice(0, 28);
  } catch (_) { return url.slice(0, 28); }
}
const addrBm = document.getElementById('addr-bm');
function refreshStar() {
  if (!addrBm) return;
  const url = currentPageUrl();
  const saved = loadBookmarks().some((b) => b.url === url);
  addrBm.classList.toggle('saved', saved);
  addrBm.title = saved ? 'Remove bookmark' : 'Bookmark this page';
}
if (addrBm) addrBm.addEventListener('click', () => {
  const url = currentPageUrl();
  if (!url || /^about:/.test(url)) return;
  const list = loadBookmarks();
  const i = list.findIndex((b) => b.url === url);
  if (i >= 0) list.splice(i, 1);                               // toggle off
  else list.push({ name: bookmarkName(url), url });            // bookmark the full link
  saveBookmarks(list); renderBookmarks(); refreshStar();
});
renderBookmarks();
refreshStar();


// ---- Unified live captions (Deepgram): in-app browser audio AND phone calls ----
(function () {
  const btn = document.getElementById('bcc-btn');
  const bar = document.getElementById('bcc-bar');
  const pill = document.getElementById('bcc-pill');
  const elStatus = document.getElementById('bcc-status');
  const elFinal = document.getElementById('bcc-final');
  const elPartial = document.getElementById('bcc-partial');
  const elTitle = bar ? bar.querySelector('.bcc-title') : null;
  const head = bar ? bar.querySelector('.bcc-head') : null;
  if (!btn || !bar || !window.BrowserCaptions) return;

  btn.hidden = false; // always offered; reports if unconfigured

  // One smart toggle. When ON: caption the phone call if a call is active,
  // otherwise caption the in-app browser. Source switches automatically as calls
  // start and end. phone.js registers an audio tap and signals call state.
  let enabled = false;       // user intent (the top-bar button)
  let callActive = false;    // a phone call is in progress
  let callRate = 16000;      // PCM sample rate of the call audio
  let phone = null;          // { startTap, stopTap } from phone.js
  let dgStream = null;       // Deepgram stream for the phone source
  let curSource = 'none';    // 'none' | 'browser' | 'phone'
  let collapsed = false, finalText = '', idleTimer = null;
  const IDLE_MS = 60000;

  function setStatus(s) { if (elStatus) elStatus.textContent = s; }
  function setTitle(t) { if (elTitle) elTitle.textContent = t; }
  function showBar() { collapsed = false; bar.hidden = false; if (pill) pill.hidden = true; }
  function hideAll() { if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; } bar.hidden = true; if (pill) pill.hidden = true; }
  function resetText() { finalText = ''; if (elFinal) elFinal.textContent = ''; if (elPartial) elPartial.textContent = ''; }
  function expand() { if (!enabled) return; collapsed = false; bar.hidden = false; if (pill) pill.hidden = true; }
  function collapse() { if (!enabled) return; collapsed = true; bar.hidden = true; if (pill) { pill.hidden = false; pill.classList.remove('speaking'); } }
  function armIdle() { if (idleTimer) clearTimeout(idleTimer); idleTimer = setTimeout(() => { if (enabled) collapse(); }, IDLE_MS); }

  function onText(text, isFinal) {
    if (collapsed) expand();
    armIdle();
    if (isFinal) {
      finalText = (finalText + ' ' + text).trim();
      if (finalText.length > 220) finalText = finalText.slice(-220);
      if (elFinal) elFinal.textContent = finalText;
      if (elPartial) elPartial.textContent = '';
    } else if (elPartial) {
      elPartial.textContent = (finalText ? ' ' : '') + text;
    }
  }

  async function startBrowserSrc() {
    if (curSource === 'browser') return;
    stopPhoneSrc();
    resetText(); setTitle('Live captions'); showBar(); armIdle();
    curSource = 'browser';
    const ok = await window.BrowserCaptions.start(onText, setStatus);
    if (!ok && curSource === 'browser') { curSource = 'none'; enabled = false; paintBtn(); hideAll(); }
  }
  function stopBrowserSrc() {
    if (curSource !== 'browser') return;
    try { window.BrowserCaptions.stop(); } catch (_) {}
    curSource = 'none';
  }
  // Concurrent calls (e.g. an inbound call live while the agent dials an outbound
  // consultation). Each live call registers its own audio tap; the NEWEST call
  // owns the captions. Previously a second call couldn't re-point the tap (this
  // function early-returned) so outbound captions never showed, and ending either
  // call killed captions for the other.
  let liveCalls = [];                 // [{ rate, tap:{start,stop} }]
  function topCall() { return liveCalls.length ? liveCalls[liveCalls.length - 1] : null; }
  function startPhoneSrc() {
    const top = topCall();
    stopBrowserSrc();
    // Only the focused (newest) call should feed the stream — stop the others' taps.
    liveCalls.forEach((e) => { if (e !== top && e.tap && e.tap.stop) { try { e.tap.stop(); } catch (_) {} } });
    resetText(); setTitle('Call captions'); showBar(); armIdle(); setStatus('Listening…');
    if (dgStream) { try { dgStream.close(); } catch (_) {} dgStream = null; }
    try { dgStream = window.BrowserCaptions.openStream((top && top.rate) || callRate || 16000, onText, setStatus); } catch (_) { dgStream = null; }
    curSource = 'phone';
    if (top && top.tap && top.tap.start) { try { top.tap.start(); } catch (_) {} }
    else if (phone && phone.startTap) { try { phone.startTap(); } catch (_) {} } // legacy fallback
  }
  function stopPhoneSrc() {
    liveCalls.forEach((e) => { if (e.tap && e.tap.stop) { try { e.tap.stop(); } catch (_) {} } });
    if (phone && phone.stopTap) { try { phone.stopTap(); } catch (_) {} }
    if (dgStream) { try { dgStream.close(); } catch (_) {} dgStream = null; }
    if (curSource === 'phone') curSource = 'none';
  }

  function refresh() {
    if (!enabled) { stopBrowserSrc(); stopPhoneSrc(); hideAll(); return; }
    if (callActive) startPhoneSrc();
    else startBrowserSrc();
  }
  function paintBtn() {
    btn.classList.toggle('on', enabled);
    btn.setAttribute('aria-pressed', enabled ? 'true' : 'false');
    if (pill) { const t = document.getElementById('bcc-pill-tx'); if (t) t.textContent = 'Captions'; }
  }
  function toggle() { enabled = !enabled; paintBtn(); refresh(); }

  // Exposed to phone.js
  window.TopCaptions = {
    registerPhone: (o) => { phone = o; },
    // tap (optional) = { start, stop } for THIS call's audio. The newest call wins.
    callStarted: (rate, tap) => {
      callRate = rate || 16000;
      liveCalls.push({ rate: callRate, tap: tap || null });
      callActive = true;
      if (enabled) refresh();
    },
    callEnded: (tap) => {
      if (tap) { const i = liveCalls.findIndex((e) => e.tap === tap); if (i >= 0) liveCalls.splice(i, 1); else liveCalls.pop(); }
      else liveCalls.pop();
      callActive = liveCalls.length > 0;
      if (enabled) refresh(); else { stopPhoneSrc(); hideAll(); }
    },
    pushExternal: (i16) => { if (dgStream) { try { dgStream.push(i16); } catch (_) {} } },
    isEnabled: () => enabled,
  };

  btn.addEventListener('click', toggle);
  const closeBtn = document.getElementById('bcc-close');
  if (closeBtn) closeBtn.addEventListener('click', () => { enabled = false; paintBtn(); refresh(); });
  const minBtn = document.getElementById('bcc-min');
  if (minBtn) minBtn.addEventListener('click', () => { if (idleTimer) clearTimeout(idleTimer); collapse(); });
  if (pill) pill.addEventListener('click', () => { expand(); armIdle(); });

  // ---- Draggable + resizable caption bar (position/size remembered) ----
  const BOX_KEY = 'bccBox';
  function applySavedBox() {
    let box = null;
    try { box = JSON.parse(localStorage.getItem(BOX_KEY) || 'null'); } catch (_) {}
    if (!box) return;
    bar.classList.add('floating');
    if (box.w) bar.style.width = box.w + 'px';
    if (box.h) bar.style.height = box.h + 'px';
    // Clamp into the viewport so it can't be lost off-screen.
    const w = box.w || bar.offsetWidth || 360;
    const h = box.h || bar.offsetHeight || 120;
    const left = Math.min(Math.max(0, box.left), Math.max(0, window.innerWidth - 60));
    const top = Math.min(Math.max(0, box.top), Math.max(0, window.innerHeight - 40));
    bar.style.left = left + 'px';
    bar.style.top = top + 'px';
    bar.style.right = 'auto';
    bar.style.bottom = 'auto';
  }
  function saveBox() {
    try {
      const r = bar.getBoundingClientRect();
      localStorage.setItem(BOX_KEY, JSON.stringify({
        left: Math.round(r.left), top: Math.round(r.top),
        w: Math.round(r.width), h: Math.round(r.height),
      }));
    } catch (_) {}
  }
  // Drag by the header (ignore clicks on its buttons).
  if (head) {
    head.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button')) return;
      const r = bar.getBoundingClientRect();
      bar.classList.add('floating');
      bar.style.width = r.width + 'px';
      bar.style.height = r.height + 'px';
      bar.style.left = r.left + 'px';
      bar.style.top = r.top + 'px';
      bar.style.right = 'auto';
      bar.style.bottom = 'auto';
      const offX = e.clientX - r.left;
      const offY = e.clientY - r.top;
      head.setPointerCapture(e.pointerId);
      head.classList.add('dragging');
      const move = (ev) => {
        const left = Math.min(Math.max(0, ev.clientX - offX), window.innerWidth - 40);
        const top = Math.min(Math.max(0, ev.clientY - offY), window.innerHeight - 30);
        bar.style.left = left + 'px';
        bar.style.top = top + 'px';
      };
      const up = () => {
        head.classList.remove('dragging');
        try { head.releasePointerCapture(e.pointerId); } catch (_) {}
        document.removeEventListener('pointermove', move);
        document.removeEventListener('pointerup', up);
        saveBox();
      };
      document.addEventListener('pointermove', move);
      document.addEventListener('pointerup', up);
      e.preventDefault();
    });
  }
  // Persist size when the user drags the resize handle.
  if (window.ResizeObserver) {
    let rt = null;
    const ro = new ResizeObserver(() => {
      if (bar.hidden) return;
      if (rt) clearTimeout(rt);
      rt = setTimeout(saveBox, 400);
    });
    ro.observe(bar);
  }
  applySavedBox();
})();

// ---------- Password vault: save bar + manager ----------
(function () {
  if (!window.portal) return;
  const bar = document.getElementById('vault-bar');
  const btn = document.getElementById('vault-btn');
  const mgr = document.getElementById('vault-manager');

  if (portal.onVaultOffer) portal.onVaultOffer((d) => {
    if (!bar) return;
    const sub = document.getElementById('vault-bar-sub');
    if (sub) sub.textContent = (d.username ? d.username + ' — ' : '') + d.host;
    bar.hidden = false;
  });
  const hideBar = () => { if (bar) bar.hidden = true; };
  const saveBtn = document.getElementById('vault-save');
  if (saveBtn) saveBtn.addEventListener('click', async () => { try { await portal.vaultSave(); } catch (_) {} hideBar(); });
  const notBtn = document.getElementById('vault-not');
  if (notBtn) notBtn.addEventListener('click', async () => { try { await portal.vaultDismiss(); } catch (_) {} hideBar(); });

  async function loadMgr() {
    const list = document.getElementById('vault-mgr-list');
    const empty = document.getElementById('vault-mgr-empty');
    if (!list) return;
    let res = { items: [] };
    try { res = await portal.vaultList(); } catch (_) {}
    const items = (res && res.items) || [];
    list.innerHTML = '';
    if (empty) empty.hidden = items.length > 0;
    items.forEach((it) => {
      const row = document.createElement('div');
      row.className = 'vault-mgr-row';
      row.innerHTML = '<div class="vault-mgr-site"><b></b><span></span></div>';
      row.querySelector('b').textContent = it.host;
      row.querySelector('span').textContent = it.username || '(no username)';
      const del = document.createElement('button');
      del.className = 'vault-mgr-del'; del.textContent = 'Remove';
      del.addEventListener('click', async () => { try { await portal.vaultDelete(it.id); } catch (_) {} loadMgr(); });
      row.appendChild(del);
      list.appendChild(row);
    });
  }
  if (btn) btn.addEventListener('click', () => { if (!mgr) return; const show = mgr.hidden; mgr.hidden = !show; if (show) loadMgr(); });
  const close = document.getElementById('vault-mgr-close');
  if (close) close.addEventListener('click', () => { if (mgr) mgr.hidden = true; });

  // ---- Manually add a credential ----
  const addForm = document.getElementById('vault-add-form');
  const addToggle = document.getElementById('vault-add-toggle');
  const addSite = document.getElementById('vault-add-site');
  const addUser = document.getElementById('vault-add-user');
  const addPass = document.getElementById('vault-add-pass');
  const addErr = document.getElementById('vault-add-err');
  const addCancel = document.getElementById('vault-add-cancel');
  const addEye = document.getElementById('vault-add-eye');
  function resetAddForm() { if (addForm) { addSite.value = ''; addUser.value = ''; addPass.value = ''; addPass.type = 'password'; if (addErr) addErr.hidden = true; } }
  function showAddForm(show) { if (addForm) { addForm.hidden = !show; if (show) { resetAddForm(); setTimeout(() => addSite && addSite.focus(), 20); } } }
  if (addToggle) addToggle.addEventListener('click', () => showAddForm(addForm && addForm.hidden));
  if (addCancel) addCancel.addEventListener('click', () => showAddForm(false));
  if (addEye) addEye.addEventListener('click', () => { if (addPass) addPass.type = addPass.type === 'password' ? 'text' : 'password'; });
  if (addForm) addForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (addErr) addErr.hidden = true;
    const site = (addSite.value || '').trim();
    if (!site) { if (addErr) { addErr.textContent = 'Enter the website.'; addErr.hidden = false; } return; }
    if (!addPass.value) { if (addErr) { addErr.textContent = 'Enter the password.'; addErr.hidden = false; } return; }
    let res = { ok: false };
    try { res = await portal.vaultAdd({ host: site, username: addUser.value || '', password: addPass.value }); } catch (_) {}
    if (res && res.ok) { showAddForm(false); loadMgr(); }
    else if (addErr) { addErr.textContent = (res && res.error) || 'Could not save. Check the site and try again.'; addErr.hidden = false; }
  });
})();

// ---- Find in page (Ctrl+F) ----
const findBar = document.getElementById('find-bar');
const findInput = document.getElementById('find-input');
const findCount = document.getElementById('find-count');
let findLast = '';
function updateFindCount(r) {
  if (!findCount) return;
  findCount.textContent = r && r.matches ? `${r.activeMatchOrdinal}/${r.matches}` : (findInput.value ? '0/0' : '');
}
function doFind(forward) {
  const v = activeView(); const q = findInput.value;
  if (!v) return;
  if (!q) { try { v.stopFindInPage('clearSelection'); } catch (_) {} findCount.textContent = ''; findLast = ''; return; }
  try {
    if (q === findLast) v.findInPage(q, { forward, findNext: true });
    else v.findInPage(q);
    findLast = q;
  } catch (_) {}
}
function openFind() {
  if (!findBar) return;
  findBar.hidden = false;
  findInput.focus(); findInput.select();
  if (findInput.value) doFind(true);
}
function closeFind() {
  if (!findBar) return;
  findBar.hidden = true;
  findLast = '';
  const v = activeView(); if (v) { try { v.stopFindInPage('clearSelection'); } catch (_) {} }
}
if (findInput) {
  findInput.addEventListener('input', () => doFind(true));
  findInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); doFind(!e.shiftKey); }
    else if (e.key === 'Escape') { e.preventDefault(); closeFind(); }
  });
  document.getElementById('find-next').addEventListener('click', () => doFind(true));
  document.getElementById('find-prev').addEventListener('click', () => doFind(false));
  document.getElementById('find-close').addEventListener('click', closeFind);
}
// Ctrl+F from the chrome itself (when focus is in the portal, not the webview).
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && (e.key === 'f' || e.key === 'F')) { e.preventDefault(); openFind(); }
});
if (window.portal.onFindOpen) window.portal.onFindOpen(openFind);
if (window.portal.onFindClose) window.portal.onFindClose(closeFind);

// ---- Download finished → toast ----
if (window.portal.onDownloadDone) window.portal.onDownloadDone((info) => {
  if (!info) return;
  showMsgToast(info.ok ? '⬇ Download complete' : '⚠ Download failed', info.name || '');
});

// ---- HTTP auth prompt (site 401, e.g. VICIdial admin) ----
(function () {
  const modal = document.getElementById('auth-modal');
  const form = document.getElementById('auth-form');
  const sub = document.getElementById('auth-sub');
  const user = document.getElementById('auth-user');
  const pass = document.getElementById('auth-pass');
  if (!modal || !form || !window.portal.onHttpAuth) return;
  const close = () => { modal.hidden = true; user.value = ''; pass.value = ''; };
  window.portal.onHttpAuth((info) => {
    sub.textContent = (info && info.host)
      ? `${info.host} requires a username and password.`
      : 'This site requires a username and password.';
    modal.hidden = false;
    setTimeout(() => user.focus(), 30);
  });
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    window.portal.httpAuthSubmit({ username: user.value, password: pass.value });
    close();
  });
  document.getElementById('auth-cancel').addEventListener('click', () => {
    window.portal.httpAuthCancel();
    close();
  });
})();

document.getElementById('nav-back').addEventListener('click', () => {
  const v = activeView(); if (v && v.canGoBack()) v.goBack();
});
document.getElementById('nav-forward').addEventListener('click', () => {
  const v = activeView(); if (v && v.canGoForward()) v.goForward();
});
document.getElementById('nav-reload').addEventListener('click', () => {
  const v = activeView(); if (v) v.reload();
});
document.getElementById('tab-new').addEventListener('click', () => {
  createTab(HOME_URL);
  address.focus();
});

// ======================= WEBSITE CONTROL =======================
const SEARCH_HOSTS = ['google.', 'bing.com', 'duckduckgo.com'];

function classifySite(url) {
  let host = '';
  try { host = new URL(url).hostname.toLowerCase(); } catch (_) { return 'allow'; }
  if (host === '') return 'allow';
  const full = (host + url).toLowerCase();

  if ((policy.blocklist || []).some((p) => p && full.includes(p))) return 'block';
  if (SEARCH_HOSTS.some((h) => host.includes(h))) return 'allow';
  if ((policy.allowlist || []).some((p) => p && full.includes(p))) return 'allow';
  return 'warn';
}

function checkSiteFor(tab, url) {
  if (!url || url.startsWith('about:')) return;
  const verdict = classifySite(url);
  const isActive = tab.id === activeId;
  if (verdict === 'block') {
    if (isActive) showBlocked(url);
    tab.view.stop();
    tab.view.src = 'about:blank';
  } else if (verdict === 'warn') {
    // Off-allowlist visits are still logged silently (screenshot on load), but we
    // no longer show the banner — it was unnecessary noise for the user.
    tab.pendingViolation = url;
  } else if (isActive) {
    hideWarn();
  }
}

// Called on did-stop-loading: if this tab had a flagged visit, grab a screenshot
// now that the page is painted and report it.
function maybeCaptureViolation(tab) {
  const url = tab.pendingViolation;
  if (!url) return;
  tab.pendingViolation = null;
  // A short extra delay lets late content and images settle before capture.
  setTimeout(async () => {
    let shot = '';
    try {
      const img = await tab.view.capturePage();
      shot = img.isEmpty() ? '' : img.toDataURL();
    } catch (_) { /* capture can fail on some pages; still log the URL */ }
    window.portal.reportViolation(url, shot);
  }, 900);
}

// Warning banner
const warnBanner = document.getElementById('warn-banner');
function showWarn(text) {
  document.getElementById('warn-text').textContent = text;
  warnBanner.hidden = false;
}
function hideWarn() { warnBanner.hidden = true; }
document.getElementById('warn-dismiss').addEventListener('click', hideWarn);

// Blocked overlay
const blockedOverlay = document.getElementById('blocked-overlay');
function showBlocked(url) {
  document.getElementById('blocked-url').textContent = url;
  blockedOverlay.hidden = false;
}
document.getElementById('blocked-back').addEventListener('click', () => {
  blockedOverlay.hidden = true;
  const v = activeView();
  if (v && v.canGoBack()) v.goBack(); else if (v) v.src = HOME_URL;
});
// Hard-block from the network filter (main process)
window.portal.onNavBlocked((url) => showBlocked(url));

// Popups/new windows are denied in main and sent here; open each as a NEW TAB
// so the employee stays inside the locked, proxied browser.
window.portal.onNavExternal((url) => { if (url) createTab(url); });

// ======================= INTERNAL CLIPBOARD (portal chrome) =======================
// Same rule as the webview: copy/cut/paste work INSIDE the portal via an in-app
// buffer; nothing crosses to or from the OS clipboard. Covers the address bar,
// chat box, etc.
const portalSel = () => {
  let s = '';
  try { s = String(window.getSelection ? window.getSelection() : ''); } catch (_) {}
  if (s) return s;
  try {
    const el = document.activeElement;
    if (el && (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') && typeof el.value === 'string') {
      const a = el.selectionStart, b = el.selectionEnd;
      if (a != null && b != null && b > a) return el.value.substring(a, b);
    }
  } catch (_) {}
  return '';
};
document.addEventListener('copy', (e) => {
  if (!window.portal.clipLock()) return;
  const s = portalSel();
  e.preventDefault();
  if (s) window.portal.clipSet(s);
}, true);
document.addEventListener('cut', (e) => {
  if (!window.portal.clipLock()) return;
  const s = portalSel();
  e.preventDefault();
  if (s) window.portal.clipSet(s);
  try { document.execCommand('delete'); } catch (_) {}
}, true);
document.addEventListener('paste', (e) => {
  if (!window.portal.clipLock()) return;
  e.preventDefault();
  const t = (window.portal.clipPaste ? window.portal.clipPaste() : window.portal.clipGet()) || '';
  if (t) { try { document.execCommand('insertText', false, t); } catch (_) {} }
}, true);
// Right-click menu and drag stay blocked (they'd reach the OS clipboard).
['contextmenu', 'dragstart', 'drop'].forEach((ev) =>
  document.addEventListener(ev, (e) => { if (window.portal.clipLock()) e.preventDefault(); }, true));

// ======================= EXIT PASSWORD GATE =======================
// Small live wall clock in the header (12-hour with AM/PM).
(function startWallClock() {
  const el = document.getElementById('wall-clock');
  if (!el) return;
  const tick = () => {
    const d = new Date();
    let h = d.getHours(); const ap = h < 12 ? 'AM' : 'PM';
    h = h % 12; if (h === 0) h = 12;
    const m = String(d.getMinutes()).padStart(2, '0');
    const s = String(d.getSeconds()).padStart(2, '0');
    el.textContent = h + ':' + m + ':' + s + ' ' + ap;
  };
  tick();
  setInterval(tick, 1000);
})();

// Supervision wiring. The visible "supervisor is viewing" banner was removed — the
// agent already consents to monitoring at sign-in, so a live red banner was
// redundant and read as accusatory. This still reports screen geometry while
// supervised so the admin's take-control clicks land in the right place; it just
// no longer draws anything on screen.
(function superviseBanner() {
  if (!window.portal || !window.portal.onSuperviseState) return;

  // Report the viewport size + the active browser-tab's position/webContents id so
  // the main process can route the admin's injected clicks into the right place
  // (portal chrome vs the embedded web tab). Cheap; runs only while supervised.
  let geomTimer = null;
  function reportGeom() {
    try {
      const t = (typeof activeTab === 'function') ? activeTab() : null;
      let wv = null;
      if (t && t.view && typeof t.view.getBoundingClientRect === 'function') {
        const r = t.view.getBoundingClientRect();
        let id = 0; try { id = t.view.getWebContentsId(); } catch (_) {}
        if (id && r.width > 0) {
          // Is the embedded web tab actually the topmost thing here, or is a PORTAL
          // overlay (exit-password modal, inbound-call panel, training overlay, any
          // dialog) painted over it? elementFromPoint does real DOM/stacking hit-
          // testing — which the admin's injected sendInputEvent does NOT. If an
          // overlay covers the tab, injected clicks routed to the webview land on the
          // hidden website *underneath* the overlay instead of on the overlay the
          // admin can see — that's the "clicks don't work on the phone / exit modal"
          // bug. When covered, we null out wv so every injected click goes to the
          // portal window (where those overlays live). Several sample points so a
          // partial panel in a corner is caught too, not only a full-screen modal.
          const pts = [[0.5, 0.5], [0.5, 0.12], [0.85, 0.85], [0.15, 0.85], [0.85, 0.15]];
          let covered = false;
          for (const [fx, fy] of pts) {
            let top = null;
            try { top = document.elementFromPoint(r.left + r.width * fx, r.top + r.height * fy); } catch (_) {}
            if (top && top !== t.view && !(t.view.contains && t.view.contains(top))) { covered = true; break; }
          }
          if (!covered) wv = { id, x: r.left, y: r.top, w: r.width, h: r.height };
        }
      }
      window.portal.superviseGeom({ vw: window.innerWidth, vh: window.innerHeight, wv });
    } catch (_) {}
  }
  if (window.portal.superviseGeom) window.addEventListener('resize', () => { if (geomTimer) reportGeom(); });
  window.portal.onSuperviseState((on) => {
    // Feedback-loop guard: while THIS screen is being captured for an admin, any
    // live remote screen we are showing (e.g. a training overlay of the admin's
    // own screen) must not be re-rendered into our frame, or the two screens
    // nest into an infinite hall-of-mirrors. See train.js / supervise.js.
    window.__portalCapture = window.__portalCapture || { sharing: false, watched: false };
    window.__portalCapture.watched = !!on;
    // No visible banner any more — just keep the geometry reporting running while
    // supervised so injected take-control clicks route correctly.
    if (on) {
      if (window.portal.superviseGeom) { reportGeom(); if (!geomTimer) geomTimer = setInterval(reportGeom, 600); }
    } else if (geomTimer) { clearInterval(geomTimer); geomTimer = null; }
  });
})();

const exitModal = document.getElementById('exit-modal');
const exitForm = document.getElementById('exit-form');
const exitError = document.getElementById('exit-error');
let exitMode = 'close';

function openExitModal(mode) {
  exitMode = mode;
  document.getElementById('exit-title').textContent =
    mode === 'minimize' ? 'Enter exit password to minimize' : 'Enter exit password to close';
  document.getElementById('exit-pw').value = '';
  exitError.hidden = true;
  exitModal.hidden = false;
  document.getElementById('exit-pw').focus();
}
window.portal.onExitRequest((mode) => openExitModal(mode));

// Exit button in the header: after the shift has ended (or if no exit password
// is set) it closes straight away; during the shift it asks for the password.
document.getElementById('exit-btn').addEventListener('click', () => {
  const shiftOver = shiftEndMs && Date.now() >= shiftEndMs;
  if (shiftOver || !hasExitPassword) {
    window.portal.doExit('close');
  } else {
    openExitModal('close');
  }
});

// Minimize button: keeps the app running (no lost work), gated by the same exit
// password during the shift. After the shift, or with no exit password, it just
// minimizes.
document.getElementById('minimize-btn').addEventListener('click', () => {
  const shiftOver = shiftEndMs && Date.now() >= shiftEndMs;
  if (shiftOver || !hasExitPassword) {
    window.portal.doExit('minimize');
  } else {
    openExitModal('minimize');
  }
});

exitForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  exitError.hidden = true;
  const pw = document.getElementById('exit-pw').value;
  const res = await window.portal.verifyExit(pw);
  if (res && res.ok) {
    exitModal.hidden = true;
    window.portal.doExit(exitMode);
  } else {
    exitError.hidden = false;
  }
});

document.getElementById('exit-cancel').addEventListener('click', () => {
  exitModal.hidden = true;
});

// ======================= CHAT (direct only) =======================
const chatPanel = document.getElementById('chat-panel');
let chatContactsTimer = null;
let chatMsgTimer = null;
let countdownTimer = null;
let chatActive = null;       // the contact we're talking to
let lastMsgId = 0;           // highest message id we've rendered
let lastSenderMine = null;   // for grouping consecutive bubbles
let lastMsgDate = '';        // for day separators
let serverSkew = 0;          // server clock minus local clock (ms)
let myRole = 'employee';
let myWorkStatus = 'free';
let convTakers = [];         // processors (for the admin assign picker)
let contactsById = {};       // id -> contact (for opening from a toast/alert)

function startChat() {
  renderList();
  if (chatContactsTimer) clearInterval(chatContactsTimer);
  chatContactsTimer = setInterval(() => { if (!chatActive) renderList(); }, 8000);
}
function renderList() { loadContacts(); }

// ---- Background activity poll (always on): unread badge, new-message toast,
//      home-screen incoming-sale alert, queue banner — even with chat closed. ----
let activityTimer = null;
let lastDirectUnread = null;
let alertSaleId = null;
function startActivityPoll() {
  if (activityTimer) clearInterval(activityTimer);
  checkActivity();
  activityTimer = setInterval(checkActivity, 3000); // snappy badges + sale alerts
}

// Segmented wait picker (30s / 1 min): clicking a segment marks it active and
// stores the value on the parent's data-secs. One delegated handler for all.
document.addEventListener('click', (e) => {
  const b = e.target.closest('.wait-seg button');
  if (!b) return;
  const seg = b.closest('.wait-seg');
  seg.querySelectorAll('button').forEach((x) => x.classList.toggle('active', x === b));
  seg.dataset.secs = b.dataset.secs;
});
async function checkActivity() {
  const res = await window.portal.activity();
  if (!res || !res.ok) return;
  // Keep the shared clock offset fresh even on the home screen (no chat open),
  // so the sale + wait countdowns are accurate regardless of the device clock.
  if (res.serverNow) serverSkew = Date.parse(res.serverNow.replace(' ', 'T')) - Date.now();

  // Unread badge (single source of truth, sticky until actually read).
  const db_ = document.getElementById('badge-direct');
  const du = res.directUnread || 0;
  if (du > 0) { db_.textContent = du; db_.hidden = false; } else db_.hidden = true;

  // New direct message → in-app card, unless I'm already in that conversation.
  const viewingSender = res.directLatest && chatActive && chatActive.id === res.directLatest.from_id;
  if (lastDirectUnread !== null && du > lastDirectUnread && res.directLatest && !viewingSender) {
    const fromC = headContact(res.directLatest.from_id, res.directLatest.from);
    bumpHeadUnread(fromC); // open/raise a dock head for this person (up to 3) + badge it
    showMsgToast('New message · ' + res.directLatest.from, msgPreviewText(res.directLatest),
      () => openConversationWith(res.directLatest.from_id, res.directLatest.from));
  }
  lastDirectUnread = du;

  // While a sale is snoozed, clear its "already announced" flag so that when the
  // wait timer expires and it re-prompts, it pings + notifies the processor again.
  if (res.myWait && res.myWait.id) announcedSaleIds.delete(res.myWait.id);

  // Incoming sale alert (home screen) — unless I'm already in the dispatcher's chat.
  const s = res.pendingSale;
  const viewingDispatcher = chatActive && s && chatActive.id === s.employee_id;
  if (s && !viewingDispatcher) showSaleAlert(s, res.pendingCount || 1); else hideSaleAlert();

  // My sale was processed → notify me (the employee who sent it), once per sale.
  const sp = res.saleProcessed;
  if (sp && sp.id && !announcedProcessedIds.has(sp.id)) {
    announcedProcessedIds.add(sp.id);
    showMsgToast('✅ Sale processed', 'Your sale was processed by ' + (sp.by || 'the processor') + '.');
  }

  // Queue banner (home screen).
  const qb = document.getElementById('queue-banner');
  const q = res.queueCount || 0;
  if (q > 0) { qb.textContent = '⏳ ' + q + ' sale' + (q > 1 ? 's' : '') + ' in your queue'; qb.hidden = false; }
  else qb.hidden = true;

  // "You snoozed a sale" countdown banner (processor's own wait).
  renderWaitBanner(res.myWait);
}

// Home-screen countdown for a sale the processor snoozed (their own "wait").
let waitBannerSale = null;
function renderWaitBanner(mw) {
  const el = document.getElementById('wait-banner');
  waitBannerSale = mw || null;
  if (!mw || !mw.until) { el.hidden = true; return; }
  el.hidden = false;
  el.innerHTML = `⏳ You snoozed ${escapeHtml(mw.employee || 'a')} sale · back in <b class="wb-cd">—</b>`;
}
setInterval(() => {
  const el = document.getElementById('wait-banner');
  if (!waitBannerSale || !waitBannerSale.until || el.hidden) return;
  const cd = el.querySelector('.wb-cd');
  const remain = Math.ceil((Date.parse(waitBannerSale.until.replace(' ', 'T')) - (Date.now() + serverSkew)) / 1000);
  if (cd) cd.textContent = remain > 0 ? remain + 's' : 'now';
}, 500);

// ---- Home-screen incoming-sale alert ----
let alertSale = null;
const announcedSaleIds = new Set(); // sales we've already pinged for this session
const announcedProcessedIds = new Set(); // processed-sale confirmations already pinged
function showSaleAlert(sale, count) {
  const el = document.getElementById('sale-alert');
  alertSale = sale;
  alertSaleId = sale.id;
  // Ping once per distinct sale id, so a 2nd/3rd incoming sale always announces
  // even while an earlier one is still on screen.
  if (!announcedSaleIds.has(sale.id)) {
    announcedSaleIds.add(sale.id);
    playPing();
    try {
      if ((document.getElementById('chat-panel').hidden || !document.hasFocus())
          && window.Notification && Notification.permission === 'granted') {
        new Notification('New sale · ' + (sale.employee || 'employee'), { body: (sale.body || '').slice(0, 120), silent: true });
      }
    } catch (_) {}
  }
  document.getElementById('sale-alert-from').textContent = 'From ' + (sale.employee || '—');
  document.getElementById('sale-alert-body').textContent = sale.body || '';
  const more = document.getElementById('sale-alert-more');
  const extra = (count || 1) - 1;
  if (extra > 0) { more.textContent = '+ ' + extra + ' more waiting'; more.hidden = false; } else more.hidden = true;
  el.hidden = false;
}
function hideSaleAlert() {
  document.getElementById('sale-alert').hidden = true;
  alertSaleId = null;
  alertSale = null;
}
document.getElementById('sale-alert-process').addEventListener('click', async () => {
  if (!alertSale) return;
  const sale = alertSale;
  const res = await window.portal.saleAction(sale.id, 'processing');
  hideSaleAlert();
  if (res && res.ok) openConversationWith(sale.employee_id, sale.employee, 'employee');
  else showWarn('That sale was just taken or reassigned.');
});
document.getElementById('sale-alert-wait').addEventListener('click', async () => {
  if (!alertSale) return;
  const secs = Number(document.getElementById('sale-alert-waitseg').dataset.secs) || 30;
  await window.portal.saleAction(alertSale.id, 'wait', secs);
  hideSaleAlert(); // reappears after the snooze if still pending (re-prompt)
});

// Countdown for the home-screen sale alert (the taker's 30s response SLA).
setInterval(() => {
  if (!alertSale || document.getElementById('sale-alert').hidden) return;
  const el = document.getElementById('sale-alert-count');
  const disp = alertSale.dispatched_at;
  if (!disp) { el.textContent = ''; return; }
  const remain = Math.ceil(30 - (Date.now() + serverSkew - Date.parse(disp.replace(' ', 'T'))) / 1000);
  if (remain > 0) { el.textContent = remain + 's'; el.className = 'sale-countdown'; }
  else { el.textContent = 'respond now'; el.className = 'sale-countdown overdue'; }
}, 500);

function openPanelIn() {
  chatPanel.hidden = false;
  renderList();
}
function openConversationWith(id, name, role) {
  openPanelIn();
  const c = contactsById[id] || { id, full_name: name || ('User ' + id), username: '', role: role || 'employee' };
  openConversation(c);
}
document.getElementById('btn-direct').addEventListener('click', openPanelIn);
document.getElementById('chat-close').addEventListener('click', () => {
  // Stop the conversation poll so it can't keep marking messages read in the
  // background (that caused the processor's unread badge to flicker on/off).
  closeConversation();
  chatPanel.hidden = true;
  if (typeof renderDock === 'function') renderDock();
});
document.getElementById('chat-back').addEventListener('click', closeConversation);

// ===== Minimized conversation dock (Messenger-style, up to 3) =====
const MAX_HEADS = 3;
let openHeads = [];       // contact objects currently docked (oldest first)
const headUnread = {};    // id -> unread count accumulated while docked/not viewing
const chatDock = document.getElementById('chat-dock');

function headContact(id, name, role) {
  return contactsById[id] || { id, full_name: name || ('User ' + id), username: '', role: role || 'employee' };
}
function addHead(c) {
  if (!c || !c.id) return;
  if (!openHeads.some((h) => h.id === c.id)) {
    openHeads.push(c);
    while (openHeads.length > MAX_HEADS) { const dropped = openHeads.shift(); delete headUnread[dropped.id]; }
  }
  renderDock();
}
function removeHead(id) {
  openHeads = openHeads.filter((h) => h.id !== id);
  delete headUnread[id];
  renderDock();
}
// New message arrived from c: make sure there's a head, and badge it unless the
// user is actively viewing that conversation.
function bumpHeadUnread(c) {
  addHead(c);
  if (!chatActive || chatActive.id !== c.id || chatPanel.hidden) {
    headUnread[c.id] = (headUnread[c.id] || 0) + 1;
    renderDock();
  }
}
let headPos = {};
try { headPos = JSON.parse(localStorage.getItem('chatHeadPos') || '{}') || {}; } catch (_) { headPos = {}; }
function saveHeadPos() { try { localStorage.setItem('chatHeadPos', JSON.stringify(headPos)); } catch (_) {} }
function defaultHeadPos(idx) {
  return { left: Math.max(12, window.innerWidth - 230), top: Math.max(12, window.innerHeight - 150 - idx * 58) };
}
function makeHeadDraggable(el, id) {
  el.addEventListener('pointerdown', (e) => {
    if (e.target.closest('.pill-close')) return;
    const r = el.getBoundingClientRect();
    const offX = e.clientX - r.left, offY = e.clientY - r.top;
    const startX = e.clientX, startY = e.clientY;
    let dragging = false;
    el.__dragged = false;
    const move = (ev) => {
      if (!dragging) {
        // Only begin dragging past a small threshold — a plain click still opens.
        if (Math.abs(ev.clientX - startX) < 5 && Math.abs(ev.clientY - startY) < 5) return;
        dragging = true; el.__dragged = true; el.classList.add('dragging');
        try { el.setPointerCapture(e.pointerId); } catch (_) {}
      }
      el.style.left = Math.min(Math.max(0, ev.clientX - offX), window.innerWidth - 60) + 'px';
      el.style.top = Math.min(Math.max(0, ev.clientY - offY), window.innerHeight - 30) + 'px';
    };
    const up = () => {
      document.removeEventListener('pointermove', move); document.removeEventListener('pointerup', up);
      if (dragging) {
        el.classList.remove('dragging');
        try { el.releasePointerCapture(e.pointerId); } catch (_) {}
        const rr = el.getBoundingClientRect();
        headPos[id] = { left: Math.round(rr.left), top: Math.round(rr.top) }; saveHeadPos();
        setTimeout(() => { el.__dragged = false; }, 0);
      }
    };
    document.addEventListener('pointermove', move); document.addEventListener('pointerup', up);
  });
}
function renderDock() {
  if (!chatDock) return;
  chatDock.innerHTML = '';
  openHeads.forEach((c, idx) => {
    const name = c.full_name || c.username || ('User ' + c.id);
    const unread = headUnread[c.id] || 0;
    const isActive = chatActive && chatActive.id === c.id && !chatPanel.hidden;
    const proc = (contactsById[c.id] || c).processing ? ' processing' : '';
    const el = document.createElement('div');
    el.className = 'chat-head-pill' + (isActive ? ' active' : '') + (unread ? ' has-unread' : '') + proc;
    el.innerHTML =
      `<button class="pill-open" title="${escapeHtml(name)}">
         <span class="avatar sm" style="background:${avatarColor(c.id)}">${escapeHtml(initials(name))}</span>
         <span class="pill-name">${escapeHtml(name)}</span>
         ${unread ? `<span class="badge">${unread}</span>` : ''}
       </button>
       <button class="pill-close" title="Close">×</button>`;
    const pos = headPos[c.id] || defaultHeadPos(idx);
    el.style.left = Math.min(Math.max(0, pos.left), window.innerWidth - 80) + 'px';
    el.style.top = Math.min(Math.max(0, pos.top), window.innerHeight - 40) + 'px';
    el.querySelector('.pill-open').addEventListener('click', () => { if (el.__dragged) { el.__dragged = false; return; } openHead(c); });
    el.querySelector('.pill-close').addEventListener('click', (e) => { e.stopPropagation(); removeHead(c.id); });
    makeHeadDraggable(el, c.id);
    chatDock.appendChild(el);
  });
}
function openHead(c) {
  headUnread[c.id] = 0;
  chatPanel.hidden = false;
  openConversation(c);
  renderDock();
}
function minimizeChat() {
  if (chatActive) addHead(chatActive);   // keep the conversation as a dock head
  closeConversation();                    // stop the convo poll (no read-flicker)
  chatPanel.hidden = true;
  renderDock();
}
document.getElementById('chat-min').addEventListener('click', minimizeChat);

// ---- Floating chat window: draggable (by header) + resizable, remembered ----
(function () {
  const panel = document.getElementById('chat-panel');
  const head = panel ? panel.querySelector('.chat-head') : null;
  if (!panel || !head) return;
  const KEY = 'chatPanelBox';
  try {
    const box = JSON.parse(localStorage.getItem(KEY) || 'null');
    if (box) {
      panel.classList.add('floating');
      if (box.w) panel.style.width = box.w + 'px';
      if (box.h) panel.style.height = box.h + 'px';
      const left = Math.min(Math.max(0, box.left), window.innerWidth - 80);
      const top = Math.min(Math.max(0, box.top), window.innerHeight - 60);
      panel.style.left = left + 'px'; panel.style.top = top + 'px';
      panel.style.right = 'auto'; panel.style.bottom = 'auto';
    }
  } catch (_) {}
  const save = () => {
    try {
      const r = panel.getBoundingClientRect();
      localStorage.setItem(KEY, JSON.stringify({ left: Math.round(r.left), top: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) }));
    } catch (_) {}
  };
  head.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button')) return;
    const r = panel.getBoundingClientRect();
    panel.classList.add('floating');
    panel.style.width = r.width + 'px'; panel.style.height = r.height + 'px';
    panel.style.left = r.left + 'px'; panel.style.top = r.top + 'px';
    panel.style.right = 'auto'; panel.style.bottom = 'auto';
    const offX = e.clientX - r.left, offY = e.clientY - r.top;
    try { head.setPointerCapture(e.pointerId); } catch (_) {}
    head.classList.add('dragging');
    const move = (ev) => {
      panel.style.left = Math.min(Math.max(0, ev.clientX - offX), window.innerWidth - 60) + 'px';
      panel.style.top = Math.min(Math.max(0, ev.clientY - offY), window.innerHeight - 40) + 'px';
    };
    const up = () => { head.classList.remove('dragging'); document.removeEventListener('pointermove', move); document.removeEventListener('pointerup', up); save(); };
    document.addEventListener('pointermove', move); document.addEventListener('pointerup', up);
    e.preventDefault();
  });
  if (window.ResizeObserver) {
    let rt = null;
    new ResizeObserver(() => { if (panel.hidden) return; if (rt) clearTimeout(rt); rt = setTimeout(save, 400); }).observe(panel);
  }
})();

// ---- Avatar helpers ----
const AVATAR_COLORS = [
  '#4c8dff', '#22b8a6', '#e0803a', '#b06ef0', '#e05c8a',
  '#3aa0e0', '#5cc46a', '#d9a62e', '#8a7bf0', '#e0655c',
];
function initials(name) {
  const parts = String(name || '?').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}
function avatarColor(seed) {
  let h = 0;
  for (const ch of String(seed)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return AVATAR_COLORS[h % AVATAR_COLORS.length];
}
function roleClass(role) {
  const r = String(role || '').toLowerCase();
  if (r === 'admin') return 'role-admin';
  if (r === 'hr') return 'role-hr';
  if (r === 'processor') return 'role-proc';
  return 'role-emp';
}

// ---- Time helpers ----
function parseServerDate(s) {
  if (!s) return null;
  const d = new Date(String(s).replace(' ', 'T'));
  return isNaN(d.getTime()) ? null : d;
}
function fmtTime(s) {
  const d = parseServerDate(s);
  if (!d) return '';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}
function fmtDay(s) {
  const d = parseServerDate(s);
  if (!d) return '';
  const today = new Date();
  const yest = new Date(); yest.setDate(today.getDate() - 1);
  const same = (a, b) => a.toDateString() === b.toDateString();
  if (same(d, today)) return 'Today';
  if (same(d, yest)) return 'Yesterday';
  return d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
}

// ---- Contact list ----
function statusClass(status) {
  if (status === 'free') return 'st-free';
  if (status === 'busy') return 'st-busy';
  if (status === 'offline') return 'st-offline';
  return '';
}
async function loadContacts() {
  const res = await window.portal.chatContacts();
  if (!res || !res.ok) return;
  const list = document.getElementById('chat-list');
  const empty = document.getElementById('chat-list-empty');
  list.innerHTML = '';
  const contacts = (res.contacts || []).slice();
  empty.hidden = contacts.length > 0;

  // Priority: whoever I'm actively processing a sale with floats to the top,
  // then unread, then the server's order.
  contacts.sort((a, b) => {
    const pa = a.processing ? 1 : 0, pb = b.processing ? 1 : 0;
    if (pa !== pb) return pb - pa;
    const ua = a.unread ? 1 : 0, ub = b.unread ? 1 : 0;
    if (ua !== ub) return ub - ua;
    return 0;
  });

  for (const c of contacts) {
    contactsById[c.id] = c;
    const name = c.full_name || c.username;
    const item = document.createElement('div');
    item.className = 'chat-item' + (chatActive && chatActive.id === c.id ? ' active' : '') + (c.processing ? ' processing' : '');
    const stCls = statusClass(c.status);
    // When a sale is in progress between us, that takes over the sub-line.
    let sub;
    if (c.processing_dir === 'mine') sub = `<span class="proc-label">● Processing your sale</span>`;
    else if (c.processing_dir === 'handling') sub = `<span class="proc-label">● Processing ${escapeHtml((name.split(' ')[0]))}'s sale</span>`;
    else {
      const stLabel = c.status ? `<span class="st-label ${stCls}">${c.status === 'free' ? 'available' : c.status}</span>` : '';
      sub = stLabel || '@' + escapeHtml(c.username);
    }
    item.innerHTML =
      `<div class="avatar-wrap ${stCls}${c.processing ? ' processing' : ''}"><div class="avatar" style="background:${avatarColor(c.id)}">${escapeHtml(initials(name))}</div></div>
       <div class="chat-item-main">
         <div class="chat-item-name">${escapeHtml(name)}</div>
         <div class="chat-item-sub">${sub}</div>
       </div>
       <div class="chat-item-right">
         <span class="role-chip ${roleClass(c.role)}">${escapeHtml(c.role)}</span>
         ${c.unread ? `<span class="badge">${c.unread}</span>` : ''}
       </div>`;
    item.addEventListener('click', () => openConversation(c));
    list.appendChild(item);
  }

  // Keep the open conversation's header presence ring in sync.
  if (chatActive && contactsById[chatActive.id]) {
    const c = contactsById[chatActive.id];
    const avWrap = document.getElementById('chat-convo-av');
    if (avWrap) avWrap.className = 'avatar-wrap ' + statusClass(c.status);
    const st = c.status ? (c.status === 'free' ? 'available' : c.status) : c.role;
    document.getElementById('chat-with-role').textContent = (c.username ? '@' + c.username + ' · ' : '') + st;
  }
}

// ---- Open / close a conversation ----
function openConversation(c) {
  chatActive = c;
  headUnread[c.id] = 0; // viewing it clears its docked unread
  if (chatMsgTimer) { clearInterval(chatMsgTimer); chatMsgTimer = null; }
  if (countdownTimer) { clearInterval(countdownTimer); countdownTimer = null; }
  lastMsgId = 0; lastSenderMine = null; lastMsgDate = ''; lastSalesSig = ''; lastReadUpTo = 0;
  trashRecording();  // drop any half-recorded/previewed note when switching threads
  hideQuickBubbles(); closeQrEditor(); qrDismissed = true; // start closed; opens on a click in the box
  showPeerActivity(''); lastActState = ''; if (typingIdleTimer) { clearTimeout(typingIdleTimer); typingIdleTimer = null; }

  const name = c.full_name || c.username;
  const av = document.getElementById('chat-convo-avatar');
  av.textContent = initials(name);
  av.style.background = avatarColor(c.id);
  const avWrap = document.getElementById('chat-convo-av');
  if (avWrap) avWrap.className = 'avatar-wrap ' + statusClass((contactsById[c.id] || c).status);
  document.getElementById('chat-with-name').textContent = name;
  const st = (contactsById[c.id] || c).status;
  const stText = st ? (st === 'free' ? 'available' : st) : c.role;
  document.getElementById('chat-with-role').textContent = (c.username ? '@' + c.username + ' · ' : '') + stText;
  document.getElementById('chat-messages').innerHTML = '';
  const salesEl = document.getElementById('group-sales');
  salesEl.innerHTML = ''; salesEl.hidden = false;

  const input = document.getElementById('chat-text');
  updateSaleHint(c);
  updateWorkToggle();

  chatPanel.classList.add('showing');
  input.focus();

  loadConversation(true);
  chatMsgTimer = setInterval(() => loadConversation(false), 2000); // responsive while a sale is live
  countdownTimer = setInterval(tickCountdowns, 500);
  loadContacts();
  if (typeof renderDock === 'function') renderDock();
}

function closeConversation() {
  chatActive = null;
  if (chatMsgTimer) { clearInterval(chatMsgTimer); chatMsgTimer = null; }
  if (countdownTimer) { clearInterval(countdownTimer); countdownTimer = null; }
  const salesEl = document.getElementById('group-sales');
  salesEl.innerHTML = ''; salesEl.hidden = true;
  document.getElementById('sale-hint').hidden = true;
  document.getElementById('work-toggle').hidden = true;
  chatPanel.classList.remove('showing');
  renderList();
}

// Employee hint + the #sale compose button: only for employees chatting a taker.
function updateSaleHint(c) {
  const el = document.getElementById('sale-hint');
  const btn = document.getElementById('sale-compose-btn');
  const isSaleTarget = c && myRole === 'employee' && (c.role === 'processor' || c.role === 'admin');
  if (btn) btn.hidden = !isSaleTarget;
  if (!el || !c) return;
  if (isSaleTarget) {
    const st = (contactsById[c.id] || {}).status;
    if (c.role === 'processor' && st === 'busy') {
      el.innerHTML = '⚠ This processor is <b>busy</b> — send the sale to an admin instead.';
      el.className = 'sale-hint warn';
    } else if (c.role === 'processor' && st === 'offline') {
      el.innerHTML = '⚠ This processor is <b>offline</b> — send the sale to an admin instead.';
      el.className = 'sale-hint warn';
    } else {
      el.innerHTML = 'Type <b>#sale</b> and the details to send a sale.';
      el.className = 'sale-hint';
    }
    el.hidden = false;
  } else {
    el.hidden = true;
  }
}

// Admin availability toggle (busy/free), shown in the conversation header.
function updateWorkToggle() {
  const t = document.getElementById('work-toggle');
  if (myRole !== 'admin') { t.hidden = true; return; }
  t.hidden = false;
  const busy = myWorkStatus === 'busy';
  t.textContent = busy ? 'Busy' : 'Available';
  t.className = 'work-toggle ' + (busy ? 'busy' : 'free');
  t.onclick = async () => {
    await window.portal.setWorkStatus(busy ? 'free' : 'busy');
    myWorkStatus = busy ? 'free' : 'busy';
    updateWorkToggle();
    loadConversation(false);
  };
}

// ---- Sales strip (cards) inside the conversation ----
let salesCache = {};
let lastSalesSig = '';
let lastSalesArr = [];          // last sales list, for re-render on toggle
let showProcessedSales = false; // processed sales are hidden until the user opts in
function salesSignature(sales) {
  return sales.map((s) =>
    `${s.id}:${s.state}:${s.claimed_by}:${s.my_wait_count}:${s.can_claim}:${s.can_process}:${s.can_assign}:${s.target_id}:${s.wait_until || ''}:${s.my_wait_until || ''}`
  ).join('|') + '|P' + (showProcessedSales ? 1 : 0); // toggle changes the view → force rebuild
}
function renderSales(sales) {
  lastSalesArr = sales;
  salesCache = {};
  for (const s of sales) salesCache[s.id] = s;
  const sig = salesSignature(sales);
  if (sig === lastSalesSig) return; // avoid rebuild churn (keeps dropdown selection)
  lastSalesSig = sig;

  // Processed sales are clutter once done, so hide them by default and surface a
  // "Show processed (N)" button in the conversation header to reveal them (as the
  // collapsed cards) on demand.
  const processed = sales.filter((s) => s.state === 'processed');
  const activeSales = sales.filter((s) => s.state !== 'processed');
  const list = showProcessedSales ? activeSales.concat(processed) : activeSales;

  const pbtn = document.getElementById('sale-processed-toggle');
  if (pbtn) {
    if (processed.length) {
      pbtn.hidden = false;
      pbtn.classList.toggle('on', showProcessedSales);
      pbtn.textContent = (showProcessedSales ? 'Hide' : 'Show') + ' processed (' + processed.length + ')';
    } else { pbtn.hidden = true; }
  }

  // Preserve an assign dropdown selection across rebuilds.
  const active = document.activeElement;
  let keepSaleId = null, keepVal = null;
  if (active && active.classList && active.classList.contains('assign-sel')) {
    const card = active.closest('.sale-card');
    if (card) { keepSaleId = Number(card.dataset.saleId); keepVal = active.value; }
  }

  const wrap = document.getElementById('group-sales');
  wrap.innerHTML = '';
  for (const s of list) wrap.appendChild(saleCard(s));

  if (keepSaleId) {
    const sel = document.querySelector(`.sale-card[data-sale-id="${keepSaleId}"] .assign-sel`);
    if (sel) { sel.value = keepVal; sel.focus(); }
  }
}

// Collapse state persists per sale for the session. Default: processed sales start
// collapsed (reference only, save space); active ones stay open. A user's explicit
// toggle wins and sticks across refreshes.
const saleCollapseOverride = new Map(); // id -> true(collapsed)/false(open)
function saleIsCollapsed(s) {
  if (saleCollapseOverride.has(s.id)) return saleCollapseOverride.get(s.id);
  return s.state === 'processed';
}

function saleCard(s) {
  const card = document.createElement('div');
  card.className = 'sale-card state-' + s.state + (saleIsCollapsed(s) ? ' collapsed' : '');
  card.dataset.saleId = s.id;

  const badge = {
    pending: 'NEW', queued: 'QUEUED', processing: 'PROCESSING', processed: 'PROCESSED',
  }[s.state] || s.state;

  let meta = `From ${escapeHtml(s.employee)}`;
  if (s.target && s.target_id && s.target_id !== s.employee_id && s.state !== 'processing' && s.state !== 'processed') {
    meta += ` → ${escapeHtml(s.target)}`;
  }
  if (s.state === 'processing' || s.state === 'processed') {
    // Highlight the Processed/Processing label instead of leaving it muted grey.
    const lbl = s.state === 'processed' ? 'Processed' : 'Processing';
    meta += ` · <span class="sale-state-lbl ${s.state}">${lbl}</span> by ${escapeHtml(s.claimed_name || '—')}`;
    // Response time highlighted (not muted) so it stands out at a glance.
    if (s.response_secs != null) meta += ` · <span class="sale-resp${s.late ? ' late' : ''}">responded ${s.response_secs}s${s.late ? ' (late)' : ''}</span>`;
  }

  const waitCd = (until) => `<span class="sale-wait-cd" data-until="${escapeHtml(until || '')}"></span>`;

  let controls = '';
  if (s.state === 'pending' && s.can_claim && s.my_wait_until) {
    controls = `<div class="sale-actions">
        <span class="muted">You said wait · back in</span> ${waitCd(s.my_wait_until)}
        <button class="sale-btn process" data-act="processing">Process now</button>
      </div>`;
  } else if (s.state === 'pending' && s.can_claim) {
    controls = `<div class="sale-actions">
        <button class="sale-btn process" data-act="processing">Processing</button>
        <div class="wait-seg" data-secs="30">
          <button type="button" data-secs="30" class="active">30s</button>
          <button type="button" data-secs="60">1 min</button>
        </div>
        <button class="sale-btn wait" data-act="wait">Wait${s.my_wait_count ? ' (' + s.my_wait_count + ')' : ''}</button>
        <span class="sale-countdown" data-disp="${escapeHtml(s.dispatched_at || '')}"></span>
      </div>`;
  } else if (s.state === 'pending' || s.state === 'queued') {
    // The dispatcher (or an onlooker) — no "respond now"; show wait/queue status.
    if (s.wait_until) {
      controls = `<div class="sale-actions"><span class="muted">${escapeHtml(s.target || 'Handler')} is on it · responding in</span> ${waitCd(s.wait_until)}</div>`;
    } else if (s.state === 'queued') {
      controls = `<div class="sale-actions"><span class="muted">Queued${s.target ? ' for ' + escapeHtml(s.target) : ''} — will prompt them once free.</span></div>`;
    } else {
      controls = `<div class="sale-actions"><span class="muted">Waiting for a response…</span></div>`;
    }
  } else if (s.state === 'processing' && s.can_process) {
    controls = `<div class="sale-actions"><button class="sale-btn done" data-act="processed">Mark processed</button></div>`;
  }

  // Admin routing: assign/reassign an open sale to a processor.
  let assignBlock = '';
  if (s.can_assign) {
    const opts = (convTakers || []).map((t) =>
      `<option value="${t.id}">${escapeHtml(t.name)}${t.status ? ' (' + t.status + ')' : ''}</option>`).join('');
    assignBlock = `<div class="sale-actions assign-row">
        <select class="assign-sel">${opts || '<option value="">(no processors)</option>'}</select>
        <button class="sale-btn assign" data-act="assign">Assign</button>
      </div>`;
  }

  card.innerHTML = `
    <div class="sale-top"><span class="sale-badge ${s.state}">${badge}</span>
      <span class="sale-meta">${meta}</span>
      <button class="sale-collapse" type="button" title="Collapse / expand" aria-label="Collapse or expand">▾</button></div>
    <div class="sale-body">${renderBody(s.body)}</div>
    ${controls}
    ${assignBlock}`;

  // Collapse/expand: click the chevron OR the top bar (but not the action buttons).
  const toggle = (e) => {
    if (e && e.target && e.target.closest('.sale-btn, .assign-sel, .wait-seg, button:not(.sale-collapse)')) return;
    const nowCollapsed = !card.classList.contains('collapsed');
    card.classList.toggle('collapsed', nowCollapsed);
    saleCollapseOverride.set(s.id, nowCollapsed);
  };
  const cbtn = card.querySelector('.sale-collapse');
  if (cbtn) cbtn.addEventListener('click', (e) => { e.stopPropagation(); toggle(e); });
  const top = card.querySelector('.sale-top');
  if (top) top.addEventListener('click', toggle);

  card.querySelectorAll('.sale-btn').forEach((b) => {
    b.addEventListener('click', async () => {
      const act = b.dataset.act;
      let secs, pid;
      if (act === 'wait') {
        const seg = b.parentNode.querySelector('.wait-seg');
        secs = seg ? Number(seg.dataset.secs) : 30;
      }
      if (act === 'assign') {
        const sel = b.parentNode.querySelector('.assign-sel');
        pid = sel ? Number(sel.value) : 0;
        if (!pid) return;
      }
      b.disabled = true;
      const res = await window.portal.saleAction(s.id, act, secs, pid);
      if (act === 'processing' && res && !res.ok && res.result === 'taken') {
        showWarn('That sale was just taken or reassigned.');
      }
      loadConversation(false);
    });
  });
  return card;
}

function tickCountdowns() {
  // Response SLA (takers only): 30s from dispatch, then "respond now".
  document.querySelectorAll('.sale-countdown').forEach((el) => {
    const disp = el.dataset.disp;
    if (!disp) { el.textContent = ''; return; }
    const elapsed = (Date.now() + serverSkew - Date.parse(disp.replace(' ', 'T'))) / 1000;
    const remain = Math.ceil(30 - elapsed);
    if (remain > 0) { el.textContent = `${remain}s`; el.className = 'sale-countdown'; }
    else { el.textContent = 'respond now'; el.className = 'sale-countdown overdue'; }
  });
  // Wait countdown (both sides): live count down to a snooze expiry.
  document.querySelectorAll('.sale-wait-cd').forEach((el) => {
    const until = el.dataset.until;
    if (!until) { el.textContent = ''; return; }
    const remain = Math.ceil((Date.parse(until.replace(' ', 'T')) - (Date.now() + serverSkew)) / 1000);
    if (remain > 0) { el.textContent = `${remain}s`; el.className = 'sale-wait-cd'; }
    else { el.textContent = 'now'; el.className = 'sale-wait-cd done'; }
  });
}

// ---- Messages ----
let directPollBusy = false;
async function loadConversation(scroll) {
  if (!chatActive) return;
  if (chatPanel.hidden) return; // panel closed — don't mark messages read in the background
  if (directPollBusy) return; // prevent overlapping polls appending a message twice
  directPollBusy = true;
  const convoId = chatActive.id;
  let res;
  try {
    res = await window.portal.chatMessages(convoId, lastMsgId);
  } finally {
    directPollBusy = false;
  }
  if (!res || !res.ok) return;
  if (!chatActive || chatActive.id !== convoId) return; // conversation changed mid-poll

  serverSkew = res.serverNow ? (Date.parse(res.serverNow.replace(' ', 'T')) - Date.now()) : serverSkew;
  if (res.me) { myRole = res.me.role; if (res.me.work_status) myWorkStatus = res.me.work_status; }
  convTakers = res.takers || [];
  renderSales(res.sales || []);
  updateWorkToggle();
  updateSaleHint(chatActive);

  const box = document.getElementById('chat-messages');
  let incoming = 0;
  for (const m of res.messages) {
    lastMsgId = Math.max(lastMsgId, m.id);
    if (!m.mine && !scroll) incoming++;

    const day = fmtDay(m.created_at);
    if (day && day !== lastMsgDate) {
      lastMsgDate = day;
      const sep = document.createElement('div');
      sep.className = 'chat-day';
      sep.innerHTML = `<span>${escapeHtml(day)}</span>`;
      box.appendChild(sep);
      lastSenderMine = null;
    }

    const grouped = lastSenderMine === m.mine;
    lastSenderMine = m.mine;

    const row = document.createElement('div');
    row.className = 'msg ' + (m.mine ? 'mine' : 'theirs') + (grouped ? ' grouped' : '');
    row.dataset.mid = m.id;
    // Read-receipt tick on my own messages (single = sent, double = seen).
    const tick = m.mine ? `<span class="msg-tick" aria-hidden="true">✓</span>` : '';
    const metaHtml = `<span class="msg-time">${escapeHtml(fmtTime(m.created_at))}</span>${tick}`;
    if (m.kind === 'voice') {
      const dur = (m.voice && m.voice.dur) ? m.voice.dur : 0;
      row.innerHTML =
        `<div class="bubble voice" data-vid="${m.id}">` +
          `<button class="vn-play" aria-label="Play voice note">▶</button>` +
          `<div class="vn-seek"><div class="vn-track"><div class="vn-prog"></div></div><div class="vn-thumb"></div></div>` +
          `<button class="vn-speed" aria-label="Playback speed" hidden>1×</button>` +
          `<span class="vn-dur">${escapeHtml(fmtDur(dur))}</span>` +
          `<audio class="vn-audio" preload="none"></audio>` +
          metaHtml +
        `</div>`;
    } else {
      row.innerHTML = `<div class="bubble">${renderBody(m.body)}${metaHtml}</div>`;
    }
    // Admin-only delete control on the admin's own bubbles (hidden via CSS for
    // non-admins; the .chat-admin class on the container reveals it on hover).
    if (m.mine) {
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'msg-del';
      del.title = 'Delete for everyone';
      del.setAttribute('aria-label', 'Delete message');
      del.innerHTML =
        '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" ' +
        'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
        '<path d="M3 6h18"/><path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2"/>' +
        '<path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/>' +
        '<line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/></svg>';
      row.appendChild(del);
    }
    box.appendChild(row);
  }

  // Only admins get the delete affordance.
  box.classList.toggle('chat-admin', myRole === 'admin');

  // Silently drop any bubble an admin deleted-for-everyone (no tombstone shown).
  if (Array.isArray(res.deleted) && res.deleted.length) {
    for (const did of res.deleted) {
      const gone = box.querySelector(`.msg[data-mid="${did}"]`);
      if (gone) gone.remove();
    }
  }

  applyReadReceipts(res.readUpTo || 0);
  showPeerActivity(res.peerActivity || '');
  if (incoming > 0) notifyIncoming(chatActive.full_name || chatActive.username || 'New message', '');
  if (res.messages.length || scroll) box.scrollTop = box.scrollHeight;
}

// Light up every own-message bubble with id <= readUpTo as "seen" (double tick).
let lastReadUpTo = 0;
function applyReadReceipts(readUpTo) {
  if (readUpTo < lastReadUpTo) return; // never walk a receipt backwards
  lastReadUpTo = readUpTo;
  const box = document.getElementById('chat-messages');
  if (!box) return;
  box.querySelectorAll('.msg.mine').forEach((row) => {
    const mid = parseInt(row.dataset.mid || '0', 10);
    const tick = row.querySelector('.msg-tick');
    if (!tick) return;
    const seen = mid > 0 && mid <= readUpTo;
    tick.textContent = seen ? '✓✓' : '✓';
    tick.classList.toggle('seen', seen);
  });
}

// Enter sends, Shift+Enter inserts a new line. Textarea grows with content.
const chatTextEl = document.getElementById('chat-text');
function autoGrowChat() { chatTextEl.style.height = 'auto'; chatTextEl.style.height = Math.min(110, chatTextEl.scrollHeight) + 'px'; }
chatTextEl.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    document.getElementById('chat-form').requestSubmit();
  }
});
chatTextEl.addEventListener('input', autoGrowChat);

// "Show/Hide processed" toggle in the conversation header: reveal or hide the
// processed sale cards (which appear collapsed) without re-fetching.
const saleProcBtn = document.getElementById('sale-processed-toggle');
if (saleProcBtn) saleProcBtn.addEventListener('click', () => {
  showProcessedSales = !showProcessedSales;
  lastSalesSig = ''; // force a rebuild
  renderSales(lastSalesArr);
});

// #sale button: insert the tag automatically so employees don't type it.
document.getElementById('sale-compose-btn').addEventListener('click', () => {
  const t = chatTextEl.value.trimStart();
  if (!/^#sale\b/i.test(t)) {
    chatTextEl.value = '#sale ' + (t ? t : '');
  }
  chatTextEl.focus();
  const end = chatTextEl.value.length;
  try { chatTextEl.setSelectionRange(end, end); } catch (_) {}
  autoGrowChat();
});

// Deliver a text message and surface the same feedback for both the composer and
// the quick-reply bubbles.
async function deliverChatText(text) {
  if (!text || !chatActive) return;
  stopTypingSignal(); // message going out → no longer "typing"
  const res = await window.portal.chatSend(chatActive.id, text);
  if (res && res.ok) {
    loadConversation(true); // shows the new message, or the new sale card if #sale
  } else if (res && res.busy) {
    showMsgToast('Processor busy', (res.target || 'That processor') + ' is busy right now — send this sale to an admin instead.');
  } else if (res && res.error === 'not_taker') {
    showMsgToast('Can’t send sale', '#sale can only be sent to a processor or an admin.');
  } else if (res && !res.ok) {
    showMsgToast('Not sent', 'Your message could not be sent. Please try again.');
  }
}
document.getElementById('chat-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = document.getElementById('chat-text');
  const text = input.value.trim();
  if (!text || !chatActive) return;
  input.value = '';
  autoGrowChat();
  updateComposerMode(); // box is empty again → bring the mic back
  await deliverChatText(text);
});

// ---- Voice notes (WhatsApp-style) ----------------------------------------
function fmtDur(secs) {
  secs = Math.max(0, Math.round(secs || 0));
  const m = Math.floor(secs / 60), s = secs % 60;
  return m + ':' + String(s).padStart(2, '0');
}

// Show mic when the text box is empty, send (➤) when there's something to send.
const micBtn = document.getElementById('chat-mic');
function updateComposerMode() {
  const hasText = chatTextEl.value.trim().length > 0;
  const send = document.querySelector('.chat-send');
  if (micBtn) micBtn.hidden = hasText;
  if (send) send.hidden = !hasText;
}
chatTextEl.addEventListener('input', updateComposerMode);
updateComposerMode();

// ---- Quick replies (saved canned messages) -------------------------------
const QR_MAX = 5;
function qrKey() { return 'quickReplies:' + (loggedInUser || '_'); }
function loadQuickReplies() {
  try {
    const a = JSON.parse(localStorage.getItem(qrKey()) || '[]');
    return Array.isArray(a) ? a.filter((s) => typeof s === 'string' && s.trim()).slice(0, QR_MAX) : [];
  } catch (_) { return []; }
}
function saveQuickReplies(arr) {
  const clean = (arr || []).map((s) => String(s || '').trim()).filter(Boolean).slice(0, QR_MAX);
  try { localStorage.setItem(qrKey(), JSON.stringify(clean)); } catch (_) {}
  return clean;
}

// Editor popover (manage up to 5).
const qrManageBtn = document.getElementById('qr-manage');
const qrEditor = document.getElementById('qr-editor');
const qrInputsWrap = document.getElementById('qr-inputs');
function buildQrEditor() {
  const vals = loadQuickReplies();
  let html = '';
  for (let i = 0; i < QR_MAX; i++) {
    html += `<input type="text" class="qr-input" maxlength="300" placeholder="Quick reply ${i + 1}" value="${escapeHtml(vals[i] || '')}">`;
  }
  if (qrInputsWrap) qrInputsWrap.innerHTML = html;
}
function openQrEditor() { buildQrEditor(); if (qrEditor) qrEditor.hidden = false; hideQuickBubbles(); }
function closeQrEditor() { if (qrEditor) qrEditor.hidden = true; }
if (qrManageBtn) qrManageBtn.addEventListener('click', () => { (qrEditor && qrEditor.hidden) ? openQrEditor() : closeQrEditor(); });
const qrSaveBtn = document.getElementById('qr-save');
const qrCancelBtn = document.getElementById('qr-cancel');
if (qrCancelBtn) qrCancelBtn.addEventListener('click', closeQrEditor);
if (qrSaveBtn) qrSaveBtn.addEventListener('click', () => {
  saveQuickReplies(Array.from(qrInputsWrap.querySelectorAll('.qr-input')).map((el) => el.value));
  closeQrEditor();
  showMsgToast('Saved', 'Your quick replies are updated.');
});

// Bubble strip above the composer.
const quickRepliesBox = document.getElementById('quick-replies');
function hideQuickBubbles() { if (quickRepliesBox) { quickRepliesBox.hidden = true; quickRepliesBox.innerHTML = ''; } }
function showQuickBubbles() {
  if (!quickRepliesBox || !chatActive) return;
  const list = loadQuickReplies();
  if (!list.length) { hideQuickBubbles(); return; }
  quickRepliesBox.innerHTML = '<div class="qr-label">Quick replies · tap to send</div>' +
    list.map((t) => `<button type="button" class="qr-bubble">${escapeHtml(t)}</button>`).join('');
  quickRepliesBox.hidden = false;
}
// Once a suggestion is sent, the panel stays dismissed until the box is clicked again.
let qrDismissed = false;
function refreshQuickBubbles() {
  if (qrDismissed) { hideQuickBubbles(); return; }
  if (qrEditor && !qrEditor.hidden) { hideQuickBubbles(); return; }
  const focused = document.activeElement === chatTextEl;
  const empty = chatTextEl.value.trim() === '';
  if (focused && empty) showQuickBubbles(); else hideQuickBubbles();
}
// Opening is click-only: auto-focus on opening a chat must NOT pop the panel, so
// there is deliberately no 'focus' opener. A real click in the box opens it.
chatTextEl.addEventListener('click', () => { qrDismissed = false; refreshQuickBubbles(); });
chatTextEl.addEventListener('input', refreshQuickBubbles);
chatTextEl.addEventListener('blur', () => setTimeout(hideQuickBubbles, 120));
if (quickRepliesBox) {
  // mousedown-preventDefault keeps the textarea focused so blur doesn't race the click.
  quickRepliesBox.addEventListener('mousedown', (e) => { if (e.target.closest('.qr-bubble')) e.preventDefault(); });
  quickRepliesBox.addEventListener('click', (e) => {
    const b = e.target.closest('.qr-bubble'); if (!b) return;
    const text = b.textContent;
    qrDismissed = true;       // close the whole panel immediately…
    hideQuickBubbles();       // …it reopens only on the next click in the box
    deliverChatText(text);
  });
}

// ---- Typing / recording presence ----------------------------------------
const peerActEl = document.getElementById('chat-peer-activity');
const chatRoleEl = document.getElementById('chat-with-role');
function showPeerActivity(state) {
  if (!peerActEl) return;
  const label = state === 'typing' ? 'typing…' : state === 'recording' ? 'recording audio…' : '';
  peerActEl.textContent = label;
  peerActEl.hidden = !label;
  if (chatRoleEl) chatRoleEl.hidden = !!label; // the activity line replaces the role line
}
// Outgoing signal, throttled: re-send typing/recording at most every 2.5s to keep
// the peer's 6s window alive; always send a change and 'idle' immediately.
let lastActState = '', lastActSent = 0, typingIdleTimer = null;
function sendActivity(state) {
  if (!chatActive) return;
  const now = Date.now();
  if (state === lastActState && state !== 'idle' && (now - lastActSent) < 2500) return;
  lastActState = state; lastActSent = now;
  try { window.portal.chatActivity(chatActive.id, state); } catch (_) {}
}
function signalTyping() {
  if (!chatActive) return;
  sendActivity('typing');
  if (typingIdleTimer) clearTimeout(typingIdleTimer);
  typingIdleTimer = setTimeout(() => sendActivity('idle'), 3500); // went quiet
}
function stopTypingSignal() { if (typingIdleTimer) { clearTimeout(typingIdleTimer); typingIdleTimer = null; } sendActivity('idle'); }
chatTextEl.addEventListener('input', () => { if (chatTextEl.value.trim()) signalTyping(); });

// Live mic waveform while recording (WhatsApp-style scrolling bars).
const WAVE_BARS = 44;
let waveCtx = null, waveAnalyser = null, waveRAF = null, waveBars = [], waveHeights = [];
function startWaveform(stream) {
  const waveEl = document.getElementById('rec-wave');
  if (!waveEl || !stream) return;
  waveEl.innerHTML = ''; waveBars = []; waveHeights = new Array(WAVE_BARS).fill(2);
  for (let i = 0; i < WAVE_BARS; i++) { const b = document.createElement('span'); b.className = 'rec-wave-bar'; waveEl.appendChild(b); waveBars.push(b); }
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    waveCtx = new AC();
    const src = waveCtx.createMediaStreamSource(stream);
    waveAnalyser = waveCtx.createAnalyser();
    waveAnalyser.fftSize = 512;
    src.connect(waveAnalyser);
  } catch (_) { waveCtx = null; return; }
  const data = new Uint8Array(waveAnalyser.fftSize);
  let last = 0;
  const tick = (ts) => {
    waveRAF = requestAnimationFrame(tick);
    if (ts - last < 80) return; // ~12 new bars/sec
    last = ts;
    waveAnalyser.getByteTimeDomainData(data);
    let peak = 0;
    for (let i = 0; i < data.length; i++) { const v = Math.abs(data[i] - 128) / 128; if (v > peak) peak = v; }
    const h = Math.max(2, Math.min(18, Math.round(peak * 24)));
    waveHeights.push(h); waveHeights.shift();
    for (let i = 0; i < waveBars.length; i++) waveBars[i].style.height = waveHeights[i] + 'px';
  };
  waveRAF = requestAnimationFrame(tick);
}
function stopWaveform() {
  if (waveRAF) { cancelAnimationFrame(waveRAF); waveRAF = null; }
  if (waveCtx) { try { waveCtx.close(); } catch (_) {} waveCtx = null; }
  waveAnalyser = null;
  const waveEl = document.getElementById('rec-wave');
  if (waveEl) waveEl.innerHTML = '';
}

// --- Recording ---
// Flow:  idle --mic--> recording --pause--> preview(listen) --send/trash-->
//        recording --send--> upload ;  recording/preview --trash--> idle.
let mediaRec = null, recChunks = [], recStream = null, recTimer = null, recStart = 0, recMime = '';
let recStopMode = 'cancel';                 // what onRecStop should do: send | preview | cancel
let prevBlob = null, prevDur = 0, prevUrl = '', prevAudio = null; // the reviewable recording
const REC_MAX_SECS = 600;

function pickRecMime() {
  const cands = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4'];
  if (window.MediaRecorder && MediaRecorder.isTypeSupported) {
    for (const t of cands) { try { if (MediaRecorder.isTypeSupported(t)) return t; } catch (_) {} }
  }
  return '';
}
// view: 'recording' | 'preview' | 'hidden'
function setRecView(view) {
  const bar = document.getElementById('chat-recbar');
  const form = document.getElementById('chat-form');
  if (form) form.hidden = (view !== 'hidden');
  if (bar) bar.hidden = (view === 'hidden');
  if (view === 'hidden') return;
  const rec = view === 'recording';
  const show = (id, on) => { const el = document.getElementById(id); if (el) el.hidden = !on; };
  show('rec-dot', rec);
  show('rec-pause', rec);
  show('rec-hint', rec);
  show('rec-wave', rec);
  show('rec-play', !rec);
  show('rec-prog', !rec);
}
function cleanupRecStream() {
  if (recStream) { try { recStream.getTracks().forEach((t) => t.stop()); } catch (_) {} recStream = null; }
}
function updateRecTime() {
  const el = document.getElementById('rec-time');
  const elapsed = (Date.now() - recStart) / 1000;
  if (el) el.textContent = fmtDur(elapsed);
  if (elapsed >= REC_MAX_SECS) stopRec('send'); // auto-send at the cap
}
async function startRec() {
  if (!chatActive || mediaRec) return;
  discardPreview();
  try {
    recStream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (e) {
    showMsgToast('Microphone blocked', 'Allow microphone access to record a voice note.');
    return;
  }
  recMime = pickRecMime();
  recChunks = [];
  recStopMode = 'cancel';
  try { mediaRec = new MediaRecorder(recStream, recMime ? { mimeType: recMime } : undefined); }
  catch (e) { try { mediaRec = new MediaRecorder(recStream); } catch (_) { mediaRec = null; } }
  if (!mediaRec) { cleanupRecStream(); showMsgToast('Can’t record', 'Voice recording is not available here.'); return; }
  mediaRec.ondataavailable = (ev) => { if (ev.data && ev.data.size) recChunks.push(ev.data); };
  mediaRec.onstop = onRecStop;
  mediaRec.start();
  recStart = Date.now();
  const t = document.getElementById('rec-time'); if (t) t.textContent = '0:00';
  setRecView('recording');
  startWaveform(recStream);
  sendActivity('recording');
  recTimer = setInterval(updateRecTime, 250);
}
// mode: 'send' (upload now) | 'preview' (stop to review) | 'cancel' (discard)
function stopRec(mode) {
  recStopMode = mode;
  if (recTimer) { clearInterval(recTimer); recTimer = null; }
  if (mediaRec && mediaRec.state !== 'inactive') { try { mediaRec.stop(); } catch (_) {} }
  else { stopWaveform(); setRecView('hidden'); cleanupRecStream(); sendActivity('idle'); }
}
async function onRecStop() {
  if (recTimer) { clearInterval(recTimer); recTimer = null; }
  stopWaveform();
  sendActivity('idle');
  const dur = Math.round((Date.now() - recStart) / 1000);
  const chunks = recChunks; recChunks = [];
  const type = (mediaRec && mediaRec.mimeType) || recMime || 'audio/webm';
  const mode = recStopMode;
  mediaRec = null;
  cleanupRecStream();

  if (mode === 'cancel') { setRecView('hidden'); return; }
  if (!chunks.length || dur < 1) { setRecView('hidden'); showMsgToast('Too short', 'Hold to record a little longer.'); return; }
  const blob = new Blob(chunks, { type });

  if (mode === 'preview') {
    // Stage the recording for review: show the preview bar with a play button.
    prevBlob = blob; prevDur = dur;
    try { prevUrl = URL.createObjectURL(blob); } catch (_) { prevUrl = ''; }
    prevAudio = prevUrl ? new Audio(prevUrl) : null;
    wirePreviewAudio();
    const t = document.getElementById('rec-time'); if (t) t.textContent = fmtDur(dur);
    const f = document.getElementById('rec-prog-fill'); if (f) f.style.width = '0%';
    setRecView('preview');
    return;
  }
  // mode === 'send'
  setRecView('hidden');
  await uploadVoice(blob, blob.type || type, dur);
}
function wirePreviewAudio() {
  if (!prevAudio) return;
  const playBtn = document.getElementById('rec-play');
  const fill = document.getElementById('rec-prog-fill');
  const timeEl = document.getElementById('rec-time');
  prevAudio.addEventListener('play', () => { if (playBtn) playBtn.textContent = '⏸'; });
  prevAudio.addEventListener('pause', () => { if (playBtn) playBtn.textContent = '▶'; });
  prevAudio.addEventListener('timeupdate', () => {
    const total = (isFinite(prevAudio.duration) && prevAudio.duration > 0) ? prevAudio.duration : prevDur;
    if (fill && total) fill.style.width = Math.min(100, (prevAudio.currentTime / total) * 100) + '%';
    if (timeEl) timeEl.textContent = fmtDur(Math.max(0, (total || 0) - prevAudio.currentTime));
  });
  prevAudio.addEventListener('ended', () => {
    if (playBtn) playBtn.textContent = '▶';
    if (fill) fill.style.width = '0%';
    if (timeEl) timeEl.textContent = fmtDur(prevDur);
  });
}
function togglePreviewPlay() {
  if (!prevAudio) return;
  if (prevAudio.paused) { stopAllVoiceExcept(null); try { prevAudio.play(); } catch (_) {} }
  else prevAudio.pause();
}
function discardPreview() {
  if (prevAudio) { try { prevAudio.pause(); } catch (_) {} }
  if (prevUrl) { try { URL.revokeObjectURL(prevUrl); } catch (_) {} }
  prevAudio = null; prevUrl = ''; prevBlob = null; prevDur = 0;
}
async function uploadVoice(blob, type, dur) {
  if (!chatActive) return;
  let b64 = '';
  try { b64 = await blobToB64(blob); } catch (_) { showMsgToast('Not sent', 'Could not read the recording.'); return; }
  const res = await window.portal.chatVoiceSend(chatActive.id, b64, type, dur);
  if (res && res.ok) loadConversation(true);
  else if (res && res.error === 'too_large') showMsgToast('Too long', 'That voice note is too large to send.');
  else showMsgToast('Not sent', 'Your voice note could not be sent. Please try again.');
}
function blobToB64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => { const s = String(r.result || ''); const i = s.indexOf(','); resolve(i >= 0 ? s.slice(i + 1) : s); };
    r.onerror = reject;
    r.readAsDataURL(blob);
  });
}
// Trash: discard whatever is in flight and return to the composer (ready to re-record).
function trashRecording() {
  if (mediaRec) { stopRec('cancel'); }
  else { discardPreview(); setRecView('hidden'); }
}
// Send: from recording, stop-and-send; from preview, upload the reviewed clip.
async function sendRecording() {
  if (mediaRec) { stopRec('send'); return; }
  if (prevBlob) {
    const blob = prevBlob, dur = prevDur, type = prevBlob.type || 'audio/webm';
    discardPreview(); setRecView('hidden');
    await uploadVoice(blob, type, dur);
  }
}

if (micBtn) micBtn.addEventListener('click', () => { if (!mediaRec && !prevBlob) startRec(); });
const recPauseBtn = document.getElementById('rec-pause');
const recPlayBtn = document.getElementById('rec-play');
const recSendBtn = document.getElementById('rec-send');
const recCancelBtn = document.getElementById('rec-cancel');
if (recPauseBtn) recPauseBtn.addEventListener('click', () => stopRec('preview')); // pause -> review
if (recPlayBtn) recPlayBtn.addEventListener('click', togglePreviewPlay);
if (recSendBtn) recSendBtn.addEventListener('click', sendRecording);
if (recCancelBtn) recCancelBtn.addEventListener('click', trashRecording);
// Seek within the review clip by clicking/dragging its progress bar.
const recProgEl = document.getElementById('rec-prog');
if (recProgEl) recProgEl.addEventListener('pointerdown', (e) => {
  if (!prevAudio) return;
  const apply = (clientX) => {
    const r = recProgEl.getBoundingClientRect();
    let ratio = (clientX - r.left) / r.width;
    ratio = Math.max(0, Math.min(1, ratio));
    const total = (isFinite(prevAudio.duration) && prevAudio.duration > 0) ? prevAudio.duration : prevDur;
    if (total) prevAudio.currentTime = ratio * total;
  };
  apply(e.clientX);
  const move = (ev) => apply(ev.clientX);
  const up = () => { document.removeEventListener('pointermove', move); document.removeEventListener('pointerup', up); };
  document.addEventListener('pointermove', move);
  document.addEventListener('pointerup', up);
});

// --- Playback (lazy: fetch bytes on first play, cache a blob URL per note) ---
function stopAllVoiceExcept(keep) {
  document.querySelectorAll('.vn-audio').forEach((a) => {
    if (a !== keep && !a.paused) { try { a.pause(); } catch (_) {} }
  });
  if (prevAudio && prevAudio !== keep && !prevAudio.paused) { try { prevAudio.pause(); } catch (_) {} }
}
const VOICE_RATES = [1, 1.5, 2];
// Total length: webm/opus blobs from MediaRecorder often report duration=Infinity
// until fully seeked, so fall back to the server-stored seconds (on audio.dataset.dur).
function voiceTotal(audio) {
  const d = audio.duration;
  if (isFinite(d) && d > 0) return d;
  return parseFloat(audio.dataset.dur || '0') || 0;
}
function updateVoiceUi(audio, bubble) {
  const t = voiceTotal(audio);
  const prog = bubble.querySelector('.vn-prog');
  const thumb = bubble.querySelector('.vn-thumb');
  const durEl = bubble.querySelector('.vn-dur');
  const ratio = t ? Math.min(1, audio.currentTime / t) : 0;
  if (prog) prog.style.width = (ratio * 100) + '%';
  if (thumb) thumb.style.left = (ratio * 100) + '%';
  // Count down the remaining time while playing; show full length when idle at start.
  if (durEl) durEl.textContent = fmtDur((audio.currentTime > 0) ? Math.max(0, (t || 0) - audio.currentTime) : t);
}
function wireVoiceAudio(audio, bubble, metaDur) {
  audio.dataset.dur = String(metaDur || 0);
  audio.playbackRate = parseFloat(audio.dataset.rate || '1');
  const playBtn = bubble.querySelector('.vn-play');
  audio.addEventListener('play', () => { if (playBtn) playBtn.textContent = '⏸'; });
  audio.addEventListener('pause', () => { if (playBtn) playBtn.textContent = '▶'; });
  audio.addEventListener('timeupdate', () => updateVoiceUi(audio, bubble));
  audio.addEventListener('ended', () => {
    if (playBtn) playBtn.textContent = '▶';
    audio.currentTime = 0;
    updateVoiceUi(audio, bubble);
  });
}
// Fetch the audio once and wire it up; returns the <audio> or null.
async function ensureVoiceLoaded(bubble) {
  const audio = bubble.querySelector('.vn-audio');
  const id = bubble.dataset.vid;
  if (!audio || !id) return null;
  if (audio.dataset.loaded) return audio;
  if (audio.dataset.loading) return null;
  audio.dataset.loading = '1';
  const playBtn = bubble.querySelector('.vn-play');
  if (playBtn) playBtn.textContent = '…';
  const res = await window.portal.chatVoiceGet(id);
  audio.removeAttribute('data-loading');
  if (!res || !res.ok || !res.b64) { if (playBtn) playBtn.textContent = '▶'; showMsgToast('Can’t play', 'This voice note could not be loaded.'); return null; }
  try {
    const bin = atob(res.b64);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    audio.src = URL.createObjectURL(new Blob([arr], { type: res.mime || 'audio/webm' }));
    audio.dataset.loaded = '1';
    wireVoiceAudio(audio, bubble, res.dur || 0);
    const sp = bubble.querySelector('.vn-speed'); if (sp) sp.hidden = false; // reveal speed pill
    return audio;
  } catch (_) { if (playBtn) playBtn.textContent = '▶'; showMsgToast('Can’t play', 'This voice note could not be decoded.'); return null; }
}
function cycleVoiceSpeed(bubble) {
  const audio = bubble.querySelector('.vn-audio');
  const btn = bubble.querySelector('.vn-speed');
  if (!audio) return;
  const cur = parseFloat(audio.dataset.rate || '1');
  const next = VOICE_RATES[(VOICE_RATES.indexOf(cur) + 1 + VOICE_RATES.length) % VOICE_RATES.length];
  audio.dataset.rate = String(next);
  audio.playbackRate = next;
  if (btn) btn.textContent = (next % 1 === 0 ? String(next) : String(next)) + '×';
}
const chatMsgBox = document.getElementById('chat-messages');
if (chatMsgBox) {
  // Admin-only "delete for everyone": removes the admin's own message with no
  // tombstone. Server enforces admin role + ownership; the deleted id comes back
  // in the poll's `deleted` list so the recipient's open view drops the bubble too.
  chatMsgBox.addEventListener('click', async (e) => {
    const delBtn = e.target.closest('.msg-del');
    if (!delBtn) return;
    if (myRole !== 'admin') return;
    const row = delBtn.closest('.msg');
    const mid = row && parseInt(row.dataset.mid || '0', 10);
    if (!mid) return;
    // In-app confirm (NOT native confirm(), which blurs the kiosk window and leaves
    // the chat + exit-password inputs locked).
    const ok = await appConfirm('Delete this message for everyone? This can’t be undone.',
      { title: 'Delete message', ok: 'Delete', cancel: 'Cancel' });
    if (!ok) return;
    delBtn.disabled = true;
    try {
      const res = await window.portal.chatDelete(mid);
      if (res && res.ok) { if (row) row.remove(); }
      else { delBtn.disabled = false; showMsgToast('Not deleted', 'The message could not be deleted.'); }
    } catch (_) { delBtn.disabled = false; showMsgToast('Not deleted', 'The message could not be deleted.'); }
  });
  // Play / pause and speed toggle.
  chatMsgBox.addEventListener('click', async (e) => {
    const bubble = e.target.closest('.bubble.voice');
    if (!bubble) return;
    if (e.target.closest('.vn-speed')) { cycleVoiceSpeed(bubble); return; }
    if (e.target.closest('.vn-play')) {
      const audio = await ensureVoiceLoaded(bubble);
      if (!audio) return;
      if (audio.paused) { stopAllVoiceExcept(audio); try { await audio.play(); } catch (_) {} }
      else audio.pause();
    }
  });
  // Seek by click or drag anywhere on the slider.
  chatMsgBox.addEventListener('pointerdown', async (e) => {
    const seek = e.target.closest('.vn-seek');
    if (!seek) return;
    const bubble = seek.closest('.bubble.voice');
    if (!bubble) return;
    e.preventDefault();
    const audio = await ensureVoiceLoaded(bubble);
    if (!audio) return;
    const apply = (clientX) => {
      const r = seek.getBoundingClientRect();
      let ratio = (clientX - r.left) / r.width;
      ratio = Math.max(0, Math.min(1, ratio));
      const t = voiceTotal(audio);
      if (t) { audio.currentTime = ratio * t; updateVoiceUi(audio, bubble); }
    };
    apply(e.clientX);
    const move = (ev) => apply(ev.clientX);
    const up = () => { document.removeEventListener('pointermove', move); document.removeEventListener('pointerup', up); };
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', up);
  });
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
