// Lobby show car: a slowly rotating, glossy 3D sports car (three.js, files in vendor/ and media/models/).
// Purely decorative: any failure (no WebGL, missing files) leaves the lobby without the car and changes nothing else.
// Model: Ferrari 458 Italia by vicent091036, from the three.js examples (media/models/ferrari.glb).
import * as THREE from 'three';
import { GLTFLoader } from './vendor/GLTFLoader.js';
import { DRACOLoader } from './vendor/DRACOLoader.js';
import { RoomEnvironment } from './vendor/RoomEnvironment.js';

const box = document.getElementById('car3d');

/**
 * The "photo studio" the paint reflects: a dark room with bright light panels (values far above 1 = real highlights).
 * Long soft boxes above and beside the car make the long white streaks along the body; a cyan and an amber strip
 * pick up the colours of the lobby.
 */
function studio() {
  const s = new THREE.Scene();
  const room = new THREE.Mesh(new THREE.BoxGeometry(30, 14, 30), new THREE.MeshBasicMaterial({ color: 0x06080c, side: THREE.BackSide }));
  room.position.y = 6;
  s.add(room);
  const panel = (w, h, x, y, z, rx, ry, rgb, level) => {
    const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshBasicMaterial({ color: new THREE.Color(...rgb).multiplyScalar(level), side: THREE.DoubleSide }));
    m.position.set(x, y, z); m.rotation.set(rx, ry, 0);
    s.add(m);
  };
  panel(14, 4, 0, 11, 0, Math.PI / 2, 0, [1, 1, 1], 14);               // big soft box overhead
  panel(1.2, 9, -9, 5, 2, 0, Math.PI / 2, [1, 1, 1], 18);              // tall strip, left
  panel(1.2, 9, 9, 5, -2, 0, -Math.PI / 2, [1, 1, 1], 18);             // tall strip, right
  panel(1.0, 7, 0, 4.5, -12, 0, 0, [0.13, 0.9, 1], 22);                // cyan strip behind
  panel(1.0, 7, 6, 4, 11, 0, Math.PI, [1, 0.66, 0.1], 14);             // amber strip in front
  panel(8, 0.8, 0, 0.6, 13, 0, Math.PI, [1, 1, 1], 6);                 // low strip: lights up the lower body and rims
  return s;
}

