// Cookie parsing of the token helper.   node test-token.js
const assert = require('assert');
const { parseCookie, NAME } = require('../public/token.js');

assert.strictEqual(NAME, 'cockpit_token');
assert.strictEqual(parseCookie('cockpit_token=abc123', NAME), 'abc123');
assert.strictEqual(parseCookie('a=1; cockpit_token=abc123; b=2', NAME), 'abc123');
assert.strictEqual(parseCookie('a=1; b=2', NAME), '');
assert.strictEqual(parseCookie('', NAME), '');
assert.strictEqual(parseCookie(undefined, NAME), '');
assert.strictEqual(parseCookie('xcockpit_token=nope; cockpit_token=yes', NAME), 'yes', 'whole name must match');
assert.strictEqual(parseCookie('cockpit_token=a%20b%3Dc', NAME), 'a b=c', 'decoded');
assert.strictEqual(parseCookie('cockpit_token=%E0%A4%A', NAME), '', 'broken encoding gives empty, not an exception');
console.log('token cookie parsing: ok');
