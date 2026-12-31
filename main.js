const { app, BrowserWindow, session, ipcMain, Menu, clipboard, desktopCapturer, webContents, MessageChannelMain, powerMonitor } = require('electron');
const path = require('path');
const { exec, execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const { SipPhone } = require('./native/sip-core.js'); // native UDP SIP/RTP softphone
const { InboundPhone } = require('./native/inbound-core.js'); // inbound ACD leg (registers to our queue service)

// QUIC (HTTP/3 over UDP) can bypass or stall against an HTTP proxy, which makes
// Google/reCAPTCHA hang ("just loading") when browsing through a proxy. Force all
// traffic onto TCP so the proxy handles every request.
app.commandLine.appendSwitch('disable-quic');

// NOTE: we deliberately DO NOT set `disable-blink-features=AutomationControlled`.
// It was added to dodge an old YouTube false-positive, back when the browser still
// had the Edge-UA / Electron-leak fingerprint we have since cleaned up. But that
// flag is the signature stealth-automation tools use, and advanced bot managers
// (Akamai, which fronts Allstate) specifically flag browsers that have DISABLED it,
// because a real browser never does — it was making the portal look MORE automated
// than the plain test browser, which passes Allstate. Electron's navigator.webdriver
// is already `false` without this flag, so removing it costs nothing and drops the
// stealth signature. (If a site ever throws a real automation wall, fix the
// fingerprint, don't re-add this flag.)

// NOTE: we deliberately DO NOT set the global `force-webrtc-ip-handling-policy`
// command-line switch. The work session already applies
// setWebRTCIPHandlingPolicy('disable_non_proxied_udp') (see applyProxy) — exactly
// what the standalone test browser does and all that's needed to keep the real IP
// off WebRTC. The extra global force is non-standard, fights the session-level
// policy (CreepJS showed WebRTC still leaking the LAN IP with both set), and is
// another way the portal's engine looked different from the test browser that works.

// Windows 11 aggressively marks background/occluded windows as hidden and
// suspends their rendering, which makes webContents.capturePage() come back BLACK
// — so admin live-screen supervision never loads on some Win11 machines even
// though it works elsewhere. Disabling the native occlusion calculation keeps the
// window rendering so the monitoring capture always has real pixels.
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');

// Enable SharedArrayBuffer in the renderer. The portal loads over file:// (not a
// cross-origin-isolated origin), so Chromium would otherwise gate SAB off. This
// switch re-enables it WITHOUT requiring COOP/COEP cross-origin isolation — which
// matters because isolation (COEP: require-corp) would block the embedded browser's
// cross-origin resources and break agents' web pages. SAB lets us hand inbound call
// audio to the speaker worklet through shared memory, off the busy renderer main
// thread — the fix for the intermittent playback distortion.
//
// *** 0.9.131 DIAGNOSTIC: temporarily DISABLED. ***
// This switch exposes SharedArrayBuffer inside every embedded webview page AND its
// cross-origin iframes even though they are NOT crossOriginIsolated — a combination
// that is impossible in real Chrome and a hard Akamai/Allstate bot signal. Akamai
// runs its sensor in an iframe, where our top-frame SAB-hide never reaches. The
// standalone proxy-test browser (which works on Allstate) does NOT set this switch.
// Turning it off here is the decisive test: if Allstate + the on-page chat work with
// it off, SAB-in-iframe was the cause, and SAB is restored for the phones via a
// renderer-only isolation path (so it never leaks to webview pages). Inbound call
// audio may distort while this is off.
app.commandLine.appendSwitch('enable-features', 'SharedArrayBuffer');

// Global default UA for EVERY context — the main frame AND Web/Service Workers.
// Electron's default UA embeds "Electron/<v>" and the app name
// ("employee-portal/<v>"). A page's workers KEEP that default even when the session
// UA is overridden, so reCAPTCHA — which runs inside a Web Worker — read the real
// Electron UA while the main page claimed to be a browser. That main-vs-worker UA
// contradiction (and the literal word "Electron") is a hard bot signal and was the
// cause of Google's CAPTCHA that real Chrome never hit on the same IP. Setting
// userAgentFallback makes workers inherit the same clean Chrome UA, so every context
// reports one identity. Must be set before any content is created.
app.userAgentFallback =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  `Chrome/${String(process.versions.chrome || '126.0.0.0').split('.')[0]}.0.0.0 Safari/537.36`;

// Absolute path to the preload injected into every embedded-browser page.
// Enforces clipboard isolation before any page script runs.
const WEBVIEW_PRELOAD = path.join(__dirname, 'renderer', 'webview-preload.js');

// --- Configuration ---------------------------------------------------------

// EDIT THIS to point at the PHP API on your VPS (must be HTTPS).
// Example: 'https://portal.yourdomain.com/api'
const API_BASE = process.env.PORTAL_API || 'https://employee-portal-server.publishsphere.online/api';

const SHIFT_HOURS = 8;

let mainWindow;

// The proxy for the current employee, received from the server at login.
let currentProxy = null;
// The proxy assigned at login, kept so the server flag can turn routing on/off.
let assignedProxy = null;
// Top-level host of the FOREGROUND browser tab, reported by the renderer. Used to
// proxy the whole context of a proxied site (its third-party chat/sensor domains
// included) instead of only the site's own domain — see applyProxy.
let activeSiteHost = '';

// The signed-in session token, kept in the main process for monitoring calls.
let currentToken = null;
let currentUsername = null; // who's logged in, so a crash report names the user

// Policy config (website lists + blocked/allowed apps) received at login.
let currentPolicy = { blocklist: [], allowlist: [], blockedApps: [], allowedApps: [] };
let currentPhone = null; // SIP softphone config for the signed-in user (or null)
function pushPhone() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    try { mainWindow.webContents.send('phone:config', currentPhone); } catch (_) {}
  }
}

let currentPhone2 = null; // second phone (UDP/eyeBeam trunk) config, or null
function pushPhone2() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    try { mainWindow.webContents.send('phone2:config', currentPhone2); } catch (_) {}
  }
}

let currentPhone3 = null; // third phone (second SignalWire trunk, WSS, no dialer), or null
function pushPhone3() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    try { mainWindow.webContents.send('phone3:config', currentPhone3); } catch (_) {}
  }
}

let currentInbound = null; // third phone — inbound ACD queue config, or null
function pushInbound() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    try { mainWindow.webContents.send('inbound:config', currentInbound); } catch (_) {}
  }
}

// Google Sheets assigned to the signed-in user. Names + ids only — the URL is
// NEVER kept here or sent to the renderer; it's resolved on demand via
// sheet_url.php (see the 'sheet:url' handler) so the processor never sees it.
let currentSheets = [];
function pushSheets() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    try { mainWindow.webContents.send('sheets:list', currentSheets); } catch (_) {}
  }
}

// Server-controlled enforcement flags. Defaults are safe (everything on) so the
// app is locked even before the first server response; the server can loosen or
// tighten any of these live via the poll below.
let currentFeatures = {
  clipboardLock: true, contentProtection: true, appBlocker: true,
  appBlockIntervalMs: 4000, websiteFilter: true, proxyEnabled: true, heartbeatMs: 45000,
  configPollMs: 15000, kioskFullscreen: false, alwaysOnTop: false,
  appMode: 'blocklist', // 'blocklist' = block listed; 'allowlist' = allow only listed
  preventMinimize: false, keepForeground: false, foregroundGraceMs: 5000,
};

// The portal's own install directory — every process running from here (the app
// and its Electron helpers) is always allowed, so allowlist mode never kills us.
const APP_DIR = path.dirname(process.execPath).toLowerCase();

// Handle for the config poll timer.
let configPollTimer = null;

// Auto-updater (optional dependency; absent in a plain dev run).
let autoUpdater = null;
try { ({ autoUpdater } = require('electron-updater')); } catch (_) { autoUpdater = null; }
let updateTimer = null;
let updateWired = false;
let appliedUpdate = { on: null, mins: null };
let isLoggedIn = false;        // set true after a successful login
let launchUpdatePending = false; // an update is downloading on the login screen

function sendUpdateStatus(status) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    try { mainWindow.webContents.send('update:status', status); } catch (_) {}
  }
}

// Wire the updater's event handlers exactly once.
function wireUpdater() {
  if (!autoUpdater || updateWired) return;
  updateWired = true;
  autoUpdater.autoDownload = true;
  autoUpdater.on('update-available', () => {
    if (!isLoggedIn) { launchUpdatePending = true; sendUpdateStatus('downloading'); }
  });
  autoUpdater.on('download-progress', (p) => {
    if (!isLoggedIn && mainWindow && !mainWindow.isDestroyed()) {
      try { mainWindow.webContents.send('update:progress', Math.max(0, Math.min(100, p.percent || 0))); } catch (_) {}
    }
  });
  autoUpdater.on('update-not-available', () => { if (!isLoggedIn) sendUpdateStatus('ready'); });
  autoUpdater.on('update-downloaded', () => {
    // Before login, ALWAYS install right away (update first, then let them log in).
    // After login, 'immediately' relaunches now; otherwise it installs on next quit.
    if (!isLoggedIn || currentFeatures.updateInstall === 'immediately') {
      sendUpdateStatus('installing');
      setTimeout(() => {
        let quit = false;
        app.once('before-quit', () => { quit = true; });
        try { autoUpdater.quitAndInstall(true, true); } catch (_) {}
        // If the installer can't actually run (e.g. an unsigned build blocked or
        // quarantined by Defender/SmartScreen), quitAndInstall fails silently and
        // the app keeps running. Don't trap the user on the login screen — release
        // the gate so they can sign in with the current version.
        setTimeout(() => { if (!quit && !isLoggedIn) sendUpdateStatus('ready'); }, 8000);
      }, 400);
    }
  });
  autoUpdater.on('error', () => { if (!isLoggedIn) sendUpdateStatus('ready'); });
}

// Pre-login check: the update feed (latest.yml) is a public static file, so this
// needs no token. If a newer build exists it downloads and installs before login.
function checkUpdatesAtLaunch() {
  if (!autoUpdater || !app.isPackaged) { sendUpdateStatus('ready'); return; }
  wireUpdater();
  autoUpdater.autoInstallOnAppQuit = true;
  sendUpdateStatus('checking');
  autoUpdater.checkForUpdates().catch(() => sendUpdateStatus('ready'));
}

// Server-controlled auto-update (post-login): re-checks on the admin-set interval
// and either installs on restart (safe) or relaunches immediately.
function applyAutoUpdate() {
  if (!autoUpdater || !app.isPackaged) return;
  wireUpdater();
  autoUpdater.autoInstallOnAppQuit = (currentFeatures.updateInstall !== 'immediately');

  // Only (re)schedule when on/off or interval changed — not on every config poll.
  const on = currentFeatures.autoUpdate === true;
  const mins = Math.max(15, Number(currentFeatures.updateCheckMin) || 180);
  if (appliedUpdate.on === on && appliedUpdate.mins === mins) return;
  appliedUpdate = { on, mins };

  if (updateTimer) { clearInterval(updateTimer); updateTimer = null; }
  if (on) {
    const check = () => autoUpdater.checkForUpdates().catch(() => {});
    check();
    updateTimer = setInterval(check, mins * 60 * 1000);
  }
}

// Exit gating: only active after login, and only if the employee has an exit password.
let gateExit = false;
let allowClose = false;
let allowMinimizeOnce = false;
let adminMinimized = false; // admin intentionally minimized — suppress the keep-foreground pull-back

// When the portal lost focus (ms epoch), used to report how long it was away.
let awaySince = 0;

// Shift end as a local-clock timestamp (ms), sent by the renderer which already
// reconciles it against the server clock. After this, closing needs no password.
let currentShiftEndMs = 0;
function shiftEnded() { return currentShiftEndMs > 0 && Date.now() >= currentShiftEndMs; }

// In-app ("internal") clipboard. Copy/cut inside the portal stores text here
// instead of the OS clipboard, and paste reads from here — so copy/paste works
// INSIDE the portal, but nothing crosses to or from other apps.
let internalClip = '';

// Clipboard history (most-recent first) so an agent can copy several things and
// paste any one of them. Captures copies made anywhere in the app.
let clipHistory = [];
const CLIP_HISTORY_MAX = 25;
function addClip(text) {
  text = String(text || '');
  if (!text.trim()) return;
  clipHistory = clipHistory.filter((t) => t !== text);
  clipHistory.unshift(text);
  if (clipHistory.length > CLIP_HISTORY_MAX) clipHistory.length = CLIP_HISTORY_MAX;
}

// Poll the OS clipboard while focused so copies made by websites (copy buttons
// using navigator.clipboard / execCommand, which don't fire our copy handler)
// also land in the history. Our own writes are deduped by addClip.
let clipWatchTimer = null;
let lastOsClip = '';
function startClipWatch() {
  if (clipWatchTimer) return;
  clipWatchTimer = setInterval(() => {
    if (currentFeatures.clipboardLock === false) return;
    try {
      const t = clipboard.readText();
      if (t && t !== lastOsClip) { lastOsClip = t; internalClip = t; addClip(t); }
    } catch (_) {}
  }, 1000);
}

// Turn ON Windows Clipboard History (Win+V) so agents can keep several copied
// items and paste any one — replacing the in-app clipboard panel. Best-effort.
function enableWinClipboardHistory() {
  if (process.platform !== 'win32') return;
  try {
    execFile('reg', ['add', 'HKCU\\Software\\Microsoft\\Clipboard', '/v', 'EnableClipboardHistory',
      '/t', 'REG_DWORD', '/d', '1', '/f'], { windowsHide: true }, () => {});
  } catch (_) {}
}

// Clear the Windows clipboard AND its Win+V history — called before the app
// exits so nothing an agent copied lingers on the machine afterwards.
function clearWinClipboard() {
  return new Promise((resolve) => {
    try { clipboard.clear(); } catch (_) {}
    if (process.platform !== 'win32') return resolve();
    const ps =
      'Add-Type -AssemblyName System.Runtime.WindowsRuntime | Out-Null; ' +
      '[Windows.ApplicationModel.DataTransfer.Clipboard,Windows.ApplicationModel.DataTransfer,ContentType=WindowsRuntime] | Out-Null; ' +
      'try { [Windows.ApplicationModel.DataTransfer.Clipboard]::ClearHistory() | Out-Null } catch {}; ' +
      'try { [Windows.ApplicationModel.DataTransfer.Clipboard]::Clear() | Out-Null } catch {}';
    try {
      execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps],
        { windowsHide: true, timeout: 4000 }, () => resolve());
    } catch (_) { resolve(); }
  });
}

// App-blocking interval handle.
let appBlockTimer = null;

