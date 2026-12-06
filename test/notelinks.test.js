import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { openDb } from '../src/db.js';
import { createVault } from '../src/vault.js';
import { createMicrosoftNotes, htmlText } from '../src/microsoft.js';
import { createNoteLinks } from '../src/notelinks.js';
import { listNotes, pinNote, pinnedFor, prepareUpdateNote, removeNote, saveUpdateNote } from '../src/notes.js';

const json = (status, data) => ({ ok: status < 400, status, json: async () => data, text: async () => String(data) });
const idToken = (email) => `x.${Buffer.from(JSON.stringify({ email })).toString('base64url')}.y`;

function setup() {
  const db = openDb(':memory:');
  const vault = createVault(db, randomBytes(32));
  const state = { pages: [{ id: 'p1', title: 'Wi-Fi', lastModifiedDateTime: '2026-12-01T10:00:00Z' }, { id: 'p2', title: 'Bin days', lastModifiedDateTime: '2026-12-02T10:00:00Z' }],
    html: { p1: '<p>Name: Home&amp;Co</p><script>alert(1)</script>', p2: '<ul><li>Blue: Mon</li><li>Green: Thu</li></ul>' } };
  const sent = [];
  const fetch = async (url, opts = {}) => {
    url = String(url);
    const form = opts.body instanceof URLSearchParams ? Object.fromEntries(opts.body) : null;
    sent.push({ url, method: opts.method ?? 'GET', body: form ?? opts.body, type: opts.headers?.['content-type'] });
    if (url.endsWith('/devicecode')) return json(200, { device_code: 'dev', user_code: 'CODE', expires_in: 900, interval: 5 });
    if (url.endsWith('/token') && form.grant_type.endsWith('device_code')) return json(200, { access_token: 'a', refresh_token: 'ref', id_token: idToken('sam@outlook.com') });
    if (url.endsWith('/token')) return json(200, { access_token: 'a2' });
    if (url.includes('/me/onenote/sections?')) return json(200, { value: [{ id: 'S1', displayName: 'House', parentNotebook: { displayName: 'Home' } }] });
    if (url.includes('/pages?')) return json(200, { value: state.pages });
    if (opts.method === 'POST' && url.endsWith('/sections/S1/pages')) return state.refuse ? json(403, {}) : json(201, { id: 'p9' });
    if (opts.method === 'DELETE') return { ok: true, status: 204, json: async () => ({}) };
    const m = url.match(/\/pages\/(\w+)\/content$/);
    if (m) return json(200, state.html[m[1]]);
    return json(404, {});
  };
  let t = Date.UTC(2026, 11, 6);
  const now = () => t;
  const microsoft = createMicrosoftNotes(vault, { fetch, now });
  microsoft.setApp({ clientId: '3f2504e0-4f89-11d3-9a0c-0305e82c3301' });
  const nl = createNoteLinks(db, vault, { tz: 'Asia/Singapore', now, providers: { microsoft } });
  db.prepare("INSERT INTO members (id, name, role, created_at) VALUES (4, 'Sam', 'adult', 0), (5, 'Kit', 'child', 0)").run();
  const signIn = async (owner) => { const f = await microsoft.start(owner); t += 5000; const r = await microsoft.poll(f.flowId, owner); return { flowId: f.flowId, sections: r.calendars }; };
  return { db, vault, nl, sent, state, signIn, adult: { kind: 'member', id: 4, role: 'adult', name: 'Sam' }, child: { kind: 'member', id: 5, role: 'child', name: 'Kit' } };
}

test('page HTML becomes plain text; nothing of the HTML survives', () => {
  assert.equal(htmlText('<h1>Wi-Fi</h1><p>a&nbsp;&lt;b&gt; &#x41;</p><script>x()</script><ul><li>One</li><li>Two</li></ul>'), 'Wi-Fi\na <b> A\n\n• One\n• Two');
  assert.equal(htmlText('<style>p{}</style>&#0;&#xD800;ok&bogus;'), 'ok&bogus;');
  assert.equal(htmlText(null), '');
});

