// Start fanfare of the game modes: plays media/start.mp3 once when cockpit or splitscreen opens, then stays silent.
// Browsers may refuse sound before the page was used; then it plays once with the first click, touch or key press.
(function (root) {
  'use strict';
  const SRC = 'media/start.mp3';
  const VOLUME_KEY = 'cockpit.lobby.volume';   // the lobby's volume setting
  let started = false;
  let last = null;   // the Audio element, so tests can look at it

  function volume() {
    try { const v = parseFloat(localStorage.getItem(VOLUME_KEY)); if (v >= 0 && v <= 1) return Math.max(v, 0.3); } catch {}
    return 0.8;
  }

  function play() {
    if (started) return;
    const audio = new Audio(SRC);
    last = audio;
    audio.preload = 'auto';
    audio.loop = false;
    audio.volume = volume();
    const events = ['pointerdown', 'keydown', 'touchstart'];
    let gaveUp = false;

    const stopWaiting = () => events.forEach((e) => removeEventListener(e, retry, true));
    function attempt() {
      if (started || gaveUp) return;
      const p = audio.play();
      if (p && p.then) p.then(() => { started = true; stopWaiting(); }).catch(() => { /* blocked: wait for a gesture */ });
    }
    function retry() { attempt(); }

    audio.addEventListener('error', () => { gaveUp = true; stopWaiting(); });   // file missing: stay quiet
    events.forEach((e) => addEventListener(e, retry, true));
    attempt();
  }

  root.StartSound = { play, audio: () => last };
})(typeof window !== 'undefined' ? window : globalThis);
