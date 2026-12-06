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

// The lists this profile sees, each with whether it may change it. A linked list changes only once
// someone turned on "Edit here" for it; until then it's read-only for everyone.
export function listsFor(db, profile) {
  if (profile.kind === 'guest') return [];
  const m = me(profile);
  return db.prepare(`SELECT l.id, l.owner_id, l.name, l.account_id, l.writable, a.provider, (SELECT COUNT(*) FROM todos t WHERE t.list_id = l.id AND t.done_at IS NULL) AS open
                     FROM lists l LEFT JOIN accounts a ON a.id = l.account_id WHERE l.owner_id IS NULL OR l.owner_id = ? ORDER BY l.owner_id IS NOT NULL, l.created_at, l.id`).all(m?.id ?? -1)
    .map((l) => {
      const allowed = l.owner_id !== null || !isChild(profile) || CHILD_EDITS_HOUSEHOLD;
      const linked = l.account_id !== null;
      return { id: l.id, name: l.name, mine: l.owner_id !== null, open: l.open, linked, service: linked ? l.provider : null, canWrite: allowed && (!linked || !!l.writable) };
    });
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
// A linked list is renamed or unlinked where it was linked (Settings), not from the list itself.
function ownList(db, profile, id) {
  const found = writableList(db, profile, id);
  return found.list?.linked ? { error: 'linked' } : found;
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
  const found = ownList(db, profile, id);
  if (found.error) return found;
  const n = text(name, 24);
  if (!n) return { error: 'bad_name' };
  const owner = found.list.mine ? me(profile).id : null;
  if (db.prepare('SELECT 1 FROM lists WHERE owner_id IS ? AND id <> ? AND lower(name) = lower(?)').get(owner, id, n)) return { error: 'name_taken' };
  db.prepare('UPDATE lists SET name = ? WHERE id = ?').run(n, id);
  return { list: listOf(db, profile, id) };
}

export function removeList(db, profile, id) {
  const found = ownList(db, profile, id);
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
  if (list.mine || list.linked) return { error: 'bad_value' }; // your own list is only ever for you; the other app has no household members
  if (!Number.isSafeInteger(forId) || !db.prepare('SELECT 1 FROM members WHERE id = ?').get(forId)) return { error: 'bad_value' };
  return { value: forId };
}

// Each change is checked first (prepare…) and kept after (save…), so a linked list can be changed at its
// service in between: if the service refuses, nothing changes here. value holds only what changes.
export function prepareAddTodo(db, profile, listId, body) {
  const found = writableList(db, profile, listId);
  if (found.error) return found;
  const t = text(body.text, 80);
  if (!t) return { error: 'bad_text' };
  if (body.due != null && !dayOk(body.due)) return { error: 'bad_day' };
  const who = forProblem(db, found.list, body.forId);
  if (who.error) return who;
  if (db.prepare('SELECT COUNT(*) AS n FROM todos WHERE list_id = ?').get(listId).n >= MAX_TODOS) return { error: 'too_many' };
  return { list: found.list, value: { text: t, due: body.due ?? null, forId: who.value } };
}
export function saveAddTodo(db, profile, ready, remoteId = null, now = Date.now()) {
  const { list, value: v } = ready;
  const id = Number(db.prepare('INSERT INTO todos (list_id, text, due, for_id, created_by, created_at, updated_at, remote_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(list.id, v.text, v.due, v.forId, me(profile)?.id ?? null, now, now, remoteId).lastInsertRowid);
  return { todo: view(db.prepare('SELECT * FROM todos WHERE id = ?').get(id)) };
}

function todoOf(db, profile, id) {
  const t = Number.isSafeInteger(id) ? db.prepare('SELECT * FROM todos WHERE id = ?').get(id) : undefined;
  const l = t && listOf(db, profile, t.list_id);
  return l ? { todo: t, list: l } : { error: 'not_found' };
}

// Changes text, day or who it's for. Only fields that are sent change.
export function prepareUpdateTodo(db, profile, id, body) {
  const found = todoOf(db, profile, id);
  if (found.error) return found;
  if (!found.list.canWrite) return { error: 'read_only' };
  const value = {};
  if ('text' in body) { value.text = text(body.text, 80); if (!value.text) return { error: 'bad_text' }; }
  if ('due' in body) { if (body.due !== null && !dayOk(body.due)) return { error: 'bad_day' }; value.due = body.due; }
  if ('forId' in body) { const who = forProblem(db, found.list, body.forId); if (who.error) return who; value.forId = who.value; }
  return { ...found, value };
}
export function saveUpdateTodo(db, ready, now = Date.now()) {
  const { todo: t, value: v } = ready;
  db.prepare('UPDATE todos SET text = ?, due = ?, for_id = ?, updated_at = ? WHERE id = ?')
    .run(v.text ?? t.text, 'due' in v ? v.due : t.due, 'forId' in v ? v.forId : t.for_id, now, t.id);
  return { todo: view(db.prepare('SELECT * FROM todos WHERE id = ?').get(t.id)) };
}

export function prepareDone(db, profile, id, done) {
  if (typeof done !== 'boolean') return { error: 'bad_value' };
  const found = todoOf(db, profile, id);
  if (found.error) return found;
  const forMe = CHILD_TICKS_OWN_TODOS && found.todo.for_id !== null && found.todo.for_id === me(profile)?.id;
  if (!found.list.canWrite && !forMe) return { error: 'read_only' };
  return { ...found, value: { done } };
}
export function saveDone(db, ready, now = Date.now()) {
  db.prepare('UPDATE todos SET done_at = ?, updated_at = ? WHERE id = ?').run(ready.value.done ? now : null, now, ready.todo.id);
  return { todo: view(db.prepare('SELECT * FROM todos WHERE id = ?').get(ready.todo.id)) };
}

export function prepareRemoveTodo(db, profile, id) {
  const found = todoOf(db, profile, id);
  if (found.error) return found;
  if (!found.list.canWrite) return { error: 'read_only' };
  return { ...found, value: {} };
}
export function saveRemoveTodo(db, ready) {
  db.prepare('DELETE FROM todos WHERE id = ?').run(ready.todo.id);
  return { todo: view(ready.todo) };
}

// For lists kept only on the hub, check and keep in one step.
const both = (prepare, save) => (db, profile, ...args) => { const r = prepare(db, profile, ...args); return r.error ? r : save(db, r); };
export const addTodo = (db, profile, listId, body, now = Date.now()) => { const r = prepareAddTodo(db, profile, listId, body); return r.error ? r : saveAddTodo(db, profile, r, null, now); };
export const updateTodo = both(prepareUpdateTodo, saveUpdateTodo);
export const setDone = both(prepareDone, saveDone);
export const removeTodo = both(prepareRemoveTodo, saveRemoveTodo);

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
