// To-do lists linked from outside (Microsoft To Do first). Each picked list becomes a copy on the hub,
// refreshed every 5 minutes. It's read-only until someone turns on "Edit here", which needs the account
// to sign in again and give edit permission. Then changes made on the hub are made there first.
import { createMicrosoftTodo } from './microsoft.js';
import { HOME_TZ } from './links.js';

const MAX_LISTS = 12; // per owner, the same limit as lists made on the hub, which they count towards
const MAX_TODOS = 500; // per list: every open to-do first, then the latest done ones
const clean = (v) => String(v ?? '').replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ').replace(/\s+/g, ' ').trim();
const KNOWN = ['signin_expired', 'bad_app_key', 'no_app_key', 'vault_locked'];

export function createListLinks(db, vault, { tz = HOME_TZ, now = () => Date.now(), providers = { microsoft: createMicrosoftTodo(vault) } } = {}) {
  const token = (accountId) => `oauth:${accountId}`;
  const ownerArg = (owner) => (owner === 'home' ? null : owner);
  // Accounts for lists are kept apart from calendar ones: they were given other permissions.
  const kindOf = (provider) => `${provider}_todo`;
  const serviceOf = (kind) => kind.replace(/_todo$/, '');

  function list(owner) {
    return db.prepare(`SELECT l.id, l.name, l.writable, l.synced_at, l.sync_error, a.provider, a.label, a.can_write, (SELECT COUNT(*) FROM todos t WHERE t.list_id = l.id) AS count
                       FROM lists l JOIN accounts a ON a.id = l.account_id WHERE l.owner_id IS ? ORDER BY a.id, l.id`).all(ownerArg(owner))
      .map((l) => ({ id: l.id, kind: serviceOf(l.provider), name: l.name, account: l.label, writable: !!l.writable, canWrite: !!l.can_write, syncedAt: l.synced_at, error: l.sync_error, count: l.count }));
  }

  const owned = (owner, id) => (Number.isSafeInteger(id) ? db.prepare('SELECT * FROM lists WHERE id = ? AND account_id IS NOT NULL AND owner_id IS ?').get(id, ownerArg(owner)) : undefined);
  const accountOf = (l) => db.prepare('SELECT * FROM accounts WHERE id = ?').get(l.account_id);
  // A new refresh token from the service replaces the old one, unless the account went away meanwhile.
  const keep = (accountId, refresh) => { if (refresh && db.prepare('SELECT 1 FROM accounts WHERE id = ?').get(accountId)) vault.set(token(accountId), refresh); };

  // A name already used by the owner gets a number, so lists stay easy to tell apart.
  function freeName(owner, name) {
    const taken = new Set(db.prepare('SELECT lower(name) AS n FROM lists WHERE owner_id IS ?').all(ownerArg(owner)).map((r) => r.n));
    const base = clean(name).slice(0, 21) || 'Tasks';
    for (let i = 1; ; i++) { const n = i === 1 ? base : `${base} ${i}`; if (!taken.has(n.toLowerCase())) return n; }
  }

  async function addAccount({ provider, owner, flowId, remoteIds }) {
    const p = providers[provider];
    if (!p) return { error: 'not_found' };
    if (vault.locked) return { error: 'vault_locked' };
    if (!Array.isArray(remoteIds) || !remoteIds.length || remoteIds.length > MAX_LISTS || !remoteIds.every((r) => typeof r === 'string')) return { error: 'pick_a_list' };
    if (db.prepare('SELECT COUNT(*) AS n FROM lists WHERE owner_id IS ?').get(ownerArg(owner)).n + remoteIds.length > MAX_LISTS) return { error: 'too_many_lists' };
    const done = typeof flowId === 'string' ? p.take(flowId, owner) : null;
    if (!done) return { error: 'flow_expired' };
    const picked = done.calendars.filter((c) => remoteIds.includes(c.remoteId));
    if (!picked.length) return { error: 'pick_a_list' };
    const t = now();
    const accountId = Number(db.prepare('INSERT INTO accounts (owner_id, provider, label, created_at) VALUES (?, ?, ?, ?)').run(ownerArg(owner), kindOf(provider), done.email, t).lastInsertRowid);
    vault.set(token(accountId), done.refresh);
    const ids = picked.map((c) => Number(db.prepare('INSERT INTO lists (owner_id, name, created_at, account_id, remote_id) VALUES (?, ?, ?, ?, ?)').run(ownerArg(owner), freeName(owner, c.name), t, accountId, c.remoteId).lastInsertRowid));
    for (const id of ids) await sync(id);
    return { account: done.email, added: ids.length };
  }

  // Unlinking the last list of an account signs the hub out of it (Microsoft has no revoke; the token is deleted).
  async function remove(owner, id) {
    const l = owned(owner, id);
    if (!l) return { error: 'not_found' };
    const a = accountOf(l);
    db.prepare('DELETE FROM lists WHERE id = ?').run(id);
    if (!db.prepare('SELECT 1 FROM lists WHERE account_id = ?').get(a.id)) {
      const refresh = vault.locked ? null : vault.get(token(a.id));
      db.prepare('DELETE FROM accounts WHERE id = ?').run(a.id);
      vault.remove(token(a.id));
      if (refresh) await providers[serviceOf(a.provider)]?.revoke(refresh);
    }
    return { link: { id, name: l.name } };
  }

  // "Edit here", per list. Turning it on needs an account that gave edit permission (allowWrite).
  function setWritable(owner, id, on) {
    const l = owned(owner, id);
    if (!l) return { error: 'not_found' };
    if (on && !accountOf(l).can_write) return { error: 'needs_write_signin' };
    db.prepare('UPDATE lists SET writable = ? WHERE id = ?').run(on ? 1 : 0, id);
    return { link: { id, name: l.name } };
  }

  // The second sign-in must be the same account, must have asked for edit permission, and must still have the list.
  async function allowWrite({ provider, owner, flowId, listId }) {
    const p = providers[provider];
    const l = p && owned(owner, listId);
    const a = l && accountOf(l);
    if (!a || a.provider !== kindOf(provider)) return { error: 'not_found' };
    if (vault.locked) return { error: 'vault_locked' };
    const done = typeof flowId === 'string' ? p.take(flowId, owner) : null;
    if (!done || !done.write) return { error: 'flow_expired' };
    if (done.email !== a.label || !done.calendars.some((x) => x.remoteId === l.remote_id)) return { error: 'wrong_account' };
    vault.set(token(a.id), done.refresh);
    db.prepare('UPDATE accounts SET can_write = 1 WHERE id = ?').run(a.id);
    db.prepare('UPDATE lists SET writable = 1 WHERE id = ?').run(l.id);
    return { link: { id: l.id, name: l.name }, account: a.label };
  }

  // Makes one change at the service of a linked list: add, update, done or remove. Returns the task's id there.
  async function writeTodo(listId, action, taskId, value) {
    const l = db.prepare('SELECT l.*, a.can_write, a.provider FROM lists l JOIN accounts a ON a.id = l.account_id WHERE l.id = ?').get(listId);
    if (!l || !l.writable || !l.can_write) return { error: 'read_only' };
    if (action !== 'add' && !taskId) return { error: 'read_only' };
    if (vault.locked) return { error: 'vault_locked' };
    const refresh = vault.get(token(l.account_id));
    if (!refresh) return { error: 'signin_expired' };
    const service = serviceOf(l.provider);
    try {
      const r = await providers[service].write(refresh, action === 'done' ? 'update' : action, l.remote_id, taskId, value, tz);
      keep(l.account_id, r.refresh);
      return { remoteId: r.remoteId };
    } catch (err) {
      return { error: [...KNOWN, 'no_write_access'].includes(err.code) ? err.code : `${service}_unreachable` };
    }
  }

  // Matches by the task's id there, so a to-do keeps its id on the hub from one sync to the next.
  function store(id, tasks) {
    const open = tasks.filter((x) => x.doneAt === null);
    const done = tasks.filter((x) => x.doneAt !== null).sort((a, b) => b.doneAt - a.doneAt);
    const kept = [...open, ...done].slice(0, MAX_TODOS);
    const t = now();
    db.exec('BEGIN');
    try {
      db.prepare('DELETE FROM todos WHERE list_id = ? AND remote_id IS NULL').run(id); // never reached the service
      const have = new Map(db.prepare('SELECT id, remote_id FROM todos WHERE list_id = ?').all(id).map((r) => [r.remote_id, r.id]));
      const update = db.prepare('UPDATE todos SET text = ?, due = ?, done_at = ?, updated_at = ? WHERE id = ?');
      const add = db.prepare('INSERT INTO todos (list_id, text, due, done_at, created_at, updated_at, remote_id) VALUES (?, ?, ?, ?, ?, ?, ?)');
      for (const x of kept) {
        const row = [clean(x.text).slice(0, 80) || 'To-do', x.due, x.doneAt === null ? null : x.doneAt || t];
        const at = have.get(x.remoteId);
        if (at) { update.run(...row, t, at); have.delete(x.remoteId); } else add.run(id, ...row, t, t, x.remoteId.slice(0, 1024));
      }
      const gone = db.prepare('DELETE FROM todos WHERE id = ?');
      for (const rowId of have.values()) gone.run(rowId); // removed there
      db.prepare('UPDATE lists SET synced_at = ?, sync_error = NULL WHERE id = ?').run(t, id);
      db.exec('COMMIT');
    } catch (err) { db.exec('ROLLBACK'); throw err; }
  }

  async function sync(id) {
    const l = db.prepare('SELECT l.*, a.provider, a.can_write FROM lists l JOIN accounts a ON a.id = l.account_id WHERE l.id = ?').get(id);
    if (!l) return { error: 'not_found' };
    const service = serviceOf(l.provider);
    const failed = (code) => { db.prepare('UPDATE lists SET sync_error = ? WHERE id = ?').run(code, id); return { error: code }; };
    if (vault.locked) return failed('vault_locked');
    const refresh = vault.get(token(l.account_id));
    if (!refresh) return failed('signin_expired');
    let got;
    try {
      got = await providers[service].events(refresh, l.remote_id, null, tz, !!l.can_write);
      keep(l.account_id, got.refresh);
    } catch (err) {
      if (!db.prepare('SELECT 1 FROM lists WHERE id = ?').get(id)) return { error: 'not_found' };
      return failed(KNOWN.includes(err.code) ? err.code : `${service}_unreachable`);
    }
    if (!db.prepare('SELECT 1 FROM lists WHERE id = ?').get(id)) return { error: 'not_found' }; // unlinked while fetching
    store(id, got.events);
    return { ok: true };
  }

  // One list at a time, so a slow service never piles up requests.
  let running = false;
  async function syncAll() {
    if (running) return;
    running = true;
    try {
      for (const { id } of db.prepare('SELECT id FROM lists WHERE account_id IS NOT NULL ORDER BY id').all()) await sync(id);
    } finally { running = false; }
  }

  return { list, addAccount, remove, providers, setWritable, allowWrite, writeTodo, sync: (owner, id) => (owned(owner, id) ? sync(id) : { error: 'not_found' }), syncAll };
}
