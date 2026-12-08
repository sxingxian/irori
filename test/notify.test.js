import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { randomBytes } from 'node:crypto';
import { createVault } from '../src/vault.js';
import { createEmail } from '../src/email.js';
import { KINDS, allowed, markRead, noticesFor, notify, rules, saveRules, syncFailed, unreadFor } from '../src/notify.js';

function setup() {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO members (id, name, role, created_at) VALUES (1, 'Alex', 'admin', 0), (2, 'Sam', 'adult', 0), (3, 'Kit', 'child', 0)").run();
  const as = { alex: { kind: 'member', id: 1, role: 'admin' }, sam: { kind: 'member', id: 2, role: 'adult' }, kit: { kind: 'member', id: 3, role: 'child' }, home: { kind: 'household', role: 'household' }, guest: { kind: 'guest', role: 'guest' } };
  return { db, as };
}
const titles = (db, p) => noticesFor(db, p).notices.map((n) => n.title);

test('each notice reaches only its audience, and the shared screen sees only what is for everyone', () => {
  const { db, as } = setup();
  notify(db, { kind: 't', title: 'Bins out tonight', to: 'everyone' }, 1);
  notify(db, { kind: 't', title: 'Door left open', to: 'adults' }, 2);
  notify(db, { kind: 't', title: 'Wrong PIN 5 times', to: 'admins', level: 'alert' }, 3);
  notify(db, { kind: 't', title: 'Piano at 4', to: 'member', memberId: 3 }, 4);
  assert.deepEqual(titles(db, as.alex), ['Wrong PIN 5 times', 'Door left open', 'Bins out tonight']);
  assert.deepEqual(titles(db, as.sam), ['Door left open', 'Bins out tonight']);
  assert.deepEqual(titles(db, as.kit), ['Piano at 4', 'Bins out tonight']);
  assert.deepEqual(titles(db, as.home), ['Bins out tonight']);
  assert.deepEqual(titles(db, as.guest), []);
  assert.throws(() => notify(db, { kind: 't', title: 'x', to: 'member' }), /bad audience/);
  assert.throws(() => notify(db, { kind: 't', title: 'x', to: 'nobody' }), /bad audience/);
});

test('read is per person, and only for what they may see', () => {
  const { db, as } = setup();
  const pub = notify(db, { kind: 't', title: 'Everyone', to: 'everyone' }, 1);
  const adm = notify(db, { kind: 't', title: 'Admins', to: 'admins' }, 2);
  assert.equal(unreadFor(db, as.sam), 1);
  assert.equal(markRead(db, as.sam, [pub, adm, 'x', 99]), 1, 'an id Sam may not see is ignored');
  assert.equal(unreadFor(db, as.sam), 0);
  assert.equal(unreadFor(db, as.alex), 2, 'Sam reading it doesn’t read it for Alex');
  assert.equal(unreadFor(db, as.home), 1, 'nor for the shared screen');
});

test('the same thing within an hour is one notice with a count, unread again', () => {
  const { db, as } = setup();
  const a = notify(db, { kind: 'lockout', title: 'Wrong PIN', to: 'admins', key: 'lockout' }, 1000);
  markRead(db, as.alex, [a]);
  const b = notify(db, { kind: 'lockout', title: 'Wrong PIN', to: 'admins', key: 'lockout' }, 1000 + 30 * 60_000);
  assert.equal(a, b);
  const [n] = noticesFor(db, as.alex).notices;
  assert.equal(n.count, 2);
  assert.equal(n.read, false);
  assert.notEqual(notify(db, { kind: 'lockout', title: 'Wrong PIN', to: 'admins', key: 'lockout' }, 1000 + 3 * 3600_000), a, 'hours later it is news again');
});