// Small helper for authenticated API calls from the main process.
async function apiCall(path, method = 'POST', payload = null, timeoutMs = 15000) {
  const headers = {};
  if (currentToken) headers['X-Auth-Token'] = currentToken;
  if (payload) headers['Content-Type'] = 'application/json';
  // Hard timeout via AbortController. A bare fetch() has NO timeout, so a stalled
  // connection (server accepts but never replies on a flaky link) leaves the await
  // pending FOREVER. That is fatal for the self-gating capture loops: they set a
  // busy flag before awaiting the frame POST and clear it in finally — a request
  // that never settles wedges the busy flag true, so the loop stops capturing for
  // the whole session and the viewer is stuck on "Waiting for the screen…". The
  // abort guarantees every apiCall settles, so finally always runs.
  const ctl = new AbortController();
  const timer = setTimeout(() => { try { ctl.abort(); } catch (_) {} }, timeoutMs);
  try {
    const res = await fetch(`${API_BASE}/${path}`, {
      method,
      headers,
      body: payload ? JSON.stringify(payload) : undefined,
      signal: ctl.signal,
    });
    return res.json().catch(() => ({}));
  } catch (_) {
    // Network error / timeout (e.g. ERR_CONNECTION_RESET on a flaky agent link, or
    // the abort above). Never let it bubble up as an unhandled rejection — that was
    // tripping the crash handler and destabilizing the app on poor connections.
    // Callers treat {} as "no data" and simply retry on the next poll.
    return {};
  } finally {
    clearTimeout(timer);
  }
}

// ---- Background network speed test (admin-triggered) ----------------------
// Polls the server for a pending request for THIS logged-in agent; when one is
// found, runs the test (Cloudflare throughput + UDP latency/jitter/loss to the
// VPS) silently and posts the result back. No UI — the agent isn't interrupted.
const speedtest = require('./native/speedtest');
const SPEEDTEST_UDP = {
  host: process.env.PORTAL_SPEEDTEST_HOST || '156.67.103.184',
  port: parseInt(process.env.PORTAL_SPEEDTEST_PORT || '40400', 10),
};
let speedtestBusy = false;
async function speedtestPoll() {
  if (!isLoggedIn || !currentToken || speedtestBusy) return;
  const r = await apiCall('speedtest_poll.php', 'GET');
  if (!r || !r.run) return;
  speedtestBusy = true;
  try {
    const m = await speedtest.runSpeedTest({ udpHost: SPEEDTEST_UDP.host, udpPort: SPEEDTEST_UDP.port });
    await apiCall('speedtest_result.php', 'POST', m, 20000);
  } catch (_) {} finally { speedtestBusy = false; }
}
setInterval(speedtestPoll, 15000);

// capturePage() with a hard timeout. Electron's capturePage usually settles, but
// on some GPU/compositor states it can hang; in a self-gating capture loop that
// wedges the busy flag forever (see apiCall's note). Racing it against a timer
// guarantees the await settles so the loop's finally always clears the flag.
function capturePageTimed(win, ms) {
  return Promise.race([
    win.webContents.capturePage(),
    new Promise((_, reject) => setTimeout(() => reject(new Error('capturePage timeout')), ms)),
  ]);
}

// Normalize a site list to bare lower-case domains (drop scheme/path/www).
function cleanProxyDomains(list) {
  return (Array.isArray(list) ? list : [])
    .map((s) => String(s || '').trim().toLowerCase())
    .map((s) => s.replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/^www\./, ''))
    .filter(Boolean);
}

// Does host equal a listed domain or a subdomain of one?
function hostMatchesList(host, sites) {
  host = String(host || '').toLowerCase();
  if (!host) return false;
  return (sites || []).some((d) =>
    host === d || (host.length > d.length && host.slice(-d.length - 1) === '.' + d));
}

// Search engines always ride the REAL connection, in every proxy mode: the shared
// proxy IP trips their "unusual traffic" bot-gate (the CAPTCHA you hit when
// searching), and plain searching shouldn't burn the proxy. Opening an actual site
// from a result still applies the proxy (that navigation changes the foreground host).
const SEARCH_HOSTS = [
  'google.', 'bing.com', 'duckduckgo.com', 'yahoo.com', 'search.yahoo.com',
  'yandex.', 'ecosia.org', 'search.brave.com', 'startpage.com', 'baidu.com',
];
function isSearchHost(host) {
  host = String(host || '').toLowerCase().replace(/^www\./, '');
  if (!host) return false;
  if (/(^|\.)google(\.[a-z]{2,3}){1,2}$/i.test(host)) return true; // google.com, google.co.uk, …
  if (/(^|\.)yandex\.[a-z]{2,3}$/i.test(host)) return true;
  return SEARCH_HOSTS.some((d) => d.endsWith('.') ? host.startsWith(d) || host.indexOf('.' + d) >= 0
    : (host === d || host.endsWith('.' + d)));
}

// Build a PAC that decides every request BY ITS OWN HOST, evaluated by Chromium at request
// time. Because it's per-request (not a reactive session switch tied to the foreground
// tab), even the FIRST request of a fresh navigation is routed correctly — fixing the
// "first load shows my real IP, refresh shows the proxy IP" leak that made US sites flag us.
//   all        — everything through the proxy (including Google search)
//   allowlist  — ONLY the listed sites (and subdomains) through the proxy; rest direct
//   blocklist  — the listed sites (and subdomains) DIRECT; everything else through the proxy
// Only localhost / loopback / plain hostnames are ever direct.
function buildProxyPac(mode, sites, proxyRules) {
  const P = '"PROXY ' + proxyRules + '"';
  const head =
    'function FindProxyForURL(url, host){' +
      'host=(host||"").toLowerCase();' +
      'if(host.lastIndexOf("www.",0)===0)host=host.slice(4);' +
      'if(host==="localhost"||host==="[::1]"||/^127\\./.test(host)||host.indexOf(".")===-1)return "DIRECT";' +
      'function inList(h){var s=' + JSON.stringify(sites || []) + ';' +
        'for(var i=0;i<s.length;i++){var d=String(s[i]).replace(/\\.$/,"");' +
        'if(d&&(h===d||(h.length>d.length&&h.slice(-d.length-1)==="."+d)))return true;}return false;}';
  let body;
  if (mode === 'allowlist' && sites && sites.length) body = 'return inList(host)?' + P + ':"DIRECT";';
  else if (mode === 'blocklist' && sites && sites.length) body = 'return inList(host)?"DIRECT":' + P + ';';
  else body = 'return ' + P + ';'; // 'all' (or a list-less allow/block list → proxy everything)
  return head + body + '}';
}

async function applyProxy(proxy) {
  const workSession = session.fromPartition('persist:work');
  if (!proxy || !proxy.host) {
    currentProxy = null;
    await workSession.setProxy({ proxyRules: 'direct://' });
    return;
  }
  currentProxy = proxy;
  const mode = currentFeatures.proxyMode || 'all';
  const sites = cleanProxyDomains(currentFeatures.proxySites);
  const proxyRules = `${proxy.host}:${proxy.port}`;
  // One static per-request PAC for every mode — no reactive, foreground-dependent
  // re-apply, so there is no window where the first requests leak the real IP.
  const pac = buildProxyPac(mode, sites, proxyRules);
  await workSession.setProxy({
    mode: 'pac_script',
    pacScript: 'data:application/x-ns-proxy-autoconfig;base64,' + Buffer.from(pac).toString('base64'),
  });
}

function setZoom(wc, delta) {
  try { wc.setZoomLevel(Math.max(-3, Math.min(5, (wc.getZoomLevel() || 0) + delta))); } catch (_) {}
}

// A normal browser right-click menu for the embedded browser.
function showBrowserContextMenu(wc, params) {
  const isGuest = !mainWindow || wc !== mainWindow.webContents;
  const items = [];
  if (params.linkURL) {
    items.push({ label: 'Open link in new tab', click: () => { if (mainWindow) mainWindow.webContents.send('nav:external', params.linkURL); } });
    items.push({ label: 'Copy link address', click: () => { try { clipboard.writeText(params.linkURL); } catch (_) {} } });
    items.push({ type: 'separator' });
  }
  if (params.mediaType === 'image' && params.srcURL) {
    items.push({ label: 'Copy image address', click: () => { try { clipboard.writeText(params.srcURL); } catch (_) {} } });
    items.push({ type: 'separator' });
  }
  if (params.isEditable) {
    items.push({ label: 'Cut', enabled: !!params.selectionText, click: () => wc.cut() });
    items.push({ label: 'Copy', enabled: !!params.selectionText, click: () => wc.copy() });
    items.push({ label: 'Paste', enabled: params.editFlags && params.editFlags.canPaste, click: () => wc.paste() });
    items.push({ label: 'Select all', click: () => wc.selectAll() });
  } else if (params.selectionText) {
    items.push({ label: 'Copy', click: () => wc.copy() });
    items.push({ label: 'Select all', click: () => wc.selectAll() });
  } else if (isGuest) {
    items.push({ label: 'Back', enabled: wc.canGoBack(), click: () => wc.goBack() });
    items.push({ label: 'Forward', enabled: wc.canGoForward(), click: () => wc.goForward() });
    items.push({ label: 'Reload', click: () => wc.reload() });
    items.push({ type: 'separator' });
    items.push({ label: 'Select all', click: () => wc.selectAll() });
  }
  if (!items.length) return;
  try {
    const win = BrowserWindow.fromWebContents(wc) || mainWindow;
    Menu.buildFromTemplate(items).popup({ window: win });
  } catch (_) {}
}

// Close the clipboard escape hatches on any webContents (the portal chrome
// and the embedded browser alike).
function lockWebContents(wc) {
  if (!wc) return;

  // 1) Right-click menu — a normal browser context menu (Back/Forward/Reload,
  //    Cut/Copy/Paste, Copy link, Open link in new tab). No "Inspect".
  wc.on('context-menu', (e, params) => { showBrowserContextMenu(wc, params); });

  // 2) Keyboard shortcuts. DevTools, Print and PrintScreen are always swallowed.
  //    Copy/Cut/Paste/Select-All pass through to the page. Find (Ctrl+F) and zoom
  //    (Ctrl +/-/0) are handled here like a normal browser.
  wc.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown') return;
    const key = (input.key || '').toLowerCase();
    const mod = input.control || input.meta;
    const devtools = key === 'f12' || (mod && input.shift && ['i', 'j', 'c'].includes(key));
    const other = key === 'printscreen' || (mod && key === 'p'); // screenshot / print
    if (devtools || other) { e.preventDefault(); return; }

    const isGuest = !mainWindow || wc !== mainWindow.webContents;
    if (!isGuest) return;
    if (mod && (key === '=' || key === '+')) { e.preventDefault(); setZoom(wc, 0.5); }
    else if (mod && key === '-') { e.preventDefault(); setZoom(wc, -0.5); }
    else if (mod && key === '0') { e.preventDefault(); try { wc.setZoomLevel(0); } catch (_) {} }
    else if (mod && key === 'f') { e.preventDefault(); if (mainWindow) mainWindow.webContents.send('find:open'); }
    else if (key === 'escape') { if (mainWindow) mainWindow.webContents.send('find:close'); }
  });

  // 3) Popups:
  //    - A normal http(s) popup/target=_blank link → open it as a new in-app tab
  //      (keeps everything inside the locked, proxied browser).
  //    - A blank/named popup (about:blank, "") → a form that posts INTO a popup
  //      window. Denying it makes window.open() return null and the submission
  //      silently fails (spinner flashes and dies). Allow it as a controlled
  //      child window on the SAME locked, proxied session so the post completes.
  wc.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      if (mainWindow) mainWindow.webContents.send('nav:external', url);
      return { action: 'deny' };
    }
    return {
      action: 'allow',
      overrideBrowserWindowOptions: {
        width: 520, height: 640, minimizable: false, maximizable: false,
        autoHideMenuBar: true, backgroundColor: '#ffffff',
        webPreferences: {
          partition: 'persist:work',   // same proxied session + permissions
          preload: WEBVIEW_PRELOAD,
          contextIsolation: true, nodeIntegration: false, sandbox: false, // standard isolated realm (matches webview; Aura needs it)
          devTools: false,
        },
      },
    };
  });

  // Lock any child popup window the same way as the main browser.
  wc.on('did-create-window', (childWin) => {
    try {
      childWin.setContentProtection(true);
      childWin.setMenuBarVisibility(false);
      lockWebContents(childWin.webContents);
    } catch (_) {}
  });

  // 4) Belt-and-suspenders: never let DevTools actually open.
  wc.on('devtools-opened', () => wc.closeDevTools());
}

// ---- Last-resort main-process crash guards --------------------------------
// Electron closes the ENTIRE app on any unhandled main-process exception. With
// no guard, a single bad value in ONE user's data could take their whole portal
// down with no trace ("app closes completely"). Catch it, record it (to a local
// file AND the server portal log), and keep running — so the app survives and we
// can see exactly what threw instead of guessing.
let lastCrashReportAt = 0;
function crashInfo(kind, msg) {
  const safe = (fn) => { try { return fn(); } catch (_) { return ''; } };
  return {
    kind: String(kind || ''),
    error: String(msg || '').slice(0, 16000),
    version: safe(() => app.getVersion()),
    platform: process.platform + ' ' + safe(() => os.release()),
    hostname: safe(() => os.hostname()),
    osUser: safe(() => os.userInfo().username),
    appUser: currentUsername || '',
    at: new Date().toISOString(),
  };
}
// Send a crash report straight to the server over a token-free endpoint, so it
// arrives even when the crash happened before login or killed the session.
function postCrash(info) {
  try {
    fetch(API_BASE + '/clientlog.php', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(info),
    }).catch(() => {});
  } catch (_) {}
}
function logCrash(kind, err) {
  const msg = (err && (err.stack || err.message)) ? (err.stack || err.message) : String(err);
  try { console.error('[' + kind + ']', msg); } catch (_) {}
  // Local backup copy — survives a hard crash that kills us before the POST flushes;
  // it's uploaded on the next startup (flushPendingCrashes).
  try { fs.appendFileSync(path.join(app.getPath('userData'), 'portal-crash.log'),
        new Date().toISOString() + ' [' + kind + '] ' + msg + '\n'); } catch (_) {}
  const now = Date.now();
  if (now - lastCrashReportAt < 2000) return; // throttle bursts
  lastCrashReportAt = now;
  postCrash(crashInfo(kind, msg));
}
process.on('uncaughtException', (err) => logCrash('uncaughtException', err));
process.on('unhandledRejection', (reason) => logCrash('unhandledRejection', reason));
// A GPU/utility child-process crash (a common cause of "the app just closed") —
// JS try/catch can't see these, so report them here.
try { app.on('child-process-gone', (_e, d) => logCrash('child-process-gone', (d && (d.type + '/' + d.reason + ' code=' + d.exitCode)) || 'unknown')); } catch (_) {}

