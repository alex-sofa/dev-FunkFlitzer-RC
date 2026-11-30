'use strict';
// Signaling relay for up to MAX_ROOMS independent streams. Each room (a "car") holds
// exactly one sender (the phone) and one receiver (browser).
// Also serves the web frontend (lobby, cockpit, splitscreen) from ../AndroidPilot_Cockpit/public and
// GET /api/lobbies (the lobbies to choose from), GET /api/rooms?lobby=...&password=... (the cars of one lobby) and
// GET /api/tracks?lobby=...&password=... (the track cameras of one lobby).
//
//   PORT=8080 node server.js                       (one open lobby "Default")
//   PORT=8080 LOBBIES="Default:,Friends:secret" node server.js
//
// Clients connect with  ws(s)://host/?lobby=Default&room=car1[&password=secret]   (lobby defaults to Default, room to "default").
// A lobby is a named group of cars: cars and players only see and reach the rooms of their own lobby. A lobby may have a password.
//
// TRACK CAMERAS (one stream, many viewers): a phone that films the track connects with  ws(s)://host/?lobby=Default&track=Turn3  (no password needed:
// a track camera only has to name an existing lobby) and sends H.264 frames as binary messages; viewers connect with  ?lobby=..&password=..&watch=Turn3
// and receive the same frames. The relay only forwards (it does not decode): see the frame format below.
//
// Environment:
//   PORT         listen port                                   (default 8080)
//   HOST         bind address; use 127.0.0.1 behind Caddy      (default 0.0.0.0)
//   LOBBIES      lobbies, comma separated, each name[:password]   (default "Default:" = one lobby without password;
//                names: letters, digits, space, _ - (max 24); an empty password means open; not set in LOBBIES = refused)
//   MAX_ROOMS    max simultaneously active rooms               (default 12: cars + their rear cameras)
//   MAX_TRACKS   max track cameras per lobby                      (default 4)
//   MAX_VIEWERS  max viewers per track camera                      (default 20)
//   PUBLIC_DIR   folder with the web frontend                  (default ../AndroidPilot_Cockpit/public)
//   STUN_URLS    comma-separated STUN urls                     (default Google STUN)
//   TURN_URLS    comma-separated TURN urls, e.g.
//                turn:flitzer-turn.malpy.de:3478?transport=udp,turn:flitzer-turn.malpy.de:3478?transport=tcp
//   TURN_SECRET  coturn static-auth-secret; the relay mints short-lived credentials from it
//   TURN_TTL     credential lifetime in seconds                (default 86400)

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dgram = require('dgram');
const sfuLib = require('./sfu');   // media forwarder for WebRTC cars that ask for it (sender join with sfu:true); needs the npm package werift
const { WebSocketServer } = require('ws');

// Timestamp every log line (helps correlate with the phone's logcat).
const rawLog = console.log;
console.log = (...a) => rawLog(new Date().toISOString().slice(11, 23), ...a);

const PORT = parseInt(process.env.PORT || '8080', 10);
const HOST = process.env.HOST || '0.0.0.0';
// ---- lobbies ---------------------------------------------------------------------------------------------------
const LOBBY_RE = /^[A-Za-z0-9 _-]{1,24}$/;
const LOBBIES = new Map();   // name -> password ('' = open)
for (const part of (process.env.LOBBIES === undefined ? 'Default:' : process.env.LOBBIES).split(',')) {
  const i = part.indexOf(':');
  const name = (i < 0 ? part : part.slice(0, i)).trim();
  if (LOBBY_RE.test(name)) LOBBIES.set(name, i < 0 ? '' : part.slice(i + 1));
}
if (!LOBBIES.size) LOBBIES.set('Default', '');
const DEFAULT_LOBBY = LOBBIES.has('Default') ? 'Default' : [...LOBBIES.keys()][0];
const sameSecret = (a, b) => crypto.timingSafeEqual(crypto.createHash('sha256').update(String(a)).digest(), crypto.createHash('sha256').update(String(b)).digest());

