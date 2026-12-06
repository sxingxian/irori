// Notes kept on the hub: typed, or handwritten. Handwriting is kept as pen strokes, checked point by point,
// never as a picture, so nothing but lines in three fixed colours can come back out of it.
// The household's notes are everyone's but a guest's; a member's own are theirs alone.

export const PAGE = 8;
const MAX_NOTES = 200; // per owner
const MAX_TEXT = 2000;
const MAX_STROKES = 1500;
const MAX_NUMBERS = 60_000; // x and y, 0 to 1000, across a whole note
export const MAX_NOTE_BYTES = 256 * 1024; // the hub reads note bodies up to this size
const COLOURS = ['ink', 'lamp', 'alert'];
// Children see the household's notes but change only their own (as with lists and the calendar).
const CHILD_EDITS_HOUSEHOLD = false;
// Typed notes keep line breaks; every other control or direction character is refused.
const BAD_TEXT = /[\0-\x09\x0b-\x1f\x7f\p{Cf}\u2028\u2029]/u;

const me = (profile) => (profile.kind === 'member' ? profile : null);
const childBlocked = (profile, owner) => owner === null && me(profile)?.role === 'child' && !CHILD_EDITS_HOUSEHOLD;

function cleanText(v) {
  if (typeof v !== 'string') return null;
  const t = v.replace(/\r\n?/g, '\n').trim();
  return t && t.length <= MAX_TEXT && !BAD_TEXT.test(t) ? t : null;
}

// Strokes come back rebuilt from checked values only: { c: colour, w: 1 fine or 2 bold, e: 1 eraser, p: [x, y, ...] }.
export function cleanStrokes(v) {
  if (!Array.isArray(v) || !v.length || v.length > MAX_STROKES) return null;
  let numbers = 0;
  const out = [];
  for (const s of v) {
    if (!s || typeof s !== 'object' || !Array.isArray(s.p)) return null;
    const c = s.e ? null : s.c;
    if (!s.e && !COLOURS.includes(c)) return null;
    if (![1, 2].includes(s.w)) return null;
    if (s.p.length < 2 || s.p.length % 2) return null;
    numbers += s.p.length;
    if (numbers > MAX_NUMBERS) return null;
    if (!s.p.every((n) => Number.isInteger(n) && n >= 0 && n <= 1000)) return null;
    out.push(s.e ? { e: 1, w: s.w, p: s.p } : { c, w: s.w, p: s.p });
  }
  return out.some((s) => !s.e) ? out : null; // an eraser alone writes nothing
}

// A linked note (from OneNote or Notion) can be edited here, unless it can't be kept whole; it's removed only there.
const SERVICE = { microsoft_notes: 'OneNote', notion_notes: 'Notion' };
function view(db, n, profile) {
  const by = n.created_by ? db.prepare('SELECT name FROM members WHERE id = ?').get(n.created_by)?.name : null;
  const linked = n.source_id !== null;
  const service = linked ? SERVICE[db.prepare('SELECT a.provider FROM note_sources s JOIN accounts a ON a.id = s.account_id WHERE s.id = ?').get(n.source_id)?.provider] ?? 'Linked' : null;
  return {
    id: n.id, kind: n.kind, mine: n.owner_id !== null, pinned: !!n.pinned, by: service ?? by ?? 'Household', updatedAt: n.updated_at,
    ...(n.kind === 'text' ? { text: n.body } : { strokes: JSON.parse(n.body) }),
    linked, canWrite: !n.cut && !childBlocked(profile, n.owner_id), canRemove: !linked && !childBlocked(profile, n.owner_id), canPin: !childBlocked(profile, n.owner_id),
  };
}

const visible = 'owner_id IS NULL OR owner_id = ?';
function noteOf(db, profile, id) {
  if (profile.kind === 'guest' || !Number.isSafeInteger(id)) return undefined;
  return db.prepare(`SELECT * FROM notes WHERE id = ? AND (${visible})`).get(id, me(profile)?.id ?? -1);
}
function pinnable(db, profile, id) {
  const n = noteOf(db, profile, id);
  if (!n) return { error: 'not_found' };
  if (childBlocked(profile, n.owner_id)) return { error: 'read_only' };
  return { note: n };
}
function removable(db, profile, id) {
  const found = pinnable(db, profile, id);
  return found.note?.source_id != null ? { error: 'linked' } : found;
}

