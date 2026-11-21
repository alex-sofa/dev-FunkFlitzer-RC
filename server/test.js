'use strict';
// Smoke test: relay semantics, single-slot enforcement, token check, static serving.
const assert = require('assert');
const http = require('http');
const WebSocket = require('ws');

process.env.TOKEN = 'secret';
process.env.MAX_ROOMS = '2';
process.env.TURN_URLS = 'turn:turn.test:3478?transport=udp,turn:turn.test:3478?transport=tcp';
process.env.TURN_SECRET = 'turnsecret';
const crypto = require('crypto');
const { server, wss } = require('./server');

const open = (token, room) => new Promise((resolve, reject) => {
  const q = [token && `token=${token}`, room && `room=${room}`].filter(Boolean).join('&');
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
  assert(page.body.includes('RemoteStream Receiver'));
  assert.strictEqual((await get('/../server.js')).status, 404);
  console.log('ok  static receiver served, path traversal blocked');

  // bad token
  const bad = await open('nope');
  assert.strictEqual((await next(bad)).reason, 'bad token');
  console.log('ok  bad token rejected');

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

  // room limit (MAX_ROOMS=2: "default" is closed by now, carA and carB are active)
  const carC = await open('secret', 'carC');
  carC.send(JSON.stringify({ type: 'join', role: 'sender' }));
  assert.strictEqual((await next(carC)).reason, 'too many rooms');
  console.log('ok  room limit enforced');

  // bad room name
  const badRoom = await open('secret', 'a%20b');
  assert.strictEqual((await next(badRoom)).reason, 'bad room name');
  console.log('ok  invalid room name rejected');

  [sender, receiver2, extra, carA, carB, recvA, carC, badRoom].forEach((w) => w.close());
  wss.close(); server.close();
  console.log('\nall signaling tests passed');
  process.exit(0);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
