import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getSetting, openDb } from '../src/db.js';
import {
  checkPin, createSession, makeKiosk, screenLabel, deleteSession, ensureSetup, forgetMember, getSession, pinProblem, setProfile, setupPending, touch, unlockAdmin, whoIs,
  PROFILE_MS, SESSION_MS,
} from '../src/auth.js';
import { addMember, membersWithPin, setPin } from '../src/members.js';

async function freshDb() {
  const db = openDb(':memory:');
  await ensureSetup(db);
  return db;
}

test('pin policy refuses short, non-digit and guessable PINs', () => {
  for (const pin of ['123', '123456789', '12a4', '', null, 1234]) assert.equal(pinProblem(pin), 'bad_pin', String(pin));
  for (const pin of ['8888', '0000', '1212', '123123', '1234', '4321', '7890', '0987', '2580', '345678']) assert.equal(pinProblem(pin), 'weak_pin', pin);
  for (const pin of ['4719', '0382', '583920', '13579864']) assert.equal(pinProblem(pin), null, pin);
});

test('a new hub gets one admin on the setup PIN, which must change', async () => {
  const db = await freshDb();
  assert.equal(setupPending(db), true);
  const [admin] = membersWithPin(db);
  assert.equal(admin.role, 'admin');
  assert.equal((await checkPin(db, '8888', membersWithPin(db))).member.id, admin.id);
  assert.equal(await setPin(db, admin.id, '1234', { replace: true }), 'weak_pin');
  assert.equal(await setPin(db, admin.id, '4719', { replace: true }), null);
  assert.equal(setupPending(db), false);
  assert.equal((await checkPin(db, '8888', membersWithPin(db))).ok, false);
  assert.equal((await checkPin(db, '4719', membersWithPin(db))).ok, true);
});

test('an old one-PIN hub keeps its PIN, now as its first admin', async () => {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO settings VALUES ('pin_hash', ?), ('pin_is_default', '0')").run('placeholder');
  await ensureSetup(db);
  const [admin] = db.prepare('SELECT * FROM members').all();
  assert.equal(admin.role, 'admin');
  assert.equal(admin.pin_hash, 'placeholder');
  assert.equal(admin.pin_is_default, 0);
  assert.equal(getSetting(db, 'pin_hash'), undefined, 'the old key is gone');
});

test('if no admin has a PIN, the setup PIN comes back', async () => {
  const db = await freshDb();
  db.prepare('UPDATE members SET pin_hash = NULL, pin_is_default = 0').run();
  await ensureSetup(db);
  assert.equal(setupPending(db), true);
  assert.equal((await checkPin(db, '8888', membersWithPin(db))).ok, true);
});

test('five wrong tries lock for 30 s, doubling, and a right PIN resets', async () => {
  const db = await freshDb();
  let now = 1_000_000;
  for (let i = 1; i <= 4; i++) assert.deepEqual(await checkPin(db, '1111', membersWithPin(db), now), { ok: false, triesLeft: 5 - i });
  assert.deepEqual(await checkPin(db, '1111', membersWithPin(db), now), { ok: false, retryAfter: 30, justLocked: true });
  assert.deepEqual(await checkPin(db, '8888', membersWithPin(db), now + 1000), { ok: false, retryAfter: 29 }, 'even the right PIN waits');
  now += 30_000;
  for (let i = 0; i < 4; i++) await checkPin(db, '1111', membersWithPin(db), now);
  assert.deepEqual(await checkPin(db, '1111', membersWithPin(db), now), { ok: false, retryAfter: 60, justLocked: true });
  now += 60_000;
  assert.equal((await checkPin(db, '8888', membersWithPin(db), now)).ok, true);
  for (let i = 0; i < 4; i++) await checkPin(db, '1111', membersWithPin(db), now);
  assert.deepEqual(await checkPin(db, '1111', membersWithPin(db), now), { ok: false, retryAfter: 30, justLocked: true }, 'back to 30 s after a success');
});

test('parallel guesses cannot get past the limit', async () => {
  const db = await freshDb();
  const results = await Promise.all(Array.from({ length: 20 }, () => checkPin(db, '1111', membersWithPin(db), 5_000)));
  assert.ok(results.every((r) => r.retryAfter === 30));
  assert.equal(getSetting(db, 'pin_lock_level'), '1', 'only five tries were counted');
  assert.deepEqual(await checkPin(db, '8888', membersWithPin(db), 5_000), { ok: false, retryAfter: 30 }, 'locked after the fifth');
});

