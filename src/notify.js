// Notices on the hub's own screens: the one channel that never leaves the house. Each notice goes to an
// audience: everyone at home (never guests), adults (admins too), admins, or one member. A screen sees
// what the person using it may see, and the Household screen only what's for everyone, so a private
// notice never shows on the shared screen. The same thing again within an hour becomes one notice with a
// count, so a flapping sensor can't fill the list.
import { getSetting, setSetting } from './db.js';
import { homeClock } from './oauthdevice.js';

const KEEP_MS = 30 * 24 * 3600_000;
const MAX = 500;
const PAGE = 8;
const MERGE_MS = 3600_000;
const AUDIENCES = ['everyone', 'adults', 'admins', 'member'];
const listeners = new Set(); // screens waiting to hear that something changed (they then ask what)
const sinks = new WeakMap(); // per home: channels that leave the hub (email, Telegram, phones), told of new notices, not repeats

// Something screens show changed (a notice, or the hub's health): they re-ask.
export function touch() { for (const fn of listeners) { try { fn(); } catch {} } }
export function onNotice(fn) { listeners.add(fn); return () => listeners.delete(fn); }
export function addSink(db, fn) {
  if (!sinks.has(db)) sinks.set(db, new Set());
  sinks.get(db).add(fn);
  return () => sinks.get(db).delete(fn);
}

const clip = (s, n) => String(s ?? '').replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ').trim().slice(0, n);

