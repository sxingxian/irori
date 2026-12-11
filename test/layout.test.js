import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/db.js';
import { ensureSetup } from '../src/auth.js';
import { setPin } from '../src/members.js';
import { createHub } from '../src/server.js';
import { createVault } from '../src/vault.js';
import { cleanLayout } from '../src/layout.js';
import { CAT, mountsOf, wallSnap, liftOf } from '../public/furniture.js';

const HOME = {
  walls: [{ id: 'wa', x1: 0, z1: 0, x2: 6, z2: 0 }, { id: 'wb', x1: 6, z1: 0, x2: 6, z2: 5.004 }],
  rooms: [{ id: 'ra', name: ' Living room ', area: 'living_room', x1: 0, z1: 0, x2: 6, z2: 5 }],
  doors: [{ id: 'da', wall: 'wb', t: 0.5, w: 0.9 }],
  runs: [{ id: 'ua', L: 'water', name: 'Cold water main', spec: '20 mm PPR', feeds: 'Kitchen', src: 'drawing', pts: [[0, 0.3], [5.999, 0.3]] }],
  points: [{ id: 'pa', L: 'water', name: 'Main stop valve', shut: true, where: 'Under the sink', x: 0.3, z: 0.3 }],
  furn: [{ id: 'fa', t: 'sofa', x: 3, z: 4.3, r: 0, m: 'floor' }, { id: 'fb', t: 'aircon', x: 3, z: 0.2, r: 2, m: 'wall' }],
  plan: { scale: 0.01, x: 0, z: 0, opacity: 0.5 },
};

test('a layout is taken only as walls, rooms and doors in range', () => {
  const c = cleanLayout({ ...HOME, extra: '<script>' });
  assert.deepEqual(Object.keys(c), ['walls', 'rooms', 'doors', 'furn', 'runs', 'points', 'plan']);
  assert.deepEqual(cleanLayout({ ...HOME, furn: undefined }).furn, [], 'saved before furniture');
  assert.deepEqual(c.runs[0].pts, [[0, 0.3], [6, 0.3]]);
  assert.equal(c.walls[1].z2, 5, 'to the centimetre');
  assert.equal(c.rooms[0].name, 'Living room');
  const bad = [
    { ...HOME, walls: [{ ...HOME.walls[0], x2: 101 }] },
    { ...HOME, walls: [...HOME.walls, { ...HOME.walls[0] }] }, // the same id twice
    { ...HOME, walls: [{ id: 'wa', x1: 1, z1: 1, x2: 1, z2: 1 }], doors: [] }, // no length
    { ...HOME, rooms: [{ ...HOME.rooms[0], name: 'a‮b' }] },
    { ...HOME, rooms: [{ ...HOME.rooms[0], x2: 0.2 }] },
    { ...HOME, rooms: [{ ...HOME.rooms[0], area: '../x' }] },
    { ...HOME, doors: [{ ...HOME.doors[0], wall: 'wz' }] }, // a wall that isn't there
    { ...HOME, doors: [{ ...HOME.doors[0], w: 3 }] },
    { ...HOME, plan: { scale: 0, x: 0, z: 0, opacity: 1 } },
    { ...HOME, walls: Array.from({ length: 401 }, (_, i) => ({ id: `w${i}x`, x1: 0, z1: 0, x2: 1, z2: 0 })), doors: [] },
    { ...HOME, walls: [{ ...HOME.walls[0], x1: '0' }] },
    { ...HOME, furn: [{ ...HOME.furn[0], t: 'constructor' }] }, // not in the catalogue
    { ...HOME, furn: [{ ...HOME.furn[0], r: 1.5 }] },
    { ...HOME, furn: [{ ...HOME.furn[0], m: 'wall' }] }, // a sofa can't hang on a wall
    { ...HOME, furn: [{ ...HOME.furn[0], id: 'wa' }] }, // ids are shared with walls
    { ...HOME, furn: [{ ...HOME.furn[0], z: -1 }] },
    { ...HOME, runs: [{ ...HOME.runs[0], L: 'sewer' }] },
    { ...HOME, runs: [{ ...HOME.runs[0], pts: [[0, 0]] }] }, // a line needs two points
    { ...HOME, runs: [{ ...HOME.runs[0], pts: [[0, 0], [1]] }] },
    { ...HOME, runs: [{ ...HOME.runs[0], src: 'guess' }] },
    { ...HOME, runs: [{ ...HOME.runs[0], spec: 'x'.repeat(121) }] },
    { ...HOME, points: [{ ...HOME.points[0], shut: 'yes' }] },
    { ...HOME, points: [{ ...HOME.points[0], name: ' ' }] },
    { ...HOME, points: [{ ...HOME.points[0], id: 'ua' }] },
  ];
  for (const [i, b] of bad.entries()) assert.equal(cleanLayout(b), null, `case ${i}`);
});

