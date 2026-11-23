// Split screen layouts: 2x2 grid, one large tile with thumbnails, tile order, spectator frame rates.   node test-multiview.js
const assert = require('assert');
const M = require('../public/multiview.js');

const near = (a, b) => Math.abs(a - b) < 1e-9;
const inside = (r) => r.x >= 0 && r.y >= 0 && r.x + r.w <= 100 + 1e-9 && r.y + r.h <= 100 + 1e-9;
const overlap = (a, b) => a.x < b.x + b.w - 1e-9 && b.x < a.x + a.w - 1e-9 && a.y < b.y + b.h - 1e-9 && b.y < a.y + a.h - 1e-9;

// grid: one fills the screen, two sit side by side, three and four are 2 x 2, equally sized
assert.deepStrictEqual(M.layoutRects(0, 'grid', 0), []);
assert.deepStrictEqual(M.layoutRects(1, 'grid', 0), [{ x: 0, y: 0, w: 100, h: 100 }]);
assert.deepStrictEqual(M.layoutRects(2, 'grid', 0), [{ x: 0, y: 0, w: 50, h: 100 }, { x: 50, y: 0, w: 50, h: 100 }]);
const g4 = M.layoutRects(4, 'grid', 0);
assert.deepStrictEqual(g4, [{ x: 0, y: 0, w: 50, h: 50 }, { x: 50, y: 0, w: 50, h: 50 }, { x: 0, y: 50, w: 50, h: 50 }, { x: 50, y: 50, w: 50, h: 50 }]);
const g3 = M.layoutRects(3, 'grid', 0);
assert(g3.every((r) => r.w === 50 && r.h === 50), 'three cameras use the 2 x 2 cells');
const g9 = M.layoutRects(9, 'grid', 0);
assert(g9.every((r) => near(r.w, 100 / 3) && near(r.h, 100 / 3)), 'nine cameras: 3 x 3');
console.log('ok  grid layouts');

// focus: the chosen tile takes 80 % of the width, the others stack in a 20 % column, three slots high
const f4 = M.layoutRects(4, 'focus', 0);
assert.deepStrictEqual(f4[0], { x: 0, y: 0, w: 80, h: 100 });
assert(near(f4[1].x, 80) && near(f4[1].w, 20) && near(f4[1].h, 100 / 3) && near(f4[1].y, 0));
assert(near(f4[2].y, 100 / 3) && near(f4[3].y, 200 / 3));
const f4b = M.layoutRects(4, 'focus', 2);
assert.deepStrictEqual(f4b[2], { x: 0, y: 0, w: 80, h: 100 }, 'another tile can be the large one');
assert(near(f4b[0].y, 0) && near(f4b[1].y, 100 / 3) && near(f4b[3].y, 200 / 3), 'the thumbnails keep their order');
const f2 = M.layoutRects(2, 'focus', 0);
assert(near(f2[1].h, 100 / 3), 'with few cameras the thumbnails stay a third high');
assert.deepStrictEqual(M.layoutRects(1, 'focus', 0), [{ x: 0, y: 0, w: 100, h: 100 }]);
const f6 = M.layoutRects(6, 'focus', 0);
assert(near(f6[5].y + f6[5].h, 100), 'five thumbnails share the column');
console.log('ok  focus layouts');

// no tiles overlap, all inside the stage
for (const mode of ['grid', 'focus']) {
  for (let n = 1; n <= 9; n++) {
    const rs = M.layoutRects(n, mode, n - 1);
    assert.strictEqual(rs.length, n);
    assert(rs.every(inside), `${mode} ${n}: inside`);
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) assert(!overlap(rs[i], rs[j]), `${mode} ${n}: ${i}/${j} overlap`);
  }
}
console.log('ok  no overlaps, everything inside the screen');

// order: own car first, then by name
assert.deepStrictEqual(M.orderKeys(['car:b', 'track:T1', 'car:me', 'car:a'], 'car:me'), ['car:me', 'car:a', 'car:b', 'track:T1']);
assert.deepStrictEqual(M.orderKeys(['car:b', 'car:a'], null), ['car:a', 'car:b']);
console.log('ok  tile order');

// spectator frame rates: full for the large tile and small crowds, reduced for thumbnails and busy grids
assert.strictEqual(M.rateFor('focus', 4, true), 0);
assert.strictEqual(M.rateFor('focus', 4, false), 6);
assert.strictEqual(M.rateFor('grid', 2, false), 0);
assert.strictEqual(M.rateFor('grid', 4, false), 12);
assert.strictEqual(M.rateFor('focus', 1, true), 0);
console.log('ok  spectator frame rates');
console.log('all multiview tests passed');
