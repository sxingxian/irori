// Calendars linked from outside by their published ICS link (Google's secret address, Outlook's published
// calendar, iCloud's public calendar). Read-only. The link is a password in all but name, so it is sealed
// in the vault and never sent back to a screen.
import { cleanLink, fetchText } from './fetchsafe.js';
import { readIcs } from './ics.js';
import { createGoogle } from './google.js';
import { createMicrosoft } from './microsoft.js';

const MAX_LINKS = 10; // per owner: the household, or one member
export const SYNC_MS = 5 * 60_000;
const BAD_CHARS = /[\p{Cc}\p{Cf}\u2028\u2029]/u;
// Text from outside loses control and direction characters before it is kept.
const clean = (v) => String(v ?? '').replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ').replace(/\s+/g, ' ').trim();
export const HOME_TZ = process.env.IRORI_TZ || Intl.DateTimeFormat().resolvedOptions().timeZone;

const LINKED = "c.kind IN ('ics', 'google', 'microsoft')";
const SYNC_ERROR = { BAD_LINK: 'link_refused', PRIVATE_ADDRESS: 'link_refused', BAD_STATUS: 'link_unreachable', TIMEOUT: 'link_unreachable', TOO_LARGE: 'link_too_large', REDIRECTS: 'link_unreachable', ENOTFOUND: 'link_unreachable', ECONNREFUSED: 'link_unreachable', ECONNRESET: 'link_unreachable' };