/** The lobby named in a request (default lobby when none is given) and why it may not be entered (null = allowed). */
function lobbyOf(params) {
  const lobby = params.get('lobby') || DEFAULT_LOBBY;
  if (!LOBBIES.has(lobby)) return { lobby, error: 'unknown lobby', status: 404 };
  const pw = LOBBIES.get(lobby);
  if (pw && !sameSecret(params.get('password') || '', pw)) return { lobby, error: 'bad password', status: 401 };
  return { lobby, error: null, status: 200 };
}
const roomKey = (lobby, room) => lobby + '/' + room;

// The media forwarder (sfu.js): a WebRTC car that joins with sfu:true sends ONE stream to this relay, which copies it to the driver and to every spectator.
// SFU=off disables it; SFU_PORT_RANGE=40000-40100 limits the UDP ports it uses (firewall); SFU_HOST_ADDRESSES=a.b.c.d lists extra addresses to advertise (public IP).
const SFU_PORT_RANGE = (process.env.SFU_PORT_RANGE || '').split('-').map(Number);
const sfu = sfuLib.available() && process.env.SFU !== 'off'
  ? sfuLib.createSfu({
    log: (...a) => console.log(...a),
    portRange: SFU_PORT_RANGE.length === 2 && SFU_PORT_RANGE.every(Number.isFinite) ? SFU_PORT_RANGE : undefined,
    hostAddresses: (process.env.SFU_HOST_ADDRESSES || '').split(',').map((s) => s.trim()).filter(Boolean),
  })
  : null;

// ---- track cameras ----------------------------------------------------------------------------------------------
// Frame (binary WebSocket message, camera -> relay -> every viewer):  byte 0: 1 = key frame (starts with SPS + PPS), 0 = delta frame;
// bytes 1-8: capture time in microseconds, unsigned 64 bit big endian; the rest: one H.264 access unit in Annex B form (start codes).
// Text messages are JSON: camera -> relay {type:'info', width, height, fps}; relay -> camera {type:'joined'|'viewers', count};
// relay -> viewer {type:'joined', name, width, height, fps} and {type:'track-left'}.
const MAX_TRACKS = parseInt(process.env.MAX_TRACKS || '4', 10);              // track cameras per lobby
const MAX_VIEWERS = parseInt(process.env.MAX_VIEWERS || '20', 10);           // viewers per track camera
const MAX_TRACK_FRAME = 512 * 1024;                                          // bigger frames are dropped
const VIEWER_BACKLOG = 1024 * 1024;                                          // a viewer with more unsent data skips frames until the next key frame
const tracks = new Map(); // roomKey(lobby, name) -> { name, lobby, sender, viewers: Set, info, lastKey, frames, since }
const MAX_ROOMS = parseInt(process.env.MAX_ROOMS || '12', 10);
const STUN_URLS = (process.env.STUN_URLS || 'stun:stun.l.google.com:19302').split(',').map((s) => s.trim()).filter(Boolean);
const TURN_URLS = (process.env.TURN_URLS || '').split(',').map((s) => s.trim()).filter(Boolean);
const TURN_SECRET = process.env.TURN_SECRET || '';
const TURN_TTL = parseInt(process.env.TURN_TTL || '86400', 10);
// The web frontend lives in its own folder next to this one (AndroidPilot_Cockpit/public); PUBLIC_DIR overrides it.
const PUBLIC_DIR = process.env.PUBLIC_DIR
  ? path.resolve(process.env.PUBLIC_DIR)
  : path.join(__dirname, '..', 'AndroidPilot_Cockpit', 'public');
const ROOM_RE = /^[A-Za-z0-9_-]{1,32}$/;

/** Player name: upper case, letters/digits/space/._- only, at most 5 characters. */
const cleanName = (v) => Array.from(String(v == null ? '' : v).toUpperCase().replace(/[^\p{L}\p{N} ._-]/gu, '').trim()).slice(0, 5).join('');

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.m4a': 'audio/mp4', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.glb': 'model/gltf-binary', '.wasm': 'application/wasm',
};

