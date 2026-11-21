// Cockpit telemetry panel: accelerometer bars + GPS coordinates from the data channel "telemetry".
// Messages (JSON text, from the phone app):
//   {"a":[lateral,vertical,longitudinal]}   m/s^2 incl. gravity, + = right / up / forward
//   {"g":{"lat","lon","alt","acc","spd","brg","prov"}}
(function (root) {
  'use strict';

  const G = 9.80665;
  const FULL_SCALE_G = 2;          // bar is full at +-2 g
  const BAR_SMOOTH = 0.35;         // per animation frame, towards the latest value

  // Pure helpers (also used by the Node test).
  function formatCoord(value, pos, neg) {
    const hemi = value >= 0 ? pos : neg;
    return `${Math.abs(value).toFixed(5)}°${hemi}`;
  }
  function barGeometry(g) {         // g in units of g -> {left%, width%} of a centre-zero bar
    const f = Math.max(-1, Math.min(1, g / FULL_SCALE_G));
    const width = Math.abs(f) * 50;
    return { left: f >= 0 ? 50 : 50 - width, width };
  }
  function describeGps(m, ageS) {
    if (!m) return 'GPS  waiting for fix…';
    const parts = [`${formatCoord(m.lat, 'N', 'S')}  ${formatCoord(m.lon, 'E', 'W')}`];
    const extra = [];
    if (m.acc !== undefined) extra.push(`±${m.acc} m`);
    if (m.spd !== undefined) extra.push(`${(m.spd * 3.6).toFixed(1)} km/h`);
    if (m.brg !== undefined) extra.push(`${m.brg}°`);
    if (m.alt !== undefined) extra.push(`${m.alt} m alt`);
    if (m.prov) extra.push(m.prov);
    extra.push(ageS > 3 ? `${Math.round(ageS)} s old` : 'live');
    return `GPS  ${parts[0]}\n     ${extra.join('  ')}`;
  }

  const api = { formatCoord, barGeometry, describeGps, FULL_SCALE_G };
  if (typeof document === 'undefined') {
    if (typeof module !== 'undefined') module.exports = api;
    return;
  }

  // ---- browser part ----
  function createTelemetry(panel) {
    const gpsEl = panel.querySelector('#gps');
    const rows = ['lat', 'vert', 'long'].map((k) => ({
      bar: panel.querySelector(`#bar-${k}`), val: panel.querySelector(`#val-${k}`), cur: 0, target: 0 }));
    let gps = null, gpsAt = 0, open = false, gotAccel = false;

    function attach(dc) {
      open = true;
      dc.onmessage = (ev) => {
        if (typeof ev.data !== 'string') return;
        let m;
        try { m = JSON.parse(ev.data); } catch { return; }
        if (m.a && m.a.length === 3) { gotAccel = true; for (let i = 0; i < 3; i++) rows[i].target = m.a[i] / G; }
        if (m.g) { gps = m.g; gpsAt = performance.now(); }
      };
      dc.onclose = detach;
    }
    function detach() {
      open = false; gotAccel = false; gps = null;
      rows.forEach((r) => { r.target = 0; });
    }

    function frame() {
      rows.forEach((r) => {
        r.cur += (r.target - r.cur) * BAR_SMOOTH;
        const geo = barGeometry(r.cur);
        r.bar.style.left = geo.left + '%';
        r.bar.style.width = geo.width + '%';
        r.bar.classList.toggle('neg', r.cur < 0);
        r.val.textContent = (r.cur >= 0 ? '+' : '−') + Math.abs(r.cur).toFixed(2) + ' g';
      });
      gpsEl.textContent = !open ? 'GPS  no telemetry (enable "Sensors" in the app)'
        : describeGps(gps, (performance.now() - gpsAt) / 1000);
      requestAnimationFrame(frame);
    }
    requestAnimationFrame(frame);
    return { attach, detach };
  }

  api.createTelemetry = createTelemetry;
  root.CockpitTelemetry = api;
})(typeof window !== 'undefined' ? window : globalThis);
