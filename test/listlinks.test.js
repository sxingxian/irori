import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { openDb } from '../src/db.js';
import { createVault } from '../src/vault.js';
import { createMicrosoftTodo, todoDay } from '../src/microsoft.js';
import { createListLinks } from '../src/listlinks.js';
import { listsFor, listTodos, prepareAddTodo, prepareDone, prepareUpdateTodo, renameList, removeList, saveAddTodo } from '../src/todos.js';

const json = (status, data) => ({ ok: status < 400, status, json: async () => data });
const idToken = (email) => `x.${Buffer.from(JSON.stringify({ email })).toString('base64url')}.y`;

// A pretend Microsoft Graph for To Do that records what the hub sent.
function fake() {
  const state = { email: 'sam@outlook.com', refuse: false, tasks: [
    { id: 't1', title: 'Buy milk', status: 'notStarted', dueDateTime: { dateTime: '2026-12-09T16:00:00.0000000', timeZone: 'UTC' } },
    { id: 't2', title: 'Call plumber', status: 'completed', completedDateTime: { dateTime: '2026-12-01T00:00:00.0000000', timeZone: 'UTC' } },
  ] };
  const sent = [];
  const fetch = async (url, opts = {}) => {
    url = String(url);
    const form = opts.body instanceof URLSearchParams ? Object.fromEntries(opts.body) : null;
    sent.push({ url, method: opts.method ?? 'GET', body: form ?? (opts.body ? JSON.parse(opts.body) : null) });
    if (url.endsWith('/devicecode')) return json(200, { device_code: 'dev', user_code: 'CODE', expires_in: 900, interval: 5 });
    if (url.endsWith('/token') && form.grant_type.endsWith('device_code')) return json(200, { access_token: 'a', refresh_token: `ref-${sent.length}`, id_token: idToken(state.email) });
    if (url.endsWith('/token')) return json(200, { access_token: 'a2', refresh_token: 'rotated' });
    if (url.includes('/me/todo/lists?')) return json(200, { value: [{ id: 'L1', displayName: 'Tasks', wellknownListName: 'defaultList' }, { id: 'L2', displayName: 'Groceries' }, { id: 'FE', displayName: 'Flagged email', wellknownListName: 'flaggedEmails' }] });
    if (state.refuse && opts.method && opts.method !== 'GET') return json(403, {});
    if (url.includes('/tasks?')) return json(200, { value: state.tasks });
    if (opts.method === 'POST') return json(201, { id: 'new-1' });
    if (opts.method === 'PATCH') return json(200, { id: url.split('/').pop() });
    if (opts.method === 'DELETE') return { ok: true, status: 204, json: async () => ({}) };
    return json(404, {});
  };
  return { sent, fetch, state };
}

function setup() {
  const db = openDb(':memory:');
  const vault = createVault(db, randomBytes(32));
  let t = Date.UTC(2026, 11, 6);
  const now = () => t;
  const f = fake();
  const microsoft = createMicrosoftTodo(vault, { fetch: f.fetch, now });
  microsoft.setApp({ clientId: '3f2504e0-4f89-11d3-9a0c-0305e82c3301' });
  const ll = createListLinks(db, vault, { tz: 'Asia/Singapore', now, providers: { microsoft } });
  db.prepare("INSERT INTO members (id, name, role, created_at) VALUES (4, 'Sam', 'adult', 0), (5, 'Kit', 'child', 0)").run();
  const signIn = async (owner, { write = false } = {}) => {
    const flow = await microsoft.start(owner, { write });
    t += 5000;
    const r = await microsoft.poll(flow.flowId, owner);
    return { flowId: flow.flowId, lists: r.calendars };
  };
  const adult = { kind: 'member', id: 4, role: 'adult', name: 'Sam' };
  const child = { kind: 'member', id: 5, role: 'child', name: 'Kit' };
  return { db, vault, ll, f, signIn, adult, child };
}

test('To Do due days become the home’s day', () => {
  assert.equal(todoDay({ dateTime: '2026-12-09T16:00:00.0000000', timeZone: 'UTC' }, 'Asia/Singapore'), '2026-12-10');
  assert.equal(todoDay({ dateTime: '2026-12-10T00:00:00.0000000', timeZone: 'Singapore Standard Time' }, 'Asia/Singapore'), '2026-12-10');
  assert.equal(todoDay(undefined, 'Asia/Singapore'), null);
});

test('linking To Do asks only to read tasks; linked lists are read-only copies', async () => {
  const s = setup();
  const { flowId, lists } = await s.signIn('home');
  assert.match(s.f.sent.find((x) => x.url.endsWith('/devicecode')).body.scope, /Tasks\.Read$/);
  assert.deepEqual(lists.map((l) => l.name), ['Tasks', 'Groceries'], 'flagged emails is not a list');
  s.db.prepare("INSERT INTO lists (owner_id, name, created_at) VALUES (NULL, 'Tasks', 0)").run();
  assert.equal((await s.ll.addAccount({ provider: 'microsoft', owner: 'home', flowId, remoteIds: ['L1'] })).added, 1);
  const linked = listsFor(s.db, s.adult).find((l) => l.linked);
  assert.equal(linked.name, 'Tasks 2', 'a name already used gets a number');
  assert.equal(linked.service, 'microsoft_todo');
  assert.equal(linked.canWrite, false);
  const page = listTodos(s.db, s.adult, linked.id);
  assert.deepEqual(page.open.items.map((x) => [x.text, x.due]), [['Buy milk', '2026-12-10']]);
  assert.equal(page.done.items[0].text, 'Call plumber');
  assert.equal(prepareAddTodo(s.db, s.adult, linked.id, { text: 'x' }).error, 'read_only');
  assert.equal(renameList(s.db, s.adult, linked.id, { name: 'y' }).error, 'read_only');
  assert.equal(s.ll.setWritable('home', linked.id, true).error, 'needs_write_signin');
  assert.equal(s.vault.get(`oauth:${s.db.prepare('SELECT account_id FROM lists WHERE id = ?').get(linked.id).account_id}`), 'rotated', 'the newest refresh token is kept');
});

