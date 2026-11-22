// Frame header, Annex B splitting and AVC configuration of the track camera viewer.   node test-trackview.js
const assert = require('assert');
const T = require('../public/trackview.js');

const u8 = (...a) => Uint8Array.from(a);

// header: key flag, 8 byte big endian time, then the data
const msg = u8(1, 0, 0, 0, 0, 0, 0x01, 0x86, 0xa0, 9, 8, 7);   // 100000 us
const h = T.parseHeader(msg);
assert.strictEqual(h.key, true);
assert.strictEqual(h.timestampUs, 100000);
assert.deepStrictEqual(Array.from(h.data), [9, 8, 7]);
assert.strictEqual(T.parseHeader(u8(0, 0, 0)), null, 'too short');
assert.strictEqual(T.parseHeader(u8(0, 0, 0, 0, 0, 0, 0, 0, 1)), null, 'a header without data is not a frame');
assert.strictEqual(T.parseHeader(u8(0, 0, 0, 0, 0, 0, 0, 0, 5, 99)).key, false, 'a delta frame');
console.log('frame header: ok');

// Annex B: three and four byte start codes, trailing zeros, one NAL without a start code in front is not a NAL
const au = u8(0, 0, 0, 1, 0x67, 0x42, 0xc0, 0x1f, 0xaa, 0, 0, 0, 1, 0x68, 0xce, 0x3c, 0, 0, 1, 0x65, 1, 2, 3);
const nals = T.splitNals(au);
assert.strictEqual(nals.length, 3);
assert.deepStrictEqual(Array.from(nals[0]), [0x67, 0x42, 0xc0, 0x1f, 0xaa]);
assert.deepStrictEqual(Array.from(nals[1]), [0x68, 0xce, 0x3c]);
assert.deepStrictEqual(Array.from(nals[2]), [0x65, 1, 2, 3]);
assert.deepStrictEqual(T.splitNals(u8(1, 2, 3)), [], 'no start code, no NAL');
assert.deepStrictEqual(T.splitNals(u8()), []);
assert.deepStrictEqual([T.nalType(nals[0]), T.nalType(nals[1]), T.nalType(nals[2])], [7, 8, 5]);
console.log('Annex B splitting: ok');

// codec string and avcC from the SPS / PPS
assert.strictEqual(T.codecFromSps(nals[0]), 'avc1.42c01f');
const avcc = T.buildAvcC(nals[0], nals[1]);
assert.deepStrictEqual(Array.from(avcc), [1, 0x42, 0xc0, 0x1f, 0xff, 0xe1, 0, 5, 0x67, 0x42, 0xc0, 0x1f, 0xaa, 1, 0, 3, 0x68, 0xce, 0x3c]);
console.log('codec string and avcC: ok');

// Annex B -> length prefixed, SPS / PPS / delimiter dropped
const avc = T.toAvcc([...nals, u8(0x09, 0xf0)]);
assert.deepStrictEqual(Array.from(avc), [0, 0, 0, 4, 0x65, 1, 2, 3]);
console.log('length-prefixed conversion: ok');
console.log('track view helpers: ok');
