import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { addMonths, createUpkeep } from '../src/upkeep.js';

function setup() {
  const db = openDb(':memory:');
  let day = '2026-12-01', told = 0;
  const up = createUpkeep(db, { rooms: () => [{ id: 'rk', name: 'Kitchen', x1: 0, z1: 0, x2: 4, z2: 4 }, { id: 'rl', name: 'Living room', x1: 4, z1: 0, x2: 9, z2: 4 }], today: () => day, tell: () => told++ });
  const notices = () => db.prepare("SELECT title, audience FROM notices WHERE kind = 'upkeep' ORDER BY id").all().map((n) => `${n.audience}: ${n.title}`);
  return {
    db, up, notices, told: () => told, setDay: (d) => { day = d; },
    alex: { kind: 'member', id: 1, role: 'admin', name: 'Alex' }, sam: { kind: 'member', id: 2, role: 'adult', name: 'Sam' },
    kit: { kind: 'member', id: 3, role: 'child', name: 'Kit' }, home: { kind: 'household' }, guest: { kind: 'guest' },
  };
}
const filter = { name: 'Fridge water filter', kind: 'filter', due: '2027-03-01', every: 6, room: 'rk' };

test('a month on keeps to the month’s last day', () => {
  assert.equal(addMonths('2026-01-31', 1), '2026-02-28');
  assert.equal(addMonths('2028-01-31', 1), '2028-02-29');
  assert.equal(addMonths('2026-12-15', 6), '2027-06-15');
  assert.equal(addMonths('2026-11-30', 3), '2027-02-28');
});

test('admins and adults change upkeep; children and the household screen only see it; guests nothing', () => {
  const { up, alex, sam, kit, home, guest } = setup();
  const id = up.add(sam, filter).id;
  assert.ok(id);
  for (const p of [kit, home]) {
    assert.equal(up.list(p).items[0].name, 'Fridge water filter');
    assert.equal(up.list(p).canChange, false);
    assert.equal(up.add(p, filter).error, 'not_allowed');
    assert.equal(up.update(p, id, filter).error, 'not_allowed');
    assert.equal(up.done(p, id).error, 'not_allowed');
    assert.equal(up.remove(p, id).error, 'not_allowed');
  }
  assert.equal(up.list(guest).error, 'not_allowed');
  assert.deepEqual(up.needs(guest), []);
  assert.equal(up.list(alex).canChange, true);
  assert.equal(up.remove(alex, id).name, 'Fridge water filter');
});

test('items are checked: name, kind, day, repeat and a drawn room', () => {
  const { up, sam } = setup();
  assert.equal(up.add(sam, { ...filter, name: ' ' }).error, 'bad_name');
  assert.equal(up.add(sam, { ...filter, name: 'a‮b' }).error, 'bad_name');
  assert.equal(up.add(sam, { ...filter, kind: 'pool' }).error, 'bad_kind');
  assert.equal(up.add(sam, { ...filter, due: '2027-02-30' }).error, 'bad_day');
  assert.equal(up.add(sam, { ...filter, every: 0 }).error, 'bad_value');
  assert.equal(up.add(sam, { ...filter, every: 1.5 }).error, 'bad_value');
  assert.equal(up.add(sam, { ...filter, room: 'gone' }).error, 'bad_room');
  const w = up.add(sam, { name: 'TV warranty', kind: 'warranty', due: '2027-06-01' });
  assert.ok(w.id, 'no repeat and no room are fine');
  const item = up.list(sam).items.find((x) => x.id === w.id);
  assert.deepEqual([item.every, item.room, item.roomName], [null, null, null]);
});

test('done moves a repeating item on from today; one that doesn’t repeat needs its new day', () => {
  const { up, sam } = setup();
  const f = up.add(sam, { ...filter, due: '2026-11-20' }).id;
  assert.equal(up.done(sam, f).due, '2027-06-01');
  const w = up.add(sam, { name: 'TV warranty', kind: 'warranty', due: '2026-12-10' }).id;
  assert.equal(up.done(sam, w).error, 'needs_day');
  assert.equal(up.done(sam, w, { due: '2026-11-01' }).error, 'needs_day', 'the new day is after today');
  assert.equal(up.done(sam, w, { due: '2028-12-10' }).due, '2028-12-10');
  assert.equal(up.done(sam, 999).error, 'not_found');
});

