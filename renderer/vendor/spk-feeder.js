// Inbound call-audio feeder worker (Fix A).
//
// Receives decoded 8 kHz Int16 PCM frames straight from the Electron MAIN process over
// a MessagePort and writes them into a SharedArrayBuffer ring. The speaker AudioWorklet
// drains that ring on the audio thread. Because neither the main process → worker hop
// nor the worker → worklet hop touches the renderer MAIN thread, a busy UI (heavy web
// pages, captions, garbage-collection pauses) can no longer starve call playback — which
// was the cause of the intermittent "customer voice distorted" reports.
//
// The ring is single-producer (this worker) / single-consumer (the worklet), so a pair
// of Atomics-guarded counters is all the synchronisation needed.

let data = null;   // Int16Array view of the ring's sample region
let ctrl = null;   // Int32Array [writeCount, readCount] (absolute sample counts)
let mask = 0;      // ring index mask (ring size is a power of two)

self.onmessage = (e) => {
  const d = e.data || {};
  if (d.sab) {
    try {
      ctrl = new Int32Array(d.sab, 0, 2);
      data = new Int16Array(d.sab, 8, d.ring);
      mask = d.ring - 1;
      const port = d.port;
      if (port) { port.onmessage = onFrame; if (port.start) port.start(); }
      self.postMessage('ready');
    } catch (_) { /* leave uninitialised → the page times out and uses the IPC path */ }
  }
};

function onFrame(ev) {
  if (!data) return;
  const ab = ev.data;
  let pcm;
  try { pcm = (ab instanceof Int16Array) ? ab : new Int16Array(ab); } catch (_) { return; }
  let w = Atomics.load(ctrl, 0);
  for (let i = 0; i < pcm.length; i++) { data[w & mask] = pcm[i]; w++; }
  Atomics.store(ctrl, 0, w); // publish the new write position to the worklet
}
