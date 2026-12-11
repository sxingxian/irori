// Upkeep: warranties, filters, services and batteries, each with a due day on the home's wall clock and,
// for most, a repeat in months. Admins and adults change them; children and the Household screen see them;
// guests see nothing. Reminders go out 30, 7 and 0 days ahead, once each, to admins and adults.
import { dayOk } from './calendar.js';
import { notify } from './notify.js';

export const KINDS = ['warranty', 'filter', 'service', 'battery'];
const MAX = 300;
export const PAGE = 8;
const STAGES = [30, 7, 0]; // days ahead
const SOON = 7; // Needs you shows what's due within a week, or late
const BAD_CHARS = /[\p{Cc}\p{Cf}\u2028\u2029]/u;
const ROOM = /^[a-z][a-z0-9]{1,15}$/;

export const canSee = (profile) => profile.kind !== 'guest';
export const canChange = (profile) => profile.kind === 'member' && ['admin', 'adult'].includes(profile.role);

const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);
// A month on, kept to the month's last day (31 Jan + 1 month = 28 or 29 Feb).
export function addMonths(day, n) {
  const [y, m, d] = day.split('-').map(Number), t = new Date(Date.UTC(y, m - 1 + n, 1));
  const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
  t.setUTCDate(Math.min(d, last));
  return t.toISOString().slice(0, 10);
}
// The reminder an item is at: 30, 7 or 0 days ahead, or none yet.
const stageOf = (left) => STAGES.findLast((s) => left <= s) ?? null;

function clean(body, rooms) {
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name || [...name].length > 60 || BAD_CHARS.test(name)) return { error: 'bad_name' };
  if (!KINDS.includes(body.kind)) return { error: 'bad_kind' };
  if (!dayOk(body.due)) return { error: 'bad_day' };
  const every = body.every ?? null;
  if (every !== null && !(Number.isInteger(every) && every >= 1 && every <= 120)) return { error: 'bad_value' };
  const room = body.room ?? null;
  if (room !== null && !(typeof room === 'string' && ROOM.test(room) && rooms.some((r) => r.id === room))) return { error: 'bad_room' };
  return { value: { name, kind: body.kind, due: body.due, every, room } };
}

const row = (r, today, rooms) => ({
  id: r.id, name: r.name, kind: r.kind, due: r.due, every: r.every, room: r.room,
  roomName: rooms.find((x) => x.id === r.room)?.name ?? null, left: daysBetween(today, r.due),
});

// rooms(): the drawn rooms [{id, name}], for the room each item is in. today(): the home's day now.
export function createUpkeep(db, { rooms = () => [], today, tell = () => {} }) {
  const get = (id) => (Number.isSafeInteger(id) ? db.prepare('SELECT * FROM upkeep WHERE id = ?').get(id) : undefined);

  function list(profile, page = 0) {
    if (!canSee(profile)) return { error: 'not_allowed' };
    const total = db.prepare('SELECT COUNT(*) AS n FROM upkeep').get().n, pages = Math.max(1, Math.ceil(total / PAGE));
    const p = Number.isSafeInteger(page) && page > 0 ? Math.min(page, pages - 1) : 0, t = today(), rs = rooms();
    const items = db.prepare('SELECT * FROM upkeep ORDER BY due, id LIMIT ? OFFSET ?').all(PAGE, p * PAGE).map((r) => row(r, t, rs));
    const soon = db.prepare('SELECT COUNT(*) AS n FROM upkeep WHERE due <= ?').get(addDays(t, 30)).n;
    return { items, total, soon, page: p, size: PAGE, canChange: canChange(profile), rooms: rs.map(({ id, name }) => ({ id, name })) };
  }

  function add(profile, body = {}, now = Date.now()) {
    if (!canChange(profile)) return { error: 'not_allowed' };
    const c = clean(body, rooms());
    if (c.error) return c;
    if (db.prepare('SELECT COUNT(*) AS n FROM upkeep').get().n >= MAX) return { error: 'too_many' };
    const { name, kind, due, every, room } = c.value;
    const id = Number(db.prepare('INSERT INTO upkeep (name, kind, due, every, room, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(name, kind, due, every, room, now).lastInsertRowid);
    changed(now);
    return { id, name };
  }

  function update(profile, id, body = {}, now = Date.now()) {
    if (!canChange(profile)) return { error: 'not_allowed' };
    const old = get(id);
    if (!old) return { error: 'not_found' };
    const c = clean(body, rooms());
    if (c.error) return c;
    const { name, kind, due, every, room } = c.value;
    // A new due day starts its reminders again.
    db.prepare('UPDATE upkeep SET name = ?, kind = ?, due = ?, every = ?, room = ?, reminded = CASE WHEN due = ? THEN reminded END WHERE id = ?').run(name, kind, due, every, room, due, id);
    changed(now);
    return { id, name };
  }

  function remove(profile, id) {
    if (!canChange(profile)) return { error: 'not_allowed' };
    const old = get(id);
    if (!old) return { error: 'not_found' };
    db.prepare('DELETE FROM upkeep WHERE id = ?').run(id);
    tell();
    return { id, name: old.name };
  }

  // Done: a repeating item moves on from today; one that doesn't repeat (most warranties) needs its new day.
  function done(profile, id, body = {}, now = Date.now()) {
    if (!canChange(profile)) return { error: 'not_allowed' };
    const old = get(id);
    if (!old) return { error: 'not_found' };
    const t = today();
    const due = old.every ? addMonths(t, old.every) : body.due;
    if (!old.every && !(dayOk(due) && due > t)) return { error: 'needs_day' };
    db.prepare('UPDATE upkeep SET due = ?, reminded = NULL WHERE id = ?').run(due, id);
    changed(now);
    return { id, name: old.name, due };
  }

  // Reminders: each stage once per due day. An item added a week out gets the 7-day one only.
  function remind(now = Date.now()) {
    const t = today();
    for (const r of db.prepare('SELECT * FROM upkeep WHERE due <= ?').all(addDays(t, STAGES[0]))) {
      const left = daysBetween(t, r.due), stage = stageOf(left);
      if (stage === null || (r.reminded !== null && r.reminded <= stage)) continue;
      db.prepare('UPDATE upkeep SET reminded = ? WHERE id = ?').run(stage, r.id);
      const title = left < 0 ? `${r.name} is ${-left} day${left === -1 ? '' : 's'} late` : left === 0 ? `${r.name} is due today` : `${r.name} is due in ${left} days`;
      const where = rooms().find((x) => x.id === r.room)?.name;
      notify(db, { kind: 'upkeep', title, body: [r.kind[0].toUpperCase() + r.kind.slice(1), where].filter(Boolean).join(' · '), to: 'adults', key: `upkeep:${r.id}:${r.due}:${stage}` }, now);
    }
  }
  function changed(now) { remind(now); tell(); }

  // For Needs you: what's due within a week or late. Done shows only for those who may, on repeating items.
  function needs(profile) {
    if (!canSee(profile)) return [];
    const t = today(), rs = rooms(), can = canChange(profile);
    return db.prepare('SELECT * FROM upkeep WHERE due <= ? ORDER BY due, id').all(addDays(t, SOON)).map((r) => {
      const x = row(r, t, rs);
      return { id: `upkeep:${x.id}`, what: 'upkeep', title: x.name, room: x.roomName, left: x.left, act: can && x.every ? 'done' : null };
    });
  }
  const count = () => db.prepare('SELECT COUNT(*) AS n FROM upkeep').get().n;

  return { list, add, update, remove, done, remind, needs, count };
}

function addDays(day, n) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
