'use strict';
// UDP video from a Wi-Fi camera (kind "mjpeg"): key in `joined`, fragments reassembled, incomplete frames dropped, wrong key / address ignored.
//   node test-udp.js
const assert = require('assert');
const dgram = require('dgram');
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

/** Datagrams of one frame (fragment size `frag`), key as 16 hex characters. */
function datagrams(key, id, jpeg, frag) {
  const count = Math.ceil(jpeg.length / frag), out = [];
  for (let i = 0; i < count; i++) {
    const h = Buffer.alloc(12);
    Buffer.from(key, 'hex').copy(h, 0);
    h.writeUInt16BE(id, 8); h[10] = i; h[11] = count;
    out.push(Buffer.concat([h, jpeg.subarray(i * frag, (i + 1) * frag)]));
  }
  return out;
}

(async () => {
  await new Promise((r) => server.listen(0, r));
  await wait(100);   // the UDP socket binds right after listening
  const port = server.address().port;
  const udp = dgram.createSocket('udp4');
  const sendTo = (b) => new Promise((r) => udp.send(b, port, '127.0.0.1', r));

  const cam = await open('udpcar');
  cam.send(JSON.stringify({ type: 'join', role: 'sender', kind: 'mjpeg' }));
  const joined = await next(cam);
  assert.strictEqual(joined.type, 'joined');
  assert(/^[0-9a-f]{16}$/.test(joined.udpKey), 'an mjpeg sender gets a UDP key');
  const browser = await open('udpcar');
  browser.send(JSON.stringify({ type: 'join', role: 'receiver' }));
  await next(browser); await next(browser);   // joined, sender-info
  console.log('ok  key issued to the camera');

  // a phone (webrtc) sender gets no key
  const phone = await open('phone1');
  phone.send(JSON.stringify({ type: 'join', role: 'sender' }));
  assert.strictEqual((await next(phone)).udpKey, undefined, 'no key for a WebRTC sender');

  // a frame in fragments, out of order, arrives complete and unchanged
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(5000, 7), Buffer.from([0xff, 0xd9])]);
  const d1 = datagrams(joined.udpKey, 1, jpeg, 1400);
  for (const i of [2, 0, 3, 1]) await sendTo(d1[i]);
  const got = await next(browser);
  assert(got.binary && got.binary.equals(jpeg), 'frame reassembled from fragments');
  console.log('ok  fragments reassembled (out of order) and relayed to the browser');

  // duplicates of a finished frame do not produce it again
  await sendTo(d1[0]); await sendTo(d1[3]);
  await wait(150);
  assert.strictEqual(browser.inbox.length, 0, 'late duplicates are ignored');

  // an incomplete frame is dropped when a newer one arrives
  const d2 = datagrams(joined.udpKey, 2, jpeg, 1400), d3 = datagrams(joined.udpKey, 3, jpeg, 1400);
  await sendTo(d2[0]); await sendTo(d2[1]);
  for (const d of d3) await sendTo(d);
  const g3 = await next(browser);
  assert(g3.binary.equals(jpeg));
  await sendTo(d2[2]); await sendTo(d2[3]);   // the old frame's rest arrives late: ignored
  await wait(150);
  assert.strictEqual(browser.inbox.length, 0, 'a dropped frame is not completed later');
  console.log('ok  incomplete frame dropped, the newer one delivered');

  // wrong key, short datagram, frame id wrap-around
  await sendTo(Buffer.concat([Buffer.alloc(8, 9), Buffer.from([0, 9, 0, 1]), Buffer.from('x')]));
  await sendTo(Buffer.from('short'));
  await wait(100);
  assert.strictEqual(browser.inbox.length, 0, 'unknown key and short datagrams are ignored');
  const dw = datagrams(joined.udpKey, 0, jpeg, 1400);   // id 3 -> 0 is "newer" modulo 65536 only when the step is small; here 3 -> 0 is older: ignored
  for (const d of dw) await sendTo(d);
  await wait(150);
  assert.strictEqual(browser.inbox.length, 0, 'an older frame id is ignored');
  const dn = datagrams(joined.udpKey, 4, jpeg, 1400);
  for (const d of dn) await sendTo(d);
  assert((await next(browser)).binary.equals(jpeg));
  console.log('ok  unknown key / short / older frames ignored');

  // another source address cannot inject into the stream
  const udp2 = dgram.createSocket('udp4');
  const d5 = datagrams(joined.udpKey, 5, jpeg, 1400);
  for (const d of d5) await new Promise((r) => udp2.send(d, port, '127.0.0.1', r));
  await wait(200);
  // 127.0.0.1 is the same address (different port): rejected, because the address is "ip:port" of the first datagram
  assert.strictEqual(browser.inbox.length, 0, 'datagrams from another source are ignored');
  console.log('ok  datagrams from another source ignored');

  // the key ends with the sender; a new connection gets a new key
  cam.close(); await wait(150);
  const cam2 = await open('udpcar');
  cam2.send(JSON.stringify({ type: 'join', role: 'sender', kind: 'mjpeg' }));
  const j2 = await next(cam2);
  assert(j2.udpKey && j2.udpKey !== joined.udpKey, 'a new connection gets a new key');
  for (const d of datagrams(joined.udpKey, 6, jpeg, 1400)) await sendTo(d);
  await wait(150);
  assert.strictEqual(browser.inbox.filter((m) => m.binary).length, 0, 'the old key no longer works');
  console.log('ok  key replaced on reconnect, old key dead');

  udp.close(); udp2.close();
  for (const w of [cam2, browser, phone]) w.close();
  server.close();
  setTimeout(() => process.exit(0), 100);
})().catch((e) => { console.error(e); process.exit(1); });