test('reminders go out 30, 7 and 0 days ahead, once each, to admins and adults', () => {
  const { up, sam, notices, setDay } = setup();
  up.add(sam, { ...filter, due: '2026-12-31' });
  assert.deepEqual(notices(), ['adults: Fridge water filter is due in 30 days']);
  up.remind(); up.remind();
  setDay('2026-12-20'); up.remind();
  assert.equal(notices().length, 1, 'nothing between the stages');
  setDay('2026-12-24'); up.remind(); up.remind();
  setDay('2026-12-31'); up.remind();
  setDay('2027-01-02'); up.remind();
  assert.deepEqual(notices().slice(1), ['adults: Fridge water filter is due in 7 days', 'adults: Fridge water filter is due today']);

  // Added late: one reminder, not three. Done: the next due day starts again.
  const late = up.add(sam, { name: 'Smoke alarm battery', kind: 'battery', due: '2026-12-30', every: 12 }).id;
  assert.equal(notices().at(-1), 'adults: Smoke alarm battery is 3 days late');
  const n = notices().length;
  up.done(sam, late); up.remind();
  assert.equal(notices().length, n, 'a year away: no reminder yet');
});

test('Needs you lists what’s due within a week or late, with Done only where it may be used', () => {
  const { up, sam, home, notices } = setup();
  up.add(sam, { ...filter, due: '2026-12-05' });
  up.add(sam, { name: 'TV warranty', kind: 'warranty', due: '2026-11-28' });
  up.add(sam, { name: 'Aircon servicing', kind: 'service', due: '2027-01-20', every: 3 });
  assert.deepEqual(up.needs(sam).map((x) => [x.title, x.left, x.act, x.room]), [['TV warranty', -3, null, null], ['Fridge water filter', 4, 'done', 'Kitchen']]);
  assert.deepEqual(up.needs(home).map((x) => x.act), [null, null]);
  assert.ok(notices().length >= 2);
});

test('a spot inside a drawn room sets the room; a photo is one per item; children only look', () => {
  const { up, db, sam, kit, guest } = setup();
  const id = up.add(sam, filter).id;
  assert.equal(up.setSpot(sam, id, { spot: { x: 20, z: 20 } }).error, 'outside', 'tap inside a room');
  assert.equal(up.setSpot(sam, id, { spot: { x: '1', z: 1 } }).error, 'bad_spot');
  assert.equal(up.setSpot(sam, id, { spot: { x: 1, z: 1 }, where: 'a\u202eb' }).error, 'bad_text');
  assert.equal(up.setSpot(kit, id, { spot: { x: 1, z: 1 } }).error, 'not_allowed');
  let r = up.setSpot(sam, id, { spot: { x: 6.123, z: 2 }, where: 'Under the sink. ' });
  assert.deepEqual([r.item.spot, r.item.where, r.item.room, r.item.roomName], [{ x: 6.12, z: 2 }, 'Under the sink', 'rl', 'Living room']);
  r = up.update(sam, id, { ...filter, room: 'rl' });
  assert.deepEqual(up.one(sam, id).item.spot, { x: 6.12, z: 2 }, 'same room keeps the spot');
  up.update(sam, id, { ...filter, room: 'rk' });
  assert.equal(up.one(sam, id).item.spot, null, 'another room takes it away');

  assert.equal(up.setPhoto(sam, id, null).error, 'bad_photo');
  assert.equal(up.setPhoto(kit, id, Buffer.from([1])).error, 'not_allowed');
  assert.equal(up.setPhoto(sam, id, Buffer.from([0xff, 0xd8, 1]), 1234).item.photo, 1234);
  assert.equal(up.photo(kit, id).length, 3, 'children see it');
  assert.equal(up.photo(guest, id), null);
  assert.equal(up.one(guest, id).error, 'not_allowed');
  up.remove(sam, id);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM upkeep_photo').get().n, 0, 'the photo goes with it');
});