// On startup, upload any crash lines saved locally by a previous run that died
// before its live report could flush — then clear the file so we don't resend.
function flushPendingCrashes() {
  try {
    const p = path.join(app.getPath('userData'), 'portal-crash.log');
    if (!fs.existsSync(p)) return;
    const txt = fs.readFileSync(p, 'utf8');
    if (txt && txt.trim()) postCrash(crashInfo('recovered-on-startup', txt.slice(-16000)));
    fs.writeFileSync(p, ''); // clear after handing it off
  } catch (_) {}
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    backgroundColor: '#f1f3f4',
    show: false,              // show once ready, already full-screen
    fullscreen: true,         // fill the screen (hides the taskbar), like a game
    resizable: false,         // the window cannot be resized
    maximizable: false,
    minimizable: true,        // governed by the preventMinimize flag at runtime
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true, // enables the embedded <webview> browser
      devTools: false,  // no DevTools on the portal chrome (would bypass locks)
      spellcheck: false,
      backgroundThrottling: false, // keep rendering when backgrounded, so admin screen supervision never captures a frozen/black frame
    },
  });

  mainWindow.once('ready-to-show', () => { mainWindow.setFullScreen(true); mainWindow.show(); });

  // Screenshot / screen-record protection: the window shows up black in any
  // capture tool (Windows uses SetWindowDisplayAffinity under the hood).
  mainWindow.setContentProtection(true);

  // --- Clipboard isolation, main-process side -----------------------------
  // The webview preload blocks copy/paste/drag inside pages. These handlers
  // close the escape hatches that live outside the page: menu accelerators,
  // the native right-click menu, DevTools, and popup windows.
  lockWebContents(mainWindow.webContents);

  // Force the right settings onto the embedded browser and inject the
  // clipboard-lock preload before it loads anything.
  mainWindow.webContents.on('will-attach-webview', (_e, webPreferences) => {
    webPreferences.preload = WEBVIEW_PRELOAD;
    // contextIsolation is ON — Salesforce Lightning (Aura) only boots in a standard,
    // unmodified JS realm (this is the myentergy "blank page" fix). The preload leaves
    // Salesforce pages untouched; for other sites it injects its bot-fidelity shims
    // (SharedArrayBuffer hide, window.chrome) into the page's main world. The real-IP
    // leak that was flagging us is fixed separately in applyProxy (per-request PAC).
    webPreferences.contextIsolation = true;
    webPreferences.nodeIntegration = false;
    webPreferences.nodeIntegrationInSubFrames = false;
    webPreferences.sandbox = false; // so the preload can use ipcRenderer for the internal clipboard
    webPreferences.devTools = false;
    webPreferences.spellcheck = false;
  });

  // Once the embedded browser exists, lock it the same way as the chrome.
  mainWindow.webContents.on('did-attach-webview', (_e, guest) => {
    lockWebContents(guest);
    // The window's content protection already blacks out the webview region
    // in screen captures, so nothing extra is needed on the guest here.
  });

  // If the renderer dies or hangs, reload it instead of leaving a dead/blank
  // window — which also blanks the admin's live screen view. Capped so a
  // deterministic crash can't loop forever.
  let rendererReloads = [];
  mainWindow.webContents.on('render-process-gone', (_e, details) => {
    logCrash('render-process-gone', (details && details.reason) || 'unknown');
    const now = Date.now(); rendererReloads = rendererReloads.filter((t) => now - t < 60000);
    if (rendererReloads.length < 3) { rendererReloads.push(now); try { mainWindow.webContents.reload(); } catch (_) {} }
  });
  mainWindow.on('unresponsive', () => { logCrash('unresponsive', 'renderer hung'); try { mainWindow.webContents.reload(); } catch (_) {} });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  // --- Close gate: need the exit password DURING the shift; once the shift has
  //     ended the portal closes freely (no password). ---
  mainWindow.on('close', (e) => {
    if (allowClose || !gateExit || shiftEnded()) return;
    e.preventDefault();
    mainWindow.webContents.send('exit:request', 'close');
  });

  // --- Minimize: log it, optionally forbid it, else gate with the password ---
  mainWindow.on('minimize', () => {
    logEvent('app_minimized');
    // An admin minimize authorized via the exit password is always allowed — even when
    // preventMinimize is on for regular agents. (The app blocker keeps running, so only
    // the server-whitelisted apps are usable while minimized.)
    if (allowMinimizeOnce) { allowMinimizeOnce = false; return; }
    if (currentFeatures.preventMinimize) { mainWindow.restore(); return; }
    if (!gateExit) return;
    mainWindow.restore();
    mainWindow.webContents.send('exit:request', 'minimize');
  });
  mainWindow.on('restore', () => {
    logEvent('app_restored');
    adminMinimized = false; // back in the portal — resume normal keep-foreground behaviour
    // Re-lock minimizing to the current policy (an admin minimize may have temporarily
    // enabled it).
    try {
      const m = !currentFeatures.preventMinimize;
      mainWindow.setMinimizable(m);
      appliedWin.minimizable = m;
    } catch (_) {}
  });

  // Never let anything (F11, the OS) drop the portal out of full screen.
  mainWindow.on('leave-full-screen', () => {
    setTimeout(() => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      if (mainWindow.isMinimized()) return; // don't pull a (admin-)minimized window back up
      if (currentFeatures.kioskFullscreen) mainWindow.setKiosk(true);
      else mainWindow.setFullScreen(true);
    }, 50);
  });

  // --- Focus tracking: catch "sent to the background during duty" ---
  // Every time the portal loses focus we start a timer and log it; when it
  // comes back we log how long it was away. This is the record that answers
  // "it closed/minimized by mistake": the timestamps and durations are on the
  // server, not the employee's word.
  mainWindow.on('blur', () => {
    if (!currentToken) return;
    awaySince = Date.now();
    if (currentFeatures.keepForeground && !adminMinimized) scheduleForeground();
  });
  mainWindow.on('focus', () => {
    cancelForeground();
    if (!currentToken || !awaySince) return;
    const secs = Math.round((Date.now() - awaySince) / 1000);
    awaySince = 0;
    // One tidy record per away period; ignore sub-3s focus flickers.
    if (secs >= 3) logEvent('focus_gained', String(secs));
  });
}

// Small helper so window events log without repeating the try/catch.
function logEvent(type, meta = null) {
  if (!currentToken) return;
  apiCall('event.php', 'POST', { type, meta }).catch(() => {});
}

// --- Keep-foreground watchdog ----------------------------------------------
// If enabled, a window that loses focus is pulled back to the front after a
// short grace period (so a quick, legitimate glance elsewhere is tolerated but
// parking the portal in the background is not).
let foregroundTimer = null;
function scheduleForeground() {
  cancelForeground();
  if (adminMinimized) return; // admin stepped out on purpose — don't pull the window back
  const grace = Math.max(2000, Number(currentFeatures.foregroundGraceMs) || 5000);
  foregroundTimer = setTimeout(() => {
    if (!mainWindow || mainWindow.isDestroyed() || !currentToken) return;
    if (adminMinimized) return; // re-check: admin minimized during the grace window
    // If any window of OUR app currently has focus, the user is still inside the
    // portal — just in a child popup (an OAuth/payment window, a dialer widget,
    // etc.). Stealing focus here would yank the caret mid-typing and drop keys
    // across the whole app. Only force-foreground when the app is truly in the
    // background (no app window focused).
    try { if (BrowserWindow.getFocusedWindow()) return; } catch (_) {}
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    if (mainWindow.moveTop) mainWindow.moveTop();
    logEvent('forced_foreground');
  }, grace);
}
function cancelForeground() {
  if (foregroundTimer) { clearTimeout(foregroundTimer); foregroundTimer = null; }
}

// --- Website hard-block (network layer) ------------------------------------
function urlIsBlocked(url) {
  const u = String(url).toLowerCase();
  return (currentPolicy.blocklist || []).some((p) => p && u.includes(p));
}

function setupWebFilter() {
  const ws = session.fromPartition('persist:work');
  ws.webRequest.onBeforeRequest((details, cb) => {
    if (currentFeatures.websiteFilter === false) return cb({});
    if (details.resourceType === 'mainFrame' && urlIsBlocked(details.url)) {
      if (mainWindow) mainWindow.webContents.send('nav:blocked', details.url);
      return cb({ cancel: true });
    }
    cb({});
  });
}

// --- Blocked desktop apps (Windows) ----------------------------------------
//
// The old version ran `taskkill /IM chrome.exe`, which matches only the file
// name on disk — so an employee could rename chrome.exe to notes.exe and walk
// straight past it. This version enumerates every process together with the
// metadata baked into the executable (OriginalFilename, FileDescription,
// ProductName, CompanyName). Those fields come from the binary itself and do
// NOT change when the file is renamed, so "chrome" still matches a renamed
// Chrome. An admin can also pin a specific build by SHA-256 for binaries whose
// metadata has been stripped.

function startAppBlocker() {
  stopAppBlocker();
  if (process.platform !== 'win32') return; // process-killing is Windows-only here
  if (currentFeatures.appBlocker === false) return;
  const iv = Math.max(1000, Number(currentFeatures.appBlockIntervalMs) || 4000);
  appBlockTimer = setInterval(killBlockedApps, iv);
  killBlockedApps();
}
function stopAppBlocker() {
  if (appBlockTimer) { clearInterval(appBlockTimer); appBlockTimer = null; }
}

// Generic words that carry no identifying weight — stripped so "AdsPower
// Browser" is matched by its distinctive word ("adspower"), not by "browser"
// (which would also hit Chrome/Edge).
const STOPWORDS = new Set([
  'browser', 'app', 'application', 'desktop', 'portable', 'the', 'exe',
  'launcher', 'client', 'global', 'setup', 'installer', 'x64', 'x86',
]);

// Processes we must never kill, so a careless list entry can't take the machine
// down via an accidental substring hit.
const PROTECTED = new Set([
  'system', 'system idle process', 'registry', 'memory compression', 'smss',
  'csrss', 'wininit', 'winlogon', 'services', 'lsass', 'svchost', 'fontdrvhost',
  'dwm', 'explorer', 'conhost', 'taskhostw', 'ctfmon', 'sihost', 'runtimebroker',
  // Shell / desktop UI that owns windows — killing these harms the desktop.
  'startmenuexperiencehost', 'shellexperiencehost', 'searchhost', 'searchapp',
  'textinputhost', 'applicationframehost', 'lockapp', 'logonui', 'dllhost',
]);

// Split the admin's blocked-app list into word-matchers and SHA-256 hashes.
//   "chrome.exe"        -> match any process whose identity contains "chrome"
//   "adspower browser"  -> match processes containing "adspower"
//   "sha256:<64hex>"    -> match the exact binary by hash
function parseTokens(list) {
  const matchers = []; // each: { words: [...], raw: '...' }
  const hashes = [];
  for (const raw of (list || [])) {
    let t = String(raw || '').trim().toLowerCase().replace(/^"|"$/g, '');
    if (!t) continue;
    if (t.startsWith('sha256:')) t = t.slice(7);
    if (/^[0-9a-f]{64}$/.test(t)) { hashes.push(t); continue; }

    const cleaned = t.replace(/\.exe$/, '');
    const words = cleaned.split(/[\s_\-.]+/).filter((w) => w && !STOPWORDS.has(w));
    matchers.push({ words: words.length ? words : [cleaned], raw: cleaned });
  }
  return { matchers, hashes };
}

// Cheap SHA-256 with an mtime-keyed cache so we don't re-hash the same binary
// every tick.
const hashCache = new Map();
function fileSha256(p) {
  try {
    const st = fs.statSync(p);
    const hit = hashCache.get(p);
    if (hit && hit.mtimeMs === st.mtimeMs) return hit.sha256;
    const sha = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
    hashCache.set(p, { mtimeMs: st.mtimeMs, sha256: sha });
    return sha;
  } catch (_) { return null; }
}

// Enumerate processes via WMI (Win32_Process) for reliable path + command line
// even across sessions, pull each binary's embedded version info from disk, and
// collect window titles. All of these are things a simple rename can't scrub:
// OriginalFilename / ProductName / CompanyName live inside the .exe, and the
// window title and command line usually still name the real product.
// Reading embedded version info is the expensive part, so we skip it for the
// ~100 processes that live under C:\Windows (system stuff can't be the renamed
// AdsPower we're hunting), and read it only for user-launched binaries. That
// cuts the per-tick cost dramatically and keeps the UI responsive.
const PS_ENUM = [
  '$ErrorActionPreference="SilentlyContinue";',
  '$t=@{};Get-Process|?{$_.MainWindowTitle}|%{$t[[string]$_.Id]=$_.MainWindowTitle};',
  '$sr=$env:SystemRoot;',
  '$o=foreach($p in Get-CimInstance Win32_Process){',
  '$v=$null;if($p.ExecutablePath -and $p.ExecutablePath -notlike "$sr*"){try{$v=(Get-Item -LiteralPath $p.ExecutablePath).VersionInfo}catch{}}',
  '[pscustomobject]@{id=$p.ProcessId;name=$p.Name;path=$p.ExecutablePath;cmd=$p.CommandLine;',
  'orig=$v.OriginalFilename;desc=$v.FileDescription;prod=$v.ProductName;comp=$v.CompanyName;',
  'title=$t[[string]$p.ProcessId]}};',
  '$o|ConvertTo-Json -Compress',
].join('');

// Guard against overlapping runs: if a tick is still enumerating when the next
// fires, skip it so slow machines never pile up PowerShell processes.
let appScanBusy = false;