test('lock never grows past 15 minutes', async () => {
  const db = await freshDb();
  let now = 0, last;
  for (let round = 0; round < 8; round++) {
    for (let i = 0; i < 5; i++) last = await checkPin(db, '1111', membersWithPin(db), now);
    now += last.retryAfter * 1000;
  }
  assert.equal(last.retryAfter, 900);
});

test('sessions expire, slide and can be deleted', async () => {
  const db = await freshDb();
  const [admin] = membersWithPin(db);
  const a = createSession(db, admin, {}, 0);
  assert.ok(getSession(db, a, SESSION_MS - 1));
  assert.ok(getSession(db, a, 2 * SESSION_MS - 2), 'use extended it');
  assert.equal(getSession(db, a, 3 * SESSION_MS), null);
  const b = createSession(db, admin);
  deleteSession(db, b);
  assert.equal(getSession(db, b), null);
  assert.equal(getSession(db, 'made-up'), null);
});

test('profiles and admin fall back to Household after two minutes without a touch', async () => {
  const db = await freshDb();
  const [admin] = membersWithPin(db);
  const kid = addMember(db, { name: 'Mia', role: 'child' }).member;
  const t = createSession(db, admin, {}, 0);
  assert.equal(whoIs(db, getSession(db, t, 0), 0).profile.id, admin.id, 'starts as whoever signed in');
  assert.equal(whoIs(db, getSession(db, t, 0), PROFILE_MS).profile.kind, 'household');

  setProfile(db, getSession(db, t, 0), { memberId: kid.id }, 0);
  touch(db, getSession(db, t, 0), 100_000);
  assert.equal(whoIs(db, getSession(db, t, 0), 200_000).profile.name, 'Mia', 'a touch extends it');
  assert.equal(whoIs(db, getSession(db, t, 0), 100_000 + PROFILE_MS).profile.kind, 'household');

  setProfile(db, getSession(db, t, 0), { guest: true }, 0);
  assert.equal(whoIs(db, getSession(db, t, 0), 1).profile.kind, 'guest');

  unlockAdmin(db, getSession(db, t, 0), admin, 0);
  assert.equal(whoIs(db, getSession(db, t, 0), 1).admin.id, admin.id);
  db.prepare("UPDATE members SET role = 'adult' WHERE id = ?").run(admin.id);
  assert.equal(whoIs(db, getSession(db, t, 0), 1).admin, null, 'a role change takes effect at once');
  setProfile(db, getSession(db, t, 0), { memberId: kid.id }, 0);
  assert.equal(whoIs(db, getSession(db, t, 0), 1).admin, null, 'switching person closes admin');
});

test('forgetting a member signs out screens their PIN signed in, except this one', async () => {
  const db = await freshDb();
  const [admin] = membersWithPin(db);
  const sam = addMember(db, { name: 'Sam', role: 'adult' }).member;
  await setPin(db, sam.id, '4719');
  const samRow = db.prepare('SELECT * FROM members WHERE id = ?').get(sam.id);
  const mine = createSession(db, samRow), other = createSession(db, samRow), shared = createSession(db, admin);
  setProfile(db, getSession(db, shared), { memberId: sam.id });
  forgetMember(db, sam.id, mine);
  assert.ok(getSession(db, mine));
  assert.equal(getSession(db, other), null);
  assert.equal(whoIs(db, getSession(db, shared)).profile.kind, 'household');
});

test('screens get a readable name from the browser', () => {
  assert.equal(screenLabel('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1'), 'Safari on iPhone');
  assert.equal(screenLabel('Mozilla/5.0 (X11; Linux aarch64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36'), 'Chrome on Linux');
  assert.equal(screenLabel('Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/131.0 Safari/537.36 Edg/131.0'), 'Edge on Windows');
  assert.equal(screenLabel(undefined), 'A screen');
});

test('a kiosk stays signed in when the PIN that paired it changes; a slide is reported', async () => {
  const db = await freshDb();
  const [admin] = membersWithPin(db);
  const kiosk = createSession(db, admin, {}, 0), phone = createSession(db, admin, {}, 0);
  makeKiosk(db, getSession(db, kiosk, 0), true);
  forgetMember(db, admin.id);
  assert.equal(getSession(db, phone, 0), null);
  const row = getSession(db, kiosk, 2 * 24 * 3600_000);
  assert.equal(row.kind, 'kiosk');
  assert.equal(row.label, 'Kiosk');
  assert.equal(row.slid, true, 'the hub sends the cookie again so the browser keeps it');
  assert.equal(getSession(db, kiosk, 2 * 24 * 3600_000 + 1000).slid, false);
});
