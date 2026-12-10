import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAddDevice } from '../src/adddevice.js';

const F1 = 'a'.repeat(32), F2 = 'b'.repeat(32);
function fakeHa({ admin = true } = {}) {
  const sent = [], rests = [], calls = [];
  const flows = [{ flow_id: F1, handler: 'homekit_controller', context: { source: 'zeroconf', title_placeholders: { name: 'Air purifier' } } }];
  const answers = {
    GET: { type: 'form', flow_id: F1, step_id: 'pair', data_schema: [{ name: 'pairing_code', type: 'string', required: true }, { name: 'allow_insecure_setup_codes', type: 'boolean' }], description_placeholders: { name: 'Air purifier' }, errors: {} },
  };
  const ha = {
    sent, rests, calls, flows, answers,
    status: () => ({ url: 'http://ha.local:8123', admin, state: 'connected' }),
    send: async (m) => {
      sent.push(m);
      if (m.type === 'config_entries/get') return m.domain === 'matter' ? [{ state: 'loaded' }] : [];
      if (m.type === 'config_entries/flow/progress') return flows;
      if (m.type === 'frontend/get_translations') return { resources: {
        'component.homekit_controller.config.step.pair.title': 'Pair with **{name}**',
        'component.homekit_controller.config.step.pair.data.pairing_code': 'Pairing code',
        'component.homekit_controller.config.error.authentication_error': 'Incorrect HomeKit code.',
      } };
      if (m.type === 'config/device_registry/list') return ha.devs ?? [{ id: 'c'.repeat(32), name: 'Purifier', manufacturer: 'Acme', model: 'P1', area_id: null }, { id: 'd'.repeat(32), name: 'Old' }];
      if (m.type === 'config/area_registry/list') return [{ area_id: 'bedroom', name: 'Bedroom' }];
      return null;
    },
    rest: async (method, path, body) => { rests.push([method, path, body]); return body ? (answers.POST ?? answers.GET) : answers.GET; },
    call: async (...a) => { calls.push(a); },
  };
  return ha;
}

test('a non-admin token only gets links to Home Assistant', async () => {
  const ha = fakeHa({ admin: false });
  const w = await createAddDevice(ha).ways();
  assert.equal(w.admin, false);
  assert.equal(w.found, undefined);
  assert.equal(w.handoff.zwave, 'http://ha.local:8123/_my_redirect/config_flow_start?domain=zwave_js');
  assert.ok(!ha.sent.some((m) => m.type === 'config_entries/flow/progress'));
});

test('ways: Matter if set up, Zigbee if not, and what was found', async () => {
  const w = await createAddDevice(fakeHa()).ways();
  assert.deepEqual([w.matter, w.zigbee], [true, false]);
  assert.deepEqual(w.found, [{ flowId: F1, brand: 'homekit_controller', name: 'Air purifier' }]);
});

test('a found device’s questions become a form with Home Assistant’s own words', async () => {
  const ha = fakeHa();
  const add = createAddDevice(ha);
  const r = await add.step(F1);
  assert.equal(r.title, 'Pair with Air purifier');
  assert.deepEqual(r.fields.map((f) => [f.name, f.type, f.label]), [['pairing_code', 'text', 'Pairing code'], ['allow_insecure_setup_codes', 'boolean', 'allow insecure setup codes']]);
  ha.answers.POST = { ...ha.answers.GET, errors: { base: 'authentication_error' } };
  assert.deepEqual((await add.step(F1, { pairing_code: '111-22-333' })).errors, { base: 'Incorrect HomeKit code.' });
  assert.deepEqual(ha.rests.at(-1), ['POST', `/api/config/config_entries/flow/${F1}`, { pairing_code: '111-22-333' }]);
  ha.answers.POST = { type: 'create_entry', title: 'Air purifier' };
  assert.deepEqual(await add.step(F1, { pairing_code: '123-45-678' }), { done: true, title: 'Air purifier', brand: 'homekit_controller' });
  ha.answers.GET = { ...ha.answers.GET, data_schema: [{ name: 'where', selector: { location: {} } }] };
  assert.equal((await add.step(F1)).handoff, true, 'a question irori can’t show goes to Home Assistant');
});

test('only flows Home Assistant found can be stepped, with plain answers', async () => {
  const ha = fakeHa();
  const add = createAddDevice(ha);
  assert.equal((await add.step(F2)).error, 'not_found', 'irori never starts or drives a flow it wasn’t shown');
  assert.equal((await add.step('../../api/states')).error, 'not_found');
  for (const bad of [[1], null, { 'a b': 1 }, { x: { y: 1 } }, { x: 'y'.repeat(201) }]) assert.equal((await add.step(F1, bad)).error, 'bad_answer');
  assert.equal(ha.rests.length, 0);
});

test('Matter codes are checked, then sent once; Zigbee listens for 2 minutes', async () => {
  const ha = fakeHa();
  const add = createAddDevice(ha, () => 1000);
  for (const bad of ['123', 'abc12345678', '1234567890123', '']) assert.equal((await add.matter(bad)).error, 'bad_code', bad);
  assert.deepEqual(await add.matter('3497-011-2332'), {});
  assert.deepEqual(ha.sent.at(-1), { type: 'matter/commission', code: '34970112332' });
  assert.deepEqual(await add.zigbee(), { until: 121_000 });
  assert.deepEqual(ha.calls.at(-1), ['zha', 'permit', { duration: 120 }]);
});

test('new devices get a name and a room', async () => {
  const ha = fakeHa();
  const add = createAddDevice(ha);
  assert.deepEqual((await add.added()).devices, [], 'nothing is new before the sheet opens');
  ha.devs = [{ id: 'd'.repeat(32), name: 'Old' }];
  await add.ways();
  ha.devs = null;
  const r = await add.added();
  assert.deepEqual(r.devices.map((d) => [d.name, d.model]), [['Purifier', 'Acme P1']], 'only devices made since the sheet opened');
  assert.deepEqual(r.areas, [{ id: 'bedroom', name: 'Bedroom' }]);
  const id = 'c'.repeat(32);
  assert.equal((await add.place(id, { name: '', area: null })).error, 'bad_name');
  assert.equal((await add.place(id, { name: 'Purifier', area: '../x' })).error, 'bad_room');
  assert.deepEqual(await add.place(id, { name: ' Bedroom purifier ', area: 'bedroom' }), { name: 'Bedroom purifier' });
  assert.deepEqual(ha.sent.at(-1), { type: 'config/device_registry/update', device_id: id, name_by_user: 'Bedroom purifier', area_id: 'bedroom' });
});