function killBlockedApps() {
  if (process.platform !== 'win32') return;
  if (currentFeatures.appBlocker === false) return;
  if (appScanBusy) return; // previous scan still running

  const allowlistMode = currentFeatures.appMode === 'allowlist';
  const block = parseTokens(currentPolicy.blockedApps);
  const allow = parseTokens(currentPolicy.allowedApps);

  // Nothing to do in blocklist mode with an empty list. Allowlist mode always
  // runs (it denies by default).
  if (!allowlistMode && !block.matchers.length && !block.hashes.length) return;

  appScanBusy = true;
  execFile(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', PS_ENUM],
    { windowsHide: true, maxBuffer: 32 * 1024 * 1024 },
    (err, stdout) => {
      appScanBusy = false;
      if (err || !stdout) return;
      let list;
      try { list = JSON.parse(stdout); } catch (_) { return; }
      if (!Array.isArray(list)) list = [list];

      for (const p of list) {
        if (!p || p.id === process.pid) continue;              // never kill ourselves
        const nm = String(p.name || '').toLowerCase().replace(/\.exe$/, '');
        if (PROTECTED.has(nm)) continue;                       // never kill core Windows
        const pathl = String(p.path || '').toLowerCase();

        // Everything we know about this process, lower-cased, as one haystack.
        const hay = [p.name, p.path, p.cmd, p.orig, p.desc, p.prod, p.comp, p.title]
          .filter(Boolean).join(' ').toLowerCase();

        const hashHit = (toks) =>
          toks.hashes.length && pathl && toks.hashes.includes(fileSha256(p.path) || '');
        const nameHit = (toks) => toks.matchers.some((m) => m.words.every((w) => hay.includes(w)));

        if (allowlistMode) {
          // DEFAULT-DENY: kill any user-facing app that isn't on the allowlist.
          // "User-facing" = it owns a visible window (has a title). Background
          // services (no window) are left alone so Windows keeps running, and
          // the shell/desktop processes above are protected. This is what lets
          // us close Notepad/Paint/etc. even though they live under C:\Windows.
          if (pathl && pathl.startsWith(APP_DIR)) continue;   // the portal + helpers
          const hasWindow = !!(p.title && String(p.title).trim());
          if (!hasWindow) continue;                            // invisible service
          const permitted = nameHit(allow) || hashHit(allow);
          if (!permitted) killPid(p.id, p.name || String(p.id));
        } else {
          // BLOCKLIST: kill only what matches the blocked list.
          if (nameHit(block) || hashHit(block)) killPid(p.id, p.name || String(p.id));
        }
      }
    }
  );
}

function killPid(pid, label) {
  // /T also terminates child processes (an anti-detect browser spawns several).
  execFile('taskkill', ['/F', '/T', '/PID', String(pid)], { windowsHide: true }, (err) => {
    if (!err) apiCall('event.php', 'POST', { type: 'app_killed', meta: label }).catch(() => {});
  });
}

// Remembers what window state we've actually applied, so we only touch the
// window when something CHANGES. Re-applying kiosk/fullscreen/always-on-top every
// config poll was making the window visibly "jerk" once a minute.
const appliedWin = { contentProtection: null, kiosk: null, alwaysOnTop: null, minimizable: null };
let appliedBlocker = { on: null, interval: null };
let appliedProxyKey = null;

// --- Apply server-controlled flags to the running app ----------------------
function applyFeatures(feat) {
  if (feat && typeof feat === 'object') currentFeatures = { ...currentFeatures, ...feat };

  if (mainWindow && !mainWindow.isDestroyed()) {
    const cp = currentFeatures.contentProtection !== false;
    if (appliedWin.contentProtection !== cp) {
      mainWindow.setContentProtection(cp);
      appliedWin.contentProtection = cp;
    }

    const kiosk = !!currentFeatures.kioskFullscreen;
    if (appliedWin.kiosk !== kiosk) {
      if (kiosk) { mainWindow.setKiosk(true); mainWindow.setMenuBarVisibility(false); }
      else if (mainWindow.isKiosk()) { mainWindow.setKiosk(false); }
      appliedWin.kiosk = kiosk;
      appliedWin.alwaysOnTop = null; // force the always-on-top below to re-evaluate
    }

    const aot = kiosk || !!currentFeatures.alwaysOnTop;
    if (appliedWin.alwaysOnTop !== aot) {
      mainWindow.setAlwaysOnTop(aot, kiosk ? 'screen-saver' : 'normal');
      appliedWin.alwaysOnTop = aot;
    }

    const minimizable = !currentFeatures.preventMinimize;
    if (appliedWin.minimizable !== minimizable) {
      mainWindow.setMinimizable(minimizable);
      appliedWin.minimizable = minimizable;
    }
  }
  if (!currentFeatures.keepForeground) cancelForeground();

  // Restart the app blocker only when its on/off or interval actually changed.
  const blockerOn = currentFeatures.appBlocker !== false;
  const blockerIv = Math.max(1000, Number(currentFeatures.appBlockIntervalMs) || 4000);
  if (appliedBlocker.on !== blockerOn || appliedBlocker.interval !== blockerIv) {
    appliedBlocker = { on: blockerOn, interval: blockerIv };
    if (!blockerOn) stopAppBlocker();
    else startAppBlocker();
  }

  // Proxy routing on/off (live). Off = browse directly, no proxy.
  const proxyOn = currentFeatures.proxyEnabled !== false;
  // Re-apply whenever on/off, mode, or the site list changes.
  const proxyKey = JSON.stringify([proxyOn, currentFeatures.proxyMode || 'all', currentFeatures.proxySites || []]);
  if (appliedProxyKey !== proxyKey) {
    appliedProxyKey = proxyKey;
    applyProxy(proxyOn ? assignedProxy : null).catch(() => {});
  }

  // Apply server-controlled auto-update settings.
  applyAutoUpdate();

  // Let the renderer know the current policy + flags (site lists, heartbeat).
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('policy:update', {
      policy: currentPolicy, features: currentFeatures,
    });
  }
}

// --- Poll the server so policy/flags change without a rebuild or re-login ---
function startConfigPoll() {
  stopConfigPoll();
  const iv = Math.max(8000, Number(currentFeatures.configPollMs) || 15000);
  configPollTimer = setInterval(async () => {
    if (!currentToken) return;
    try {
      const res = await apiCall('policy.php', 'GET');
      if (!res || !res.ok) return;
      if (res.policy) currentPolicy = res.policy;
      if (res.features) applyFeatures(res.features);
      else applyFeatures(null);
      // Phone config can be toggled live from the admin panel.
      const before = JSON.stringify(currentPhone);
      currentPhone = res.phone || null;
      if (JSON.stringify(currentPhone) !== before) pushPhone();
      // Second phone can also be toggled live from the admin panel.
      const before2 = JSON.stringify(currentPhone2);
      currentPhone2 = res.phone2 || null;
      if (JSON.stringify(currentPhone2) !== before2) pushPhone2();
      // Third phone (second SignalWire trunk) can also be toggled live.
      const before3 = JSON.stringify(currentPhone3);
      currentPhone3 = res.phone3 || null;
      if (JSON.stringify(currentPhone3) !== before3) pushPhone3();
      // Inbound ACD — can also be toggled live from the admin panel.
      const beforeIn = JSON.stringify(currentInbound);
      currentInbound = res.inbound || null;
      if (JSON.stringify(currentInbound) !== beforeIn) pushInbound();
      // Sheets can be added/removed/renamed live from the admin panel.
      const sheetsBefore = JSON.stringify(currentSheets);
      const nextSheets = Array.isArray(res.sheets) ? res.sheets : [];
      if (JSON.stringify(nextSheets) !== sheetsBefore) { currentSheets = nextSheets; pushSheets(); }
      // Live screen supervision: start/stop capturing when an admin is watching.
      setSupervising(!!res.supervised);
    } catch (_) { /* transient network error; try again next tick */ }
  }, iv);
}
function stopConfigPoll() {
  if (configPollTimer) { clearInterval(configPollTimer); configPollTimer = null; }
}

// ---- Admin "Quick out": the server can flag this agent to be force-logged-out. We poll
// for that flag and, when set, drop straight back to the login screen. ----
let forceLogoutTimer = null;
function startForceLogoutPoll() {
  stopForceLogoutPoll();
  forceLogoutTimer = setInterval(async () => {
    if (!currentToken) return;
    try {
      const res = await apiCall('force_logout.php', 'POST', { action: 'check' });
      if (res && res.ok && res.logout) doForceLogout();
    } catch (_) { /* transient network error; retry next tick */ }
  }, 8000);
}
function stopForceLogoutPoll() {
  if (forceLogoutTimer) { clearInterval(forceLogoutTimer); forceLogoutTimer = null; }
}
function doForceLogout() {
  // Same teardown as a normal logout, then tell the renderer to show the login screen.
  try { apiCall('logout.php', 'POST').catch(() => {}); } catch (_) {}
  currentToken = null;
  gateExit = false;
  isLoggedIn = false;
  stopAppBlocker();
  stopConfigPoll();
  stopSupervisePoll();
  stopAgentMonPoll();
  stopForceLogoutPoll();
  stopInactivityWatch();
  setSupervising(false);
  if (inboundPhone) { try { inboundPhone.stop(); } catch (_) {} inboundPhone = null; }
  currentInbound = null; pushInbound();
  if (mainWindow && !mainWindow.isDestroyed()) {
    try { mainWindow.webContents.send('auth:force-logout'); } catch (_) {}
  }
}

// ---- Inactivity watch: warn, then mark the agent "away" when there's no sign of work
// (no mouse/keyboard, no call, no audio/video) for the configured number of minutes. ----
const callBusy = { native: false, inbound: false };
function setCallBusy(which, ev) {
  if (ev === 'answered' || ev === 'incoming' || ev === 'ringing') callBusy[which] = true;
  else if (ev === 'ended' || ev === 'failed' || ev === 'registerFailed') callBusy[which] = false;
}
function isCallActive() { return callBusy.native || callBusy.inbound; }
function anyAudible() {
  try {
    const all = webContents.getAllWebContents();
    for (const wc of all) { try { if (!wc.isDestroyed() && wc.isCurrentlyAudible()) return true; } catch (_) {} }
  } catch (_) {}
  return false;
}
let idleCfgMinutes = 5; // admin-set threshold, refreshed from the server
function refreshIdleCfg() {
  apiCall('idle_away.php', 'POST', { action: 'getcfg' })
    .then((r) => { if (r && r.ok && Number(r.minutes) > 0) idleCfgMinutes = Number(r.minutes); })
    .catch(() => {});
}
function idleThresholdSec() {
  const m = Number(idleCfgMinutes);
  return Math.max(30, (isFinite(m) && m > 0 ? m : 5) * 60); // floor 30s
}
let inactivityTimer = null;
let inactivityWarnShown = false; // a warning is on screen, waiting for the user to ack
let inactivityTicks = 0;
function startInactivityWatch() {
  stopInactivityWatch();
  refreshIdleCfg();
  inactivityTimer = setInterval(() => {
    if (!currentToken || !isLoggedIn) return;
    if ((++inactivityTicks % 60) === 0) refreshIdleCfg(); // re-read the threshold ~every 2 min
    const busy = isCallActive() || anyAudible();
    if (inactivityWarnShown) {
      // While the warning is up, an incoming call / media means the agent is working
      // again — clear it so the overlay can never block a call.
      if (busy && mainWindow && !mainWindow.isDestroyed()) {
        inactivityWarnShown = false;
        try { mainWindow.webContents.send('inactivity:clear'); } catch (_) {}
      }
      return;
    }
    if (busy) return;
    const idle = powerMonitor.getSystemIdleTime(); // seconds since last mouse/keyboard
    if (idle >= idleThresholdSec()) {
      inactivityWarnShown = true;
      const startedAt = Date.now() - idle * 1000; // when activity actually stopped
      if (mainWindow && !mainWindow.isDestroyed()) {
        try { mainWindow.webContents.send('inactivity:warn', { startedAt }); } catch (_) {}
      }
    }
  }, 2000);
}
function stopInactivityWatch() {
  if (inactivityTimer) { clearInterval(inactivityTimer); inactivityTimer = null; }
  inactivityWarnShown = false;
}
// The renderer acks the warning: wasAway=false if pressed within 15s; wasAway=true if the
// 15s lapsed (the agent was marked away) and they have now returned and pressed the button.
ipcMain.on('inactivity:ack', (_e, data) => {
  inactivityWarnShown = false;
  try {
    if (data && data.wasAway && data.startedAt) {
      const secs = Math.max(1, Math.round((Date.now() - Number(data.startedAt)) / 1000));
      apiCall('idle_away.php', 'POST', {
        action: 'record',
        started_at: Math.round(Number(data.startedAt) / 1000),
        seconds: secs,
      }).catch(() => {});
    }
  } catch (_) {}
});

// ---- Live screen supervision (admin watches the agent's portal) ----
let supervising = false;
let superviseTimer = null;
function pushSuperviseState() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    try { mainWindow.webContents.send('supervise:state', supervising); } catch (_) {}
  }
}
// Self-scheduling capture loop: each frame waits for the previous POST to finish,
// so a slow upload can't pile up overlapping captures.
let captureBusy = false;
async function captureAndSend() {
  if (!supervising || captureBusy || !mainWindow || mainWindow.isDestroyed()) return;
  captureBusy = true;
  // The portal window is screenshot/record-protected (setContentProtection). On
  // Windows 11 that protection (WDA_EXCLUDEFROMCAPTURE) also blocks our OWN
  // monitoring capture — capturePage() returns black and the admin's view never
  // loads. Lift protection for just the instant of the capture, then immediately
  // restore it, so agents stay protected while live supervision still works.
  let lifted = false;
  try {
    if (appliedWin.contentProtection) { try { mainWindow.setContentProtection(false); lifted = true; } catch (_) {} }
    const img = await capturePageTimed(mainWindow, 5000);
    if (lifted) { try { mainWindow.setContentProtection(true); lifted = false; } catch (_) {} } // restore ASAP, before the slow JPEG/POST
    const sz = img.getSize();
    const frame = (sz.width > 1366) ? img.resize({ width: 1366 }) : img;
    const jpeg = frame.toJPEG(42); // Buffer
    const res = await apiCall('supervise_frame.php', 'POST', { frame: jpeg.toString('base64') });
    if (res && res.watching === false) setSupervising(false); // admin stopped watching
  } catch (_) { /* transient; next tick */ } finally {
    if (lifted && mainWindow && !mainWindow.isDestroyed()) { try { mainWindow.setContentProtection(true); } catch (_) {} } // never leave it off
    captureBusy = false;
  }
}

// Lightweight poll so capture starts within ~2s of an admin opening the viewer,
// without waiting for the slow config poll.
let supervisePollTimer = null;
function startSupervisePoll() {
  stopSupervisePoll();
  supervisePollTimer = setInterval(async () => {
    if (!currentToken) return;
    try { const r = await apiCall('supervise_poll.php', 'GET'); if (r && typeof r.supervised !== 'undefined') setSupervising(!!r.supervised); } catch (_) {}
  }, 2500);
}
function stopSupervisePoll() { if (supervisePollTimer) { clearInterval(supervisePollTimer); supervisePollTimer = null; } }

