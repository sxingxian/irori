import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { getSetting, setSetting } from './db.js';

const scryptAsync = promisify(scrypt);

export const DEFAULT_PIN = '8888';
export const MAX_TRIES = 5;
const FIRST_LOCK_MS = 30_000;
// Doubling stops here so someone on the network can't lock the family out for hours.
const MAX_LOCK_MS = 15 * 60_000;
export const SESSION_MS = 30 * 24 * 3600_000;
// A shared screen goes back to Household after two minutes without a touch.
export const PROFILE_MS = 2 * 60_000;
const SCRYPT = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

// Returns null when the PIN is acceptable, otherwise an error code the app shows in words.
export function pinProblem(pin) {
  if (typeof pin !== 'string' || !/^\d{4,8}$/.test(pin)) return 'bad_pin';
  if (/^(\d+)\1+$/.test(pin)) return 'weak_pin'; // 0000, 8888, 1212, 123123
  const steps = new Set([...pin].slice(1).map((d, i) => (d - pin[i] + 10) % 10));
  if (steps.size === 1 && (steps.has(1) || steps.has(9))) return 'weak_pin'; // 1234, 7890, 4321
  // shortcut: tiny list of keypad patterns, grow it from real leaked-PIN lists if needed.
  if (['2580', '0852', '1004', '2468', '1357'].includes(pin)) return 'weak_pin';
  return null;
}

export async function hashPin(pin) {
  const salt = randomBytes(16);
  const hash = await scryptAsync(pin, salt, 32, SCRYPT);
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}

async function pinMatches(pin, stored) {
  if (!stored) return false;
  const [, salt, hash] = stored.split('$');
  const expected = Buffer.from(hash, 'base64');
  const actual = await scryptAsync(pin, Buffer.from(salt, 'base64'), expected.length, SCRYPT);
  return timingSafeEqual(actual, expected);
}

const lockedFor = (db, now) => Math.max(0, Number(getSetting(db, 'pin_locked_until') ?? 0) - now);

// One lockout for the whole hub, shared by every keypad: guessing can't be spread across members.
// The try is counted before the slow hash runs, so parallel guesses can't slip past the limit.
// Resolves { ok: true, member } with the first candidate whose PIN matches.
export async function checkPin(db, pin, candidates, now = Date.now()) {
  const wait = lockedFor(db, now);
  if (wait) return { ok: false, retryAfter: Math.ceil(wait / 1000) };
  const fails = Number(getSetting(db, 'pin_fails') ?? 0) + 1;
  setSetting(db, 'pin_fails', fails);
  const justLocked = fails >= MAX_TRIES;
  if (justLocked) {
    const level = Number(getSetting(db, 'pin_lock_level') ?? 0) + 1;
    setSetting(db, 'pin_lock_level', level);
    setSetting(db, 'pin_locked_until', now + Math.min(FIRST_LOCK_MS * 2 ** (level - 1), MAX_LOCK_MS));
    setSetting(db, 'pin_fails', 0);
  }
  if (typeof pin === 'string' && /^\d{1,8}$/.test(pin)) {
    for (const member of candidates) {
      if (await pinMatches(pin, member.pin_hash)) {
        for (const key of ['pin_fails', 'pin_lock_level', 'pin_locked_until']) setSetting(db, key, 0);
        return { ok: true, member };
      }
    }
  }
  const left = lockedFor(db, now);
  return left ? { ok: false, retryAfter: Math.ceil(left / 1000), justLocked } : { ok: false, triesLeft: MAX_TRIES - fails };
}

