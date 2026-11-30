'use strict';
// The media forwarder (sfu.js): a WebRTC car sends ONE stream to the relay, which copies it to the driver and to spectators.
// The car, the driver and the spectator are werift peers that talk to the real relay over its WebSocket signaling.   node test-sfu.js
const assert = require('assert');
const http = require('http');
const WebSocket = require('ws');

delete process.env.LOBBIES;
const sfuLib = require('./sfu');
if (!sfuLib.available()) { console.log('skipped: the npm package werift is not installed'); process.exit(0); }
const w = require('werift');
const { server, sfu } = require('./server');

const H264 = () => new w.RTCRtpCodecParameters({
  mimeType: 'video/H264', clockRate: 90000, payloadType: 98,
  rtcpFeedback: [{ type: 'nack' }, { type: 'nack', parameter: 'pli' }, { type: 'goog-remb' }],
  parameters: 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f',
});
const VP8 = () => new w.RTCRtpCodecParameters({
  mimeType: 'video/VP8', clockRate: 90000, payloadType: 96,
  rtcpFeedback: [{ type: 'nack' }, { type: 'nack', parameter: 'pli' }, { type: 'goog-remb' }] });
const cfg = () => ({ iceServers: [], codecs: { audio: [], video: [H264(), VP8()] } });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, ms = 8000, what = 'condition') => { const t0 = Date.now(); while (!cond()) { if (Date.now() - t0 > ms) throw new Error('timeout: ' + what); await wait(25); } };
const open = (room) => new Promise((resolve, reject) => {
  const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/?room=${room}`);
  ws.on('open', () => resolve(ws)); ws.on('error', reject);
});
const send = (ws, o) => ws.send(JSON.stringify(o));
const rooms = () => new Promise((res) => http.get(`http://127.0.0.1:${server.address().port}/api/rooms`, (r) => {
  let b = ''; r.on('data', (c) => { b += c; }); r.on('end', () => res(JSON.parse(b).rooms));
}));

// RTP payloads of an H.264 stream: a delta slice, and a key picture as STAP-A (SPS + PPS) followed by an IDR slice
const DELTA = Buffer.from([0x41, 0x9a, 1, 2, 3, 4]);
const STAP = Buffer.from([0x78, 0x00, 0x03, 0x67, 0x42, 0xc0, 0x00, 0x02, 0x68, 0xce]);
const IDR = Buffer.from([0x65, 0x88, 0x84, 9, 9, 9]);
// VP8 (the Android app's rear-view picture): descriptor byte S=1 partition 0, then the frame header whose bit 0 is 0 for a key frame
const VP8KEY = Buffer.from([0x10, 0x00, 1, 2, 3, 4]);
const VP8DELTA = Buffer.from([0x10, 0x01, 1, 2, 3, 4]);
const VP8KEY_EXT = Buffer.from([0x90, 0xc0, 0x80, 0x05, 7, 0x00, 1, 2, 3]);   // X, I (15 bit id) and L extension bytes in front of a key frame header
assert(sfuLib.startsKeyframe(VP8KEY, 'vp8') && sfuLib.startsKeyframe(VP8KEY_EXT, 'vp8'), 'VP8 key frame start');
assert(!sfuLib.startsKeyframe(VP8DELTA, 'vp8') && !sfuLib.startsKeyframe(Buffer.from([0x00, 0x00, 1, 2, 3, 4]), 'vp8'), 'VP8 delta or continuation packet is no key frame start');
console.log('ok  VP8 key frame detection');
let seq = 100;
const rtp = (sender, payload, ts) => sender.sendRtp(new w.RtpPacket(new w.RtpHeader({
  version: 2, payloadType: 98, sequenceNumber: seq++ & 0xffff, timestamp: ts, ssrc: sender.ssrc, marker: true }), payload));

async function makeCar(room) {
  const ws = await open(room);
  const pc = new w.RTCPeerConnection(cfg());
  const car = { ws, pc, pli: 0, watchers: [], ctrlRx: [], joined: null, answered: false };
  car.main = pc.addTrack(new w.MediaStreamTrack({ kind: 'video' }), new w.MediaStream({ id: 'main' }));
  car.rear = pc.addTrack(new w.MediaStreamTrack({ kind: 'video' }), new w.MediaStream({ id: 'rear' }));
  pc.getTransceivers().find((t) => t.sender === car.rear).setCodecPreferences([VP8(), H264()]);   // like the app: the rear camera is VP8
  car.main.onKeyFrameRequest.subscribe(() => { car.pli++; });
  car.rear.onKeyFrameRequest.subscribe(() => { car.pli++; });
  car.dc = pc.createDataChannel('control', { ordered: false, maxRetransmits: 0 });
  car.dc.onMessage.subscribe((m) => car.ctrlRx.push(Buffer.isBuffer(m) ? m : Buffer.from(m)));
  car.tdc = pc.createDataChannel('telemetry', { ordered: false, maxRetransmits: 0 });
  pc.onIceCandidate.subscribe((c) => { if (c && ws.readyState === 1) send(ws, { type: 'candidate', ...c.toJSON() }); });
  ws.on('message', async (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.type === 'joined') car.joined = m;
    else if (m.type === 'peer-joined') { await pc.setLocalDescription(await pc.createOffer()); send(ws, { type: 'offer', sdp: pc.localDescription.sdp }); }
    else if (m.type === 'answer') { await pc.setRemoteDescription(new w.RTCSessionDescription(m.sdp, 'answer')); car.answered = true; }
    else if (m.type === 'candidate') { try { await pc.addIceCandidate({ candidate: m.candidate, sdpMid: m.sdpMid, sdpMLineIndex: m.sdpMLineIndex }); } catch { /* late */ } }
    else if (m.type === 'watchers') car.watchers.push(m.count);
  });
  send(ws, { type: 'join', role: 'sender', sfu: true });
  return car;
}

