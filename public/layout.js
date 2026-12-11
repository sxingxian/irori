import { $, api, esc, toast, askPin, MESSAGES, photoData } from './ui.js';
import { CAT, GROUPS, MOUNTS, mountsOf, extent, wallSnap } from './furniture.js';
import { setHouseLayout, setHouseUtils, onMapTap } from './house.js';
import { UL, SOURCES } from './utilities.js';
import { panel, state, hitAt, tap, startMapUtils } from './maputil.js';

/* The Map: the home's floor plan seen from above, and the layout editor where an admin draws it.
   Everything is in metres; the SVG's viewBox does the zooming. The hub validates whatever is saved. */

const SNAP = 0.1, END_SNAP = 0.3, HIT = 0.3, DOOR_WIDTHS = [0.7, 0.8, 0.9, 1.2];
const TOOLS = [['select', 'Select', 'V'], ['walls', 'Wall', 'W'], ['rooms', 'Room', 'R'], ['door', 'Door', 'D'], ['furn', 'Furniture', 'F'], ['util', 'Utility', 'U'], ['plan', 'Floor plan', 'P']];
const ALL_UTILS = new Set(Object.keys(UL));
const ICON = {
  select: '<path d="M5 3l14 7-6.5 2L10 19z"/>', walls: '<circle cx="5" cy="19" r="2"/><circle cx="19" cy="5" r="2"/><path d="M6.5 17.5l11-11"/>',
  rooms: '<rect x="4" y="4" width="16" height="16" rx="1.5"/><path d="M4 12h7v8"/>', door: '<path d="M3 20h18"/><path d="M6 20V5"/><path d="M6 5a14 14 0 0 1 13 15"/>',
  furn: '<path d="M5 11V8a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v3"/><path d="M3 11h18v5H3z"/><path d="M5 16v2M19 16v2"/>',
  util: '<path d="M3 7h6v10h6V7h6"/><circle cx="3" cy="7" r="1.2"/><circle cx="21" cy="7" r="1.2"/>',
  plan: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 15l5-5 5 5 3-3 5 5"/>', undo: '<path d="M9 14L4 9l5-5"/><path d="M4 9h11a5 5 0 0 1 0 10h-3"/>',
  redo: '<path d="M15 14l5-5-5-5"/><path d="M20 9H9a5 5 0 0 0 0 10h3"/>', fit: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>', done: '<path d="M5 12l5 5 9-10"/>',
};
const icon = (k) => `<svg viewBox="0 0 24 24" aria-hidden="true">${ICON[k]}</svg>`;

const EMPTY = { walls: [], rooms: [], doors: [], furn: [], runs: [], points: [], plan: null };
let saved = { layout: EMPTY, version: 0, image: null };
let role = 'household', imgSize = null;

const r2 = (v) => Math.round(v * 100) / 100;
const snap = (v) => Math.round(v / SNAP) * SNAP;
const clamp = (v) => Math.min(100, Math.max(0, v));
const uid = (p) => p + Math.random().toString(36).slice(2, 10);
const len = (w) => Math.hypot(w.x2 - w.x1, w.z2 - w.z1);
const fmt = (v) => `${(Math.round(v * 100) / 100).toLocaleString(undefined, { maximumFractionDigits: 2 })} m`;

// Where on a wall a point falls (0..1), and how far from it.
function onWall(w, x, z) {
  const dx = w.x2 - w.x1, dz = w.z2 - w.z1, l2 = dx * dx + dz * dz;
  const t = Math.max(0, Math.min(1, ((x - w.x1) * dx + (z - w.z1) * dz) / l2));
  return { t, d: Math.hypot(x - (w.x1 + t * dx), z - (w.z1 + t * dz)) };
}

/* ---------- drawing (shared by the Map and the editor) */

function draw(svg, L, { sel = null, grid = false, image = null, preview = '', utils = null } = {}) {
  const doorsOn = (w) => L.doors.filter((d) => d.wall === w.id).sort((a, b) => a.t - b.t);
  const wallSvg = L.walls.map((w) => {
    const l = len(w), ux = (w.x2 - w.x1) / l, uz = (w.z2 - w.z1) / l;
    let from = 0, out = '';
    const seg = (a, b) => (b - a > 0.01 ? `<line x1="${w.x1 + ux * a}" y1="${w.z1 + uz * a}" x2="${w.x1 + ux * b}" y2="${w.z1 + uz * b}"/>` : '');
    for (const d of doorsOn(w)) {
      const c = d.t * l, a = Math.max(0, c - d.w / 2), b = Math.min(l, c + d.w / 2);
      out += seg(from, a);
      out += `<line class="door${sel === d.id ? ' sel' : ''}" data-id="${d.id}" x1="${w.x1 + ux * a}" y1="${w.z1 + uz * a}" x2="${w.x1 + ux * b}" y2="${w.z1 + uz * b}"/>`;
      from = b;
    }
    out += seg(from, l);
    return `<g class="wall${sel === w.id ? ' sel' : ''}" data-id="${w.id}">${out}</g>`;
  }).join('');
  const roomSvg = L.rooms.map((r) => `<g class="room${sel === r.id ? ' sel' : ''}" data-id="${r.id}"><rect x="${r.x1}" y="${r.z1}" width="${r.x2 - r.x1}" height="${r.z2 - r.z1}" rx=".06"/>
    <text x="${(r.x1 + r.x2) / 2}" y="${(r.z1 + r.z2) / 2}">${esc(r.name)}</text></g>`).join('');
  const furnSvg = L.furn.map((f) => { const [hw, hd] = extent(f); return `<rect class="m-${f.m}${sel === f.id ? ' sel' : ''}" x="${f.x - hw}" y="${f.z - hd}" width="${hw * 2}" height="${hd * 2}" rx=".04"/>`; }).join('');
  const img = image && L.plan && imgSize ? `<image href="/api/layout/image?v=${Number(image)}" x="${L.plan.x}" y="${L.plan.z}" width="${imgSize[0] * L.plan.scale}" height="${imgSize[1] * L.plan.scale}" opacity="${L.plan.opacity}" preserveAspectRatio="none"/>` : '';
  svg.innerHTML = `${grid ? '<defs><pattern id="g1" width="1" height="1" patternUnits="userSpaceOnUse"><path d="M1 0H0V1"/></pattern></defs><rect class="grid" x="-50" y="-50" width="200" height="200" fill="url(#g1)"/>' : ''}${img}<g class="rooms">${roomSvg}</g><g class="furn">${furnSvg}</g><g class="walls">${wallSvg}</g>${utils ? utilSvg(L, utils, sel) : ''}<g class="pre">${preview}</g>`;
}
function utilSvg(L, kinds, sel) {
  return `<g class="utils">${L.runs.filter((u) => kinds.has(u.L)).map((u) => `<polyline class="k-${u.L} ${u.src}${sel === u.id ? ' sel' : ''}" points="${u.pts.map((q) => q.join(',')).join(' ')}"/>`).join('')}`
    + `${L.points.filter((p) => kinds.has(p.L)).map((p) => `<circle class="k-${p.L}${p.shut ? ' shut' : ''}${sel === p.id ? ' sel' : ''}" cx="${p.x}" cy="${p.z}" r=".12"/>`).join('')}</g>`;
}