export function createLinks(db, vault, { fetch = fetchText, tz = HOME_TZ, now = () => Date.now(), providers = { google: createGoogle(vault), microsoft: createMicrosoft(vault) } } = {}) {
  const secret = (id) => `ics:${id}`;
  const token = (accountId) => `oauth:${accountId}`;
  const dayIn = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date(ms));
  // Linked events are kept from a month back to about a year ahead, refreshed on every sync.
  const span = () => ({ from: dayIn(now() - 31 * 86_400_000), to: dayIn(now() + 400 * 86_400_000) });

  const ownerArg = (owner) => (owner === 'home' ? null : owner);
  function list(owner) {
    return db.prepare(`SELECT c.id, c.kind, c.name, c.shared, c.synced_at, c.sync_error, a.label AS account, (SELECT COUNT(*) FROM events e WHERE e.calendar_id = c.id) AS count
                       FROM calendars c LEFT JOIN accounts a ON a.id = c.account_id WHERE ${LINKED} AND c.owner_id IS ? ORDER BY c.kind, a.id, c.id`).all(ownerArg(owner))
      .map((c) => ({ id: c.id, kind: c.kind, name: c.name, account: c.account ?? null, shared: !!c.shared, syncedAt: c.synced_at, error: c.sync_error, count: c.count }));
  }

  async function pull(link, etag) {
    try {
      const r = await fetch(link, { etag });
      if (r.notModified) return { notModified: true };
      const parsed = readIcs(r.text, { ...span(), homeTz: tz });
      return parsed.error ? { error: parsed.error } : { events: parsed.events, etag: r.etag };
    } catch (err) {
      return { error: SYNC_ERROR[err.code] ?? 'link_unreachable' };
    }
  }

  function store(id, events, etag) {
    const t = now();
    db.exec('BEGIN');
    try {
      db.prepare('DELETE FROM events WHERE calendar_id = ?').run(id);
      const add = db.prepare('INSERT INTO events (calendar_id, day, time, name, place, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
      for (const e of events) add.run(id, e.day, e.time, clean(e.name).slice(0, 80) || 'Busy', clean(e.place).slice(0, 60), t, t);
      db.prepare('UPDATE calendars SET synced_at = ?, sync_error = NULL, etag = ? WHERE id = ?').run(t, etag ?? null, id);
      db.exec('COMMIT');
    } catch (err) { db.exec('ROLLBACK'); throw err; }
  }

  // The link is checked by fetching it once before anything is saved.
  async function add({ owner, name, url }) {
    if (vault.locked) return { error: 'vault_locked' };
    const label = typeof name === 'string' ? name.trim() : '';
    if (!label || label.length > 40 || BAD_CHARS.test(label)) return { error: 'bad_name' };
    const link = cleanLink(url);
    if (!link) return { error: 'link_refused' };
    if (full(owner)) return { error: 'too_many_links' };
    const got = await pull(link, null);
    if (got.error) return { error: got.error };
    const { lastInsertRowid } = db.prepare("INSERT INTO calendars (owner_id, kind, name) VALUES (?, 'ics', ?)").run(ownerArg(owner), label);
    const id = Number(lastInsertRowid);
    vault.set(secret(id), link);
    store(id, got.events, got.etag);
    return { link: list(owner).find((c) => c.id === id) };
  }

  const full = (owner, adding = 1) => db.prepare(`SELECT COUNT(*) AS n FROM calendars c WHERE ${LINKED} AND c.owner_id IS ?`).get(ownerArg(owner)).n + adding > MAX_LINKS;

  function owned(owner, id) {
    return Number.isSafeInteger(id) ? db.prepare(`SELECT * FROM calendars c WHERE c.id = ? AND ${LINKED} AND c.owner_id IS ?`).get(id, ownerArg(owner)) : undefined;
  }

  // Removing the last calendar of a signed-in account signs the hub out of that account too.
  async function remove(owner, id) {
    const c = owned(owner, id);
    if (!c) return { error: 'not_found' };
    db.prepare('DELETE FROM calendars WHERE id = ?').run(id);
    if (c.kind === 'ics') vault.remove(secret(id));
    if (c.account_id && !db.prepare('SELECT 1 FROM calendars WHERE account_id = ?').get(c.account_id)) {
      const refresh = vault.locked ? null : vault.get(token(c.account_id));
      db.prepare('DELETE FROM accounts WHERE id = ?').run(c.account_id);
      vault.remove(token(c.account_id));
      if (refresh) await providers[c.kind]?.revoke(refresh);
    }
    return { link: { id, name: c.name } };
  }

  // Finishing a sign-in: the picked calendars become linked calendars of this owner.
  async function addAccount({ provider, owner, flowId, remoteIds }) {
    const p = providers[provider];
    if (!p) return { error: 'not_found' };
    if (vault.locked) return { error: 'vault_locked' };
    if (!Array.isArray(remoteIds) || !remoteIds.length || remoteIds.length > MAX_LINKS || !remoteIds.every((r) => typeof r === 'string')) return { error: 'pick_a_calendar' };
    if (full(owner, remoteIds.length)) return { error: 'too_many_links' };
    const done = typeof flowId === 'string' ? p.take(flowId, owner) : null;
    if (!done) return { error: 'flow_expired' };
    const picked = done.calendars.filter((c) => remoteIds.includes(c.remoteId));
    if (!picked.length) { await p.revoke(done.refresh); return { error: 'pick_a_calendar' }; }
    const t = now();
    const accountId = Number(db.prepare('INSERT INTO accounts (owner_id, provider, label, created_at) VALUES (?, ?, ?, ?)').run(ownerArg(owner), provider, done.email, t).lastInsertRowid);
    vault.set(token(accountId), done.refresh);
    const ids = picked.map((c) => Number(db.prepare('INSERT INTO calendars (owner_id, kind, name, account_id, remote_id) VALUES (?, ?, ?, ?, ?)').run(ownerArg(owner), provider, c.name, accountId, c.remoteId).lastInsertRowid));
    for (const id of ids) await sync(id);
    return { account: done.email, added: ids.length };
  }

  async function pullAccount(c) {
    const refresh = vault.get(token(c.account_id));
    if (!refresh) return { error: 'signin_expired' };
    try {
      const got = await providers[c.kind].events(refresh, c.remote_id, span(), tz);
      // Microsoft hands out a new refresh token with each use; the newest one is kept.
      if (got.refresh && db.prepare('SELECT 1 FROM accounts WHERE id = ?').get(c.account_id)) vault.set(token(c.account_id), got.refresh);
      return { events: got.events };
    } catch (err) {
      return { error: ['signin_expired', 'bad_app_key', 'no_app_key', 'vault_locked'].includes(err.code) ? err.code : `${c.kind}_unreachable` };
    }
  }

  // Sealed links and tokens whose calendar or account is gone (a member was removed) are deleted.
  function prune() {
    for (const { name } of db.prepare("SELECT name FROM secrets WHERE name LIKE 'ics:%' OR name LIKE 'oauth:%'").all()) {
      const [kind, id] = name.split(':');
      const alive = kind === 'ics' ? db.prepare("SELECT 1 FROM calendars WHERE id = ? AND kind = 'ics'").get(Number(id)) : db.prepare('SELECT 1 FROM accounts WHERE id = ?').get(Number(id));
      if (!alive) vault.remove(name);
    }
  }

  async function sync(id) {
    const c = db.prepare(`SELECT * FROM calendars c WHERE c.id = ? AND ${LINKED}`).get(id);
    if (!c) return { error: 'not_found' };
    if (vault.locked) { db.prepare('UPDATE calendars SET sync_error = ? WHERE id = ?').run('vault_locked', id); return { error: 'vault_locked' }; }
    if (c.kind !== 'ics') {
      const got = await pullAccount(c);
      if (!db.prepare('SELECT 1 FROM calendars WHERE id = ?').get(id)) return { error: 'not_found' };
      if (got.error) { db.prepare('UPDATE calendars SET sync_error = ? WHERE id = ?').run(got.error, id); return { error: got.error }; }
      store(id, got.events, null);
      return { ok: true };
    }
    const link = vault.get(secret(id));
    // Once a day the whole feed is read again even if unchanged, so the year ahead keeps moving forward.
    const fresh = c.synced_at && now() - c.synced_at < 86_400_000;
    const got = link ? await pull(link, fresh ? c.etag : null) : { error: 'link_refused' };
    if (!db.prepare('SELECT 1 FROM calendars WHERE id = ?').get(id)) return { error: 'not_found' }; // removed while fetching
    if (got.error) { db.prepare('UPDATE calendars SET sync_error = ? WHERE id = ?').run(got.error, id); return { error: got.error }; }
    if (got.notModified) db.prepare('UPDATE calendars SET synced_at = ?, sync_error = NULL WHERE id = ?').run(now(), id);
    else store(id, got.events, got.etag);
    return { ok: true };
  }

  // One link at a time, so a slow calendar server never piles up requests.
  let running = false;
  async function syncAll() {
    if (running) return;
    running = true;
    try {
      prune();
      for (const { id } of db.prepare(`SELECT id FROM calendars c WHERE ${LINKED} ORDER BY id`).all()) await sync(id);
    } finally { running = false; }
  }

  return { list, add, addAccount, remove, providers, sync: (owner, id) => (owned(owner, id) ? sync(id) : { error: 'not_found' }), syncAll };
}
