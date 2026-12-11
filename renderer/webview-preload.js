// webview-preload.js — browser-fidelity shims ONLY (no lockdown, no IPC).
// Runs inside the embedded <webview>, in the page's own world, before the page's
// scripts. Electron leaks a few JS signals (no window.chrome, Electron brands in
// userAgentData, empty plugins, a software WebGL vendor, navigator.webdriver) that,
// combined with the Edge/Chrome UA we send, read as an automated client and trip
// "are you a bot" walls. These shims present the Chromium consistently as the
// ordinary Chrome/Edge it is built on. Nothing here hides that a real person is
// browsing — it just removes self-inflicted inconsistencies.
(() => {
  const def = (o, p, get) => { try { Object.defineProperty(o, p, { get, configurable: true }); } catch (_) {} };
  const ua = navigator.userAgent || '';
  const major = (ua.match(/Chrome\/(\d+)/) || [])[1] || '132';

  // 1) webdriver must not be true.
  def(navigator, 'webdriver', () => false);

  // 2) window.chrome exists in real Chrome/Edge; Electron omits it.
  try {
    if (!window.chrome) window.chrome = {};
    if (!window.chrome.runtime) window.chrome.runtime = {};
    if (!window.chrome.app) window.chrome.app = { isInstalled: false };
  } catch (_) {}

  // 3) userAgentData brands → Edge on Windows (matches the UA main.js sends).
  try {
    const brands = [
      { brand: 'Chromium', version: major },
      { brand: 'Microsoft Edge', version: major },
      { brand: 'Not.A/Brand', version: '24' },
    ];
    const high = {
      architecture: 'x86', bitness: '64', model: '', platform: 'Windows',
      platformVersion: '15.0.0', wow64: false,
      uaFullVersion: major + '.0.0.0',
      fullVersionList: brands.map((b) => ({ brand: b.brand, version: b.version + '.0.0.0' })),
      brands, mobile: false,
    };
    const uaData = {
      brands, mobile: false, platform: 'Windows',
      getHighEntropyValues: (hints) => {
        const out = {};
        (hints || []).forEach((k) => { if (k in high) out[k] = high[k]; });
        out.brands = brands; out.mobile = false; out.platform = 'Windows';
        return Promise.resolve(out);
      },
      toJSON: () => ({ brands, mobile: false, platform: 'Windows' }),
    };
    def(navigator, 'userAgentData', () => uaData);
  } catch (_) {}

  // 4) languages non-empty.
  def(navigator, 'languages', () => ['en-US', 'en']);

  // 5) plugins / mimeTypes non-empty (a bare Electron reports none — a strong bot tell).
  try {
    const mkPlugin = (name, desc, fn) => {
      const p = { name, description: desc, filename: fn, length: 1 };
      p[0] = { type: 'application/pdf', suffixes: 'pdf', description: desc, enabledPlugin: p };
      return p;
    };
    const plugins = [
      mkPlugin('PDF Viewer', 'Portable Document Format', 'internal-pdf-viewer'),
      mkPlugin('Chrome PDF Viewer', 'Portable Document Format', 'internal-pdf-viewer'),
      mkPlugin('Chromium PDF Viewer', 'Portable Document Format', 'internal-pdf-viewer'),
      mkPlugin('Microsoft Edge PDF Viewer', 'Portable Document Format', 'internal-pdf-viewer'),
      mkPlugin('WebKit built-in PDF', 'Portable Document Format', 'internal-pdf-viewer'),
    ];
    def(navigator, 'plugins', () => plugins);
    def(navigator, 'mimeTypes', () => [
      { type: 'application/pdf', suffixes: 'pdf', description: 'Portable Document Format' },
      { type: 'text/pdf', suffixes: 'pdf', description: 'Portable Document Format' },
    ]);
  } catch (_) {}

  // 6) WebGL vendor/renderer → a real GPU string (Electron reports software/SwiftShader).
  try {
    const spoof = {
      37445: 'Google Inc. (Intel)', // UNMASKED_VENDOR_WEBGL
      37446: 'ANGLE (Intel, Intel(R) UHD Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)', // UNMASKED_RENDERER_WEBGL
    };
    const protos = [
      window.WebGLRenderingContext && WebGLRenderingContext.prototype,
      window.WebGL2RenderingContext && WebGL2RenderingContext.prototype,
    ];
    for (const proto of protos) {
      if (!proto || !proto.getParameter) continue;
      const orig = proto.getParameter;
      proto.getParameter = function (p) { return (p in spoof) ? spoof[p] : orig.call(this, p); };
    }
  } catch (_) {}

  // 7) reasonable hardware signals (a real desktop, not a headless box).
  def(navigator, 'hardwareConcurrency', () => 8);
  try { def(navigator, 'deviceMemory', () => 8); } catch (_) {}
})();
