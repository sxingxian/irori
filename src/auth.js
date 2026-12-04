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

async function hashPin(pin) {
  const salt = randomBytes(16);
  const hash = await scryptAsync(pin, salt, 32, SCRYPT);
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}

async function pinMatches(pin, stored) {
  const [, salt, hash] = stored.split('$');
  const expected = Buffer.from(hash, 'base64');
  const actual = await scryptAsync(pin, Buffer.from(salt, 'base64'), expected.length, SCRYPT);
  return timingSafeEqual(actual, expected);
}

export async function ensurePin(db) {
  if (getSetting(db, 'pin_hash')) return;
  setSetting(db, 'pin_hash', await hashPin(DEFAULT_PIN));
  setSetting(db, 'pin_is_default', 1);
}

export const isDefaultPin = (db) => getSetting(db, 'pin_is_default') === '1';

const lockedFor = (db, now) => Math.max(0, Number(getSetting(db, 'pin_locked_until') ?? 0) - now);

// Counts the try before the slow hash runs, so parallel guesses can't slip past the limit.
export async function checkPin(db, pin, now = Date.now()) {
  const wait = lockedFor(db, now);
  if (wait) return { ok: false, retryAfter: Math.ceil(wait / 1000) };
  const fails = Number(getSetting(db, 'pin_fails') ?? 0) + 1;
  setSetting(db, 'pin_fails', fails);
  if (fails >= MAX_TRIES) {
    const level = Number(getSetting(db, 'pin_lock_level') ?? 0) + 1;
    setSetting(db, 'pin_lock_level', level);
    setSetting(db, 'pin_locked_until', now + Math.min(FIRST_LOCK_MS * 2 ** (level - 1), MAX_LOCK_MS));
    setSetting(db, 'pin_fails', 0);
  }
  if (typeof pin === 'string' && pin.length <= 8 && await pinMatches(pin, getSetting(db, 'pin_hash'))) {
    for (const key of ['pin_fails', 'pin_lock_level', 'pin_locked_until']) setSetting(db, key, 0);
    return { ok: true };
  }
  const left = lockedFor(db, now);
  return left ? { ok: false, retryAfter: Math.ceil(left / 1000) } : { ok: false, triesLeft: MAX_TRIES - fails };
}

// Changing the PIN signs out every other screen and phone.
export async function changePin(db, next) {
  const problem = pinProblem(next);
  if (problem) return problem;
  const hash = await hashPin(next);
  db.exec('BEGIN');
  try {
    setSetting(db, 'pin_hash', hash);
    setSetting(db, 'pin_is_default', 0);
    db.prepare('DELETE FROM sessions').run();
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return null;
}

// Only a hash of the token is stored, so a copied database file can't be used to sign in.
const tokenHash = (token) => createHash('sha256').update(token).digest('base64');

export function createSession(db, now = Date.now()) {
  const token = randomBytes(32).toString('base64url');
  db.prepare('INSERT INTO sessions (token_hash, expires_at) VALUES (?, ?)').run(tokenHash(token), now + SESSION_MS);
  return token;
}

// Sliding expiry: a screen in daily use stays signed in, one left unused for 30 days does not.
export function hasSession(db, token, now = Date.now()) {
  if (!token) return false;
  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now);
  const row = db.prepare('SELECT expires_at FROM sessions WHERE token_hash = ?').get(tokenHash(token));
  if (!row) return false;
  if (row.expires_at - now < SESSION_MS - 24 * 3600_000) {
    db.prepare('UPDATE sessions SET expires_at = ? WHERE token_hash = ?').run(now + SESSION_MS, tokenHash(token));
  }
  return true;
}

export function deleteSession(db, token) {
  if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash(token));
}
