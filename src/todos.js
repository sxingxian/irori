// To-do lists kept on the hub. The household's lists are everyone's but a guest's; a member's own lists
// are theirs alone (an admin can't see them either). Days are the home's wall clock, like the calendar.
import { dayOk } from './calendar.js';

const MAX_LISTS = 12; // per owner, as in the mockup
const MAX_TODOS = 500; // per list
export const PAGE = 8; // every list pages, 8 at a time
// Children see the household's lists but change only their own; they may tick off what's for them.
const CHILD_EDITS_HOUSEHOLD = false;
const CHILD_TICKS_OWN_TODOS = true;
const BAD_CHARS = /[\p{Cc}\p{Cf}\u2028\u2029]/u;

function text(value, max) {
  if (typeof value !== 'string') return null;
  const v = value.trim();
  return v && v.length <= max && !BAD_CHARS.test(v) ? v : null;
}

const me = (profile) => (profile.kind === 'member' ? profile : null);
const isChild = (profile) => me(profile)?.role === 'child';

// The lists this profile sees, each with whether it may change it.
export function listsFor(db, profile) {
  if (profile.kind === 'guest') return [];
  const m = me(profile);
  return db.prepare(`SELECT l.id, l.owner_id, l.name, (SELECT COUNT(*) FROM todos t WHERE t.list_id = l.id AND t.done_at IS NULL) AS open
                     FROM lists l WHERE l.owner_id IS NULL OR l.owner_id = ? ORDER BY l.owner_id IS NOT NULL, l.created_at, l.id`).all(m?.id ?? -1)
    .map((l) => ({ id: l.id, name: l.name, mine: l.owner_id !== null, open: l.open, canWrite: l.owner_id !== null || !isChild(profile) || CHILD_EDITS_HOUSEHOLD }));
}

// A list you can't see is "not found", so nothing about it leaks.
function listOf(db, profile, id) {
  return Number.isSafeInteger(id) ? listsFor(db, profile).find((l) => l.id === id) : undefined;
}
function writableList(db, profile, id) {
  const l = listOf(db, profile, id);
  if (!l) return { error: 'not_found' };
  if (!l.canWrite) return { error: 'read_only' };
  return { list: l };
}

export function addList(db, profile, { name, mine }, now = Date.now()) {
  if (profile.kind === 'guest') return { error: 'not_found' };
  const n = text(name, 24);
  if (!n) return { error: 'bad_name' };
  const owner = mine === true ? me(profile)?.id : null;
  if (mine === true && !owner) return { error: 'bad_value' }; // the household screen has no "own" lists
  if (owner === null && isChild(profile) && !CHILD_EDITS_HOUSEHOLD) return { error: 'read_only' };
  const same = db.prepare('SELECT name FROM lists WHERE owner_id IS ?').all(owner);
  if (same.length >= MAX_LISTS) return { error: 'too_many' };
  if (same.some((l) => l.name.toLowerCase() === n.toLowerCase())) return { error: 'name_taken' };
  const id = Number(db.prepare('INSERT INTO lists (owner_id, name, created_at) VALUES (?, ?, ?)').run(owner, n, now).lastInsertRowid);
  return { list: listOf(db, profile, id) };
}

export function renameList(db, profile, id, { name }) {
  const found = writableList(db, profile, id);
  if (found.error) return found;
  const n = text(name, 24);
  if (!n) return { error: 'bad_name' };
  const owner = found.list.mine ? me(profile).id : null;
  if (db.prepare('SELECT 1 FROM lists WHERE owner_id IS ? AND id <> ? AND lower(name) = lower(?)').get(owner, id, n)) return { error: 'name_taken' };
  db.prepare('UPDATE lists SET name = ? WHERE id = ?').run(n, id);
  return { list: listOf(db, profile, id) };
}

export function removeList(db, profile, id) {
  const found = writableList(db, profile, id);
  if (found.error) return found;
  db.prepare('DELETE FROM lists WHERE id = ?').run(id);
  return { list: found.list };
}

const view = (t) => ({ id: t.id, listId: t.list_id, text: t.text, due: t.due, forId: t.for_id, done: t.done_at !== null, doneAt: t.done_at });

// One list's open to-dos (newest first) and its done ones (latest first), each paged.
export function listTodos(db, profile, id, { openPage = 0, donePage = 0 } = {}) {
  const l = listOf(db, profile, id);
  if (!l) return { error: 'not_found' };
  const page = (where, order, p) => {
    const total = db.prepare(`SELECT COUNT(*) AS n FROM todos WHERE list_id = ? AND ${where}`).get(id).n;
    const last = Math.max(0, Math.ceil(total / PAGE) - 1);
    const at = Number.isSafeInteger(p) && p > 0 ? Math.min(p, last) : 0;
    return { items: db.prepare(`SELECT * FROM todos WHERE list_id = ? AND ${where} ORDER BY ${order} LIMIT ? OFFSET ?`).all(id, PAGE, at * PAGE).map(view), page: at, size: PAGE, total };
  };
  return { list: l, open: page('done_at IS NULL', 'due IS NULL, due, id DESC', openPage), done: page('done_at IS NOT NULL', 'done_at DESC, id DESC', donePage) };
}

