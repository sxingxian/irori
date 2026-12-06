import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { openDb } from '../src/db.js';
import { createVault } from '../src/vault.js';
import { createNotion, schemaOf } from '../src/notion.js';
import { createListLinks } from '../src/listlinks.js';
import { listsFor, listTodos } from '../src/todos.js';
import { createNoteLinks } from '../src/notelinks.js';
import { listNotes } from '../src/notes.js';

const KEY = 'ntn_abcdefghijklmnopqrstuvwxyz0123';
const res = (status, data, headers = {}) => ({ ok: status < 400, status, headers: new Headers(headers), json: async () => data });
const CHORES = { Name: { type: 'title', title: {} }, Done: { type: 'checkbox', checkbox: {} }, When: { type: 'date', date: {} } };
const PROJECTS = { Task: { type: 'title', title: {} }, State: { type: 'status', status: { options: [{ id: 'o1', name: 'Not started' }, { id: 'o2', name: 'Doing' }, { id: 'o3', name: 'Done' }], groups: [{ name: 'To-do', option_ids: ['o1'] }, { name: 'In progress', option_ids: ['o2'] }, { name: 'Complete', option_ids: ['o3'] }] } } };
const title = (t) => [{ plain_text: t }];

function fake() {
  const sent = [];
  const state = { busy: 0 };
  const fetch = async (url, opts) => {
    url = String(url);
    const body = opts.body ? JSON.parse(opts.body) : null;
    sent.push({ url, method: opts.method, body, auth: opts.headers.authorization, version: opts.headers['notion-version'] });
    if (state.busy > 0) { state.busy--; return res(429, {}, { 'retry-after': '1' }); }
    if (state.refuse) return res(401, {});
    if (url.endsWith('/v1/users/me')) return res(200, { bot: { workspace_name: 'Tan family' } });
    if (url.endsWith('/v1/search')) return res(200, { results: [{ id: 'ds1', title: title('Chores'), properties: CHORES }, { id: 'ds2', title: title('Projects'), properties: PROJECTS }, { id: 'ds3', title: title('Reading log'), properties: { Name: { type: 'title' } } }], has_more: false });
    if (url.endsWith('/v1/data_sources/ds1')) return res(200, { properties: CHORES });
    if (url.endsWith('/v1/data_sources/ds2')) return res(200, { properties: PROJECTS });
    if (url.endsWith('/v1/data_sources/ds1/query')) return res(200, { results: [
      { object: 'page', id: 'r1', last_edited_time: '2026-12-01T00:00:00Z', properties: { Name: { title: title('Bins out') }, Done: { checkbox: false }, When: { date: { start: '2026-12-09T20:00:00.000+00:00' } } } },
      { object: 'page', id: 'r2', last_edited_time: '2026-12-02T00:00:00Z', properties: { Name: { title: title('Fix tap') }, Done: { checkbox: true }, When: { date: null } } },
    ], has_more: false });
    if (url.endsWith('/v1/data_sources/ds2/query')) return res(200, { results: [{ object: 'page', id: 'q1', last_edited_time: '2026-12-03T00:00:00Z', properties: { Task: { title: title('Paint fence') }, State: { status: { id: 'o3' } } } }], has_more: false });
    if (url.endsWith('/v1/pages') && opts.method === 'POST') return res(200, { id: 'new-1' });
    if (url.includes('/v1/pages/') && opts.method === 'PATCH') return body.in_trash ? res(404, {}) : res(200, { id: url.split('/').pop() });
    return res(404, {});
  };
  return { sent, state, fetch };
}

test('only databases with a title and a done column count as lists', () => {
  assert.deepEqual(schemaOf(CHORES), { title: 'Name', checkbox: 'Done', date: 'When' });
  const s = schemaOf(PROJECTS);
  assert.equal(s.doneName, 'Done');
  assert.equal(s.openName, 'Not started');
  assert.equal(schemaOf({ Name: { type: 'title' } }), null);
});