/** Static files with Range support (audio seeking needs it). */
function serveFile(req, res, file) {
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404); return res.end('not found'); }
    const type = MIME[path.extname(file)] || 'application/octet-stream';
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (m && (m[1] || m[2])) {
      let start = m[1] ? parseInt(m[1], 10) : Math.max(0, st.size - parseInt(m[2], 10));
      let end = m[1] && m[2] ? parseInt(m[2], 10) : st.size - 1;
      end = Math.min(end, st.size - 1);
      if (start > end || start >= st.size) {
        res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
        return res.end();
      }
      res.writeHead(206, {
        'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1,
        'Content-Range': `bytes ${start}-${end}/${st.size}`,
      });
      return fs.createReadStream(file, { start, end }).pipe(res);
    }
    // pages and scripts change with every deploy: the browser must ask each time (answered with a tiny 304 when unchanged), else it keeps
    // running an old copy (seen in Firefox); audio / models / images are big and stay cacheable
    const code = /^\.(html|js|css|json)$/.test(path.extname(file));
    const head = { 'Content-Type': type, 'Accept-Ranges': 'bytes' };
    if (code) {
      const mtime = new Date(Math.floor(st.mtimeMs / 1000) * 1000);
      head['Last-Modified'] = mtime.toUTCString();
      head['Cache-Control'] = 'no-cache';
      const since = Date.parse(req.headers['if-modified-since'] || '');
      if (since >= mtime.getTime()) { res.writeHead(304, head); return res.end(); }
    }
    res.writeHead(200, { ...head, 'Content-Length': st.size });
    fs.createReadStream(file).pipe(res);
  });
}

const tileProxy = require('./tiles').createTiles();

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');

  // Lobby data: which rooms exist and who is in them. Cars are the rooms with a sender; a car is free while it
  // has no receiver. (Names ending in "-rear" are rear-view cameras of the car with the same prefix.)
  // The lobbies to choose from (names only, and whether a password is needed): no login needed, the lobby page shows them in a drop-down.
  if (url.pathname === '/api/lobbies') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ default: DEFAULT_LOBBY, lobbies: [...LOBBIES].map(([name, pw]) => ({ name, protected: !!pw })) }));
  }

  if (url.pathname === '/api/tracks') {
    const lb = lobbyOf(url.searchParams);
    if (lb.error) {
      res.writeHead(lb.status, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: lb.error }));
    }
    const prefix = roomKey(lb.lobby, '');
    const list = [...tracks].filter(([key]) => key.startsWith(prefix)).map(([key, t]) => ({
      name: key.slice(prefix.length), viewers: t.viewers.size, width: t.info.width, height: t.info.height, fps: t.info.fps,
      age: Math.round((Date.now() - t.since) / 1000),
    }));
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ tracks: list, maxViewers: MAX_VIEWERS }));
  }

  if (url.pathname === '/api/rooms') {
    const lb = lobbyOf(url.searchParams);
    if (lb.error) {
      res.writeHead(lb.status, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: lb.error }));
    }
    const now = Date.now();
    const prefix = roomKey(lb.lobby, '');
    const list = [...rooms].filter(([key]) => key.startsWith(prefix)).map(([key, r]) => ({
      room: key.slice(prefix.length), sender: !!r.sender, receiver: !!r.receiver,
      viewers: r.viewers.size,   // spectators (view page, other drivers' split screens)
      kind: r.sender ? r.kind : null, // 'webrtc' (phone) or 'mjpeg' (Wi-Fi camera such as ESPPilot)
      player: r.player || '', // name of the person watching/driving (empty if none or not given)
      // last GPS fix the phone reported (null if none yet); age in seconds
      pos: r.pos ? { lat: r.pos.lat, lon: r.pos.lon, acc: r.pos.acc, spd: r.pos.spd, brg: r.pos.brg, age: Math.round((now - r.pos.at) / 1000) } : null,
      // a WebRTC car whose stream the relay copies to spectators (sfu.js): it can be watched in the view page and the split screens
      ...(r.sender && r.sfu ? { sfu: true } : {}),
    }));
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ rooms: list, maxRooms: MAX_ROOMS }));
  }

  // Map tiles of the minimap (OpenStreetMap through the relay's cache, see tiles.js)
  if (tileProxy.handle(req, res, url.pathname)) return;

  // The browser sends spaces and other characters percent-encoded (media/Funk%20Flitzer.m4a): decode before looking for the file. The check
  // below (the result must stay inside PUBLIC_DIR) runs on the decoded path, so %2e%2e/ tricks do not get out.
  let rel = url.pathname === '/' ? '/index.html' : url.pathname;
  try { rel = decodeURIComponent(rel); } catch { res.writeHead(400); return res.end('bad request'); }
  if (rel.includes('\0')) { res.writeHead(400); return res.end('bad request'); }
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); return res.end(); }
  serveFile(req, res, file);
});