// Newest first, eight to a page.
export function listNotes(db, profile, page = 0) {
  if (profile.kind === 'guest') return { notes: [], page: 0, size: PAGE, total: 0 };
  const mid = me(profile)?.id ?? -1;
  const total = db.prepare(`SELECT COUNT(*) AS n FROM notes WHERE ${visible}`).get(mid).n;
  const last = Math.max(0, Math.ceil(total / PAGE) - 1);
  const p = Number.isSafeInteger(page) && page > 0 ? Math.min(page, last) : 0;
  const rows = db.prepare(`SELECT * FROM notes WHERE ${visible} ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?`).all(mid, PAGE, p * PAGE);
  return { notes: rows.map((n) => view(db, n, profile)), page: p, size: PAGE, total };
}

function bodyOf(kind, { text, strokes }) {
  if (kind === 'text') { const t = cleanText(text); return t ? { body: t } : { error: 'bad_text' }; }
  if (kind === 'ink') { const s = cleanStrokes(strokes); return s ? { body: JSON.stringify(s) } : { error: 'bad_strokes' }; }
  return { error: 'bad_value' };
}

export function addNote(db, profile, input, now = Date.now()) {
  if (profile.kind === 'guest') return { error: 'not_found' };
  const owner = input.mine === true ? me(profile)?.id : null;
  if (input.mine === true && !owner) return { error: 'bad_value' };
  if (childBlocked(profile, owner)) return { error: 'read_only' };
  const b = bodyOf(input.kind, input);
  if (b.error) return b;
  if (db.prepare('SELECT COUNT(*) AS n FROM notes WHERE owner_id IS ? AND source_id IS NULL').get(owner).n >= MAX_NOTES) return { error: 'too_many' }; // linked notes don't count
  const id = Number(db.prepare('INSERT INTO notes (owner_id, kind, body, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(owner, input.kind, b.body, me(profile)?.id ?? null, now, now).lastInsertRowid);
  return { note: view(db, db.prepare('SELECT * FROM notes WHERE id = ?').get(id), profile) };
}

// A note keeps its kind; typed stays typed and handwritten stays handwritten. Checked first and kept after,
// so a linked note can be changed at its service in between.
export function prepareUpdateNote(db, profile, id, input) {
  const found = pinnable(db, profile, id);
  if (found.error) return found;
  if (found.note.cut) return { error: 'too_long_to_edit' };
  const b = bodyOf(found.note.kind, input);
  return b.error ? b : { note: found.note, body: b.body };
}
export function saveUpdateNote(db, profile, ready, remoteId = ready.note.remote_id, now = Date.now()) {
  db.prepare('UPDATE notes SET body = ?, remote_id = ?, remote_at = CASE WHEN ? IS remote_id THEN remote_at END, updated_at = ? WHERE id = ?').run(ready.body, remoteId, remoteId, now, ready.note.id);
  return { note: view(db, db.prepare('SELECT * FROM notes WHERE id = ?').get(ready.note.id), profile) };
}
export function updateNote(db, profile, id, input, now = Date.now()) {
  const r = prepareUpdateNote(db, profile, id, input);
  return r.error ? r : saveUpdateNote(db, profile, r, undefined, now);
}

export function removeNote(db, profile, id) {
  const found = removable(db, profile, id);
  if (found.error) return found;
  db.prepare('DELETE FROM notes WHERE id = ?').run(id);
  return { note: { id, kind: found.note.kind } };
}

// One pinned note per owner: pinning one unpins the others of the same owner.
export function pinNote(db, profile, id, pinned) {
  if (typeof pinned !== 'boolean') return { error: 'bad_value' };
  const found = pinnable(db, profile, id);
  if (found.error) return found;
  db.exec('BEGIN');
  try {
    if (pinned) db.prepare('UPDATE notes SET pinned = 0 WHERE owner_id IS ?').run(found.note.owner_id);
    db.prepare('UPDATE notes SET pinned = ? WHERE id = ?').run(pinned ? 1 : 0, id);
    db.exec('COMMIT');
  } catch (err) { db.exec('ROLLBACK'); throw err; }
  return { note: view(db, db.prepare('SELECT * FROM notes WHERE id = ?').get(id), profile) };
}

// The Pinned note on Now: a member's own pinned note if they have one, otherwise the household's.
export function pinnedFor(db, profile) {
  if (profile.kind === 'guest') return { note: null };
  const m = me(profile);
  const n = (m && db.prepare('SELECT * FROM notes WHERE owner_id = ? AND pinned = 1').get(m.id))
    ?? db.prepare('SELECT * FROM notes WHERE owner_id IS NULL AND pinned = 1').get();
  return { note: n ? view(db, n, profile) : null };
}