async function makeBrowser(room, role) {
  const ws = await open(room);
  const pc = new w.RTCPeerConnection(cfg());
  const b = { ws, pc, role, joined: null, offer: null, tracks: [], count: [], dc: null, dcRx: [], left: false, firstSeq: [] };
  pc.onTrack.subscribe((t) => {
    const i = b.tracks.length; b.tracks.push(t); b.count[i] = 0; b.firstSeq[i] = null;
    t.onReceiveRtp.subscribe((p) => { b.count[i]++; if (b.firstSeq[i] === null) b.firstSeq[i] = p.payload[0] & 0x1f; });
  });
  b.teleRx = [];
  pc.onDataChannel.subscribe((dc) => {
    if (dc.label === 'telemetry') { b.tdc = dc; dc.onMessage.subscribe((m) => b.teleRx.push(String(m))); return; }
    b.dc = dc; dc.onMessage.subscribe((m) => b.dcRx.push(String(m)));
  });
  pc.onIceCandidate.subscribe((c) => { if (c && ws.readyState === 1) send(ws, { type: 'candidate', ...c.toJSON() }); });
  ws.on('message', async (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.type === 'joined') b.joined = m;
    else if (m.type === 'offer') {
      b.offer = m.sdp;
      await pc.setRemoteDescription(new w.RTCSessionDescription(m.sdp, 'offer'));
      await pc.setLocalDescription(await pc.createAnswer());
      send(ws, { type: 'answer', sdp: pc.localDescription.sdp });
    } else if (m.type === 'candidate') { try { await pc.addIceCandidate({ candidate: m.candidate, sdpMid: m.sdpMid, sdpMLineIndex: m.sdpMLineIndex }); } catch { /* late */ } }
    else if (m.type === 'peer-left') b.left = true;
  });
  send(ws, { type: 'join', role });
  return b;
}