test('every catalogue piece has a name, a group, parts and mounts', () => {
  for (const [k, c] of Object.entries(CAT)) {
    assert.ok(c.name && c.g >= 0 && c.g <= 3 && c.parts.length, k);
    assert.ok(mountsOf(k).every((m) => ['floor', 'top', 'wall', 'ceiling'].includes(m)), k);
    for (const p of [...c.parts, ...(c.pw ?? []), ...(c.pc ?? [])]) assert.ok(p.slice(0, 6).every(Number.isFinite), k);
  }
});

test('wall pieces back onto the nearest wall and face the room; counter pieces sit on top', () => {
  const walls = [{ x1: 0, z1: 0, x2: 6, z2: 0 }, { x1: 6, z1: 0, x2: 6, z2: 5 }];
  const tv = { t: 'wtv', x: 2, z: 0.8, r: 0, m: 'wall' };
  wallSnap(tv, walls);
  assert.deepEqual([tv.x, tv.z, tv.r], [2, 0.09, 2]);
  const ap = { t: 'ap', x: 5.5, z: 3, r: 0, m: 'wall' };
  wallSnap(ap, walls);
  assert.deepEqual([ap.x, ap.r], [5.92, 3]);
  const counter = { t: 'counter', x: 3, z: 1, r: 0, m: 'floor' }, coffee = { t: 'coffee', x: 2.5, z: 1, r: 0, m: 'top' };
  const on = liftOf(coffee, [counter, coffee]);
  assert.ok(on >= 0.5 && on < 0.55, 'on the counter top');
  assert.equal(liftOf({ ...coffee, x: 5 }, [counter, coffee]), 0);
});