function bounds(L) {
  const xs = [], zs = [];
  for (const w of L.walls) xs.push(w.x1, w.x2), zs.push(w.z1, w.z2);
  for (const r of L.rooms) xs.push(r.x1, r.x2), zs.push(r.z1, r.z2);
  if (L.plan && imgSize && ed) xs.push(L.plan.x, L.plan.x + imgSize[0] * L.plan.scale), zs.push(L.plan.z, L.plan.z + imgSize[1] * L.plan.scale);
  if (!xs.length) return [0, 0, 10, 8];
  return [Math.min(...xs), Math.min(...zs), Math.max(...xs), Math.max(...zs)];
}
function fit(svg, [x1, z1, x2, z2], pad = 0.8) {
  svg.setAttribute('viewBox', `${x1 - pad} ${z1 - pad} ${x2 - x1 + pad * 2} ${z2 - z1 + pad * 2}`);
}

/* ---------- the Map */

function showMap() {
  const L = saved.layout, empty = !L.walls.length && !L.rooms.length;
  $('#mapEmpty').hidden = !empty;
  $('#mapEmpty').textContent = role === 'admin' ? 'No layout yet. Edit layout to trace your floor plan.' : 'No layout yet. An admin draws it in Edit layout.';
  $('#plan').toggleAttribute('hidden', empty); // an SVG has no .hidden property
  if (!empty) fit($('#plan'), bounds(L));
  $('#mapSub').textContent = empty ? '' : `${L.rooms.length} room${L.rooms.length === 1 ? '' : 's'} · ${L.walls.length} wall${L.walls.length === 1 ? '' : 's'}`;
  $('#editMap').hidden = role !== 'admin';
  setHouseLayout(role === 'guest' ? null : L, paintMap());
}
// The flat plan and the side panel, again after a utility layer, a tapped line or the way changes.
function paintMap() {
  const L = saved.layout, u = state();
  const way = u.way ? `<polyline class="way" points="${u.way.pts.map((q) => `${q.x},${q.z}`).join(' ')}"/>` : '';
  const pin = u.pin ? `<circle class="pin" cx="${u.pin.x}" cy="${u.pin.z}" r=".16"/>` : '';
  if (L.walls.length || L.rooms.length) draw($('#plan'), L, { utils: u.kinds, sel: u.sel, preview: way + pin });
  const area = (r) => (r.x2 - r.x1) * (r.z2 - r.z1);
  panel(L, L.rooms.length ? `<h2>Rooms</h2>${[...L.rooms].sort((a, b) => a.name.localeCompare(b.name)).map((r) =>
    `<div class="r"><div class="txt">${esc(r.name)}</div><span class="meta num">${area(r).toFixed(1)} m²</span></div>`).join('')}` : '');
  return u;
}

async function loadImageSize() {
  imgSize = null;
  if (!saved.image) return;
  const i = new Image();
  i.src = `/api/layout/image?v=${Number(saved.image)}`;
  try { await i.decode(); imgSize = [i.naturalWidth, i.naturalHeight]; } catch {}
}

async function load() {
  const r = await api('GET', '/api/layout');
  if (r.status !== 200) return;
  saved = r;
  showMap();
}
export const showLayout = load;
export function layoutFor(profile) { role = profile.role; if (ed) return; if (role !== 'guest') return load(); saved = { layout: EMPTY, version: 0, image: null }; showMap(); } // the house behind the screens needs it too

/* ---------- the editor */

let ed = null; // { L, tool, sel, undo, redo, chain, areas, doorW, cal, dirty }
let v = null;  // the editor's view: the 3D scene, or the flat drawing on a screen without WebGL

// The flat drawing, for screens that can't do 3D: the same calls as the scene.
function svgView() {
  const svg = $('#edPlan');
  svg.removeAttribute('hidden');
  const world = (e) => { const pt = svg.createSVGPoint(); pt.x = e.clientX; pt.y = e.clientY; const p = pt.matrixTransform(svg.getScreenCTM().inverse()); return { x: p.x, z: p.y }; };
  const box = () => svg.getAttribute('viewBox').split(' ').map(Number);
  return {
    draw: (L, o) => draw(svg, L, { sel: o.sel, grid: true, image: o.image, preview: preview(), utils: o.utils }),
    world,
    zoom(f, e) { const c = world(e), [x, z, w, h] = box(), nw = Math.min(160, Math.max(2, w * f)), k = nw / w; svg.setAttribute('viewBox', `${c.x - (c.x - x) * k} ${c.z - (c.z - z) * k} ${nw} ${h * k}`); },
    pan(dx, dz) { const [x, z, w, h] = box(); svg.setAttribute('viewBox', `${x - dx} ${z - dz} ${w} ${h}`); },
    fit: (b, pad) => fit(svg, b, pad),
    resize() {}, dispose() { svg.setAttribute('hidden', ''); },
  };
}

// The 3D scene, loaded only when someone edits: three.js is large and the other screens don't need it.
async function glView() {
  try {
    const { createScene } = await import('./scene.js');
    const sc = createScene($('#edGl'), $('#edLabels'));
    if (sc) { $('#edGl').hidden = false; return sc; }
  } catch {}
  toast('This screen can’t draw in 3D, so the editor is flat here.');
  return svgView();
}

// Settings must be open: the same admin unlock as Settings.
async function adminCall(method, path, body) {
  const r = await api(method, path, body);
  if (r.error !== 'admin_required') return r;
  const ok = await askPin('Admin PIN', 'To edit the layout.', (pin) => api('POST', '/api/admin', { pin }));
  return ok ? api(method, path, body) : null;
}

