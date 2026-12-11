import { $, api } from './ui.js';
import { centre, inside, doorPoint } from './route.js';

/* The live house: the drawn layout in 3D, behind every screen when the background is the house, and on the
   Map where it can be turned and zoomed. One scene, one WebGL context: its canvas moves between the two.
   three.js loads only once there's a house to show. Without WebGL the Map keeps its flat plan. */

const SPIN = 0.035;   // radians a second, about one turn every three minutes
const FRAME = 1000 / 30;
const root = document.documentElement, reduce = matchMedia('(prefers-reduced-motion: reduce)');
let L = null, U = { kinds: new Set(), sel: null, way: null, pin: null }, tapped = () => {}, lit = new Set(), seen = null, noMoves = false, walking = false, sc = null, loading = null, noGl = false, place = null, running = false, last = 0;
const canvas = Object.assign(document.createElement('canvas'), { className: 'house' });
const labels = Object.assign(document.createElement('div'), { className: 'edlabels' });

const hasHouse = () => L && (L.walls.length || L.rooms.length);
const bounds = () => {
  const xs = [...L.walls.flatMap((w) => [w.x1, w.x2]), ...L.rooms.flatMap((r) => [r.x1, r.x2])];
  const zs = [...L.walls.flatMap((w) => [w.z1, w.z2]), ...L.rooms.flatMap((r) => [r.z1, r.z2])];
  return [Math.min(...xs), Math.min(...zs), Math.max(...xs), Math.max(...zs)];
};

// Where the house belongs right now: the Map, the background, or nowhere.
function want() {
  if (!hasHouse() || noGl || document.body.classList.contains('editing')) return null;
  if ($('#v-map').classList.contains('on')) return 'map';
  return ['house', 'still'].includes(root.dataset.bg) ? 'bg' : null;
}

async function scene() {
  loading ??= import('./scene.js').then(({ createScene }) => createScene(canvas, labels, { grid: false, wallOpacity: 0.28 })).catch(() => null);
  sc = await loading;
  if (!sc) { noGl = true; $('#plan').toggleAttribute('hidden', !hasHouse()); }
  return sc;
}

export async function update() {
  const to = want();
  if (to && !(await scene())) return;
  if (to !== want()) return; // things changed while three.js loaded; the newer call has it
  const box = to === 'map' ? $('#mapGl') : to === 'bg' ? $('#bg') : null;
  $('#mapGl').hidden = to !== 'map';
  if (to === 'map') $('#plan').setAttribute('hidden', '');
  if (box && canvas.parentNode !== box) {
    box.append(canvas, labels);
    sc.resize();
  }
  if (!box) { canvas.remove(); labels.remove(); }
  const fresh = to && place !== to;
  if (box && (place !== to || !sc.drawn)) {
    sc.view.tilt = to === 'map' ? 0.6 : 0.95;
    place = to;
    paint();
    sc.drawn = true;
    frame3d(to);
  }
  place = to;
  spin();
  if (fresh) { lights(); steps(); }
}

// The house as it should look now; utility layers, the tapped line and the way show only on the Map.
function paint() {
  const map = place === 'map';
  sc.draw(L, { lit, names: map, utils: map && U.kinds.size ? U.kinds : null, sel: map ? U.sel : null });
  sc.route(map ? U.way : null, map ? U.pin : null);
}

// The whole house in view: snug on the Map, smaller and quieter behind the screens.
function frame3d(to) {
  sc.fit(bounds(), 0.6, false);
  if (to === 'bg') { sc.view.h *= 1.6; sc.orbit(0); } // orbit(0) just redraws
}

// Turning slowly behind the screens, unless it should hold still: Lite mode, reduced motion, a hidden tab.
function spin() {
  const go = place === 'bg' && root.dataset.bg === 'house' && !('lite' in root.dataset) && !reduce.matches && !document.hidden;
  if (go && !running) { running = true; last = performance.now(); requestAnimationFrame(frame); }
  if (!go) running = false;
}
function frame(t) {
  if (!running) return;
  if (t - last >= FRAME) { sc.orbit(SPIN * Math.min(0.2, (t - last) / 1000)); last = t; }
  requestAnimationFrame(frame);
}

// Rooms with a light on glow. Asked again whenever a device changes, only while the house is showing.
async function lights() {
  if (!place || !L.rooms.some((r) => r.area)) return;
  const r = await api('GET', '/api/house/lit');
  if (r.status !== 200) return;
  const now = new Set(r.lit);
  if (now.size === lit.size && [...now].every((a) => lit.has(a))) return;
  lit = now;
  if (place) paint();
}

