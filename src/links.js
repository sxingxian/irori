// Calendars linked from outside by their published ICS link (Google's secret address, Outlook's published
// calendar, iCloud's public calendar). Read-only. The link is a password in all but name, so it is sealed
// in the vault and never sent back to a screen.
import { cleanLink, fetchText } from './fetchsafe.js';
import { readIcs } from './ics.js';

const MAX_LINKS = 10; // per owner: the household, or one member
export const SYNC_MS = 5 * 60_000;
const BAD_CHARS = /[\p{Cc}\p{Cf}\u2028\u2029]/u;
export const HOME_TZ = process.env.IRORI_TZ || Intl.DateTimeFormat().resolvedOptions().timeZone;

const SYNC_ERROR = { BAD_LINK: 'link_refused', PRIVATE_ADDRESS: 'link_refused', BAD_STATUS: 'link_unreachable', TIMEOUT: 'link_unreachable', TOO_LARGE: 'link_too_large', REDIRECTS: 'link_unreachable', ENOTFOUND: 'link_unreachable', ECONNREFUSED: 'link_unreachable', ECONNRESET: 'link_unreachable' };

export function createLinks(db, vault, { fetch = fetchText, tz = HOME_TZ, now = () => Date.now() } = {}) {
  const secret = (id) => `ics:${id}`;
  const dayIn = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date(ms));
  // Linked events are kept from a month back to about a year ahead, refreshed on every sync.
  const span = () => ({ from: dayIn(now() - 31 * 86_400_000), to: dayIn(now() + 400 * 86_400_000) });

  const ownerArg = (owner) => (owner === 'home' ? null : owner);
  function list(owner) {
    return db.prepare(`SELECT c.id, c.name, c.shared, c.synced_at, c.sync_error, (SELECT COUNT(*) FROM events e WHERE e.calendar_id = c.id) AS count
                       FROM calendars c WHERE c.kind = 'ics' AND c.owner_id IS ? ORDER BY c.id`).all(ownerArg(owner))
      .map((c) => ({ id: c.id, name: c.name, shared: !!c.shared, syncedAt: c.synced_at, error: c.sync_error, count: c.count }));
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
      for (const e of events) add.run(id, e.day, e.time, e.name, e.place, t, t);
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
    if (db.prepare("SELECT COUNT(*) AS n FROM calendars WHERE kind = 'ics' AND owner_id IS ?").get(ownerArg(owner)).n >= MAX_LINKS) return { error: 'too_many_links' };
    const got = await pull(link, null);
    if (got.error) return { error: got.error };
    const { lastInsertRowid } = db.prepare("INSERT INTO calendars (owner_id, kind, name) VALUES (?, 'ics', ?)").run(ownerArg(owner), label);
    const id = Number(lastInsertRowid);
    vault.set(secret(id), link);
    store(id, got.events, got.etag);
    return { link: list(owner).find((c) => c.id === id) };
  }

  function owned(owner, id) {
    return Number.isSafeInteger(id) ? db.prepare("SELECT * FROM calendars WHERE id = ? AND kind = 'ics' AND owner_id IS ?").get(id, ownerArg(owner)) : undefined;
  }

  function remove(owner, id) {
    const c = owned(owner, id);
    if (!c) return { error: 'not_found' };
    db.prepare('DELETE FROM calendars WHERE id = ?').run(id);
    vault.remove(secret(id));
    return { link: { id, name: c.name } };
  }

  async function sync(id) {
    const c = db.prepare("SELECT * FROM calendars WHERE id = ? AND kind = 'ics'").get(id);
    if (!c) return { error: 'not_found' };
    if (vault.locked) { db.prepare('UPDATE calendars SET sync_error = ? WHERE id = ?').run('vault_locked', id); return { error: 'vault_locked' }; }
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
    try { for (const { id } of db.prepare("SELECT id FROM calendars WHERE kind = 'ics' ORDER BY id").all()) await sync(id); } finally { running = false; }
  }

  return { list, add, remove, sync: (owner, id) => (owned(owner, id) ? sync(id) : { error: 'not_found' }), syncAll };
}
