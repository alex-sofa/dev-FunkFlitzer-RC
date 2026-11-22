// Track camera viewer: receives the H.264 frames of one track camera from the relay (WebSocket) and draws them on a canvas.
//   const view = TrackView.create(canvas, { auth, name, onState(state, text), onInfo({width, height, fps}) });   view.close();
// Frame format (relay Relay/server.js "track cameras"): byte 0 = 1 for a key frame, bytes 1-8 = time in microseconds (big endian),
// the rest = one H.264 access unit in Annex B form. The decoder is the browser's WebCodecs VideoDecoder (hardware where available);
// it needs a secure context: https:// or localhost (so over plain http://<lan-host> it cannot work, the state says so).
(function (root) {
  'use strict';

  /** { key, timestampUs, data } of a frame message, or null when it is too short. */
  function parseHeader(u8) {
    if (!u8 || u8.length < 10) return null;
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    return { key: u8[0] === 1, timestampUs: Number(dv.getBigUint64(1)), data: u8.subarray(9) };
  }

  /** The NAL units of an Annex B buffer (start codes 00 00 01 or 00 00 00 01), without the start codes. */
  function splitNals(u8) {
    const nals = [];
    let start = -1;
    for (let i = 0; i + 2 < u8.length; i++) {
      if (u8[i] === 0 && u8[i + 1] === 0 && u8[i + 2] === 1) {
        if (start >= 0) {
          let end = i;
          while (end > start && u8[end - 1] === 0) end--;   // the zero of a four byte start code belongs to the start code
          nals.push(u8.subarray(start, end));
        }
        start = i + 3;
        i += 2;
      }
    }
    if (start >= 0 && start < u8.length) nals.push(u8.subarray(start));
    return nals;
  }

  const nalType = (nal) => nal[0] & 0x1f;   // 5 = IDR slice, 1 = other slice, 6 = SEI, 7 = SPS, 8 = PPS, 9 = access unit delimiter
  const hex2 = (n) => n.toString(16).padStart(2, '0');

  /** Codec string for WebCodecs from an SPS NAL: avc1.<profile><constraints><level>. */
  function codecFromSps(sps) {
    return 'avc1.' + hex2(sps[1]) + hex2(sps[2]) + hex2(sps[3]);
  }

  /** avcC decoder configuration record (what WebCodecs wants as `description` for length-prefixed H.264). */
  function buildAvcC(sps, pps) {
    const out = new Uint8Array(11 + sps.length + pps.length);
    out.set([1, sps[1], sps[2], sps[3], 0xff, 0xe1, sps.length >> 8, sps.length & 0xff]);
    out.set(sps, 8);
    let o = 8 + sps.length;
    out.set([1, pps.length >> 8, pps.length & 0xff], o);
    out.set(pps, o + 3);
    return out;
  }

  /** Annex B access unit -> length-prefixed (4 bytes) NAL units, without SPS / PPS / delimiters (those are in the avcC). */
  function toAvcc(nals) {
    const keep = nals.filter((n) => { const t = nalType(n); return t !== 7 && t !== 8 && t !== 9; });
    let size = 0;
    for (const n of keep) size += 4 + n.length;
    const out = new Uint8Array(size);
    let o = 0;
    for (const n of keep) {
      out[o] = (n.length >>> 24) & 0xff; out[o + 1] = (n.length >>> 16) & 0xff; out[o + 2] = (n.length >>> 8) & 0xff; out[o + 3] = n.length & 0xff;
      out.set(n, o + 4);
      o += 4 + n.length;
    }
    return out;
  }

  const api = { parseHeader, splitNals, nalType, codecFromSps, buildAvcC, toAvcc };
  if (typeof document === 'undefined') {            // Node: tests only
    if (typeof module !== 'undefined') module.exports = api;
    return;
  }

  /** Can this page decode the stream at all? (WebCodecs, secure context) */
  function support() {
    if (typeof VideoDecoder === 'undefined') {
      return { ok: false, reason: root.isSecureContext ? 'This browser cannot decode the video (WebCodecs missing).'
        : 'The track camera needs a secure page: open this site with https:// (plain http:// cannot decode it).' };
    }
    return { ok: true, reason: '' };
  }

  function create(canvas, opts) {
    opts = opts || {};
    const auth = opts.auth || {};
    const emit = (state, text) => { if (opts.onState) opts.onState(state, text || ''); };
    const sup = support();
    const view = { closed: false, frames: 0, fps: 0, close() { view.closed = true; teardown(); } };
    if (!sup.ok) { emit('unsupported', sup.reason); return view; }

    const ctx = canvas.getContext('2d');
    let ws = null, decoder = null, configured = false, needKey = true, retry = null, lastFpsAt = performance.now(), fpsCount = 0;

    function teardown() {
      if (retry) { clearTimeout(retry); retry = null; }
      if (ws) { ws.onclose = null; try { ws.close(); } catch { /* already closed */ } ws = null; }
      if (decoder) { try { decoder.close(); } catch { /* already closed */ } decoder = null; }
      configured = false; needKey = true;
    }

    function makeDecoder() {
      decoder = new VideoDecoder({
        output(frame) {
          if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) { canvas.width = frame.displayWidth; canvas.height = frame.displayHeight; }
          ctx.drawImage(frame, 0, 0, canvas.width, canvas.height);
          frame.close();
          view.frames++; fpsCount++;
          const now = performance.now();
          if (now - lastFpsAt >= 1000) { view.fps = Math.round(fpsCount * 1000 / (now - lastFpsAt)); fpsCount = 0; lastFpsAt = now; }
        },
        error(e) { configured = false; needKey = true; emit('error', 'Decoder: ' + e.message); },
      });
      configured = false;
    }

    function onFrame(u8) {
      const f = parseHeader(u8);
      if (!f) return;
      if (f.key) {
        const nals = splitNals(f.data);
        const sps = nals.find((n) => nalType(n) === 7), pps = nals.find((n) => nalType(n) === 8);
        if (!sps || !pps) return;
        if (!decoder || decoder.state === 'closed') makeDecoder();
        if (!configured) {
          decoder.configure({ codec: codecFromSps(sps), description: buildAvcC(sps, pps), optimizeForLatency: true });
          configured = true;
        }
        needKey = false;
        decoder.decode(new EncodedVideoChunk({ type: 'key', timestamp: f.timestampUs, data: toAvcc(nals) }));
        emit('live');
      } else if (!needKey && configured) {
        if (decoder.decodeQueueSize > 8) { needKey = true; return; }   // falling behind: wait for the next key frame instead of building up delay
        decoder.decode(new EncodedVideoChunk({ type: 'delta', timestamp: f.timestampUs, data: toAvcc(splitNals(f.data)) }));
      }
    }

    function connect() {
      if (view.closed) return;
      const q = new URLSearchParams();
      if (auth.lobby) q.set('lobby', auth.lobby);
      if (auth.password) q.set('password', auth.password);
      q.set('watch', opts.name);
      const proto = (opts.secure !== undefined ? opts.secure : location.protocol === 'https:') ? 'wss' : 'ws';
      ws = new WebSocket(`${proto}://${opts.host || location.host}/?${q}`);
      ws.binaryType = 'arraybuffer';
      emit('connecting');
      ws.onmessage = (ev) => {
        if (typeof ev.data !== 'string') { onFrame(new Uint8Array(ev.data)); return; }
        let m; try { m = JSON.parse(ev.data); } catch { return; }
        if (m.type === 'joined') { if (opts.onInfo) opts.onInfo({ width: m.width, height: m.height, fps: m.fps }); emit('waiting'); }
        else if (m.type === 'track-left') { view.closed = true; emit('ended', 'The track camera left.'); }
        else if (m.type === 'error') { view.closed = m.reason !== 'no such track camera' ? true : view.closed; emit('error', m.reason); }
      };
      ws.onclose = () => {
        ws = null;
        if (decoder) { try { decoder.close(); } catch { /* closed */ } decoder = null; }
        configured = false; needKey = true;
        if (!view.closed) { emit('connecting'); retry = setTimeout(connect, 2000); }
      };
    }
    connect();
    return view;
  }

  Object.assign(api, { support, create });
  root.TrackView = api;
})(typeof window !== 'undefined' ? window : globalThis);
