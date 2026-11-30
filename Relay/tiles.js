'use strict';
// Map tiles for the cockpit's minimap: GET /tiles/{z}/{x}/{y}.png, fetched from OpenStreetMap by the relay and cached on disk.
//
// Why not straight from the browser: tile.openstreetmap.org refuses requests that carry no Referer ("Access blocked: app is not following the tile usage
// policy"), and browsers with strict privacy settings (Firefox tracking protection, extensions) strip it. Here the relay asks, with a User-Agent that names
// the application, which is what the tile usage policy wants; it also keeps a copy of every tile (7 days), so a handful of players looking at the same
// place cause one request to OpenStreetMap, not one each.   https://operations.osmfoundation.org/policies/tiles/
const fs = require('fs');
const https = require('https');
const path = require('path');

const MAX_ZOOM = 19;
const TTL_MS = 7 * 24 * 3600 * 1000;
const UA = 'AndroidPilot-Cockpit/1.0 (self-hosted hobby RC cockpit; tile cache)';

function fetchTile(z, x, y) {
  return new Promise((resolve, reject) => {
    const req = https.get(`https://tile.openstreetmap.org/${z}/${x}/${y}.png`, { headers: { 'User-Agent': UA }, timeout: 8000 }, (res) => {
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('upstream ' + res.statusCode)); }
      const parts = [];
      res.on('data', (c) => parts.push(c));
      res.on('end', () => resolve(Buffer.concat(parts)));
    });
    req.on('timeout', () => req.destroy(new Error('upstream timeout')));
    req.on('error', reject);
  });
}

/** opts: { dir, fetch(z,x,y) -> Promise<Buffer>, now(), maxUpstreamPerMinute, maxParallel } */
function createTiles(opts = {}) {
  const dir = opts.dir || process.env.TILE_CACHE || path.join(__dirname, 'tilecache');
  const fetcher = opts.fetch || fetchTile;
  const now = opts.now || Date.now;
  const perMinute = opts.maxUpstreamPerMinute || 120;
  const maxParallel = opts.maxParallel || 2;
  const inflight = new Map();   // key -> Promise<Buffer>
  const waiting = [];           // started when a slot frees up
  let active = 0;
  let stamps = [];              // times of recent upstream requests

  const valid = (z, x, y) => Number.isInteger(z) && Number.isInteger(x) && Number.isInteger(y) && z >= 0 && z <= MAX_ZOOM && x >= 0 && y >= 0 && x < 2 ** z && y < 2 ** z;
  const fileOf = (z, x, y) => path.join(dir, String(z), String(x), `${y}.png`);

  const slot = () => new Promise((res) => { if (active < maxParallel) { active++; res(); } else waiting.push(res); });
  const release = () => { const n = waiting.shift(); if (n) n(); else active--; };

  function upstream(z, x, y, file) {
    const t = now();
    stamps = stamps.filter((s) => t - s < 60000);
    if (stamps.length >= perMinute) return Promise.reject(Object.assign(new Error('too many tiles requested'), { status: 429 }));
    stamps.push(t);
    return slot().then(() => fetcher(z, x, y)).finally(release).then((buf) => {
      fs.mkdir(path.dirname(file), { recursive: true }, (e) => { if (!e) fs.writeFile(file, buf, () => {}); });
      return buf;
    });
  }

  /** Buffer of the tile (from the cache while it is fresh, else from OpenStreetMap; a stale copy when OpenStreetMap does not answer). */
  function get(z, x, y) {
    if (!valid(z, x, y)) return Promise.reject(Object.assign(new Error('bad tile'), { status: 400 }));
    const file = fileOf(z, x, y);
    const key = `${z}/${x}/${y}`;
    if (inflight.has(key)) return inflight.get(key);
    const p = new Promise((resolve, reject) => {
      fs.stat(file, (err, st) => {
        const fresh = !err && now() - st.mtimeMs < TTL_MS;
        const fromDisk = () => fs.readFile(file, (e, buf) => (e ? reject(e) : resolve(buf)));
        if (fresh) return fromDisk();
        upstream(z, x, y, file).then(resolve, (e) => { if (!err && !e.status) fromDisk(); else reject(e); });
      });
    }).finally(() => inflight.delete(key));
    inflight.set(key, p);
    return p;
  }

  const ROUTE = /^\/tiles\/(\d{1,2})\/(\d{1,7})\/(\d{1,7})\.png$/;
  /** HTTP handler: true when the request was a tile request (and has been answered or is being answered). */
  function handle(req, res, pathname) {
    const m = ROUTE.exec(pathname);
    if (!m || req.method !== 'GET') return false;
    get(+m[1], +m[2], +m[3]).then((buf) => {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': buf.length, 'Cache-Control': 'public, max-age=86400' });
      res.end(buf);
    }, (e) => {
      res.writeHead(e.status || 502, { 'Content-Type': 'text/plain' });
      res.end(e.status === 400 ? 'bad tile' : e.status === 429 ? 'too many tiles' : 'tile server not reachable');
    });
    return true;
  }

  return { get, handle, valid };
}

module.exports = { createTiles, UA };
