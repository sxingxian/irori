import { hashPin, pinProblem } from './auth.js';

export const ROLES = ['admin', 'adult', 'child'];
// Children switch with a tap, so only admins and adults ever have a PIN.
export const HAS_PIN = (role) => role !== 'child';
const MAX_MEMBERS = 20;

// What a screen may know about a member: never the hash.
const view = (m) => ({ id: m.id, name: m.name, role: m.role, passkeys: m.passkeys ?? 0, pin: !HAS_PIN(m.role) ? 'none' : m.pin_is_default ? 'setup' : m.pin_hash ? 'set' : 'unset' });

export const listMembers = (db) => db.prepare('SELECT m.*, (SELECT COUNT(*) FROM passkeys p WHERE p.member_id = m.id) AS passkeys FROM members m ORDER BY created_at, id').all().map(view);
export const getMember = (db, id) => (Number.isSafeInteger(id) ? db.prepare('SELECT * FROM members WHERE id = ?').get(id) : undefined);
export const membersWithPin = (db, roles = ['admin', 'adult']) => db.prepare(`SELECT * FROM members WHERE pin_hash IS NOT NULL AND role IN (${roles.map(() => '?').join(',')}) ORDER BY id`).all(...roles);

// Names are shown as text only; control and formatting characters are refused so nothing can spoof the layout.
function nameProblem(name) {
  if (typeof name !== 'string') return 'bad_name';
  const n = name.trim();
  if (!n || n.length > 24 || /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(n)) return 'bad_name';
  return null;
}

const adminCount = (db) => db.prepare("SELECT COUNT(*) AS n FROM members WHERE role = 'admin'").get().n;

export function addMember(db, { name, role }, now = Date.now()) {
  if (nameProblem(name)) return { error: 'bad_name' };
  if (!ROLES.includes(role)) return { error: 'bad_role' };
  if (db.prepare('SELECT COUNT(*) AS n FROM members').get().n >= MAX_MEMBERS) return { error: 'too_many' };
  const { lastInsertRowid } = db.prepare('INSERT INTO members (name, role, created_at) VALUES (?, ?, ?)').run(name.trim(), role, now);
  return { member: view(getMember(db, Number(lastInsertRowid))) };
}

export function updateMember(db, id, { name, role }) {
  const m = getMember(db, id);
  if (!m) return { error: 'not_found' };
  if (name !== undefined && nameProblem(name)) return { error: 'bad_name' };
  if (role !== undefined && !ROLES.includes(role)) return { error: 'bad_role' };
  // There is always an admin who can sign in, or nobody could open Settings again.
  const demoting = m.role === 'admin' && role !== undefined && role !== 'admin';
  if (demoting && (adminCount(db) === 1 || (m.pin_hash && adminsWithPin(db) === 1))) return { error: 'last_admin' };
  const next = { name: name?.trim() ?? m.name, role: role ?? m.role };
  // Becoming a child drops the PIN; a child never has one.
  const dropPin = !HAS_PIN(next.role) && m.pin_hash;
  // A child has no passkeys either; theirs go with the PIN.
  if (!HAS_PIN(next.role)) db.prepare('DELETE FROM passkeys WHERE member_id = ?').run(id);
  db.prepare('UPDATE members SET name = ?, role = ?, pin_hash = CASE WHEN ? THEN NULL ELSE pin_hash END, pin_is_default = CASE WHEN ? THEN 0 ELSE pin_is_default END WHERE id = ?')
    .run(next.name, next.role, dropPin ? 1 : 0, dropPin ? 1 : 0, id);
  return { member: view(getMember(db, id)), pinDropped: !!dropPin };
}

const adminsWithPin = (db) => db.prepare("SELECT COUNT(*) AS n FROM members WHERE role = 'admin' AND pin_hash IS NOT NULL").get().n;

export function removeMember(db, id, actorId) {
  const m = getMember(db, id);
  if (!m) return { error: 'not_found' };
  if (id === actorId) return { error: 'self' };
  // Admins are made Adult first, so removing one is always a two-step, deliberate act.
  if (m.role === 'admin') return { error: 'is_admin' };
  db.prepare('DELETE FROM members WHERE id = ?').run(id);
  return {};
}

// Sets a PIN the member types themselves on this screen. Only when they have none yet:
// an admin can clear a PIN but never choose one for somebody else.
export async function setPin(db, id, next, { replace = false } = {}) {
  const m = getMember(db, id);
  if (!m) return 'not_found';
  if (!HAS_PIN(m.role)) return 'no_pin_role';
  if (m.pin_hash && !replace) return 'pin_exists';
  const problem = pinProblem(next);
  if (problem) return problem;
  db.prepare('UPDATE members SET pin_hash = ?, pin_is_default = 0 WHERE id = ?').run(await hashPin(next), id);
  return null;
}

export function clearPin(db, id) {
  const m = getMember(db, id);
  if (!m) return 'not_found';
  if (!m.pin_hash) return null;
  // The last admin who can sign in keeps their PIN, or nobody could open Settings again.
  if (m.role === 'admin' && adminsWithPin(db) === 1) return 'last_admin';
  db.prepare('UPDATE members SET pin_hash = NULL, pin_is_default = 0 WHERE id = ?').run(id);
  return null;
}
