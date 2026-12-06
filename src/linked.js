// What linked lists and linked notes share: an outside account signed in with a code, some picked
// collections of it (To Do lists, OneNote sections) kept as copies on the hub, refreshed one at a time,
// and signing out of the account when its last collection is unlinked.
//
// A kind says where its collections live and how their items are kept:
//   table   the collections' table (owner_id, name, account_id, remote_id, synced_at, sync_error)
//   suffix  accounts of this kind are '<provider>_<suffix>', kept apart from calendar accounts,
//           since they were given other permissions
//   max, countSql, tooMany, pickError  how many collections an owner may have, and the errors
//   insert(db, owner, name, t, accountId, remoteId) -> id   makes one collection
//   known(db, id) -> anything the provider needs to fetch less (passed as its span)
//   store(db, id, items, t)   keeps the fetched items, inside a transaction
export const clean = (v) => String(v ?? '').replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ').replace(/\s+/g, ' ').trim();
const KNOWN = ['signin_expired', 'bad_app_key', 'no_app_key', 'vault_locked'];

export function createLinked(db, vault, kind, { tz, now, providers }) {
  const { table } = kind;
  const token = (accountId) => `oauth:${accountId}`;
  const ownerArg = (owner) => (owner === 'home' ? null : owner);
  const kindOf = (provider) => `${provider}_${kind.suffix}`;
  const serviceOf = (k) => k.slice(0, -kind.suffix.length - 1);

  function list(owner) {
    return db.prepare(`SELECT c.id, c.name, c.synced_at, c.sync_error, a.provider, a.label, (${kind.countSql}) AS count
                       FROM ${table} c JOIN accounts a ON a.id = c.account_id WHERE c.owner_id IS ? AND c.account_id IS NOT NULL ORDER BY a.id, c.id`).all(ownerArg(owner))
      .map((c) => ({ id: c.id, kind: serviceOf(c.provider), name: c.name, account: c.label, syncedAt: c.synced_at, error: c.sync_error, count: c.count }));
  }

  const owned = (owner, id) => (Number.isSafeInteger(id) ? db.prepare(`SELECT * FROM ${table} WHERE id = ? AND account_id IS NOT NULL AND owner_id IS ?`).get(id, ownerArg(owner)) : undefined);
  const withAccount = (id) => db.prepare(`SELECT c.*, a.provider FROM ${table} c JOIN accounts a ON a.id = c.account_id WHERE c.id = ?`).get(id);
  const alive = (id) => !!db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(id);
  // A new refresh token from the service replaces the old one, unless the account went away meanwhile.
  const keep = (accountId, refresh) => { if (refresh && db.prepare('SELECT 1 FROM accounts WHERE id = ?').get(accountId)) vault.set(token(accountId), refresh); };
  // A service may name its own problems (notion_not_shared); anything else is "couldn't reach it".
  const problem = (err, service, more = []) => ([...KNOWN, ...more].includes(err.code) || String(err.code).startsWith(`${service}_`) ? err.code : `${service}_unreachable`);

  async function addAccount({ provider, owner, flowId, remoteIds }) {
    const p = providers[provider];
    if (!p) return { error: 'not_found' };
    if (vault.locked) return { error: 'vault_locked' };
    if (!Array.isArray(remoteIds) || !remoteIds.length || remoteIds.length > kind.max || !remoteIds.every((r) => typeof r === 'string')) return { error: kind.pickError };
    if (db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE owner_id IS ?${kind.countAll ? '' : ' AND account_id IS NOT NULL'}`).get(ownerArg(owner)).n + remoteIds.length > kind.max) return { error: kind.tooMany };
    const done = typeof flowId === 'string' ? p.take(flowId, owner) : null;
    if (!done) return { error: 'flow_expired' };
    const picked = done.calendars.filter((c) => remoteIds.includes(c.remoteId));
    if (!picked.length) return { error: kind.pickError };
    const t = now();
    const accountId = Number(db.prepare('INSERT INTO accounts (owner_id, provider, label, created_at) VALUES (?, ?, ?, ?)').run(ownerArg(owner), kindOf(provider), done.email, t).lastInsertRowid);
    vault.set(token(accountId), done.refresh);
    const ids = picked.map((c) => kind.insert(db, ownerArg(owner), c.name, t, accountId, c.remoteId));
    for (const id of ids) await sync(id);
    return { account: done.email, added: ids.length };
  }

  // Unlinking the last collection of an account signs the hub out of it (Microsoft has no revoke; the token is deleted).
  async function remove(owner, id) {
    const c = owned(owner, id);
    if (!c) return { error: 'not_found' };
    const a = db.prepare('SELECT * FROM accounts WHERE id = ?').get(c.account_id);
    db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(id);
    if (!db.prepare(`SELECT 1 FROM ${table} WHERE account_id = ?`).get(a.id)) {
      const refresh = vault.locked ? null : vault.get(token(a.id));
      db.prepare('DELETE FROM accounts WHERE id = ?').run(a.id);
      vault.remove(token(a.id));
      if (refresh) await providers[serviceOf(a.provider)]?.revoke(refresh);
    }
    return { link: { id, name: c.name } };
  }

  // Makes one change at the service of a collection. Returns the item's id there.
  async function write(id, action, itemId, value) {
    const c = withAccount(id);
    if (!c) return { error: 'not_found' };
    if (action !== 'add' && !itemId) return { error: 'read_only' };
    if (vault.locked) return { error: 'vault_locked' };
    const refresh = vault.get(token(c.account_id));
    if (!refresh) return { error: 'signin_expired' };
    const service = serviceOf(c.provider);
    try {
      const r = await providers[service].write(refresh, action, c.remote_id, itemId, value, tz);
      keep(c.account_id, r.refresh);
      return { remoteId: r.remoteId };
    } catch (err) {
      return { error: problem(err, service, ['no_write_access']) };
    }
  }

  async function sync(id) {
    const c = withAccount(id);
    if (!c) return { error: 'not_found' };
    const service = serviceOf(c.provider);
    const failed = (code) => { db.prepare(`UPDATE ${table} SET sync_error = ? WHERE id = ?`).run(code, id); return { error: code }; };
    if (vault.locked) return failed('vault_locked');
    const refresh = vault.get(token(c.account_id));
    if (!refresh) return failed('signin_expired');
    let got;
    try {
      got = await providers[service].events(refresh, c.remote_id, kind.known?.(db, id) ?? null, tz, true);
      keep(c.account_id, got.refresh);
    } catch (err) {
      return alive(id) ? failed(problem(err, service)) : { error: 'not_found' };
    }
    if (!alive(id)) return { error: 'not_found' }; // unlinked while fetching
    const t = now();
    db.exec('BEGIN');
    try {
      kind.store(db, id, got.events, t);
      db.prepare(`UPDATE ${table} SET synced_at = ?, sync_error = NULL WHERE id = ?`).run(t, id);
      db.exec('COMMIT');
    } catch (err) { db.exec('ROLLBACK'); throw err; }
    return { ok: true };
  }

  // One collection at a time, so a slow service never piles up requests.
  let running = false;
  async function syncAll() {
    if (running) return;
    running = true;
    try {
      for (const { id } of db.prepare(`SELECT id FROM ${table} WHERE account_id IS NOT NULL ORDER BY id`).all()) await sync(id);
    } finally { running = false; }
  }

  return { list, addAccount, remove, providers, write, sync: (owner, id) => (owned(owner, id) ? sync(id) : { error: 'not_found' }), syncAll };
}
