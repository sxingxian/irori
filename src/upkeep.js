// Upkeep: warranties, filters, services and batteries, each with a due day on the home's wall clock and,
// for most, a repeat in months. Admins and adults change them; children and the Household screen see them;
// guests see nothing. Reminders go out 30, 7 and 0 days ahead, once each, to admins and adults.
import { dayOk } from './calendar.js';
import { notify } from './notify.js';
import { roomAt } from '../public/route.js';
import { cleanLink, cleanTel, telUri } from './qr.js';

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
  const tel = cleanTel(body.tel), link = cleanLink(body.link), who = typeof body.who === 'string' ? body.who.trim() : body.who ?? '';
  if (tel === null) return { error: 'bad_tel' };
  if (link === null) return { error: 'bad_link' };
  if (typeof who !== 'string' || [...who].length > 40 || BAD_CHARS.test(who)) return { error: 'bad_who' };
  return { value: { name, kind: body.kind, due: body.due, every, room, who: tel ? who || null : null, tel: tel || null, link: link || null } };
}

const row = (r, today, rooms) => ({
  id: r.id, name: r.name, kind: r.kind, due: r.due, every: r.every, room: r.room,
  roomName: rooms.find((x) => x.id === r.room)?.name ?? null, left: daysBetween(today, r.due),
  spot: r.x === null ? null : { x: r.x, z: r.z }, where: r.spot ?? '', photo: r.photo_at ?? null,
  who: r.who ?? '', tel: r.tel ?? '', link: r.link ?? '', host: r.link ? new URL(r.link).hostname.replace(/^www\./, '') : '',
});
const SELECT = 'SELECT u.*, p.at AS photo_at FROM upkeep u LEFT JOIN upkeep_photo p ON p.item_id = u.id';
const metres = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100 ? Math.round(v * 100) / 100 : null);

