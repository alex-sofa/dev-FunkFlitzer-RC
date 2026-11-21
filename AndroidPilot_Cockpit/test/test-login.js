// Cookie parsing and query building of the lobby login helper.   node test-login.js
const assert = require('assert');
const { parseCookie, query, LOBBY_COOKIE, PASSWORD_COOKIE } = require('../public/login.js');

assert.strictEqual(LOBBY_COOKIE, 'cockpit_lobby');
assert.strictEqual(PASSWORD_COOKIE, 'cockpit_password');
assert.strictEqual(parseCookie('cockpit_lobby=Default', LOBBY_COOKIE), 'Default');
assert.strictEqual(parseCookie('a=1; cockpit_lobby=Club; cockpit_password=s3; b=2', LOBBY_COOKIE), 'Club');
assert.strictEqual(parseCookie('a=1; cockpit_lobby=Club; cockpit_password=s3; b=2', PASSWORD_COOKIE), 's3');
assert.strictEqual(parseCookie('', LOBBY_COOKIE), '');
assert.strictEqual(parseCookie('x=1', LOBBY_COOKIE), '');
assert.strictEqual(parseCookie('xcockpit_lobby=nope; cockpit_lobby=yes', LOBBY_COOKIE), 'yes', 'whole name must match');
assert.strictEqual(parseCookie('cockpit_lobby=My%20Club', LOBBY_COOKIE), 'My Club', 'decoded');
assert.strictEqual(parseCookie('cockpit_lobby=%E0%A4%A', LOBBY_COOKIE), '', 'broken encoding gives empty, not an exception');

assert.strictEqual(query({}), '', 'nothing set: the relay uses its default lobby');
assert.strictEqual(query(null), '');
assert.strictEqual(query({ lobby: 'Default', password: '' }), '?lobby=Default', 'an empty password is not sent');
assert.strictEqual(query({ lobby: 'My Club', password: 'a&b' }), '?lobby=My+Club&password=a%26b', 'encoded');
assert.strictEqual(query({ lobby: '', password: 'x' }), '?password=x');
console.log('lobby login helper: ok');