(async function start() {
  if (!box) return;

  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, stencil: true, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 2));
  renderer.setClearColor(0x000000, 0);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 0.9;
  box.prepend(renderer.domElement);

  const scene = new THREE.Scene();
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(studio(), 0.01).texture;   // what the car mirrors: bright light panels in a dark studio

  const camera = new THREE.PerspectiveCamera(32, 1, 0.1, 50);
  camera.position.set(4.6, 1.7, 5.95);
  camera.lookAt(0, 0.45, 0);

  // Paint: deep red base under a mirror-like clear coat (clearcoat roughness 0 = perfectly smooth lacquer).
  const paint = new THREE.MeshPhysicalMaterial({ color: 0xb8000f, metalness: 0.55, roughness: 0.16, clearcoat: 1, clearcoatRoughness: 0, envMapIntensity: 1.8 });
  // Rims, trim: polished chrome. Tyres: dark rubber with a faint lacquer sheen.
  const chrome = new THREE.MeshStandardMaterial({ color: 0xffffff, metalness: 1, roughness: 0.04, envMapIntensity: 2.4 });
  const rubber = new THREE.MeshPhysicalMaterial({ color: 0x0b0b0c, metalness: 0, roughness: 0.55, clearcoat: 0.35, clearcoatRoughness: 0.25, envMapIntensity: 1.2 });
  // Windscreen and windows: see-through tinted glass that still mirrors the studio lights.
  const glass = new THREE.MeshPhysicalMaterial({ color: 0x0a1218, metalness: 0, roughness: 0, transparent: true, opacity: 0.22, clearcoat: 1, clearcoatRoughness: 0,
    envMapIntensity: 2.2, depthWrite: false });

  // Glowing ring under the car (lobby colours) on a dark glossy plate.
  const FLOOR_R = 3.1;
  const ring = new THREE.Mesh(new THREE.RingGeometry(FLOOR_R - 0.07, FLOOR_R, 128), new THREE.MeshBasicMaterial({ color: 0x21e6ff, transparent: true, opacity: 0.85, toneMapped: false }));
  ring.rotation.x = -Math.PI / 2; ring.position.y = 0.01;
  // The dark plate lets a little of the mirrored car below it show through: a glossy floor (reflection at 17 %).
  const halo = new THREE.Mesh(new THREE.CircleGeometry(FLOOR_R, 128), new THREE.MeshBasicMaterial({ color: 0x021419, transparent: true, opacity: 0.83 }));
  halo.rotation.x = -Math.PI / 2; halo.position.y = 0.005;
  // Invisible twin of the floor, drawn first: it marks the floor area in the stencil buffer, and the mirrored car is
  // only drawn there, so the reflection can never stick out past the edge of the floor.
  const stencilMark = new THREE.Mesh(new THREE.CircleGeometry(FLOOR_R, 128), new THREE.MeshBasicMaterial({
    colorWrite: false, depthWrite: false, stencilWrite: true, stencilRef: 1, stencilFunc: THREE.AlwaysStencilFunc, stencilZPass: THREE.ReplaceStencilOp }));
  stencilMark.rotation.x = -Math.PI / 2; stencilMark.position.y = 0.005; stencilMark.renderOrder = -10;
  scene.add(stencilMark, halo, ring);

  const draco = new DRACOLoader();
  draco.setDecoderPath('vendor/draco/');
  const loader = new GLTFLoader();
  loader.setDRACOLoader(draco);
  const gltf = await loader.loadAsync('media/models/ferrari.glb');
  const car = gltf.scene.children[0];
  const set = (name, m) => { const o = car.getObjectByName(name); if (o) o.material = m; };
  set('body', paint);
  ['rim_fl', 'rim_fr', 'rim_rl', 'rim_rr', 'trim'].forEach((n) => set(n, chrome));
  set('glass', glass);
  car.traverse((o) => {
    if (!o.isMesh) return;
    if (/^(wheel|centre|nuts)/.test(o.name)) o.material = chrome;
    else if (/^tire/.test(o.name)) o.material = rubber;
    else if (/^(chrome|metal)/.test(o.name)) o.material = chrome;
    if (o.material && o.material.isMeshStandardMaterial && o.material !== chrome && o.material !== rubber && o.material !== paint && o.material !== glass) {
      o.material.envMapIntensity = 1.6;   // everything else reflects a bit more, too
    }
  });
  const glassMesh = car.getObjectByName('glass');
  if (glassMesh) glassMesh.renderOrder = 3;   // transparent: drawn after the opaque interior behind it

  const turntable = new THREE.Group();
  turntable.add(car);
  const mirror = car.clone();   // reflection in the floor: the same car upside down below the plate
  mirror.scale.y *= -1;
  const clones = new Map();   // the mirror gets its own copies of the materials (same look) that only draw inside the floor stencil
  mirror.traverse((o) => {
    if (!o.isMesh) return;
    if (!clones.has(o.material)) {
      const m = o.material.clone();
      m.stencilWrite = true; m.stencilRef = 1; m.stencilFunc = THREE.EqualStencilFunc;
      m.stencilFail = m.stencilZFail = m.stencilZPass = THREE.KeepStencilOp;
      clones.set(o.material, m);
    }
    o.material = clones.get(o.material);
  });
  turntable.add(mirror);
  scene.add(turntable);

  function resize() {
    const w = Math.max(1, box.clientWidth), h = Math.max(1, box.clientHeight);
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  }
  new ResizeObserver(resize).observe(box);
  resize();

  // One full turn in 40 s; pauses while the tab is hidden.
  // Drag the car with the mouse (or a finger) to spin it. While dragging the car follows the pointer; on release it keeps the
  // swing as a spring: the extra speed w (on top of the slow base turn) decays with a little overshoot, so the car swings on,
  // eases off, may creep back a touch the other way, and settles into the base turn again.
  const BASE = Math.PI * 2 / 40;      // rad/s
  const STIFF = 7, DAMP = 3.2;        // spring on the extra speed: damping ratio about 0.6
  let last = performance.now(), angle = 0.6;
  let w = 0, wDot = 0;                // extra angular speed and its rate of change
  let dragging = false, lastX = 0, lastT = 0, dragSpeed = 0;
  const RAD_PER_PX = 0.012;
  box.addEventListener('pointerdown', (e) => {
    dragging = true; lastX = e.clientX; lastT = e.timeStamp; dragSpeed = 0; w = 0; wDot = 0;
    box.setPointerCapture(e.pointerId);
    box.classList.add('dragging');
  });
  box.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const dx = e.clientX - lastX, dtm = Math.max(1, e.timeStamp - lastT) / 1000;
    angle += dx * RAD_PER_PX;
    dragSpeed = 0.6 * dragSpeed + 0.4 * (dx * RAD_PER_PX / dtm);   // smoothed pointer speed in rad/s
    lastX = e.clientX; lastT = e.timeStamp;
  });
  const release = (e) => {
    if (!dragging) return;
    dragging = false;
    box.classList.remove('dragging');
    if (e.timeStamp - lastT > 80) dragSpeed = 0;                    // held still before letting go: no fling
    w = Math.max(-8, Math.min(8, dragSpeed));                      // the fling becomes the spring's starting speed
    wDot = 0;
  };
  box.addEventListener('pointerup', release);
  box.addEventListener('pointercancel', release);

  function frame(now) {
    const dt = Math.min(0.05, (now - last) / 1000);   // small steps keep the spring stable
    last = now;
    if (!dragging) {
      wDot += (-STIFF * w - DAMP * wDot) * dt;
      w += wDot * dt;
      angle += (BASE + w) * dt;   // also with "reduce motion": a still show car looks broken, and it is a slow turn
    }
    turntable.rotation.y = angle;
    box.dataset.angle = angle.toFixed(2);
    renderer.render(scene, camera);
  }
  renderer.setAnimationLoop((now) => { if (!document.hidden) frame(now); else last = now; });
  box.classList.add('ready');
})().catch((e) => { console.warn('lobby car not shown:', e); if (box) box.remove(); });
