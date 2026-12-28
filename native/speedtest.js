// Background network test for the logged-in agent, triggered on demand by an admin.
// Throughput → Cloudflare (true internet speed); latency/jitter/loss → the VPS over
// UDP (where RTP actually goes), via a small echo responder on the VPS. Local IP +
// MAC come from the OS; the public IP is filled in server-side from the request.
const os = require('os');
const dgram = require('dgram');

function activeIface() {
  const ifs = os.networkInterfaces();
  for (const name of Object.keys(ifs)) {
    for (const a of ifs[name] || []) {
      if (a.family === 'IPv4' && !a.internal) return { name, ip: a.address, mac: a.mac };
    }
  }
  return { name: '', ip: '', mac: '' };
}

// Download over several parallel connections (like speed.cloudflare.com) so a
// fast link is actually saturated — a single stream under-reads by ~half because
// of TCP slow-start and no parallelism. Each stream is independent (its own
// try/catch) so one failing connection never zeroes the whole result, and if the
// parallel attempt somehow yields nothing we fall back to a single large stream.
async function downloadOnce(perBytes, streams, timeoutMs) {
  const ctl = new AbortController();
  const t = setTimeout(() => { try { ctl.abort(); } catch (_) {} }, timeoutMs);
  const state = { total: 0, first: 0 };
  const one = async () => {
    try {
      const res = await fetch(`https://speed.cloudflare.com/__down?bytes=${perBytes}`, { signal: ctl.signal, cache: 'no-store' });
      if (!res || !res.ok || !res.body) return;
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!state.first) state.first = Date.now();
        state.total += value.length;
      }
    } catch (_) { /* this stream failed; the others still count */ }
  };
  const wall = Date.now();
  await Promise.all(Array.from({ length: streams }, one)); // each `one` catches, so this never rejects
  clearTimeout(t);
  const secs = (Date.now() - (state.first || wall)) / 1000;
  return { mbps: (secs > 0 && state.total > 0) ? +(((state.total * 8) / secs) / 1e6).toFixed(2) : 0, bytes: state.total };
}
async function measureDownload(perBytes, streams, timeoutMs) {
  const r = await downloadOnce(perBytes, streams, timeoutMs);
  if (r.bytes > 0) return r;
  return await downloadOnce(perBytes * streams, 1, timeoutMs); // fallback: one big stream
}

async function uploadOnce(perBytes, streams, timeoutMs) {
  const ctl = new AbortController();
  const t = setTimeout(() => { try { ctl.abort(); } catch (_) {} }, timeoutMs);
  const start = Date.now();
  let okBytes = 0;
  const one = async () => {
    try {
      const res = await fetch('https://speed.cloudflare.com/__up', {
        method: 'POST', body: Buffer.alloc(perBytes), signal: ctl.signal,
        headers: { 'Content-Type': 'application/octet-stream' },
      });
      if (res && res.ok) okBytes += perBytes;
    } catch (_) { /* this stream failed; the others still count */ }
  };
  await Promise.all(Array.from({ length: streams }, one));
  clearTimeout(t);
  const secs = (Date.now() - start) / 1000;
  return { mbps: (secs > 0 && okBytes > 0) ? +(((okBytes * 8) / secs) / 1e6).toFixed(2) : 0, bytes: okBytes };
}
async function measureUpload(perBytes, streams, timeoutMs) {
  const r = await uploadOnce(perBytes, streams, timeoutMs);
  if (r.bytes > 0) return r;
  return await uploadOnce(perBytes * streams, 1, timeoutMs);
}

// Send `count` UDP probes to the VPS echo, spaced `gapMs`, wait `tailMs` for stragglers.
function measureUdp(host, port, count, gapMs, tailMs) {
  return new Promise((resolve) => {
    let sock;
    try { sock = dgram.createSocket('udp4'); }
    catch (_) { return resolve({ latency: null, jitter: null, loss: 100, min: null, max: null, sent: 0, recv: 0 }); }
    const sentAt = new Array(count).fill(0);
    const rtts = []; // arrival order
    let recv = 0, done = false;
    sock.on('message', (msg) => {
      if (!msg || msg.length < 4) return;
      const seq = msg.readUInt32BE(0);
      if (seq >= 0 && seq < count && sentAt[seq]) {
        rtts.push(Date.now() - sentAt[seq]);
        sentAt[seq] = 0; // dedupe
        recv++;
      }
    });
    sock.on('error', () => {}); // ignore — shows up as loss
    const finish = () => {
      if (done) return; done = true;
      try { sock.close(); } catch (_) {}
      const loss = +(((count - recv) / count) * 100).toFixed(1);
      const avg = recv ? +(rtts.reduce((s, x) => s + x, 0) / recv).toFixed(1) : null;
      const min = recv ? Math.min.apply(null, rtts) : null;
      const max = recv ? Math.max.apply(null, rtts) : null;
      let jit = null;
      if (recv > 1) { let d = 0; for (let i = 1; i < rtts.length; i++) d += Math.abs(rtts[i] - rtts[i - 1]); jit = +(d / (rtts.length - 1)).toFixed(1); }
      resolve({ latency: avg, jitter: jit, loss, min, max, sent: count, recv });
    };
    let i = 0;
    const sendOne = () => {
      if (i >= count) { setTimeout(finish, tailMs); return; }
      const buf = Buffer.alloc(16);
      buf.writeUInt32BE(i, 0);
      buf.writeDoubleBE(Date.now(), 4);
      sentAt[i] = Date.now();
      try { sock.send(buf, port, host, () => {}); } catch (_) {}
      i++;
      setTimeout(sendOne, gapMs);
    };
    // Bind an ephemeral local port first so replies are reliably delivered, then send.
    try { sock.bind(0, () => sendOne()); } catch (_) { sendOne(); }
  });
}

// Runs the full test. Never throws — a failed leg just comes back null.
async function runSpeedTest(opts) {
  opts = opts || {};
  const udpHost = opts.udpHost, udpPort = opts.udpPort || 40400;
  const iface = activeIface();
  const out = {
    local_ip: iface.ip, mac: iface.mac,
    download_mbps: null, upload_mbps: null,
    latency_ms: null, jitter_ms: null, loss_pct: null,
  };
  let down = null, up = null;
  // 4 parallel streams, ~15 MB each (≈60 MB) down / ~10 MB each (≈40 MB) up — saturates
  // the link to read true throughput, time-capped so slow links still finish.
  try { down = await measureDownload(15000000, 4, 25000); out.download_mbps = down.mbps; } catch (_) {}
  try { up = await measureUpload(10000000, 4, 25000); out.upload_mbps = up.mbps; } catch (_) {}
  let udp = { latency: null, jitter: null, loss: null, min: null, max: null, sent: 0, recv: 0 };
  if (udpHost) { try { udp = await measureUdp(udpHost, udpPort, 30, 25, 1500); } catch (_) {} }
  out.latency_ms = udp.latency; out.jitter_ms = udp.jitter; out.loss_pct = udp.loss;
  out.extra = JSON.stringify({
    rttMin: udp.min, rttMax: udp.max, probesSent: udp.sent, probesRecv: udp.recv,
    iface: iface.name, platform: process.platform,
    downBytes: down ? down.bytes : 0, upBytes: up ? up.bytes : 0,
    at: new Date().toISOString(),
  });
  return out;
}

module.exports = { runSpeedTest };
