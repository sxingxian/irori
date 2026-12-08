// To-do lists linked from outside (Microsoft To Do, Google Tasks and Notion databases). Each picked list becomes a two-way copy on the
// hub: refreshed every 5 minutes, and changes made on the hub are made there first.
import { createMicrosoftTodo } from './microsoft.js';
import { createNotion } from './notion.js';
import { createGoogleTasks } from './google.js';
import { HOME_TZ } from './links.js';
import { clean, createLinked } from './linked.js';

const MAX_TODOS = 500; // per list: every open to-do first, then the latest done ones

// A name already used by the owner gets a number, so lists stay easy to tell apart.
function freeName(db, owner, name) {
  const taken = new Set(db.prepare('SELECT lower(name) AS n FROM lists WHERE owner_id IS ?').all(owner).map((r) => r.n));
  const base = clean(name).slice(0, 21) || 'Tasks';
  for (let i = 1; ; i++) { const n = i === 1 ? base : `${base} ${i}`; if (!taken.has(n.toLowerCase())) return n; }
}

const LISTS = {
  table: 'lists',
  suffix: 'todo',
  max: 12, // per owner, the same limit as lists made on the hub, which they count towards
  countAll: true,
  countSql: 'SELECT COUNT(*) FROM todos t WHERE t.list_id = c.id',
  tooMany: 'too_many_lists',
  pickError: 'pick_a_list',
  insert: (db, owner, name, t, accountId, remoteId) => Number(db.prepare('INSERT INTO lists (owner_id, name, created_at, account_id, remote_id) VALUES (?, ?, ?, ?, ?)')
    .run(owner, freeName(db, owner, name), t, accountId, remoteId).lastInsertRowid),
  // Matches by the task's id there, so a to-do keeps its id on the hub from one sync to the next.
  store(db, id, tasks, t) {
    const open = tasks.filter((x) => x.doneAt === null);
    const done = tasks.filter((x) => x.doneAt !== null).sort((a, b) => b.doneAt - a.doneAt);
    db.prepare('DELETE FROM todos WHERE list_id = ? AND remote_id IS NULL').run(id); // never reached the service
    const have = new Map(db.prepare('SELECT id, remote_id FROM todos WHERE list_id = ?').all(id).map((r) => [r.remote_id, r.id]));
    const update = db.prepare('UPDATE todos SET text = ?, due = ?, done_at = ?, updated_at = ? WHERE id = ?');
    const add = db.prepare('INSERT INTO todos (list_id, text, due, done_at, created_at, updated_at, remote_id) VALUES (?, ?, ?, ?, ?, ?, ?)');
    for (const x of [...open, ...done].slice(0, MAX_TODOS)) {
      const row = [clean(x.text).slice(0, 80) || 'To-do', x.due, x.doneAt === null ? null : x.doneAt || t];
      const at = have.get(x.remoteId);
      if (at) { update.run(...row, t, at); have.delete(x.remoteId); } else add.run(id, ...row, t, t, x.remoteId.slice(0, 1024));
    }
    const gone = db.prepare('DELETE FROM todos WHERE id = ?');
    for (const rowId of have.values()) gone.run(rowId); // removed there
  },
};

export function createListLinks(db, vault, { tz = HOME_TZ, now = () => Date.now(), providers = { microsoft: createMicrosoftTodo(vault), google: createGoogleTasks(vault), notion: createNotion() } } = {}) {
  const linked = createLinked(db, vault, LISTS, { tz, now, providers });
  // Ticking is a change like any other at the service.
  const writeTodo = (listId, action, taskId, value) => linked.write(listId, action === 'done' ? 'update' : action, taskId, value);
  return { ...linked, writeTodo };
}