test('a pasted Notion key is checked, kept sealed, and lists sync both ways', async () => {
  const db = openDb(':memory:');
  const vault = createVault(db, randomBytes(32));
  const f = fake();
  const notion = createNotion({ fetch: f.fetch, wait: async () => {} });
  const ll = createListLinks(db, vault, { tz: 'Asia/Singapore', providers: { notion } });
  await assert.rejects(notion.start('home', { token: 'secret' }), { code: 'bad_notion_key' });
  assert.equal(f.sent.length, 0, 'a bad key never leaves the hub');
  f.state.refuse = true;
  await assert.rejects(notion.start('home', { token: KEY }), { code: 'notion_key_refused' });
  f.state.refuse = false;
  f.state.busy = 1; // Notion asks us to wait once
  const flow = await notion.start('home', { token: ` ${KEY} ` });
  assert.equal(flow.email, 'Tan family');
  assert.deepEqual(flow.calendars.map((c) => c.name), ['Chores', 'Projects'], 'a database with no done column is not offered');
  assert.ok(f.sent.every((x) => x.url.startsWith('https://api.notion.com/') && x.auth === `Bearer ${KEY}` && x.version === '2026-03-11'));
  assert.equal((await ll.addAccount({ provider: 'notion', owner: 'home', flowId: flow.flowId, remoteIds: ['ds1', 'ds2'] })).added, 2);
  const acc = db.prepare("SELECT id FROM accounts WHERE provider = 'notion_todo'").get().id;
  assert.equal(vault.get(`oauth:${acc}`), KEY);
  assert.ok(!JSON.stringify(ll.list('home')).includes(KEY), 'the key never goes back to a screen');

  const profile = { kind: 'member', id: null, role: 'admin' };
  const [chores, projects] = listsFor(db, { kind: 'household' });
  assert.equal(chores.service, 'notion_todo');
  const c = listTodos(db, profile, chores.id);
  assert.deepEqual(c.open.items.map((t) => [t.text, t.due]), [['Bins out', '2026-12-10']], 'a moment becomes the home’s day');
  assert.equal(c.done.items[0].text, 'Fix tap');
  assert.equal(listTodos(db, profile, projects.id).done.items[0].text, 'Paint fence', 'a status in the Complete group is done');

  await ll.writeTodo(chores.id, 'add', null, { text: 'Water plants', due: '2026-12-11' });
  assert.deepEqual(f.sent.at(-1).body, { parent: { type: 'data_source_id', data_source_id: 'ds1' }, properties: { Name: { title: [{ text: { content: 'Water plants' } }] }, When: { date: { start: '2026-12-11' } } } });
  await ll.writeTodo(chores.id, 'done', 'r1', { done: true });
  assert.deepEqual(f.sent.at(-1).body, { properties: { Done: { checkbox: true } } });
  await ll.writeTodo(projects.id, 'done', 'q1', { done: false });
  assert.deepEqual(f.sent.at(-1).body, { properties: { State: { status: { name: 'Not started' } } } });
  assert.equal((await ll.writeTodo(projects.id, 'update', 'q1', { due: '2026-12-11' })).error, 'notion_no_date');
  assert.deepEqual(await ll.writeTodo(chores.id, 'remove', 'r2', {}), { remoteId: 'r2' }, 'already gone there is fine');
  assert.deepEqual(f.sent.at(-1).body, { in_trash: true });
});

test('pages inside a picked Notion page become notes, edited back as markdown', async () => {
  const db = openDb(':memory:');
  const vault = createVault(db, randomBytes(32));
  const sent = [];
  let edited = '2026-12-01T00:00:00.000Z';
  const fetch = async (url, opts) => {
    url = String(url);
    const body = opts.body ? JSON.parse(opts.body) : null;
    sent.push({ url, method: opts.method, body });
    const u = new URL(url);
    if (u.pathname === '/v1/users/me') return res(200, { bot: { workspace_name: 'Tan family' } });
    if (u.pathname === '/v1/search') return res(200, { results: [
      { id: 'home', parent: { type: 'workspace' }, properties: { title: { type: 'title', title: title('Home notes') } } },
      { id: 'row', parent: { type: 'data_source_id' }, properties: { Name: { type: 'title', title: title('A database row') } } },
    ] });
    if (u.pathname === '/v1/blocks/home/children') return res(200, { results: [{ type: 'paragraph', id: 'b0' }, { type: 'child_page', id: 'p1' }, { type: 'child_page', id: 'p2' }] });
    if (u.pathname === '/v1/pages/p1') return res(200, { id: 'p1', last_edited_time: edited, properties: { title: { type: 'title', title: title('Wifi') } } });
    if (u.pathname === '/v1/pages/p2') return res(200, { id: 'p2', last_edited_time: '2026-11-01T00:00:00.000Z', properties: { title: { type: 'title', title: title('Boiler') } } });
    if (u.pathname === '/v1/pages/p1/markdown') return opts.method === 'PATCH' ? res(200, {}) : res(200, { markdown: 'Name: **tan-home**', truncated: false, unknown_block_ids: [] });
    if (u.pathname === '/v1/pages/p2/markdown') return res(200, { markdown: 'Manual\n<page url="x">Parts</page>\nCall {color="red"}', truncated: false, unknown_block_ids: [] });
    return res(404, {});
  };
  const notion = createNotion({ kind: 'notes', fetch, wait: async () => {}, now: () => Date.parse('2026-12-06T00:00:00Z') });
  const nl = createNoteLinks(db, vault, { tz: 'Asia/Singapore', providers: { notion } });
  const flow = await notion.start('home', { token: KEY });
  assert.deepEqual(flow.calendars.map((c) => c.name), ['Home notes'], 'database rows are not offered');
  assert.equal((await nl.addAccount({ provider: 'notion', owner: 'home', flowId: flow.flowId, remoteIds: ['home'] })).added, 1);

  const admin = { kind: 'member', id: null, role: 'admin' };
  const [wifi, boiler] = listNotes(db, admin).notes;
  assert.equal(wifi.text, 'Wifi\n\nName: **tan-home**');
  assert.equal(wifi.by, 'Notion');
  assert.equal(wifi.canWrite, true);
  assert.equal(boiler.text, 'Boiler\n\nManual\nParts\nCall', 'tags are dropped from what is shown');
  assert.equal(boiler.canWrite, false, 'a page with a sub-page or colour would lose it, so it is read-only');

  const src = db.prepare('SELECT id FROM note_sources').get().id;
  const before = sent.length;
  await nl.sync('home', src);
  assert.ok(!sent.slice(before).some((x) => x.url.endsWith('/markdown')), 'unchanged pages are not fetched again');

  await nl.writeNote(src, 'p1', 'Wi-fi\n\nName: **tan-home**\nKey: on the router');
  const [md, ttl] = sent.slice(-2);
  assert.deepEqual(md.body, { type: 'replace_content', markdown_version: 'v2', replace_content: { new_str: 'Name: **tan-home**\nKey: on the router' } });
  assert.deepEqual(ttl.body, { properties: { title: { title: [{ text: { content: 'Wi-fi' } }] } } });
  assert.ok(!md.body.replace_content.allow_deleting_content, 'never allowed to delete sub-pages there');
});