async function openEditor() {
  const c = await adminCall('GET', '/api/presence/choices');
  if (!c) return;
  if (c.status !== 200) return toast(MESSAGES[c.error] ?? 'That did not work. Try again.');
  await load();
  if (saved.image) await loadImageSize();
  ed = { L: structuredClone(saved.layout), version: saved.version, image: saved.image, tool: saved.layout.walls.length || saved.image ? 'select' : 'plan', sel: null, undo: [], redo: [], chain: null, areas: c.areas, doorW: 0.9, cal: null, dirty: false, hover: null, arm: null, uKind: 'water', uMode: 'line', uChain: null };
  $('#editor').hidden = false;
  document.body.classList.add('editing');
  v ??= await glView();
  v.resize();
  v.fit(bounds(ed.L), 2);
  render();
}

function close() {
  ed = null;
  $('#edLabels').replaceChildren();
  $('#editor').hidden = true;
  document.body.classList.remove('editing');
  showMap();
  $('#editMap').focus();
}

function change(fn) {
  ed.undo.push(JSON.stringify(ed.L));
  if (ed.undo.length > 100) ed.undo.shift();
  ed.redo = [];
  fn();
  ed.dirty = true;
  render();
}
function step(from, to) {
  if (!from.length) return;
  to.push(JSON.stringify(ed.L));
  ed.L = JSON.parse(from.pop());
  if (!find(ed.sel)) ed.sel = null;
  ed.chain = null;
  ed.dirty = true;
  render();
}

const find = (id) => id && (ed.L.walls.find((x) => x.id === id) ?? ed.L.rooms.find((x) => x.id === id) ?? ed.L.doors.find((x) => x.id === id) ?? ed.L.furn.find((x) => x.id === id) ?? ed.L.runs.find((x) => x.id === id) ?? ed.L.points.find((x) => x.id === id));
const kind = (id) => ({ w: 'wall', r: 'room', d: 'door', f: 'furn', u: 'run', p: 'point' })[id?.[0]] ?? null;

function preview() {
  const p = ed.hover;
  let out = '';
  if (ed.chain && p) out += `<line class="ghost" x1="${ed.chain.x}" y1="${ed.chain.z}" x2="${p.x}" y2="${p.z}"/><text class="len" x="${(ed.chain.x + p.x) / 2}" y="${(ed.chain.z + p.z) / 2 - 0.25}">${esc(fmt(Math.hypot(p.x - ed.chain.x, p.z - ed.chain.z)))}</text>`;
  if (ed.drag?.rect) { const { a, b } = ed.drag.rect; out += `<rect class="ghost" x="${Math.min(a.x, b.x)}" y="${Math.min(a.z, b.z)}" width="${Math.abs(b.x - a.x)}" height="${Math.abs(b.z - a.z)}"/>`; }
  if (ed.chain) out += `<circle class="dot" cx="${ed.chain.x}" cy="${ed.chain.z}" r=".09"/>`;
  if (p && ['walls', 'rooms'].includes(ed.tool)) out += `<circle class="dot hov" cx="${p.x}" cy="${p.z}" r=".07"/>`;
  for (const c of ed.cal?.pts ?? []) out += `<circle class="dot cal" cx="${c.x}" cy="${c.z}" r=".12"/>`;
  return out;
}

// While the pointer moves only the drawing changes; the side panel keeps its focus and typing.
const plan = () => v.draw(ed.L, { sel: ed.sel, image: ed.image, imgSize, chain: ed.chain, hover: ed.hover, rect: ed.drag?.rect, cal: ed.cal?.pts ?? [], tool: ed.tool, utils: ed.tool === 'util' ? ALL_UTILS : null });
function render() {
  if (!ed) return;
  plan();
  $('#edBar').innerHTML = TOOLS.map(([k, l, key]) => `<button class="tb" type="button" data-tool="${k}" aria-pressed="${ed.tool === k}" title="${l} (${key})">${icon(k)}<span>${l}</span></button>`).join('')
    + `<i class="sep"></i><button class="tb" type="button" data-ed="undo" title="Undo" ${ed.undo.length ? '' : 'disabled'}>${icon('undo')}<span>Undo</span></button>`
    + `<button class="tb" type="button" data-ed="redo" title="Redo" ${ed.redo.length ? '' : 'disabled'}>${icon('redo')}<span>Redo</span></button>`
    + `<button class="tb" type="button" data-ed="fit" title="Fit to screen">${icon('fit')}<span>Fit</span></button>`
    + `<button class="tb" type="button" data-ed="cancel" title="Close without saving">${icon('close')}<span>Cancel</span></button>`
    + `<button class="tb done" type="button" data-ed="save" title="Save the layout">${icon('done')}<span>Save</span></button>`;
  $('#edSide').innerHTML = side();
}

