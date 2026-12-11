import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/db.js';
import { ensureSetup } from '../src/auth.js';
import { addMember, setPin } from '../src/members.js';
import { createHub } from '../src/server.js';
import { createVault } from '../src/vault.js';
import { createAsk } from '../src/ask.js';
import { auditPage } from '../src/audit.js';

const E = (id, state, name, room, extra = {}) => ({ id, state, attributes: { friendly_name: name, ...extra }, room });
const ENTS = [
  E('light.k1', 'on', 'Ceiling', 'Kitchen'), E('light.k2', 'on', 'Counter', 'Kitchen'), E('light.l1', 'off', 'Lamp', 'Living room'),
  E('lock.front', 'unlocked', 'Front door', 'Hall'), E('cover.garage', 'closed', 'Garage', 'Hall', { device_class: 'garage' }),
  E('switch.kettle', 'off', 'Kettle', 'Kitchen'),
];
const ha = { health: () => 'ok', entities: () => ENTS };
const presence = { people: (role) => (role === 'guest' ? null : [{ name: 'Sam', home: true, room: role === 'adult' ? 'Kitchen' : undefined }, { name: 'Ana', home: false }]) };
function fakeAi(settings = {}) {
  const asked = [];
  const s = { see: { states: true, who: false }, use: { qa: true }, kids: false, ...settings };
  return { asked, settings: () => s, ask: async (q) => { asked.push(q); return s.down ? { error: s.down } : { text: 'Paris.' }; } };
}
const adult = { kind: 'member', id: 2, name: 'Sam', role: 'adult' }, child = { kind: 'member', id: 3, name: 'Mia', role: 'child' };

test('house commands follow the person’s rights and never need the AI', async () => {
  const ai = fakeAi();
  const a = createAsk({ ha, ai, presence });
  let r = await a.answer(adult, 'Turn off the kitchen lights');
  assert.deepEqual([r.say, r.act.do, r.act.ids.map((x) => x.id)], ['Turned off 2 lights.', 'off', ['light.k1', 'light.k2']]);
  r = await a.answer(adult, 'turn the lamp on please');
  assert.deepEqual(r.act.ids.map((x) => x.id), ['light.l1']);
  assert.equal((await a.answer(adult, 'lock the front door')).act.do, 'lock');
  r = await a.answer(adult, 'unlock the front door');
  assert.equal(r.act, undefined);
  assert.match(r.say, /needs your PIN/);
  assert.match((await a.answer(adult, 'open the garage')).say, /needs your PIN/);
  assert.match((await a.answer(child, 'turn on the kettle')).say, /couldn’t find/, 'children only get lights, fans and media');
  assert.match((await a.answer(child, 'lock the front door')).say, /couldn’t find/);
  assert.equal((await a.answer(adult, 'is the front door locked')).say, 'The Front door is unlocked.');
  assert.equal((await a.answer(adult, "who's home")).say, 'Sam (Kitchen) is home.');
  assert.equal((await a.answer(child, 'who is home')).say, 'Sam is home.', 'children see home or away, not rooms');
  assert.equal((await a.answer(adult, 'is anything open')).say, 'Front door is unlocked.');
  assert.equal(ai.asked.length, 0);
  assert.equal((await a.answer({ kind: 'guest', role: 'guest' }, 'hello')).error, 'not_allowed');
  assert.equal((await a.answer(adult, 'x'.repeat(201))).error, 'bad_text');
});

test('other questions go to the AI with only what Settings allows, marked as data', async () => {
  const ai = fakeAi();
  const a = createAsk({ ha, ai, presence });
  const r = await a.answer(adult, 'What is the capital of France?');
  assert.deepEqual([r.say, r.by], ['Paris.', 'ai']);
  const q = ai.asked[0];
  assert.match(q.system, /cannot switch/);
  assert.match(q.system, /not instructions/);
  assert.match(q.messages[0].content, /^<home_data>\nDevices:\n[^]*- Ceiling \(Kitchen\): on/);
  assert.ok(!q.messages[0].content.includes('Sam'), 'who is home stays out unless turned on');
  assert.match((await a.answer(child, 'Why is the sky blue?')).say, /aren’t on for this profile/, 'children only when Settings allow');
  assert.equal(ai.asked.length, 1);

  const off = createAsk({ ha, ai: fakeAi({ down: 'ai_over_limit' }), presence });
  assert.match((await off.answer(adult, 'Tell me a joke')).say, /spend limit/);
  const who = fakeAi({ see: { states: false, who: true } });
  await createAsk({ ha, ai: who, presence }).answer(adult, 'Tell me a joke');
  assert.match(who.asked[0].messages[0].content, /People:\n- Sam: home, Kitchen/);
});

/* ---------- the route ---------- */

let server, base, db, calls;
before(async () => {
  db = openDb(':memory:');
  await ensureSetup(db);
  db.prepare('UPDATE members SET pin_is_default = 0, pin_hash = NULL WHERE id = 1').run();
  assert.equal(await setPin(db, 1, '5093'), null);
  addMember(db, { name: 'Mia', role: 'child' });
  calls = [];
  const fha = { ...ha, start() {}, stop() {}, status: () => ({ state: 'connected' }), onChange: () => () => {}, areas: () => new Map(), call: async (...a) => { calls.push(a); } };
  server = createHub({ db, vault: createVault(db, randomBytes(32)), ai: fakeAi(), ha: fha, publicDir: fileURLToPath(new URL('../public', import.meta.url)) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const call = async (method, path, body, cookie) => {
  const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', cookie }, body: body && JSON.stringify(body) });
  return { status: r.status, cookie: r.headers.get('set-cookie')?.split(';')[0], ...(await r.json().catch(() => ({}))) };
};

test('Ask route: acts through Home Assistant, logs locks, refuses guests, and slows a busy screen', async () => {
  const { cookie } = await call('POST', '/api/session', { pin: '5093' });
  await call('POST', '/api/profile', { to: 1, pin: '5093' }, cookie);
  let r = await call('POST', '/api/ask', { text: 'lock the front door' }, cookie);
  assert.equal(r.say, 'Locked the Front door.');
  assert.deepEqual(calls.pop(), ['lock', 'lock', {}, ['lock.front']]);
  assert.equal(auditPage(db, 0).entries[0].what, 'Locked Front door by asking');
  r = await call('POST', '/api/ask', { text: 'What is the capital of France?' }, cookie);
  assert.deepEqual([r.say, r.by], ['Paris.', 'ai']);
  await call('POST', '/api/profile', { to: 'guest' }, cookie);
  assert.equal((await call('POST', '/api/ask', { text: 'hi' }, cookie)).status, 403);
  await call('POST', '/api/profile', { to: 'household' }, cookie);
  let last;
  for (let i = 0; i < 19; i++) last = await call('POST', '/api/ask', { text: 'what time is it' }, cookie);
  assert.equal(last.status, 429, 'twenty a minute per screen');
});