test('"Edit here" needs the same account to allow changes; then changes go to To Do first', async () => {
  const s = setup();
  const first = await s.signIn('home');
  await s.ll.addAccount({ provider: 'microsoft', owner: 'home', flowId: first.flowId, remoteIds: ['L1'] });
  const id = listsFor(s.db, s.adult)[0].id;
  s.f.state.email = 'someone@else.com';
  const wrong = await s.signIn('home', { write: true });
  assert.equal((await s.ll.allowWrite({ provider: 'microsoft', owner: 'home', flowId: wrong.flowId, listId: id })).error, 'wrong_account');
  s.f.state.email = 'sam@outlook.com';
  const readOnly = await s.signIn('home');
  assert.equal((await s.ll.allowWrite({ provider: 'microsoft', owner: 'home', flowId: readOnly.flowId, listId: id })).error, 'flow_expired', 'a read-only sign-in is not enough');
  const ok = await s.signIn('home', { write: true });
  assert.match(s.f.sent.filter((x) => x.url.endsWith('/devicecode')).at(-1).body.scope, /Tasks\.ReadWrite$/);
  assert.equal((await s.ll.allowWrite({ provider: 'microsoft', owner: 'home', flowId: ok.flowId, listId: id })).account, 'sam@outlook.com');
  const list = listsFor(s.db, s.adult)[0];
  assert.equal(list.canWrite, true);
  assert.equal(listsFor(s.db, s.child)[0].canWrite, false, 'children still change only their own lists');

  const ready = prepareAddTodo(s.db, s.adult, id, { text: 'Bins out', due: '2026-12-10' });
  assert.equal(prepareAddTodo(s.db, s.adult, id, { text: 'x', forId: 5 }).error, 'bad_value', 'To Do has no household members');
  const at = await s.ll.writeTodo(id, 'add', null, { text: ready.value.text, due: ready.value.due });
  assert.equal(at.remoteId, 'new-1');
  const post = s.f.sent.find((x) => x.method === 'POST' && x.url.endsWith('/lists/L1/tasks'));
  assert.deepEqual(post.body, { title: 'Bins out', dueDateTime: { dateTime: '2026-12-09T16:00:00', timeZone: 'UTC' } });
  const todo = saveAddTodo(s.db, s.adult, ready, at.remoteId).todo;

  const tick = prepareDone(s.db, s.adult, todo.id, true);
  await s.ll.writeTodo(id, 'done', 'new-1', tick.value);
  assert.deepEqual(s.f.sent.at(-1).body, { status: 'completed' });
  const rename = prepareUpdateTodo(s.db, s.adult, todo.id, { due: null });
  await s.ll.writeTodo(id, 'update', 'new-1', rename.value);
  assert.deepEqual(s.f.sent.at(-1).body, { dueDateTime: null }, 'only what changed is sent');

  s.f.state.refuse = true;
  assert.equal((await s.ll.writeTodo(id, 'remove', 'new-1', {})).error, 'no_write_access');
  s.ll.setWritable('home', id, false);
  assert.equal((await s.ll.writeTodo(id, 'remove', 'new-1', {})).error, 'read_only');
});

test('sync keeps to-do ids, drops ones removed there, and unlinking signs out', async () => {
  const s = setup();
  const first = await s.signIn(4);
  await s.ll.addAccount({ provider: 'microsoft', owner: 4, flowId: first.flowId, remoteIds: ['L1', 'L2'] });
  const id = s.ll.list(4)[0].id;
  const before = s.db.prepare("SELECT id FROM todos WHERE remote_id = 't1'").get().id;
  s.f.state.tasks = [{ ...s.f.state.tasks[0], title: 'Buy oat milk' }];
  assert.deepEqual(await s.ll.sync(4, id), { ok: true });
  const after = s.db.prepare('SELECT id, text FROM todos WHERE list_id = ?').all(id).map((r) => ({ ...r }));
  assert.deepEqual(after, [{ id: before, text: 'Buy oat milk' }]);
  assert.equal((await s.ll.sync('home', id)).error, 'not_found', 'only its owner syncs it');
  assert.equal(removeList(s.db, s.adult, id).error, 'read_only');
  const account = s.db.prepare('SELECT account_id FROM lists WHERE id = ?').get(id).account_id;
  await s.ll.remove(4, id);
  assert.ok(s.vault.get(`oauth:${account}`), 'still signed in for the other list');
  await s.ll.remove(4, s.ll.list(4)[0].id);
  assert.equal(s.vault.get(`oauth:${account}`), null);
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM accounts').get().n, 0);
});
