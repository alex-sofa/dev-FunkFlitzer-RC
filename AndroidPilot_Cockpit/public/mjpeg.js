// Picture of a Wi-Fi camera car (ESPPilot): one JPEG frame per WebSocket message, drawn on a canvas.
// Frames are never queued: while one is being decoded only the newest newer one is kept, so the picture stays current
// and the delay cannot grow when the browser or the network stalls.
// Pure helpers are also loaded by Node for tests (module.exports).
(function (root) {
  'use strict';

  /** Does the buffer start with the JPEG marker FF D8? */
  function isJpeg(buf) {
    if (!buf || buf.byteLength < 2) return false;
    const u = new Uint8Array(buf, 0, 2);
    return u[0] === 0xFF && u[1] === 0xD8;
  }

  /**
   * Runs `process(item)` one item at a time; items pushed meanwhile replace each other (only the newest waits).
   * `dropped` counts the items that were replaced before they were processed.
   */
  function createLatestOnly(process) {
    let busy = false;
    let pending;
    let hasPending = false;
    const q = { dropped: 0, processed: 0 };
    function run(item) {
      busy = true;
      Promise.resolve().then(() => process(item)).catch(() => {}).then(() => {
        busy = false;
        q.processed++;
        if (hasPending) { const n = pending; pending = undefined; hasPending = false; run(n); }
      });
    }
    q.push = (item) => {
      if (!busy) return run(item);
      if (hasPending) q.dropped++;
      pending = item; hasPending = true;
    };
    return q;
  }

  const api = { isJpeg, createLatestOnly };
  if (typeof document === 'undefined') {
    if (typeof module !== 'undefined') module.exports = api;
    return;
  }

  /** Draws incoming JPEG frames on `canvas`; stats() gives fps / kbit/s / size once per call (call it every second). */
  function createView(canvas) {
    const ctx = canvas.getContext('2d');
    let frames = 0, bytes = 0, lastStats = performance.now(), width = 0, height = 0, avgKB = 0;
    const decoder = createLatestOnly(async (buf) => {
      const bmp = await createImageBitmap(new Blob([buf], { type: 'image/jpeg' }));
      if (canvas.width !== bmp.width || canvas.height !== bmp.height) { canvas.width = bmp.width; canvas.height = bmp.height; }
      ctx.drawImage(bmp, 0, 0);
      width = bmp.width; height = bmp.height;
      bmp.close();
      frames++;
    });
    return {
      push(buf) { if (isJpeg(buf)) { bytes += buf.byteLength; decoder.push(buf); } },
      clear() { ctx.clearRect(0, 0, canvas.width, canvas.height); },
      stats() {
        const now = performance.now(), dt = Math.max(1, now - lastStats) / 1000;
        const s = { fps: frames / dt, kbps: bytes * 8 / 1000 / dt, width, height, avgKB: frames ? bytes / frames / 1024 : avgKB, dropped: decoder.dropped };
        avgKB = s.avgKB; frames = 0; bytes = 0; lastStats = now;
        return s;
      },
    };
  }

  api.createView = createView;
  root.Mjpeg = api;
})(typeof window !== 'undefined' ? window : globalThis);
