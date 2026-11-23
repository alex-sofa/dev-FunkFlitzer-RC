'use strict';
// Smoke test: relay semantics, single-slot enforcement, lobbies and passwords, static serving.
const assert = require('assert');
const http = require('http');
const WebSocket = require('ws');

// Two lobbies: Default (open, the default) and Club (password "secret"). The helper open(password, room) joins the Club lobby.
process.env.LOBBIES = 'Default:,Club:secret';
process.env.MAX_ROOMS = '2';
process.env.TURN_URLS = 'turn:turn.test:3478?transport=udp,turn:turn.test:3478?transport=tcp';
process.env.TURN_SECRET = 'turnsecret';
const crypto = require('crypto');
const { server, wss } = require('./server');

const open = (password, room, lobby = 'Club') => new Promise((resolve, reject) => {
  const q = [`lobby=${encodeURIComponent(lobby)}`, password && `password=${password}`, room && `room=${room}`].filter(Boolean).join('&');
  const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/` + (q ? `?${q}` : ''));
  ws.inbox = [];
  ws.waiters = [];
  ws.on('message', (d) => {
    const m = JSON.parse(d.toString());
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
const get = (path) => new Promise((res) => http.get(
  { port: server.address().port, path }, (r) => { let b = ''; r.on('data', c => b += c); r.on('end', () => res({ status: r.statusCode, body: b })); }));

(async () => {
  await new Promise((r) => server.listen(0, r));

  // static receiver page
  const page = await get('/');
  assert.strictEqual(page.status, 200);
  assert(page.body.includes('<title>Cockpit'));
  assert.strictEqual((await get('/../server.js')).status, 404);
  assert.strictEqual((await get('/nope.html')).status, 404);
  console.log('ok  lobby page served, path traversal blocked');
  // percent-encoded names (the lobby asks for media/Funk%20Flitzer.m4a): decoded before the file lookup, traversal still blocked after decoding
  assert.strictEqual((await get('/media/Funk%20Flitzer.m4a')).status, 200);
  assert([403, 404].includes((await get('/%2e%2e/server.js')).status));   // the URL parser may already collapse %2e%2e into /server.js (404)
  assert.strictEqual((await get('/..%2fserver.js')).status, 403);
  assert.strictEqual((await get('/%zz')).status, 400);
  console.log('ok  percent-encoded file names served, encoded traversal blocked');

  // byte ranges (needed for audio seeking)
  const ranged = await new Promise((res) => http.get(
    { port: server.address().port, path: '/control.js', headers: { Range: 'bytes=0-9' } },
    (r) => { let b = ''; r.on('data', (c) => b += c); r.on('end', () => res({ status: r.statusCode, headers: r.headers, body: b })); }));
  assert.strictEqual(ranged.status, 206);
  assert.strictEqual(ranged.body.length, 10);
  assert(/^bytes 0-9\/\d+$/.test(ranged.headers['content-range']));
  console.log('ok  Range requests answered with 206');

  // wrong password, unknown lobby
  const bad = await open('nope');
  assert.strictEqual((await next(bad)).reason, 'bad password');
  const nolobby = await open('', 'x', 'Nowhere');
  assert.strictEqual((await next(nolobby)).reason, 'unknown lobby');
  console.log('ok  wrong password and unknown lobby rejected');

  // join + peer-joined fires for the sender when receiver arrives
  const sender = await open('secret');
  sender.send(JSON.stringify({ type: 'join', role: 'sender' }));
  assert.strictEqual((await next(sender)).type, 'joined');

  const receiver = await open('secret');
  receiver.send(JSON.stringify({ type: 'join', role: 'receiver' }));
  assert.strictEqual((await next(receiver)).type, 'joined');
  assert.strictEqual((await next(sender)).type, 'peer-joined');
  console.log('ok  sender notified when receiver joins');

  // relay offer/answer/candidate
  sender.send(JSON.stringify({ type: 'offer', sdp: 'OFFER' }));
  assert.deepStrictEqual(await next(receiver), { type: 'offer', sdp: 'OFFER' });
  receiver.send(JSON.stringify({ type: 'answer', sdp: 'ANSWER' }));
  assert.deepStrictEqual(await next(sender), { type: 'answer', sdp: 'ANSWER' });
  sender.send(JSON.stringify({ type: 'candidate', candidate: 'c1', sdpMid: '0', sdpMLineIndex: 0 }));
  assert.strictEqual((await next(receiver)).candidate, 'c1');
  console.log('ok  offer / answer / candidate relayed');

  // second receiver is refused
  const extra = await open('secret');
  extra.send(JSON.stringify({ type: 'join', role: 'receiver' }));
  assert.strictEqual((await next(extra)).reason, 'receiver already connected');
  console.log('ok  second receiver refused (single-receiver rule)');

  // peer-left, then slot frees up and the receiver can re-join
  receiver.close();
  assert.strictEqual((await next(sender)).type, 'peer-left');
  const receiver2 = await open('secret');
  receiver2.send(JSON.stringify({ type: 'join', role: 'receiver' }));
  assert.strictEqual((await next(receiver2)).type, 'joined');
  assert.strictEqual((await next(sender)).type, 'peer-joined');
  console.log('ok  peer-left delivered, receiver slot reusable');

  // free the "default" room so it does not count against MAX_ROOMS in the tests below
  sender.close(); receiver2.close();
  await new Promise((r) => setTimeout(r, 200));

  // TURN credentials are minted from the shared secret (coturn use-auth-secret scheme)
  const joinedMsg = async (ws, role) => {
    ws.send(JSON.stringify({ type: 'join', role }));
    return next(ws);
  };
  const carA = await open('secret', 'carA');
  const joinedA = await joinedMsg(carA, 'sender');
  assert.strictEqual(joinedA.room, 'carA');
  const turn = joinedA.iceServers.find((s) => s.username);
  assert(turn, 'TURN entry present');
  assert.deepStrictEqual(turn.urls, ['turn:turn.test:3478?transport=udp', 'turn:turn.test:3478?transport=tcp']);
  assert(Number(turn.username) > Date.now() / 1000, 'username is a future expiry timestamp');
  assert.strictEqual(turn.credential,
    crypto.createHmac('sha1', 'turnsecret').update(turn.username).digest('base64'));
  assert(joinedA.iceServers.some((s) => !s.username), 'STUN entry present');
  console.log('ok  joined carries STUN + short-lived TURN credentials');

  // rooms are isolated: same roles in another room do not collide and never see each other's traffic
  const carB = await open('secret', 'carB');
  assert.strictEqual((await joinedMsg(carB, 'sender')).room, 'carB');
  const recvA = await open('secret', 'carA');
  await joinedMsg(recvA, 'receiver');
  assert.strictEqual((await next(carA)).type, 'peer-joined');
  carA.send(JSON.stringify({ type: 'offer', sdp: 'A-OFFER' }));
  assert.strictEqual((await next(recvA)).sdp, 'A-OFFER');
  await new Promise((r) => setTimeout(r, 100));
  assert.strictEqual(carB.inbox.length, 0, 'other room saw nothing');
  console.log('ok  rooms are isolated');

  // lobby API: lobbies to choose from (no passwords in it), password protected room list per lobby
  const lobbies = JSON.parse((await get('/api/lobbies')).body);
  assert.strictEqual(lobbies.default, 'Default');
  assert.deepStrictEqual(lobbies.lobbies, [{ name: 'Default', protected: false }, { name: 'Club', protected: true }]);
  assert(!JSON.stringify(lobbies).includes('secret'), 'no password in /api/lobbies');
  assert.strictEqual((await get('/api/rooms?lobby=Club')).status, 401);
  assert.strictEqual((await get('/api/rooms?lobby=Club&password=wrong')).status, 401);
  assert.strictEqual((await get('/api/rooms?lobby=Nowhere')).status, 404);
  // the open Default lobby needs nothing and does not see the cars of the Club lobby
  assert.deepStrictEqual(JSON.parse((await get('/api/rooms')).body).rooms, []);
  const api = await get('/api/rooms?lobby=Club&password=secret');
  assert.strictEqual(api.status, 200);
  const listed = JSON.parse(api.body);
  assert.strictEqual(listed.maxRooms, 2);
  const byName = Object.fromEntries(listed.rooms.map((r) => [r.room, r]));
  assert.deepStrictEqual(byName.carA, { room: 'carA', sender: true, receiver: true, viewers: 0, kind: 'webrtc', player: '', pos: null });
  assert.deepStrictEqual(byName.carB, { room: 'carB', sender: true, receiver: false, viewers: 0, kind: 'webrtc', player: '', pos: null });
  console.log('ok  /api/lobbies, /api/rooms lists the rooms of one lobby with sender/receiver state, needs the lobby password');

  // GPS positions: only the sender can report, they show up in /api/rooms, bad values are ignored
  assert.strictEqual(byName.carA.pos, null, 'no position before the phone reports one');
  carA.send(JSON.stringify({ type: 'position', lat: 47.65, lon: 9.48, acc: 5, spd: 1.5, brg: 90 }));
  recvA.send(JSON.stringify({ type: 'position', lat: 1, lon: 2 }));                      // receiver: ignored
  carB.send(JSON.stringify({ type: 'position', lat: 123, lon: 9 }));                     // out of range: ignored
  carB.send(JSON.stringify({ type: 'position', lat: 'x', lon: 9 }));                     // not a number: ignored
  await new Promise((r) => setTimeout(r, 150));
  const withPos = Object.fromEntries(JSON.parse((await get('/api/rooms?lobby=Club&password=secret')).body).rooms.map((r) => [r.room, r]));
  assert.strictEqual(withPos.carA.pos.lat, 47.65);
  assert.strictEqual(withPos.carA.pos.lon, 9.48);
  assert.strictEqual(withPos.carA.pos.acc, 5);
  assert(withPos.carA.pos.age >= 0 && withPos.carA.pos.age < 5);
  assert.strictEqual(withPos.carB.pos, null, 'invalid positions never stored');
  assert.strictEqual(carA.inbox.length + recvA.inbox.length, 0, 'positions are not relayed to the other peer');
  console.log('ok  sender positions stored and listed, invalid or foreign ones ignored');

  // player names: at most 5 characters, cleaned, only the receiver sets it, cleared when it leaves
  const players = async () => Object.fromEntries(JSON.parse((await get('/api/rooms?lobby=Club&password=secret')).body).rooms.map((r) => [r.room, r.player]));
  recvA.send(JSON.stringify({ type: 'name', name: 'alexander' }));
  await new Promise((r) => setTimeout(r, 100));
  assert.strictEqual((await players()).carA, 'ALEXA', 'upper case, cut to 5');
  recvA.send(JSON.stringify({ type: 'name', name: ' a<b>c d ' }));
  await new Promise((r) => setTimeout(r, 100));
  assert.strictEqual((await players()).carA, 'ABC D', 'markup characters removed');
  carA.send(JSON.stringify({ type: 'name', name: 'HACK' }));                          // the sender cannot rename the player
  await new Promise((r) => setTimeout(r, 100));
  assert.strictEqual((await players()).carA, 'ABC D');
  const named = await open('secret', 'carB');                                          // a receiver can give its name when joining
  named.send(JSON.stringify({ type: 'join', role: 'receiver', name: 'zoe' }));
  assert.strictEqual((await next(named)).type, 'joined');
  assert.strictEqual((await players()).carB, 'ZOE');
  recvA.close(); named.close();
  await new Promise((r) => setTimeout(r, 150));
  assert.deepStrictEqual([(await players()).carA, (await players()).carB], ['', ''], 'name cleared when the player leaves');
  console.log('ok  player names: cleaned, max 5, set by the receiver only, cleared on leave');

  // room limit (MAX_ROOMS=2: "default" is closed by now, carA and carB are active)
  const carC = await open('secret', 'carC');
  carC.send(JSON.stringify({ type: 'join', role: 'sender' }));
  assert.strictEqual((await next(carC)).reason, 'too many rooms');
  console.log('ok  room limit enforced');

  // bad room name
  const badRoom = await open('secret', 'a%20b');
  assert.strictEqual((await next(badRoom)).reason, 'bad room name');
  console.log('ok  invalid room name rejected');

  // lobbies are separate worlds: the same room name in the open Default lobby is another room (no clash with the Club's carA), each lobby counts its own rooms
  const other = await open('', 'carA', 'Default');
  assert.strictEqual((await joinedMsg(other, 'sender')).room, 'carA');
  assert.deepStrictEqual(JSON.parse((await get('/api/rooms')).body).rooms.map((r) => r.room), ['carA']);
  console.log('ok  lobbies are isolated');

  [sender, receiver2, extra, carA, carB, recvA, carC, badRoom, other].forEach((w) => w.close());
  wss.close(); server.close();
  console.log('\nall signaling tests passed');
  process.exit(0);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
