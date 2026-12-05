import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { openDb } from '../src/db.js';
import { addMember } from '../src/members.js';
import { createVault } from '../src/vault.js';
import { createLinks } from '../src/links.js';
import { calendarsFor, listEvents } from '../src/calendar.js';

const NOW = Date.UTC(2026, 11, 5, 4, 0);
const feed = (summary) => `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:1\r\nSUMMARY:${summary}\r\nDTSTART:20261210T020000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`;

function setup(responses) {
  const db = openDb(':memory:');
  const alex = { kind: 'member', ...addMember(db, { name: 'Alex', role: 'adult' }).member };
  const vault = createVault(db, randomBytes(32));
  const calls = [];
  const fetch = async (url, opts) => { calls.push({ url, etag: opts.etag }); const r = responses.shift(); if (r instanceof Error) throw r; return r; };
  return { db, alex, vault, calls, links: createLinks(db, vault, { fetch, tz: 'Asia/Singapore', now: () => NOW }) };
}

test('a link is checked, sealed and its events kept read-only', async () => {
  const { db, alex, vault, calls, links } = setup([{ text: feed('School play'), etag: '"v1"' }]);
  assert.equal((await links.add({ owner: 'home', name: 'School', url: 'http://example.com/a.ics' })).error, 'link_refused');
  assert.equal((await links.add({ owner: 'home', name: '', url: 'https://example.com/a.ics' })).error, 'bad_name');
  const { link } = await links.add({ owner: alex.id, name: 'Work', url: 'webcal://example.com/secret.ics' });
  assert.equal(calls[0].url, 'https://example.com/secret.ics');
  assert.equal(link.count, 1);
  assert.equal(vault.get(`ics:${link.id}`), 'https://example.com/secret.ics');
  assert.ok(!JSON.stringify(links.list(alex.id)).includes('secret'), 'the link never goes back to a screen');

  const mine = calendarsFor(db, alex).find((c) => c.id === link.id);
  assert.deepEqual([mine.linked, mine.canWrite, mine.mine], [true, false, true]);
  assert.equal(calendarsFor(db, { kind: 'household' }).some((c) => c.id === link.id), false, 'private until shared');
  assert.deepEqual(listEvents(db, alex, '2026-12-01', '2026-12-31').events.map((e) => [e.name, e.time]), [['School play', '10:00']]);
});

test('sync keeps the last good copy when a link fails, and sends the etag', async () => {
  const { db, links, calls } = setup([{ text: feed('One'), etag: '"v1"' }, { notModified: true }, Object.assign(new Error('x'), { code: 'TIMEOUT' }), { text: '<html>', etag: null }, { text: feed('Two'), etag: '"v2"' }]);
  const { link } = await links.add({ owner: 'home', name: 'Family', url: 'https://example.com/f.ics' });
  assert.deepEqual(await links.sync('home', link.id), { ok: true });
  assert.equal(calls[1].etag, '"v1"');
  assert.equal((await links.sync('home', link.id)).error, 'link_unreachable');
  assert.equal(links.list('home')[0].error, 'link_unreachable');
  assert.equal((await links.sync('home', link.id)).error, 'not_a_calendar');
  assert.equal(links.list('home')[0].count, 1, 'old events stay until a good copy arrives');
  await links.syncAll();
  assert.deepEqual([links.list('home')[0].error, db.prepare('SELECT name FROM events').get().name], [null, 'Two']);
  assert.equal((await links.sync(5, link.id)).error, 'not_found', 'owner must match');
});

test('removing a link removes its events and the sealed link', async () => {
  const { db, vault, links } = setup([{ text: feed('One'), etag: null }]);
  const { link } = await links.add({ owner: 'home', name: 'Family', url: 'https://example.com/f.ics' });
  assert.equal((await links.remove(9, link.id)).error, 'not_found');
  assert.equal((await links.remove('home', link.id)).link.name, 'Family');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM events').get().n, 0);
  assert.equal(vault.peek(`ics:${link.id}`).saved, false);
});

test('a locked vault refuses new links', async () => {
  const db = openDb(':memory:');
  const links = createLinks(db, createVault(db, null), { fetch: async () => ({ text: feed('x') }) });
  assert.equal((await links.add({ owner: 'home', name: 'x', url: 'https://example.com/a.ics' })).error, 'vault_locked');
});