function forProblem(db, list, forId) {
  if (forId === null || forId === undefined) return { value: null };
  if (list.mine) return { error: 'bad_value' }; // your own list is only ever for you
  if (!Number.isSafeInteger(forId) || !db.prepare('SELECT 1 FROM members WHERE id = ?').get(forId)) return { error: 'bad_value' };
  return { value: forId };
}

export function addTodo(db, profile, listId, body, now = Date.now()) {
  const found = writableList(db, profile, listId);
  if (found.error) return found;
  const t = text(body.text, 80);
  if (!t) return { error: 'bad_text' };
  if (body.due != null && !dayOk(body.due)) return { error: 'bad_day' };
  const who = forProblem(db, found.list, body.forId);
  if (who.error) return who;
  if (db.prepare('SELECT COUNT(*) AS n FROM todos WHERE list_id = ?').get(listId).n >= MAX_TODOS) return { error: 'too_many' };
  const id = Number(db.prepare('INSERT INTO todos (list_id, text, due, for_id, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(listId, t, body.due ?? null, who.value, me(profile)?.id ?? null, now, now).lastInsertRowid);
  return { todo: view(db.prepare('SELECT * FROM todos WHERE id = ?').get(id)) };
}

function todoOf(db, profile, id) {
  const t = Number.isSafeInteger(id) ? db.prepare('SELECT * FROM todos WHERE id = ?').get(id) : undefined;
  const l = t && listOf(db, profile, t.list_id);
  return l ? { todo: t, list: l } : { error: 'not_found' };
}

// Changes text, day or who it's for. Only fields that are sent change.
export function updateTodo(db, profile, id, body, now = Date.now()) {
  const found = todoOf(db, profile, id);
  if (found.error) return found;
  if (!found.list.canWrite) return { error: 'read_only' };
  const next = { text: found.todo.text, due: found.todo.due, for_id: found.todo.for_id };
  if ('text' in body) { next.text = text(body.text, 80); if (!next.text) return { error: 'bad_text' }; }
  if ('due' in body) { if (body.due !== null && !dayOk(body.due)) return { error: 'bad_day' }; next.due = body.due; }
  if ('forId' in body) { const who = forProblem(db, found.list, body.forId); if (who.error) return who; next.for_id = who.value; }
  db.prepare('UPDATE todos SET text = ?, due = ?, for_id = ?, updated_at = ? WHERE id = ?').run(next.text, next.due, next.for_id, now, id);
  return { todo: view(db.prepare('SELECT * FROM todos WHERE id = ?').get(id)) };
}

export function setDone(db, profile, id, done, now = Date.now()) {
  if (typeof done !== 'boolean') return { error: 'bad_value' };
  const found = todoOf(db, profile, id);
  if (found.error) return found;
  const forMe = CHILD_TICKS_OWN_TODOS && found.todo.for_id !== null && found.todo.for_id === me(profile)?.id;
  if (!found.list.canWrite && !forMe) return { error: 'read_only' };
  db.prepare('UPDATE todos SET done_at = ?, updated_at = ? WHERE id = ?').run(done ? now : null, now, id);
  return { todo: view(db.prepare('SELECT * FROM todos WHERE id = ?').get(id)) };
}

export function removeTodo(db, profile, id) {
  const found = todoOf(db, profile, id);
  if (found.error) return found;
  if (!found.list.canWrite) return { error: 'read_only' };
  db.prepare('DELETE FROM todos WHERE id = ?').run(id);
  return { todo: view(found.todo) };
}

// The Today card: open to-dos due today or earlier, in lists this profile sees.
// A member sees what's for them or for anyone; the household screen sees everything that's due.
export function dueToday(db, profile, today) {
  if (!dayOk(today)) return { error: 'bad_day' };
  const lists = listsFor(db, profile);
  if (!lists.length) return { todos: [] };
  const m = me(profile);
  const byId = new Map(lists.map((l) => [l.id, l]));
  const rows = db.prepare(`SELECT * FROM todos WHERE done_at IS NULL AND due IS NOT NULL AND due <= ? AND list_id IN (${lists.map(() => '?').join(',')})
                           AND (? IS NULL OR for_id IS NULL OR for_id = ?) ORDER BY due, id LIMIT 200`).all(today, ...byId.keys(), m?.id ?? null, m?.id ?? null);
  return { todos: rows.map((t) => ({ ...view(t), list: byId.get(t.list_id).name, canTick: byId.get(t.list_id).canWrite || (CHILD_TICKS_OWN_TODOS && t.for_id !== null && t.for_id === m?.id) })) };
}