// maxPayload: a JPEG frame of a Wi-Fi camera is tens of KB; anything above 1 MiB is not a frame.
const wss = new WebSocketServer({ server, maxPayload: 1024 * 1024 });
const rooms = new Map(); // name -> { sender, receiver, viewers: Set (spectators, no control), kind, pos, player }

// Wi-Fi camera senders (ESPPilot, kind "mjpeg") send each JPEG frame as one binary message. If the browser's socket has
// this much unsent data a frame is dropped instead of queued: the picture stays current, the delay does not grow.
const MAX_BUFFERED_BYTES = 512 * 1024;

/**
 * One JPEG frame of a Wi-Fi camera goes to the driver (receiver) and to every spectator (viewer) of the room.
 * A spectator may ask for fewer frames per second ({type:'rate', fps}): every JPEG stands alone, so thinning needs no transcoding.
 */
function fanout(room, frame) {
  const rx = room.receiver;
  if (rx && rx.readyState === rx.OPEN && rx.bufferedAmount < MAX_BUFFERED_BYTES) rx.send(frame, { binary: true });
  if (!room.viewers.size) return;
  const now = Date.now();
  for (const v of room.viewers) {
    if (v.readyState !== v.OPEN || v.bufferedAmount >= MAX_BUFFERED_BYTES) continue;
    if (v.minGap && now - (v.lastSent || 0) < v.minGap) continue;
    v.lastSent = now;
    v.send(frame, { binary: true });
  }
}

// ---- UDP video from Wi-Fi cameras ----------------------------------------------------------------------------------
// TCP is a poor fit for a camera's video over Wi-Fi: its small window and the round trip (tens of milliseconds on Wi-Fi) cap the rate at about
// 1 Mbit/s, and a lost packet stalls everything behind it. So an "mjpeg" sender gets a random key in its `joined` message (udpKey) and may send
// its JPEG frames as UDP datagrams to the same port number instead of WebSocket messages (control frames and the status line stay on the WebSocket).
//   datagram = key (8 bytes) | frame id (u16 BE) | fragment index (u8) | fragment count (u8) | up to 1400 bytes of the JPEG
// A frame is forwarded to the browser (as the same binary message as before) when all its fragments are in; a frame that is still incomplete
// when a newer one starts is dropped (every JPEG stands alone, so a lost fragment costs one frame). Datagrams are accepted from the address
// that sent the first one for that key.
const UDP_HEADER = 12;
const udpKeys = new Map();   // key (hex) -> room
let udpSocket = null;

function newUdpKey(room) {
  dropUdpKey(room);
  const key = crypto.randomBytes(8).toString('hex');
  room.udpKey = key; room.udpFrom = null; room.asm = null;
  udpKeys.set(key, room);
  return key;
}
function dropUdpKey(room) {
  if (room.udpKey) udpKeys.delete(room.udpKey);
  room.udpKey = null; room.udpFrom = null; room.asm = null;
}

function onUdp(msg, rinfo) {
  if (msg.length <= UDP_HEADER) return;
  const room = udpKeys.get(msg.toString('hex', 0, 8));
  if (!room || !room.sender) return;
  const from = rinfo.address + ':' + rinfo.port;
  if (!room.udpFrom) room.udpFrom = from; else if (room.udpFrom !== from) return;
  room.sender.isAlive = true;   // a camera that sends video is alive
  const id = msg.readUInt16BE(8), idx = msg[10], count = msg[11];
  if (!count || idx >= count) return;
  let a = room.asm;
  if (!a || a.id !== id) {
    if (a && ((id - a.id) & 0xffff) >= 0x8000) return;   // an older frame: ignore
    a = room.asm = { id, count, got: 0, parts: new Array(count), bytes: 0 };
  }
  if (a.done || a.count !== count || a.parts[idx]) return;
  a.parts[idx] = msg.subarray(UDP_HEADER);
  a.got++; a.bytes += msg.length - UDP_HEADER;
  if (a.got < a.count) return;
  room.asm = { id, count, got: count, parts: [], bytes: 0, done: true };   // keeps the id: late fragments of this frame do not start it again
  fanout(room, Buffer.concat(a.parts));
}