test('linked OneNote pages are two-way notes: edits make the page again there first; removing stays there', async () => {
  const s = setup();
  const { flowId, sections } = await s.signIn('home');
  assert.match(s.sent.find((x) => x.url.endsWith('/devicecode')).body.scope, /Notes\.ReadWrite$/);
  assert.deepEqual(sections.map((x) => x.name), ['Home · House']);
  assert.equal((await s.nl.addAccount({ provider: 'microsoft', owner: 'home', flowId, remoteIds: ['S1'] })).added, 1);
  const notes = listNotes(s.db, s.adult).notes;
  assert.deepEqual(notes.map((n) => n.text), ['Bin days\n\n• Blue: Mon\n• Green: Thu', 'Wi-Fi\n\nName: Home&Co']);
  assert.ok(notes.every((n) => n.linked && n.canWrite && !n.canRemove && n.canPin && n.by === 'OneNote'));
  assert.equal(removeNote(s.db, s.adult, notes[0].id).error, 'linked', 'removed only in OneNote');
  assert.equal(prepareUpdateNote(s.db, s.child, notes[1].id, { text: 'x' }).error, 'read_only', 'children still don’t change household notes');
  assert.equal(pinNote(s.db, s.child, notes[0].id, true).error, 'read_only', 'children still don’t pin household notes');
  assert.equal(pinNote(s.db, s.adult, notes[0].id, true).note.pinned, true);
  assert.equal(pinnedFor(s.db, s.adult).note.id, notes[0].id);

  // Only changed pages are fetched again; a note keeps its id and pin; pages gone there go here too.
  const contents = () => s.sent.filter((x) => x.url.endsWith('/content')).length;
  const before = contents();
  s.state.pages = [{ id: 'p2', title: 'Bin days', lastModifiedDateTime: '2026-12-05T10:00:00Z' }];
  s.state.html.p2 = '<p>Blue: Tue</p>';
  const id = s.db.prepare('SELECT id FROM note_sources').get().id;
  assert.deepEqual(await s.nl.sync('home', id), { ok: true });
  assert.equal(contents() - before, 1);
  const after = listNotes(s.db, s.adult).notes;
  assert.deepEqual(after.map((n) => [n.id, n.text, n.pinned]), [[notes[0].id, 'Bin days\n\nBlue: Tue', true]]);
  await s.nl.sync('home', id);
  assert.equal(contents() - before, 1, 'unchanged, so not fetched again');

  // Editing: the page is made again from the text, then the old one deleted. A refusal changes nothing here.
  const ready = prepareUpdateNote(s.db, s.adult, notes[0].id, { text: 'Bin days\n\nBlue <b>: Wed' });
  s.state.refuse = true;
  assert.equal((await s.nl.writeNote(id, 'p2', ready.body)).error, 'no_write_access');
  assert.equal(s.sent.filter((x) => x.method === 'DELETE').length, 0, 'the old page stays when the new one wasn’t made');
  s.state.refuse = false;
  const at = await s.nl.writeNote(id, 'p2', ready.body);
  assert.equal(at.remoteId, 'p9');
  const post = s.sent.find((x) => x.method === 'POST' && x.url.endsWith('/pages'));
  assert.equal(post.type, 'text/html');
  assert.match(post.body, /<title>Bin days<\/title><\/head><body><p>Blue &lt;b&gt;: Wed<\/p>/);
  assert.ok(s.sent.at(-1).method === 'DELETE' && s.sent.at(-1).url.endsWith('/pages/p2'));
  assert.equal(saveUpdateNote(s.db, s.adult, ready, at.remoteId).note.text, 'Bin days\n\nBlue <b>: Wed');

  // A page too long to keep whole isn't written back, so the rest of it isn't lost.
  s.state.pages = [{ id: 'p9', title: 'Long', lastModifiedDateTime: '2026-12-06T10:00:00Z' }];
  s.state.html.p9 = `<p>${'x'.repeat(3000)}</p>`;
  await s.nl.sync('home', id);
  const long = listNotes(s.db, s.adult).notes[0];
  assert.equal(long.canWrite, false);
  assert.equal(prepareUpdateNote(s.db, s.adult, long.id, { text: 'y' }).error, 'too_long_to_edit');

  await s.nl.remove('home', id);
  assert.equal(listNotes(s.db, s.adult).total, 0);
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM accounts').get().n, 0);
});
