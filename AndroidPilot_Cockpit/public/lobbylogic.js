// Lobby rules (pure functions, also loaded by Node for tests).
// Input is the list from GET /api/rooms: [{room, sender, receiver}].
//   * a "car" is a room that has a sender (the phone) and whose name does not end in "-rear"
//   * a car is "free" while nobody is receiving from it
//   * "<car>-rear" is the rear-view camera of <car>
(function (root) {
  'use strict';

  const REAR_SUFFIX = '-rear';
  const natural = (a, b) => a.localeCompare(b, undefined, { numeric: true });

  const isRear = (name) => String(name).endsWith(REAR_SUFFIX);
  const rearOf = (car) => car + REAR_SUFFIX;

  /** Online cars, sorted car1, car2, ... car10. */
  function cars(rooms) {
    return rooms.filter((r) => r.sender && !isRear(r.room)).sort((a, b) => natural(a.room, b.room));
  }

  function freeCars(rooms) {
    return cars(rooms).filter((r) => !r.receiver);
  }

  /** The next free car (optionally skipping names already tried), or null. */
  function pickNextFree(rooms, skip) {
    const skipped = skip || [];
    return freeCars(rooms).find((r) => !skipped.includes(r.room)) || null;
  }

  /** Is there a rear camera for this car that nobody is watching yet? */
  function rearAvailable(rooms, car) {
    return rooms.some((r) => r.room === rearOf(car) && r.sender && !r.receiver);
  }

  /**
   * Rooms for an n-player splitscreen: the free cars first; if there are not enough, the remaining views get
   * the next unused default names (car1, car2, ...) and wait for a phone to appear there.
   * Rooms somebody is already receiving from are never used.
   */
  function splitAssignment(rooms, n) {
    const names = freeCars(rooms).map((r) => r.room).slice(0, n);
    const taken = new Set(rooms.filter((r) => r.receiver).map((r) => r.room));
    for (let i = 1; names.length < n && i <= 32; i++) {
      const name = 'car' + i;
      if (!names.includes(name) && !taken.has(name)) names.push(name);
    }
    return names.slice(0, n);
  }

  /** Grid for n views: columns, rows and which view (0-based) spans the full width. */
  function splitLayout(n) {
    if (n <= 2) return { cols: 2, rows: 1, wide: null };
    if (n === 3) return { cols: 2, rows: 2, wide: 2 };
    return { cols: 2, rows: 2, wide: null };
  }

  /** Short human text for a car card. */
  function describeCar(room) {
    return room.receiver ? 'in use' : 'free';
  }

  const api = { REAR_SUFFIX, isRear, rearOf, cars, freeCars, pickNextFree, rearAvailable, splitAssignment, splitLayout, describeCar };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.LobbyLogic = api;
})(typeof window !== 'undefined' ? window : globalThis);
