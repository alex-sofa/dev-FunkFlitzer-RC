// On-screen controls for phones and tablets: a virtual joystick (up / down = throttle, left / right = steering), STOP, LIGHTS and BOOST.
// Used by cockpit.html on touch screens. The pure helpers are also loadable from Node for tests (module.exports).
(function (root) {
  'use strict';

  const clampPct = (v) => Math.max(-100, Math.min(100, Math.round(v)));

  /**
   * Finger offset from the centre of the pad (pixels, y grows downwards) -> stick position -1..1 (y up is positive).
   * maxR = travel of the knob in pixels; a small dead zone in the middle, the rest is rescaled so the knob still reaches 1.
   */
  function stickVector(dx, dy, maxR, dead) {
    const d = dead === undefined ? 0.1 : dead;
    const len = Math.hypot(dx, dy);
    if (!(len > 0) || !(maxR > 0)) return { x: 0, y: 0, len: 0 };
    const k = Math.min(len, maxR) / maxR;
    if (k <= d) return { x: 0, y: 0, len: 0 };
    const m = (k - d) / (1 - d);
    return { x: (dx / len) * m, y: (-dy / len) * m, len: m };
  }

  /** Stick position -> steering and throttle in percent. The gain lets a diagonal reach full steering and full throttle together. */
  function stickToCommand(v, gain) {
    const g = gain === undefined ? 1.25 : gain;
    return { steer: clampPct(v.x * g * 100), throttle: clampPct(v.y * g * 100) };
  }

  /** Knob position in pixels for a finger offset: never further than maxR from the centre. */
  function knobOffset(dx, dy, maxR) {
    const len = Math.hypot(dx, dy);
    if (!(len > maxR) || !(len > 0)) return { x: dx, y: dy };
    return { x: (dx / len) * maxR, y: (dy / len) * maxR };
  }

  const api = { stickVector, stickToCommand, knobOffset };

  if (typeof document === 'undefined') {
    if (typeof module !== 'undefined') module.exports = api;
    return;
  }

  const CSS = `
  .tp { position: absolute; z-index: 6; user-select: none; -webkit-user-select: none; touch-action: none; -webkit-touch-callout: none; }
  #tpStick { width: 168px; height: 168px; bottom: max(14px, env(safe-area-inset-bottom)); border-radius: 50%;
    background: rgba(255,255,255,.07); border: 2px solid rgba(255,255,255,.2); box-shadow: 0 0 0 1px rgba(0,0,0,.5) inset; }
  #tpStick.left { left: max(14px, env(safe-area-inset-left)); }
  #tpStick.right { right: max(14px, env(safe-area-inset-right)); }
  #tpStick::before { content: ""; position: absolute; inset: 14px; border-radius: 50%; border: 1px solid rgba(255,255,255,.12); }
  #tpStick i { position: absolute; background: rgba(255,255,255,.3); }
  #tpStick i.n, #tpStick i.s { left: calc(50% - 1px); width: 2px; height: 9px; }
  #tpStick i.e, #tpStick i.w { top: calc(50% - 1px); height: 2px; width: 9px; }
  #tpStick i.n { top: 4px; } #tpStick i.s { bottom: 4px; } #tpStick i.w { left: 4px; } #tpStick i.e { right: 4px; }
  #tpKnob { position: absolute; left: calc(50% - 32px); top: calc(50% - 32px); width: 64px; height: 64px; border-radius: 50%;
    background: rgba(255,255,255,.36); border: 2px solid rgba(255,255,255,.5); pointer-events: none; }
  #tpStick.off { opacity: .45; }
  #tpStick.off #tpKnob { background: rgba(255,255,255,.2); }
  #tpBtns { bottom: max(14px, env(safe-area-inset-bottom)); display: flex; flex-direction: column; gap: 10px; align-items: stretch; }
  #tpBtns.left { left: max(14px, env(safe-area-inset-left)); }
  #tpBtns.right { right: max(14px, env(safe-area-inset-right)); }
  #tpBtns button { min-width: 112px; padding: 14px 10px; border-radius: 12px; border: 2px solid rgba(255,255,255,.35);
    background: rgba(0,0,0,.55); color: #fff; font: 700 15px/1 system-ui, sans-serif; letter-spacing: .05em; touch-action: none; }
  #tpStop { background: rgba(190,40,30,.85) !important; border-color: #fff !important; font-size: 18px !important; padding: 20px 10px !important; }
  #tpBoost.on { background: rgba(255,150,30,.9); color: #000; }
  #tpLights.on { background: rgba(255,226,120,.9); color: #000; }
  `;

  /**
   * TouchPad.create({ rc, side })   rc = RCControl controller, side = 'left' (stick on the left, buttons on the right; default) or 'right'.
   * Returns { destroy, setSide }.
   */
  function create(opts) {
    const rc = opts.rc;
    let side = opts.side === 'right' ? 'right' : 'left';
    const style = document.createElement('style');
    style.textContent = CSS;
    document.head.appendChild(style);

    const stick = document.createElement('div');
    stick.id = 'tpStick';
    stick.className = 'tp';
    stick.innerHTML = '<i class="n"></i><i class="e"></i><i class="s"></i><i class="w"></i><div id="tpKnob"></div>';
    const knob = stick.querySelector('#tpKnob');

    const btns = document.createElement('div');
    btns.id = 'tpBtns';
    btns.className = 'tp';
    btns.innerHTML = '<button id="tpBoost" type="button">BOOST</button><button id="tpLights" type="button">LIGHTS</button><button id="tpStop" type="button">STOP</button>';
    document.body.appendChild(stick);
    document.body.appendChild(btns);
    const boost = btns.querySelector('#tpBoost');
    const lights = btns.querySelector('#tpLights');
    const stop = btns.querySelector('#tpStop');

    function layout() {
      stick.classList.toggle('left', side === 'left');
      stick.classList.toggle('right', side === 'right');
      btns.classList.toggle('left', side === 'right');
      btns.classList.toggle('right', side === 'left');
    }
    layout();

    // ---- stick: pointer events with capture, so the finger may leave the pad ----
    let activeId = null;
    function geometry() {
      const r = stick.getBoundingClientRect();
      return { cx: r.left + r.width / 2, cy: r.top + r.height / 2, maxR: r.width / 2 - 32 };
    }
    function move(e) {
      const g = geometry();
      const dx = e.clientX - g.cx, dy = e.clientY - g.cy;
      const k = knobOffset(dx, dy, g.maxR);
      knob.style.transform = `translate(${k.x}px, ${k.y}px)`;
      const c = stickToCommand(stickVector(dx, dy, g.maxR));
      rc.setVirtual(c.steer, c.throttle);
    }
    function release() {
      activeId = null;
      knob.style.transform = '';
      rc.setVirtual(0, 0);
    }
    stick.addEventListener('pointerdown', (e) => {
      if (activeId !== null) return;
      activeId = e.pointerId;
      try { stick.setPointerCapture(e.pointerId); } catch {}
      move(e);
      e.preventDefault();
    });
    stick.addEventListener('pointermove', (e) => { if (e.pointerId === activeId) { move(e); e.preventDefault(); } });
    const up = (e) => { if (e.pointerId === activeId) release(); };
    stick.addEventListener('pointerup', up);
    stick.addEventListener('pointercancel', up);
    stick.addEventListener('lostpointercapture', up);

    // ---- buttons act on press, not on release: no delay, and several fingers work at once ----
    const noMenu = (e) => e.preventDefault();
    [stick, btns].forEach((el) => el.addEventListener('contextmenu', noMenu));
    stop.addEventListener('pointerdown', (e) => { rc.stop(); release(); e.preventDefault(); });
    lights.addEventListener('pointerdown', (e) => { rc.toggleLights(); e.preventDefault(); });
    boost.addEventListener('pointerdown', (e) => { rc.setBoost(true); boost.classList.add('on'); try { boost.setPointerCapture(e.pointerId); } catch {} e.preventDefault(); });
    const boostOff = () => { rc.setBoost(false); boost.classList.remove('on'); };
    boost.addEventListener('pointerup', boostOff);
    boost.addEventListener('pointercancel', boostOff);
    boost.addEventListener('lostpointercapture', boostOff);

    // the pad looks dimmed while the car is disarmed; the lights button shows its state
    const timer = setInterval(() => {
      const s = rc.state();
      stick.classList.toggle('off', !s.armed);
      lights.classList.toggle('on', !!s.lights);
    }, 100);
    addEventListener('blur', release);

    return {
      setSide(s) { side = s === 'right' ? 'right' : 'left'; layout(); },
      destroy() { clearInterval(timer); stick.remove(); btns.remove(); style.remove(); release(); },
    };
  }

  api.create = create;
  root.TouchPad = api;
})(typeof window !== 'undefined' ? window : globalThis);
