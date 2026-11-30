'use strict';
// The tile proxy (tiles.js) with a stand-in for OpenStreetMap.   node test-tiles.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createTiles } = require('./tiles');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tiles-'));
  let calls = 0, fail = false, t = 1_000_000;
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
  const tiles = createTiles({ dir, now: () => t, maxUpstreamPerMinute: 5, fetch: async () => { calls++; await wait(30); if (fail) throw new Error('down'); return png; } });

  // bad coordinates never reach OpenStreetMap
  for (const [z, x, y] of [[20, 0, 0], [3, 8, 0], [3, 0, 8], [-1, 0, 0], [3, 1.5, 0]]) await assert.rejects(tiles.get(z, x, y), (e) => e.status === 400);
  assert.strictEqual(calls, 0);
  console.log('ok  invalid tiles are refused without asking OpenStreetMap');

  // two players asking for the same tile at once: one upstream request; then it comes from the disk
  const [a, b] = await Promise.all([tiles.get(5, 10, 12), tiles.get(5, 10, 12)]);
  assert.deepStrictEqual(a, png); assert.deepStrictEqual(b, png); assert.strictEqual(calls, 1);
  await wait(50);
  assert.deepStrictEqual(await tiles.get(5, 10, 12), png); assert.strictEqual(calls, 1);
  console.log('ok  concurrent requests share one upstream request, later ones come from the cache');

  // a stale copy is refreshed; when OpenStreetMap is down the stale copy is served
  t += 8 * 24 * 3600 * 1000;
  fs.utimesSync(path.join(dir, '5', '10', '12.png'), new Date(1000), new Date(1000));
  assert.deepStrictEqual(await tiles.get(5, 10, 12), png); assert.strictEqual(calls, 2);
  fs.utimesSync(path.join(dir, '5', '10', '12.png'), new Date(1000), new Date(1000));
  fail = true;
  assert.deepStrictEqual(await tiles.get(5, 10, 12), png);
  await assert.rejects(tiles.get(5, 11, 12), /down/);
  console.log('ok  stale tiles are refreshed, and served when OpenStreetMap does not answer');

  // a limit on upstream requests per minute (5 here: 3 used so far)
  fail = false;
  await tiles.get(6, 1, 1); await tiles.get(6, 1, 2);
  await assert.rejects(tiles.get(6, 1, 3), (e) => e.status === 429);
  t += 61000;
  assert.deepStrictEqual(await tiles.get(6, 1, 3), png);
  console.log('ok  upstream requests are limited per minute');

  // the HTTP side
  const res = { code: 0, head: null, body: null, writeHead(c, h) { this.code = c; this.head = h; }, end(b) { this.body = b; } };
  assert.strictEqual(tiles.handle({ method: 'GET' }, res, '/index.html'), false);
  assert.strictEqual(tiles.handle({ method: 'POST' }, res, '/tiles/1/0/0.png'), false);
  assert.strictEqual(tiles.handle({ method: 'GET' }, res, '/tiles/1/0/0.png'), true);
  await wait(150);
  assert.strictEqual(res.code, 200); assert.strictEqual(res.head['Content-Type'], 'image/png');
  const bad = { writeHead(c) { this.code = c; }, end() {} };
  tiles.handle({ method: 'GET' }, bad, '/tiles/99/0/0.png'); await wait(20);
  assert.strictEqual(bad.code, 400);
  console.log('ok  /tiles/z/x/y.png answers with the image, bad coordinates with 400');

  fs.rmSync(dir, { recursive: true, force: true });
  console.log('all tile proxy tests passed');
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