// Footsteps: someone moved between two drawn rooms. Only screens that see rooms (admins, adults) get moves;
// the first answer just marks where we are, so a screen never replays the day when it opens.
function path(a, b) { // through a door they share, if there is one
  for (const d of L.doors) {
    const p = doorPoint(L, d);
    if (p && inside(a, p, 0.35) && inside(b, p, 0.35)) return [centre(a), p, centre(b)];
  }
  return [centre(a), centre(b)];
}
// One question at a time: several people events can arrive together, and each move must walk once.
let asking = false, again = false;
async function steps() {
  if (asking) { again = true; return; }
  asking = true;
  try { do { again = false; await askMoves(); } while (again); } finally { asking = false; }
}
async function askMoves() {
  if (!place || noMoves || !L.rooms.some((r) => r.area)) return;
  const r = await api('GET', `/api/presence/moves${seen ? `?since=${seen}` : ''}`);
  if (r.status === 403) { noMoves = true; return; } // this profile doesn't see rooms; asked again after a switch
  if (r.status !== 200) return;
  if (seen === null) { seen = r.moves[0]?.id ?? 0; return; }
  if (!r.moves.length || !place) return;
  seen = r.moves[0].id;
  for (const m of [...r.moves].reverse()) {
    const a = L.rooms.find((x) => x.area && x.area === m.fromArea), b = L.rooms.find((x) => x.area && x.area === m.toArea);
    if (a && b && a !== b) sc.walk(path(a, b), m.name, reduce.matches);
  }
  if (!walking) { walking = true; requestAnimationFrame(function go() { walking = sc.tick(); if (walking) requestAnimationFrame(go); }); }
}

// The layout to show; called whenever the Map loads it.
export function setHouseLayout(layout, utils = U) {
  L = layout; U = utils;
  if (sc) sc.drawn = false;
  noMoves = false; seen = null;
  update().then(() => { lights(); steps(); });
}

// Utility layers, the tapped line, the way or an upkeep item's pin changed on the Map.
export function setHouseUtils(utils) {
  U = utils;
  if (place === 'map') paint();
}
export const onMapTap = (fn) => { tapped = fn; };

// On the Map: drag to turn around the house, pinch or scroll to zoom.
function mapControls() {
  const box = $('#mapGl'), pts = new Map();
  let fromPinch = 0, down = null;
  box.addEventListener('pointerdown', (e) => { box.setPointerCapture(e.pointerId); pts.set(e.pointerId, { x: e.clientX, y: e.clientY }); fromPinch = 0; down = pts.size === 1 ? { x: e.clientX, y: e.clientY } : null; });
  box.addEventListener('pointermove', (e) => {
    const p = pts.get(e.pointerId);
    if (!p || !sc) return;
    if (pts.size === 2) {
      const [a, b] = [...pts.values()], before = Math.hypot(a.x - b.x, a.y - b.y);
      pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      const [c, d] = [...pts.values()], after = Math.hypot(c.x - d.x, c.y - d.y);
      if (after > 0 && fromPinch++) sc.zoom(before / after, { clientX: (c.x + d.x) / 2, clientY: (c.y + d.y) / 2 });
      return;
    }
    sc.orbit((p.x - e.clientX) * 0.008, (p.y - e.clientY) * 0.004);
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
  });
  for (const ev of ['pointerup', 'pointercancel']) box.addEventListener(ev, (e) => {
    pts.delete(e.pointerId);
    // A tap, not a drag: the utility line or point under it, if a layer is showing, and the floor spot.
    if (ev === 'pointerup' && down && Math.hypot(e.clientX - down.x, e.clientY - down.y) < 6 && sc) {
      tapped({ id: U.kinds.size ? sc.pick(e, L, U.kinds) : null, at: sc.world(e) });
    }
    down = null;
  });
  box.addEventListener('wheel', (e) => { if (!sc) return; e.preventDefault(); sc.zoom(Math.exp(e.deltaY * 0.0015), e); }, { passive: false });
  box.addEventListener('dblclick', () => { if (sc && hasHouse()) sc.fit(bounds(), 0.6, false); });
}

export function startHouse(live) {
  live.addEventListener('devices', () => { if (!document.hidden) lights(); });
  live.addEventListener('people', () => { if (!document.hidden) steps(); });
  mapControls();
  // Whatever moves the house: the background choice, Lite mode, the Map opening, the editor, a hidden tab.
  const watch = new MutationObserver(() => update());
  watch.observe(root, { attributes: true, attributeFilter: ['data-bg', 'data-lite'] });
  watch.observe(document.body, { attributes: true, attributeFilter: ['class'] });
  watch.observe($('#v-map'), { attributes: true, attributeFilter: ['class'] });
  document.addEventListener('visibilitychange', () => { spin(); if (!document.hidden) { lights(); seen = null; steps(); } }); // back from hiding: no replay
  reduce.addEventListener('change', spin);
  addEventListener('resize', () => { if (place) { sc.resize(); if (place === 'bg') frame3d('bg'); } });
}