let server, base;
const fakeHa = { start() {}, stop() {}, status: () => ({}), health: () => 'ok', onChange: () => () => {}, entities: () => [], areas: () => new Map() };
before(async () => {
  const db = openDb(':memory:');
  await ensureSetup(db);
  db.prepare('UPDATE members SET pin_is_default = 0, pin_hash = NULL WHERE id = 1').run();
  assert.equal(await setPin(db, 1, '5093'), null);
  server = createHub({ db, vault: createVault(db, randomBytes(32)), ha: fakeHa, publicDir: fileURLToPath(new URL('../public', import.meta.url)) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());
const call = async (method, path, body, cookie) => {
  const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', cookie }, body: body && JSON.stringify(body) });
  return { status: r.status, cookie: r.headers.get('set-cookie')?.split(';')[0], ...(await r.json().catch(() => ({}))) };
};

test('the layout: everyone but guests reads it, admins save it, and a stale save is refused', async () => {
  const { cookie } = await call('POST', '/api/session', { pin: '5093' });
  await call('POST', '/api/profile', { to: 'household' }, cookie);
  let r = await call('GET', '/api/layout', undefined, cookie);
  assert.deepEqual([r.layout.walls, r.version, r.image], [[], 0, null]);
  assert.deepEqual((await call('GET', '/api/house/lit', undefined, cookie)).lit, [], 'no Home Assistant, nothing lit');
  assert.equal((await call('GET', '/api/presence/moves', undefined, cookie)).status, 403, 'the Household screen sees no rooms');
  assert.equal((await call('PUT', '/api/layout', { layout: HOME, version: 0 }, cookie)).status, 403, 'Settings closed');
  await call('POST', '/api/admin', { pin: '5093' }, cookie);
  assert.equal((await call('PUT', '/api/layout', { layout: { ...HOME, doors: 'x' }, version: 0 }, cookie)).error, 'bad_layout');
  r = await call('PUT', '/api/layout', { layout: HOME, version: 0 }, cookie);
  assert.deepEqual([r.version, r.layout.rooms[0].name], [1, 'Living room']);
  r = await call('PUT', '/api/layout', { layout: HOME, version: 0 }, cookie);
  assert.deepEqual([r.status, r.error], [409, 'changed'], 'another admin saved first');
  assert.equal((await fetch(`${base}/api/layout/image`, { headers: { cookie } })).status, 404);
  assert.equal((await call('PUT', '/api/layout/image', { data: 'aGVsbG8=' }, cookie)).error, 'bad_photo');
  await call('POST', '/api/profile', { to: 'guest' }, cookie);
  assert.equal((await call('GET', '/api/layout', undefined, cookie)).status, 403);
  assert.equal((await call('GET', '/api/house/lit', undefined, cookie)).status, 403);
});

test('the vendored three.js is the release it claims to be', async () => {
  const { createHash } = await import('node:crypto');
  const { readFileSync } = await import('node:fs');
  const sum = (f) => createHash('sha256').update(readFileSync(new URL(`../public/vendor/three-0.187.0/${f}`, import.meta.url))).digest('hex');
  // From the npm tarball three@0.187.0, build/. Change these only together with the folder name.
  assert.equal(sum('three.module.js'), '104f56145899722094556490d787aae0617cc2fc3382f31df02d724ea1aee341');
  assert.equal(sum('three.core.js'), '613e370f76638fdef83926642bf256dc9615684922de1ce1f63a8583e5d78578');
});

test('the way to a shut-off goes room to room through the drawn doors', async () => {
  const { routeTo } = await import('../public/route.js');
  const L = {
    rooms: [{ id: 'a', name: 'Living', x1: 0, z1: 0, x2: 4, z2: 4 }, { id: 'b', name: 'Hall', x1: 4, z1: 0, x2: 6, z2: 4 }, { id: 'c', name: 'Kitchen', x1: 6, z1: 0, x2: 9, z2: 4 }],
    walls: [{ id: 'w1', x1: 4, z1: 0, x2: 4, z2: 4 }, { id: 'w2', x1: 6, z1: 0, x2: 6, z2: 4 }],
    doors: [{ id: 'd1', wall: 'w1', t: 0.5, w: 0.9 }, { id: 'd2', wall: 'w2', t: 0.25, w: 0.9 }],
  };
  const valve = { name: 'Main water stop valve', where: 'Under the sink.', x: 8, z: 3 };
  const r = routeTo(L, 'a', valve);
  assert.equal(r.ok, true);
  assert.deepEqual(r.steps, ['Start in the Living.', 'Go through the door into the Hall.', 'Go through the door into the Kitchen.', 'Main water stop valve: Under the sink.']);
  assert.deepEqual(r.pts.map((p) => [p.x, p.z]), [[2, 2], [4, 2], [6, 1], [8, 3]]);
  assert.equal(routeTo(L, 'c', { ...valve, where: '' }).steps.at(-1), 'Main water stop valve is in the Kitchen.');
  const noDoor = routeTo({ ...L, doors: [L.doors[0]] }, 'a', valve); // nothing joins the hall to the kitchen
  assert.equal(noDoor.ok, false);
  assert.equal(noDoor.pts.length, 2);
  assert.equal(routeTo(L, 'gone', valve), null);
});