// key names "the same thing", so a repeat is merged rather than added.
export function notify(db, { kind, title, body = '', level = 'info', to = 'everyone', memberId = null, key = null }, now = Date.now()) {
  if (!AUDIENCES.includes(to) || (to === 'member') !== Number.isSafeInteger(memberId)) throw new Error('bad audience');
  const k = key ? clip(key, 200) : null;
  const same = k && db.prepare('SELECT id FROM notices WHERE key = ? AND audience = ? AND member_id IS ? AND at > ? ORDER BY id DESC LIMIT 1').get(k, to, memberId, now - MERGE_MS);
  let id;
  if (same) {
    id = same.id;
    db.prepare('UPDATE notices SET at = ?, title = ?, body = ?, count = count + 1 WHERE id = ?').run(now, clip(title, 120), clip(body, 300), id);
    db.prepare('DELETE FROM notice_reads WHERE notice_id = ?').run(id); // unread again
  } else {
    id = Number(db.prepare('INSERT INTO notices (at, kind, level, title, body, audience, member_id, key) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(now, clip(kind, 40), level === 'alert' ? 'alert' : 'info', clip(title, 120), clip(body, 300), to, memberId, k).lastInsertRowid);
    db.prepare('DELETE FROM notices WHERE at < ? OR id <= ?').run(now - KEEP_MS, id - MAX);
    const notice = { id, kind, level, title: clip(title, 120), body: clip(body, 300), audience: to, memberId };
    for (const fn of sinks.get(db) ?? []) { try { fn(notice); } catch {} }
  }
  touch();
  return id;
}

// What goes where. Every kind of notice is always in the app; each kind also has its own channels that
// leave the house. Kinds arrive with the feature that sends them. Critical kinds ignore quiet hours.
export const KINDS = {
  lockout: { name: 'Wrong PIN on a keypad', to: 'admins', email: true, telegram: true },
  sync: { name: 'A linked account needs signing in again', to: 'its owner, or admins for the household’s', email: true, telegram: false },
  ha: { name: 'Home Assistant not connected', to: 'admins', email: true, telegram: true },
  safety: { name: 'Smoke, gas or water found', to: 'everyone', email: true, telegram: true, critical: true },
  upkeep: { name: 'Upkeep due in 30 days, 7 days and today', to: 'admins and adults', email: true, telegram: false },
};
const CHANNELS = ['email', 'telegram'];
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const HOME_TZ = process.env.IRORI_TZ || Intl.DateTimeFormat().resolvedOptions().timeZone;

export function rules(db) {
  const saved = JSON.parse(getSetting(db, 'notify_rules') ?? '{}');
  const quiet = JSON.parse(getSetting(db, 'quiet_hours') ?? '{"on":false,"from":"22:00","to":"07:00"}');
  return {
    kinds: Object.entries(KINDS).map(([kind, k]) => ({ kind, name: k.name, to: k.to, critical: !!k.critical, ...Object.fromEntries(CHANNELS.map((c) => [c, saved[kind]?.[c] ?? k[c]])) })),
    quiet,
  };
}

// Only known kinds and channels are kept; anything else in the body is ignored, and a kind or channel
// left out keeps what it had.
export function saveRules(db, body = {}) {
  const q = body.quiet ?? {};
  if (!TIME.test(q.from ?? '') || !TIME.test(q.to ?? '') || q.from === q.to) return 'bad_quiet_hours';
  const kinds = {};
  for (const k of rules(db).kinds) kinds[k.kind] = Object.fromEntries(CHANNELS.map((c) => [c, typeof body.kinds?.[k.kind]?.[c] === 'boolean' ? body.kinds[k.kind][c] : k[c]]));
  setSetting(db, 'notify_rules', JSON.stringify(kinds));
  setSetting(db, 'quiet_hours', JSON.stringify({ on: q.on === true, from: q.from, to: q.to }));
  return null;
}

// Whether a channel that leaves the house may carry this notice now. Quiet hours hold back all but
// critical kinds; the notice is still in the app.
export function allowed(db, n, channel, now = Date.now(), tz = HOME_TZ) {
  const k = rules(db).kinds.find((x) => x.kind === n.kind);
  return !(k && !k[channel]) && !quietNow(db, n, now, tz);
}
export function quietNow(db, n, now = Date.now(), tz = HOME_TZ) {
  const { quiet } = rules(db);
  if (!quiet.on || KINDS[n.kind]?.critical) return false;
  const t = homeClock(now, tz).time, { from, to } = quiet;
  return from < to ? t >= from && t < to : t >= from || t < to;
}

// The members a notice is for, for channels that leave the house. `having` picks those who use the channel.
export function recipients(db, n, having) {
  const where = n.audience === 'member' ? 'id = ?' : n.audience === 'admins' ? "role = 'admin'" : n.audience === 'adults' ? "role IN ('admin', 'adult')" : '1';
  return db.prepare(`SELECT * FROM members WHERE ${having} AND ${where}`).all(...(n.audience === 'member' ? [n.memberId] : []));
}

// One message at a time, and at most `perHour` an hour leave the hub, so nothing can turn the home into
// a spam source. record(null) after a send, record(code) after a failure or when the cap is hit.
export function outbox(send, record, { now = () => Date.now(), perHour = 30, max = 100 } = {}) {
  const sent = [], queue = [];
  let busy = false;
  const codeOf = (err) => (/^[a-z_]+$/.test(err?.code ?? '') ? err.code : 'send_failed');
  async function drain() {
    if (busy) return;
    busy = true;
    try {
      while (queue.length) {
        while (sent.length && sent[0] < now() - 3600_000) sent.shift();
        if (sent.length >= perHour) { queue.length = 0; record('too_many'); break; }
        const job = queue.shift();
        sent.push(now());
        try { await send(job); record(null); } catch (err) { record(codeOf(err)); }
      }
    } finally { busy = false; }
  }
  return { push(job) { if (queue.length < max) queue.push(job); }, drain, idle: () => !busy && !queue.length };
}

// What a profile may see, as SQL, and who reads for it: the Household screen reads as one.
function scope(profile) {
  if (profile.kind === 'member') {
    const roles = profile.role === 'admin' ? "'everyone', 'adults', 'admins'" : profile.role === 'adult' ? "'everyone', 'adults'" : "'everyone'";
    return { where: `(n.audience IN (${roles}) OR (n.audience = 'member' AND n.member_id = ?))`, args: [profile.id], reader: `m${profile.id}` };
  }
  if (profile.kind === 'household') return { where: "n.audience = 'everyone'", args: [], reader: 'h' };
  return null; // guests see none
}

export function noticesFor(db, profile, page = 0) {
  const s = scope(profile);
  if (!s) return { notices: [], unread: 0, page: 0, size: PAGE, total: 0 };
  const total = db.prepare(`SELECT COUNT(*) AS n FROM notices n WHERE ${s.where}`).get(...s.args).n;
  const last = Math.max(0, Math.ceil(total / PAGE) - 1);
  const p = Number.isSafeInteger(page) && page > 0 ? Math.min(page, last) : 0;
  const rows = db.prepare(`SELECT n.id, n.at, n.kind, n.level, n.title, n.body, n.count, EXISTS (SELECT 1 FROM notice_reads r WHERE r.notice_id = n.id AND r.reader = ?) AS read
                           FROM notices n WHERE ${s.where} ORDER BY n.at DESC, n.id DESC LIMIT ? OFFSET ?`).all(s.reader, ...s.args, PAGE, p * PAGE);
  return { notices: rows.map((n) => ({ ...n, read: !!n.read })), unread: unreadFor(db, profile), page: p, size: PAGE, total };
}

export function unreadFor(db, profile) {
  const s = scope(profile);
  if (!s) return 0;
  return db.prepare(`SELECT COUNT(*) AS n FROM notices n WHERE ${s.where} AND NOT EXISTS (SELECT 1 FROM notice_reads r WHERE r.notice_id = n.id AND r.reader = ?)`).get(...s.args, s.reader).n;
}

// Marks the notices this profile was shown as read; ids it may not see are ignored.
export function markRead(db, profile, ids) {
  const s = scope(profile);
  if (!s || !Array.isArray(ids)) return 0;
  const add = db.prepare(`INSERT OR IGNORE INTO notice_reads (notice_id, reader) SELECT n.id, ? FROM notices n WHERE n.id = ? AND ${s.where}`);
  let n = 0;
  for (const id of ids.slice(0, PAGE * 2)) if (Number.isSafeInteger(id)) n += Number(add.run(s.reader, id, ...s.args).changes);
  return n;
}

// A linked calendar, list or section that stopped syncing for a reason a person must fix. Told once,
// when it starts: the household's to admins, a member's to that member.
const NEEDS_A_PERSON = { signin_expired: 'The sign-in expired', bad_app_key: 'The home’s app key was refused', no_app_key: 'The home’s app key was removed' };
export function syncFailed(db, table, row, code) {
  db.prepare(`UPDATE ${table} SET sync_error = ? WHERE id = ?`).run(code, row.id);
  if (row.sync_error === code || !NEEDS_A_PERSON[code]) return;
  const mine = row.owner_id !== null;
  notify(db, {
    kind: 'sync', title: `${clip(row.name, 40) || 'A linked account'} stopped syncing`,
    body: `${NEEDS_A_PERSON[code]}. ${mine ? 'Sign in again from your own accounts in Settings.' : 'An admin can sign in again in Settings, Integrations.'}`,
    to: mine ? 'member' : 'admins', memberId: mine ? row.owner_id : null, key: `sync:${table}:${row.id}:${code}`,
  });
}
