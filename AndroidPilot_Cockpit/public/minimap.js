// Minimap of all cars with a GPS fix, drawn over real map tiles (bottom left of cockpit and splitscreen).
//   * positions come from GET /api/rooms: each phone with the "Sensors" switch on reports its fix to the relay
//   * tiles: OpenStreetMap standard tiles, darkened by a CSS filter; needs internet in the browser, markers still show without
//   * the view zooms to fit all cars; key M hides / shows the map
// Pure map math is also loaded by Node for tests (module.exports).
(function (root) {
  'use strict';

  const TILE = 256;
  const MAX_LAT = 85.0511;

  /** Web-Mercator world pixel of a coordinate at zoom z. */
  function project(lat, lon, z) {
    const s = TILE * Math.pow(2, z);
    const la = Math.max(-MAX_LAT, Math.min(MAX_LAT, lat));
    const sin = Math.sin(la * Math.PI / 180);
    return { x: (lon + 180) / 360 * s, y: (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * s };
  }

  /** Pixel bounding box of the points at zoom z. */
  function bounds(points, z) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const p of points) {
      const q = project(p.lat, p.lon, z);
      minX = Math.min(minX, q.x); maxX = Math.max(maxX, q.x);
      minY = Math.min(minY, q.y); maxY = Math.max(maxY, q.y);
    }
    return { minX, minY, maxX, maxY };
  }

  /** Largest zoom (<= maxZ) at which all points fit into w x h with `pad` pixels of margin. One point: maxZ. */
  function fitZoom(points, w, h, pad, maxZ, minZ) {
    for (let z = maxZ; z > minZ; z--) {
      const b = bounds(points, z);
      if (b.maxX - b.minX <= w - 2 * pad && b.maxY - b.minY <= h - 2 * pad) return z;
    }
    return minZ;
  }

  /** Tiles needed to cover a w x h view centred on world pixel (cx, cy) at zoom z, with their on-screen offsets. */
  function tileRange(cx, cy, z, w, h) {
    const n = Math.pow(2, z);
    const left = cx - w / 2, top = cy - h / 2;
    const out = [];
    for (let ty = Math.floor(top / TILE); ty <= Math.floor((top + h) / TILE); ty++) {
      if (ty < 0 || ty >= n) continue;
      for (let tx = Math.floor(left / TILE); tx <= Math.floor((left + w) / TILE); tx++) {
        out.push({ x: ((tx % n) + n) % n, y: ty, z, left: tx * TILE - left, top: ty * TILE - top });
      }
    }
    return out;
  }

  const REAR = '-rear';
  const STALE_S = 300;                      // a fix older than this is not drawn
  const nat = (a, b) => a.localeCompare(b, undefined, { numeric: true });

  /**
   * Legend rows for the cars online (rooms with a sender, not rear cameras): own cars first, then by name.
   * kind: 'mine' | 'used' | 'free'; label: player name (own and taken cars) or the state; fix: has a usable GPS fix; kmh: speed or null.
   */
  function legendRows(rooms, mine) {
    const own = new Set(mine || []);
    return rooms
      .filter((r) => r.sender && !String(r.room).endsWith(REAR))
      .map((r) => {
        const kind = own.has(r.room) ? 'mine' : r.receiver ? 'used' : 'free';
        const fix = !!(r.pos && r.pos.age <= STALE_S);
        const kmh = fix && r.pos.spd !== undefined && r.pos.spd * 3.6 >= 1 ? Math.round(r.pos.spd * 3.6) : null;
        const label = kind === 'free' ? 'free' : (r.player || (kind === 'mine' ? 'you' : 'in use'));
        return { room: r.room, kind, label, fix, kmh };
      })
      .sort((a, b) => (a.kind === 'mine' ? 0 : 1) - (b.kind === 'mine' ? 0 : 1) || nat(a.room, b.room));
  }

  const api = { TILE, project, bounds, fitZoom, tileRange, legendRows };
  if (typeof document === 'undefined') {
    if (typeof module !== 'undefined') module.exports = api;
    return;
  }

  // ---- browser part ----------------------------------------------------------------------------

  // Standard OpenStreetMap tiles, fetched and cached by the relay (Relay/tiles.js): straight from the browser OpenStreetMap blocks the request
  // ("app is not following the tile usage policy") when the browser sends no Referer, which strict privacy settings do.
  // They are light, so the tile layer is darkened with a CSS filter to fit the night look.
  const TILE_URL = (t) => `/tiles/${t.z}/${t.x}/${t.y}.png`;
  const OFF_KEY = 'cockpit.minimap.off';
  const isRear = (name) => String(name).endsWith('-rear');
  const pretty = (name) => String(name).replace(/(\d+)$/, ' $1');
  const num = (name) => { const m = /(\d+)$/.exec(name); return m ? m[1] : '?'; };

  const CSS = `
  .mm { position: absolute; left: 8px; bottom: 8px; width: 250px; height: 190px; overflow: hidden; z-index: 6; background: #0b0e12;
    border: 1px solid rgba(255,255,255,.22); border-left: 4px solid #ffa800; font: 11px/1.3 Bahnschrift, "Segoe UI", system-ui, sans-serif; text-transform: uppercase; letter-spacing: .06em; color: #e8edf5; }
  .mm.hidden { display: none; }
  .mm .tiles, .mm .marks { position: absolute; inset: 0; }
  .mm .tiles { filter: invert(1) hue-rotate(180deg) grayscale(.75) brightness(.8) contrast(1.15); }
  .mm .none[hidden] { display: none; }
  .mm .tiles img { position: absolute; width: 256px; height: 256px; max-width: none; user-select: none; -webkit-user-drag: none; }
  .mm .mk { position: absolute; width: 22px; height: 22px; margin: -11px 0 0 -11px; border-radius: 50%; display: grid; place-items: center;
    font: 900 12px/1 inherit; font-style: italic; background: rgba(5,8,12,.9); border: 2px solid var(--c, #4cff9a); box-shadow: 0 0 10px var(--c, #4cff9a); color: #fff; }
  .mm .mk.used { --c: #ff5a5a; } .mm .mk.free { --c: #4cff9a; }
  .mm .mk.mine { --c: #ffa800; width: 28px; height: 28px; margin: -14px 0 0 -14px; border-width: 3px; z-index: 2; }
  .mm .cap { position: absolute; left: 0; top: 0; padding: 3px 8px; background: rgba(5,8,12,.82); font-weight: 800; font-size: 10px; }
  .mm .attr { position: absolute; right: 0; bottom: 0; padding: 1px 5px; background: rgba(5,8,12,.7); font-size: 8px; color: #9aa4b2; text-transform: none; letter-spacing: 0; }
  .mm .none { position: absolute; inset: 0; display: grid; place-items: center; color: #6f7783; font-size: 12px; text-align: center; padding: 0 20px; }
  .mm::before { content: ""; position: absolute; inset: 0; z-index: 0; background: linear-gradient(rgba(255,255,255,.05) 1px, transparent 1px) 0 0 / 100% 24px, linear-gradient(90deg, rgba(255,255,255,.05) 1px, transparent 1px) 0 0 / 24px 100%; }
  .mm .tiles, .mm .marks, .mm .cap, .mm .attr, .mm .none { z-index: 1; }
  .mm .marks { z-index: 3; }

  .mmleg { position: absolute; left: 266px; bottom: 8px; min-width: 130px; max-width: 220px; max-height: 190px; overflow: hidden; z-index: 6; padding: 6px 10px 5px;
    background: rgba(5,8,12,.84); border: 1px solid rgba(255,255,255,.22); border-left: 4px solid #ffa800;
    font: 11px/1.3 Bahnschrift, "Segoe UI", system-ui, sans-serif; text-transform: uppercase; letter-spacing: .06em; color: #e8edf5; }
  .mmleg.hidden, .mmleg[hidden] { display: none; }
  .mmleg h4 { margin: 0 0 4px; font-size: 9px; font-weight: 800; letter-spacing: .3em; color: #9aa4b2; }
  .mmleg .row { display: flex; align-items: center; gap: 8px; margin: 4px 0; white-space: nowrap; }
  .mmleg .sw { flex: none; width: 20px; height: 20px; border-radius: 50%; display: grid; place-items: center; font: 900 11px/1 inherit; font-style: italic;
    background: rgba(5,8,12,.9); border: 2px solid var(--c, #4cff9a); box-shadow: 0 0 8px var(--c, #4cff9a); }
  .mmleg .row.mine { --c: #ffa800; } .mmleg .row.used { --c: #ff5a5a; } .mmleg .row.free { --c: #4cff9a; }
  .mmleg .row.nofix .sw { border-style: dashed; box-shadow: none; opacity: .75; }
  .mmleg .who { font-weight: 800; font-size: 12px; }
  .mmleg .sub { display: block; font-size: 9px; font-weight: 600; color: #9aa4b2; letter-spacing: .08em; }`;

  /**
   * opts: { el, auth, mine: () => [room names the player drives], interval }
   * Returns { toggle, refresh }.
   */
  function createMinimap(opts) {
    const el = opts.el;
    const style = document.createElement('style');
    style.textContent = CSS;
    document.head.appendChild(style);
    el.classList.add('mm');
    el.innerHTML = '<div class="tiles"></div><div class="marks"></div><div class="cap"></div><div class="attr">&copy; OpenStreetMap contributors</div><div class="none" hidden></div>';
    const tilesEl = el.querySelector('.tiles'), marksEl = el.querySelector('.marks'), capEl = el.querySelector('.cap'), noneEl = el.querySelector('.none');
    const imgs = new Map();            // tile key -> <img>, kept between updates so tiles do not flicker
    let rooms = [];

    // legend next to the map: who drives which car
    const leg = document.createElement('div');
    leg.className = 'mmleg';
    leg.hidden = true;
    el.parentNode.insertBefore(leg, el.nextSibling);

    function drawLegend(mine) {
      const rows = legendRows(rooms, [...mine]);
      leg.hidden = rows.length === 0;
      leg.textContent = '';
      const h = document.createElement('h4'); h.textContent = 'Cars'; leg.appendChild(h);
      for (const r of rows) {
        const row = document.createElement('div');
        row.className = `row ${r.kind}${r.fix ? '' : ' nofix'}`;
        const sw = document.createElement('span'); sw.className = 'sw'; sw.textContent = num(r.room);
        const txt = document.createElement('span');
        const who = document.createElement('span'); who.className = 'who'; who.textContent = r.label;
        const sub = document.createElement('span'); sub.className = 'sub';
        sub.textContent = pretty(r.room) + (r.kmh !== null ? ` · ${r.kmh} km/h` : r.fix ? '' : ' · no fix');
        txt.append(who, sub);
        row.append(sw, txt);
        leg.appendChild(row);
      }
    }

    function setHidden(h) {
      el.classList.toggle('hidden', h);
      leg.classList.toggle('hidden', h);
      document.body.classList.toggle('mapoff', h);
      try { localStorage.setItem(OFF_KEY, h ? '1' : '0'); } catch {}
    }
    function toggle() { setHidden(!el.classList.contains('hidden')); }
    let initiallyOff = false;
    try { initiallyOff = localStorage.getItem(OFF_KEY) === '1'; } catch {}
    setHidden(initiallyOff);
    addEventListener('keydown', (e) => { if (e.key === 'm' || e.key === 'M') toggle(); });

    function draw() {
      const w = el.clientWidth || 250, h = el.clientHeight || 190;
      const mine = new Set((opts.mine && opts.mine()) || []);
      const cars = rooms.filter((r) => r.sender && !isRear(r.room));
      const located = cars.filter((r) => r.pos && r.pos.age <= STALE_S);
      const noFix = cars.filter((r) => !located.includes(r)).map((r) => pretty(r.room));
      drawLegend(mine);

      capEl.textContent = located.length
        ? `${located.length} car${located.length === 1 ? '' : 's'} with GPS${noFix.length ? ' · no fix: ' + noFix.join(', ') : ''}`
        : (cars.length ? 'waiting for GPS' : 'no car online');
      noneEl.hidden = located.length > 0;
      noneEl.textContent = cars.length ? 'No GPS fix yet. Switch "Sensors" on in the app and go outside.' : 'No car online';
      marksEl.textContent = '';
      if (!located.length) { tilesEl.textContent = ''; imgs.clear(); return; }

      const pts = located.map((r) => ({ lat: r.pos.lat, lon: r.pos.lon }));
      const z = located.length === 1 ? 16 : fitZoom(pts, w, h, 34, 17, 3);
      const b = bounds(pts, z);
      const cx = (b.minX + b.maxX) / 2, cy = (b.minY + b.maxY) / 2;
      const left = cx - w / 2, top = cy - h / 2;

      // tiles
      const want = new Map(tileRange(cx, cy, z, w, h).map((t) => [`${t.z}/${t.x}/${t.y}`, t]));
      for (const [key, img] of imgs) if (!want.has(key)) { img.remove(); imgs.delete(key); }
      for (const [key, t] of want) {
        let img = imgs.get(key);
        if (!img) {
          img = document.createElement('img');
          img.alt = ''; img.draggable = false; img.src = TILE_URL(t);
          img.onerror = () => { img.style.display = 'none'; };   // offline: grid and markers stay
          tilesEl.appendChild(img); imgs.set(key, img);
        }
        img.style.left = Math.round(t.left) + 'px';
        img.style.top = Math.round(t.top) + 'px';
      }

      // markers (own cars on top)
      located.sort((a, b2) => (mine.has(a.room) ? 1 : 0) - (mine.has(b2.room) ? 1 : 0)).forEach((r) => {
        const p = project(r.pos.lat, r.pos.lon, z);
        const m = document.createElement('div');
        m.className = 'mk ' + (mine.has(r.room) ? 'mine' : r.receiver ? 'used' : 'free');
        m.style.left = (p.x - left) + 'px';
        m.style.top = (p.y - top) + 'px';
        m.textContent = num(r.room);
        const bits = [pretty(r.room), mine.has(r.room) ? 'you' : r.receiver ? 'in use' : 'free'];
        if (r.pos.acc !== undefined) bits.push('±' + r.pos.acc + ' m');
        if (r.pos.spd !== undefined) bits.push((r.pos.spd * 3.6).toFixed(0) + ' km/h');
        m.title = bits.join(' · ');
        marksEl.appendChild(m);
      });
    }

    async function refresh() {
      try {
        const q = CockpitLogin.query(opts.auth);
        const r = await fetch('/api/rooms' + q, { cache: 'no-store' });
        if (r.ok) rooms = (await r.json()).rooms || [];
      } catch { /* keep the last picture */ }
      draw();
    }
    refresh();
    setInterval(refresh, opts.interval || 2000);
    return { toggle, refresh };
  }

  api.createMinimap = createMinimap;
  root.Minimap = api;
})(typeof window !== 'undefined' ? window : globalThis);
