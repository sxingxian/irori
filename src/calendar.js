// The household calendar and each member's own, kept on the hub. No outside account needed.
// Days and times are the home's wall clock ("2026-12-24", "18:30"), so they never shift with time zones.

const HOUSEHOLD = 1;
const MAX_EVENTS = 5000; // per calendar
const MAX_SPAN_DAYS = 62; // a month view with the weeks around it
// Children change only their own calendar (decided by the household owner, 5 Dec 2026).
const CHILD_EDITS_HOUSEHOLD = false;

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const BAD_CHARS = /[\p{Cc}\p{Cf}\u2028\u2029]/u;

export function dayOk(s) {
  const m = typeof s === 'string' && s.match(DAY);
  if (!m || +m[1] < 2000 || +m[1] > 2100) return false;
  return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])).toISOString().slice(0, 10) === s;
}
const daysBetween = (a, b) => (Date.parse(b) - Date.parse(a)) / 86_400_000;

function text(value, max, required) {
  if (value === undefined || value === null) value = '';
  if (typeof value !== 'string') return { bad: true };
  const v = value.trim();
  if ((required && !v) || v.length > max || BAD_CHARS.test(v)) return { bad: true };
  return { v };
}

export function eventProblem({ day, time, name, place }) {
  const n = text(name, 80, true), p = text(place, 60, false);
  if (n.bad) return { error: 'bad_name' };
  if (p.bad) return { error: 'bad_place' };
  if (!dayOk(day)) return { error: 'bad_day' };
  if (time !== null && time !== undefined && time !== '' && !(typeof time === 'string' && TIME.test(time))) return { error: 'bad_time' };
  return { value: { day, time: time || null, name: n.v, place: p.v } };
}

// Which calendars this profile sees, and which it may change.
// Everyone but a guest sees the household's. A member sees their own, and anyone's they share.
export function calendarsFor(db, profile) {
  if (profile.kind === 'guest') return [];
  db.prepare("INSERT INTO calendars (owner_id) SELECT id FROM members m WHERE NOT EXISTS (SELECT 1 FROM calendars c WHERE c.owner_id = m.id AND c.kind = 'hub')").run();
  const me = profile.kind === 'member' ? profile : null;
  return db.prepare(`SELECT c.id, c.owner_id, c.kind, c.name AS label, c.shared, c.synced_at, c.sync_error, c.writable, m.name FROM calendars c LEFT JOIN members m ON m.id = c.owner_id
                     ORDER BY c.owner_id IS NOT NULL, m.created_at, m.id, c.kind <> 'hub', c.id`).all()
    .filter((c) => c.owner_id === null || (me && c.owner_id === me.id) || c.shared)
    .map((c) => {
      const household = c.id === HOUSEHOLD, mine = !!me && c.owner_id === me.id, linked = c.kind !== 'hub';
      const householdRule = !me || me.role !== 'child' || CHILD_EDITS_HOUSEHOLD;
      return {
        id: c.id, name: household ? 'Household' : linked ? c.label : c.name, household, mine, shared: !!c.shared, linked,
        ...(linked ? { owner: c.owner_id === null ? 'Household' : c.name, syncedAt: c.synced_at, error: c.sync_error } : {}),
        // Linked calendars are read-only, except the one each owner picked for "Add events here".
        ...(linked ? { writable: !!c.writable, service: c.kind } : {}),
        canWrite: linked ? !!c.writable && (c.owner_id === null ? householdRule : mine) : household ? householdRule : mine,
      };
    });
}

const view = (e) => ({ id: e.id, calendarId: e.calendar_id, day: e.day, time: e.time, name: e.name, place: e.place });

export function listEvents(db, profile, from, to) {
  if (!dayOk(from) || !dayOk(to) || daysBetween(from, to) < 0 || daysBetween(from, to) > MAX_SPAN_DAYS) return { error: 'bad_range' };
  const calendars = calendarsFor(db, profile);
  if (!calendars.length) return { calendars, events: [] };
  const ids = calendars.map((c) => c.id);
  const events = db.prepare(`SELECT * FROM events WHERE day BETWEEN ? AND ? AND calendar_id IN (${ids.map(() => '?').join(',')})
                             ORDER BY day, time IS NOT NULL, time, id LIMIT 2000`).all(from, to, ...ids).map(view);
  return { calendars, events };
}

