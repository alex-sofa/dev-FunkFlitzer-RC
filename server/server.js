'use strict';
// Signaling relay for up to MAX_ROOMS independent streams. Each room (a "car") holds
// exactly one sender (the phone) and one receiver (browser).
// Also serves ./public (the browser receiver).
//
//   PORT=8080 TOKEN=secret node server.js
//
// Clients connect with  ws(s)://host/?room=car1&token=secret   (room defaults to "default").
//
// Environment:
//   PORT         listen port                                   (default 8080)
//   HOST         bind address; use 127.0.0.1 behind Caddy      (default 0.0.0.0)
//   TOKEN        shared secret clients must present            (default: none)
//   MAX_ROOMS    max simultaneously active rooms               (default 4)
//   STUN_URLS    comma-separated STUN urls                     (default Google STUN)
//   TURN_URLS    comma-separated TURN urls, e.g.
//                turn:game.malpy.de:3478?transport=udp,turn:game.malpy.de:3478?transport=tcp
//   TURN_SECRET  coturn static-auth-secret; the relay mints short-lived credentials from it
//   TURN_TTL     credential lifetime in seconds                (default 86400)

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

// Timestamp every log line (helps correlate with the phone's logcat).
const rawLog = console.log;
console.log = (...a) => rawLog(new Date().toISOString().slice(11, 23), ...a);

const PORT = parseInt(process.env.PORT || '8080', 10);
const HOST = process.env.HOST || '0.0.0.0';
const TOKEN = process.env.TOKEN || '';
const MAX_ROOMS = parseInt(process.env.MAX_ROOMS || '4', 10);
const STUN_URLS = (process.env.STUN_URLS || 'stun:stun.l.google.com:19302').split(',').map((s) => s.trim()).filter(Boolean);
const TURN_URLS = (process.env.TURN_URLS || '').split(',').map((s) => s.trim()).filter(Boolean);
const TURN_SECRET = process.env.TURN_SECRET || '';
const TURN_TTL = parseInt(process.env.TURN_TTL || '86400', 10);
const PUBLIC_DIR = path.join(__dirname, 'public');
const ROOM_RE = /^[A-Za-z0-9_-]{1,32}$/;

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' };

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const rel = url.pathname === '/' ? '/index.html' : url.pathname;
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
});

const wss = new WebSocketServer({ server });
const rooms = new Map(); // name -> { sender, receiver }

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

wss.on('connection', (ws, req) => {
  const url = new URL(req.url, 'http://localhost');
  if (TOKEN && url.searchParams.get('token') !== TOKEN) {
    send(ws, { type: 'error', reason: 'bad token' });
    return ws.close(4401, 'bad token');
  }
  const roomName = url.searchParams.get('room') || 'default';
  if (!ROOM_RE.test(roomName)) {
    send(ws, { type: 'error', reason: 'bad room name' });
    return ws.close(4400, 'bad room');
  }

  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.role = null;
  ws.room = null;

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }

    if (msg.type === 'join') {
      const role = msg.role;
      if (role !== 'sender' && role !== 'receiver') {
        return send(ws, { type: 'error', reason: 'unknown role' });
      }
      if (ws.role) return; // already joined
      let room = rooms.get(roomName);
      if (!room) {
        if (rooms.size >= MAX_ROOMS) {
          send(ws, { type: 'error', reason: 'too many rooms' });
          return ws.close(4429, 'too many rooms');
        }
        room = { sender: null, receiver: null };
        rooms.set(roomName, room);
      }
      if (room[role]) {
        send(ws, { type: 'error', reason: `${role} already connected` });
        return ws.close(4409, 'role taken');
      }
      ws.role = role;
      ws.room = roomName;
      room[role] = ws;
      send(ws, { type: 'joined', role, room: roomName, iceServers: iceServers() });
      console.log(`[+] ${roomName}: ${role} joined`);

      // The sender creates the offer, so tell it whenever a receiver is present
      // (whichever side joined last).
      if (room.sender && room.receiver) send(room.sender, { type: 'peer-joined' });
      return;
    }

    if (!ws.role) return; // must join first
    if (['offer', 'answer', 'candidate'].includes(msg.type)) {
      const room = rooms.get(ws.room);
      console.log(`[=] ${ws.room}: ${ws.role} -> ${msg.type}${msg.type === 'candidate' ? ' ' + describeCandidate(msg.candidate) : ''}`);
      send(room && room[ws.role === 'sender' ? 'receiver' : 'sender'], msg);
    }
  });

  ws.on('close', () => {
    const room = ws.role && rooms.get(ws.room);
    if (room && room[ws.role] === ws) {
      room[ws.role] = null;
      console.log(`[-] ${ws.room}: ${ws.role} left`);
      send(room[ws.role === 'sender' ? 'receiver' : 'sender'], { type: 'peer-left' });
      if (!room.sender && !room.receiver) rooms.delete(ws.room);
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
      `${TOKEN ? ' (token required)' : ''}, max ${MAX_ROOMS} rooms` +
      `${TURN_URLS.length && TURN_SECRET ? ', TURN enabled' : ', no TURN'}`);
  });
}

module.exports = { server, wss, rooms };
