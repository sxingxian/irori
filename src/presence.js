// Who is home, and in which room, from Home Assistant. An admin links each member to their Home Assistant
// person, and optionally to a sensor whose state is the room they're in (a Bluetooth room tracker such
// as Bermuda). Each member can stop sharing. Nothing is stored here but the links: where someone is
// comes live from Home Assistant and is never written down.
import { getSetting, setSetting } from './db.js';

const ENTITY = /^[a-z_]{1,40}\.[a-z0-9_]{1,200}$/;
const ARRIVED_MS = 60_000; // a screen switches only to someone who has just come into its room

// Who sees what (decided 2026-12-10): admins and adults see rooms; the Household screen and children
// see only who is home; guests see nothing.
export const presenceView = (role) => (['admin', 'adult'].includes(role) ? 'rooms' : ['household', 'child'].includes(role) ? 'home' : null);

export function createPresence(db, ha, now = () => Date.now()) {
  const arrived = new Map(); // member id -> when they came into the kiosk's room
  const kioskArea = () => getSetting(db, 'kiosk_area') || null;
  const linked = () => db.prepare('SELECT id, name, role, ha_person, ha_room_sensor, share_presence FROM members WHERE ha_person IS NOT NULL OR ha_room_sensor IS NOT NULL ORDER BY name').all();

  // One pass over Home Assistant's states for everyone linked: home or not, and the room's name.
  function where() {
    const byId = new Map(ha.entities().map((e) => [e.id, e]));
    const areas = ha.areas();
    const byName = new Map([...areas].map(([id, name]) => [name.toLowerCase(), id]));
    return linked().map((m) => {
      const p = m.ha_person && byId.get(m.ha_person);
      const r = m.ha_room_sensor && byId.get(m.ha_room_sensor);
      const areaId = r ? byName.get(String(r.state).toLowerCase()) ?? null : null;
      const home = p ? p.state === 'home' : areaId !== null;
      return { m, home, areaId: home ? areaId : null, room: home && areaId ? areas.get(areaId) : null, since: Math.max(p?.changed ?? 0, r?.changed ?? 0) || null };
    });
  }

  // The People card. Members who stopped sharing aren't listed at all.
  function people(role) {
    const view = presenceView(role);
    if (!view) return null;
    return where().filter((x) => x.m.share_presence).map((x) => ({
      id: x.m.id, name: x.m.name, home: x.home,
      ...(view === 'rooms' ? { room: x.room, since: x.since } : {}),
    })).sort((a, b) => b.home - a.home || a.name.localeCompare(b.name));
  }

  // Told of every Home Assistant change: notes who has just walked into the kiosk's room.
  const before = new Map();
  function changed(id) {
    if (!id.startsWith('person.') && !id.startsWith('sensor.')) return false;
    const area = kioskArea();
    let any = false;
    for (const x of where()) {
      if (x.m.ha_person !== id && x.m.ha_room_sensor !== id) continue;
      any = true;
      const wasIn = before.get(x.m.id) === area;
      before.set(x.m.id, x.areaId);
      if (area && x.areaId === area && !wasIn && x.m.share_presence) arrived.set(x.m.id, now());
    }
    return any;
  }

  // The kiosk on Household asks whom to show: the one sharing member who just came into its room, alone.
  function nearby() {
    const area = kioskArea();
    if (!area) return null;
    const here = where().filter((x) => x.areaId === area && x.m.share_presence);
    if (here.length !== 1) return null;
    const t = arrived.get(here[0].m.id);
    return t && now() - t < ARRIVED_MS ? here[0].m : null;
  }

  // Settings: what can be linked, and the links.
  function choices() {
    const all = ha.entities();
    const areaNames = new Set([...ha.areas().values()].map((n) => n.toLowerCase()));
    return {
      persons: all.filter((e) => e.id.startsWith('person.')).map((e) => ({ id: e.id, name: String(e.attributes?.friendly_name ?? e.id).slice(0, 80) })),
      // Room trackers: sensors whose state is the name of a room, or that say they are one.
      roomSensors: all.filter((e) => e.id.startsWith('sensor.') && (areaNames.has(String(e.state).toLowerCase()) || /_area$/.test(e.id)))
        .map((e) => ({ id: e.id, name: String(e.attributes?.friendly_name ?? e.id).slice(0, 80) })),
      areas: [...ha.areas()].map(([id, name]) => ({ id, name })),
      kioskArea: kioskArea(),
      links: db.prepare('SELECT id, ha_person AS person, ha_room_sensor AS roomSensor FROM members').all().map((m) => ({ ...m })),
    };
  }

  function link(memberId, { person, roomSensor }) {
    for (const v of [person, roomSensor]) if (v !== null && !(typeof v === 'string' && ENTITY.test(v))) return 'bad_entity';
    if (person && !person.startsWith('person.')) return 'bad_entity';
    if (roomSensor && !roomSensor.startsWith('sensor.')) return 'bad_entity';
    return db.prepare('UPDATE members SET ha_person = ?, ha_room_sensor = ? WHERE id = ?').run(person, roomSensor, memberId).changes ? null : 'not_found';
  }

  function setKioskArea(area) {
    if (area !== null && !ha.areas().has(area)) return 'bad_room';
    setSetting(db, 'kiosk_area', area ?? '');
    return null;
  }

  const share = (memberId, on) => { db.prepare('UPDATE members SET share_presence = ? WHERE id = ?').run(on ? 1 : 0, memberId); arrived.delete(memberId); };

  return { people, changed, nearby, choices, link, setKioskArea, share };
}