// ---- On-demand supervisor microphone monitoring (agent side) ----
// Poll whether a wallboard supervisor is listening to this agent and relay the flag
// to the renderer (agent-monitor.js), which captures the mic on its OWN channel and
// streams µ-law chunks back here to push to the server. Entirely independent of the
// SIP softphone — this path never touches inbound-core.js or any RTP code.
let agentMonPollTimer = null;
let agentMonLast = null;
function tellAgentMon(on) {
  on = !!on;
  if (on === agentMonLast) return;        // only signal the renderer on a change
  agentMonLast = on;
  if (mainWindow && !mainWindow.isDestroyed()) { try { mainWindow.webContents.send('agentmon:set', on); } catch (_) {} }
}
function startAgentMonPoll() {
  stopAgentMonPoll();
  agentMonPollTimer = setInterval(async () => {
    if (!currentToken) return;
    try { const r = await apiCall('agent_mon_poll.php', 'GET'); if (r && typeof r.monitored !== 'undefined') tellAgentMon(!!r.monitored); } catch (_) {}
  }, 2500);
}
function stopAgentMonPoll() {
  if (agentMonPollTimer) { clearInterval(agentMonPollTimer); agentMonPollTimer = null; }
  tellAgentMon(false);                    // make sure the renderer releases the mic
}
// The renderer streams base64 µ-law chunks here; we push them to the server. The
// push reply's `monitored` flag stops capture promptly when the supervisor leaves.
ipcMain.on('agentmon:chunk', async (_e, b64) => {
  if (!currentToken || typeof b64 !== 'string' || !b64) return;
  try {
    const res = await apiCall('agent_mon_push.php', 'POST', { audio: b64 });
    if (res && typeof res.monitored !== 'undefined') tellAgentMon(!!res.monitored);
  } catch (_) {}
});
// ---- Remote control: inject the admin's input into the portal / active webview ----
let superviseGeom = null;        // { vw, vh, wv:{id,x,y,w,h} } reported by the renderer
let superviseInputTimer = null;
let lastInjectTarget = null;     // webContents keyboard goes to (set by last click)
ipcMain.on('supervise:geom', (_e, g) => { superviseGeom = (g && typeof g === 'object') ? g : null; });

// Browser KeyboardEvent.key -> Electron sendInputEvent keyCode for special keys.
const EKEY = {
  Enter: 'Return', ' ': 'Space', Backspace: 'Backspace', Tab: 'Tab', Delete: 'Delete',
  Escape: 'Escape', ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
  Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown',
};
// Pick the webContents (main window chrome vs the active browser tab) under a point.
function superviseTargetFor(cx, cy) {
  const g = superviseGeom;
  if (g && g.wv && cx >= g.wv.x && cy >= g.wv.y && cx <= g.wv.x + g.wv.w && cy <= g.wv.y + g.wv.h) {
    try { const wc = webContents.fromId(g.wv.id); if (wc && !wc.isDestroyed()) return { wc, x: Math.round(cx - g.wv.x), y: Math.round(cy - g.wv.y) }; } catch (_) {}
  }
  return { wc: mainWindow.webContents, x: Math.round(cx), y: Math.round(cy) };
}
function injectSuperviseEvent(ev) {
  if (!ev || !mainWindow || mainWindow.isDestroyed()) return;
  const g = superviseGeom || {};
  let vw = g.vw, vh = g.vh;
  if (!vw || !vh) { try { const s = mainWindow.getContentSize(); vw = s[0]; vh = s[1]; } catch (_) { vw = 1280; vh = 800; } }
  const cx = (ev.x || 0) * vw, cy = (ev.y || 0) * vh;
  try {
    if (ev.t === 'm') { const g2 = superviseTargetFor(cx, cy); g2.wc.sendInputEvent({ type: 'mouseMove', x: g2.x, y: g2.y }); }
    else if (ev.t === 'd') { const g2 = superviseTargetFor(cx, cy); lastInjectTarget = g2.wc; try { g2.wc.focus(); } catch (_) {} g2.wc.sendInputEvent({ type: 'mouseDown', x: g2.x, y: g2.y, button: ev.b === 'right' ? 'right' : 'left', clickCount: ev.c || 1 }); }
    else if (ev.t === 'u') { const g2 = superviseTargetFor(cx, cy); g2.wc.sendInputEvent({ type: 'mouseUp', x: g2.x, y: g2.y, button: ev.b === 'right' ? 'right' : 'left', clickCount: ev.c || 1 }); }
    else if (ev.t === 'w') { const g2 = superviseTargetFor(cx, cy); g2.wc.sendInputEvent({ type: 'mouseWheel', x: g2.x, y: g2.y, deltaX: ev.dx || 0, deltaY: ev.dy || 0, canScroll: true }); }
    else if (ev.t === 'char') { const wc = lastInjectTarget && !lastInjectTarget.isDestroyed() ? lastInjectTarget : mainWindow.webContents; wc.sendInputEvent({ type: 'char', keyCode: String(ev.ch || '') }); }
    else if (ev.t === 'key') { const wc = lastInjectTarget && !lastInjectTarget.isDestroyed() ? lastInjectTarget : mainWindow.webContents; const kc = EKEY[ev.k] || ev.k; const mods = Array.isArray(ev.mods) ? ev.mods : []; wc.sendInputEvent({ type: 'keyDown', keyCode: kc, modifiers: mods }); wc.sendInputEvent({ type: 'keyUp', keyCode: kc, modifiers: mods }); }
  } catch (_) {}
}
async function pollSuperviseInput() {
  if (!supervising) return;
  try {
    const res = await apiCall('supervise_input.php', 'GET');
    if (res && Array.isArray(res.events)) res.events.forEach(injectSuperviseEvent);
  } catch (_) {}
}

function setSupervising(on) {
  on = !!on;
  if (on === supervising) return;
  supervising = on;
  pushSuperviseState();
  if (on) {
    if (!superviseTimer) superviseTimer = setInterval(captureAndSend, 500); // ~2 fps frames
    if (!superviseInputTimer) superviseInputTimer = setInterval(pollSuperviseInput, 180); // responsive control
    captureAndSend();
  } else {
    if (superviseTimer) { clearInterval(superviseTimer); superviseTimer = null; }
    if (superviseInputTimer) { clearInterval(superviseInputTimer); superviseInputTimer = null; }
    superviseGeom = null; lastInjectTarget = null;
  }
}

// Single-instance lock: a second launch (double-click, an auto-update relaunch
// race, or a Windows startup entry firing twice) must never spin up a second
// kiosk window, a second SIP phone fighting for the same UDP ports (it would fail
// with "address in use"), or a second app-blocker. Hand focus to the running
// instance and make the duplicate exit.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      try { if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.show(); mainWindow.focus(); mainWindow.setFullScreen(true); } catch (_) {}
    }
  });
}

