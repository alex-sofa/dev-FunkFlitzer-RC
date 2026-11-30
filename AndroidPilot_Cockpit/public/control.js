// Remote control for the RC car: gamepad / keyboard -> 6-byte frames over the WebRTC data channel "control".
// Frame format (see AndroidPilot_Bridge/README.md): A5 | seq | steer i8 | throttle i8 | flags | crc8(poly 0x07) over the first 5 bytes.
// Loaded by the cockpit and splitscreen pages; also loadable from Node for tests (module.exports).
(function (root) {
  'use strict';

  const SYNC = 0xA5;
  const FLAG_ARM = 0x01;
  const FLAG_LIGHTS = 0x02;

  function crc8(bytes, len) {
    let crc = 0;
    for (let i = 0; i < len; i++) {
      crc ^= bytes[i];
      for (let b = 0; b < 8; b++) crc = (crc & 0x80) ? ((crc << 1) ^ 0x07) & 0xFF : (crc << 1) & 0xFF;
    }
    return crc;
  }

  function clamp100(v) { return Math.max(-100, Math.min(100, Math.round(v))); }

  function encodeFrame(seq, steer, throttle, flags) {
    const f = new Uint8Array(6);
    f[0] = SYNC;
    f[1] = seq & 0xFF;
    f[2] = clamp100(steer) & 0xFF;
    f[3] = clamp100(throttle) & 0xFF;
    f[4] = flags & 0xFF;
    f[5] = crc8(f, 5);
    return f;
  }

  const api = { SYNC, FLAG_ARM, FLAG_LIGHTS, crc8, encodeFrame };

  if (typeof document === 'undefined') {            // Node: export only the codec
    if (typeof module !== 'undefined') module.exports = api;
    return;
  }

  // ---- browser part -------------------------------------------------------------------------

  const SEND_HZ = 50;
  const KEY_RAMP_UP = 1.5;   // keyboard: percent per tick (50 per second) while building up: about 1 s to 75 %, gentle
  const KEY_RAMP_DOWN = 6;   // ... and while letting go: faster, so the car stops promptly
  const KEY_MAX = 75;        // keyboard: top value without boost
  const KEY_BOOST = 100;     // keyboard: top value while Shift is held
  const STEER_RAMP = 12;     // keyboard steering stays quick: percent per tick, up to 100 %
  const DEADZONE = 0.08;
  const DRIVE_KEYS = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'w', 'a', 's', 'd', 'Shift'];   // Shift = boost modifier

  /**
   * One controller per car.
   *   hud          element that shows the status text
   *   enabled      control on (default true: there is no separate on/off step, ARM is the one safety step)
   *   maxThrottle  0..100
   *   keyboard     listen to the keyboard (Enter, Space, L / X, WASD / arrows). Only one controller per page should.
   *   padIndex     use only this gamepad slot; null = the first connected gamepad
   *   compact      one short line instead of the full help text (splitscreen views)
   */
  function createController(opts) {
    const hud = opts.hud;
    const maxThrottle = opts.maxThrottle === undefined ? 100 : opts.maxThrottle;
    const useKeyboard = opts.keyboard !== false;
    const padIndex = opts.padIndex === undefined ? null : opts.padIndex;
    const compact = !!opts.compact;
    let dc = null;
    let enabled = opts.enabled !== false;
    let armed = false;
    let lights = false;                                 // independent of arming; switched off with control off / disconnect
    let seq = 0;
    let steer = 0, throttle = 0;                        // keyboard ramp state
    let outSteer = 0, outThrottle = 0;                  // what is being sent (for the inputs display)
    let carStatus = '';
    let padName = '';
    let prevPadArm = false, prevPadStop = false, prevPadLights = false;
    const keys = new Set();
    const virt = { st: 0, th: 0, boost: false };         // on-screen joystick (touchpad.js): -100..100, and the BOOST button

    function attach(channel) {
      dc = channel;
      dc.binaryType = 'arraybuffer';
      dc.onmessage = (ev) => { if (typeof ev.data === 'string') carStatus = ev.data; };
      dc.onclose = () => { carStatus = ''; };
    }
    function detach() { dc = null; carStatus = ''; armed = false; lights = false; outSteer = 0; outThrottle = 0; }

    function setEnabled(on) {
      enabled = on;
      if (!on) { armed = false; lights = false; outSteer = 0; outThrottle = 0; sendBurst(); }
      render();
    }

    const lightFlag = () => (lights ? FLAG_LIGHTS : 0);

    function sendFrame(st, th, flags) {
      if (!dc || dc.readyState !== 'open' || dc.bufferedAmount > 2048) return;
      dc.send(encodeFrame(seq++, st, th, flags));
    }
    function sendBurst() { for (let i = 0; i < 5; i++) sendFrame(0, 0, lightFlag()); }   // neutral + disarmed

    // Moving away from zero is slow (up), coming back towards zero or reversing is fast (down).
    function approach(cur, target) {
      if (cur === target) return cur;
      const rising = Math.abs(target) > Math.abs(cur) && Math.sign(target) === (Math.sign(cur) || Math.sign(target));
      const step = rising ? KEY_RAMP_UP : KEY_RAMP_DOWN;
      return cur < target ? Math.min(target, cur + step) : Math.max(target, cur - step);
    }

    function steerApproach(cur, target) { return cur < target ? Math.min(target, cur + STEER_RAMP) : Math.max(target, cur - STEER_RAMP); }

    function pickPad() {
      const pads = navigator.getGamepads ? navigator.getGamepads() : [];
      if (padIndex !== null) { const p = pads[padIndex]; return p && p.connected ? p : null; }
      for (const p of pads) if (p && p.connected) return p;
      return null;
    }

    function readPad() {
      const p = pickPad();
      if (!p) { padName = ''; return null; }
      padName = p.id.slice(0, 28);
      const dz = (v) => Math.abs(v) < DEADZONE ? 0 : (v - Math.sign(v) * DEADZONE) / (1 - DEADZONE);
      const st = dz(p.axes[0] || 0) * 100;
      const th = p.mapping === 'standard'
        ? ((p.buttons[7] ? p.buttons[7].value : 0) - (p.buttons[6] ? p.buttons[6].value : 0)) * 100   // RT - LT
        : -dz(p.axes[1] || 0) * 100;                                                                  // left stick up
      const armBtn = !!(p.buttons[0] && p.buttons[0].pressed);    // A / cross: toggle arm
      const stopBtn = !!(p.buttons[1] && p.buttons[1].pressed);   // B / circle: emergency disarm
      const lightBtn = !!(p.buttons[2] && p.buttons[2].pressed);  // X / square: lights on / off
      return { st, th, armBtn, stopBtn, lightBtn };
    }

    function tick() {
      if (!enabled) return;
      const pad = readPad();
      if (pad) {
        if (pad.armBtn && !prevPadArm) armed = !armed;
        if (pad.stopBtn && !prevPadStop) armed = false;
        if (pad.lightBtn && !prevPadLights) lights = !lights;
        prevPadArm = pad.armBtn; prevPadStop = pad.stopBtn; prevPadLights = pad.lightBtn;
      }

      const kMax = keys.has('Shift') ? KEY_BOOST : KEY_MAX;   // Shift held = BOOST (throttle only, steering always quick up to 100 %)
      const kSt = (keys.has('ArrowRight') || keys.has('d') ? 100 : 0) - (keys.has('ArrowLeft') || keys.has('a') ? 100 : 0);
      const kTh = (keys.has('ArrowUp') || keys.has('w') ? kMax : 0) - (keys.has('ArrowDown') || keys.has('s') ? kMax : 0);
      steer = steerApproach(steer, kSt);
      throttle = approach(throttle, kTh);

      // The largest deflection of keyboard, gamepad and on-screen stick wins on each axis. The stick is analog: full deflection is 75 %, BOOST lifts it to 100 %.
      const pick = (a, b) => (Math.abs(b) > Math.abs(a) ? b : a);
      let st = steer;
      let th = throttle;
      if (pad) { st = pick(st, pad.st); th = pick(th, pad.th); }
      st = pick(st, virt.st);
      th = pick(th, virt.th * (virt.boost ? KEY_BOOST : KEY_MAX) / 100);
      th = Math.max(-maxThrottle, Math.min(maxThrottle, th));

      if (!armed) { sendFrame(0, 0, lightFlag()); } else { sendFrame(st, th, FLAG_ARM | lightFlag()); }
      outSteer = armed ? st : 0;
      outThrottle = armed ? th : 0;
      render(st, armed ? th : 0);
    }

    function render(st, th) {
      if (!hud) return;
      const channelOpen = dc && dc.readyState === 'open';
      if (compact) {
        if (!enabled) { hud.textContent = 'control off'; return; }
        const input = padName ? 'pad' : (useKeyboard ? 'keys / pad' : 'no pad: press a button');
        hud.textContent = `${armed ? 'ARMED' : 'disarmed'}  steer ${Math.round(st || 0)}  thr ${Math.round(th || 0)}${lights ? '  lights' : ''}\n` +
          `${channelOpen ? input : 'no control channel'}${carStatus ? '  |  ' + carStatus.replace(/^usb /, '') : ''}`;
        return;
      }
      if (!enabled) { hud.textContent = 'control off'; return; }
      const ch = channelOpen ? 'channel open' : 'NO CHANNEL (enable remote control in the app)';
      hud.textContent =
        `${armed ? 'ARMED' : 'disarmed'}  steer ${Math.round(st || 0)}  thr ${Math.round(th || 0)}  ${ch}\n` +
        `input  ${padName ? 'gamepad ' + padName : 'keyboard'}   max throttle ${maxThrottle}%\n` +
        `car    ${carStatus || '-'}\n` +
        'keys   Enter arm/disarm   Space STOP   L / X lights   arrows/WASD drive (max 75 %, hold Shift = BOOST 100 %)   pad: A arm, B stop, X lights, RT/LT drive';
    }

    function disarmNow() { armed = false; steer = 0; throttle = 0; virt.st = 0; virt.th = 0; virt.boost = false; keys.clear(); if (enabled) sendBurst(); }

    if (useKeyboard) {
      addEventListener('keydown', (e) => {
        const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
        if (!enabled) return;
        if (k === 'Enter') { armed = !armed; e.preventDefault(); return; }
        if (k === ' ') { disarmNow(); e.preventDefault(); return; }
        if (k === 'l' || k === 'x') { lights = !lights; return; }   // L, or X as on the gamepad
        if (DRIVE_KEYS.includes(k)) { keys.add(k); e.preventDefault(); }
      });
      addEventListener('keyup', (e) => keys.delete(e.key.length === 1 ? e.key.toLowerCase() : e.key));
    }
    // Losing focus means we stop seeing key releases: never keep driving blind.
    addEventListener('blur', disarmNow);
    document.addEventListener('visibilitychange', () => { if (document.hidden) disarmNow(); });

    setInterval(tick, 1000 / SEND_HZ);
    render();
    // What is going out right now (steering / throttle in percent, -100..100), for the inputs display.
    const state = () => ({ enabled, armed, lights, steer: enabled ? outSteer : 0, throttle: enabled ? outThrottle : 0 });
    // arm(): the on-screen "ENTER to ARM" button; linked(): the control channel to the car is open
    const arm = () => { if (enabled) armed = true; };
    const linked = () => !!(dc && dc.readyState === 'open');
    // On-screen controls (touchpad.js): stick position in percent, BOOST held, STOP, lights
    const setVirtual = (st, th) => { virt.st = clamp100(st); virt.th = clamp100(th); };
    const setBoost = (on) => { virt.boost = !!on; };
    const toggleLights = () => { if (enabled) lights = !lights; };
    return { attach, detach, setEnabled, state, arm, linked, setVirtual, setBoost, toggleLights, stop: disarmNow, isEnabled: () => enabled, isArmed: () => armed };
  }

  api.createController = createController;
  root.RCControl = api;
})(typeof window !== 'undefined' ? window : globalThis);
