import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { openDb } from '../src/db.js';
import { createVault } from '../src/vault.js';
import { createGoogleTasks } from '../src/google.js';
import { createListLinks } from '../src/listlinks.js';
import { listsFor, listTodos } from '../src/todos.js';

const json = (status, data) => ({ ok: status < 400, status, json: async () => data });
const idToken = (email) => `x.${Buffer.from(JSON.stringify({ email })).toString('base64url')}.y`;
const BACK = 'https://hub.tail1234.ts.net/oauth/google';

function setup() {
  const db = openDb(':memory:');
  const vault = createVault(db, randomBytes(32));
  const sent = [];
  const fetch = async (url, opts = {}) => {
    url = String(url);
    const form = opts.body instanceof URLSearchParams ? Object.fromEntries(opts.body) : null;
    sent.push({ url, method: opts.method ?? 'GET', body: form ?? (opts.body ? JSON.parse(opts.body) : null) });
    if (url.endsWith('/token') && form.grant_type === 'authorization_code') return form.code === 'good' ? json(200, { access_token: 'a', refresh_token: 'ref', id_token: idToken('sam@gmail.com') }) : json(400, { error: 'invalid_grant' });
    if (url.endsWith('/token')) return json(200, { access_token: 'a2' });
    if (url.includes('/users/@me/lists?')) return json(200, { items: [{ id: 'L1', title: 'My Tasks' }, { id: 'L2', title: 'Groceries' }] });
    if (url.includes('/lists/L1/tasks?')) return json(200, { items: [
      { id: 't1', title: 'Pay conservancy', status: 'needsAction', due: '2026-12-10T00:00:00.000Z' },
      { id: 't2', title: 'Return books', status: 'completed', completed: '2026-12-05T03:00:00.000Z' },
      { id: 't3', title: 'Gone', status: 'needsAction', deleted: true },
    ] });
    if (url.includes('/lists/L2/tasks?')) return json(200, { items: [] });
    if (opts.method === 'POST') return json(200, { id: 'new1' });
    if (opts.method === 'PATCH') return json(200, { id: url.split('/').pop() });
    if (opts.method === 'DELETE') return { ok: true, status: 204, json: async () => ({}) };
    return json(404, {});
  };
  const google = createGoogleTasks(vault, { fetch });
  google.setApp({ clientId: '1234567890-abc.apps.googleusercontent.com', clientSecret: 'GOCSPX-abcdefghijkl' });
  const ll = createListLinks(db, vault, { tz: 'Asia/Singapore', providers: { google } });
  return { db, vault, google, ll, sent };
}

test('Google Tasks signs in through the browser with PKCE, and the way back works once', async () => {
  const { google, sent } = setup();
  await assert.rejects(google.start('home', { redirectUri: 'javascript:alert(1)' }), { code: 'bad_redirect' });
  const f = await google.start('home', { redirectUri: BACK });
  const u = new URL(f.authUrl);
  assert.equal(u.origin + u.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  const q = Object.fromEntries(u.searchParams);
  assert.equal(q.scope, 'openid email https://www.googleapis.com/auth/tasks', 'tasks only, no calendar');
  assert.equal(q.redirect_uri, BACK);
  assert.equal(q.code_challenge_method, 'S256');
  assert.ok(q.state.length >= 40 && q.state !== f.flowId, 'the way back carries its own secret, not the flow id');
  assert.deepEqual(await google.poll(f.flowId, 'home'), { pending: true });
  assert.deepEqual(await google.complete({ state: 'x'.repeat(43), code: 'good' }), { error: 'flow_expired' }, 'an unknown state does nothing');

  assert.deepEqual(await google.complete({ state: q.state, code: 'good' }), { ok: true });
  const swap = sent.find((x) => x.body?.grant_type === 'authorization_code').body;
  assert.equal(createHash('sha256').update(swap.code_verifier).digest('base64url'), q.code_challenge, 'the code is proved with the verifier');
  assert.equal(swap.redirect_uri, BACK);
  assert.deepEqual(await google.complete({ state: q.state, code: 'good' }), { error: 'flow_expired' }, 'a state works once');
  assert.deepEqual(await google.poll(f.flowId, 4), { error: 'flow_expired' }, 'only the owner sees it');
  const done = await google.poll(f.flowId, 'home');
  assert.equal(done.email, 'sam@gmail.com');
  assert.deepEqual(done.calendars.map((c) => c.name), ['My Tasks', 'Groceries']);

  const no = await google.start('home', { redirectUri: BACK });
  await google.complete({ state: new URL(no.authUrl).searchParams.get('state'), error: 'access_denied' });
  assert.deepEqual(await google.poll(no.flowId, 'home'), { error: 'signin_declined' });
});

test('Google Tasks lists sync both ways', async () => {
  const { db, vault, google, ll, sent } = setup();
  const f = await google.start('home', { redirectUri: BACK });
  await google.complete({ state: new URL(f.authUrl).searchParams.get('state'), code: 'good' });
  await google.poll(f.flowId, 'home');
  assert.equal((await ll.addAccount({ provider: 'google', owner: 'home', flowId: f.flowId, remoteIds: ['L1'] })).added, 1);
  const acc = db.prepare("SELECT id FROM accounts WHERE provider = 'google_todo'").get().id;
  assert.equal(vault.get(`oauth:${acc}`), 'ref', 'the refresh token is sealed in the vault');

  const [list] = listsFor(db, { kind: 'household' });
  const view = listTodos(db, { kind: 'member', id: null, role: 'admin' }, list.id);
  assert.deepEqual(view.open.items.map((t) => [t.text, t.due]), [['Pay conservancy', '2026-12-10']]);
  assert.deepEqual(view.done.items.map((t) => t.text), ['Return books'], 'deleted tasks are left out');

  await ll.writeTodo(list.id, 'add', null, { text: 'Kopi beans', due: '2026-12-11' });
  assert.deepEqual(sent.at(-1).body, { title: 'Kopi beans', due: '2026-12-11T00:00:00.000Z' });
  await ll.writeTodo(list.id, 'done', 't2', { done: false });
  assert.deepEqual(sent.at(-1).body, { status: 'needsAction', completed: null });
  assert.ok(sent.every((x) => /^https:\/\/(oauth2|tasks)\.googleapis\.com\//.test(x.url)), 'only Google’s own hosts');
});

test('without a Tailscale address, the person pastes the way back, and only the right one counts', async () => {
  const { google } = setup();
  const local = 'http://localhost/oauth/google';
  const f = await google.start('home', { redirectUri: local });
  const state = new URL(f.authUrl).searchParams.get('state');
  for (const bad of ['nonsense', `https://evil.example/oauth/google?state=${state}&code=good`, `${local}?state=other&code=good`, `${local}?state=${state}&code=good`.padEnd(5000, 'x')]) {
    assert.deepEqual(await google.paste(f.flowId, 'home', bad), { error: 'bad_address' }, bad.slice(0, 40));
  }
  assert.deepEqual(await google.paste(f.flowId, 4, `${local}?state=${state}&code=good`), { error: 'flow_expired' }, 'only the owner can finish it');
  const r = await google.paste(f.flowId, 'home', ` ${local}?state=${state}&code=good&scope=x `);
  assert.equal(r.done, true);
  assert.equal(r.email, 'sam@gmail.com');
});