test('a linked account that needs a person is told once, to its owner', () => {
  const { db, as } = setup();
  const row = { id: 7, owner_id: null, name: 'Family', sync_error: null };
  db.prepare("INSERT INTO lists (id, owner_id, name, created_at) VALUES (7, NULL, 'Family', 0), (8, 2, 'Sam''s', 0)").run();
  syncFailed(db, 'lists', row, 'microsoft_unreachable');
  assert.equal(titles(db, as.alex).length, 0, 'a service being down is not for a person to fix');
  syncFailed(db, 'lists', row, 'signin_expired');
  syncFailed(db, 'lists', { ...row, sync_error: 'signin_expired' }, 'signin_expired');
  assert.deepEqual(titles(db, as.alex), ['Family stopped syncing']);
  assert.equal(db.prepare('SELECT sync_error FROM lists WHERE id = 7').get().sync_error, 'signin_expired');
  syncFailed(db, 'lists', { id: 8, owner_id: 2, name: 'Sam’s', sync_error: null }, 'signin_expired');
  assert.deepEqual(titles(db, as.sam), ['Sam’s stopped syncing']);
  assert.ok(!titles(db, as.alex).includes('Sam’s stopped syncing'), 'a member’s own account is theirs alone');
});

test('what goes where: each kind picks its channels, and quiet hours hold back all but critical ones', async () => {
  const { db } = setup();
  const at = (hhmm) => Date.parse(`2026-12-08T${hhmm}:00Z`);
  const lockout = { kind: 'lockout' };
  assert.deepEqual(rules(db).kinds.find((k) => k.kind === 'lockout'), { kind: 'lockout', name: 'Wrong PIN on a keypad', to: 'admins', critical: false, email: true, telegram: true });
  assert.equal(rules(db).quiet.on, false, 'quiet hours start off');
  assert.equal(saveRules(db, { quiet: { on: true, from: '22:00', to: '22:00' } }), 'bad_quiet_hours');
  assert.equal(saveRules(db, { quiet: { on: true, from: '25:00', to: '07:00' } }), 'bad_quiet_hours');
  assert.equal(saveRules(db, { kinds: { lockout: { email: false, telegram: true }, nope: { email: true } }, quiet: { on: true, from: '22:00', to: '07:00' } }), null);
  assert.ok(!('nope' in JSON.parse(db.prepare("SELECT value FROM settings WHERE key = 'notify_rules'").get().value)), 'unknown kinds are not kept');
  assert.equal(allowed(db, lockout, 'email', at('12:00'), 'UTC'), false, 'email turned off for lockouts');
  assert.equal(allowed(db, lockout, 'telegram', at('12:00'), 'UTC'), true);
  assert.equal(allowed(db, lockout, 'telegram', at('23:30'), 'UTC'), false, 'quiet across midnight');
  assert.equal(allowed(db, lockout, 'telegram', at('06:59'), 'UTC'), false);
  assert.equal(allowed(db, lockout, 'telegram', at('07:00'), 'UTC'), true);
  assert.equal(allowed(db, lockout, 'telegram', at('23:30'), 'Asia/Singapore'), true, 'in the home’s own time zone (07:30 there)');
  KINDS.smoke = { name: 'Smoke', to: 'Everyone', email: true, telegram: true, critical: true };
  try { assert.equal(allowed(db, { kind: 'smoke' }, 'telegram', at('23:30'), 'UTC'), true, 'critical ignores quiet hours'); } finally { delete KINDS.smoke; }

  const vault = createVault(db, randomBytes(32));
  const sent = [];
  const email = createEmail(db, vault, { send: async (m) => { sent.push(m.subject); }, now: () => at('12:00') });
  email.save({ host: 'smtp.example.com', port: 587, user: '', from: 'home@example.com', on: true });
  db.exec("UPDATE members SET email = 'a@example.com', notify_email = 1");
  notify(db, { kind: 'lockout', title: 'Wrong PIN', to: 'admins' });
  notify(db, { kind: 'sync', title: 'Re-sign in', to: 'member', memberId: 1 });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(sent, ['irori: Re-sign in'], 'the rule kept the lockout off email');
});
