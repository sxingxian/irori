import { $, api, esc, toast, askPin, MESSAGES } from './ui.js';

/* The Devices screen: Home Assistant's devices by room, as tiles. The hub sends only what this person may
   control and decides every action; this screen draws tiles and says what was tapped. */

const MSG = {
  ...MESSAGES,
  not_found: 'That device isn’t here any more. It may have been removed in Home Assistant.',
  not_allowed: 'You can’t change that from this profile.',
  bad_value: 'That’s outside what this device allows.',
  ha_down: 'Home Assistant isn’t connected, so nothing changed.',
  ha_timeout: 'Home Assistant didn’t answer in time. Check the device, then try again.',
  ha_refused: 'Home Assistant refused that. The device may be offline.',
};
const svg = (d) => `<svg viewBox="0 0 24 24" aria-hidden="true">${d}</svg>`;
const ICON = {
  light: svg('<path d="M9 18h6M10 21h4M12 3a6 6 0 0 0-3.5 10.9c.6.5 1 1.2 1 2.1h5c0-.9.4-1.6 1-2.1A6 6 0 0 0 12 3z"/>'),
  switch: svg('<path d="M9 2v6M15 2v6M6 8h12v4a6 6 0 0 1-12 0zM12 18v4"/>'),
  fan: svg('<circle cx="12" cy="12" r="2"/><path d="M12 10c0-4 1-7 4-7s3 4-2 7M14 12c4 0 7 1 7 4s-4 3-7-2M12 14c0 4-1 7-4 7s-3-4 2-7M10 12c-4 0-7-1-7-4s4-3 7 2"/>'),
  media_player: svg('<path d="M4 9v6h4l5 4V5L8 9z"/><path d="M16.5 8.5a5 5 0 0 1 0 7M19 6a8.5 8.5 0 0 1 0 12"/>'),
  cover: svg('<path d="M4 4h16M5 4v14M19 4v14M5 8h14M5 12h14M5 16h14"/>'),
  lock: svg('<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>'),
  climate: svg('<path d="M14 14.8V5a2 2 0 0 0-4 0v9.8a4 4 0 1 0 4 0z"/>'),
};
const WORD = {
  on: 'On', off: 'Off', open: 'Open', closed: 'Closed', opening: 'Opening', closing: 'Closing', locked: 'Locked', unlocked: 'Unlocked',
  locking: 'Locking', unlocking: 'Unlocking', jammed: 'Jammed', playing: 'Playing', paused: 'Paused', idle: 'Idle', standby: 'Standby',
  cool: 'Cooling', heat: 'Heating', heat_cool: 'Heat and cool', auto: 'Auto', dry: 'Drying', fan_only: 'Fan', unknown: 'Unknown',
};
const word = (s) => (Object.hasOwn(WORD, s) ? WORD[s] : s);

let devices = [], health = 'ok', shown = false, role = 'household';

// What a tap asks for, from what the tile shows now.
function tapFor(d) {
  if (d.kind === 'lock') return d.state === 'locked' ? 'unlock' : 'lock';
  if (d.kind === 'cover') return ['opening', 'closing'].includes(d.state) ? 'stop' : d.state === 'open' ? 'close' : 'open';
  if (d.kind === 'media_player') return ['playing', 'paused'].includes(d.state) ? 'play_pause' : ['off', 'standby'].includes(d.state) ? 'on' : 'off';
  return d.state === 'off' ? 'on' : 'off';
}
const isOn = (d) => (d.kind === 'cover' ? d.state === 'open' : d.kind === 'media_player' ? d.state === 'playing' : d.kind !== 'lock' && d.state !== 'off');
const alerting = (d) => d.kind === 'lock' && d.state !== 'locked';
function status(d) {
  if (d.level !== undefined && d.state === 'on') return `On · ${d.level}%`;
  if (d.kind === 'media_player' && d.playing && d.state === 'playing') return d.playing;
  return word(d.state);
}

