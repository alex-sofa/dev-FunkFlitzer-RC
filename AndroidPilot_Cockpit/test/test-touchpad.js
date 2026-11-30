// Virtual joystick maths: dead zone, clamping, diagonal gain, knob travel.   node test-touchpad.js
const assert = require('assert');
const T = require('../public/touchpad.js');

const near = (a, b, e = 1e-9) => Math.abs(a - b) < e;

// centre and dead zone: no output
assert.deepStrictEqual(T.stickVector(0, 0, 50), { x: 0, y: 0, len: 0 });
assert.deepStrictEqual(T.stickVector(3, -3, 50), { x: 0, y: 0, len: 0 }, 'inside the dead zone');
assert.deepStrictEqual(T.stickToCommand(T.stickVector(0, 0, 50)), { steer: 0, throttle: 0 });
console.log('ok  centre / dead zone');

// up is forward (screen y grows downwards), right is steering right
let c = T.stickToCommand(T.stickVector(0, -50, 50));
assert.strictEqual(c.steer, 0);
assert.strictEqual(c.throttle, 100, 'full deflection up = full throttle');
c = T.stickToCommand(T.stickVector(0, 50, 50));
assert.strictEqual(c.throttle, -100, 'down = reverse');
c = T.stickToCommand(T.stickVector(50, 0, 50));
assert.strictEqual(c.steer, 100, 'right = steer right');
c = T.stickToCommand(T.stickVector(-50, 0, 50));
assert.strictEqual(c.steer, -100, 'left = steer left');
console.log('ok  directions');

// the finger may go beyond the pad: the vector is clamped to the unit circle
const far = T.stickVector(400, 0, 50);
assert(near(far.len, 1) && near(far.x, 1) && near(far.y, 0));
console.log('ok  clamped beyond the pad');

// proportional in between: half way (after the dead zone) is about half
const half = T.stickVector(0, -30, 50);   // k = 0.6, rescaled (0.6 - 0.1) / 0.9
assert(near(half.y, (0.6 - 0.1) / 0.9));
const hc = T.stickToCommand(half);
assert(hc.throttle > 55 && hc.throttle < 80, `got ${hc.throttle}`);
console.log('ok  proportional');

// diagonal: both axes can reach full together thanks to the gain, never above 100
const d = T.stickToCommand(T.stickVector(50 * Math.SQRT1_2, -50 * Math.SQRT1_2, 50));
assert(d.steer >= 85 && d.throttle >= 85 && d.steer <= 100 && d.throttle <= 100, JSON.stringify(d));
const all = T.stickToCommand({ x: 1, y: 1 });
assert.deepStrictEqual(all, { steer: 100, throttle: 100 });
console.log('ok  diagonal');

// knob drawing: stays on the pad
const k = T.knobOffset(300, 400, 50);
assert(near(Math.hypot(k.x, k.y), 50));
assert.deepStrictEqual(T.knobOffset(10, -20, 50), { x: 10, y: -20 });
assert.deepStrictEqual(T.knobOffset(0, 0, 50), { x: 0, y: 0 });
console.log('ok  knob travel');
console.log('all touchpad tests passed');
