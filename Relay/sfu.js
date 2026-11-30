'use strict';
// Media forwarder (SFU) for WebRTC cars that ask for it (sender join with `sfu: true`, e.g. PiStreamer).
//
// Why: a WebRTC car has one peer-to-peer stream to its driver; spectators (VIEW page, every player's split screen) cannot be given a copy by the car without
// multiplying its Wi-Fi uplink. So the car sends ONE stream to this relay, and the relay copies the RTP packets to every browser:
//
//   car --(one WebRTC connection)--> relay --(one WebRTC connection per browser)--> driver (video main + rear, data channel "control")
//                                                                              \--> spectators (video main)
//
//   * the relay is the car's "receiver": it answers the car's offer; for every browser it makes an offer of its own (the browsers' existing code answers it);
//   * RTP packets are forwarded as they are (no decoding, no encoding): payload type and SSRC are rewritten, header extensions dropped;
//   * a browser starts at a key frame (the relay waits for the next one and asks the car for it, at most once per 700 ms);
//   * lost packets on a browser's leg are repaired from the relay's history (werift's sender answers NACKs), not from the car;
//   * picture loss reports (PLI / FIR) of all browsers are merged into one rate-limited request to the car;
//   * the data channel "control" is bridged: the driver's control frames go to the car, the car's status text goes to the driver;
//   * the car is told how many browsers watch ({type:'watchers', count}) so it can stop sending while nobody does.
// Library: werift (pure TypeScript WebRTC, MIT). If it is not installed the relay runs without this feature.

let werift = null;
try { werift = require('werift'); } catch { /* not installed: available() is false */ }

const PLI_MIN_GAP_MS = 700;

const H264 = () => new werift.RTCRtpCodecParameters({
  mimeType: 'video/H264', clockRate: 90000, payloadType: 98,
  rtcpFeedback: [{ type: 'nack' }, { type: 'nack', parameter: 'pli' }, { type: 'goog-remb' }],
  parameters: 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f',
});

// VP8 is for the small rear-view picture of the Android app (its second video track is VP8 so it never takes a hardware H.264 encoder)
const VP8 = () => new werift.RTCRtpCodecParameters({
  mimeType: 'video/VP8', clockRate: 90000, payloadType: 96,
  rtcpFeedback: [{ type: 'nack' }, { type: 'nack', parameter: 'pli' }, { type: 'goog-remb' }],
});
const CODECS = { h264: H264, vp8: VP8 };
const codecName = (c) => (c && /vp8/i.test(c.mimeType || c.name || '') ? 'vp8' : 'h264');

/** VP8 (RFC 7741): the first packet of a key frame has S=1, partition 0 and the P bit of the frame header clear. */
function vp8StartsKeyframe(p) {
  if (!p || p.length < 4) return false;
  let off = 1;
  if (p[0] & 0x80) {                                   // X: extension byte(s) follow
    const x = p[1]; off = 2;
    if (x & 0x80) off += (p[off] & 0x80) ? 2 : 1;      // I: picture id, 7 or 15 bits
    if (x & 0x40) off += 1;                            // L: TL0PICIDX
    if (x & 0x30) off += 1;                            // T / K: TID, KEYIDX
  }
  if (!(p[0] & 0x10) || (p[0] & 0x07) !== 0 || off >= p.length) return false;   // S bit, partition id 0
  return (p[off] & 0x01) === 0;
}

/** True when this RTP payload starts a picture a decoder can begin with: SPS, PPS or IDR (single NAL, STAP-A or the first FU-A fragment of an IDR). */
function startsKeyframe(payload, codec) {
  if (codec === 'vp8') return vp8StartsKeyframe(payload);
  if (!payload || payload.length < 2) return false;
  const t = payload[0] & 0x1f;
  if (t === 5 || t === 7 || t === 8) return true;
  if (t === 24) {   // STAP-A: aggregated NAL units, each with a 16 bit size
    let off = 1;
    while (off + 2 < payload.length) {
      const size = payload.readUInt16BE(off);
      const nt = payload[off + 2] & 0x1f;
      if (nt === 5 || nt === 7 || nt === 8) return true;
      off += 2 + size;
    }
    return false;
  }
  if (t === 28) return (payload[1] & 0x80) !== 0 && (payload[1] & 0x1f) === 5;   // FU-A: start bit and NAL type IDR
  return false;
}

