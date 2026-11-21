// Map math of the minimap.   node test-minimap.js
const assert = require('assert');
const { project, bounds, fitZoom, tileRange, TILE } = require('../public/minimap.js');

// the world is 256 px wide at zoom 0, the equator / prime meridian are its centre
const o = project(0, 0, 0);
assert(Math.abs(o.x - 128) < 1e-9 && Math.abs(o.y - 128) < 1e-9);
assert(Math.abs(project(0, -180, 0).x) < 1e-9 && Math.abs(project(0, 180, 0).x - 256) < 1e-9);
assert.strictEqual(project(0, 0, 3).x, 1024, 'each zoom level doubles the size');
assert(project(60, 0, 4).y < project(0, 0, 4).y && project(-60, 0, 4).y > project(0, 0, 4).y, 'north is up');
assert(Number.isFinite(project(90, 0, 5).y) && Number.isFinite(project(-90, 0, 5).y), 'poles are clamped');

// known tile: Friedrichshafen (47.65 N, 9.48 E) at zoom 12 lies in tile 2155 / 1429
// (computed independently in Python with the asinh form of the slippy-map formula)
const fn = project(47.65, 9.48, 12);
assert.strictEqual(Math.floor(fn.x / TILE), 2155);
assert.strictEqual(Math.floor(fn.y / TILE), 1429);

// fit: one point zooms in fully, two far apart points zoom out, nearer points zoom in more
const a = { lat: 47.65, lon: 9.48 };
assert.strictEqual(fitZoom([a], 250, 190, 34, 17, 3), 17);
const far = [a, { lat: 47.70, lon: 9.20 }];
const near = [a, { lat: 47.652, lon: 9.482 }];
const zFar = fitZoom(far, 250, 190, 34, 17, 3), zNear = fitZoom(near, 250, 190, 34, 17, 3);
assert(zFar < zNear, `far ${zFar} should be less than near ${zNear}`);
const bb = bounds(far, zFar);
assert(bb.maxX - bb.minX <= 250 - 68 && bb.maxY - bb.minY <= 190 - 68, 'points fit with the margin');
assert.strictEqual(fitZoom([a, { lat: -40, lon: 170 }], 250, 190, 34, 17, 3), 3, 'never below the minimum zoom');

// tiles cover the view
const z = 14, c = project(47.65, 9.48, z);
const tiles = tileRange(c.x, c.y, z, 250, 190);
assert(tiles.length >= 1 && tiles.length <= 4, 'a 250x190 view needs at most 2x2 tiles');
assert(tiles.some((t) => t.left <= 0 && t.top <= 0), 'some tile covers the top-left corner');
assert(tiles.some((t) => t.left + TILE >= 250 && t.top + TILE >= 190), 'some tile covers the bottom-right corner');
const wrap = tileRange(project(0, 179.9, 3).x, project(0, 0, 3).y, 3, 250, 190);
assert(wrap.every((t) => t.x >= 0 && t.x < 8), 'tile columns wrap around the date line');
assert(tileRange(project(80, 0, 2).x, 0, 2, 250, 190).every((t) => t.y >= 0), 'no tiles above the world');
// legend rows
const { legendRows } = require('../public/minimap.js');
const rooms = [
  { room: 'car10', sender: true, receiver: false, player: '', pos: { lat: 1, lon: 1, age: 2, spd: 0 } },
  { room: 'car2', sender: true, receiver: true, player: 'ANNA', pos: { lat: 1, lon: 1, age: 3, spd: 5 } },
  { room: 'car1', sender: true, receiver: true, player: 'MAX', pos: { lat: 1, lon: 1, age: 1, spd: 2.5 } },
  { room: 'car1-rear', sender: true, receiver: false, player: '', pos: null },
  { room: 'car3', sender: true, receiver: true, player: '', pos: null },
  { room: 'car4', sender: false, receiver: true, player: 'GHOST', pos: null },
];
const rows = legendRows(rooms, ['car1']);
assert.deepStrictEqual(rows.map((r) => r.room), ['car1', 'car2', 'car3', 'car10'], 'own first, then natural order, no rear, no car without phone');
assert.deepStrictEqual(rows[0], { room: 'car1', kind: 'mine', label: 'MAX', fix: true, kmh: 9 }, '2.5 m/s = 9 km/h');
assert.deepStrictEqual(rows[1], { room: 'car2', kind: 'used', label: 'ANNA', fix: true, kmh: 18 });
assert.deepStrictEqual(rows[2], { room: 'car3', kind: 'used', label: 'in use', fix: false, kmh: null }, 'driver without a name, no GPS');
assert.deepStrictEqual(rows[3], { room: 'car10', kind: 'free', label: 'free', fix: true, kmh: null }, 'standing still shows no speed');
assert.strictEqual(legendRows([{ room: 'car1', sender: true, receiver: true, player: '', pos: null }], ['car1'])[0].label, 'you', 'own car without a name');
assert.strictEqual(legendRows([{ room: 'car1', sender: true, receiver: false, player: 'X', pos: { lat: 1, lon: 1, age: 400 } }], [])[0].fix, false, 'stale fix');
assert.deepStrictEqual(legendRows([], ['car1']), []);
console.log('minimap math and legend: ok');
