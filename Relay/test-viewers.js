'use strict';
// Spectators of a Wi-Fi camera car: every viewer gets the frames, none can control, the camera streams while anyone watches.
//   node test-viewers.js
const assert = require('assert');
const WebSocket = require('ws');

delete process.env.LOBBIES;
const { server } = require('./server');

const open = (room) => new Promise((resolve, reject) => {
  const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/?room=${room}`);
  ws.inbox = []; ws.waiters = [];
  ws.on('message', (d, isBinary) => {
    const m = isBinary ? { binary: Buffer.from(d) } : JSON.parse(d.toString());
    const w = ws.waiters.shift();
    if (w) w(m); else ws.inbox.push(m);
  });
  ws.on('open', () => resolve(ws));
  ws.on('error', reject);
});
const next = (ws, ms = 2000) => new Promise((res, rej) => {
  if (ws.inbox.length) return res(ws.inbox.shift());
  const t = setTimeout(() => rej(new Error('timeout waiting for message')), ms);
  ws.waiters.push((m) => { clearTimeout(t); res(m); });
});
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const join = (ws, role, extra = {}) => ws.send(JSON.stringify({ type: 'join', role, ...extra }));
const nonBinary = (ws) => ws.inbox.filter((m) => !m.binary);

(async () => {
  await new Promise((r) => server.listen(0, r));
  const frame = (n) => Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(100, n), Buffer.from([0xff, 0xd9])]);

  const cam = await open('vcar');
  join(cam, 'sender', { kind: 'mjpeg' });
  assert.strictEqual((await next(cam)).type, 'joined');

  // a spectator alone makes the camera start streaming
  const v1 = await open('vcar');
  join(v1, 'viewer');
  assert.strictEqual((await next(v1)).type, 'joined');
  assert.deepStrictEqual(await next(v1), { type: 'sender-info', kind: 'mjpeg' });
  assert.strictEqual((await next(cam)).type, 'peer-joined');
  console.log('ok  a spectator starts the camera');

  // driver and two spectators all get the frame
  const rx = await open('vcar'); join(rx, 'receiver', { name: 'ME' });
  await next(rx); await next(rx);            // joined, sender-info
  await next(cam);                           // peer-joined
  const v2 = await open('vcar'); join(v2, 'viewer'); await next(v2); await next(v2);
  await next(cam);                           // peer-joined again (harmless: the camera is already streaming)
  cam.send(frame(1), { binary: true });
  for (const w of [rx, v1, v2]) assert((await next(w)).binary.equals(frame(1)));
  console.log('ok  driver and spectators receive the frame');

  // a spectator cannot steer the car
  v1.send(Buffer.from([0xa5, 1, 0, 50, 1, 0]), { binary: true });
  rx.send(Buffer.from([0xa5, 2, 0, 0, 1, 0]), { binary: true });
  const got = await next(cam);
  assert(got.binary && got.binary[1] === 2, 'only the driver\'s control frame reaches the car');
  await wait(100);
  assert.strictEqual(cam.inbox.length, 0, 'spectator control frame ignored');
  console.log('ok  spectator control frames are ignored');

  // rate: a spectator asking for 5 fps gets about 5 of 20 quickly sent frames, the driver gets all
  v2.send(JSON.stringify({ type: 'rate', fps: 5 }));
  await wait(50);
  for (let i = 0; i < 20; i++) { cam.send(frame(2), { binary: true }); await wait(10); }
  await wait(150);
  const count = (ws) => ws.inbox.filter((m) => m.binary).length;
  assert.strictEqual(count(rx), 20, 'the driver gets every frame');
  assert.strictEqual(count(v1), 20, 'an unlimited spectator gets every frame');
  assert(count(v2) >= 1 && count(v2) <= 4, `thinned spectator got ${count(v2)}`);
  console.log(`ok  rate limit: driver ${count(rx)}, full viewer ${count(v1)}, 5 fps viewer ${count(v2)}`);

  // the driver leaving does not stop the camera while spectators watch; the last spectator leaving does
  rx.inbox.length = 0; cam.inbox.length = 0;
  rx.close(); await wait(150);
  assert.strictEqual(cam.inbox.length, 0, 'the camera keeps streaming for the spectators');
  v1.close(); await wait(100);
  assert.strictEqual(cam.inbox.length, 0);
  v2.close(); await wait(150);
  assert.deepStrictEqual(await next(cam), { type: 'peer-left' });
  console.log('ok  camera stops when nobody watches');

  // the room list shows the spectator count; a leaving camera tells the spectators
  const v3 = await open('vcar'); join(v3, 'viewer'); await next(v3); await next(v3);
  const list = await (await fetch(`http://127.0.0.1:${server.address().port}/api/rooms`)).json();
  assert.strictEqual(list.rooms.find((r) => r.room === 'vcar').viewers, 1);
  cam.close(); await wait(150);
  assert.deepStrictEqual(nonBinary(v3).pop(), { type: 'peer-left' });
  console.log('ok  /api/rooms counts spectators, camera leaving is announced');

  // a spectator's signaling never reaches a phone's sender (it would disturb the peer connection with the driver)
  const phone = await open('pcar'); join(phone, 'sender'); await next(phone);
  const pv = await open('pcar'); join(pv, 'viewer'); await next(pv);
  for (const m of [{ type: 'offer', sdp: 'x' }, { type: 'answer', sdp: 'x' }, { type: 'candidate', candidate: 'candidate:1 1 udp 1 1.2.3.4 5 typ host', sdpMid: '0', sdpMLineIndex: 0 }]) pv.send(JSON.stringify(m));
  await wait(150);
  assert.strictEqual(phone.inbox.length, 0, 'nothing from a spectator reaches the phone');
  console.log('ok  a spectator cannot signal a phone');
  phone.close(); pv.close();

  v3.close(); await wait(100);
  server.close();
  setTimeout(() => process.exit(0), 100);
})().catch((e) => { console.error(e); process.exit(1); });