function startUdp(port, host) {
  if (udpSocket) return;
  const s = dgram.createSocket({ type: 'udp4', reuseAddr: false });
  s.on('message', onUdp);
  s.on('error', (e) => { console.log('UDP video disabled: ' + e.message); try { s.close(); } catch { /* closed */ } if (udpSocket === s) udpSocket = null; });
  s.bind(port, host === '::' ? '0.0.0.0' : host, () => { udpSocket = s; console.log(`UDP video on port ${port}`); });
}
// Binary messages from the browser to the camera are control frames (6 bytes); allow a little slack, nothing big.
const MAX_CONTROL_BYTES = 64;

const send = (ws, obj) => { if (ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj)); };

/** STUN plus, when configured, TURN with time-limited credentials (coturn use-auth-secret). */
function iceServers() {
  const list = STUN_URLS.length ? [{ urls: STUN_URLS }] : [];
  if (TURN_URLS.length && TURN_SECRET) {
    const username = String(Math.floor(Date.now() / 1000) + TURN_TTL);
    const credential = crypto.createHmac('sha1', TURN_SECRET).update(username).digest('base64');
    list.push({ urls: TURN_URLS, username, credential });
  }
  return list;
}

/** One-line summary of an ICE candidate for the log: protocol, type, and whether the address is mDNS-obfuscated. */
function describeCandidate(c) {
  const f = String(c || '').split(' ');
  const addr = f[4] || '';
  const typ = f[f.indexOf('typ') + 1] || '?';
  return `${(f[2] || '?').toLowerCase()} ${typ} ${addr.endsWith('.local') ? 'mDNS-name' : addr}`;
}

/** A track camera connects: no password (the lobby only has to exist). */
function trackCameraConnected(ws, url) {
  const lobby = url.searchParams.get('lobby') || DEFAULT_LOBBY;
  const name = url.searchParams.get('track');
  if (!LOBBIES.has(lobby)) { send(ws, { type: 'error', reason: 'unknown lobby' }); return ws.close(4404, 'unknown lobby'); }
  if (!ROOM_RE.test(name)) { send(ws, { type: 'error', reason: 'bad track name' }); return ws.close(4400, 'bad track name'); }
  const key = roomKey(lobby, name);
  const prefix = roomKey(lobby, '');
  if (tracks.has(key)) { send(ws, { type: 'error', reason: 'track camera already connected' }); return ws.close(4409, 'taken'); }
  if ([...tracks.keys()].filter((k) => k.startsWith(prefix)).length >= MAX_TRACKS) {
    send(ws, { type: 'error', reason: 'too many track cameras' });
    return ws.close(4429, 'too many');
  }
  const t = { name, lobby, sender: ws, viewers: new Set(), info: { width: 0, height: 0, fps: 0 }, lastKey: null, frames: 0, since: Date.now() };
  tracks.set(key, t);
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  send(ws, { type: 'joined', role: 'track', name, lobby, count: 0 });
  console.log(`[+] track ${key}: camera joined`);

  ws.on('message', (raw, isBinary) => {
    if (!isBinary) {
      let msg; try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (msg.type === 'info') {
        const n = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Math.min(8192, Math.round(Number(v)))) : 0);
        t.info = { width: n(msg.width), height: n(msg.height), fps: n(msg.fps) };
        for (const v of t.viewers) send(v, { type: 'joined', name, lobby, ...t.info });
      }
      return;
    }
    if (raw.length < 10 || raw.length > MAX_TRACK_FRAME) return;   // header only, or too big
    const isKey = raw[0] === 1;
    t.frames++;
    if (isKey) t.lastKey = raw;                                    // a new viewer starts at the latest key frame
    for (const v of t.viewers) {
      if (v.readyState !== v.OPEN) continue;
      if (v.bufferedAmount > VIEWER_BACKLOG) { v.needKey = true; continue; }   // slow viewer: skip, resume at the next key frame
      if (v.needKey && !isKey) continue;
      v.needKey = false;
      v.send(raw, { binary: true });
    }
  });
  ws.on('close', () => {
    if (tracks.get(key) === t) tracks.delete(key);
    for (const v of t.viewers) { send(v, { type: 'track-left' }); v.close(1000, 'track camera left'); }
    console.log(`[-] track ${key}: camera left`);
  });
}

