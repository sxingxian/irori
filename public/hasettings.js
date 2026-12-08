// Settings, Integrations: the link to Home Assistant. The token is write-only.
import { $, api, esc, toast, MESSAGES } from './ui.js';

const SAY = {
  ha_bad_url: 'Use the address only, like http://homeassistant.local:8123.',
  ha_bad_token: 'That token doesn’t look right. Copy it again from Home Assistant.',
  ha_no_token: 'Paste a long-lived access token from Home Assistant.',
  vault_locked: 'Saved keys are locked on the hub. Put the recovery key back first (Settings, Security).',
};
const STATE = {
  connected: (h) => `Linked<small>${h.entities} entities · Home Assistant ${esc(h.version ?? '')}</small>`,
  connecting: () => 'Connecting…<small>This takes a few seconds.</small>',
  unreachable: () => '<span class="bad">Can’t reach it</span><small>The hub keeps trying. Check that Home Assistant is running and the address is right.</small>',
  bad_token: () => '<span class="bad">Token refused</span><small>Make a new long-lived access token in Home Assistant and paste it below.</small>',
  off: () => 'Not linked<small>Add the address and a token to see your devices here.</small>',
};
let onRefused = () => {};

async function call(method, path, body) {
  const r = await api(method, path, body);
  if (r.error === 'admin_required') { toast(MESSAGES.admin_required); onRefused(); }
  return r;
}

function show(h) {
  $('#haTxt').innerHTML = (STATE[h.state] ?? STATE.off)(h);
  $('#haDel').hidden = !h.url;
  if (document.activeElement !== $('#haUrl')) $('#haUrl').value = h.url ?? '';
  $('#haToken').value = '';
  $('#haToken').required = !h.tokenSaved;
  $('#haToken').placeholder = h.tokenSaved ? 'Saved. Paste a new one to change it' : '';
  $('#haGo').textContent = h.url ? 'Save' : 'Link';
}

export async function showHa(refused) {
  onRefused = refused;
  const r = await call('GET', '/api/ha');
  if (r.status === 200) show(r.ha);
}

export function startHaSettings() {
  $('#haForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('#haTxt').innerHTML = STATE.connecting();
    const r = await call('PUT', '/api/ha', { url: $('#haUrl').value, token: $('#haToken').value });
    if (r.status !== 200) { if (r.error !== 'admin_required') toast(SAY[r.error] ?? 'That did not work. Try again.'); return showHa(onRefused); }
    show(r.ha);
    toast(r.ha.state === 'connected' ? 'Home Assistant linked.' : r.ha.state === 'bad_token' ? SAY.ha_bad_token : 'Saved. The hub keeps trying to reach it.');
  });
  $('#haDel').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    if (!btn.dataset.armed) { // a second press confirms, instead of a dialog that would block the kiosk
      btn.dataset.armed = '1';
      toast('Press again to unlink Home Assistant. Its token is deleted from the hub.');
      setTimeout(() => { delete btn.dataset.armed; }, 4000);
      return;
    }
    const r = await call('DELETE', '/api/ha');
    if (r.status === 200) { show(r.ha); toast('Home Assistant unlinked.'); }
  });
}
