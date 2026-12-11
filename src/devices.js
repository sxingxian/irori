// What each person may see and do on the Devices screen, decided on the hub. A screen asks for a plain
// action ("on", "unlock", "temp" 21); the hub picks the Home Assistant service, so a screen can never
// call a service, or touch an entity, that isn't on these lists.

export const DOMAINS = ['light', 'switch', 'fan', 'cover', 'lock', 'climate', 'media_player'];
// Children, and a screen nobody has picked a profile on, get lights, fans and media. Guests get none.
const LIGHT_TOUCH = ['light', 'fan', 'media_player'];
const RIGHTS = { admin: DOMAINS, adult: DOMAINS, child: LIGHT_TOUCH, household: LIGHT_TOUCH, guest: [] };
export const domainsFor = (role) => RIGHTS[role] ?? [];

const domainOf = (id) => id.slice(0, id.indexOf('.'));
const BIG_DOORS = ['garage', 'gate', 'door'];
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

// One tile's worth: name, room, state, and only the few details a tile shows.
function tile(e) {
  const a = e.attributes ?? {};
  const t = { id: e.id, kind: domainOf(e.id), name: String(a.friendly_name ?? e.id).slice(0, 80), room: e.room, state: e.state.slice(0, 40) };
  if (t.kind === 'light' && num(a.brightness) !== null) t.level = Math.round((a.brightness / 255) * 100);
  if (t.kind === 'fan' && num(a.percentage) !== null) t.level = Math.round(a.percentage);
  if (t.kind === 'climate') Object.assign(t, { target: num(a.temperature), current: num(a.current_temperature), min: num(a.min_temp) ?? 7, max: num(a.max_temp) ?? 35, step: num(a.target_temp_step) ?? (a.temperature % 1 ? 0.5 : 1) });
  if (t.kind === 'cover') t.bigDoor = BIG_DOORS.includes(a.device_class);
  if (t.kind === 'media_player' && typeof a.media_title === 'string') t.playing = a.media_title.slice(0, 80);
  return t;
}

// Everything this role may control, as tiles, sorted by room then name. Rooms without a name go last.
export function devicesFor(ha, role) {
  const mine = domainsFor(role);
  return ha.entities()
    .filter((e) => mine.includes(domainOf(e.id)) && e.state !== 'unavailable')
    .map(tile)
    .sort((x, y) => (x.room === null) - (y.room === null) || (x.room ?? '').localeCompare(y.room ?? '') || x.name.localeCompare(y.name));
}

// The Home Assistant rooms (area ids) with a light on: the house lights them up. Only that, no light names.
export const litAreas = (ha) => [...new Set(ha.entities().filter((e) => domainOf(e.id) === 'light' && e.state === 'on' && e.area).map((e) => e.area))];

// Turns an asked-for action into a Home Assistant service call, or says why not.
// pin: true when the action must be confirmed with the person's own PIN first.
export function plan(t, act, value) {
  const k = t.kind;
  const simple = {
    light: { on: 'turn_on', off: 'turn_off' },
    switch: { on: 'turn_on', off: 'turn_off' },
    fan: { on: 'turn_on', off: 'turn_off' },
    media_player: { on: 'turn_on', off: 'turn_off', play_pause: 'media_play_pause' },
    cover: { open: 'open_cover', close: 'close_cover', stop: 'stop_cover' },
    lock: { lock: 'lock', unlock: 'unlock' },
    climate: { on: 'turn_on', off: 'turn_off' },
  }[k];
  if (Object.hasOwn(simple, act)) {
    return { domain: k, service: simple[act], data: {}, pin: act === 'unlock' || (act === 'open' && t.bigDoor) };
  }
  if (k === 'climate' && act === 'temp' && t.target !== null) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < t.min || value > t.max) return { error: 'bad_value' };
    return { domain: k, service: 'set_temperature', data: { temperature: Math.round(value * 10) / 10 } };
  }
  return { error: 'bad_action' };
}