function tileHtml(d) {
  const temp = d.kind === 'climate' && d.state !== 'off' && d.target !== null;
  return `<div class="tile${isOn(d) ? ' on' : ''}${alerting(d) ? ' alert' : ''}" data-id="${esc(d.id)}">
    <button class="tap" type="button" aria-pressed="${isOn(d)}" aria-label="${esc(`${d.name}, ${status(d)}`)}"></button>${ICON[d.kind] ?? ''}
    <div><div class="nm">${esc(d.name)}</div>${temp
      ? `<div class="tmp"><b>${esc(d.target)}°</b><button type="button" data-step="-1" aria-label="Cooler">−</button><button type="button" data-step="1" aria-label="Warmer">+</button></div>`
      : `<div class="st">${esc(status(d))}</div>`}</div></div>`;
}

function render() {
  if (!shown) return;
  const lights = devices.filter((d) => d.kind === 'light');
  $('#allOff').hidden = !lights.some((d) => d.state === 'on');
  if (health === 'off' || (!devices.length && health !== 'ok')) {
    $('#devSub').textContent = '';
    $('#rooms').innerHTML = `<p class="mute">${health === 'off'
      ? (role === 'admin' ? 'Link Home Assistant in Settings, Integrations, and its devices appear here.' : 'An admin can link Home Assistant in Settings, Integrations. Its devices then appear here.')
      : 'Home Assistant isn’t connected right now. Devices come back when it is.'}</p>`;
    return;
  }
  const on = lights.filter((d) => d.state === 'on').length;
  $('#devSub').textContent = `${on ? `${on} light${on === 1 ? '' : 's'} on` : 'All lights off'}. Tap a tile to switch it.`;
  const rooms = new Map();
  for (const d of devices) { const k = d.room ?? 'Other'; if (!rooms.has(k)) rooms.set(k, []); rooms.get(k).push(d); }
  $('#rooms').innerHTML = devices.length
    ? [...rooms].map(([name, ds]) => `<div class="room"><h2>${esc(name)}</h2><div class="tiles">${ds.map(tileHtml).join('')}</div></div>`).join('')
    : '<p class="mute">No devices here yet.</p>';
}

async function load() {
  const r = await api('GET', '/api/devices');
  if (r.status !== 200) { devices = []; health = 'off'; return render(); }
  devices = r.devices; health = r.ha;
  render();
}

async function act(d, what, value) {
  const send = (pin) => api('POST', `/api/devices/${encodeURIComponent(d.id)}`, { do: what, value, pin });
  const needsPin = what === 'unlock' || (what === 'open' && d.bigDoor);
  const r = needsPin
    ? await askPin(what === 'unlock' ? `Unlock ${d.name}` : `Open ${d.name}`, 'Your PIN, to be sure it’s you.', send)
    : await send();
  if (!r) return;
  if (r.status !== 200) return toast(MSG[r.error] ?? 'That didn’t work. Try again.');
  if (needsPin) toast(`${d.name}: ${what === 'unlock' ? 'unlocking' : 'opening'}`);
  load(); // Home Assistant's own change also arrives on the live stream
}

export function devicesFor(profile) {
  role = profile.role;
  if (shown) load();
}
export function showDevices() { shown = true; load(); }

export function startDevices(live) {
  live.addEventListener('devices', () => { if (shown && !document.hidden) load(); });
  addEventListener('hashchange', () => { if (location.hash !== '#devices') shown = false; });
  $('#allOff').addEventListener('click', async () => {
    const r = await api('POST', '/api/devices/lights-off', {});
    if (r.status !== 200) return toast(MSG[r.error] ?? 'That didn’t work. Try again.');
    toast('All lights off');
    load();
  });
  $('#rooms').addEventListener('click', (e) => {
    const d = devices.find((x) => x.id === e.target.closest('.tile')?.dataset.id);
    if (!d) return;
    const step = Number(e.target.closest('[data-step]')?.dataset.step);
    if (step) return act(d, 'temp', Math.min(d.max, Math.max(d.min, d.target + step * d.step)));
    if (e.target.closest('.tap')) act(d, tapFor(d));
  });
}
