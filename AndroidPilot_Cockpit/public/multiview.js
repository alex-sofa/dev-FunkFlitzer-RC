// Split screen of every available camera of the lobby: the Wi-Fi camera cars (ESPPilot, as spectators) and the track cameras.
//   const mv = MultiView.create({ stage, auth, mine: 'car1', ownEls: [video, canvas], mode: 'grid' | 'focus' });
//   mv.setMode('focus');  mv.toggleMode();  mv.setFocus('car:car2');  mv.destroy();
// Layouts:  grid  = equally sized tiles (2 x 2 for up to four cameras);
//           focus = one large tile (80 % of the width) and the others as thumbnails in a column on the right (20 %, three slots high).
// The driver's own car (`mine`, shown with the elements the page already has) gets a red frame; every other car is received as a spectator
// (relay role "viewer": no control): a Wi-Fi camera's JPEG frames (thinned when the tile is small) or, for a WebRTC car with the relay's media forwarder, a video track.
// The car sends one stream whatever the number of viewers. The page decides what else is on top.
// The pure layout helpers are also loaded by Node for tests (module.exports).
(function (root) {
  'use strict';

  /** Tile rectangles in percent of the stage for `n` tiles. `focus` = index of the large tile in 'focus' mode. */
  function layoutRects(n, mode, focus) {
    if (n <= 0) return [];
    if (n === 1) return [{ x: 0, y: 0, w: 100, h: 100 }];
    if (mode === 'focus') {
      const big = focus >= 0 && focus < n ? focus : 0;
      const slots = Math.max(3, n - 1), h = 100 / slots;
      const rects = new Array(n);
      let slot = 0;
      for (let i = 0; i < n; i++) rects[i] = i === big ? { x: 0, y: 0, w: 80, h: 100 } : { x: 80, y: h * slot++, w: 20, h };
      return rects;
    }
    const cols = n <= 4 ? 2 : Math.ceil(Math.sqrt(n));
    const rows = Math.ceil(n / cols);
    const rects = [];
    for (let i = 0; i < n; i++) rects.push({ x: (i % cols) * 100 / cols, y: Math.floor(i / cols) * 100 / rows, w: 100 / cols, h: 100 / rows });
    return rects;
  }

  /** Frames per second to ask the relay for (0 = all): thumbnails and crowded grids do not need the full rate. */
  function rateFor(mode, n, isBig) {
    if (mode === 'focus') return isBig || n <= 1 ? 0 : 6;
    return n <= 2 ? 0 : 12;
  }

  /** Tile order: the own car first, then cars and track cameras by name. */
  function orderKeys(keys, ownKey) {
    return keys.slice().sort((a, b) => (a === ownKey ? -1 : b === ownKey ? 1 : a.localeCompare(b)));
  }

  const api = { layoutRects, rateFor, orderKeys };
  if (typeof document === 'undefined') {
    if (typeof module !== 'undefined') module.exports = api;
    return;
  }

  // ---- browser part ----------------------------------------------------------------------------------------------

  const STORE = 'cockpit.layout';
  const loadMode = () => { try { return localStorage.getItem(STORE) === 'focus' ? 'focus' : 'grid'; } catch { return 'grid'; } };
  const saveMode = (m) => { try { localStorage.setItem(STORE, m); } catch { /* private mode: not remembered */ } };

  function css() {
    if (document.getElementById('mv-css')) return;
    const st = document.createElement('style');
    st.id = 'mv-css';
    st.textContent = `
      .mv-stage { position: absolute; inset: 0; background: #1b1f25; overflow: hidden; }
      .mv-tile { position: absolute; box-sizing: border-box; padding: 2px; background: #1b1f25; transition: left .15s, top .15s, width .15s, height .15s; }
      .mv-tile > .mv-in { position: relative; width: 100%; height: 100%; background: #000; overflow: hidden; }
      .mv-tile .mv-in > video, .mv-tile .mv-in > canvas { display: block; width: 100%; height: 100%; max-width: none; max-height: none; object-fit: contain; background: #000; }
      .mv-tile .mv-in > [hidden] { display: none; }
      .mv-tile:not(.big) { cursor: pointer; }
      .mv-tile.own .mv-in::after { content: ""; position: absolute; inset: 0; border: 4px solid #e5252a; pointer-events: none; z-index: 2; }
      .mv-tag { position: absolute; left: 6px; bottom: 6px; z-index: 3; padding: 2px 8px; border-radius: 4px; background: rgba(0,0,0,.62); color: #d7dde5;
        font: 12px/1.4 ui-monospace, monospace; pointer-events: none; }
      .mv-tile.own .mv-tag { background: #e5252a; color: #fff; font-weight: 700; }
      .mv-wait { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; color: #77808d; font: 13px system-ui, sans-serif; pointer-events: none; }
      .mv-tile.live .mv-wait { display: none; }`;
    document.head.appendChild(st);
  }

  function create(opts) {
    css();
    const auth = opts.auth || {};
    const stage = opts.stage;
    stage.classList.add('mv-stage');
    const ownKey = opts.mine ? 'car:' + opts.mine : null;
    const tiles = new Map();            // key -> { key, el, tag, close(), setRate(fps), label() }
    let mode = opts.mode === 'focus' || opts.mode === 'grid' ? opts.mode : loadMode();
    let focusKey = ownKey;
    let timer = null, dead = false;

    function addTile(key, label, own) {
      const el = document.createElement('div');
      el.className = 'mv-tile' + (own ? ' own' : '');
      el.innerHTML = '<div class="mv-in"><div class="mv-wait">waiting for the picture &hellip;</div><div class="mv-tag"></div></div>';
      const inner = el.firstChild, tag = inner.querySelector('.mv-tag');
      tag.textContent = label;
      stage.appendChild(el);
      const t = { key, el, inner, tag, setRate() {}, close() {}, own: !!own };
      el.addEventListener('click', () => {
        if (el.classList.contains('big') && mode === 'focus') return;
        focusKey = key; mode = 'focus'; saveMode(mode); layout();
      });
      tiles.set(key, t);
      return t;
    }

    function removeTile(key) {
      const t = tiles.get(key);
      if (!t) return;
      try { t.close(); } catch { /* already closed */ }
      t.el.remove();
      tiles.delete(key);
      if (focusKey === key) focusKey = ownKey;
    }

    /** Can this browser play H.264 in WebRTC? Chrome and Safari always can; Firefox only with its OpenH264 plugin (the Pi's stream is H.264 and nothing else). */
    function canPlayH264() {
      try { return RTCRtpReceiver.getCapabilities('video').codecs.some((c) => /h264/i.test(c.mimeType)); } catch { return true; }
    }

    function addCar(room, player, webrtc) {
      const t = addTile('car:' + room, room + (player ? ' · ' + player : ''), false);
      // Two kinds of car: a Wi-Fi camera sends JPEG frames (canvas); a WebRTC car whose stream the relay copies (sfu) gives a video track (video element).
      const canvas = document.createElement('canvas');
      const video = document.createElement('video');
      video.muted = true; video.autoplay = true; video.playsInline = true; video.hidden = true;
      t.inner.insertBefore(video, t.inner.firstChild);
      t.inner.insertBefore(canvas, t.inner.firstChild);
      const mj = root.Mjpeg.createView(canvas);
      const wait = t.inner.querySelector('.mv-wait');
      const say = (text) => { if (!t.el.classList.contains('live')) wait.textContent = text; };
      if (webrtc && !canPlayH264()) say('This browser cannot play the H.264 video of this car (Firefox: the OpenH264 plugin is missing or disabled; use Chrome / Edge)');
      const link = root.CockpitLink.createLink(room, {
        onStatus(text) { if (webrtc && canPlayH264()) say('waiting for the picture … (' + text + ')'); },
        onTeardown() { mj.clear(); video.srcObject = null; video.hidden = true; canvas.hidden = false; t.el.classList.remove('live'); },
        onFrame(buf) { canvas.hidden = false; video.hidden = true; mj.push(buf); t.el.classList.add('live'); },
        onTrack(e) {
          if ((e.streams[0] && e.streams[0].id === 'rear') || e.track.id === 'rear0') return;   // a tile shows the main camera
          video.srcObject = e.streams[0] || new MediaStream([e.track]);
          video.hidden = false; canvas.hidden = true;
          video.play().catch(() => {});
          t.el.classList.add('live');
        },
        onError(reason) { if (reason === 'bad password' || reason === 'unknown lobby') root.CockpitLogin.prompt({ reason }); },
      }, { auth, viewer: true });
      t.setRate = (fps) => link.setRate(fps);
      t.close = () => link.close();
      t.label = (player) => { t.tag.textContent = room + (player ? ' · ' + player : ''); };
      return t;
    }

    function addTrack(name) {
      const t = addTile('track:' + name, 'track · ' + name, false);
      const canvas = document.createElement('canvas');
      t.inner.insertBefore(canvas, t.inner.firstChild);
      const view = root.TrackView.create(canvas, {
        auth, name,
        onState: (s) => t.el.classList.toggle('live', s === 'live'),
        onInfo() {},
      });
      t.close = () => view.close();
      return t;
    }

    function layout() {
      const keys = orderKeys([...tiles.keys()], ownKey);
      if (!tiles.has(focusKey)) focusKey = keys[0] || null;
      const rects = layoutRects(keys.length, mode, keys.indexOf(focusKey));
      keys.forEach((k, i) => {
        const t = tiles.get(k), r = rects[i];
        t.el.style.left = r.x + '%'; t.el.style.top = r.y + '%'; t.el.style.width = r.w + '%'; t.el.style.height = r.h + '%';
        const big = mode === 'focus' ? k === focusKey : keys.length === 1;
        t.el.classList.toggle('big', big);
        t.setRate(rateFor(mode, keys.length, big));
      });
      stage.dataset.layout = mode;
      if (opts.onLayout) opts.onLayout({ mode, count: keys.length });
    }

    async function poll() {
      if (dead) return;
      let cars = null, tracks = null;
      try {
        const r = await fetch('/api/rooms' + root.CockpitLogin.query(auth), { cache: 'no-store' });
        if (r.ok) cars = (await r.json()).rooms || [];
      } catch { /* relay not reachable: keep what is shown */ }
      try {
        const r = await fetch('/api/tracks' + root.CockpitLogin.query(auth), { cache: 'no-store' });
        if (r.ok) tracks = (await r.json()).tracks || [];
      } catch { /* keep */ }
      if (dead) return;
      let changed = false;
      if (cars) {
        const live = new Map(cars.filter((c) => c.sender && (c.kind === 'mjpeg' || c.sfu) && ('car:' + c.room) !== ownKey).map((c) => [c.room, c]));
        for (const [room, c] of live) {
          if (!tiles.has('car:' + room)) { addCar(room, c.player, !!c.sfu); changed = true; } else if (tiles.get('car:' + room).label) tiles.get('car:' + room).label(c.player);
        }
        for (const k of [...tiles.keys()]) if (k.startsWith('car:') && k !== ownKey && !live.has(k.slice(4))) { removeTile(k); changed = true; }
      }
      if (tracks && root.TrackView && root.TrackView.support().ok) {
        const names = new Set(tracks.map((t) => t.name));
        for (const n of names) if (!tiles.has('track:' + n)) { addTrack(n); changed = true; }
        for (const k of [...tiles.keys()]) if (k.startsWith('track:') && !names.has(k.slice(6))) { removeTile(k); changed = true; }
      }
      if (changed) layout();
    }

    // the page's own picture (the driver's car): its elements move into the first tile
    if (ownKey) {
      const own = addTile(ownKey, 'YOU · ' + opts.mine, true);
      for (const el of opts.ownEls || []) own.inner.insertBefore(el, own.inner.querySelector('.mv-wait'));
      own.setLive = (on) => own.el.classList.toggle('live', on);
    }
    layout();
    poll();
    timer = setInterval(poll, 3000);

    const keyHandler = (e) => {
      if (e.target && /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
      if (e.key === 'v' || e.key === 'V') api2.toggleMode();
    };
    addEventListener('keydown', keyHandler);

    const api2 = {
      mode: () => mode,
      setMode(m) { mode = m === 'focus' ? 'focus' : 'grid'; saveMode(mode); layout(); },
      toggleMode() { api2.setMode(mode === 'grid' ? 'focus' : 'grid'); },
      setFocus(key) { if (tiles.has(key)) { focusKey = key; layout(); } },
      setOwnLive(on) { const o = ownKey && tiles.get(ownKey); if (o) o.setLive(on); },
      tiles: () => [...tiles.keys()],
      destroy() { dead = true; clearInterval(timer); removeEventListener('keydown', keyHandler); for (const k of [...tiles.keys()]) removeTile(k); },
    };
    return api2;
  }

  api.create = create;
  root.MultiView = api;
})(typeof window !== 'undefined' ? window : globalThis);
