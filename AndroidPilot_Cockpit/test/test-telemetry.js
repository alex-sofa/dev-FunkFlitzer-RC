// Checks the pure helpers of the cockpit telemetry panel.   node test-telemetry.js
const assert = require('assert');
const { formatCoord, barGeometry, describeGps } = require('../public/telemetry.js');

assert.strictEqual(formatCoord(48.137154, 'N', 'S'), '48.13715°N');
assert.strictEqual(formatCoord(-11.57612, 'E', 'W'), '11.57612°W');
assert.strictEqual(formatCoord(0, 'N', 'S'), '0.00000°N');

assert.deepStrictEqual(barGeometry(0), { left: 50, width: 0 });
assert.deepStrictEqual(barGeometry(1), { left: 50, width: 25 });      // +1 g = half of full scale (2 g)
assert.deepStrictEqual(barGeometry(-2), { left: 0, width: 50 });
assert.deepStrictEqual(barGeometry(5), { left: 50, width: 50 });      // clipped at full scale
assert.deepStrictEqual(barGeometry(-5), { left: 0, width: 50 });

assert.ok(describeGps(null, 0).includes('waiting'));
const text = describeGps({ lat: 48.1, lon: 11.5, acc: 5, spd: 10, brg: 90, alt: 520, prov: 'gps' }, 0.4);
assert.ok(text.includes('48.10000°N') && text.includes('11.50000°E'), text);
assert.ok(text.includes('36.0 km/h') && text.includes('±5 m') && text.includes('live'), text);
assert.ok(describeGps({ lat: 1, lon: 2 }, 12).includes('12 s old'));
console.log('telemetry helpers: ok');
