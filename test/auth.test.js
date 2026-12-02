import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getSetting, openDb } from '../src/db.js';
import { changePin, checkPin, createSession, deleteSession, ensurePin, hasSession, isDefaultPin, pinProblem, SESSION_MS } from '../src/auth.js';

async function freshDb() {
  const db = openDb(':memory:');
  await ensurePin(db);
  return db;
}

test('pin policy refuses short, non-digit and guessable PINs', () => {
  for (const pin of ['123', '123456789', '12a4', '', null, 1234]) assert.equal(pinProblem(pin), 'bad_pin', String(pin));
  for (const pin of ['8888', '0000', '1212', '123123', '1234', '4321', '7890', '0987', '2580', '345678']) assert.equal(pinProblem(pin), 'weak_pin', pin);
  for (const pin of ['4719', '0382', '583920', '13579864']) assert.equal(pinProblem(pin), null, pin);
});

test('first run uses 8888 and must be changed', async () => {
  const db = await freshDb();
  assert.equal(isDefaultPin(db), true);
  assert.deepEqual(await checkPin(db, '8888'), { ok: true });
  assert.equal(await changePin(db, '1234'), 'weak_pin');
  assert.equal(await changePin(db, '4719'), null);
  assert.equal(isDefaultPin(db), false);
  assert.equal((await checkPin(db, '8888')).ok, false);
  assert.equal((await checkPin(db, '4719')).ok, true);
});

test('five wrong tries lock for 30 s, doubling, and a right PIN resets', async () => {
  const db = await freshDb();
  let now = 1_000_000;
  for (let i = 1; i <= 4; i++) assert.deepEqual(await checkPin(db, '1111', now), { ok: false, triesLeft: 5 - i });
  assert.deepEqual(await checkPin(db, '1111', now), { ok: false, retryAfter: 30 });
  assert.deepEqual(await checkPin(db, '8888', now + 1000), { ok: false, retryAfter: 29 }, 'even the right PIN waits');
  now += 30_000;
  for (let i = 0; i < 4; i++) await checkPin(db, '1111', now);
  assert.deepEqual(await checkPin(db, '1111', now), { ok: false, retryAfter: 60 });
  now += 60_000;
  assert.deepEqual(await checkPin(db, '8888', now), { ok: true });
  for (let i = 0; i < 4; i++) await checkPin(db, '1111', now);
  assert.deepEqual(await checkPin(db, '1111', now), { ok: false, retryAfter: 30 }, 'back to 30 s after a success');
});

test('parallel guesses cannot get past the limit', async () => {
  const db = await freshDb();
  const results = await Promise.all(Array.from({ length: 20 }, () => checkPin(db, '1111', 5_000)));
  assert.ok(results.every((r) => r.retryAfter === 30));
  assert.equal(getSetting(db, 'pin_lock_level'), '1', 'only five tries were counted');
  assert.deepEqual(await checkPin(db, '8888', 5_000), { ok: false, retryAfter: 30 }, 'locked after the fifth');
});

test('lock never grows past 15 minutes', async () => {
  const db = await freshDb();
  let now = 0, last;
  for (let round = 0; round < 8; round++) {
    for (let i = 0; i < 5; i++) last = await checkPin(db, '1111', now);
    now += last.retryAfter * 1000;
  }
  assert.equal(last.retryAfter, 900);
});

test('sessions expire, slide, can be deleted and are dropped by a PIN change', async () => {
  const db = await freshDb();
  const a = createSession(db, 0);
  assert.equal(hasSession(db, a, SESSION_MS - 1), true);
  assert.equal(hasSession(db, a, 2 * SESSION_MS - 2), true, 'use extended it');
  assert.equal(hasSession(db, a, 3 * SESSION_MS), false);
  const b = createSession(db);
  deleteSession(db, b);
  assert.equal(hasSession(db, b), false);
  const c = createSession(db);
  await changePin(db, '4719');
  assert.equal(hasSession(db, c), false);
  assert.equal(hasSession(db, 'made-up'), false);
});