// Events in a calendar you can't see are "not found", so nothing about them leaks.
function writableEvent(db, profile, id) {
  const e = Number.isSafeInteger(id) ? db.prepare('SELECT * FROM events WHERE id = ?').get(id) : undefined;
  const cal = e && calendarsFor(db, profile).find((c) => c.id === e.calendar_id);
  if (!cal) return { error: 'not_found' };
  if (!cal.canWrite) return { error: 'read_only' };
  return { event: e };
}

function writableCalendar(db, profile, calendarId) {
  const cal = calendarsFor(db, profile).find((c) => c.id === calendarId);
  if (!cal) return { error: 'not_found' };
  if (!cal.canWrite) return { error: 'read_only' };
  return { cal };
}

// Checks an add without saving it, so a linked calendar can be written at its service first.
export function prepareAdd(db, profile, body) {
  const { error, value } = eventProblem(body);
  if (error) return { error };
  const target = writableCalendar(db, profile, body.calendarId);
  if (target.error) return target;
  if (db.prepare('SELECT COUNT(*) AS n FROM events WHERE calendar_id = ?').get(target.cal.id).n >= MAX_EVENTS) return { error: 'too_many' };
  return { cal: target.cal, value };
}
export function saveAdd(db, profile, { cal, value }, remoteId = null, now = Date.now()) {
  const by = profile.kind === 'member' ? profile.id : null;
  const { lastInsertRowid } = db.prepare('INSERT INTO events (calendar_id, day, time, name, place, created_by, created_at, updated_at, remote_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(cal.id, value.day, value.time, value.name, value.place, by, now, now, remoteId);
  return { event: view(db.prepare('SELECT * FROM events WHERE id = ?').get(lastInsertRowid)) };
}
export function addEvent(db, profile, body, now = Date.now()) {
  const ready = prepareAdd(db, profile, body);
  return ready.error ? ready : saveAdd(db, profile, ready, null, now);
}

// An event stays in its own kind of calendar: one at a service can't move onto the hub, or the other way.
export function prepareUpdate(db, profile, id, body) {
  const found = writableEvent(db, profile, id);
  if (found.error) return found;
  const { error, value } = eventProblem(body);
  if (error) return { error };
  const calendarId = body.calendarId ?? found.event.calendar_id;
  const cal = calendarsFor(db, profile).find((c) => c.id === found.event.calendar_id);
  if (calendarId !== found.event.calendar_id) {
    const target = writableCalendar(db, profile, calendarId);
    if (target.error) return target;
    if (target.cal.linked || cal.linked) return { error: 'cant_move' };
  }
  return { event: found.event, cal, value, calendarId };
}
export function saveUpdate(db, { event, value, calendarId }, remoteId = event.remote_id, now = Date.now()) {
  db.prepare('UPDATE events SET calendar_id = ?, day = ?, time = ?, name = ?, place = ?, remote_id = ?, updated_at = ? WHERE id = ?')
    .run(calendarId, value.day, value.time, value.name, value.place, remoteId, now, event.id);
  return { event: view(db.prepare('SELECT * FROM events WHERE id = ?').get(event.id)) };
}
export function updateEvent(db, profile, id, body, now = Date.now()) {
  const ready = prepareUpdate(db, profile, id, body);
  return ready.error ? ready : saveUpdate(db, ready, ready.event.remote_id, now);
}

export function prepareRemove(db, profile, id) {
  const found = writableEvent(db, profile, id);
  if (found.error) return found;
  return { event: found.event, cal: calendarsFor(db, profile).find((c) => c.id === found.event.calendar_id) };
}
export function saveRemove(db, { event }) {
  db.prepare('DELETE FROM events WHERE id = ?').run(event.id);
  return { event: view(event) };
}
export function removeEvent(db, profile, id) {
  const ready = prepareRemove(db, profile, id);
  return ready.error ? ready : saveRemove(db, ready);
}

// Only the owner shares their own calendar with the household, or stops sharing it.
export function setShared(db, profile, calendarId, shared) {
  if (typeof shared !== 'boolean') return { error: 'bad_value' };
  const cal = calendarsFor(db, profile).find((c) => c.id === calendarId);
  if (!cal) return { error: 'not_found' };
  if (!cal.mine) return { error: 'not_yours' };
  db.prepare('UPDATE calendars SET shared = ? WHERE id = ?').run(shared ? 1 : 0, calendarId);
  return { calendars: calendarsFor(db, profile) };
}
