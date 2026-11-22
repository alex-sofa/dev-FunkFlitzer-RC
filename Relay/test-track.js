'use strict';
// Track cameras: one camera, many viewers. The camera joins a lobby without its password, viewers need it, frames are forwarded unchanged,
// a late viewer starts at the latest key frame, slow viewers skip frames until the next key frame, limits and isolation between lobbies.
//   node test-track.js
const assert = require('assert');
const http = require('http');
const WebSocket = require('ws');

process.env.LOBBIES = 'Default:,Club:secret';
process.env.MAX_TRACKS = '2';
process.env.MAX_VIEWERS = '2';
const { server, wss, tracks } = require('./server');

// A connection that keeps text (JSON) and binary messages apart.
const conn = (query) => new Promise((resolve, reject) => {
  const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/?${query}`);
  ws.texts = []; ws.frames = []; ws.waiters = [];
  ws.on('message', (d, isBinary) => {
    if (isBinary) { ws.frames.push(Buffer.from(d)); return; }
    const m = JSON.parse(d.toString());
    const w = ws.waiters.shift();
    if (w) w(m); else ws.texts.push(m);
  });
  ws.on('open', () => resolve(ws));
  ws.on('error', reject);
});
const next = (ws) => new Promise((res, rej) => {
  if (ws.texts.length) return res(ws.texts.shift());
  const t = setTimeout(() => rej(new Error('timeout waiting for a text message')), 2000);
  ws.waiters.push((m) => { clearTimeout(t); res(m); });
});
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const get = (path) => new Promise((res) => http.get({ port: server.address().port, path }, (r) => {
  let b = ''; r.on('data', (c) => b += c); r.on('end', () => res({ status: r.statusCode, body: b }));
}));

/** A frame as the camera sends it: key flag, 8 byte time in microseconds, then Annex B data (start code + n bytes). */
function frame(key, us, n = 20, fill = 7) {
  const h = Buffer.alloc(9);
  h[0] = key ? 1 : 0;
  h.writeBigUInt64BE(BigInt(us), 1);
  return Buffer.concat([h, Buffer.from([0, 0, 0, 1]), Buffer.alloc(n, fill)]);
}

(async () => {
  await new Promise((r) => server.listen(0, r));

  // the camera joins the password-protected lobby Club without a password
  const cam = await conn('lobby=Club&track=Turn3');
  assert.deepStrictEqual(await next(cam), { type: 'joined', role: 'track', name: 'Turn3', lobby: 'Club', count: 0 });
  console.log('ok  track camera joins a lobby without its password');

  // errors for a camera
  const noLobby = await conn('lobby=Nowhere&track=X');
  assert.strictEqual((await next(noLobby)).reason, 'unknown lobby');
  const badName = await conn('lobby=Club&track=a%20b');
  assert.strictEqual((await next(badName)).reason, 'bad track name');
  const dup = await conn('lobby=Club&track=Turn3');
  assert.strictEqual((await next(dup)).reason, 'track camera already connected');
  console.log('ok  unknown lobby, bad name and a second camera with the same name are refused');

  // the list needs the lobby password; the camera reports its picture size
  assert.strictEqual((await get('/api/tracks?lobby=Club')).status, 401);
  assert.strictEqual((await get('/api/tracks?lobby=Nowhere')).status, 404);
  cam.send(JSON.stringify({ type: 'info', width: 1280, height: 720, fps: 30 }));
  await wait(100);
  let list = JSON.parse((await get('/api/tracks?lobby=Club&password=secret')).body);
  assert.strictEqual(list.maxViewers, 2);
  assert.strictEqual(list.tracks.length, 1);
  assert.deepStrictEqual({ ...list.tracks[0], age: 0 }, { name: 'Turn3', viewers: 0, width: 1280, height: 720, fps: 30, age: 0 });
  console.log('ok  /api/tracks lists the cameras of the lobby (password needed), with size and viewer count');

  // viewers: password needed, only the cameras of their own lobby
  const noPw = await conn('lobby=Club&watch=Turn3');
  assert.strictEqual((await next(noPw)).reason, 'bad password');
  const wrongLobby = await conn('lobby=Default&watch=Turn3');
  assert.strictEqual((await next(wrongLobby)).reason, 'no such track camera');
  const missing = await conn('lobby=Club&password=secret&watch=Nope');
  assert.strictEqual((await next(missing)).reason, 'no such track camera');
  console.log('ok  viewers need the lobby password and only see the cameras of their own lobby');

  // two viewers: same frames, bit for bit; the camera is told how many watch
  const v1 = await conn('lobby=Club&password=secret&watch=Turn3');
  assert.deepStrictEqual(await next(v1), { type: 'joined', name: 'Turn3', lobby: 'Club', width: 1280, height: 720, fps: 30 });
  assert.deepStrictEqual(await next(cam), { type: 'viewers', count: 1 });
  const k1 = frame(true, 1000, 50, 1), d1 = frame(false, 34000, 30, 2), d2 = frame(false, 67000, 30, 3);
  cam.send(k1, { binary: true }); cam.send(d1, { binary: true });
  await wait(150);
  assert.strictEqual(v1.frames.length, 2);
  assert(v1.frames[0].equals(k1) && v1.frames[1].equals(d1));

  // a late viewer starts at the latest key frame (not at a delta frame it cannot decode)
  const v2 = await conn('lobby=Club&password=secret&watch=Turn3');
  assert.strictEqual((await next(v2)).type, 'joined');
  assert.deepStrictEqual(await next(cam), { type: 'viewers', count: 2 });
  await wait(100);
  assert.strictEqual(v2.frames.length, 1);
  assert(v2.frames[0].equals(k1), 'late viewer got the last key frame first');
  cam.send(d2, { binary: true });
  await wait(150);
  assert(v1.frames[2].equals(d2) && v2.frames[1].equals(d2));
  console.log('ok  frames reach every viewer unchanged; a late viewer starts with the latest key frame');

  // limit of viewers
  const v3 = await conn('lobby=Club&password=secret&watch=Turn3');
  assert.strictEqual((await next(v3)).reason, 'too many viewers');
  console.log('ok  viewer limit enforced');

  // too small / too big frames are ignored, viewers do not talk
  cam.send(Buffer.from([1, 0, 0]), { binary: true });
  cam.send(Buffer.alloc(600 * 1024, 1), { binary: true });
  v1.send(frame(true, 5), { binary: true });
  await wait(150);
  assert.strictEqual(v1.frames.length, 3, 'nothing new arrived');
  assert.strictEqual(v2.frames.length, 2);
  console.log('ok  invalid frames ignored, viewers cannot send frames');

  // a stalled viewer: frames are skipped (the relay buffer stays bounded) and it resumes at a key frame
  v2.close(); await wait(150);                       // frees a slot (the viewer limit is 2)
  const slow = await conn('lobby=Club&password=secret&watch=Turn3');
  assert.strictEqual((await next(slow)).type, 'joined');
  await wait(100);
  slow.frames.length = 0;
  slow._socket.pause();                              // stops reading: the relay's send buffer for this viewer fills up
  const big = Buffer.alloc(100 * 1024, 5);
  const bigDelta = Buffer.concat([frame(false, 1, 0), big]);
  for (let i = 0; i < 80; i++) { cam.send(bigDelta, { binary: true }); if (i % 10 === 0) await wait(20); }
  await wait(300);
  const srvSlow = [...wss.clients].find((c) => c.needKey === true);
  assert(srvSlow, 'the relay marked the stalled viewer as "needs a key frame"');
  assert(srvSlow.bufferedAmount < 3 * 1024 * 1024, `relay buffered ${srvSlow.bufferedAmount} bytes for a stalled viewer`);
  const marker = frame(false, 99, 40, 9), keyAgain = frame(true, 100, 60, 8);
  slow._socket.resume();
  await wait(300);
  slow.frames.length = 0;
  cam.send(marker, { binary: true });                // a delta frame: skipped, the viewer waits for a key frame
  await wait(100);
  assert.strictEqual(slow.frames.some((f) => f.equals(marker)), false, 'delta frame skipped while waiting for a key frame');
  cam.send(keyAgain, { binary: true });
  await wait(150);
  assert(slow.frames.length >= 1 && slow.frames[slow.frames.length - 1].equals(keyAgain), 'the viewer resumed at the next key frame');
  console.log('ok  stalled viewer: frames skipped (relay buffer bounded), resumes at the next key frame');

  // another camera in the same lobby, then the limit of cameras
  const cam2 = await conn('lobby=Club&track=Pit');
  assert.strictEqual((await next(cam2)).type, 'joined');
  const cam3 = await conn('lobby=Club&track=Extra');
  assert.strictEqual((await next(cam3)).reason, 'too many track cameras');
  console.log('ok  camera limit per lobby enforced');
  // the same name in another lobby is another camera
  const camD = await conn('lobby=Default&track=Turn3');
  assert.strictEqual((await next(camD)).type, 'joined');
  assert.strictEqual(JSON.parse((await get('/api/tracks')).body).tracks.length, 1, 'Default lobby lists its own camera only');
  console.log('ok  lobbies keep their cameras apart');

  // the camera leaves: viewers are told and disconnected, the list is empty again
  const closed = new Promise((r) => v1.on('close', r));
  cam.close();
  assert.deepStrictEqual(await next(v1), { type: 'track-left' });
  await closed;
  await wait(100);
  assert.strictEqual(tracks.has('Club/Turn3'), false);
  list = JSON.parse((await get('/api/tracks?lobby=Club&password=secret')).body);
  assert.deepStrictEqual(list.tracks.map((t) => t.name), ['Pit']);
  console.log('ok  camera left: viewers told, list updated');

  [slow, cam2, camD].forEach((w) => w.close());
  wss.close(); server.close();
  console.log('\nall track camera tests passed');
  process.exit(0);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
