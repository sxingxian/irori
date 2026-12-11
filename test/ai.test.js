import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/db.js';
import { ensureSetup } from '../src/auth.js';
import { setPin } from '../src/members.js';
import { createHub } from '../src/server.js';
import { createVault } from '../src/vault.js';
import { cleanServer, createAi } from '../src/ai.js';
import { auditPage } from '../src/audit.js';

test('a home server address: http or https, no password, no query', () => {
  assert.equal(cleanServer('http://192.168.1.20:11434/'), 'http://192.168.1.20:11434');
  assert.equal(cleanServer(' https://llm.local/v1 '), 'https://llm.local/v1');
  for (const bad of ['ftp://x', 'http://u:p@x', 'http://x/?a=1', 'javascript:alert(1)', 'x'.repeat(201), 5]) assert.equal(cleanServer(bad), null, String(bad));
});

// A stand-in for every provider: records each request, answers by URL.
function fakeFetch() {
  const seen = [];
  const answers = {};
  const f = async (url, opts) => {
    seen.push({ url, headers: opts.headers, body: JSON.parse(opts.body) });
    const a = Object.entries(answers).find(([k]) => url.startsWith(k))?.[1];
    if (!a) throw new Error('offline');
    if (a.status) return { ok: false, status: a.status, text: async () => '{}' };
    return { ok: true, status: 200, text: async () => JSON.stringify(a.json) };
  };
  return { f, seen, answers };
}

test('settings: keys are write-only, removed providers lose their key, bad input is refused', () => {
  const db = openDb(':memory:');
  const vault = createVault(db, randomBytes(32));
  const ai = createAi(db, vault);
  assert.equal(ai.save({ list: [{ k: 'nope' }] }).error, 'bad_kind');
  assert.equal(ai.save({ list: [{ k: 'local', url: 'ftp://x' }] }).error, 'bad_server');
  assert.equal(ai.save({ list: [{ k: 'anthropic', model: 'a b' }] }).error, 'bad_model');
  assert.equal(ai.save({ list: [], cap: 501 }).error, 'bad_cap');
  assert.equal(ai.save({ list: [{ k: 'openai', pin: -1 }] }).error, 'bad_price');
  ai.save({ list: [{ k: 'anthropic', on: true, model: 'claude-haiku-5-5', key: 'sk-ant-secret-Q7xa' }], see: { who: true, junk: true } });
  const s = ai.status();
  assert.equal(s.list[0].keyEnd, 'Q7xa');
  assert.equal(s.list[0].ready, true);
  assert.equal(s.list[0].known, true, 'its price is known');
  assert.ok(!JSON.stringify(s).includes('secret'), 'the key never comes back');
  assert.deepEqual(s.see, { states: true, cal: true, todo: false, who: true }, 'unknown switches are dropped');
  const id = s.list[0].id;
  ai.save({ list: [{ id, on: false, model: 'claude-haiku-5-5' }] });
  assert.equal(ai.status().list[0].keySaved, true, 'saving without a key keeps it');
  ai.save({ list: [] });
  assert.equal(vault.peek(`ai_key:${id}`).saved, false);
});

