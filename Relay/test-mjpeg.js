'use strict';
// Wi-Fi camera senders (ESPPilot, kind "mjpeg"): JPEG frames camera -> browser, control frames browser -> camera.
//   node test-mjpeg.js
const assert = require('assert');
const http = require('http');
const WebSocket = require('ws');

delete process.env.LOBBIES;   // the default: one open lobby "Default"
const { server, wss } = require('./server');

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
const next = (ws) => new Promise((res, rej) => {
  if (ws.inbox.length) return res(ws.inbox.shift());
  const t = setTimeout(() => rej(new Error('timeout waiting for message')), 2000);
  ws.waiters.push((m) => { clearTimeout(t); res(m); });
});
const get = (path) => new Promise((res) => http.get({ port: server.address().port, path },
  (r) => { let b = ''; r.on('data', (c) => b += c); r.on('end', () => res(JSON.parse(b))); }));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  await new Promise((r) => server.listen(0, r));

  const cam = await open('espcar');
  cam.send(JSON.stringify({ type: 'join', role: 'sender', kind: 'mjpeg' }));
  assert.strictEqual((await next(cam)).type, 'joined');

  let api = (await get('/api/rooms')).rooms.find((r) => r.room === 'espcar');
  assert.strictEqual(api.kind, 'mjpeg', 'API lists the camera kind');

  const browser = await open('espcar');
  browser.send(JSON.stringify({ type: 'join', role: 'receiver', name: 'zoe' }));
  assert.strictEqual((await next(browser)).type, 'joined');
  assert.deepStrictEqual(await next(browser), { type: 'sender-info', kind: 'mjpeg' }, 'browser is told how the car sends its picture');
  assert.strictEqual((await next(cam)).type, 'peer-joined', 'camera starts streaming on peer-joined');
  console.log('ok  camera declared as mjpeg, browser informed, camera told to stream');

  // JPEG frame camera -> browser, byte for byte
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(5000, 7), Buffer.from([0xff, 0xd9])]);
  cam.send(jpeg, { binary: true });
  const got = await next(browser);
  assert(got.binary && got.binary.equals(jpeg), 'frame arrives unchanged');
  console.log('ok  JPEG frame relayed camera -> browser');

  // control frame browser -> camera (6 bytes); oversized binary is dropped
  const frame = Buffer.from([0xa5, 0x01, 0x00, 0x00, 0x01, 0x0f]);
  browser.send(frame, { binary: true });
  const ctl = await next(cam);
  assert(ctl.binary && ctl.binary.equals(frame));
  browser.send(Buffer.alloc(500, 1), { binary: true });
  await wait(150);
  assert.strictEqual(cam.inbox.length, 0, 'big binary from the browser is not forwarded');
  console.log('ok  control frame relayed browser -> camera, oversized binary dropped');

  // status text camera -> browser; only mjpeg senders may use it
  cam.send(JSON.stringify({ type: 'status', text: 'armed=1 fps=18' }));
  assert.deepStrictEqual(await next(browser), { type: 'status', text: 'armed=1 fps=18' });
  browser.send(JSON.stringify({ type: 'status', text: 'fake' }));
  await wait(150);
  assert.strictEqual(cam.inbox.length, 0, 'the browser cannot send status to the camera');
  console.log('ok  status text relayed camera -> browser');

  // a phone (webrtc sender) may not push binary at its browser
  const phone = await open('phonecar');
  phone.send(JSON.stringify({ type: 'join', role: 'sender' }));
  await next(phone);
  const pb = await open('phonecar');
  pb.send(JSON.stringify({ type: 'join', role: 'receiver' }));
  await next(pb);
  assert.strictEqual((await next(phone)).type, 'peer-joined');
  phone.send(jpeg, { binary: true });
  await wait(150);
  assert.strictEqual(pb.inbox.length, 0, 'binary from a webrtc sender is ignored');
  assert.strictEqual((await get('/api/rooms')).rooms.find((r) => r.room === 'phonecar').kind, 'webrtc');
  console.log('ok  phone senders stay WebRTC: no sender-info, binary ignored');

  // camera leaves: browser told, kind back to default
  cam.close();
  assert.strictEqual((await next(browser)).type, 'peer-left');
  await wait(100);
  assert.strictEqual((await get('/api/rooms')).rooms.find((r) => r.room === 'espcar').kind, null, 'no sender: no kind');

  // backpressure: a browser that does not read gets frames dropped, not queued without bound
  const cam2 = await open('slow');
  cam2.send(JSON.stringify({ type: 'join', role: 'sender', kind: 'mjpeg' }));
  await next(cam2);
  const slow = await open('slow');
  slow.send(JSON.stringify({ type: 'join', role: 'receiver' }));
  await next(slow); await next(slow);
  slow._socket.pause();                       // stops reading: the relay's send buffer for this socket fills up
  const big = Buffer.alloc(200 * 1024, 1);
  for (let i = 0; i < 200; i++) { cam2.send(big, { binary: true }); if (i % 20 === 0) await wait(20); }
  await wait(300);
  const rx = [...wss.clients].find((c) => c.room === 'Default/slow' && c.role === 'receiver');
  assert(rx.bufferedAmount < 2 * 1024 * 1024, `relay buffered ${rx.bufferedAmount} bytes for a stalled browser`);
  console.log('ok  stalled browser: frames dropped, relay buffer stays bounded (' + Math.round(rx.bufferedAmount / 1024) + ' KB)');

  [phone, pb, browser, cam2, slow].forEach((w) => w.terminate());
  wss.close(); server.close();
  console.log('\nall mjpeg tests passed');
  process.exit(0);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
