import { randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import { challengeOf, createChallenges, loginOptions, registrationOptions, verifyLogin, verifyRegistration } from './webauthn.js';

const MAX_PER_MEMBER = 10;

// Passkeys belong to a name, never to an IP address, and need a secure page:
// the hub's Tailscale HTTPS name, or localhost while developing.
export function relyingParty(req) {
  const host = (req.headers.host ?? '').toLowerCase().replace(/:\d+$/, '');
  if (!host || isIP(host.replace(/^\[(.*)\]$/, '$1'))) return null;
  const https = req.headers['x-forwarded-proto'] === 'https';
  if (!https && host !== 'localhost') return null;
  return { rpId: host, origin: `${https ? 'https' : 'http'}://${req.headers.host}` };
}

// A random handle stands for the member inside the passkey, so the device never stores irori's row id.
function handleOf(db, member) {
  if (member.handle) return member.handle;
  const handle = randomBytes(16).toString('base64url');
  db.prepare('UPDATE members SET handle = ? WHERE id = ? AND handle IS NULL').run(handle, member.id);
  return db.prepare('SELECT handle FROM members WHERE id = ?').get(member.id).handle;
}

export const listPasskeys = (db, memberId) =>
  db.prepare('SELECT id, created_at AS createdAt, last_used AS lastUsed FROM passkeys WHERE member_id = ? ORDER BY created_at').all(memberId);

export function removePasskey(db, memberId, id) {
  return db.prepare('DELETE FROM passkeys WHERE id = ? AND member_id = ?').run(String(id), memberId).changes > 0;
}

export function createPasskeys(db) {
  const challenges = createChallenges();

  return {
    startRegistration(rp, member, homeName = 'irori') {
      const count = db.prepare('SELECT COUNT(*) AS n FROM passkeys WHERE member_id = ?').get(member.id).n;
      if (count >= MAX_PER_MEMBER) return { error: 'too_many_passkeys' };
      const challenge = challenges.issue({ kind: 'register', memberId: member.id, ...rp });
      const exclude = db.prepare('SELECT id FROM passkeys WHERE member_id = ?').all(member.id).map((r) => r.id);
      return { options: registrationOptions({ rpId: rp.rpId, rpName: homeName, userId: handleOf(db, member), userName: member.name, challenge, exclude }) };
    },

    finishRegistration(rp, member, cred, now = Date.now()) {
      const issued = challenges.take(challengeOf(cred));
      if (!issued || issued.kind !== 'register' || issued.memberId !== member.id || issued.rpId !== rp.rpId) return { error: 'expired' };
      let key;
      try { key = verifyRegistration(cred, { challenge: challengeOf(cred), origin: rp.origin, rpId: rp.rpId }); } catch { return { error: 'passkey_refused' }; }
      if (db.prepare('SELECT 1 FROM passkeys WHERE id = ?').get(key.id)) return { error: 'passkey_exists' };
      db.prepare('INSERT INTO passkeys (id, member_id, public_key, counter, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(key.id, member.id, key.publicKey, key.counter, now);
      return { id: key.id };
    },

    startLogin(rp) {
      return { options: loginOptions({ rpId: rp.rpId, challenge: challenges.issue({ kind: 'login', ...rp }) }) };
    },

    // Resolves the member whose passkey signed the challenge, or an error.
    finishLogin(rp, cred, now = Date.now()) {
      const issued = challenges.take(challengeOf(cred));
      if (!issued || issued.kind !== 'login' || issued.rpId !== rp.rpId) return { error: 'expired' };
      const stored = typeof cred?.id === 'string' && cred.id.length <= 1400
        ? db.prepare('SELECT id, member_id, public_key AS publicKey, counter FROM passkeys WHERE id = ?').get(cred.id) : undefined;
      if (!stored) return { error: 'unknown_passkey' };
      let counter;
      try { counter = verifyLogin(cred, stored, { challenge: challengeOf(cred), origin: rp.origin, rpId: rp.rpId }); } catch { return { error: 'passkey_refused' }; }
      db.prepare('UPDATE passkeys SET counter = ?, last_used = ? WHERE id = ?').run(counter, now, stored.id);
      return { member: db.prepare('SELECT * FROM members WHERE id = ?').get(stored.member_id) };
    },
  };
}
