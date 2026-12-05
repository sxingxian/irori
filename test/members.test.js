import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { ensureSetup } from '../src/auth.js';
import { addMember, clearPin, listMembers, removeMember, setPin, updateMember } from '../src/members.js';

async function freshDb() {
  const db = openDb(':memory:');
  await ensureSetup(db);
  return db;
}

test('names and roles are checked', async () => {
  const db = await freshDb();
  for (const name of ['', '   ', 'x'.repeat(25), 'Sam‮evil', 'a\nb', 42, null]) assert.equal(addMember(db, { name, role: 'adult' }).error, 'bad_name', String(name));
  assert.equal(addMember(db, { name: 'Sam', role: 'owner' }).error, 'bad_role');
  assert.equal(addMember(db, { name: '  Sam  ', role: 'adult' }).member.name, 'Sam');
  for (let i = listMembers(db).length; i < 20; i++) addMember(db, { name: `M${i}`, role: 'child' });
  assert.equal(addMember(db, { name: 'One more', role: 'child' }).error, 'too_many');
});

test('screens never get a PIN hash, only its state', async () => {
  const db = await freshDb();
  const kid = addMember(db, { name: 'Mia', role: 'child' }).member;
  const sam = addMember(db, { name: 'Sam', role: 'adult' }).member;
  assert.deepEqual(listMembers(db).map((m) => [m.name, m.pin]), [['Admin', 'setup'], ['Mia', 'none'], ['Sam', 'unset']]);
  assert.ok(listMembers(db).every((m) => !('pin_hash' in m)));
  assert.equal(await setPin(db, kid.id, '4719'), 'no_pin_role');
  assert.equal(await setPin(db, sam.id, '1111'), 'weak_pin');
  assert.equal(await setPin(db, sam.id, '4719'), null);
  assert.equal(await setPin(db, sam.id, '5820'), 'pin_exists', 'an admin can clear a PIN but never pick a new one over it');
  assert.equal(clearPin(db, sam.id), null);
  assert.equal(listMembers(db).find((m) => m.id === sam.id).pin, 'unset');
});

test('there is always an admin who can sign in', async () => {
  const db = await freshDb();
  const [admin] = listMembers(db);
  assert.equal(updateMember(db, admin.id, { role: 'adult' }).error, 'last_admin');
  assert.equal(clearPin(db, admin.id), 'last_admin');
  const lee = addMember(db, { name: 'Lee', role: 'admin' }).member;
  assert.equal(updateMember(db, admin.id, { role: 'adult' }).error, 'last_admin', 'Lee has no PIN yet, so cannot sign in');
  await setPin(db, lee.id, '4719');
  assert.equal(updateMember(db, admin.id, { role: 'adult' }).error, undefined);
  assert.equal(removeMember(db, lee.id, admin.id).error, 'is_admin', 'admins are made Adult before removal');
  assert.equal(removeMember(db, admin.id, admin.id).error, 'self');
});

test('becoming a child drops the PIN', async () => {
  const db = await freshDb();
  const sam = addMember(db, { name: 'Sam', role: 'adult' }).member;
  await setPin(db, sam.id, '4719');
  const r = updateMember(db, sam.id, { role: 'child' });
  assert.equal(r.pinDropped, true);
  assert.equal(r.member.pin, 'none');
  assert.equal(db.prepare('SELECT pin_hash FROM members WHERE id = ?').get(sam.id).pin_hash, null);
});
