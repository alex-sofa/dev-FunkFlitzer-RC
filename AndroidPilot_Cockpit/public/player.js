// Player names: at most 5 characters, upper case, letters / digits / space / . _ - only (the relay applies the same rule).
// Slot 1 is the name entered in the lobby (single player and player 1 of a splitscreen); slots 2-4 are the other splitscreen players.
// Stored in the browser (localStorage), so it is remembered.
(function (root) {
  'use strict';

  const MAX = 5;
  const sanitize = (v) => Array.from(String(v == null ? '' : v).toUpperCase().replace(/[^\p{L}\p{N} ._-]/gu, '').trim()).slice(0, MAX).join('');

  /** While typing keep trailing spaces (they are trimmed when stored): same cleaning, no trim, same limit. */
  const clean = (v) => Array.from(String(v == null ? '' : v).toUpperCase().replace(/[^\p{L}\p{N} ._-]/gu, '')).slice(0, MAX).join('');

  const api = { MAX, sanitize, clean };
  if (typeof document === 'undefined') {
    if (typeof module !== 'undefined') module.exports = api;
    return;
  }

  const key = (slot) => 'cockpit.name.' + slot;
  function get(slot) {
    try { return sanitize(localStorage.getItem(key(slot || 1))); } catch { return ''; }
  }
  function set(slot, value) {
    try { localStorage.setItem(key(slot || 1), sanitize(value)); } catch { /* private mode: not remembered */ }
  }

  Object.assign(api, { get, set });
  root.PlayerName = api;
})(typeof window !== 'undefined' ? window : globalThis);
