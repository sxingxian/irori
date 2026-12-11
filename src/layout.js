// The home's floor plan: walls, rooms and doors in metres, drawn by an admin in the layout editor, and an
// optional picture of the plan to trace over. One layout per home, saved whole with a version so two admins
// editing at once can't silently overwrite each other.
import { getSetting, setSetting } from './db.js';
import { CAT, mountsOf } from '../public/furniture.js';

const LIMIT = { walls: 400, rooms: 60, doors: 200, furn: 600, runs: 200, points: 60, pts: 60 };
export const UTILS = ['water', 'hot', 'drain', 'power', 'data', 'air', 'gas'];
export const SOURCES = ['drawing', 'estimated', 'checked'];
const SIZE = 100; // metres; nothing in a home is further from the corner than this
export const DOOR_WIDTHS = [0.7, 0.8, 0.9, 1.2];
const ID = /^[a-z][a-z0-9]{1,15}$/;
const AREA = /^[\w-]{1,64}$/;
const NAME_BAD = /[\p{Cc}\p{Cf}\u2028\u2029]/u;

const m = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= SIZE ? Math.round(v * 100) / 100 : null);
const EMPTY = { walls: [], rooms: [], doors: [], furn: [], runs: [], points: [], plan: null };
// Plain text of at most n characters, no control or direction-changing characters; '' allowed when empty is.
const text = (v, n, empty = false) => typeof v === 'string' && (empty || v.trim()) && [...v.trim()].length <= n && !NAME_BAD.test(v) ? v.trim() : null;

// Takes only what it knows, rounds to the centimetre, and refuses anything out of range.
export function cleanLayout(x) {
  if (!x || typeof x !== 'object') return null;
  const { walls, rooms, doors, furn = [], runs = [], points = [], plan = null } = x; // older layouts have none of the later parts
  if (![walls, rooms, doors, furn, runs, points].every(Array.isArray) || runs.length > LIMIT.runs || points.length > LIMIT.points || walls.length > LIMIT.walls || rooms.length > LIMIT.rooms || doors.length > LIMIT.doors || furn.length > LIMIT.furn) return null;
  const ids = new Set();
  const fresh = (id) => typeof id === 'string' && ID.test(id) && !ids.has(id) && ids.add(id);
  const out = { walls: [], rooms: [], doors: [], furn: [], runs: [], points: [], plan: null };
  for (const w of walls) {
    const [x1, z1, x2, z2] = [m(w?.x1), m(w?.z1), m(w?.x2), m(w?.z2)];
    if (!fresh(w?.id) || [x1, z1, x2, z2].includes(null) || Math.hypot(x2 - x1, z2 - z1) < 0.05) return null;
    out.walls.push({ id: w.id, x1, z1, x2, z2 });
  }
  for (const r of rooms) {
    const [x1, z1, x2, z2] = [m(r?.x1), m(r?.z1), m(r?.x2), m(r?.z2)];
    const name = typeof r?.name === 'string' ? r.name.trim() : '';
    if (!fresh(r?.id) || [x1, z1, x2, z2].includes(null) || x2 - x1 < 0.5 || z2 - z1 < 0.5) return null;
    if (!name || [...name].length > 30 || NAME_BAD.test(name)) return null;
    if (r.area != null && !(typeof r.area === 'string' && AREA.test(r.area))) return null;
    out.rooms.push({ id: r.id, name, area: r.area ?? null, x1, z1, x2, z2 });
  }
  const wallIds = new Set(out.walls.map((w) => w.id));
  for (const d of doors) {
    if (!fresh(d?.id) || !wallIds.has(d?.wall) || !(typeof d.t === 'number' && d.t >= 0 && d.t <= 1) || !DOOR_WIDTHS.includes(d.w)) return null;
    out.doors.push({ id: d.id, wall: d.wall, t: Math.round(d.t * 1000) / 1000, w: d.w });
  }
  for (const f of furn) {
    const [fx, fz] = [m(f?.x), m(f?.z)];
    if (!fresh(f?.id) || !Object.hasOwn(CAT, f?.t) || fx === null || fz === null || ![0, 1, 2, 3].includes(f.r) || !mountsOf(f.t).includes(f.m)) return null;
    out.furn.push({ id: f.id, t: f.t, x: fx, z: fz, r: f.r, m: f.m });
  }
  // Utility lines: a kind, a name, what it is and feeds, how sure we are, and 2 to 60 points.
  for (const u of runs) {
    const [name, spec, feeds] = [text(u?.name, 40), text(u?.spec ?? '', 120, true), text(u?.feeds ?? '', 120, true)];
    if (!fresh(u?.id) || !UTILS.includes(u.L) || !SOURCES.includes(u.src) || [name, spec, feeds].includes(null) || !Array.isArray(u.pts) || u.pts.length < 2 || u.pts.length > LIMIT.pts) return null;
    const pts = u.pts.map((p) => (Array.isArray(p) && p.length === 2 ? [m(p[0]), m(p[1])] : [null]));
    if (pts.some((p) => p.includes(null))) return null;
    out.runs.push({ id: u.id, L: u.L, name, spec, feeds, src: u.src, pts });
  }
  // Points on the lines: shut-offs (stop valve, breaker board, gas valve) and others, with where to find them.
  for (const p of points) {
    const [name, where, x, z] = [text(p?.name, 40), text(p?.where ?? '', 160, true), m(p?.x), m(p?.z)];
    if (!fresh(p?.id) || !UTILS.includes(p.L) || typeof p.shut !== 'boolean' || [name, where, x, z].includes(null)) return null;
    out.points.push({ id: p.id, L: p.L, name, shut: p.shut, where, x, z });
  }
  if (plan !== null) {
    const ok = plan && typeof plan.scale === 'number' && plan.scale > 0.0005 && plan.scale <= 1 && [plan.x, plan.z].every((v) => typeof v === 'number' && Math.abs(v) <= SIZE)
      && typeof plan.opacity === 'number' && plan.opacity >= 0.1 && plan.opacity <= 1;
    if (!ok) return null;
    out.plan = { scale: plan.scale, x: plan.x, z: plan.z, opacity: Math.round(plan.opacity * 100) / 100 };
  }
  return out;
}

export function createLayout(db) {
  const version = () => Number(getSetting(db, 'layout_v') ?? 0);
  const get = () => {
    try { return cleanLayout(JSON.parse(getSetting(db, 'layout') ?? 'null')) ?? EMPTY; } catch { return EMPTY; }
  };
  const imageAt = () => db.prepare('SELECT at FROM plan_image WHERE id = 1').get()?.at ?? null;

  function read() { return { layout: get(), version: version(), image: imageAt() }; }

  // Saved whole. A version that isn't the current one means someone else saved first.
  function save(layout, seen) {
    if (seen !== version()) return 'changed';
    const clean = cleanLayout(layout);
    if (!clean) return 'bad_layout';
    db.exec('BEGIN');
    try {
      setSetting(db, 'layout', JSON.stringify(clean));
      setSetting(db, 'layout_v', version() + 1);
      db.exec('COMMIT');
    } catch (err) { db.exec('ROLLBACK'); throw err; }
    return null;
  }

  const saveImage = (jpeg, now = Date.now()) => db.prepare('INSERT INTO plan_image (id, data, at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data, at = excluded.at').run(jpeg, now);
  const removeImage = () => db.prepare('DELETE FROM plan_image WHERE id = 1').run();
  const image = () => db.prepare('SELECT data FROM plan_image WHERE id = 1').get()?.data ?? null;

  return { read, save, saveImage, removeImage, image };
}