test('ask: providers in order, the right request for each, spend counted, the limit holds', async () => {
  const db = openDb(':memory:');
  const vault = createVault(db, randomBytes(32));
  const net = fakeFetch();
  const ai = createAi(db, vault, { fetch: net.f, now: () => Date.parse('2026-12-12T00:00:00Z') });
  ai.save({ cap: 1, list: [
    { k: 'local', on: true, url: 'http://192.168.1.20:11434', model: 'llama3.1:8b' },
    { k: 'anthropic', on: true, model: 'claude-haiku-5-5', key: 'sk-ant-key-1234' },
    { k: 'gemini', on: true, model: 'gemini-x', key: 'g-key-5678', pin: 1, pout: 2 },
    { k: 'openai', on: true, model: 'some-model', key: 'sk-oa-9999' },
  ] });
  net.answers['https://api.anthropic.com'] = { json: { content: [{ type: 'text', text: 'Hello from Claude' }], usage: { input_tokens: 1_000_000, output_tokens: 0 }, stop_reason: 'end_turn' } };
  // The local model is down: Claude answers, at Haiku's price.
  let r = await ai.ask({ system: 'S', messages: [{ role: 'user', content: 'Hi' }] });
  assert.deepEqual(r.text, 'Hello from Claude');
  assert.equal(net.seen[0].url, 'http://192.168.1.20:11434/v1/chat/completions');
  assert.equal(net.seen[0].headers.authorization, undefined, 'no key for a local model');
  const c = net.seen[1];
  assert.equal(c.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(c.headers['x-api-key'], 'sk-ant-key-1234');
  assert.equal(c.headers['anthropic-version'], '2023-06-01');
  assert.deepEqual([c.body.model, c.body.system, c.body.messages], ['claude-haiku-5-5', 'S', [{ role: 'user', content: 'Hi' }]]);
  assert.equal(ai.status().spend.usd, 0.1);

  // Claude refuses the key: Gemini is next, with its own shape.
  net.answers['https://api.anthropic.com'] = { status: 401 };
  net.answers['https://generativelanguage.googleapis.com'] = { json: { candidates: [{ content: { parts: [{ text: 'Gemini here' }] } }], usageMetadata: { promptTokenCount: 450_000, candidatesTokenCount: 0 } } };
  net.seen.length = 0;
  r = await ai.ask({ system: 'S', messages: [{ role: 'user', content: 'Hi' }, { role: 'assistant', content: 'Yo' }] });
  assert.equal(r.text, 'Gemini here');
  const g = net.seen.at(-1);
  assert.equal(g.url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-x:generateContent');
  assert.equal(g.headers['x-goog-api-key'], 'g-key-5678');
  assert.deepEqual(g.body.contents.map((x) => x.role), ['user', 'model']);
  assert.equal(ai.status().spend.usd, 0.55);

  // Gemini pushes the month to the limit; OpenAI's price is unknown, so it is skipped too.
  net.answers['https://generativelanguage.googleapis.com'].json.usageMetadata.promptTokenCount = 500_000;
  await ai.ask({ system: 'S', messages: [{ role: 'user', content: 'Hi' }] });
  net.seen.length = 0;
  r = await ai.ask({ system: 'S', messages: [{ role: 'user', content: 'Hi' }] });
  assert.equal(r.error, 'ai_over_limit');
  assert.deepEqual(net.seen.map((x) => x.url), ['http://192.168.1.20:11434/v1/chat/completions'], 'only the local model is still tried');
});

test('internet down: "fixed sentences only" stops after the first cloud failure', async () => {
  const db = openDb(':memory:');
  const net = fakeFetch();
  const ai = createAi(db, createVault(db, randomBytes(32)), { fetch: net.f });
  ai.save({ offline: 'rules', list: [{ k: 'anthropic', on: true, model: 'claude-haiku-5-5', key: 'k-1234567' }, { k: 'local', on: true, url: 'http://10.0.0.2:1234', model: 'm' }] });
  assert.equal((await ai.ask({ system: 'S', messages: [] })).error, 'ai_unreachable');
  assert.equal(net.seen.length, 1);
  ai.save({ offline: 'local', list: ai.settings().list });
  net.answers['http://10.0.0.2:1234'] = { json: { choices: [{ message: { content: 'local reply' } }], usage: { prompt_tokens: 5, completion_tokens: 2 } } };
  assert.equal((await ai.ask({ system: 'S', messages: [] })).text, 'local reply');
  assert.equal(ai.status().spend.usd, 0, 'local models cost nothing');
});

/* ---------- the routes ---------- */

let server, base, db;
before(async () => {
  db = openDb(':memory:');
  await ensureSetup(db);
  db.prepare('UPDATE members SET pin_is_default = 0, pin_hash = NULL WHERE id = 1').run();
  assert.equal(await setPin(db, 1, '5093'), null);
  const vault = createVault(db, randomBytes(32));
  const net = fakeFetch();
  net.answers['https://api.anthropic.com'] = { json: { content: [{ type: 'text', text: 'Hello, everyone.' }], usage: { input_tokens: 20, output_tokens: 5 } } };
  server = createHub({ db, vault, ai: createAi(db, vault, { fetch: net.f }), ha: { start() {}, stop() {}, status: () => ({}), health: () => 'off', onChange: () => () => {}, entities: () => [], areas: () => new Map() }, publicDir: fileURLToPath(new URL('../public', import.meta.url)) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const call = async (method, path, body, cookie) => {
  const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', cookie }, body: body && JSON.stringify(body) });
  return { status: r.status, cookie: r.headers.get('set-cookie')?.split(';')[0], ...(await r.json().catch(() => ({}))) };
};

test('AI routes: admins only, logged, and the test button', async () => {
  const { cookie } = await call('POST', '/api/session', { pin: '5093' });
  assert.equal((await call('GET', '/api/ai', undefined, cookie)).status, 403, 'Settings are locked');
  await call('POST', '/api/admin', { pin: '5093' }, cookie);
  let r = await call('PUT', '/api/ai', { list: [{ k: 'anthropic', on: true, model: 'claude-haiku-5-5', key: 'sk-ant-abcdefgh' }] }, cookie);
  assert.equal(r.status, 200);
  assert.equal(auditPage(db, 0).entries[0].what, 'Changed the AI settings');
  r = await call('POST', `/api/ai/${r.ai.list[0].id}/test`, {}, cookie);
  assert.equal(r.reply, 'Hello, everyone.');
  assert.equal((await call('POST', '/api/ai/000000000000/test', {}, cookie)).status, 404);
});
