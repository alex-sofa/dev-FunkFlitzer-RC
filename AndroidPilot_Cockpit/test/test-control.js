// Checks the browser-side control frame codec against the shared reference vectors (Shared/protocol/vectors.txt, also used by the phone test).
//   node test-control.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { encodeFrame, crc8 } = require('../public/control.js');

const hex = (u8) => Array.from(u8, (b) => b.toString(16).padStart(2, '0')).join(' ');
const file = path.join(__dirname, '..', '..', 'Shared', 'protocol', 'vectors.txt');
const vectors = fs.readFileSync(file, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
  .map((l) => { const [args, bytes] = l.split(':'); return [args.trim().split(/\s+/).map(Number), bytes.trim()]; });
assert.ok(vectors.length >= 5, 'vectors.txt not found or empty: ' + file);
for (const [args, expected] of vectors) {
  assert.strictEqual(hex(encodeFrame(...args)), expected, `frame ${args}`);
}
assert.strictEqual(hex(encodeFrame(0, 500, -500, 0)).slice(6, 11), '64 9c', 'clamped to +-100');
assert.strictEqual(crc8(Uint8Array.from([0xA5, 0, 0, 0, 0]), 5), 0x1e);
console.log(`control codec: all ${vectors.length} shared vectors match`);
