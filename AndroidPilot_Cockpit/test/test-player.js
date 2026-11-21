// Player name cleaning (same rule as the relay).   node test-player.js
const assert = require('assert');
const { sanitize, clean, MAX } = require('../public/player.js');

assert.strictEqual(MAX, 5);
assert.strictEqual(sanitize('alex'), 'ALEX');
assert.strictEqual(sanitize('alexander'), 'ALEXA', 'cut to 5');
assert.strictEqual(sanitize('  ab  '), 'AB', 'trimmed');
assert.strictEqual(sanitize('a<b>c d'), 'ABC D', 'markup removed, inner space kept');
assert.strictEqual(sanitize('Jürgen'), 'JÜRGE', 'umlauts are letters');
assert.strictEqual(sanitize('\u{1F600}x'), 'X', 'emoji removed');
assert.strictEqual(sanitize('a.b_c-'), 'A.B_C', 'allowed punctuation, still 5 characters');
assert.strictEqual(sanitize(''), '');
assert.strictEqual(sanitize(null), '');
assert.strictEqual(sanitize(undefined), '');
assert.strictEqual(sanitize(12345678), '12345');
assert.strictEqual(clean('ab '), 'AB ', 'typing keeps the trailing space');
assert.strictEqual(clean('abcdefgh'), 'ABCDE');
console.log('player names: ok');