test('who to call, a phone number and a link are checked; codes come only from what’s saved', () => {
  const { up, sam, guest } = setup();
  assert.equal(up.add(sam, { ...filter, tel: 'call me' }).error, 'bad_tel');
  assert.equal(up.add(sam, { ...filter, link: 'http://example.com' }).error, 'bad_link');
  assert.equal(up.add(sam, { ...filter, who: 'x'.repeat(41), tel: '61234567' }).error, 'bad_who');
  const id = up.add(sam, { ...filter, who: 'Aircon contractor', tel: '+65 6123 4567', link: 'www.example.com/warranty' }).id;
  const x = up.one(sam, id).item;
  assert.deepEqual([x.who, x.tel, x.link, x.host], ['Aircon contractor', '+65 6123 4567', 'https://www.example.com/warranty', 'example.com']);
  assert.equal(up.qrText(sam, id, 'tel'), 'tel:+6561234567');
  assert.equal(up.qrText(sam, id, 'link'), 'https://www.example.com/warranty');
  assert.equal(up.qrText(guest, id, 'tel'), null);
  up.update(sam, id, { ...filter, who: 'Nobody' });
  const y = up.one(sam, id).item;
  assert.deepEqual([y.who, y.tel, y.link], ['', '', ''], 'no number, no one to call');
  assert.equal(up.qrText(sam, id, 'link'), null);
});

test('a page past the end shows the last; soon counts what’s due within 30 days', () => {
  const { up, sam, told } = setup();
  for (let i = 1; i <= 10; i++) up.add(sam, { ...filter, name: `Filter ${i}`, due: `2027-01-${String(i).padStart(2, '0')}` });
  const page = up.list(sam, 9);
  assert.deepEqual([page.total, page.page, page.items.length, page.items[0].name, page.soon], [10, 1, 2, 'Filter 9', 0]);
  assert.equal(up.list(sam).items[0].left, 31);
  assert.equal(told(), 10, 'every change tells the screens');
});

test('the hub: adults change upkeep, the Household screen reads it, guests get nothing; Needs you shows it', async () => {
  const { randomBytes } = await import('node:crypto');
  const { fileURLToPath } = await import('node:url');
  const { ensureSetup } = await import('../src/auth.js');
  const { setPin } = await import('../src/members.js');
  const { createHub } = await import('../src/server.js');
  const { createVault } = await import('../src/vault.js');
  const db = openDb(':memory:');
  await ensureSetup(db);
  db.prepare('UPDATE members SET pin_is_default = 0, pin_hash = NULL WHERE id = 1').run();
  await setPin(db, 1, '5093');
  const ha = { start() {}, stop() {}, status: () => ({}), health: () => 'off', onChange: () => () => {}, entities: () => [], areas: () => new Map() };
  const server = createHub({ db, vault: createVault(db, randomBytes(32)), ha, publicDir: fileURLToPath(new URL('../public', import.meta.url)) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, body, cookie) => {
    const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', cookie }, body: body && JSON.stringify(body) });
    return { status: r.status, cookie: r.headers.get('set-cookie')?.split(';')[0], ...(await r.json().catch(() => ({}))) };
  };
  try {
    const { cookie } = await call('POST', '/api/session', { pin: '5093' });
    assert.equal((await call('GET', '/api/needs', undefined, cookie)).watching, false, 'no Home Assistant and no upkeep: no card');
    const soon = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
    const r = await call('POST', '/api/upkeep', { name: 'Smoke alarm battery', kind: 'battery', due: soon, every: 12 }, cookie);
    assert.equal(r.status, 201);
    assert.equal((await call('POST', '/api/upkeep', { name: 'x', kind: 'pool', due: soon }, cookie)).error, 'bad_kind');
    const needs = await call('GET', '/api/needs', undefined, cookie);
    assert.deepEqual([needs.watching, needs.needs[0].title, needs.needs[0].act], [true, 'Smoke alarm battery', 'done']);
    assert.match(auditText(db), /Added “Smoke alarm battery” to Upkeep/);
    await call('POST', '/api/profile', { to: 'household' }, cookie);
    assert.equal((await call('GET', '/api/upkeep', undefined, cookie)).items.length, 1);
    assert.equal((await call('PUT', `/api/upkeep/${r.id}/done`, {}, cookie)).status, 403);
    assert.equal((await call('DELETE', `/api/upkeep/${r.id}`, undefined, cookie)).status, 403);
    assert.equal((await call('GET', '/api/needs', undefined, cookie)).needs[0].act, null);
    await call('POST', '/api/profile', { to: 'guest' }, cookie);
    assert.equal((await call('GET', '/api/upkeep', undefined, cookie)).status, 403);
    assert.equal((await call('PATCH', `/api/upkeep/${r.id}`, { name: 'x', kind: 'battery', due: soon }, cookie)).status, 403);
  } finally { server.close(); }
});
const auditText = (db) => db.prepare('SELECT what FROM audit').all().map((a) => a.what).join('\n');
