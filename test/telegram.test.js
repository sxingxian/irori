import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { openDb } from '../src/db.js';
import { createVault } from '../src/vault.js';
import { notify } from '../src/notify.js';
import { contacts } from '../src/email.js';
import { createTelegram } from '../src/telegram.js';

const TOKEN = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw1';

// A stand-in for api.telegram.org: answers getMe, hands out queued updates once, records sends.
function fakeTelegram() {
  const t = { sent: [], urls: [], updates: [], blocked: new Set() };
  t.fetch = async (url, opts) => {
    t.urls.push(String(url));
    const [, token, method] = String(url).match(/\/bot([^/]+)\/(\w+)$/);
    const body = JSON.parse(opts.body);
    const reply = (status, data) => ({ ok: status < 400, status, json: async () => data });
    if (!token.startsWith('123456789:') && !token.startsWith('555555555:')) return reply(401, { ok: false, error_code: 401 });
    if (method === 'getMe') return reply(200, { ok: true, result: { id: 1, is_bot: true, username: token.startsWith('5') ? 'other_bot' : 'tan_home_bot' } });
    if (method === 'getUpdates') {
      const out = t.updates.filter((u) => u.update_id >= body.offset);
      t.updates = [];
      if (!out.length) await new Promise((r) => setTimeout(r, 5));
      return reply(200, { ok: true, result: out });
    }
    if (method === 'sendMessage') {
      if (t.blocked.has(String(body.chat_id))) return reply(403, { ok: false, error_code: 403 });
      t.sent.push([String(body.chat_id), body.text]);
      return reply(200, { ok: true, result: {} });
    }
    return reply(400, { ok: false });
  };
  return t;
}
const until = async (check) => { for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 5)); };

test('a person links with a one-time code; strangers, groups and old codes are ignored', async () => {
  const db = openDb(':memory:');
  const vault = createVault(db, randomBytes(32));
  db.prepare("INSERT INTO members (id, name, role, created_at) VALUES (1, 'Alex', 'admin', 0), (2, 'Sam', 'adult', 0), (3, 'Kit', 'child', 0)").run();
  const t = fakeTelegram();
  let clock = 1_000_000;
  const linked = [];
  const tg = createTelegram(db, vault, { fetch: t.fetch, now: () => clock, wait: async () => {}, homeName: () => 'Tan home', onLinked: (m, n) => linked.push([m.name, n]) });

  assert.equal(tg.startLink(2).error, 'telegram_not_set_up');
  assert.deepEqual(await tg.save({ token: 'not a token', on: true }), { error: 'telegram_bad_token' });
  assert.deepEqual(await tg.save({ token: '999999999:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw1', on: true }), { error: 'telegram_bad_token' }, 'Telegram refuses it');
  assert.deepEqual(await tg.save({ token: TOKEN, on: true }), {});
  assert.equal(tg.status().bot, 'tan_home_bot');
  assert.ok(!JSON.stringify(tg.status()).includes('AAH'), 'the token never goes back to a screen');

  const link = tg.startLink(2);
  assert.match(link.code, /^[A-HJ-NP-Z2-9]{8}$/);
  assert.equal(link.url, `https://t.me/tan_home_bot?start=${link.code}`);
  const msg = (id, chat, text, type = 'private') => ({ update_id: id, message: { chat: { id: chat, type }, from: { username: 'sam_t' }, text } });
  t.updates.push(
    msg(1, 111, `/start ${link.code}`, 'group'), // a group can't link
    msg(2, 222, '/start WRONG123'), // a guess
    msg(3, 333, 'hello'),
    msg(4, 444, `/start ${link.code.toLowerCase()}`), // the person
  );
  await until(() => linked.length);
  assert.deepEqual(linked, [['Sam', '@sam_t']]);
  assert.deepEqual(contacts(db).map((c) => c.telegram), [null, '@sam_t', null]);
  assert.ok(!JSON.stringify(contacts(db)).includes('444'), 'the chat number stays on the hub');
  assert.deepEqual(t.sent, [['444', 'Linked. Tan home will send notices for Sam here.']]);

  t.updates.push(msg(5, 555, `/start ${link.code}`)); // used once only
  const late = tg.startLink(1);
  clock += 11 * 60_000;
  t.updates.push(msg(6, 666, `/start ${late.code}`)); // too late
  await until(() => tg.idle());
  assert.deepEqual(contacts(db).map((c) => c.telegram), [null, '@sam_t', null]);
});

test('new notices go to linked people they are for; a new bot drops old links', async () => {
  const db = openDb(':memory:');
  const vault = createVault(db, randomBytes(32));
  db.prepare("INSERT INTO members (id, name, role, created_at, telegram_chat, telegram_name) VALUES (1, 'Alex', 'admin', 0, '100', '@alex'), (2, 'Sam', 'adult', 0, '200', '@sam'), (3, 'Kit', 'child', 0, NULL, NULL)").run();
  const t = fakeTelegram();
  const tg = createTelegram(db, vault, { fetch: t.fetch, homeName: () => 'Tan home' });
  await tg.save({ token: TOKEN, on: true });
  notify(db, { kind: 'lockout', title: 'Wrong PIN 5 times', body: 'Keypads paused.', to: 'admins', level: 'alert', key: 'lockout' });
  notify(db, { kind: 'lockout', title: 'Wrong PIN 5 times', body: 'Keypads paused.', to: 'admins', level: 'alert', key: 'lockout' });
  notify(db, { kind: 't', title: 'Bins out', to: 'everyone' });
  await until(() => t.sent.length >= 3);
  assert.deepEqual(t.sent, [['100', '⚠ Wrong PIN 5 times\nKeypads paused.\n\nTan home'], ['100', 'Bins out\n\n\nTan home'], ['200', 'Bins out\n\n\nTan home']]);

  assert.deepEqual(await tg.test(3), { error: 'no_telegram' });
  t.blocked.add('200');
  assert.deepEqual(await tg.test(2), { error: 'telegram_blocked' });
  assert.equal(tg.status().lastError, 'telegram_blocked');

  await tg.save({ on: false });
  notify(db, { kind: 't', title: 'Quiet', to: 'everyone' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(t.sent.length, 3, 'off sends nothing');

  await tg.save({ token: '555555555:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw1', on: true });
  assert.deepEqual(contacts(db).map((c) => c.telegram), [null, null, null], 'chats linked to the old bot are dropped');
  assert.ok(t.urls.every((u) => u.startsWith('https://api.telegram.org/bot')), 'only ever Telegram');
});
