// The key vault: every saved key (Home Assistant, calendars, AI, email, Telegram…) is sealed
// with AES-256-GCM under one key per home. That key lives in a file of its own, never in the
// database, the image or the repository, so a copied database file reveals nothing.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // Crockford base32: no I, L, O or U to misread

// The recovery key a person writes down: 32 bytes as 52 base32 characters, in groups of four.
export function toRecovery(key) {
  let bits = 0, value = 0, out = '';
  for (const byte of key) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += ALPHABET[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits) out += ALPHABET[(value << (5 - bits)) & 31];
  return out.match(/.{1,4}/g).join('-');
}

export function fromRecovery(text) {
  const clean = String(text).toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  if (!/^[0-9A-HJKMNP-TV-Z]{52}$/.test(clean)) return null;
  let bits = 0, value = 0;
  const out = [];
  for (const c of clean) {
    value = (value << 5) | ALPHABET.indexOf(c); bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return out.length === 32 ? Buffer.from(out) : null;
}

// Reads the home's key, or makes one on a new hub. If saved keys exist but the key file is gone,
// it never makes a new one (that would orphan them): the vault stays locked until the recovery key is put back.
export function loadHomeKey(db, file) {
  if (existsSync(file)) {
    const key = fromRecovery(readFileSync(file, 'utf8').trim());
    if (!key) throw new Error(`${file} is not a valid irori key`);
    return key;
  }
  if (db.prepare('SELECT 1 FROM secrets LIMIT 1').get()) return null;
  const key = randomBytes(32);
  writeFileSync(file, toRecovery(key) + '\n', { mode: 0o600, flag: 'wx' });
  return key;
}

export function createVault(db, key) {
  const locked = () => { if (!key) throw Object.assign(new Error('vault_locked'), { status: 503 }); };
  return {
    locked: !key,
    // Each secret's name is bound in as extra data, so a sealed value can't be moved to another name.
    set(name, value, now = Date.now()) {
      locked();
      if (typeof value !== 'string' || !value || value.length > 8192) return 'bad_value';
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(Buffer.from(name));
      const sealed = Buffer.concat([iv, cipher.update(value, 'utf8'), cipher.final(), cipher.getAuthTag()]);
      db.prepare(`INSERT INTO secrets (name, sealed, last4, updated_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(name) DO UPDATE SET sealed = excluded.sealed, last4 = excluded.last4, updated_at = excluded.updated_at`)
        .run(name, sealed, value.length >= 8 ? value.slice(-4) : '', now);
      return null;
    },
    // Only hub code calls this, to talk to a service. No route ever returns a secret's value.
    get(name) {
      locked();
      const row = db.prepare('SELECT sealed FROM secrets WHERE name = ?').get(name);
      if (!row) return null;
      const buf = Buffer.from(row.sealed);
      const decipher = createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12));
      decipher.setAAD(Buffer.from(name));
      decipher.setAuthTag(buf.subarray(-16));
      return Buffer.concat([decipher.update(buf.subarray(12, -16)), decipher.final()]).toString('utf8');
    },
    // What a screen may see: that a key is saved, its last four characters (if long enough) and when.
    peek(name) {
      const row = db.prepare('SELECT last4, updated_at FROM secrets WHERE name = ?').get(name);
      return row ? { saved: true, last4: row.last4, updatedAt: row.updated_at } : { saved: false };
    },
    remove(name) { db.prepare('DELETE FROM secrets WHERE name = ?').run(name); },
    // Files kept on disk (receipts), sealed the same way, with their own name bound in.
    seal(name, data) {
      locked();
      const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(Buffer.from(name));
      return Buffer.concat([iv, cipher.update(data), cipher.final(), cipher.getAuthTag()]);
    },
    open(name, sealed) {
      locked();
      const decipher = createDecipheriv('aes-256-gcm', key, sealed.subarray(0, 12));
      decipher.setAAD(Buffer.from(name));
      decipher.setAuthTag(sealed.subarray(-16));
      return Buffer.concat([decipher.update(sealed.subarray(12, -16)), decipher.final()]);
    },
    recoveryKey() { locked(); return toRecovery(key); },
  };
}