/** A viewer watches one track camera of its lobby (the lobby password was checked by the caller). */
function trackViewerConnected(ws, lobby, name) {
  const t = tracks.get(roomKey(lobby, name));
  if (!t) { send(ws, { type: 'error', reason: 'no such track camera' }); return ws.close(4404, 'no such track'); }
  if (t.viewers.size >= MAX_VIEWERS) { send(ws, { type: 'error', reason: 'too many viewers' }); return ws.close(4429, 'too many viewers'); }
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.needKey = false;
  t.viewers.add(ws);
  send(ws, { type: 'joined', name, lobby, ...t.info });
  send(t.sender, { type: 'viewers', count: t.viewers.size });
  if (t.lastKey) ws.send(t.lastKey, { binary: true });
  ws.on('message', () => {});   // viewers send nothing
  ws.on('close', () => {
    t.viewers.delete(ws);
    send(t.sender, { type: 'viewers', count: t.viewers.size });
  });
}

wss.on('connection', (ws, req) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.searchParams.has('track')) return trackCameraConnected(ws, url);
  const lb = lobbyOf(url.searchParams);
  if (lb.error) {
    send(ws, { type: 'error', reason: lb.error });
    return ws.close(lb.status === 404 ? 4404 : 4401, lb.error);
  }
  if (url.searchParams.has('watch')) return trackViewerConnected(ws, lb.lobby, url.searchParams.get('watch'));
  const roomName = url.searchParams.get('room') || 'default';
  if (!ROOM_RE.test(roomName)) {
    send(ws, { type: 'error', reason: 'bad room name' });
    return ws.close(4400, 'bad room');
  }
  const key = roomKey(lb.lobby, roomName);   // rooms of different lobbies never meet, even with the same name

  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.role = null;
  ws.room = null;

  ws.on('message', (raw, isBinary) => {
    ws.isAlive = true;   // any message proves the peer is alive: a camera that is busy sending frames may answer a ping late
    // Binary messages only exist between a Wi-Fi camera (sender, kind "mjpeg") and its browser:
    //   camera -> browser: one JPEG frame per message;   browser -> camera: a control frame.
    if (isBinary) {
      const room = ws.role && rooms.get(ws.room);
      if (!room || room.kind !== 'mjpeg') return;
      if (ws.role === 'sender') {
        fanout(room, raw);
      } else if (ws.role === 'receiver' && raw.length <= MAX_CONTROL_BYTES) {   // spectators cannot control
        const tx = room.sender;
        if (tx && tx.readyState === tx.OPEN) tx.send(raw, { binary: true });
      }
      return;
    }

    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }

    if (msg.type === 'join') {
      const role = msg.role;
      if (role !== 'sender' && role !== 'receiver' && role !== 'viewer') {
        return send(ws, { type: 'error', reason: 'unknown role' });
      }
      if (ws.role) return; // already joined
      let room = rooms.get(key);
      if (!room) {
        if ([...rooms.keys()].filter((k) => k.startsWith(roomKey(lb.lobby, ''))).length >= MAX_ROOMS) {
          send(ws, { type: 'error', reason: 'too many rooms' });
          return ws.close(4429, 'too many rooms');
        }
        room = { sender: null, receiver: null, viewers: new Set(), kind: 'webrtc', pos: null, player: '', sfu: false };
        rooms.set(key, room);
      }
      // A spectator only watches: the camera's frames, no control, no WebRTC. A Wi-Fi camera streams while anyone is watching.
      if (role === 'viewer') {
        if (room.viewers.size >= MAX_VIEWERS) { send(ws, { type: 'error', reason: 'too many viewers' }); return ws.close(4429, 'too many viewers'); }
        ws.role = 'viewer'; ws.room = key; ws.minGap = 0;
        room.viewers.add(ws);
        send(ws, { type: 'joined', role, room: roomName, lobby: lb.lobby, ...(room.sfu ? { iceServers: iceServers() } : {}) });
        console.log(`[+] ${key}: viewer joined (${room.viewers.size})`);
        if (room.sfu && sfu) sfu.hub(key).addClient(ws, 'viewer');   // the relay makes the offer (sfu.js); the car is not asked for anything
        else if (room.sender && room.kind === 'mjpeg') { send(ws, { type: 'sender-info', kind: 'mjpeg' }); send(room.sender, { type: 'peer-joined' }); }
        return;
      }
      if (room[role]) {
        send(ws, { type: 'error', reason: `${role} already connected` });
        return ws.close(4409, 'role taken');
      }
      ws.role = role;
      ws.room = key;
      room[role] = ws;
      if (role === 'receiver') room.player = cleanName(msg.name);
      // A sender is a phone (WebRTC, the default) or a Wi-Fi camera that streams JPEG frames over this socket ("mjpeg").
      if (role === 'sender') {
        room.kind = msg.kind === 'mjpeg' ? 'mjpeg' : 'webrtc';
        room.sfu = !!sfu && room.kind === 'webrtc' && !!msg.sfu;   // the car asks the relay to copy its one stream to everybody who watches
      }
      const udpKey = role === 'sender' && room.kind === 'mjpeg' && udpSocket ? newUdpKey(room) : undefined;   // see "UDP video" above
      send(ws, { type: 'joined', role, room: roomName, lobby: lb.lobby, iceServers: iceServers(), ...(udpKey ? { udpKey } : {}) });
      console.log(`[+] ${key}: ${role} joined${role === 'sender' && room.kind === 'mjpeg' ? ' (mjpeg camera)' : ''}`);

      // The browser assumes a phone (WebRTC); for a Wi-Fi camera it is told, so it shows JPEG frames instead.
      if (room.sender && room.kind === 'mjpeg') for (const w of role === 'sender' ? [room.receiver, ...room.viewers] : [room.receiver]) send(w, { type: 'sender-info', kind: 'mjpeg' });
      if (room.sfu && sfu) {
        // The relay is the car's receiver: the car is told at once to make its offer, and every browser gets an offer from the relay (sfu.js).
        const hub = sfu.hub(key);
        if (role === 'sender') {
          hub.attachCar(ws);
          send(ws, { type: 'peer-joined' });
          if (room.receiver) hub.addClient(room.receiver, 'receiver');
          for (const v of room.viewers) hub.addClient(v, 'viewer');
        } else if (role === 'receiver') hub.addClient(ws, 'receiver');
        return;
      }
      // The sender creates the offer, so tell it whenever a receiver is present
      // (whichever side joined last). A Wi-Fi camera starts streaming frames on this message.
      if (room.sender && (room.receiver || (room.kind === 'mjpeg' && room.viewers.size))) send(room.sender, { type: 'peer-joined' });
      return;
    }

    if (!ws.role) return; // must join first

    // The sender's GPS fix for the lobby/cockpit minimaps: {type:'position', lat, lon, acc?, spd?, brg?}.
    // Only the sender may report, bad numbers are ignored, nothing is relayed to the other peer.
    if (msg.type === 'position') {
      const room = rooms.get(ws.room);
      const lat = Number(msg.lat), lon = Number(msg.lon);
      const opt = (v) => (v === undefined || v === null || !Number.isFinite(Number(v)) ? undefined : Number(v));
      if (ws.role === 'sender' && room && Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180) {
        room.pos = { lat, lon, acc: opt(msg.acc), spd: opt(msg.spd), brg: opt(msg.brg), at: Date.now() };
      }
      return;
    }

    // A Wi-Fi camera reports its state for the cockpit's control line: {type:'status', text}. Forwarded to the browser as is.
    if (msg.type === 'status') {
      const room = rooms.get(ws.room);
      if (ws.role === 'sender' && room && room.kind === 'mjpeg') send(room.receiver, { type: 'status', text: String(msg.text || '').slice(0, 200) });
      return;
    }

    // A spectator asks for at most `fps` frames per second (0 = all of them): small tiles do not need the full rate.
    if (msg.type === 'rate') {
      if (ws.role === 'viewer') { const f = Number(msg.fps); ws.minGap = Number.isFinite(f) && f > 0 ? Math.round(1000 / Math.min(60, f)) - 5 : 0; }
      return;
    }

    // The receiver may change its player name while connected: {type:'name', name}.
    if (msg.type === 'name') {
      const room = rooms.get(ws.room);
      if (ws.role === 'receiver' && room) room.player = cleanName(msg.name);
      return;
    }

    if (['offer', 'answer', 'candidate'].includes(msg.type)) {
      const room = rooms.get(ws.room);
      if (room && room.sfu && sfu) {   // signaling with the relay's media forwarder: the car answers/offers with the relay, each browser with its own connection
        const hub = sfu.hub(ws.room);
        const fail = (e) => console.log(`[sfu] ${ws.room}: ${msg.type} from ${ws.role} failed: ${e.message}`);
        if (ws.role === 'sender') { if (msg.type === 'offer') hub.carOffer(msg.sdp).catch(fail); else if (msg.type === 'candidate') hub.carCandidate(msg).catch(fail); }
        else if (msg.type === 'answer') hub.clientAnswer(ws, msg.sdp).catch(fail);
        else if (msg.type === 'candidate') hub.clientCandidate(ws, msg).catch(fail);
        return;
      }
      if (ws.role === 'viewer') return;   // a spectator never signals: its offer / answer / candidate must not reach a phone (or any sender)
      console.log(`[=] ${ws.room}: ${ws.role} -> ${msg.type}${msg.type === 'candidate' ? ' ' + describeCandidate(msg.candidate) : ''}`);
      send(room && room[ws.role === 'sender' ? 'receiver' : 'sender'], msg);
    }
  });

  ws.on('close', () => {
    const room = ws.role && rooms.get(ws.room);
    if (room && ws.role === 'viewer') {
      if (!room.viewers.delete(ws)) return;
      if (sfu && sfu.peek(ws.room)) sfu.peek(ws.room).removeClient(ws);
      console.log(`[-] ${ws.room}: viewer left (${room.viewers.size})`);
      if (room.sender && room.kind === 'mjpeg' && !room.receiver && !room.viewers.size) send(room.sender, { type: 'peer-left' });   // nobody watches: the camera stops
      if (!room.sender && !room.receiver && !room.viewers.size) { rooms.delete(ws.room); if (sfu) sfu.drop(ws.room); }
    } else if (room && room[ws.role] === ws) {
      room[ws.role] = null;
      if (sfu && sfu.peek(ws.room)) {
        if (ws.role === 'sender') sfu.peek(ws.room).detachCar(ws);
        else if (ws.role === 'receiver') sfu.peek(ws.room).removeClient(ws);
      }
      const wasSfu = room.sfu;
      if (ws.role === 'sender') room.sfu = false;
      if (ws.role === 'sender') { room.pos = null; room.kind = 'webrtc'; dropUdpKey(room); } // a position of a phone that left is no longer true
      if (ws.role === 'receiver') room.player = '';
      console.log(`[-] ${ws.room}: ${ws.role} left`);
      if (ws.role === 'sender') { for (const w of [room.receiver, ...room.viewers]) send(w, { type: 'peer-left' }); }
      else if (!wasSfu && !(room.kind === 'mjpeg' && room.viewers.size)) send(room.sender, { type: 'peer-left' });   // spectators keep a Wi-Fi camera streaming; the relay's forwarder keeps the car's stream up
      if (!room.sender && !room.receiver && !room.viewers.size) { rooms.delete(ws.room); if (sfu) sfu.drop(ws.room); }
    }
  });
});

// Drop dead sockets (phone loses 5G, browser tab killed) so the role slot frees up.
setInterval(() => {
  wss.clients.forEach((ws) => {
    if (!ws.isAlive) return ws.terminate();
    ws.isAlive = false;
    ws.ping();
  });
}, 10000).unref();

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    console.log(`signaling + receiver on http://${HOST}:${PORT}` +
      `, lobbies: ${[...LOBBIES].map(([n, pw]) => n + (pw ? ' (password)' : ' (open)')).join(', ')}, max ${MAX_ROOMS} rooms per lobby` +
      `${TURN_URLS.length && TURN_SECRET ? ', TURN enabled' : ', no TURN'}`);
  });
}

server.on('listening', () => { const a = server.address(); if (a && typeof a === 'object') startUdp(a.port, a.address); });   // UDP video: the same port number as HTTP
server.on('close', () => { if (udpSocket) { try { udpSocket.close(); } catch { /* closed */ } udpSocket = null; } });

module.exports = { server, wss, rooms, tracks, sfu };