function side() {
  const s = find(ed.sel), k = kind(ed.sel);
  const del = (what) => `<div class="acts"><button class="pill" type="button" data-ed="remove">Remove ${what}</button></div>`;
  let h = `<h2>${TOOLS.find((t) => t[0] === ed.tool)[1]}</h2>`;
  if (ed.tool === 'furn') return h + (s && k === 'furn' ? furnSide(s) : '') + catalogue();
  if (ed.tool === 'util') return h + utilSide(s);
  if (s && k === 'furn') {
    h += furnSide(s);
  } else if (s && k === 'room') {
    h += `<label class="lbl" for="rmName">Name</label><input class="f" id="rmName" maxlength="30" value="${esc(s.name)}">
      <label class="lbl" for="rmArea">Home Assistant room</label><select class="f" id="rmArea"><option value="">Not linked</option>${ed.areas.map((a) => `<option value="${esc(a.id)}" ${a.id === s.area ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}</select>
      <div class="two"><div><label class="lbl" for="rmW">Width (m)</label><input class="f num" id="rmW" inputmode="decimal" value="${r2(s.x2 - s.x1)}"></div><div><label class="lbl" for="rmD">Depth (m)</label><input class="f num" id="rmD" inputmode="decimal" value="${r2(s.z2 - s.z1)}"></div></div>
      <p class="meta">Linking it lets lights, sensors and presence show in the right room.</p>${del('room')}`;
  } else if (s && k === 'wall') {
    h += `<label class="lbl" for="wLen">Length (m)</label><input class="f num" id="wLen" inputmode="decimal" value="${r2(len(s))}"><p class="meta">Changing it moves the wall’s far end.</p>${del('wall')}`;
  } else if (s && k === 'door') {
    h += `<h3>Width (cm)</h3><div class="tabs" role="group" aria-label="Door width in centimetres">${DOOR_WIDTHS.map((v) => `<button class="pill" type="button" data-doorw="${v}" aria-pressed="${s.w === v}">${v * 100}</button>`).join('')}</div>${del('door')}`;
  } else if (ed.tool === 'select') {
    h += '<p class="meta">Tap a wall, room, door or piece of furniture to change it, then drag to move it. Drag empty space to move around; pinch or scroll to zoom.</p><p class="meta keys">V W R D F U P switch tools · Delete removes · arrows nudge · Esc stops</p>';
  } else if (ed.tool === 'walls') {
    h += ed.chain
      ? `<p class="meta">Tap the next corner, or type the next wall’s length and press Enter. It goes towards your pointer.</p><label class="lbl" for="wNext">Next wall (m)</label><input class="f num" id="wNext" inputmode="decimal" placeholder="3.2"><div class="acts"><button class="pill" type="button" data-ed="endChain">Finish walls</button></div>`
      : `<p class="meta">Tap where a wall starts, then each corner in turn. Walls snap to 10 cm, to straight lines and to the ends of other walls.</p><p class="meta">${ed.L.walls.length} walls</p>`;
  } else if (ed.tool === 'rooms') {
    h += `<p class="meta">Drag a rectangle to add a room, then name it.</p>${ed.L.rooms.map((r) => `<button class="r pick" type="button" data-pickid="${r.id}"><span class="txt">${esc(r.name)}</span></button>`).join('')}`;
  } else if (ed.tool === 'door') {
    h += `<p class="meta">Tap a wall where the door goes.</p><h3>Width (cm)</h3><div class="tabs" role="group" aria-label="New door width in centimetres">${DOOR_WIDTHS.map((v) => `<button class="pill" type="button" data-neww="${v}" aria-pressed="${ed.doorW === v}">${v * 100}</button>`).join('')}</div>`;
  } else if (ed.tool === 'plan') {
    h += !ed.image
      ? '<p class="meta">Add a picture or scan of your floor plan to trace over. Plans in a PDF: take a screenshot first.</p><div class="acts"><button class="pill solid" type="button" data-ed="pickPlan">Add a picture</button></div>'
      : ed.cal?.pts.length === 2
        ? '<label class="lbl" for="calLen">Real distance between the two marks (m)</label><input class="f num" id="calLen" inputmode="decimal" placeholder="4.5"><div class="acts"><button class="pill solid" type="button" data-ed="calApply">Set the scale</button><button class="pill" type="button" data-ed="calStop">Cancel</button></div>'
        : ed.cal
          ? `<p class="meta">Tap ${ed.cal.pts.length ? 'the other end' : 'one end of something you know the length of, like a wall'}.</p><div class="acts"><button class="pill" type="button" data-ed="calStop">Cancel</button></div>`
          : `<p class="meta">Drag the picture to line it up. Set its scale from one length you know, then trace the walls over it.</p>
            <div class="acts"><button class="pill solid" type="button" data-ed="calStart">Set the scale</button><button class="pill" type="button" data-ed="pickPlan">Another picture</button><button class="pill" type="button" data-ed="dropPlan">Remove picture</button></div>
            <label class="lbl" for="planOp">How strongly it shows</label><input type="range" id="planOp" min="0.1" max="1" step="0.05" value="${ed.L.plan?.opacity ?? 0.5}">`;
  }
  return h;
}

// A placed piece: where it's mounted, and turning, copying or removing it.
function furnSide(f) {
  const c = CAT[f.t], ms = mountsOf(f.t), room = ed.L.rooms.find((r) => f.x >= r.x1 && f.x <= r.x2 && f.z >= r.z1 && f.z <= r.z2);
  return `<h3>${esc(c.name)}</h3><p class="meta">${MOUNTS[f.m]}${room ? ` · ${esc(room.name)}` : ''}</p>
    ${ms.length > 1 ? `<div class="tabs" role="group" aria-label="Where it’s mounted">${ms.map((m) => `<button class="pill" type="button" data-mount="${m}" aria-pressed="${f.m === m}">${MOUNTS[m]}</button>`).join('')}</div>` : ''}
    <div class="acts">${f.m === 'wall' ? '' : '<button class="pill" type="button" data-ed="turn">Turn 90°</button>'}<button class="pill" type="button" data-ed="dup">Duplicate</button><button class="pill" type="button" data-ed="remove">Remove</button></div>`;
}
function catalogue() {
  const a = ed.arm && CAT[ed.arm];
  const hint = !a ? 'Pick a piece, then tap where it goes. Tap a placed piece to change or move it.'
    : a.m?.[0] === 'wall' ? `Tap near a wall to hang the ${a.name.toLowerCase()}. Keep tapping to add more; Esc stops.`
      : `Tap where the ${a.name.toLowerCase()} goes. Keep tapping to add more; Esc stops.`;
  return `<p class="meta">${esc(hint)}</p>${GROUPS.map((g, i) => `<h3>${g}</h3><div class="chips">${Object.entries(CAT).filter(([, c]) => c.g === i)
    .map(([k, c]) => `<button class="pill chip" type="button" data-arm="${k}" aria-pressed="${ed.arm === k}">${esc(c.name)}</button>`).join('')}</div>`).join('')}`;
}

/* utilities: lines drawn corner by corner, and points such as shut-offs */

// A line or point under the pointer, points first.
function hitUtil(p) {
  const pt = ed.L.points.find((q) => Math.hypot(q.x - p.x, q.z - p.z) < 0.3);
  if (pt) return pt.id;
  let best = null;
  for (const u of ed.L.runs) for (let i = 1; i < u.pts.length; i++) {
    const w = { x1: u.pts[i - 1][0], z1: u.pts[i - 1][1], x2: u.pts[i][0], z2: u.pts[i][1] };
    if (len(w) < 0.01) continue;
    const d = onWall(w, p.x, p.z).d;
    if (d < 0.25 && (!best || d < best.d)) best = { id: u.id, d };
  }
  return best?.id ?? null;
}
function shift(s, o, dx, dz) {
  if (s.pts) s.pts = o.pts.map(([x, z]) => [r2(clamp(x + dx)), r2(clamp(z + dz))]);
  else { s.x = r2(clamp(o.x + dx)); s.z = r2(clamp(o.z + dz)); }
}
function utilTap(p) {
  const k = ed.uKind;
  if (ed.uMode === 'point') {
    const q = snapped(p), pt = { id: uid('p'), L: k, name: UL[k].point, shut: ['water', 'power', 'gas'].includes(k), where: '', x: q.x, z: q.z };
    return change(() => { ed.L.points.push(pt); ed.sel = pt.id; });
  }
  const run = ed.L.runs.find((u) => u.id === ed.uChain), last = run?.pts.at(-1), q = snapped(p, last && { x: last[0], z: last[1] });
  if (run && Math.hypot(q.x - last[0], q.z - last[1]) < 0.05) return endLine(); // the same point twice ends it
  if (run && run.pts.length >= 60) { toast('A line can have up to 60 corners. Start a new one.'); return endLine(); }
  change(() => {
    if (run) run.pts.push([q.x, q.z]);
    else { const u = { id: uid('u'), L: k, name: `New ${UL[k].n.toLowerCase()} line`, spec: '', feeds: '', src: 'estimated', pts: [[q.x, q.z]] }; ed.L.runs.push(u); ed.uChain = u.id; }
    ed.sel = ed.uChain;
  });
}
// A line being drawn ends here; one with a single point is dropped (a line needs two).
function endLine() {
  if (!ed?.uChain) return;
  const run = ed.L.runs.find((u) => u.id === ed.uChain);
  ed.uChain = null;
  if (run && run.pts.length < 2) { ed.L.runs = ed.L.runs.filter((u) => u !== run); if (ed.sel === run.id) ed.sel = null; }
  render();
}
const swatch = (k) => `<i class="lyk k-${k}"></i>`; // colours by class: the page's CSP allows no inline styles
function utilSide(s) {
  const k = kind(s?.id);
  let h = '';
  if (k === 'run') {
    h += `<h3>${swatch(s.L)}${UL[s.L].n} line</h3>
      <label class="lbl" for="uName">Name</label><input class="f" id="uName" maxlength="40" value="${esc(s.name)}">
      <label class="lbl" for="uSpec">What it is</label><input class="f" id="uSpec" maxlength="120" placeholder="20 mm PPR pipe, in the floor screed" value="${esc(s.spec)}">
      <label class="lbl" for="uFeeds">What it feeds</label><input class="f" id="uFeeds" maxlength="120" placeholder="Kitchen sink and washer" value="${esc(s.feeds)}">
      <h3>How sure</h3><div class="tabs" role="group" aria-label="How sure">${Object.entries(SOURCES).map(([v, n]) => `<button class="pill" type="button" data-usrc="${v}" aria-pressed="${s.src === v}" title="${n}">${n.split(',')[0].replace('From the renovation drawing', 'Drawing').replace('Checked on site', 'Checked')}</button>`).join('')}</div>
      <p class="meta">${s.pts.length} corners${ed.uChain === s.id ? ' · tap the next corner' : ''}.</p>
      <div class="acts">${ed.uChain === s.id ? '<button class="pill solid" type="button" data-ed="endLine">Finish line</button>' : ''}<button class="pill" type="button" data-ed="remove">Remove</button></div>`;
  } else if (k === 'point') {
    h += `<h3>${swatch(s.L)}${UL[s.L].n} point</h3>
      <label class="lbl" for="uName">Name</label><input class="f" id="uName" maxlength="40" value="${esc(s.name)}">
      <label class="lbl" for="uWhere">Where to find it</label><input class="f" id="uWhere" maxlength="160" placeholder="Under the sink. Turn it clockwise to close" value="${esc(s.where)}">
      <div class="tabs" role="group" aria-label="Kind of point"><button class="pill" type="button" data-ushut="1" aria-pressed="${s.shut}">Shut-off</button><button class="pill" type="button" data-ushut="0" aria-pressed="${!s.shut}">Other</button></div>
      <div class="acts"><button class="pill" type="button" data-ed="remove">Remove</button></div>`;
  }
  return `${h}<h3>Adding</h3><div class="tabs" role="group" aria-label="Adding"><button class="pill" type="button" data-umode="line" aria-pressed="${ed.uMode === 'line'}">Lines</button><button class="pill" type="button" data-umode="point" aria-pressed="${ed.uMode === 'point'}">Shut-offs and points</button></div>
    <div class="chips">${Object.entries(UL).map(([key, l]) => `<button class="pill chip" type="button" data-ukind="${key}" aria-pressed="${ed.uKind === key}">${swatch(key)}${l.n}</button>`).join('')}</div>
    <p class="meta">${ed.uMode === 'line' ? 'Tap along the walls corner by corner; tap the last corner again to finish. Tap a line to change it, or drag it.' : 'Tap where it is: a stop valve, the breaker board, the gas valve.'} Lines show through walls.</p>`;
}

/* pointer: world coordinates, snapping, hit tests */

const world = (e) => v.world(e);
function snapped(p, from = null) {
  let x = snap(clamp(p.x)), z = snap(clamp(p.z));
  for (const w of ed.L.walls) for (const [ex, ez] of [[w.x1, w.z1], [w.x2, w.z2]]) if (Math.hypot(p.x - ex, p.z - ez) < END_SNAP) return { x: ex, z: ez };
  if (from) { // straight lines: within 8 degrees of level or upright
    const dx = x - from.x, dz = z - from.z;
    if (Math.abs(dz) < Math.abs(dx) * 0.14) z = from.z; else if (Math.abs(dx) < Math.abs(dz) * 0.14) x = from.x;
  }
  return { x: r2(x), z: r2(z) };
}
// The smallest piece of furniture under a point: a coffee machine before the counter it stands on.
function hitFurn(p) {
  const size = (f) => extent(f).reduce((a, b) => a * b);
  return ed.L.furn.filter((f) => { const [hw, hd] = extent(f); return Math.abs(p.x - f.x) <= hw + 0.05 && Math.abs(p.z - f.z) <= hd + 0.05; })
    .sort((a, b) => size(a) - size(b))[0]?.id ?? null;
}
function hit(p) {
  const f = hitFurn(p);
  if (f) return f;
  let best = null;
  for (const d of ed.L.doors) {
    const w = ed.L.walls.find((x) => x.id === d.wall), l = len(w);
    const o = onWall(w, p.x, p.z);
    if (o.d < HIT && Math.abs(o.t - d.t) * l < d.w / 2) return d.id;
  }
  for (const w of ed.L.walls) { const o = onWall(w, p.x, p.z); if (o.d < HIT && (!best || o.d < best.d)) best = { id: w.id, d: o.d }; }
  if (best) return best.id;
  const inside = ed.L.rooms.filter((r) => p.x >= r.x1 && p.x <= r.x2 && p.z >= r.z1 && p.z <= r.z2);
  inside.sort((a, b) => (a.x2 - a.x1) * (a.z2 - a.z1) - (b.x2 - b.x1) * (b.z2 - b.z1));
  return inside[0]?.id ?? null;
}

function addWall(a, b) {
  if (Math.hypot(b.x - a.x, b.z - a.z) < 0.05) return false;
  ed.L.walls.push({ id: uid('w'), x1: a.x, z1: a.z, x2: b.x, z2: b.z });
  return true;
}

function addDoor(p) {
  let best = null;
  for (const w of ed.L.walls) { const o = onWall(w, p.x, p.z); if (o.d < 0.4 && (!best || o.d < best.o.d)) best = { w, o }; }
  if (!best) return toast('Tap on a wall.');
  const l = len(best.w), half = ed.doorW / 2 / l;
  if (l < ed.doorW + 0.1) return toast('That wall is too short for this door.');
  const t = Math.min(1 - half, Math.max(half, best.o.t));
  if (ed.L.doors.some((d) => d.wall === best.w.id && Math.abs(d.t - t) * l < (d.w + ed.doorW) / 2)) return toast('There’s already a door there.');
  change(() => { const d = { id: uid('d'), wall: best.w.id, t, w: ed.doorW }; ed.L.doors.push(d); ed.sel = d.id; });
}

const pointers = new Map();
function down(e) {
  if (!ed) return;
  e.currentTarget.setPointerCapture(e.pointerId);
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (pointers.size === 2) { ed.drag = { pinch: true }; return; }
  if (e.button === 1 || e.button === 2) { ed.drag = { pan: world(e) }; return; }
  const p = world(e);
  const onFurn = ed.tool === 'furn' && !ed.arm && hitFurn(p); // with a piece picked, every tap places one
  if (ed.tool === 'furn' && !onFurn) { ed.drag = ed.arm ? { place: true } : { pan: p }; if (!ed.arm && ed.sel) { ed.sel = null; render(); } return; }
  const onUtil = ed.tool === 'util' && !ed.uChain && hitUtil(p);
  if (ed.tool === 'util' && !onUtil) { ed.drag = { upt: p }; return; }
  if (ed.tool === 'select' || onFurn || onUtil) {
    const id = onFurn || onUtil || hit(p);
    ed.sel = id;
    const s = find(id);
    ed.drag = s ? { move: id, start: p, before: JSON.stringify(ed.L), orig: structuredClone(s) } : { pan: p };
    render();
  } else if (ed.tool === 'rooms') ed.drag = { rect: { a: snapped(p), b: snapped(p) } };
  else if (ed.tool === 'walls') ed.drag = { wall: snapped(p, ed.chain) };
  else if (ed.tool === 'door') ed.drag = { door: true };
  else if (ed.tool === 'plan' && ed.image && ed.L.plan) {
    if (ed.cal) { if (ed.cal.pts.length < 2) ed.cal.pts.push(p); render(); return; }
    ed.drag = { plan: p, before: JSON.stringify(ed.L), orig: { ...ed.L.plan } };
  }
}
function move(e) {
  if (!ed) return;
  const prev = pointers.get(e.pointerId);
  if (prev && pointers.size === 2) {
    const [a, b] = [...pointers.values()], before = Math.hypot(a.x - b.x, a.y - b.y);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const [c, d] = [...pointers.values()], after = Math.hypot(c.x - d.x, c.y - d.y);
    if (after > 0) v.zoom(before / after, { clientX: (c.x + d.x) / 2, clientY: (c.y + d.y) / 2 });
    return;
  }
  if (prev) pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  const p = world(e), g = ed.drag;
  if (g?.pan) { v.pan(p.x - g.pan.x, p.z - g.pan.z); return; }
  if (g?.move) {
    const s = find(g.move), dx = snap(p.x - g.start.x), dz = snap(p.z - g.start.z), o = g.orig;
    if (['run', 'point'].includes(kind(g.move))) shift(s, o, dx, dz);
    else if (kind(g.move) === 'furn') { const at = { ...s, x: r2(clamp(o.x + dx)), z: r2(clamp(o.z + dz)) }; if (wallSnap(at, ed.L.walls)) Object.assign(s, at); }
    else if (kind(g.move) === 'door') { const w = ed.L.walls.find((x) => x.id === s.wall), half = s.w / 2 / len(w); s.t = Math.min(1 - half, Math.max(half, onWall(w, p.x, p.z).t)); }
    else for (const k of ['x1', 'x2']) s[k] = r2(clamp(o[k] + dx));
    if (['wall', 'room'].includes(kind(g.move))) for (const k of ['z1', 'z2']) s[k] = r2(clamp(o[k] + dz));
    g.moved = true;
    plan();
    return;
  }
  if (g?.plan) { ed.L.plan.x = r2(g.orig.x + p.x - g.plan.x); ed.L.plan.z = r2(g.orig.z + p.z - g.plan.z); g.moved = true; plan(); return; }
  if (g?.rect) { g.rect.b = snapped(p); plan(); return; }
  if (['walls', 'rooms'].includes(ed.tool)) { ed.hover = snapped(p, ed.tool === 'walls' ? ed.chain : null); plan(); }
}
function up(e) {
  pointers.delete(e.pointerId);
  if (!ed || !ed.drag) return;
  const g = ed.drag, p = world(e);
  ed.drag = null;
  if (g.pinch || g.pan) return;
  if ((g.move || g.plan) && g.moved) { // one undo step for the whole drag
    ed.undo.push(g.before); ed.redo = []; ed.dirty = true; render(); return;
  }
  if (g.rect) {
    const { a, b } = g.rect, x1 = Math.min(a.x, b.x), x2 = Math.max(a.x, b.x), z1 = Math.min(a.z, b.z), z2 = Math.max(a.z, b.z);
    if (x2 - x1 < 0.5 || z2 - z1 < 0.5) { render(); return toast('Drag a bigger rectangle: rooms are at least 50 cm a side.'); }
    change(() => { const r = { id: uid('r'), name: `Room ${ed.L.rooms.length + 1}`, area: null, x1, z1, x2, z2 }; ed.L.rooms.push(r); ed.sel = r.id; });
    $('#rmName')?.select();
    return;
  }
  if (g.wall) {
    const end = snapped(p, g.wall);
    if (Math.hypot(end.x - g.wall.x, end.z - g.wall.z) > 0.3) { // dragged: one wall, then keep going from its end
      change(() => addWall(ed.chain ?? g.wall, end));
      ed.chain = end;
    } else if (ed.chain) {
      if (Math.hypot(end.x - ed.chain.x, end.z - ed.chain.z) < 0.05) ed.chain = null; // the same point twice ends it
      else { const from = ed.chain; change(() => addWall(from, end)); ed.chain = end; }
    } else ed.chain = end;
    render();
    return;
  }
  if (g.door) addDoor(p);
  if (g.upt) utilTap(p);
  if (g.place) place(p);
}

function place(p) {
  const f = { id: uid('f'), t: ed.arm, x: r2(clamp(snap(p.x))), z: r2(clamp(snap(p.z))), r: 0, m: mountsOf(ed.arm)[0] };
  if (!wallSnap(f, ed.L.walls)) return toast('Tap nearer a wall: this hangs on one.');
  change(() => { ed.L.furn.push(f); ed.sel = f.id; });
}

/* the side panel and the bar */

async function save() {
  endLine();
  const r = await adminCall('PUT', '/api/layout', { layout: ed.L, version: ed.version });
  if (!r) return;
  if (r.error === 'changed') return toast('Someone else saved the layout while you were editing. Cancel to see theirs.');
  if (r.status !== 200) return toast(r.error === 'bad_layout' ? 'Something in the layout is out of range. Check rooms have names.' : MESSAGES[r.error] ?? 'That did not work. Try again.');
  saved = r;
  toast('Layout saved.');
  close();
}

async function pickPlan() {
  const f = $('#planFile').files[0];
  $('#planFile').value = '';
  if (!f) return;
  const data = await photoData(f);
  if (!data) return;
  const r = await adminCall('PUT', '/api/layout/image', { data });
  if (!r) return;
  if (r.status !== 200) return toast(MESSAGES[r.error] ?? 'That did not work. Try again.');
  saved.image = r.image;
  ed.image = r.image;
  await loadImageSize();
  // A first guess: the picture is about 15 m across. Setting the scale fixes it.
  change(() => { ed.L.plan = { scale: r2(15 / imgSize[0] * 10000) / 10000 || 0.01, x: 0, z: 0, opacity: ed.L.plan?.opacity ?? 0.5 }; });
  v.fit(bounds(ed.L), 1);
  render();
}

function sideAction(a, el) {
  const s = find(ed.sel);
  if (a === 'remove' && s) {
    change(() => {
      const k = kind(s.id);
      if (k === 'wall') { ed.L.walls = ed.L.walls.filter((x) => x.id !== s.id); ed.L.doors = ed.L.doors.filter((d) => d.wall !== s.id); }
      if (k === 'room') ed.L.rooms = ed.L.rooms.filter((x) => x.id !== s.id);
      if (k === 'door') ed.L.doors = ed.L.doors.filter((x) => x.id !== s.id);
      if (k === 'furn') ed.L.furn = ed.L.furn.filter((x) => x.id !== s.id);
      if (k === 'run') ed.L.runs = ed.L.runs.filter((x) => x.id !== s.id);
      if (k === 'point') ed.L.points = ed.L.points.filter((x) => x.id !== s.id);
      ed.sel = null;
    });
  }
  if (a === 'turn' && s) change(() => { s.r = (s.r + 1) % 4; });
  if (a === 'dup' && s) {
    const n = { ...s, id: uid('f'), x: r2(clamp(s.x + 0.5)), z: r2(clamp(s.z + 0.5)) };
    wallSnap(n, ed.L.walls);
    change(() => { ed.L.furn.push(n); ed.sel = n.id; });
  }
  if (a === 'endChain') { ed.chain = null; ed.hover = null; render(); }
  if (a === 'endLine') endLine();
  if (a === 'pickPlan') $('#planFile').click();
  if (a === 'dropPlan') {
    if (!el.dataset.armed) { el.dataset.armed = '1'; el.textContent = 'Press again to remove'; return; }
    adminCall('DELETE', '/api/layout/image').then((r) => { if (r?.status === 200) { saved.image = ed.image = null; change(() => { ed.L.plan = null; }); } });
  }
  if (a === 'calStart') { ed.cal = { pts: [] }; render(); }
  if (a === 'calStop') { ed.cal = null; render(); }
  if (a === 'calApply') {
    const v = parseFloat($('#calLen').value), [p, q] = ed.cal.pts, drawn = Math.hypot(q.x - p.x, q.z - p.z);
    if (!(v >= 0.5 && v <= 100) || drawn < 0.01) return toast('Enter a distance between 0.5 and 100 m.');
    const k = v / drawn;
    change(() => { const pl = ed.L.plan; pl.scale = pl.scale * k; pl.x = r2(p.x - (p.x - pl.x) * k); pl.z = r2(p.z - (p.z - pl.z) * k); });
    ed.cal = null; ed.tool = 'walls';
    toast('Scale set. Trace the walls next.');
    render();
  }
}

function fieldChange(el) {
  const s = find(ed.sel), v = parseFloat(el.value);
  if (el.id === 'rmName' && s) { const n = el.value.trim().slice(0, 30); if (n && n !== s.name) change(() => { s.name = n; }); }
  if (el.id === 'rmArea' && s) change(() => { s.area = el.value || null; });
  if ((el.id === 'rmW' || el.id === 'rmD') && s) {
    if (!(v >= 0.5 && v <= 50)) return toast('Sizes go from 0.5 to 50 m.');
    change(() => { if (el.id === 'rmW') s.x2 = r2(clamp(s.x1 + v)); else s.z2 = r2(clamp(s.z1 + v)); });
  }
  if (el.id === 'wLen' && s) {
    if (!(v >= 0.1 && v <= 100)) return toast('Lengths go from 0.1 to 100 m.');
    const l = len(s);
    change(() => { s.x2 = r2(clamp(s.x1 + (s.x2 - s.x1) / l * v)); s.z2 = r2(clamp(s.z1 + (s.z2 - s.z1) / l * v)); });
  }
  for (const [id, key, n] of [['uName', 'name', 40], ['uSpec', 'spec', 120], ['uFeeds', 'feeds', 120], ['uWhere', 'where', 160]]) {
    if (el.id !== id || !s) continue;
    const val = el.value.trim().slice(0, n);
    if (key === 'name' && !val) { toast('Give it a name.'); el.value = s.name; continue; }
    if (val !== s[key]) change(() => { s[key] = val; });
  }
  if (el.id === 'planOp' && ed.L.plan) change(() => { ed.L.plan.opacity = Math.round(v * 100) / 100; });
}

// A typed length: the next wall goes that far towards the pointer, kept level or upright when close.
function typedWall(v) {
  if (!(v >= 0.1 && v <= 100)) return toast('Lengths go from 0.1 to 100 m.');
  const from = ed.chain, to = ed.hover ?? { x: from.x + 1, z: from.z };
  let dx = to.x - from.x, dz = to.z - from.z;
  if (Math.abs(dz) < Math.abs(dx) * 0.14) dz = 0; else if (Math.abs(dx) < Math.abs(dz) * 0.14) dx = 0;
  const l = Math.hypot(dx, dz) || 1, end = { x: r2(clamp(from.x + dx / l * v)), z: r2(clamp(from.z + dz / l * v)) };
  change(() => addWall(from, end));
  ed.chain = end;
  render();
  $('#wNext')?.focus();
}

function setTool(k) { endLine(); ed.tool = k; ed.chain = null; ed.cal = null; ed.hover = null; ed.arm = null; if (k !== 'select') ed.sel = null; render(); }

function cancel(btn) {
  if (ed.dirty && !btn?.dataset.armed) { if (btn) { btn.dataset.armed = '1'; btn.querySelector('span').textContent = 'Discard?'; } return; }
  close();
}

export function startLayout(live) {
  live.addEventListener('layout', () => { if (!ed) load(); });
  $('#editMap').addEventListener('click', openEditor);
  startMapUtils(() => setHouseUtils(paintMap()), live);
  onMapTap(tap);
  $('#plan').addEventListener('click', (e) => { // the flat plan, on screens without WebGL
    const m = $('#plan').getScreenCTM()?.inverse();
    if (!m) return;
    const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(m), at = { x: p.x, z: p.y };
    tap({ id: hitAt(at), at });
  });
  const svg = $('#edStage');
  svg.addEventListener('pointerdown', down);
  svg.addEventListener('pointermove', move);
  svg.addEventListener('pointerup', up);
  svg.addEventListener('pointercancel', (e) => { pointers.delete(e.pointerId); if (ed) ed.drag = null; });
  svg.addEventListener('pointerleave', () => { if (ed && !ed.drag) { ed.hover = null; plan(); } });
  svg.addEventListener('contextmenu', (e) => e.preventDefault());
  svg.addEventListener('wheel', (e) => { if (!ed) return; e.preventDefault(); v.zoom(Math.exp(e.deltaY * 0.0015), e); }, { passive: false });
  addEventListener('resize', () => { if (ed) v.resize(); });
  $('#edBar').addEventListener('click', (e) => {
    const t = e.target.closest('[data-tool]')?.dataset.tool, a = e.target.closest('[data-ed]');
    if (t) return setTool(t);
    if (a?.dataset.ed === 'undo') step(ed.undo, ed.redo);
    if (a?.dataset.ed === 'redo') step(ed.redo, ed.undo);
    if (a?.dataset.ed === 'fit') v.fit(bounds(ed.L), 2);
    if (a?.dataset.ed === 'save') save();
    if (a?.dataset.ed === 'cancel') cancel(a);
  });
  $('#edSide').addEventListener('click', (e) => {
    const a = e.target.closest('[data-ed]'), w = e.target.closest('[data-doorw]')?.dataset.doorw, nw = e.target.closest('[data-neww]')?.dataset.neww, pk = e.target.closest('[data-pickid]')?.dataset.pickid;
    if (a) sideAction(a.dataset.ed, a);
    if (w) { const s = find(ed.sel), l = len(ed.L.walls.find((x) => x.id === s.wall)); if (l < Number(w) + 0.1) return toast('That wall is too short for this door.'); change(() => { s.w = Number(w); }); }
    if (nw) { ed.doorW = Number(nw); render(); }
    if (pk) { ed.tool = 'select'; ed.sel = pk; render(); }
    const ut = e.target.closest('[data-ukind],[data-umode],[data-usrc],[data-ushut]')?.dataset;
    if (ut?.ukind) { endLine(); ed.uKind = ut.ukind; ed.sel = null; render(); }
    if (ut?.umode) { endLine(); ed.uMode = ut.umode; render(); }
    if (ut?.usrc) { const s = find(ed.sel); change(() => { s.src = ut.usrc; }); }
    if (ut?.ushut) { const s = find(ed.sel); change(() => { s.shut = ut.ushut === '1'; }); }
    const arm = e.target.closest('[data-arm]')?.dataset.arm, mt = e.target.closest('[data-mount]')?.dataset.mount;
    if (arm) { ed.arm = ed.arm === arm ? null : arm; ed.sel = null; render(); }
    if (mt) {
      const f = find(ed.sel), at = { ...f, m: mt };
      if (!wallSnap(at, ed.L.walls)) return toast('Move it nearer a wall first.');
      change(() => Object.assign(f, at));
    }
  });
  $('#edSide').addEventListener('change', (e) => fieldChange(e.target));
  $('#edSide').addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.id === 'wNext') typedWall(parseFloat(e.target.value)); if (e.key === 'Enter' && e.target.id === 'calLen') sideAction('calApply'); });
  $('#planFile').addEventListener('change', pickPlan);
  document.addEventListener('keydown', (e) => {
    if (!ed || e.target.closest('input,select,textarea')) return;
    const keyTool = { v: 'select', w: 'walls', r: 'rooms', d: 'door', f: 'furn', u: 'util', p: 'plan' }[e.key.toLowerCase()];
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); return e.shiftKey ? step(ed.redo, ed.undo) : step(ed.undo, ed.redo); }
    if (keyTool && !e.ctrlKey && !e.metaKey) return setTool(keyTool);
    if (e.key === 'Escape') { endLine(); ed.chain = null; ed.cal = null; ed.sel = null; ed.hover = null; ed.arm = null; return render(); }
    if ((e.key === 'Delete' || e.key === 'Backspace') && ed.sel) return sideAction('remove');
    const nudge = { ArrowLeft: [-SNAP, 0], ArrowRight: [SNAP, 0], ArrowUp: [0, -SNAP], ArrowDown: [0, SNAP] }[e.key];
    const s = find(ed.sel);
    if (nudge && s && ['run', 'point'].includes(kind(s.id))) { e.preventDefault(); change(() => shift(s, structuredClone(s), nudge[0], nudge[1])); }
    else if (nudge && s && kind(s.id) === 'furn') {
      e.preventDefault();
      const at = { ...s, x: r2(clamp(s.x + nudge[0])), z: r2(clamp(s.z + nudge[1])) };
      if (wallSnap(at, ed.L.walls)) change(() => Object.assign(s, at));
    } else if (nudge && s && kind(s.id) !== 'door') {
      e.preventDefault();
      change(() => { for (const k of ['x1', 'x2']) s[k] = r2(clamp(s[k] + nudge[0])); for (const k of ['z1', 'z2']) s[k] = r2(clamp(s[k] + nudge[1])); });
    }
  });
}
