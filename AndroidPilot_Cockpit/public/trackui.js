// Track camera widget for the lobby page and the cockpit: a "TRACK CAM" button that appears while the player's lobby has a track camera,
// and a small window with a drop-down of the cameras and the live picture (see trackview.js).
//   TrackUI.mount({ auth, side: 'left' | 'right', top: 86 })      auth = { lobby, password } from CockpitLogin.current()
// The list of cameras is polled every few seconds (GET /api/tracks); the picture is only received while the window is open.
(function (root) {
  'use strict';
  if (typeof document === 'undefined') return;

  const KEY = 'cockpit.track';
  const store = {
    get() { try { return localStorage.getItem(KEY) || ''; } catch { return ''; } },
    set(v) { try { localStorage.setItem(KEY, v); } catch { /* private mode: not remembered */ } },
  };

  function css(side, top) {
    const id = 'trackui-css';
    if (document.getElementById(id)) return;
    const st = document.createElement('style');
    st.id = id;
    st.textContent = `
      .tk { position: absolute; ${side}: 8px; top: ${top}px; z-index: 6; font: 12px/1.3 Bahnschrift, "Segoe UI", system-ui, sans-serif; letter-spacing: .08em; text-transform: uppercase; color: #e8edf5; }
      .tk[hidden], .tk [hidden] { display: none !important; }
      .tk button { font: inherit; letter-spacing: inherit; text-transform: inherit; color: inherit; cursor: pointer; }
      .tk .pill { padding: 6px 14px; border: 1px solid rgba(255,255,255,.18); background: rgba(8,11,15,.9); font-weight: 800; }
      .tk .pill b { color: #ffa800; }
      .tk .win { margin-top: 6px; width: min(340px, 44vw); background: rgba(8,11,15,.94); border: 1px solid rgba(255,255,255,.18); }
      .tk .bar { display: flex; gap: 6px; align-items: center; padding: 5px 6px; }
      .tk select { flex: 1; min-width: 0; padding: 3px 4px; font: inherit; color: inherit; background: #06080b; border: 1px solid #4a525d; text-transform: none; letter-spacing: 0; }
      .tk .x { padding: 2px 9px; border: 0; background: transparent; font-size: 16px; }
      .tk canvas { display: block; width: 100%; aspect-ratio: 16 / 9; background: #000; object-fit: contain; }
      .tk .msg { padding: 4px 8px 6px; color: #9aa4b2; min-height: 1.5em; text-transform: none; letter-spacing: 0; }`;
    document.head.appendChild(st);
  }

  function mount(opts) {
    const auth = opts.auth || {};
    css(opts.side === 'left' ? 'left' : 'right', opts.top || 80);
    const box = document.createElement('div');
    box.className = 'tk';
    box.hidden = true;
    box.innerHTML = '<button type="button" class="pill">TRACK CAM <b></b></button>' +
      '<div class="win" hidden><div class="bar"><select aria-label="Track camera"></select>' +
      '<button type="button" class="x" aria-label="Close">&times;</button></div>' +
      '<canvas></canvas><div class="msg"></div></div>';
    document.body.appendChild(box);
    const pill = box.querySelector('.pill'), count = pill.querySelector('b'), win = box.querySelector('.win');
    const sel = box.querySelector('select'), canvas = box.querySelector('canvas'), msg = box.querySelector('.msg');
    let tracks = [], view = null, current = '';
    let hadTracks = false, dismissed = false;   // the window opens by itself when a camera appears, unless the player closed it (until no camera is left)

    function stop() { if (view) { view.close(); view = null; } }
    function start(name) {
      stop();
      current = name;
      if (!name) return;
      store.set(name);
      msg.textContent = 'connecting ...';
      view = root.TrackView.create(canvas, {
        auth, name,
        onState: (s, t) => {
          if (s === 'live') msg.textContent = '';
          else if (s === 'ended') { msg.textContent = t || 'The track camera left.'; }
          else msg.textContent = t || { connecting: 'connecting ...', waiting: 'waiting for the picture ...' }[s] || s;
        },
        onInfo: () => {},
      });
    }

    function fillList() {
      const keep = sel.value || current || store.get();
      sel.innerHTML = '';
      for (const t of tracks) {
        const o = document.createElement('option');
        o.value = t.name;
        o.textContent = t.name + (t.viewers ? `  (${t.viewers} watching)` : '');
        sel.appendChild(o);
      }
      sel.value = tracks.some((t) => t.name === keep) ? keep : (tracks[0] ? tracks[0].name : '');
    }

    async function poll() {
      try {
        const r = await fetch('/api/tracks' + root.CockpitLogin.query(auth), { cache: 'no-store' });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        tracks = (await r.json()).tracks || [];
      } catch { tracks = []; }
      box.hidden = tracks.length === 0;
      count.textContent = tracks.length > 1 ? `(${tracks.length})` : '';
      if (tracks.length) fillList();
      if (!tracks.length && view) { stop(); msg.textContent = ''; win.hidden = true; }
      if (!tracks.length) dismissed = false;
      else if (!hadTracks && !dismissed && win.hidden) openWin();   // a track camera just appeared: show it
      hadTracks = tracks.length > 0;
      if (!win.hidden && sel.value && sel.value !== current && !view) start(sel.value);   // the camera we watched came back or another one is the first
    }

    function openWin() {
      win.hidden = false;
      const sup = root.TrackView.support();
      if (!sup.ok) { msg.textContent = sup.reason; return; }
      start(sel.value);
    }
    pill.onclick = () => {
      if (win.hidden) { dismissed = false; openWin(); }
      else { win.hidden = true; dismissed = true; stop(); }
    };
    box.querySelector('.x').onclick = () => { win.hidden = true; dismissed = true; stop(); };
    sel.onchange = () => start(sel.value);
    poll();
    const timer = setInterval(poll, 4000);
    return { unmount() { clearInterval(timer); stop(); box.remove(); } };
  }

  root.TrackUI = { mount };
})(typeof window !== 'undefined' ? window : globalThis);
