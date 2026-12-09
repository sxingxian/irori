// Sensors, the health of what the hub links to, and what needs someone. All of it is read from
// Home Assistant's states on the hub; nothing here changes a device.

const SAFETY = ['smoke', 'gas', 'carbon_monoxide', 'moisture'];
const MOVEMENT = ['motion', 'occupancy', 'presence'];
const LOW_BATTERY = 20;
const BINARY = {
  door: ['Open', 'Closed'], window: ['Open', 'Closed'], opening: ['Open', 'Closed'], garage_door: ['Open', 'Closed'],
  motion: ['Someone here', 'Clear'], occupancy: ['Someone here', 'Clear'], presence: ['Someone here', 'Clear'],
  moisture: ['Wet', 'Dry'], smoke: ['Smoke', 'Clear'], gas: ['Gas', 'Clear'], carbon_monoxide: ['Carbon monoxide', 'Clear'],
  connectivity: ['Connected', 'Disconnected'], battery: ['Low', 'OK'],
};

const domainOf = (id) => id.slice(0, id.indexOf('.'));
const nameOf = (e) => String(e.attributes?.friendly_name ?? e.id).slice(0, 80);
const isBattery = (e) => e.attributes?.device_class === 'battery';
export const isSafety = (e) => domainOf(e.id) === 'binary_sensor' && SAFETY.includes(e.attributes?.device_class);

function reading(e) {
  if (e.state === 'unavailable' || e.state === 'unknown') return 'No reading';
  if (domainOf(e.id) === 'binary_sensor') {
    const w = BINARY[e.attributes?.device_class];
    return w ? w[e.state === 'on' ? 0 : 1] : e.state === 'on' ? 'On' : 'Off';
  }
  const unit = typeof e.attributes?.unit_of_measurement === 'string' ? ` ${e.attributes.unit_of_measurement.slice(0, 12)}` : '';
  return `${e.state.slice(0, 40)}${unit}`;
}

// Every sensor, by room. A device's battery reading shows on its other sensors instead of as a row.
export function sensorsFor(ha) {
  const all = ha.entities().filter((e) => ['sensor', 'binary_sensor'].includes(domainOf(e.id)));
  const battery = new Map();
  for (const e of all) {
    if (!isBattery(e) || !e.device) continue;
    const n = Number(e.state);
    battery.set(e.device, domainOf(e.id) === 'sensor' && e.state !== '' && Number.isFinite(n) ? Math.round(n) : e.state === 'on' ? 'low' : battery.get(e.device));
  }
  const hasOthers = new Set(all.filter((e) => !isBattery(e) && e.device).map((e) => e.device));
  const rows = all.filter((e) => !(isBattery(e) && hasOthers.has(e.device))).map((e) => {
    const b = e.device ? battery.get(e.device) : isBattery(e) ? Math.round(Number(e.state)) : undefined;
    return {
      id: e.id, name: nameOf(e), room: e.room, reading: reading(e),
      moved: MOVEMENT.includes(e.attributes?.device_class) ? e.changed : null,
      battery: Number.isFinite(b) || b === 'low' ? b : null,
      off: e.state === 'unavailable',
    };
  });
  rows.forEach((r) => { r.needs = r.off || r.battery === 'low' || (typeof r.battery === 'number' && r.battery < LOW_BATTERY); });
  return rows.sort((x, y) => (x.room === null) - (y.room === null) || (x.room ?? '').localeCompare(y.room ?? '') || x.name.localeCompare(y.name));
}

// What needs someone now: smoke, gas or water first, then doors left open or unlocked.
// canAct: whether this person may lock or close from the card (the hub checks again).
export function needsFor(ha, canAct) {
  const out = [];
  for (const e of ha.entities()) {
    const k = domainOf(e.id);
    if (isSafety(e) && e.state === 'on') out.push({ id: e.id, what: 'safety', title: `${reading(e)}: ${nameOf(e)}`, room: e.room, since: e.changed });
    else if (k === 'lock' && ['unlocked', 'open', 'jammed'].includes(e.state)) out.push({ id: e.id, what: 'lock', title: `${nameOf(e)} is ${e.state === 'jammed' ? 'jammed' : 'unlocked'}`, room: e.room, since: e.changed, act: canAct && e.state !== 'jammed' ? 'lock' : null });
    else if (k === 'cover' && ['garage', 'gate', 'door'].includes(e.attributes?.device_class) && e.state === 'open') out.push({ id: e.id, what: 'door', title: `${nameOf(e)} is open`, room: e.room, since: e.changed, act: canAct ? 'close' : null });
  }
  return out.sort((x, y) => (x.what !== 'safety') - (y.what !== 'safety') || y.since - x.since);
}