app.whenReady().then(async () => {
  if (!app.hasSingleInstanceLock()) return; // this is a duplicate instance; it's already quitting
  // Upload any crash a previous run saved locally but couldn't send before it died.
  flushPendingCrashes();
  // Remove the application menu so its Edit roles (Copy / Paste / Cut /
  // Select All) and the View → Toggle DevTools accelerator can't be used to
  // move data in or out of the portal.
  Menu.setApplicationMenu(null);

  // Required for Windows to actually show desktop notifications from the app.
  try { app.setAppUserModelId('com.company.employeeportal'); } catch (_) {}

  // Camera: allow the portal's own window (webcam monitoring); deny camera/mic
  // to the embedded browser so visited websites can never access it.
  const DEF_ALLOW = new Set(['media', 'notifications', 'display-capture', 'audioCapture']);
  session.defaultSession.setPermissionRequestHandler((_wc, perm, cb) => cb(DEF_ALLOW.has(perm)));
  session.defaultSession.setPermissionCheckHandler((_wc, perm) => DEF_ALLOW.has(perm));

  // Restrict WebRTC ICE gathering (the phones' JsSIP calls) to the default-route
  // interface only. By default Chromium enumerates EVERY network interface and
  // fires STUN on each; on machines with dead/virtual adapters (Hyper-V / WSL2
  // "vEthernet", VPN/VirtualBox TAP) or a routeless IPv6 interface — common on
  // Windows 11 — those probes get no reply and ICE gathering blocks on the
  // gathering timeout (~30s) BEFORE the INVITE is sent, so an outbound call sits
  // in "Calling…" for 30s before it reaches "Ringing". Single-NIC machines
  // (most Win10 laptops) never hit this. 'default_public_and_private_interfaces'
  // gathers host + srflx on the default route only — the exact candidate set a
  // single-NIC machine already produces, so connectivity is unchanged; it just
  // stops the dead-interface probing.
  //
  // NOTE: this is the SESSION-level policy on the PHONES' session (defaultSession),
  // NOT the global `force-webrtc-ip-handling-policy` switch warned about above, and
  // NOT the embedded browser's workSession (which keeps 'disable_non_proxied_udp').
  // The stealth-fingerprint / CreepJS concern lives in workSession and is untouched.
  try { session.defaultSession.setWebRTCIPHandlingPolicy('default_public_and_private_interfaces'); } catch (_) {}

  // Loopback audio capture for in-app browser live captions. The portal
  // renderer calls getDisplayMedia({video,audio}); we hand back a screen source
  // plus the system's loopback audio. The renderer immediately drops the video
  // track and streams only the audio (the call) to Deepgram. Nothing is
  // recorded or shown — the video source is required by Chromium's API but
  // discarded on arrival.
  session.defaultSession.setDisplayMediaRequestHandler((_request, callback) => {
    desktopCapturer.getSources({ types: ['screen'] }).then((sources) => {
      callback({ video: sources[0], audio: 'loopback' });
    }).catch(() => {
      try { callback({ audio: 'loopback' }); } catch (_) { callback({}); }
    });
  }, { useSystemPicker: false });

  // Embedded browser permissions:
  //  - Allow the MICROPHONE so in-browser WebRTC softphones (e.g. VICIdial's agent
  //    webphone) work.
  //  - Still block the CAMERA (video) from visited websites for privacy.
  //  - Allow benign things like Storage Access (needed by Google's reCAPTCHA).
  //  - Deny the rest of the sensitive set.
  const DENY_PERMS = new Set([
    'geolocation', 'notifications', 'midi', 'midiSysex',
    'hid', 'serial', 'usb', 'bluetooth', 'openExternal',
  ]);
  const workSession = session.fromPartition('persist:work');

  // Present as plain desktop Chrome on Windows. Electron's default UA carries
  // "Electron/<v>" and the app name, which sites like YouTube flag as an
  // automated client ("confirm you're not a bot"). Stripping those tokens makes
  // the embedded browser behave like the user's normal Chrome. We also strip the
  // Electron token from the UA-reducing client-hint header for consistency.
  const CHROME_VER = process.versions.chrome || '126.0.0.0';
  const CH_MAJOR = String(CHROME_VER).split('.')[0] || '126';
  // Modern Chrome/Edge FREEZE the UA string's minor.build.patch to 0 ("UA reduction").
  // Reporting the real full build (e.g. 132.0.6834.83) is itself an anomaly bot walls
  // flag, so reduce it to <major>.0.0.0 exactly like a real browser does.
  const CH_REDUCED = `${CH_MAJOR}.0.0.0`;
  // Present as plain Chrome on Windows — NOT Edge. The embedded engine's native
  // userAgentData/client-hints report "Chromium" (confirmed identical in the main
  // frame and in workers), so claiming "Edge" in the UA string contradicted the
  // Chromium brands the browser actually advertises. A plain Chrome UA matches, and
  // matches the real Chrome on the same machine that passes Google cleanly.
  const CLEAN_UA = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CH_REDUCED} Safari/537.36`;
  try { workSession.setUserAgent(CLEAN_UA); } catch (_) {}
  // Stop WebRTC from exposing the real IP behind the proxy (as the WebView2 app does).
  try { workSession.setWebRTCIPHandlingPolicy('disable_non_proxied_udp'); } catch (_) {}
  workSession.webRequest.onBeforeSendHeaders((details, cb) => {
    const h = details.requestHeaders;
    h['User-Agent'] = CLEAN_UA;
    // Do NOT override the sec-ch-ua client-hint headers in general. The engine emits
    // native hints ("Chromium") that match navigator.userAgentData in both the main
    // frame and workers; forcing a different brand globally contradicts that and is
    // itself a bot tell (it was part of the identity mismatch detectors flag).
    //
    // EXCEPTION — Google only: Electron's native hints advertise just "Chromium"
    // (never "Google Chrome"), and Google's search bot-gate challenges a UA that
    // claims Chrome while the client hints lack the "Google Chrome" brand — that is
    // the reCAPTCHA you hit when searching from the address bar. For google.* hosts
    // we add the "Google Chrome" brand so the hints match a real Chrome. The matching
    // navigator.userAgentData override (webview-preload.js) is ALSO scoped to google
    // hosts, so header + JS stay consistent there, and every other site (Allstate/
    // Akamai included) keeps the untouched native fingerprint.
    try {
      const host = new URL(details.url).hostname;
      // ONLY Google needs the "Google Chrome" brand (its search bot-gate challenges a
      // Chrome UA whose hints lack that brand). Salesforce was REMOVED here (0.9.178):
      // injecting "Google Chrome" into the sec-ch-ua HEADER while navigator.userAgentData
      // (the JS API the page reads) still reported "Chromium" created an identity
      // mismatch that broke the Aura bootstrap ("f is not a function / bootstrap failed
      // to merge"). Salesforce now gets the plain, internally-consistent Chromium
      // identity: CLEAN_UA + native "Chromium" hints + native userAgentData, all aligned.
      const needsChromeBrand =
        /(^|\.)google(\.[a-z]{2,3}){1,2}$/i.test(host);
      if (needsChromeBrand) {
        const brands = `"Not/A)Brand";v="8", "Chromium";v="${CH_MAJOR}", "Google Chrome";v="${CH_MAJOR}"`;
        for (const k of Object.keys(h)) {
          const lk = k.toLowerCase();
          if (lk === 'sec-ch-ua') h[k] = brands;
          else if (lk === 'sec-ch-ua-full-version-list') h[k] = `"Not/A)Brand";v="8.0.0.0", "Chromium";v="${CHROME_VER}", "Google Chrome";v="${CHROME_VER}"`;
        }
      }
    } catch (_) {}
    cb({ requestHeaders: h });
  });

  workSession.setPermissionRequestHandler((_wc, perm, cb, details) => {
    if (perm === 'media') {
      const types = (details && details.mediaTypes) || [];
      return cb(!types.includes('video')); // mic yes, camera no
    }
    if (perm === 'videoCapture') return cb(false);
    if (perm === 'audioCapture') return cb(true);
    if (perm === 'clipboard-read' || perm === 'clipboard-sanitized-write') return cb(true); // "Paste Details" buttons
    return cb(!DENY_PERMS.has(perm));
  });
  workSession.setPermissionCheckHandler((_wc, perm) => {
    if (perm === 'videoCapture') return false;
    if (perm === 'media' || perm === 'audioCapture') return true; // allow mic
    if (perm === 'clipboard-read' || perm === 'clipboard-sanitized-write') return true;
    return !DENY_PERMS.has(perm);
  });

  createWindow();

  // Check for an update BEFORE login. If a newer build is published, it downloads
  // and installs first, then the app relaunches into the new version for login.
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.once('did-finish-load', () => checkUpdatesAtLaunch());
  } else {
    checkUpdatesAtLaunch();
  }

  // Dedicated MessagePort for inbound call audio → renderer. Decoded frames can go
  // down this port to a Web Worker (→ SharedArrayBuffer → speaker worklet) WITHOUT
  // passing through the renderer main thread, which is what caused the intermittent
  // playback distortion. Recreated on each page load; the renderer flips inbAudioSab
  // on once its shared-memory pipeline is ready (otherwise we keep the IPC path).
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.on('did-finish-load', () => {
      try {
        inbAudioSab = false;
        const { port1, port2 } = new MessageChannelMain();
        inbAudioPort = port1; port1.start();
        mainWindow.webContents.postMessage('inbound:audioport', null, [port2]);
      } catch (_) { inbAudioPort = null; }
    });
  }

  // When the portal loses focus, wipe the OS clipboard so anything selected
  // inside it can't be carried into another app, and nothing staged in another
  // app is waiting to come in. Event-level blocking above already prevents
  // both; this is a second line of defense.
  // The OS clipboard is allowed to work normally during the session so Windows
  // Clipboard History (Win+V) can hold several copied items. It is wiped — along
  // with the Win+V history — when the agent exits (see clearWinClipboard).
  enableWinClipboardHistory();
  startClipWatch();
  loadAutofill();

  // Downloads: let the embedded browser download files to the OS Downloads
  // folder (unique name), and notify the renderer when each finishes.
  session.fromPartition('persist:work').on('will-download', (_e, item) => {
    try {
      const dir = app.getPath('downloads');
      let name = item.getFilename() || 'download';
      let dest = path.join(dir, name);
      const dot = name.lastIndexOf('.');
      const base = dot > 0 ? name.slice(0, dot) : name;
      const ext = dot > 0 ? name.slice(dot) : '';
      let n = 1;
      while (fs.existsSync(dest)) { dest = path.join(dir, `${base} (${n++})${ext}`); }
      item.setSavePath(dest);
      item.once('done', (__e, state) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('download:done', { name: path.basename(dest), ok: state === 'completed' });
        }
      });
    } catch (_) {}
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

// The proxy requires authentication. Electron fires 'login' when a 407 comes
// back; we answer it with the current employee's proxy credentials (set at
// login time). Without a signed-in proxy, we let the request proceed normally.
let pendingHttpAuth = null;
app.on('login', (event, webContents, details, authInfo, callback) => {
  if (authInfo.isProxy) {
    if (currentProxy && currentProxy.username) {
      event.preventDefault();
      callback(currentProxy.username, currentProxy.password);
    }
    return; // not our authenticated proxy → leave default handling
  }
  // Site HTTP auth (401 Basic/Digest, e.g. the VICIdial admin login). Electron
  // has no native auth dialog, so we prompt the user ourselves and pass the
  // credentials back; Chromium then caches them for the rest of the session.
  event.preventDefault();
  if (pendingHttpAuth) { try { callback(); } catch (_) {} return; } // one at a time
  if (!mainWindow || mainWindow.isDestroyed()) { try { callback(); } catch (_) {} return; }
  pendingHttpAuth = callback;
  mainWindow.webContents.send('httpauth:prompt', {
    host: authInfo.host || '',
    realm: authInfo.realm || '',
    url: (details && details.url) || '',
  });
});
ipcMain.on('httpauth:submit', (_e, creds) => {
  if (!pendingHttpAuth) return;
  const cb = pendingHttpAuth; pendingHttpAuth = null;
  try { cb((creds && creds.username) || '', (creds && creds.password) || ''); } catch (_) {}
});
ipcMain.on('httpauth:cancel', () => {
  if (!pendingHttpAuth) return;
  const cb = pendingHttpAuth; pendingHttpAuth = null;
  try { cb(); } catch (_) {}
});

// Verify login against the server API (keeps the check off the page JS, and
// the credentials never live inside the app anymore).
ipcMain.handle('auth:login', async (_event, { username, password }) => {
  try {
    const res = await fetch(`${API_BASE}/login.php`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    const data = await res.json().catch(() => ({}));
    if (!data.ok) {
      // Pass through a shift-window rejection so the UI can explain it.
      if (data.error === 'outside_shift') {
        return { ok: false, error: 'outside_shift', shift: data.shift || null };
      }
      return { ok: false, error: 'invalid' };
    }

    // Apply this employee's assigned proxy (or default) to the browsing session
    // BEFORE the renderer loads any page in the webview.
    assignedProxy = data.proxy || null;
    const proxyOn = !data.features || data.features.proxyEnabled !== false;
    await applyProxy(proxyOn ? assignedProxy : null);

    // Keep the token for monitoring calls.
    currentToken = data.token;
    currentUsername = data.username || data.email || (data.user && (data.user.username || data.user.email || data.user.full_name)) || username || null;
    isLoggedIn = true; // from here, updates follow the admin install-timing setting

    // Store policy + server flags and turn on enforcement.
    currentPolicy = data.policy || { blocklist: [], allowlist: [], blockedApps: [] };
    gateExit = !!data.hasExitPassword;
    allowClose = false;
    setupWebFilter();
    applyFeatures(data.features || null); // content protection, app blocker, kiosk…
    currentPhone = data.phone || null;    // SIP softphone config (null if off)
    pushPhone();                          // hand it to the renderer right away
    currentPhone2 = data.phone2 || null;  // second phone (UDP/eyeBeam) config
    pushPhone2();
    currentPhone3 = data.phone3 || null;  // third phone (second SignalWire trunk)
    pushPhone3();
    currentInbound = data.inbound || null; // inbound ACD queue
    pushInbound();
    currentSheets = Array.isArray(data.sheets) ? data.sheets : []; // names only
    pushSheets();
    startConfigPoll();                    // keep pulling changes from the server
    startSupervisePoll();                 // fast detection of supervisor viewing
    startAgentMonPoll();                  // fast detection of supervisor mic monitoring
    startForceLogoutPoll();               // admin "Quick out" — kick this agent on demand
    startInactivityWatch();               // warn + mark away on no activity
    // Drop any stale force-logout flag so a kick issued while this user was offline can't
    // immediately bounce a fresh login.
    apiCall('force_logout.php', 'POST', { action: 'clear' }).catch(() => {});

    return {
      ok: true,
      username: data.user.username,
      fullName: data.user.full_name,
      role: data.user.role,
      token: data.token,
      shiftStart: data.shiftStart,
      shiftStartsAt: data.shiftStartsAt, // scheduled start — needed for "Late by…"
      shiftEndsAt: data.shiftEndsAt,
      shiftName: data.shiftName,
      lateMinutes: data.lateMinutes,     // server-fixed lateness (first login)
      awayMinutes: data.awayMinutes,     // total time stepped out this shift-day
      serverNow: data.serverNow,
      hasExitPassword: !!data.hasExitPassword,
      needConsent: !!data.needConsent,
      consentText: data.consentText || '',
      policy: currentPolicy,
      features: currentFeatures,
      phone: currentPhone,
      phone2: currentPhone2,
      phone3: currentPhone3,
      sheets: currentSheets,
    };
  } catch (err) {
    // Could not reach the server at all.
    return { ok: false, error: 'network' };
  }
});

// Renderer asks for the current SIP config (on load / after reconnect).
ipcMain.on('phone:get', (e) => { e.returnValue = currentPhone; });
ipcMain.on('phone2:get', (e) => { e.returnValue = currentPhone2; });
ipcMain.on('phone3:get', (e) => { e.returnValue = currentPhone3; });
ipcMain.on('inbound:get', (e) => { e.returnValue = currentInbound; });
// Inbound ACD agent API (presence / queue view / logs), proxied so the renderer
// needs no server URL or token of its own.
ipcMain.handle('acd:view', async () => { try { return await apiCall('acd_agent.php', 'GET'); } catch (_) { return { ok: false }; } });
ipcMain.handle('acd:set', async (_e, action, reason) => { try { return await apiCall('acd_agent.php', 'POST', { action, reason: reason || '' }); } catch (_) { return { ok: false }; } });
ipcMain.handle('acd:log', async (_e, msg, level) => { try { return await apiCall('acd_agent.php', 'POST', { action: 'log', msg: String(msg || ''), level: level || 'info' }); } catch (_) { return { ok: false }; } });
ipcMain.handle('acd:diag', async (_e, diag) => { try { return await apiCall('acd_agent.php', 'POST', { action: 'audiohealth', diag: diag || {} }); } catch (_) { return { ok: false }; } });
// Inbound call disposition (agent wrap-up form): concern + comment (+ voice note).
ipcMain.handle('acd:disposition', async (_e, payload) => { try { return await apiCall('acd_disposition.php', 'POST', payload || {}); } catch (_) { return { ok: false, error: 'network' }; } });
// Per-call notepad transfer: store the sender's notes for the target agent, and let
// the receiving agent fetch (and consume) them when their transferred call connects.
ipcMain.handle('xfer:notePut', async (_e, { to, note }) => { try { return await apiCall('acd_agent.php', 'POST', { action: 'xfer_note_put', to_user: to, note: String(note || '') }); } catch (_) { return { ok: false }; } });
ipcMain.handle('xfer:noteGet', async () => { try { return await apiCall('acd_agent.php', 'POST', { action: 'xfer_note_get' }); } catch (_) { return { ok: false }; } });

// Renderer asks for the current sheet list (names + ids only, no URLs).
ipcMain.on('sheets:get', (e) => { e.returnValue = currentSheets; });

// Resolve a sheet id → its real URL, for the current user only. The URL is
// fetched from the server here (main process) and returned to the renderer just
// in time to load it, so it never travels in the login/policy payload.
ipcMain.handle('sheet:url', async (_e, id) => {
  try {
    const sid = parseInt(id, 10);
    if (!sid || !currentSheets.some((s) => s.id === sid)) return { ok: false, error: 'not_found' };
    return await apiCall('sheet_url.php?id=' + sid, 'GET');
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) };
  }
});

// ---- Per-user password vault (encrypted server-side) ----
let pendingVault = null; // creds captured from a login form, awaiting the user's "Save"
ipcMain.handle('vault:lookup', async (_e, host) => {
  try {
    const r = await apiCall('credentials.php?host=' + encodeURIComponent(String(host || '')), 'GET');
    return (r && r.creds) || [];
  } catch (_) { return []; }
});
ipcMain.on('vault:offer', async (_e, data) => {
  if (!data || !data.host || !data.password) return;
  const host = String(data.host), username = String(data.username || ''), password = String(data.password);
  // Don't nag when this exact credential is already saved (the common case:
  // we autofilled it and the user just signed in again). Only offer when the
  // username/password pair is new or changed for this host.
  try {
    const r = await apiCall('credentials.php?host=' + encodeURIComponent(host), 'GET');
    const creds = (r && r.creds) || [];
    if (creds.some((c) => (c.username || '') === username && c.password === password)) return;
  } catch (_) { /* if the lookup fails, fall through and offer */ }
  pendingVault = { host, username, password };
  // Tell the portal UI to show a "Save password?" bar — WITHOUT the password.
  if (mainWindow && !mainWindow.isDestroyed()) {
    try { mainWindow.webContents.send('vault:offer', { host, username }); } catch (_) {}
  }
});
// ---- Auto-dialer: agent pulls the next lead / reports an outcome ----
ipcMain.handle('dialer:next', async () => {
  try { return await apiCall('dialer_next.php', 'POST', {}); }
  catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
});
ipcMain.handle('dialer:result', async (_e, data) => {
  try { return await apiCall('dialer_result.php', 'POST', data || {}); }
  catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
});
// ---- Voice broadcast (press-1): outbound-line SIP identity + Active heartbeat + disposition ----
ipcMain.handle('broadcast:identity', async () => {
  try { return await apiCall('broadcast_agent_state.php', 'GET'); }
  catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
});
ipcMain.handle('broadcast:active', async (_e, data) => {
  try { return await apiCall('broadcast_agent_state.php', 'POST', { active: (data && data.active) ? 1 : 0 }); }
  catch (e) { return { ok: false }; }
});
ipcMain.handle('broadcast:dispo', async (_e, data) => {
  try { return await apiCall('broadcast_dispo.php', 'POST', data || {}); }
  catch (e) { return { ok: false }; }
});

// Manually add a credential from the password manager (user typed site + login).
ipcMain.handle('vault:add', async (_e, data) => {
  if (!data || !data.password) return { ok: false, error: 'Password required' };
  let host = String(data.host || '').trim();
  try { if (/^https?:\/\//i.test(host)) host = new URL(host).hostname; else if (host.includes('/')) host = new URL('https://' + host).hostname; } catch (_) {}
  host = host.replace(/^www\./i, '');
  if (!host) return { ok: false, error: 'Enter a valid site' };
  try { return await apiCall('credentials.php', 'POST', { host, username: String(data.username || ''), password: String(data.password) }); }
  catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
});
ipcMain.handle('vault:save', async () => {
  if (!pendingVault) return { ok: false };
  try { const r = await apiCall('credentials.php', 'POST', pendingVault); pendingVault = null; return r; }
  catch (e) { return { ok: false, error: String(e && e.message || e) }; }
});
ipcMain.handle('vault:dismiss', () => { pendingVault = null; return { ok: true }; });
ipcMain.handle('vault:list', async () => { try { return await apiCall('credentials.php', 'GET'); } catch (_) { return { ok: false, items: [] }; } });
ipcMain.handle('vault:delete', async (_e, id) => { try { return await apiCall('credentials.php', 'DELETE', { id: parseInt(id, 10) }); } catch (_) { return { ok: false }; } });

// ---- Admin screen supervision VIEWER (runs inside this portal for admins) ----
// The admin's own portal pulls another agent's frames and pushes input. This is
// the mirror image of the agent-side capture loop above; both can coexist because
// the server tells them apart by direction (admin GETs frames / POSTs input;
// agent POSTs frames / GETs input).
ipcMain.handle('sv:list', async () => {
  try { return await apiCall('monitoring.php', 'GET'); } catch (_) { return { ok: false, users: [] }; }
});
ipcMain.handle('sv:start', async (_e, uid) => {
  try { return await apiCall('supervise.php', 'POST', { action: 'start', user_id: parseInt(uid, 10) }); } catch (_) { return { ok: false }; }
});
ipcMain.handle('sv:stop', async (_e, uid) => {
  try { return await apiCall('supervise.php', 'POST', { action: 'stop', user_id: parseInt(uid, 10) }); } catch (_) { return { ok: false }; }
});
ipcMain.handle('sv:heartbeat', async (_e, uid) => {
  try { return await apiCall('supervise.php', 'POST', { action: 'heartbeat', user_id: parseInt(uid, 10) }); } catch (_) { return { ok: false }; }
});
ipcMain.handle('sv:input', async (_e, uid, events) => {
  try { return await apiCall('supervise_input.php', 'POST', { user_id: parseInt(uid, 10), events: events || [] }); } catch (_) { return { ok: false }; }
});
// Pull one JPEG frame for the admin viewer. supervise_frame.php returns raw
// image/jpeg (200), 204 when there is no frame yet, or 401/403. We hand the
// renderer a ready-to-use data URL so it needs no server URL or token of its own.
ipcMain.handle('sv:frame', async (_e, uid) => {
  try {
    const headers = {};
    if (currentToken) headers['X-Auth-Token'] = currentToken;
    const r = await fetch(`${API_BASE}/supervise_frame.php?user_id=${parseInt(uid, 10)}&t=${Date.now()}`,
      { method: 'GET', headers, cache: 'no-store' });
    if (r.status === 200) {
      const buf = Buffer.from(await r.arrayBuffer());
      return { ok: true, status: 200, dataUrl: 'data:image/jpeg;base64,' + buf.toString('base64') };
    }
    return { ok: true, status: r.status };
  } catch (_) { return { ok: false, status: 0 }; }
});

// ---- Training: an admin shares their portal window with selected agents and
// talks with them two-way. Screen frames and audio chunks relay over HTTP, the
// same model as supervision. ----
let trainSharing = false, trainBusy = false, trainCapTimer = null, trainHbTimer = null;
// Report the share's health to the admin's own UI (train.js) every tick, so a
// silent failure (capture returns black/hangs, the upload is rejected, nobody is
// receiving) is VISIBLE to the trainer instead of only showing "Waiting…" on the
// agents' side. { ok, stage, reason, targets, bytes }.
function trainReport(info) { try { nativeSend('train:health', info); } catch (_) {} }
async function trainCaptureAndSend() {
  if (!trainSharing || trainBusy || !mainWindow || mainWindow.isDestroyed()) return;
  trainBusy = true;
  let lifted = false; // lift screenshot-protection only for the capture (see captureAndSend) so Win11 doesn't return black
  try {
    if (appliedWin.contentProtection) { try { mainWindow.setContentProtection(false); lifted = true; } catch (_) {} }
    let img;
    try {
      img = await capturePageTimed(mainWindow, 5000);
    } catch (e) {
      if (lifted) { try { mainWindow.setContentProtection(true); lifted = false; } catch (_) {} }
      trainReport({ ok: false, stage: 'capture', reason: 'Screen capture failed on your machine (' + ((e && e.message) || 'timeout') + '). Your graphics driver may be blocking capture.' });
      return;
    }
    if (lifted) { try { mainWindow.setContentProtection(true); lifted = false; } catch (_) {} }
    const sz = img.getSize();
    if (!sz || !sz.width || !sz.height) { trainReport({ ok: false, stage: 'capture', reason: 'Captured a blank/empty frame.' }); return; }
    const frame = (sz.width > 1366) ? img.resize({ width: 1366 }) : img;
    const jpeg = frame.toJPEG(45);
    if (!jpeg || !jpeg.length) { trainReport({ ok: false, stage: 'encode', reason: 'Could not encode the captured frame.' }); return; }
    const res = await apiCall('train_frame.php', 'POST', { frame: jpeg.toString('base64') });
    if (res && res.ok === true) {
      trainReport({ ok: true, targets: (res.targets | 0), bytes: jpeg.length });
    } else if (res && res.error) {
      const map = { too_big: 'The server rejected the frame as too large.', bad_frame: 'The server rejected the frame (empty/corrupt upload).', forbidden: 'Not authorized to share — your account is not admin/HR, or your session expired.' };
      trainReport({ ok: false, stage: 'upload', reason: map[res.error] || ('Server rejected the frame: ' + res.error) });
    } else {
      // apiCall returns {} on network error OR timeout (see its note).
      trainReport({ ok: false, stage: 'upload', reason: 'Could not reach the server to upload your screen (network/timeout).' });
    }
  } catch (e) {
    trainReport({ ok: false, stage: 'upload', reason: 'Upload failed: ' + ((e && e.message) || 'error') });
  } finally {
    if (lifted && mainWindow && !mainWindow.isDestroyed()) { try { mainWindow.setContentProtection(true); } catch (_) {} }
    trainBusy = false;
  }
}
function startTrainLoops() {
  stopTrainLoops();
  trainCapTimer = setInterval(trainCaptureAndSend, 500); // ~2 fps
  trainHbTimer  = setInterval(() => { apiCall('train.php', 'POST', { action: 'heartbeat' }).catch(() => {}); }, 4000);
}
function stopTrainLoops() {
  if (trainCapTimer) { clearInterval(trainCapTimer); trainCapTimer = null; }
  if (trainHbTimer)  { clearInterval(trainHbTimer);  trainHbTimer = null; }
}
ipcMain.handle('train:start', async (_e, targets) => {
  try { const r = await apiCall('train.php', 'POST', { action: 'start', targets: targets || [] }); trainSharing = true; startTrainLoops(); return r; }
  catch (_) { return { ok: false }; }
});
ipcMain.handle('train:settargets', async (_e, targets) => {
  try { return await apiCall('train.php', 'POST', { action: 'settargets', targets: targets || [] }); } catch (_) { return { ok: false }; }
});
ipcMain.handle('train:stop', async () => {
  trainSharing = false; stopTrainLoops();
  try { return await apiCall('train.php', 'POST', { action: 'stop' }); } catch (_) { return { ok: false }; }
});
ipcMain.handle('train:poll', async () => {
  try { return await apiCall('train.php', 'GET'); } catch (_) { return { ok: false, training: false }; }
});
ipcMain.handle('train:audioPost', async (_e, adminId, b64) => {
  try { return await apiCall('train_audio.php', 'POST', { admin_id: parseInt(adminId, 10), chunk: b64 }); } catch (_) { return { ok: false }; }
});
ipcMain.handle('train:audioGet', async (_e, adminId, since) => {
  try { return await apiCall(`train_audio.php?admin_id=${parseInt(adminId, 10)}&since=${parseInt(since, 10) || 0}`, 'GET'); } catch (_) { return { ok: false, chunks: [] }; }
});
ipcMain.handle('train:frameGet', async (_e, adminId) => {
  try {
    const headers = {}; if (currentToken) headers['X-Auth-Token'] = currentToken;
    const r = await fetch(`${API_BASE}/train_frame.php?admin_id=${parseInt(adminId, 10)}&t=${Date.now()}`, { method: 'GET', headers, cache: 'no-store' });
    if (r.status === 200) { const buf = Buffer.from(await r.arrayBuffer()); return { ok: true, status: 200, dataUrl: 'data:image/jpeg;base64,' + buf.toString('base64') }; }
    return { ok: true, status: r.status };
  } catch (_) { return { ok: false, status: 0 }; }
});

// ---- Native (UDP) SIP softphone: direct-to-trunk calling, no WSS/VPS ----
let nativePhone = null;
function nativeSend(channel, data) {
  if (mainWindow && !mainWindow.isDestroyed()) { try { mainWindow.webContents.send(channel, data); } catch (_) {} }
}
ipcMain.handle('native:start', (_e, cfg) => {
  try {
    if (nativePhone) { try { nativePhone.stop(); } catch (_) {} nativePhone = null; }
    nativePhone = new SipPhone(cfg);
    ['registered', 'registerFailed', 'ringing', 'answered', 'ended', 'failed', 'status', 'debug']
      .forEach((ev) => nativePhone.on(ev, (arg) => { setCallBusy('native', ev); nativeSend('native:event', { ev, arg }); }));
    // Incoming decoded audio (Int16 @8k) → renderer speaker.
    nativePhone.on('audio', (pcm) => nativeSend('native:audio', Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength)));
    nativePhone.start();
    return { ok: true };
  } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
});
ipcMain.handle('native:call', (_e, num, callerId) => { if (nativePhone) nativePhone.call(num, callerId); return { ok: true }; });
ipcMain.handle('native:hangup', () => { if (nativePhone) nativePhone.hangup(); return { ok: true }; });
ipcMain.handle('native:dtmf', (_e, d) => { if (nativePhone) nativePhone.sendDtmf(d); return { ok: true }; });
ipcMain.handle('native:mute', (_e, on) => { if (nativePhone) nativePhone.mute(on); return { ok: true }; });
ipcMain.handle('native:stop', () => { if (nativePhone) { nativePhone.stop(); nativePhone = null; } return { ok: true }; });
ipcMain.handle('native:reregister', () => { if (nativePhone && nativePhone.forceRegister) nativePhone.forceRegister(); return { ok: true }; });
// Outgoing mic audio (Int16 @8k) from the renderer → RTP. Fire-and-forget.
// Mint a short-lived Deepgram token for the in-app browser captions. The API
// key lives on the server; the renderer only ever sees the token this returns.
ipcMain.handle('dg:token', async () => {
  try {
    return await apiCall('dg_token.php', 'POST');
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) };
  }
});

ipcMain.on('native:mic', (_e, buf) => {
  if (!nativePhone) return;
  try {
    const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
    nativePhone.writeMic(new Int16Array(b.buffer, b.byteOffset, b.byteLength / 2));
  } catch (_) {}
});

// ---- Inbound ACD phone (third phone): registers to our queue service and
// receives/answers queued calls. Independent of Phone 1/2 so it can coexist.
let inboundPhone = null;
let inbAudioPort = null;   // MessagePort (main end) for off-main-thread call-audio delivery
let inbAudioSab = false;   // true once the renderer's SharedArrayBuffer audio pipeline is live
ipcMain.handle('inbound:start', (_e, cfg) => {
  try {
    if (!cfg || !cfg.serviceHost || !cfg.ext) return { ok: false };
    // Restart only if the identity/target changed.
    if (inboundPhone) {
      const c = inboundPhone.cfg || {};
      if (c.serviceHost === cfg.serviceHost && c.servicePort === cfg.servicePort && c.ext === cfg.ext && c.wssUrl === cfg.wssUrl) return { ok: true };
      try { inboundPhone.stop(); } catch (_) {} inboundPhone = null;
    }
    try { cfg.version = app.getVersion(); } catch (_) {} // report build in the REGISTER User-Agent
    inboundPhone = new InboundPhone(cfg);
    ['registered', 'registerFailed', 'incoming', 'answered', 'ended', 'status', 'debug']
      .forEach((ev) => inboundPhone.on(ev, (arg) => { setCallBusy('inbound', ev); nativeSend('inbound:event', Object.assign({ type: ev }, (arg && typeof arg === 'object') ? arg : { text: arg })); }));
    inboundPhone.on('audio', (pcm) => {
      // Off-main-thread playback path (when the renderer's SAB pipeline is live): send
      // the frame down the dedicated port → Web Worker → SharedArrayBuffer → worklet.
      if (inbAudioSab && inbAudioPort) {
        // NOTE: MessagePortMain.postMessage's transfer list accepts only MessagePortMain
        // objects — passing the ArrayBuffer there throws, which silently dropped every
        // frame and made the SAB pipeline stall. Send it as a (cloned) message instead.
        try { inbAudioPort.postMessage(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength)); } catch (_) {}
      }
      // Always also deliver over IPC: it's the caption tap source, and the playback
      // path whenever SAB isn't live (fallback — the renderer ignores it for playback
      // while SAB mode is on, so there's no double-play).
      nativeSend('inbound:audio', Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength));
    });
    // Network-jitter report from the RTP receiver → ACD logs, to see the server→agent
    // leg's timing (jitterMax/lost) alongside the playout glitches.
    inboundPhone.on('netstat', (s) => { try { apiCall('acd_agent.php', 'POST', { action: 'log', msg: 'netstat: jitterAvg=' + s.jitterAvg + 'ms jitterMax=' + s.jitterMax + 'ms pkts=' + s.pkts + ' lost=' + s.lost, level: 'info' }); } catch (_) {} });
    inboundPhone.start();
    return { ok: true };
  } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
});
ipcMain.handle('inbound:answer', () => { if (inboundPhone) inboundPhone.answer(); return { ok: true }; });
ipcMain.handle('inbound:reject', () => { if (inboundPhone) inboundPhone.reject(); return { ok: true }; });
ipcMain.handle('inbound:hangup', () => { if (inboundPhone) inboundPhone.hangup(); return { ok: true }; });
ipcMain.handle('inbound:hold', (_e, on) => { if (inboundPhone) inboundPhone.hold(!!on); return { ok: true }; });
ipcMain.handle('inbound:mute', (_e, on) => { if (inboundPhone) inboundPhone.mute(!!on); return { ok: true }; });
ipcMain.handle('inbound:transfer', (_e, uid) => { if (inboundPhone) inboundPhone.transfer(uid); return { ok: true }; });
ipcMain.handle('inbound:stop', () => { if (inboundPhone) { try { inboundPhone.stop(); } catch (_) {} inboundPhone = null; } return { ok: true }; });
// The renderer tells us whether its shared-memory audio pipeline is live, so we route
// call audio down the dedicated port (off the renderer main thread) instead of IPC.
ipcMain.handle('inbound:useSab', (_e, on) => { inbAudioSab = !!on; return { ok: true }; });

// ---- Outbound line (press-1 broadcast): a SECOND InboundPhone registered to the
// /obws switch, plain-RTP (not WebRTC) so the switch's G.711 offer is accepted.
// Fully independent of the inbound ACD phone.
let obPhone = null;
ipcMain.handle('obline:start', (_e, cfg) => {
  try {
    if (!cfg || !cfg.ext || !cfg.wssUrl) return { ok: false };
    if (obPhone) {
      const c = obPhone.cfg || {};
      if (c.ext === cfg.ext && c.wssUrl === cfg.wssUrl) return { ok: true };
      try { obPhone.stop(); } catch (_) {} obPhone = null;
    }
    try { cfg.version = app.getVersion(); } catch (_) {}
    obPhone = new InboundPhone(cfg);
    ['registered', 'registerFailed', 'incoming', 'answered', 'ended', 'status', 'debug']
      .forEach((ev) => obPhone.on(ev, (arg) => nativeSend('obline:event', Object.assign({ type: ev }, (arg && typeof arg === 'object') ? arg : { text: arg }))));
    obPhone.on('audio', (pcm) => nativeSend('obline:audio', Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength)));
    obPhone.start();
    return { ok: true };
  } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
});
ipcMain.handle('obline:answer', () => { if (obPhone) obPhone.answer(); return { ok: true }; });
ipcMain.handle('obline:hangup', () => { if (obPhone) obPhone.hangup(); return { ok: true }; });
ipcMain.handle('obline:hold', (_e, on) => { if (obPhone && obPhone.hold) obPhone.hold(!!on); return { ok: true }; });
ipcMain.handle('obline:mute', (_e, on) => { if (obPhone) obPhone.mute(!!on); return { ok: true }; });
ipcMain.handle('obline:dtmf', (_e, d) => { if (obPhone && obPhone.sendDtmf) obPhone.sendDtmf(d); return { ok: true }; });
ipcMain.handle('obline:stop', () => { if (obPhone) { try { obPhone.stop(); } catch (_) {} obPhone = null; } return { ok: true }; });
ipcMain.on('obline:mic', (_e, u8) => { if (obPhone) { const b = Buffer.from(u8); try { obPhone.writeMic(new Int16Array(b.buffer, b.byteOffset, Math.floor(b.byteLength / 2))); } catch (_) {} } });

// Main-process event-loop lag monitor (diagnostic). If this 1 s tick fires late, the
// Node main loop was blocked — which stalls RTP receive/decode and the audio feed to
// the worker, starving playback even with the SAB pipeline active. Only logs real
// stalls (>60 ms), so it's quiet when healthy. Tells local-stall apart from net jitter.
let _mainLoopLast = Date.now();
setInterval(() => {
  const now = Date.now(); const lag = now - _mainLoopLast - 1000; _mainLoopLast = now;
  if (lag > 60) { try { apiCall('acd_agent.php', 'POST', { action: 'log', msg: 'mainloop lag: ' + Math.round(lag) + 'ms', level: 'warn' }); } catch (_) {} }
}, 1000);
ipcMain.on('inbound:mic', (_e, buf) => {
  if (!inboundPhone) return;
  try { const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf); inboundPhone.writeMic(new Int16Array(b.buffer, b.byteOffset, b.byteLength / 2)); } catch (_) {}
});
// Copy to the OS clipboard from the main process (the renderer's navigator.clipboard
// is blocked by the portal's clipboard-isolation lock).
ipcMain.handle('ui:copy', (_e, text) => { try { clipboard.writeText(String(text == null ? '' : text)); return { ok: true }; } catch (_) { return { ok: false }; } });

// --- Internal clipboard IPC ------------------------------------------------
// Renderer + webview preloads use these (sendSync for reads) to implement an
// in-app clipboard that never touches the OS clipboard.
ipcMain.on('clip:lock', (e) => { e.returnValue = currentFeatures.clipboardLock !== false; });
ipcMain.on('clip:set', (_e, text) => {
  internalClip = String(text || '');
  addClip(internalClip);
  lastOsClip = internalClip;
  // Mirror the in-app buffer onto the OS clipboard WHILE the portal is focused,
  // so pages that read the clipboard programmatically (navigator.clipboard
  // .readText(), e.g. a "Paste Details" button) get the copied text. On blur the
  // OS clipboard is wiped (below), so nothing leaks to other apps.
  try { if (internalClip) clipboard.writeText(internalClip); else clipboard.clear(); } catch (_) {}
});
ipcMain.on('clip:history', (e) => { e.returnValue = clipHistory; });

// --- Basic form autofill (local, non-sensitive field values) ---------------
let autofillStore = {}; // { host: { field: [values] } }
let autofillPath = '';
let autofillSaveTimer = null;
function loadAutofill() {
  try {
    autofillPath = path.join(app.getPath('userData'), 'autofill.json');
    if (fs.existsSync(autofillPath)) autofillStore = JSON.parse(fs.readFileSync(autofillPath, 'utf8')) || {};
  } catch (_) { autofillStore = {}; }
}
function saveAutofillSoon() {
  if (autofillSaveTimer) clearTimeout(autofillSaveTimer);
  autofillSaveTimer = setTimeout(() => {
    try { fs.writeFileSync(autofillPath, JSON.stringify(autofillStore)); } catch (_) {}
  }, 1000);
}
ipcMain.on('autofill:get', (e, { host, field } = {}) => {
  const h = autofillStore[host]; e.returnValue = (h && h[field]) ? h[field] : [];
});
ipcMain.on('autofill:set', (_e, { host, field, value } = {}) => {
  if (!host || !field || !value) return;
  const h = (autofillStore[host] = autofillStore[host] || {});
  let arr = (h[field] = h[field] || []);
  arr = arr.filter((v) => v !== value); arr.unshift(value);
  if (arr.length > 8) arr.length = 8;
  h[field] = arr;
  saveAutofillSoon();
});
// Make a chosen history item the active clipboard entry (ready to paste).
ipcMain.on('clip:pick', (_e, text) => {
  internalClip = String(text || '');
  addClip(internalClip);
  lastOsClip = internalClip;
  try { if (internalClip) clipboard.writeText(internalClip); } catch (_) {}
});
ipcMain.on('clip:clearhistory', (e) => {
  clipHistory = [];
  internalClip = '';
  lastOsClip = '';
  try { clipboard.clear(); } catch (_) {}
  e.returnValue = true;
});
ipcMain.on('clip:get', (e) => { e.returnValue = internalClip; });
// Paste source for inside the portal: prefer the in-app buffer, but fall back to
// the OS clipboard so text copied by a website's "copy" button (which uses
// navigator.clipboard / execCommand and lands on the OS clipboard) can still be
// pasted into fields inside the app.
ipcMain.on('clip:paste', (e) => {
  // Prefer the OS clipboard so Windows Clipboard History (Win+V) and website
  // "copy" buttons paste the exact item the user just picked; fall back to the
  // in-app buffer only if the OS clipboard is empty.
  let t = '';
  try { t = clipboard.readText() || ''; } catch (_) { t = ''; }
  if (!t) t = internalClip;
  e.returnValue = t;
});

// Renderer reports the shift-end timestamp (local ms) after login.
ipcMain.on('shift:end', (_e, ms) => { currentShiftEndMs = Number(ms) || 0; });

// The renderer reports the foreground tab's top-level host whenever the active tab
// changes or navigates. Proxy routing no longer depends on this: EVERY mode now uses a
// static per-request PAC (see applyProxy), so each request is routed by its own host the
// instant it is made — there is no foreground-dependent re-apply and therefore no window
// in which a fresh navigation's first requests leak the real IP. We only keep activeSiteHost
// up to date for any non-proxy use.
ipcMain.on('proxy:active-site', (_e, host) => {
  activeSiteHost = String(host || '').toLowerCase().replace(/^www\./, '');
});

// App version (shown in the UI so an update is visibly confirmable).
ipcMain.on('app:version', (e) => { e.returnValue = app.getVersion(); });

// --- Global noise-cancel -----------------------------------------------------
// The renderer (NoiseControl) owns the gate setting and applies it to the phones
// directly; it also pushes it here so embedded-browser pages (which capture the
// mic in their own process) can gate getUserMedia. We keep the latest value and
// broadcast changes to every webContents, including the <webview> guests.
let ncState = { on: false, thr: 0 };
ipcMain.on('nc:get', (e) => { e.returnValue = ncState; });
ipcMain.on('nc:set', (_e, s) => {
  ncState = { on: !!(s && s.on), thr: Math.max(0, Math.min(100, (s && s.thr) | 0)) };
  try {
    webContents.getAllWebContents().forEach((wc) => { try { wc.send('nc:update', ncState); } catch (_) {} });
  } catch (_) {}
});

// --- Monitoring IPC --------------------------------------------------------
ipcMain.handle('monitor:heartbeat', async () => {
  try { return await apiCall('heartbeat.php', 'POST'); }
  catch (e) { return { ok: false, error: 'network' }; }
});

// Reachability probe for the connection indicator. ANY HTTP response — even 401/404/
// 500 — proves the internet + backend are reachable; only a real network-level
// failure (DNS/timeout/connection refused) means "no internet". Unauthenticated, so
// it works on the login screen too. This is the authoritative signal — navigator.
// onLine is unreliable in Electron and must NOT be used to decide offline.
ipcMain.handle('net:ping', async () => {
  const ctrl = new AbortController();
  const timer = setTimeout(() => { try { ctrl.abort(); } catch (_) {} }, 7000);
  try {
    const res = await fetch(`${API_BASE}/ping.php`, { method: 'GET', cache: 'no-store', signal: ctrl.signal });
    return { reachable: true, status: res.status };
  } catch (_) {
    return { reachable: false };
  } finally {
    clearTimeout(timer);
  }
});

ipcMain.handle('monitor:event', async (_e, { type, meta }) => {
  try { return await apiCall('event.php', 'POST', { type, meta }); }
  catch (e) { return { ok: false, error: 'network' }; }
});

ipcMain.handle('auth:consent', async () => {
  try { return await apiCall('consent.php', 'POST'); }
  catch (e) { return { ok: false, error: 'network' }; }
});

ipcMain.handle('auth:logout', async () => {
  try {
    const r = await apiCall('logout.php', 'POST');
    currentToken = null;
    gateExit = false;
    stopAppBlocker();
    stopConfigPoll();
    stopSupervisePoll();
    stopAgentMonPoll();
    stopForceLogoutPoll();
    stopInactivityWatch();
    setSupervising(false);
    if (inboundPhone) { try { inboundPhone.stop(); } catch (_) {} inboundPhone = null; } // deregister inbound phone on logout
    currentInbound = null; pushInbound(); // reset the phone UI (back to off) for the next login
    return r;
  } catch (e) { return { ok: false, error: 'network' }; }
});

ipcMain.handle('monitor:violation', async (_e, { url, shot }) => {
  try { return await apiCall('violation.php', 'POST', { url, shot }); }
  catch (e) { return { ok: false, error: 'network' }; }
});

ipcMain.handle('camera:event', async (_e, { reason, shot }) => {
  try { return await apiCall('camera.php', 'POST', { reason, shot }); }
  catch (e) { return { ok: false, error: 'network' }; }
});

// --- Exit (close / minimize) password gate ---------------------------------
ipcMain.handle('exit:verify', async (_e, { password }) => {
  try { return await apiCall('exit_check.php', 'POST', { password }); }
  catch (e) { return { ok: false, error: 'network' }; }
});

ipcMain.handle('exit:do', async (_e, { mode }) => {
  if (mode === 'minimize') {
    allowMinimizeOnce = true;
    adminMinimized = true;     // suppress the keep-foreground watchdog until restored
    cancelForeground();        // cancel any pull-back already scheduled
    // preventMinimize may have made the window non-minimizable; re-enable so the admin's
    // authorized minimize actually goes through (re-locked on restore).
    if (mainWindow) { try { mainWindow.setMinimizable(true); } catch (_) {} mainWindow.minimize(); }
    return { ok: true };
  }
  // close
  allowClose = true;
  await takeAgentOffline();   // de-register the phones first → agent drops to Offline immediately
  await reportClose();
  await clearWinClipboard(); // wipe clipboard + Win+V history before leaving
  if (mainWindow) mainWindow.destroy();
  return { ok: true };
});

// --- Chat IPC --------------------------------------------------------------
ipcMain.handle('chat:contacts', async () => {
  try { return await apiCall('chat_contacts.php', 'GET'); }
  catch (e) { return { ok: false, error: 'network' }; }
});
ipcMain.handle('chat:messages', async (_e, { withId, afterId }) => {
  try { return await apiCall(`chat_messages.php?with=${withId}&after=${afterId || 0}`, 'GET'); }
  catch (e) { return { ok: false, error: 'network' }; }
});
ipcMain.handle('chat:send', async (_e, { to, body }) => {
  try { return await apiCall('chat_send.php', 'POST', { to, body }); }
  catch (e) { return { ok: false, error: 'network' }; }
});
// Admin-only delete-for-everyone. The server enforces admin role + message ownership.
ipcMain.handle('chat:delete', async (_e, { id }) => {
  try { return await apiCall('chat_delete.php', 'POST', { id }); }
  catch (e) { return { ok: false, error: 'network' }; }
});
// Voice notes. The audio payload is larger than a text message, so give it a
// longer timeout than the apiCall default.
ipcMain.handle('chat:voiceSend', async (_e, { to, b64, mime, dur }) => {
  try { return await apiCall('chat_voice.php', 'POST', { to, b64, mime, dur }, 30000); }
  catch (e) { return { ok: false, error: 'network' }; }
});
ipcMain.handle('chat:voiceGet', async (_e, { id }) => {
  try { return await apiCall(`chat_voice_get.php?id=${encodeURIComponent(id)}`, 'GET', null, 30000); }
  catch (e) { return { ok: false, error: 'network' }; }
});
// Typing / recording presence (fire-and-forget; short timeout).
ipcMain.handle('chat:activity', async (_e, { to, state }) => {
  try { return await apiCall('chat_activity.php', 'POST', { to, state }, 8000); }
  catch (e) { return { ok: false, error: 'network' }; }
});

// --- Group chat + sale dispatch IPC ---------------------------------------
ipcMain.handle('sale:action', async (_e, { saleId, action, secs, processorId }) => {
  try { return await apiCall('sale_action.php', 'POST', { sale_id: saleId, action, secs, processor_id: processorId }); }
  catch (e) { return { ok: false, error: 'network' }; }
});
ipcMain.handle('work:status', async (_e, { status }) => {
  try { return await apiCall('work_status.php', 'POST', { status }); }
  catch (e) { return { ok: false, error: 'network' }; }
});
ipcMain.handle('group:activity', async () => {
  try { return await apiCall('group_activity.php', 'GET'); } catch (e) { return { ok: false, error: 'network' }; }
});

// Best-effort: tell the server the app is closing (ends the shift).
let reportedClose = false;
async function reportClose() {
  if (reportedClose || !currentToken) return;
  reportedClose = true;
  try { await apiCall('event.php', 'POST', { type: 'app_closed' }); } catch (e) {}
}

// Take the agent offline on exit so they don't linger as "active" on the inbound
// wallboard. Called from BOTH the exit gate (exit:do — the real close path) and
// before-quit (any other quit path); the once-flag makes it run a single time.
// De-registering the ACD phone makes the server mark the agent offline immediately
// (it handles REGISTER expires=0 by deleting the agent + posting registered=0).
let agentOfflined = false;
async function takeAgentOffline() {
  if (agentOfflined) return;
  agentOfflined = true;
  try { if (inboundPhone) inboundPhone.stop(); } catch (_) {}
  try { if (nativePhone) nativePhone.stop(); } catch (_) {}
  try { await apiCall('acd_agent.php', 'POST', { action: 'pause', reason: 'app closed' }); } catch (_) {}
  await new Promise((r) => setTimeout(r, 350)); // let the SIP de-register flush before the socket closes
  inboundPhone = null; nativePhone = null;
}

app.on('before-quit', async (e) => {
  if (!reportedClose && currentToken) {
    e.preventDefault();
    await takeAgentOffline();   // fallback for quit paths that don't go through the exit gate
    await reportClose();
    await clearWinClipboard(); // safety net for any other quit path
    app.quit();
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