/** mid -> 'main' | 'rear' from the msid lines of the car's offer ("rear" as stream id or track id marks the mirror camera). */
function parseOfferRoles(sdp) {
  const roles = new Map();
  let mid = null, role = 'main', isVideo = false;
  const flush = () => { if (isVideo && mid !== null) roles.set(mid, role); };
  for (const line of String(sdp).split(/\r?\n/)) {
    if (line.startsWith('m=')) { flush(); mid = null; role = 'main'; isVideo = line.startsWith('m=video'); }
    else if (line.startsWith('a=mid:')) mid = line.slice(6).trim();
    else if (line.startsWith('a=msid:')) { const [stream, track] = line.slice(7).trim().split(/\s+/); if (stream === 'rear' || track === 'rear0') role = 'rear'; }
  }
  flush();
  return roles;
}

/** mid -> 'h264' | 'vp8': the car's first choice (the first of the two in the m-line's payload type order); the answer follows it. */
function parseOfferCodecs(sdp) {
  const out = new Map();
  let mid = null, order = [], names = new Map(), isVideo = false;
  const flush = () => {
    if (!isVideo || mid === null) return;
    for (const pt of order) { const n = names.get(pt); if (n === 'h264' || n === 'vp8') { out.set(mid, n); return; } }
  };
  for (const line of String(sdp).split(/\r?\n/)) {
    if (line.startsWith('m=')) { flush(); mid = null; names = new Map(); isVideo = line.startsWith('m=video'); order = line.split(' ').slice(3); }
    else if (line.startsWith('a=mid:')) mid = line.slice(6).trim();
    else if (line.startsWith('a=rtpmap:')) { const m = /^a=rtpmap:(\d+) ([A-Za-z0-9]+)\//.exec(line); if (m) names.set(m[1], m[2].toLowerCase()); }
  }
  flush();
  return out;
}

const candidateJson =(c) => (c && typeof c.toJSON === 'function' ? c.toJSON() : c);

class Hub {
  constructor(sfu, key) {
    this.sfu = sfu; this.key = key;
    this.car = null;               // the car's signaling socket
    this.up = null;                // { pc, roles, tracks: Map(role -> {track, receiver}), dc, dead }
    this.clients = new Map();      // ws -> { ws, role, pc, senders, dc, connected, needKey, offered }
    this.lastPli = 0;
    this.stat = { rtpIn: 0, rtpOut: 0, pli: 0, offers: 0 };
  }

  log(...a) { this.sfu.log(`[sfu] ${this.key}:`, ...a); }
  send(ws, obj) { this.sfu.send(ws, obj); }

  // ---- the car (uplink) ------------------------------------------------------------------------------------------------
  attachCar(ws) { this.car = ws; this.notifyWatchers(); }

  detachCar(ws) {
    if (this.car !== ws) return;
    this.car = null;
    this.closeUplink();
  }

  async carOffer(sdp) {
    this.closeUplink();
    const pc = new werift.RTCPeerConnection(this.sfu.config());
    const up = { pc, roles: parseOfferRoles(sdp), codecs: parseOfferCodecs(sdp), tracks: new Map(), dc: null, dead: false };
    this.up = up;
    pc.onIceCandidate.subscribe((c) => { if (c && !up.dead) this.send(this.car, { type: 'candidate', ...candidateJson(c) }); });
    pc.onTrack.subscribe((track) => this.onUplinkTrack(up, track));
    pc.onDataChannel.subscribe((dc) => this.onCarChannel(up, dc));
    pc.connectionStateChange.subscribe((s) => {
      if (up.dead) return;
      this.log('car leg', s);
      if (s === 'failed' || s === 'closed') { if (this.up === up) { up.dead = true; this.up = null; this.dropClientPcs(); } }
    });
    await pc.setRemoteDescription(new werift.RTCSessionDescription(sdp, 'offer'));
    const wanted = up.codecs;   // answer with the codec the car prefers on each m-line (the app sends its rear picture as VP8, the main one as H.264)
    for (const t of pc.getTransceivers()) { const n = wanted.get(t.mid); if (n && t.setCodecPreferences) t.setCodecPreferences([CODECS[n]()]); }
    await pc.setLocalDescription(await pc.createAnswer());
    if (up.dead) return;
    this.send(this.car, { type: 'answer', sdp: pc.localDescription.sdp });
    for (const c of this.clients.values()) if (!c.pc) this.offerTo(c).catch((e) => this.log('offer failed', e.message));
  }

  async carCandidate(msg) {
    if (!this.up || !msg.candidate) return;
    try { await this.up.pc.addIceCandidate({ candidate: msg.candidate, sdpMid: msg.sdpMid, sdpMLineIndex: msg.sdpMLineIndex }); } catch (e) { this.log('car candidate ignored:', e.message); }
  }

  onUplinkTrack(up, track) {
    const tr = up.pc.getTransceivers().find((t) => t.receiver && t.receiver.track === track);
    const role = (tr && up.roles.get(tr.mid)) || (up.tracks.size ? 'rear' : 'main');
    const codec = (tr && up.codecs.get(tr.mid)) || codecName(tr && tr.codecs && tr.codecs[0]);
    up.tracks.set(role, { track, receiver: tr ? tr.receiver : null, codec });
    track.onReceiveRtp.subscribe((rtp) => this.forward(role, rtp));
    this.log(`uplink track ${role} (ssrc ${track.ssrc}, ${codec})`);
  }

  onCarChannel(up, dc) {
    if (dc.label !== 'control' && dc.label !== 'telemetry') return;
    if (dc.label === 'control') up.dc = dc;
    dc.onMessage.subscribe((m) => {   // the car's status text and sensor data -> the driver (same channel name)
      const d = this.driver();
      const out = d && (dc.label === 'control' ? d.dc : d.tdc);
      if (out && out.readyState === 'open') { try { out.send(m); } catch { /* channel closing */ } }
    });
  }

  closeUplink() {
    const up = this.up;
    this.up = null;
    if (!up) return;
    up.dead = true;
    try { up.pc.close(); } catch { /* already closed */ }
    this.dropClientPcs();
  }

  // ---- the browsers (downlinks) -------------------------------------------------------------------------------------------
  driver() { for (const c of this.clients.values()) if (c.role === 'receiver') return c; return null; }

  addClient(ws, role) {
    const old = this.clients.get(ws);
    if (old) this.closeClientPc(old);   // the same browser again: start over
    const c = { ws, role, pc: null, senders: {}, dc: null, connected: false, needKey: {}, offered: false };
    this.clients.set(ws, c);
    this.notifyWatchers();
    if (this.up && this.up.tracks.size) this.offerTo(c).catch((e) => this.log('offer failed', e.message));
  }

  removeClient(ws) {
    const c = this.clients.get(ws);
    if (!c) return;
    this.clients.delete(ws);
    this.closeClientPc(c);
    this.notifyWatchers();
  }

  closeClientPc(c) {
    if (c.pc) { try { c.pc.close(); } catch { /* already closed */ } }
    c.pc = null; c.senders = {}; c.dc = null; c.tdc = null; c.connected = false; c.needKey = {};
  }

  dropClientPcs() { for (const c of this.clients.values()) this.closeClientPc(c); }

  async offerTo(c) {
    const up = this.up;
    if (!up || c.pc) return;
    const pc = new werift.RTCPeerConnection(this.sfu.config());
    c.pc = pc;
    const wanted = c.role === 'receiver' ? ['main', 'rear'] : ['main'];   // spectators get the main camera only
    for (const role of wanted) {
      if (!up.tracks.has(role)) continue;
      const track = new werift.MediaStreamTrack({ kind: 'video' });
      const sender = pc.addTrack(track, new werift.MediaStream({ id: role }));   // the cockpit tells the mirror by the stream id "rear"
      const tr = pc.getTransceivers().find((t) => t.sender === sender);
      if (tr && tr.setCodecPreferences) tr.setCodecPreferences([CODECS[up.tracks.get(role).codec || 'h264']()]);   // same codec as the car sends: packets are copied, not converted
      c.senders[role] = sender;
      c.needKey[role] = true;
      sender.onKeyFrameRequest.subscribe(() => this.requestKeyFrame());
    }
    if (c.role === 'receiver') {
      c.dc = pc.createDataChannel('control', { ordered: false, maxRetransmits: 0 });
      c.dc.onMessage.subscribe((m) => {   // the driver's control frame -> the car
        const dc = this.up && this.up.dc;
        if (dc && dc.readyState === 'open') { try { dc.send(m); } catch { /* channel closing */ } }
      });
      c.tdc = pc.createDataChannel('telemetry', { ordered: false, maxRetransmits: 0 });   // sensor data of the phone (GPS, g-force); idle for cars without
    }
    pc.onIceCandidate.subscribe((cand) => { if (cand && c.pc === pc) this.send(c.ws, { type: 'candidate', ...candidateJson(cand) }); });
    pc.connectionStateChange.subscribe((s) => {
      if (c.pc !== pc) return;
      c.connected = s === 'connected';
      if (s === 'connected') { this.log(`${c.role} leg connected`); this.requestKeyFrame(true); }
    });
    await pc.setLocalDescription(await pc.createOffer());
    if (c.pc !== pc) return;
    this.stat.offers++;
    this.send(c.ws, { type: 'offer', sdp: pc.localDescription.sdp });
  }

  async clientAnswer(ws, sdp) {
    const c = this.clients.get(ws);
    if (!c || !c.pc) return;
    await c.pc.setRemoteDescription(new werift.RTCSessionDescription(sdp, 'answer'));
  }

  async clientCandidate(ws, msg) {
    const c = this.clients.get(ws);
    if (!c || !c.pc || !msg.candidate) return;
    try { await c.pc.addIceCandidate({ candidate: msg.candidate, sdpMid: msg.sdpMid, sdpMLineIndex: msg.sdpMLineIndex }); } catch (e) { this.log('candidate ignored:', e.message); }
  }

  // ---- the media ----------------------------------------------------------------------------------------------------------------
  forward(role, rtp) {
    this.stat.rtpIn++;
    if (!this.clients.size) return;
    const up = this.up, ut = up && up.tracks.get(role);
    const kf = startsKeyframe(rtp.payload, ut && ut.codec);
    const h = rtp.header;
    for (const c of this.clients.values()) {
      const s = c.senders[role];
      if (!s || !c.connected || !s.codec) continue;
      if (c.needKey[role]) { if (!kf) continue; c.needKey[role] = false; }   // a browser starts at a key frame
      const hdr = new werift.RtpHeader({ version: 2, payloadType: s.codec.payloadType, sequenceNumber: h.sequenceNumber, timestamp: h.timestamp, ssrc: s.ssrc, marker: h.marker });
      s.sendRtp(new werift.RtpPacket(hdr, rtp.payload)).catch(() => {});
      this.stat.rtpOut++;
    }
  }

  /** One request to the car for all the browsers' picture loss reports and new arrivals (at most one per 700 ms). */
  requestKeyFrame(force) {
    const up = this.up;
    if (!up) return;
    const now = Date.now();
    if (!force && now - this.lastPli < PLI_MIN_GAP_MS) return;
    if (now - this.lastPli < 150) return;
    this.lastPli = now;
    this.stat.pli++;
    for (const t of up.tracks.values()) if (t.receiver) t.receiver.sendRtcpPLI(t.track.ssrc).catch(() => {});
  }

  notifyWatchers() { if (this.car) this.send(this.car, { type: 'watchers', count: this.clients.size }); }

  close() {
    this.closeUplink();
    for (const c of this.clients.values()) this.closeClientPc(c);
    this.clients.clear();
    this.car = null;
  }
}

function createSfu(opts = {}) {
  const log = opts.log || (() => {});
  const send = opts.send || ((ws, obj) => { if (ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj)); });
  const hubs = new Map();
  const sfu = {
    log, send,
    config() {
      const c = { iceServers: [], codecs: { audio: [], video: [H264(), VP8()] } };
      if (opts.portRange) c.icePortRange = opts.portRange;
      if (opts.hostAddresses && opts.hostAddresses.length) c.iceAdditionalHostAddresses = opts.hostAddresses;
      return c;
    },
    peek(key) { return hubs.get(key); },
    hub(key) { let h = hubs.get(key); if (!h) { h = new Hub(sfu, key); hubs.set(key, h); } return h; },
    drop(key) { const h = hubs.get(key); if (h) { h.close(); hubs.delete(key); } },
    stats() { return [...hubs].map(([key, h]) => ({ key, clients: h.clients.size, ...h.stat, up: !!h.up })); },
    closeAll() { for (const k of [...hubs.keys()]) sfu.drop(k); },
  };
  return sfu;
}

module.exports = { available: () => !!werift, createSfu, startsKeyframe, parseOfferRoles, parseOfferCodecs };
