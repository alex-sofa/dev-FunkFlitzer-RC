// JPEG frame helpers of the Wi-Fi camera view.   node test/test-mjpeg.js
const assert = require('assert');
const { isJpeg, createLatestOnly } = require('../public/mjpeg.js');

assert.strictEqual(isJpeg(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]).buffer), true);
assert.strictEqual(isJpeg(Uint8Array.from([0x89, 0x50]).buffer), false, 'PNG is not a JPEG');
assert.strictEqual(isJpeg(Uint8Array.from([0xff]).buffer), false, 'too short');
assert.strictEqual(isJpeg(new ArrayBuffer(0)), false);
assert.strictEqual(isJpeg(null), false);

(async () => {
  // only the newest of the frames that arrive while one is being processed is kept
  const seen = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  const q = createLatestOnly(async (item) => { seen.push(item); if (item === 1) await gate; });
  q.push(1);                      // starts, blocked on the gate
  q.push(2); q.push(3); q.push(4); // 2 and 3 are replaced, 4 waits
  assert.strictEqual(q.dropped, 2);
  release();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepStrictEqual(seen, [1, 4], 'frames 2 and 3 were never processed');
  assert.strictEqual(q.processed, 2);

  // an idle queue processes at once, a failing item does not stop it
  const seen2 = [];
  const q2 = createLatestOnly(async (i) => { seen2.push(i); if (i === 'boom') throw new Error('x'); });
  q2.push('boom'); await new Promise((r) => setTimeout(r, 10));
  q2.push('next'); await new Promise((r) => setTimeout(r, 10));
  assert.deepStrictEqual(seen2, ['boom', 'next']);
  console.log('wifi camera frame helpers: ok');
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
