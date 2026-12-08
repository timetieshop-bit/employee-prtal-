// net-status.js — app-wide internet connectivity indicator + "reconnect" overlay.
//
// Two signals are combined so a real outage is caught even when the NIC still
// looks "up":
//   1. the browser's online/offline events (instant, NIC-level), and
//   2. a heartbeat round-trip to the backend via window.portal.heartbeat()
//      (main process does the request, so this reflects REAL reachability, not
//      just whether a cable is plugged in). Two consecutive failures trip offline.
//
// When offline: a small top-bar icon switches to a red struck-through wifi, and a
// full-screen "Reconnect the internet" overlay appears with a searching animation.
// The moment connectivity returns, both clear automatically — the phones
// re-register on their own (ws links retry every 5s), so nothing else is needed.
window.NetStatus = (function () {
  var offline = false, hbTimer = null;
  var overlay = null, icon = null, since = 0, sinceTimer = null;

  // ---------------------------------------------------------------- styles
  function injectStyle() {
    if (document.getElementById('net-style')) return;
    var s = document.createElement('style');
    s.id = 'net-style';
    s.textContent =
      /* top-bar icon */
      '#net-status{display:inline-flex;align-items:center;gap:6px;border-radius:999px;padding:4px 11px;transition:background .3s,box-shadow .3s,color .3s;}' +
      '#net-status .net-slash{display:none;}' +
      // online — green BORDER only (no fill), with a soft glow
      '#net-status.net-ok{color:#047857;background:transparent;box-shadow:inset 0 0 0 1.5px #10b981,0 0 7px rgba(16,185,129,.5);}' +
      '#net-status.net-ok .net-tx{color:#047857;font-weight:700;}' +
      // offline — red border only, struck-through, blinking
      '#net-status.net-off{color:#dc2626;background:transparent;box-shadow:inset 0 0 0 1.5px #dc2626;animation:netBlink 1.2s ease-in-out infinite;}' +
      '#net-status.net-off .net-slash{display:block;}' +
      '#net-status.net-off .net-tx{color:#dc2626;}' +
      '@keyframes netBlink{0%,100%{opacity:1}50%{opacity:.45}}' +
      /* full-screen overlay */
      '.net-overlay{position:fixed;inset:0;z-index:12000;display:flex;align-items:center;justify-content:center;' +
        'background:radial-gradient(1200px 800px at 50% 30%,#101826 0%,#070b12 70%);color:#eef2f7;' +
        'font-family:inherit;opacity:0;transition:opacity .35s ease;}' +
      '.net-overlay.show{opacity:1;}' +
      '.net-overlay[hidden]{display:none;}' +
      '.net-card{display:flex;flex-direction:column;align-items:center;text-align:center;padding:40px 36px;max-width:440px;}' +
      '.net-waves{position:relative;width:132px;height:132px;margin-bottom:26px;display:flex;align-items:center;justify-content:center;}' +
      '.net-waves .ring{position:absolute;border:3px solid #ef4444;border-radius:50%;opacity:0;' +
        'animation:netRing 2.4s cubic-bezier(.2,.6,.3,1) infinite;}' +
      '.net-waves .r1{width:40px;height:40px;animation-delay:0s;}' +
      '.net-waves .r2{width:80px;height:80px;animation-delay:.5s;}' +
      '.net-waves .r3{width:120px;height:120px;animation-delay:1s;}' +
      '@keyframes netRing{0%{transform:scale(.5);opacity:.0;}20%{opacity:.7;}100%{transform:scale(1);opacity:0;}}' +
      '.net-waves .dot{width:16px;height:16px;border-radius:50%;background:#ef4444;box-shadow:0 0 18px 3px rgba(239,68,68,.6);}' +
      '.net-title{font-size:22px;font-weight:800;letter-spacing:-.01em;margin:0 0 10px;}' +
      '.net-sub{font-size:14px;line-height:1.55;color:#aab4c2;margin:0 0 22px;}' +
      '.net-meta{font-size:12px;color:#7d8899;margin-bottom:22px;min-height:16px;}' +
      '.net-dots{display:inline-flex;gap:7px;margin-bottom:26px;}' +
      '.net-dots i{width:9px;height:9px;border-radius:50%;background:#64748b;display:block;animation:netDot 1.4s ease-in-out infinite;}' +
      '.net-dots i:nth-child(2){animation-delay:.2s;}.net-dots i:nth-child(3){animation-delay:.4s;}' +
      '@keyframes netDot{0%,100%{transform:translateY(0);opacity:.4;}50%{transform:translateY(-6px);opacity:1;}}' +
      '.net-retry{border:1px solid #2b3647;background:#17202e;color:#dbe4ef;border-radius:10px;padding:10px 20px;' +
        'font-size:13px;font-weight:600;cursor:pointer;transition:background .15s;}' +
      '.net-retry:hover{background:#1f2a3a;}';
    document.head.appendChild(s);
  }

  // ---------------------------------------------------------------- overlay
  function buildOverlay() {
    if (overlay) return;
    injectStyle();
    overlay = document.createElement('div');
    overlay.className = 'net-overlay';
    overlay.hidden = true;
    overlay.innerHTML =
      '<div class="net-card">' +
        '<div class="net-waves"><span class="ring r1"></span><span class="ring r2"></span><span class="ring r3"></span><span class="dot"></span></div>' +
        '<h1 class="net-title">Reconnect the internet</h1>' +
        '<p class="net-sub">Your connection dropped, so calls are paused. Keep this window open — everything resumes automatically the moment you’re back online.</p>' +
        '<div class="net-meta" id="net-meta"></div>' +
        '<div class="net-dots"><i></i><i></i><i></i></div>' +
        '<button class="net-retry" id="net-retry">Try now</button>' +
      '</div>';
    document.body.appendChild(overlay);
    var btn = overlay.querySelector('#net-retry');
    if (btn) btn.addEventListener('click', function () { fails = 0; evaluate(); });
  }

  function fmtSince() {
    if (!since) return '';
    var s = Math.round((Date.now() - since) / 1000);
    if (s < 60) return 'Offline for ' + s + 's';
    var m = Math.floor(s / 60), r = s % 60;
    return 'Offline for ' + m + 'm ' + (r < 10 ? '0' : '') + r + 's';
  }
  function paintMeta() { var m = overlay && overlay.querySelector('#net-meta'); if (m) m.textContent = fmtSince(); }

  // ---------------------------------------------------------------- icon
  function paintIcon() {
    if (!icon) icon = document.getElementById('net-status');
    if (!icon) return;
    icon.classList.toggle('net-off', offline);
    icon.classList.toggle('net-ok', !offline);
    var tx = icon.querySelector('.net-tx');
    if (tx) tx.textContent = offline ? 'Offline' : 'Online';
    icon.title = offline ? 'No internet connection' : 'Internet connected';
  }

  // ---------------------------------------------------------------- state
  function setOffline() {
    if (offline) { paintMeta(); return; }
    offline = true; since = Date.now();
    buildOverlay(); paintIcon();
    overlay.hidden = false;
    // next frame → fade in
    requestAnimationFrame(function () { requestAnimationFrame(function () { overlay.classList.add('show'); }); });
    paintMeta();
    if (sinceTimer) clearInterval(sinceTimer);
    sinceTimer = setInterval(paintMeta, 1000);
  }
  function setOnline() {
    var was = offline;
    offline = false; since = 0;
    paintIcon();                       // always repaint so the green pill shows
    if (!was) return;                  // was already online — nothing to tear down
    if (sinceTimer) { clearInterval(sinceTimer); sinceTimer = null; }
    if (overlay) {
      overlay.classList.remove('show');
      setTimeout(function () { if (!offline && overlay) overlay.hidden = true; }, 400);
    }
  }

  // ---------------------------------------------------------------- probe
  // Authoritative check: ask the main process to ACTUALLY reach the backend
  // (ping.php). Any HTTP response — even a pre-login 401 — means the internet is up;
  // only a true no-route failure means offline. navigator.onLine is deliberately NOT
  // used to decide: in Electron it reports "offline" even on a live ethernet link,
  // which is exactly what showed the reconnect screen / struck-Wi-Fi icon while
  // actually connected. We only use its events as a hint to re-check sooner.
  var checking = false, fails = 0, startedAt = Date.now();
  var FAIL_TRIP = 3;     // consecutive unreachable results before we show the overlay
  var GRACE_MS = 8000;   // never show offline during the first few seconds (cold start)

  function markFail() {
    fails++;
    if (fails >= FAIL_TRIP && (Date.now() - startedAt) > GRACE_MS) setOffline();
  }
  function evaluate() {
    if (checking) return;
    if (!(window.portal && typeof window.portal.netPing === 'function')) {
      setOnline(); return; // no probe available — don't guess the user offline
    }
    checking = true;
    Promise.resolve().then(function () { return window.portal.netPing(); })
      .then(function (r) {
        checking = false;
        if (r && r.reachable) { fails = 0; setOnline(); }
        else markFail();
      })
      .catch(function () { checking = false; markFail(); });
  }

  // ---------------------------------------------------------------- init
  function init() {
    injectStyle();   // load the pill CSS now (hides the slash + styles the pill) so the
                     // correct look shows immediately on startup, not only once offline
    icon = document.getElementById('net-status');
    paintIcon();
    // NIC events are only hints to re-check immediately — never the decision itself.
    window.addEventListener('offline', evaluate);
    window.addEventListener('online', function () { fails = 0; evaluate(); });
    evaluate();
    hbTimer = setInterval(evaluate, 5000);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();

  return { isOffline: function () { return offline; }, check: evaluate };
})();
