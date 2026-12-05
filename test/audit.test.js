import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { audit, auditPage, pruneAudit } from '../src/audit.js';

const YEAR = 365 * 24 * 3600_000;

test('entries can never be changed, and only deleted after a year', () => {
  const db = openDb(':memory:');
  audit(db, 'Alex', 'Opened admin settings');
  assert.throws(() => db.prepare("UPDATE audit SET who = 'Sam'").run(), /append-only/);
  assert.throws(() => db.prepare('DELETE FROM audit').run(), /kept for a year/);
  audit(db, 'Alex', 'Old news', Date.now() - YEAR - 3600_000);
  pruneAudit(db);
  assert.deepEqual(db.prepare('SELECT what FROM audit').all().map((r) => r.what), ['Opened admin settings']);
});

test('pages run newest first, eight at a time, with a total', () => {
  const db = openDb(':memory:');
  for (let i = 1; i <= 10; i++) audit(db, 'Alex', `Step ${i}`, i);
  const first = auditPage(db);
  assert.deepEqual(first.entries.map((e) => e.what), ['Step 10', 'Step 9', 'Step 8', 'Step 7', 'Step 6', 'Step 5', 'Step 4', 'Step 3']);
  assert.deepEqual([first.page, first.size, first.total], [0, 8, 10]);
  const next = auditPage(db, 1);
  assert.deepEqual(next.entries.map((e) => e.what), ['Step 2', 'Step 1']);
  assert.equal(auditPage(db, 99).page, 1, 'past the end shows the last page');
  assert.equal(auditPage(db, NaN).page, 0, 'a bad page starts from the top');
  assert.deepEqual(auditPage(openDb(':memory:')), { entries: [], page: 0, size: 8, total: 0 });
});
