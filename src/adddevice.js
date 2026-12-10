// Adding devices, through Home Assistant. Home Assistant only lets its admin users do this, so the hub's
// token must be one. The hub offers three ways in irori itself, and hands everything else to Home
// Assistant's own page:
//  - a Matter setup code, sent once to Home Assistant and never kept or logged;
//  - Zigbee: let new devices join for 2 minutes;
//  - devices Home Assistant found on the network (HomeKit, Hue, ESPHome, Bluetooth ...), whose setup
//    questions irori shows as a simple form. A question irori can't show sends the person to Home Assistant.
// Then each new device gets a name and a room.

const FLOW_ID = /^[0-9a-f]{32}$/;
const AREA_ID = /^[a-z0-9_]{1,64}$/;
const PERMIT_S = 120;
// Where "Add in Home Assistant" goes. Home Assistant's own "my" links work on any install.
const HANDOFF = { matter: 'matter', zwave: 'zwave_js', nest: 'nest' };

const plain = (s, ph = {}) => String(s ?? '')
  .replace(/\{(\w+)\}/g, (m, k) => (Object.hasOwn(ph, k) ? String(ph[k]) : m))
  .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1') // links keep their words only
  .replace(/\*\*|`/g, '')
  .slice(0, 600);

export function createAddDevice(ha, now = () => Date.now()) {
  // The devices Home Assistant had when someone began adding, so "new" doesn't depend on clocks.
  // shortcut: one list for the hub; two admins adding at the same moment would see each other's devices.
  let before = null;
  const mark = async () => { before = new Set((await ha.send({ type: 'config/device_registry/list' })).map((d) => d.id)); };

  const need = async (domain) => (await ha.send({ type: 'config_entries/get', domain }).catch(() => [])).some((e) => e.state === 'loaded');

  // What can be added here, and the links for the rest.
  async function ways() {
    const { url, admin, state } = ha.status();
    if (state !== 'connected') return { error: 'ha_down' };
    const link = (domain) => `${url}/_my_redirect/config_flow_start?domain=${domain}`;
    const handoff = { ...Object.fromEntries(Object.entries(HANDOFF).map(([k, d]) => [k, link(d)])), other: `${url}/config/integrations/dashboard` };
    if (!admin) return { admin: false, handoff };
    await mark();
    const [matter, zigbee] = await Promise.all([need('matter'), need('zha')]);
    return { admin: true, matter, zigbee, found: await found(), handoff };
  }

  // Devices Home Assistant discovered and is waiting to set up.
  async function found() {
    const flows = await ha.send({ type: 'config_entries/flow/progress' }).catch(() => []);
    return (Array.isArray(flows) ? flows : []).filter((f) => FLOW_ID.test(f.flow_id)).slice(0, 50).map((f) => ({
      flowId: f.flow_id,
      brand: String(f.handler ?? '').slice(0, 40),
      name: plain(f.context?.title_placeholders?.name ?? f.handler).slice(0, 80),
    }));
  }

  async function words(handler) {
    const r = await ha.send({ type: 'frontend/get_translations', language: 'en', category: 'config', integration: [handler] }).catch(() => null);
    return r?.resources ?? {};
  }

  // One field Home Assistant asks for, if irori can show it: text, password, number, yes/no or a choice.
  function field(f, t, prefix) {
    const label = plain(t[`${prefix}.data.${f.name}`] ?? f.name.replace(/_/g, ' '));
    const base = { name: String(f.name).slice(0, 60), label, required: !!f.required, default: f.default ?? null };
    const sel = f.selector ?? {};
    if (f.type === 'string' || sel.text !== undefined) return { ...base, type: sel.text?.type === 'password' ? 'password' : 'text' };
    if (['integer', 'float'].includes(f.type) || sel.number !== undefined) return { ...base, type: 'number' };
    if (f.type === 'boolean' || sel.boolean !== undefined) return { ...base, type: 'boolean' };
    const opts = f.type === 'select' ? f.options : sel.select?.options;
    if (Array.isArray(opts)) {
      return { ...base, type: 'select', options: opts.slice(0, 50).map((o) => (Array.isArray(o) ? { value: String(o[0]), label: plain(o[1]) } : typeof o === 'object' ? { value: String(o.value), label: plain(o.label) } : { value: String(o), label: plain(o) })) };
    }
    return null;
  }

  // Shows a Home Assistant answer as something a screen can draw, with no raw text from it unescaped.
  async function shape(r, handler) {
    const t = await words(handler);
    const c = `component.${handler}.config`;
    if (r.type === 'create_entry') return { done: true, title: plain(r.title).slice(0, 80) };
    if (r.type === 'abort') return { stopped: plain(t[`${c}.abort.${r.reason}`] ?? r.reason, r.description_placeholders ?? {}) };
    if (r.type === 'progress' || r.type === 'show_progress') return { flowId: r.flow_id, waiting: true };
    const step = `${c}.step.${r.step_id}`;
    const ph = r.description_placeholders ?? {};
    const out = { flowId: r.flow_id, title: plain(t[`${step}.title`] ?? '', ph) || null, text: plain(t[`${step}.description`] ?? '', ph) || null };
    if (r.type === 'menu') {
      const opts = Array.isArray(r.menu_options) ? r.menu_options : Object.keys(r.menu_options ?? {});
      return { ...out, menu: opts.slice(0, 20).map((o) => ({ value: String(o), label: plain(t[`${step}.menu_options.${o}`] ?? o) })) };
    }
    if (r.type !== 'form') return { handoff: true };
    const fields = (r.data_schema ?? []).map((f) => field(f, t, step));
    if (fields.some((f) => !f)) return { handoff: true };
    const errors = Object.fromEntries(Object.entries(r.errors ?? {}).map(([k, v]) => [k, plain(t[`${c}.error.${v}`] ?? v, ph)]));
    return { ...out, fields, errors };
  }

  // Shows or answers the next step of a found device's setup. Only flows Home Assistant found itself
  // can be stepped through; irori never starts one.
  async function step(flowId, answers) {
    if (!FLOW_ID.test(String(flowId))) return { error: 'not_found' };
    const flow = (await ha.send({ type: 'config_entries/flow/progress' })).find((f) => f.flow_id === flowId);
    if (!flow) return { error: 'not_found' };
    let body;
    if (answers !== undefined) {
      if (typeof answers !== 'object' || answers === null || Array.isArray(answers) || Object.keys(answers).length > 20) return { error: 'bad_answer' };
      body = {};
      for (const [k, v] of Object.entries(answers)) {
        if (!/^[a-z0-9_]{1,60}$/.test(k) || !['string', 'number', 'boolean'].includes(typeof v) || String(v).length > 200) return { error: 'bad_answer' };
        body[k] = v;
      }
    }
    const r = await ha.rest(body ? 'POST' : 'GET', `/api/config/config_entries/flow/${flowId}`, body);
    return { ...(await shape(r, flow.handler)), brand: String(flow.handler).slice(0, 40) };
  }

  // Matter: the 11- or 21-digit manual code, or the text of its QR code (MT:...). It can take a minute.
  async function matter(code) {
    const c = String(code ?? '').replace(/[\s-]/g, '');
    if (!/^(\d{11}|\d{21}|MT:[0-9A-Z.\-]{19,})$/.test(c) || c.length > 200) return { error: 'bad_code' };
    try { await ha.send({ type: 'matter/commission', code: c }, 180_000); } catch (e) { return { error: e.code === 'ha_refused' ? 'matter_failed' : e.code ?? 'matter_failed' }; }
    return {};
  }

  // Zigbee: new devices may join for two minutes.
  async function zigbee() {
    try { await ha.call('zha', 'permit', { duration: PERMIT_S }); } catch (e) { return { error: e.code ?? 'ha_refused' }; }
    return { until: now() + PERMIT_S * 1000 };
  }

  // Devices Home Assistant made since the Add device sheet opened, with the rooms to put them in.
  async function added() {
    const [devices, areas] = await Promise.all([ha.send({ type: 'config/device_registry/list' }), ha.send({ type: 'config/area_registry/list' })]);
    return {
      devices: devices.filter((d) => before && !before.has(d.id) && !d.disabled_by).slice(0, 20)
        .map((d) => ({ id: String(d.id), name: plain(d.name_by_user ?? d.name ?? 'New device').slice(0, 80), model: plain([d.manufacturer, d.model].filter(Boolean).join(' ')).slice(0, 80), area: d.area_id ?? null })),
      areas: areas.map((a) => ({ id: a.area_id, name: plain(a.name).slice(0, 60) })),
    };
  }

  // A name and a room for a new device.
  async function place(deviceId, { name, area }) {
    const n = typeof name === 'string' ? name.trim() : '';
    if (!/^[0-9a-f]{8,64}$/.test(String(deviceId)) || !n || n.length > 60 || /[\u0000-\u001f]/.test(n)) return { error: 'bad_name' };
    if (area !== null && !AREA_ID.test(String(area))) return { error: 'bad_room' };
    try { await ha.send({ type: 'config/device_registry/update', device_id: deviceId, name_by_user: n, area_id: area }); } catch (e) { return { error: e.code === 'ha_refused' ? 'not_found' : e.code }; }
    return { name: n };
  }

  return { ways, step, matter, zigbee, added, place };
}
