// Lobby rules.   node test-lobby.js
const assert = require('assert');
const L = require('../public/lobbylogic.js');

const rooms = [
  { room: 'car10', sender: true, receiver: false },
  { room: 'car2', sender: true, receiver: true },   // in use
  { room: 'car1', sender: true, receiver: false },
  { room: 'car1-rear', sender: true, receiver: false },
  { room: 'car2-rear', sender: true, receiver: true },
  { room: 'car3', sender: false, receiver: true },  // someone waiting for a car that is offline
];

assert.deepStrictEqual(L.cars(rooms).map((r) => r.room), ['car1', 'car2', 'car10'], 'natural order, no rear, no offline');
assert.deepStrictEqual(L.freeCars(rooms).map((r) => r.room), ['car1', 'car10']);
assert.strictEqual(L.pickNextFree(rooms).room, 'car1');
assert.strictEqual(L.pickNextFree(rooms, ['car1']).room, 'car10');
assert.strictEqual(L.pickNextFree(rooms, ['car1', 'car10']), null);
assert.strictEqual(L.pickNextFree([]), null);

assert.strictEqual(L.rearAvailable(rooms, 'car1'), true);
assert.strictEqual(L.rearAvailable(rooms, 'car2'), false, 'rear already watched');
assert.strictEqual(L.rearAvailable(rooms, 'car10'), false, 'no rear camera');

// splitscreen: free cars first, then unused default names; busy rooms (car2, car3) are skipped
assert.deepStrictEqual(L.splitAssignment(rooms, 2), ['car1', 'car10']);
assert.deepStrictEqual(L.splitAssignment(rooms, 4), ['car1', 'car10', 'car4', 'car5']);
assert.deepStrictEqual(L.splitAssignment([], 3), ['car1', 'car2', 'car3']);
assert.deepStrictEqual(L.splitAssignment([{ room: 'car1', sender: true, receiver: false }], 2), ['car1', 'car2']);

assert.deepStrictEqual(L.splitLayout(2), { cols: 2, rows: 1, wide: null });
assert.deepStrictEqual(L.splitLayout(3), { cols: 2, rows: 2, wide: 2 });
assert.deepStrictEqual(L.splitLayout(4), { cols: 2, rows: 2, wide: null });

assert.strictEqual(L.describeCar({ receiver: true }), 'in use');
assert.strictEqual(L.describeCar({ receiver: false }), 'free');
assert(L.isRear('car1-rear') && !L.isRear('car1') && L.rearOf('car7') === 'car7-rear');
console.log('lobby logic: ok');