// A new hub, or one upgrading from the single household PIN, gets its first admin here.
// If somehow no admin has a PIN left, the setup PIN comes back so the home is never locked out.
export async function ensureSetup(db, now = Date.now()) {
  const members = db.prepare('SELECT COUNT(*) AS n FROM members').get().n;
  if (!members) {
    const old = getSetting(db, 'pin_hash');
    const isDefault = old ? getSetting(db, 'pin_is_default') === '1' : true;
    db.prepare('INSERT INTO members (name, role, pin_hash, pin_is_default, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('Admin', 'admin', old ?? await hashPin(DEFAULT_PIN), isDefault ? 1 : 0, now);
    db.prepare("DELETE FROM settings WHERE key IN ('pin_hash', 'pin_is_default')").run();
    return;
  }
  const withPin = db.prepare("SELECT COUNT(*) AS n FROM members WHERE role = 'admin' AND pin_hash IS NOT NULL").get().n;
  if (withPin) return;
  const first = db.prepare("SELECT id FROM members WHERE role = 'admin' ORDER BY id LIMIT 1").get()
    ?? db.prepare('SELECT id FROM members ORDER BY id LIMIT 1').get();
  db.prepare("UPDATE members SET role = 'admin', pin_hash = ?, pin_is_default = 1 WHERE id = ?").run(await hashPin(DEFAULT_PIN), first.id);
}

export const setupPending = (db) => !!db.prepare('SELECT 1 FROM members WHERE pin_is_default = 1').get();

// Only a hash of the token is stored, so a copied database file can't be used to sign in.
const tokenHash = (token) => createHash('sha256').update(token).digest('base64');

// The screen starts as the person who signed it in, then falls back to Household like any switch.
export function createSession(db, member, { label = 'A screen', how = 'pin' } = {}, now = Date.now()) {
  const token = randomBytes(32).toString('base64url');
  db.prepare('INSERT INTO sessions (token_hash, expires_at, signed_by, member_id, until, label, how, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(tokenHash(token), now + SESSION_MS, member.id, member.id, now + PROFILE_MS, label, how, now);
  return token;
}

// A short, readable name for a screen from its browser's user agent, e.g. "Safari on iPhone".
// Only for the signed-in list; never trusted for anything.
export function screenLabel(ua = '') {
  const device = /iPad/.test(ua) ? 'iPad' : /iPhone/.test(ua) ? 'iPhone' : /Android/.test(ua) ? 'Android'
    : /CrOS/.test(ua) ? 'Chromebook' : /Mac OS X/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : 'a screen';
  const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrom(e|ium)\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : '';
  return browser ? `${browser} on ${device}` : device === 'a screen' ? 'A screen' : device;
}

export const listScreens = (db) => db.prepare(`SELECT s.rowid AS id, s.kind, s.label, s.how, s.last_seen AS lastSeen, m.name AS signedBy
  FROM sessions s JOIN members m ON m.id = s.signed_by ORDER BY s.kind = 'kiosk' DESC, s.last_seen DESC`).all();

export const signOutScreen = (db, id) => db.prepare('DELETE FROM sessions WHERE rowid = ?').run(id).changes > 0;

export function makeKiosk(db, session, on) {
  db.prepare("UPDATE sessions SET kind = ?, label = CASE WHEN ? THEN 'Kiosk' WHEN label = 'Kiosk' THEN 'A screen' ELSE label END WHERE token_hash = ?")
    .run(on ? 'kiosk' : 'screen', on ? 1 : 0, session.token_hash);
}

// Sliding expiry: a screen in daily use stays signed in, one left unused for 30 days does not.
export function getSession(db, token, now = Date.now()) {
  if (!token) return null;
  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now);
  const row = db.prepare('SELECT * FROM sessions WHERE token_hash = ?').get(tokenHash(token));
  if (!row) return null;
  // Slides at most once a day; the caller sends the cookie again then, or the browser would drop it at 30 days.
  row.slid = row.expires_at - now < SESSION_MS - 24 * 3600_000;
  if (row.slid) db.prepare('UPDATE sessions SET expires_at = ? WHERE token_hash = ?').run(now + SESSION_MS, row.token_hash);
  if (now - row.last_seen > 60_000) db.prepare('UPDATE sessions SET last_seen = ? WHERE token_hash = ?').run(now, row.token_hash);
  return row;
}

// Who is using this screen right now, read fresh from the members table on every request,
// so a role change or removal takes effect at once.
export function whoIs(db, session, now = Date.now()) {
  const live = session.until > now;
  const get = (id) => (live && id ? db.prepare('SELECT id, name, role FROM members WHERE id = ?').get(id) : undefined);
  const member = get(session.member_id);
  const admin = get(session.admin_id);
  // Own-accounts mode holds only while the same member is still the one on the screen.
  const self = member && session.self_id === member.id && member.role !== 'child' ? member : null;
  return {
    profile: member ? { kind: 'member', ...member } : live && session.guest ? { kind: 'guest', role: 'guest' } : { kind: 'household', role: 'household' },
    admin: admin?.role === 'admin' ? admin : null,
    self,
    elevated: !!(member || admin || (live && session.guest)),
  };
}

export function setProfile(db, session, { memberId = null, guest = false }, now = Date.now()) {
  const keep = memberId !== null || guest;
  db.prepare('UPDATE sessions SET member_id = ?, guest = ?, admin_id = NULL, self_id = NULL, until = ? WHERE token_hash = ?')
    .run(memberId, guest ? 1 : 0, keep ? now + PROFILE_MS : 0, session.token_hash);
}

// A member opens their own linked accounts with their own PIN or passkey, as an admin opens Settings.
export function unlockSelf(db, session, member, now = Date.now()) {
  db.prepare('UPDATE sessions SET self_id = ?, until = ? WHERE token_hash = ? AND member_id = ?').run(member.id, now + PROFILE_MS, session.token_hash, member.id);
}

export function unlockAdmin(db, session, admin, now = Date.now()) {
  db.prepare('UPDATE sessions SET admin_id = ?, until = ? WHERE token_hash = ?').run(admin.id, now + PROFILE_MS, session.token_hash);
}

// A touch on the screen keeps the current person (and admin) for another two minutes.
export function touch(db, session, now = Date.now()) {
  if (session.until > now) db.prepare('UPDATE sessions SET until = ? WHERE token_hash = ?').run(now + PROFILE_MS, session.token_hash);
}

export function deleteSession(db, token) {
  if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash(token));
}

// After a PIN changes or is cleared: screens that PIN signed in are signed out (except this one),
// and any screen showing that person goes back to Household.
export function forgetMember(db, memberId, keepToken) {
  const keep = keepToken ? tokenHash(keepToken) : '';
  db.prepare("DELETE FROM sessions WHERE signed_by = ? AND token_hash <> ? AND kind <> 'kiosk'").run(memberId, keep);
  db.prepare('UPDATE sessions SET member_id = NULL, until = 0 WHERE member_id = ? AND token_hash <> ?').run(memberId, keep);
  db.prepare('UPDATE sessions SET admin_id = NULL WHERE admin_id = ? AND token_hash <> ?').run(memberId, keep);
  db.prepare('UPDATE sessions SET self_id = NULL WHERE self_id = ? AND token_hash <> ?').run(memberId, keep);
}
