import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.js';
import { createVault } from '../src/vault.js';
import { createReceipts } from '../src/receipts.js';
import { createUpkeep } from '../src/upkeep.js';
import { cleanJpeg } from '../src/display.js';

// The smallest JPEG shape cleanJpeg keeps, with a camera (APP1) segment that must not survive.
const exif = Buffer.from([0xff, 0xe1, 0x00, 0x08, ...Buffer.from('GPS42!')]);
const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8]), exif, Buffer.from([0xff, 0xda, 0x00, 0x04, 0x01, 0x02, 0xaa, 0xbb, 0xff, 0xd9])]);

function setup() {
  const db = openDb(':memory:'), dir = mkdtempSync(join(tmpdir(), 'irori-rc-'));
  const vault = createVault(db, randomBytes(32)), receipts = createReceipts(db, vault, dir);
  const up = createUpkeep(db, { rooms: () => [], today: () => '2026-12-01', receipts });
  const sam = { kind: 'member', id: 2, role: 'adult' }, kit = { kind: 'member', id: 3, role: 'child' };
  const id = up.add(sam, { name: 'TV warranty', kind: 'warranty', due: '2027-06-01' }).id;
  return { db, dir, up, receipts, sam, kit, id };
}

test('receipts: two per item, sealed on disk with no camera data, for admins and adults only', () => {
  const { dir, up, sam, kit, id } = setup();
  const clean = cleanJpeg(jpeg, 5 * 1024 * 1024);
  assert.ok(!clean.includes(Buffer.from('GPS42!')), 'camera and location data stripped');
  const a = up.addReceipt(sam, id, clean).item.receipts[0];
  up.addReceipt(sam, id, clean);
  assert.equal(up.addReceipt(sam, id, clean).error, 'too_many');
  assert.equal(up.addReceipt(sam, id, null).error, 'bad_photo');
  assert.equal(readdirSync(dir).length, 2);
  const onDisk = readFileSync(join(dir, `${a.id}.bin`));
  assert.ok(!onDisk.includes(clean.subarray(0, 4)) && !onDisk.includes(Buffer.from([0xaa, 0xbb])), 'not readable without the home key');
  assert.equal(statSync(join(dir, `${a.id}.bin`)).mode & 0o777, 0o600);
  assert.deepEqual(up.receipt(sam, id, a.id), clean);

  for (const p of [kit, { kind: 'household' }, { kind: 'guest' }]) {
    assert.equal(up.addReceipt(p, id, clean).error, 'not_allowed');
    assert.equal(up.receipt(p, id, a.id), null);
    assert.equal(up.removeReceipt(p, id, a.id).error, 'not_allowed');
  }
  assert.equal(up.one(kit, id).item.receipts, null, 'children don’t even see that there are receipts');
  const other = up.add(sam, { name: 'Fridge', kind: 'filter', due: '2027-01-01', every: 6 }).id;
  assert.equal(up.receipt(sam, other, a.id), null, 'a receipt opens only through its own item');
  assert.equal(up.receipt(sam, id, '../../etc/passwd'), null);

  assert.equal(up.removeReceipt(sam, id, a.id).item.receipts.length, 1);
  assert.equal(readdirSync(dir).length, 1);
  up.remove(sam, id);
  assert.equal(readdirSync(dir).length, 0, 'the files go with the item');
});

test('files left behind by a crash are swept; a hub without a folder refuses receipts', () => {
  const { db, dir, receipts } = setup();
  writeFileSync(join(dir, `${'a'.repeat(32)}.bin`), 'x');
  writeFileSync(join(dir, 'keep.txt'), 'x');
  receipts.sweep();
  assert.deepEqual(readdirSync(dir), ['keep.txt']);
  assert.equal(createReceipts(db, createVault(db, randomBytes(32)), null).add(1, jpeg).error, 'no_storage');
});
