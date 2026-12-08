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
  var HB_MS = 5000;     // heartbeat cadence
  var TIMEOUT = 8000;   // a probe slower than this counts as a failure
  var FAIL_TRIP = 2;    // consecutive failures before we declare offline

  var offline = false, failCount = 0, hbTimer = null, probing = false;
  var overlay = null, icon = null, since = 0, sinceTimer = null;

  // ---------------------------------------------------------------- styles
  function injectStyle() {
    if (document.getElementById('net-style')) return;
    var s = document.createElement('style');
    s.id = 'net-style';
    s.textContent =
      /* top-bar icon */
      '#net-status{display:inline-flex;align-items:center;gap:6px;}' +
      '#net-status .net-slash{display:none;}' +
      '#net-status.net-off{color:#dc2626;}' +
      '#net-status.net-off .net-slash{display:block;}' +
      '#net-status.net-off .net-tx{color:#dc2626;}' +
      '#net-status.net-off{animation:netBlink 1.2s ease-in-out infinite;}' +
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
    if (btn) btn.addEventListener('click', function () { failCount = 0; tick(); });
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
    if (!offline) return;
    offline = false; since = 0;
    paintIcon();
    if (sinceTimer) { clearInterval(sinceTimer); sinceTimer = null; }
    if (overlay) {
      overlay.classList.remove('show');
      setTimeout(function () { if (!offline && overlay) overlay.hidden = true; }, 400);
    }
  }

  // ---------------------------------------------------------------- probe
  function probe() {
    // A heartbeat to the backend via main. Treat a rejection, an {ok:false}, or a
    // timeout as "no connectivity". If no heartbeat API exists, fall back to onLine.
    if (!(window.portal && typeof window.portal.heartbeat === 'function')) {
      return Promise.resolve(navigator.onLine !== false);
    }
    return Promise.race([
      Promise.resolve().then(function () { return window.portal.heartbeat(); })
        .then(function (r) { return !(r === false || (r && r.ok === false)); })
        .catch(function () { return false; }),
      new Promise(function (res) { setTimeout(function () { res(false); }, TIMEOUT); })
    ]);
  }

  function tick() {
    if (probing) return;
    probing = true;
    probe().then(function (good) {
      probing = false;
      if (navigator.onLine === false) good = false; // NIC says down → trust it
      if (good) { failCount = 0; setOnline(); }
      else { failCount++; if (failCount >= FAIL_TRIP) setOffline(); }
    });
  }

  // ---------------------------------------------------------------- init
  function init() {
    icon = document.getElementById('net-status');
    paintIcon();
    // Instant NIC-level signals.
    window.addEventListener('offline', function () { failCount = FAIL_TRIP; setOffline(); });
    window.addEventListener('online', function () { failCount = 0; tick(); });
    // Confirming heartbeat loop.
    tick();
    hbTimer = setInterval(tick, HB_MS);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();

  return { isOffline: function () { return offline; }, check: tick };
})();