(async () => {
  await new Promise((r) => server.listen(0, r));

  // ---- the car joins and is told to make its offer at once (the relay is its receiver) -----------------------------------------
  const car = await makeCar('sfucar');
  await until(() => car.answered, 8000, 'car answered');
  assert.strictEqual(car.joined.type, 'joined');
  console.log('ok  the car\'s offer is answered by the relay');
  const list0 = await rooms();
  assert.strictEqual(list0.find((r) => r.room === 'sfucar').sfu, true);
  console.log('ok  /api/rooms lists the car as watchable (sfu)');

  // ---- the driver gets an offer from the relay: main + rear video with the stream ids the cockpit looks for, and the control channel ----
  const driver = await makeBrowser('sfucar', 'receiver');
  await until(() => driver.offer, 8000, 'driver offer');
  assert(Array.isArray(driver.joined.iceServers));
  assert(/a=msid:main /.test(driver.offer) && /a=msid:rear /.test(driver.offer), 'stream ids main and rear in the offer');
  assert.strictEqual((driver.offer.match(/^m=video/gm) || []).length, 2);
  assert(/^m=application/m.test(driver.offer), 'a data channel in the offer');
  await until(() => driver.pc.connectionState === 'connected', 8000, 'driver connected');
  console.log('ok  the driver gets main + rear video and the data channel from the relay');
  await until(() => car.pli >= 1, 4000, 'key frame requested from the car');
  console.log('ok  a new browser makes the relay ask the car for a key frame');

  // ---- media: delta pictures are not forwarded to a browser that has not seen a key picture; from the key picture on everything is ----
  for (let i = 0; i < 5; i++) { await rtp(car.main, DELTA, 1000 + i * 3000); await rtp(car.rear, VP8DELTA, 1000 + i * 3000); }
  await wait(200);
  assert.deepStrictEqual(driver.count.slice(0, 2), [0, 0], 'nothing before a key picture');
  await rtp(car.main, STAP, 20000); await rtp(car.main, IDR, 20000); await rtp(car.main, DELTA, 23000); await rtp(car.main, DELTA, 26000);
  await rtp(car.rear, VP8KEY, 20000); await rtp(car.rear, VP8DELTA, 23000);
  await until(() => driver.count[0] === 4 && driver.count[1] === 2, 4000, 'forwarded packets');
  assert(/a=rtpmap:\d+ VP8\/90000/.test(driver.offer), 'the rear picture is offered as VP8');
  console.log('ok  a browser starts at a key picture; main and rear arrive on their own tracks');

  // ---- a spectator: main video only, no data channel, the car is told how many watch --------------------------------------------------
  const viewer = await makeBrowser('sfucar', 'viewer');
  await until(() => viewer.offer, 8000, 'viewer offer');
  assert((viewer.offer.match(/^m=video/gm) || []).length === 1, 'spectators get the main camera only');
  assert(!/^m=application/m.test(viewer.offer), 'spectators get no control channel');
  await until(() => viewer.pc.connectionState === 'connected', 8000, 'viewer connected');
  await until(() => car.watchers[car.watchers.length - 1] === 2, 2000, 'watchers count');
  console.log('ok  (rear camera VP8 is forwarded from its key frame on)');
  console.log('ok  a spectator gets the main video only and the car is told 2 are watching');

  const pliBefore = car.pli;
  await rtp(car.main, STAP, 40000); await rtp(car.main, IDR, 40000); await rtp(car.main, DELTA, 43000);
  await until(() => viewer.count[0] >= 3, 4000, 'viewer packets');
  assert.strictEqual(viewer.firstSeq[0], 24, 'the spectator started at the key picture (STAP-A)');
  assert(driver.count[0] >= 7, 'the driver keeps receiving');
  console.log('ok  both browsers receive the same stream');

  // ---- picture loss reports of several browsers become one request to the car -----------------------------------------------------------
  await wait(900);
  const p0 = car.pli;
  await Promise.all([driver.pc.getReceivers()[0].sendRtcpPLI(driver.tracks[0].ssrc), viewer.pc.getReceivers()[0].sendRtcpPLI(viewer.tracks[0].ssrc)]);
  await driver.pc.getReceivers()[0].sendRtcpPLI(driver.tracks[0].ssrc);
  await wait(400);
  assert(car.pli > p0, 'a PLI reaches the car');
  assert(car.pli - p0 <= 2, `merged into one request per camera (main and rear): got ${car.pli - p0}`);
  console.log('ok  picture loss reports are merged and rate limited');

  // ---- the control channel is bridged; spectators have none ---------------------------------------------------------------------------------
  await until(() => driver.dc && driver.dc.readyState === 'open', 4000, 'driver channel open');
  await until(() => car.dc.readyState === 'open', 4000, 'car channel open');
  driver.dc.send(Buffer.from([0xa5, 1, 10, 20, 1, 0x55]));
  await until(() => car.ctrlRx.length === 1, 3000, 'control frame at the car');
  assert.deepStrictEqual([...car.ctrlRx[0]], [0xa5, 1, 10, 20, 1, 0x55]);
  car.dc.send('PiStreamer armed=1 thr=20');
  await until(() => driver.dcRx.length === 1, 3000, 'status at the driver');
  assert.strictEqual(driver.dcRx[0], 'PiStreamer armed=1 thr=20');
  assert.strictEqual(viewer.dc, null, 'a spectator never gets the channel');
  await until(() => driver.tdc && driver.tdc.readyState === 'open' && car.tdc.readyState === 'open', 4000, 'telemetry channel open');
  car.tdc.send('{\"ax\":1.5}');
  await until(() => driver.teleRx.length === 1, 3000, 'telemetry at the driver');
  assert.strictEqual(driver.teleRx[0], '{\"ax\":1.5}');
  assert.strictEqual(viewer.tdc, undefined, 'spectators get no telemetry');
  console.log('ok  the phone\'s telemetry channel reaches the driver');
  console.log('ok  control frames go to the car, status text to the driver, spectators have no channel');

  // ---- a spectator leaves: the car is told; nothing else changes -----------------------------------------------------------------------
  viewer.ws.close();
  await until(() => car.watchers[car.watchers.length - 1] === 1, 3000, 'watchers count after leave');
  console.log('ok  a leaving spectator is announced to the car');

  // ---- the car leaves: everybody is told, the hub is cleaned up when the room is empty -------------------------------------------------------
  car.ws.close();
  await until(() => driver.left, 3000, 'peer-left at the driver');
  driver.ws.close();
  await wait(300);
  assert(!(await rooms()).find((r) => r.room === 'sfucar'), 'room gone');
  assert(!sfu.peek('Default/sfucar'), 'hub dropped with the room');
  console.log('ok  car leaving is announced, hub cleaned up');

  // ---- a browser that is here before the car: it gets its offer when the car arrives -----------------------------------------------------
  const early = await makeBrowser('latecar', 'receiver');
  await wait(300);
  assert.strictEqual(early.offer, null, 'nothing to offer yet');
  const car2 = await makeCar('latecar');
  await until(() => early.offer, 8000, 'offer after the car arrived');
  await until(() => early.pc.connectionState === 'connected', 8000, 'early connected');
  console.log('ok  a browser that was here first gets its offer when the car arrives');

  car2.ws.close(); early.ws.close();
  for (const p of [car.pc, car2.pc, driver.pc, viewer.pc, early.pc]) { try { await p.close(); } catch { /* closed */ } }
  sfu.closeAll();
  server.close();
  console.log('all media forwarder tests passed');
  setTimeout(() => process.exit(0), 100);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
