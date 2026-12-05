import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.js';
import { createVault, fromRecovery, loadHomeKey, toRecovery } from '../src/vault.js';

test('recovery keys round-trip and forgive misread letters', () => {
  for (let i = 0; i < 50; i++) {
    const key = randomBytes(32);
    const text = toRecovery(key);
    assert.match(text, /^([0-9A-HJKMNP-TV-Z]{4}-){12}[0-9A-HJKMNP-TV-Z]{4}$/);
    assert.ok(fromRecovery(text).equals(key));
    assert.ok(fromRecovery(text.toLowerCase().replace(/-/g, ' ').replace(/0/g, 'o').replace(/1/g, 'l')).equals(key));
  }
  assert.equal(fromRecovery('too short'), null);
  assert.equal(fromRecovery('U'.repeat(52)), null, 'U is not in the alphabet');
});

test('secrets are sealed, bound to their name, and only the last 4 show', () => {
  const db = openDb(':memory:');
  const v = createVault(db, randomBytes(32));
  assert.equal(v.set('ha.token', 'eyJhbGciOi-long-token-Q7xa'), null);
  assert.equal(v.get('ha.token'), 'eyJhbGciOi-long-token-Q7xa');
  assert.deepEqual(Object.keys(v.peek('ha.token')), ['saved', 'last4', 'updatedAt']);
  assert.equal(v.peek('ha.token').last4, 'Q7xa');
  v.set('pin', '1234567');
  assert.equal(v.peek('pin').last4, '', 'short secrets show nothing');
  const raw = db.prepare('SELECT sealed FROM secrets WHERE name = ?').get('ha.token').sealed;
  assert.ok(!Buffer.from(raw).includes('long-token'), 'the plain value is never stored');
  // Moving a sealed value under another name fails its check.
  db.prepare("INSERT INTO secrets (name, sealed, last4, updated_at) VALUES ('ai.key', ?, '', 0)").run(raw);
  assert.throws(() => v.get('ai.key'));
  // Another home's key can't open it.
  assert.throws(() => createVault(db, randomBytes(32)).get('ha.token'));
  assert.equal(v.set('x', ''), 'bad_value');
  v.remove('ha.token');
  assert.equal(v.get('ha.token'), null);
});

test('a new hub makes its key file; a lost key file never gets silently replaced', () => {
  const dir = mkdtempSync(join(tmpdir(), 'irori-'));
  try {
    const file = join(dir, 'home.key');
    const db = openDb(':memory:');
    const key = loadHomeKey(db, file);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.ok(loadHomeKey(db, file).equals(key), 'the same key on the next start');
    createVault(db, key).set('ha.token', 'secret-value-abcd');
    rmSync(file);
    assert.equal(loadHomeKey(db, file), null, 'locked, not replaced');
    const locked = createVault(db, null);
    assert.equal(locked.locked, true);
    assert.throws(() => locked.get('ha.token'), /vault_locked/);
    writeFileSync(file, toRecovery(key));
    assert.equal(createVault(db, loadHomeKey(db, file)).get('ha.token'), 'secret-value-abcd', 'the recovery key brings it back');
    writeFileSync(file, 'garbage');
    assert.throws(() => loadHomeKey(db, file), /not a valid irori key/);
    assert.equal(readFileSync(file, 'utf8'), 'garbage');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