// rooms(): the drawn rooms [{id, name}], for the room each item is in. today(): the home's day now.
export function createUpkeep(db, { rooms = () => [], today, tell = () => {}, receipts = null }) {
  const get = (id) => (Number.isSafeInteger(id) ? db.prepare('SELECT * FROM upkeep WHERE id = ?').get(id) : undefined);

  function list(profile, page = 0) {
    if (!canSee(profile)) return { error: 'not_allowed' };
    const total = db.prepare('SELECT COUNT(*) AS n FROM upkeep').get().n, pages = Math.max(1, Math.ceil(total / PAGE));
    const p = Number.isSafeInteger(page) && page > 0 ? Math.min(page, pages - 1) : 0, t = today(), rs = rooms();
    const items = db.prepare(`${SELECT} ORDER BY u.due, u.id LIMIT ? OFFSET ?`).all(PAGE, p * PAGE).map((r) => row(r, t, rs));
    const soon = db.prepare('SELECT COUNT(*) AS n FROM upkeep WHERE due <= ?').get(addDays(t, 30)).n;
    return { items, total, soon, page: p, size: PAGE, canChange: canChange(profile), rooms: rs.map(({ id, name }) => ({ id, name })) };
  }

  function add(profile, body = {}, now = Date.now()) {
    if (!canChange(profile)) return { error: 'not_allowed' };
    const c = clean(body, rooms());
    if (c.error) return c;
    if (db.prepare('SELECT COUNT(*) AS n FROM upkeep').get().n >= MAX) return { error: 'too_many' };
    const { name, kind, due, every, room, who, tel, link } = c.value;
    const id = Number(db.prepare('INSERT INTO upkeep (name, kind, due, every, room, who, tel, link, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(name, kind, due, every, room, who, tel, link, now).lastInsertRowid);
    changed(now);
    return { id, name };
  }

  function update(profile, id, body = {}, now = Date.now()) {
    if (!canChange(profile)) return { error: 'not_allowed' };
    const old = get(id);
    if (!old) return { error: 'not_found' };
    const c = clean(body, rooms());
    if (c.error) return c;
    const { name, kind, due, every, room, who, tel, link } = c.value;
    // A new due day starts its reminders again; a new room takes away a spot that was in the old one.
    db.prepare(`UPDATE upkeep SET name = ?, kind = ?, due = ?, every = ?, room = ?, who = ?, tel = ?, link = ?, reminded = CASE WHEN due = ? THEN reminded END,
                x = CASE WHEN room IS ? THEN x END, z = CASE WHEN room IS ? THEN z END, spot = CASE WHEN room IS ? THEN spot END WHERE id = ?`).run(name, kind, due, every, room, who, tel, link, due, room, room, room, id);
    changed(now);
    return { id, name };
  }

  function remove(profile, id) {
    if (!canChange(profile)) return { error: 'not_allowed' };
    const old = get(id);
    if (!old) return { error: 'not_found' };
    receipts?.removeAll(id);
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

  // One item, for the Map's item view.
  function one(profile, id) {
    if (!canSee(profile)) return { error: 'not_allowed' };
    const r = Number.isSafeInteger(id) && db.prepare(`${SELECT} WHERE u.id = ?`).get(id);
    if (!r) return { error: 'not_found' };
    const can = canChange(profile); // receipts are for admins and adults only
    return { item: { ...row(r, today(), rooms()), receipts: can && receipts ? receipts.list(id) : null }, canChange: can };
  }

  // Its spot: inside a drawn room, which becomes the room it's in. null takes the spot away.
  function setSpot(profile, id, body = {}) {
    if (!canChange(profile)) return { error: 'not_allowed' };
    const old = get(id);
    if (!old) return { error: 'not_found' };
    if (body.spot === null) { db.prepare('UPDATE upkeep SET x = NULL, z = NULL, spot = NULL WHERE id = ?').run(id); tell(); return one(profile, id); }
    const x = metres(body.spot?.x), z = metres(body.spot?.z);
    const where = typeof body.where === 'string' ? body.where.trim().replace(/[.\s]+$/, '') : '';
    if (x === null || z === null) return { error: 'bad_spot' };
    if ([...where].length > 80 || BAD_CHARS.test(where)) return { error: 'bad_text' };
    const room = roomAt({ rooms: rooms() }, { x, z });
    if (!room) return { error: 'outside' };
    db.prepare('UPDATE upkeep SET x = ?, z = ?, spot = ?, room = ? WHERE id = ?').run(x, z, where || null, room.id, id);
    tell();
    return one(profile, id);
  }

  // One photo per item, already cleaned by the caller (a JPEG with its metadata stripped).
  function setPhoto(profile, id, jpeg, now = Date.now()) {
    if (!canChange(profile)) return { error: 'not_allowed' };
    if (!get(id)) return { error: 'not_found' };
    if (!jpeg) return { error: 'bad_photo' };
    db.prepare('INSERT INTO upkeep_photo (item_id, data, at) VALUES (?, ?, ?) ON CONFLICT(item_id) DO UPDATE SET data = excluded.data, at = excluded.at').run(id, jpeg, now);
    tell();
    return one(profile, id);
  }
  function removePhoto(profile, id) {
    if (!canChange(profile)) return { error: 'not_allowed' };
    if (!get(id)) return { error: 'not_found' };
    db.prepare('DELETE FROM upkeep_photo WHERE item_id = ?').run(id);
    tell();
    return one(profile, id);
  }
  const photo = (profile, id) => (canSee(profile) && Number.isSafeInteger(id) ? db.prepare('SELECT data FROM upkeep_photo WHERE item_id = ?').get(id)?.data ?? null : null);

  // What a code stands for: tel: for the number, the link itself. null when the item has none.
  function qrText(profile, id, what) {
    if (!canSee(profile) || !Number.isSafeInteger(id)) return null;
    const r = db.prepare('SELECT tel, link FROM upkeep WHERE id = ?').get(id);
    return what === 'tel' && r?.tel ? telUri(r.tel) : what === 'link' && r?.link ? r.link : null;
  }

  // Receipts, through the item: only admins and adults add, see or remove them.
  function addReceipt(profile, id, jpeg) {
    if (!canChange(profile)) return { error: 'not_allowed' };
    if (!get(id)) return { error: 'not_found' };
    const r = receipts ? receipts.add(id, jpeg) : { error: 'no_storage' };
    return r.error ? r : (tell(), one(profile, id));
  }
  const receipt = (profile, id, rid) => (canChange(profile) && get(id) && receipts ? receipts.read(id, rid) : null);
  function removeReceipt(profile, id, rid) {
    if (!canChange(profile)) return { error: 'not_allowed' };
    if (!get(id) || !receipts) return { error: 'not_found' };
    const r = receipts.remove(id, rid);
    return r.error ? r : (tell(), one(profile, id));
  }

  return { list, add, update, remove, done, remind, needs, count, one, setSpot, setPhoto, removePhoto, photo, qrText, addReceipt, receipt, removeReceipt };
}

function addDays(day, n) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
