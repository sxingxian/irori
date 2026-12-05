import { $, api, esc, toast, MESSAGES } from './ui.js';

/* Linked calendars (ICS), drawn in Settings, Integrations for an admin, and in "Just my accounts" for an adult.
   The hub keeps the link sealed; a screen only ever sees its name and how the last sync went. */

const MSG = {
  ...MESSAGES,
  bad_name: 'Give it a name of up to 40 characters.',
  link_refused: 'Use the calendar’s https or webcal link. Links into the home network aren’t allowed.',
  link_unreachable: 'The hub couldn’t open that link. Check it, and that the calendar is published.',
  link_too_large: 'That calendar is over 2 MB. Publish a smaller one.',
  not_a_calendar: 'That link isn’t an ICS calendar.',
  too_many_links: 'Up to 10 linked calendars each.',
  vault_locked: 'Saved keys are locked on the hub. Put the recovery key back first (Settings, Security).',
  not_yours: 'Open your own accounts again with your PIN.',
  no_app_key: 'An admin sets up the home’s Google app key first, in Settings, Integrations.',
  bad_app_key: 'Google didn’t accept the home’s app key. An admin can set it up again.',
  bad_client_id: 'That isn’t a client ID. It ends in .apps.googleusercontent.com.',
  bad_client_secret: 'That isn’t a client secret. Copy it again from Google Cloud.',
  google_unreachable: 'Google didn’t answer. Try again in a minute.',
  flow_expired: 'That code expired. Start again.',
  signin_declined: 'The sign-in was cancelled on Google’s page.',
  pick_a_calendar: 'Pick at least one calendar.',
  too_many_flows: 'Too many sign-ins at once. Try again in a few minutes.',
};
const ERR = { signin_expired: 'Sign-in expired. Remove it and sign in again', bad_app_key: 'The home’s Google app key was refused', no_app_key: 'The home’s Google app key is gone', google_unreachable: 'Couldn’t reach Google on the last try', link_unreachable: 'Couldn’t reach it on the last try', link_too_large: 'Too large to read', not_a_calendar: 'Not an ICS calendar any more', link_refused: 'Link refused', vault_locked: 'Saved keys are locked' };
const ICON = {
  sync: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 0 0-14.3-4.9L4 8M4 4v4h4M4 13a8 8 0 0 0 14.3 4.9L20 16M20 20v-4h-4"/></svg>',
  remove: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13"/></svg>',
};

function ago(t) {
  if (!t) return 'Not synced yet';
  const min = Math.round((Date.now() - t) / 60_000);
  return min < 1 ? 'Synced just now' : min < 60 ? `Synced ${min} min ago` : `Synced ${new Date(t).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}`;
}

// One place on the page shows links at a time: { box, owner, members?, onRefused }.
let view = null, list = [], googleReady = false;

async function load() {
  const r = await api('GET', `/api/links?owner=${encodeURIComponent(view.owner)}`);
  if (r.status !== 200) { list = []; draw(); return view.onRefused?.(r); }
  list = r.links;
  googleReady = r.googleReady;
  draw();
}

function draw() {
  const { box, owner, members } = view;
  const ownerName = owner === 'home' ? null : members?.find((m) => m.id === owner)?.name;
  const tabs = members ? `<div class="tabs" role="group" aria-label="Whose calendars">`
    + [{ id: 'home', name: 'Household' }, ...members].map((m) => `<button class="pill" type="button" data-lscope="${m.id}" aria-pressed="${m.id === owner}">${esc(m.name)}</button>`).join('') + '</div>' : '';
  const note = owner === 'home'
    ? 'Everyone at home sees these, except guests.'
    : `${ownerName ? `${esc(ownerName)}’s own` : 'Your own'} calendars. They show when ${ownerName ? esc(ownerName) : 'you'} use${ownerName ? 's' : ''} the screen, and on the household screen only when shared.`;
  box.innerHTML = `${tabs}<p class="meta">${note}</p>`
    + `<div class="rows lrows">${list.map((l) => `<div class="r"><div class="txt">${esc(l.name)}<small${l.error ? ' class="bad"' : ''}>${l.kind === 'google' ? `Google · ${esc(l.account)} · ` : ''}${l.error ? `${ERR[l.error] ?? 'Sync failed'} · ` : ''}${ago(l.syncedAt)} · ${l.count} event${l.count === 1 ? '' : 's'}</small></div>`
      + `<div class="acts tight"><button class="pill ib" type="button" data-lsync="${l.id}" aria-label="Sync ${esc(l.name)} now" title="Sync now">${ICON.sync}</button>`
      + `<button class="pill ib" type="button" data-lrm="${l.id}" aria-label="Remove ${esc(l.name)}" title="Remove">${ICON.remove}</button></div></div>`).join('')
      || '<p class="empty">No linked calendars. The calendar on the hub works without any.</p>'}</div>`
    + `<div class="acts">${googleReady ? '<button class="pill" type="button" data-gstart>Sign in with Google</button>' : ''}<button class="pill" type="button" data-ladd>Add an ICS link</button></div>`
    + (googleReady ? '' : '<p class="meta">To sign in with Google instead, an admin sets up the home’s Google app key below, in Integrations.</p>');
}

async function onClick(e) {
  const scope = e.target.closest('[data-lscope]')?.dataset.lscope;
  if (scope) { view.owner = scope === 'home' ? 'home' : Number(scope); return load(); }
  if (e.target.closest('[data-ladd]')) return openSheet();
  if (e.target.closest('[data-gstart]')) return startGoogle();
  const sync = e.target.closest('[data-lsync]');
  if (sync) {
    sync.disabled = true;
    const r = await api('POST', `/api/links/${sync.dataset.lsync}/sync`, { owner: view.owner });
    if (r.status !== 200) toast(MSG[r.error] ?? 'That did not sync. Try again.');
    if (r.links) { list = r.links; draw(); }
    return;
  }
  const rm = e.target.closest('[data-lrm]');
  if (rm) {
    const r = await api('DELETE', `/api/links/${rm.dataset.lrm}`, { owner: view.owner });
    if (r.status !== 200) return toast(MSG[r.error] ?? 'That did not work. Try again.');
    list = r.links;
    draw();
    toast(`Removed “${r.link.name}”. Its events are gone from this home.`);
  }
}

/* ---------- the add sheet */
function openSheet() {
  $('#linkForm').reset();
  $('#linkSave').disabled = false;
  $('#linkSave').textContent = 'Add';
  $('#app').inert = true;
  $('#linkSheet').hidden = false;
  $('#linkName').focus();
}
export function closeLinkSheet() {
  closeGoogle();
  closeApp();
  if ($('#linkSheet').hidden) return;
  $('#linkSheet').hidden = true;
  $('#app').inert = false;
  view?.box.querySelector('[data-ladd]')?.focus();
}
async function save(e) {
  e.preventDefault();
  if (!view) return closeLinkSheet();
  $('#linkSave').disabled = true;
  $('#linkSave').textContent = 'Checking the link…';
  const r = await api('POST', '/api/links', { owner: view.owner, name: $('#linkName').value.trim(), url: $('#linkUrl').value.trim() });
  $('#linkSave').disabled = false;
  $('#linkSave').textContent = 'Add';
  if (r.status !== 201) return toast(MSG[r.error] ?? 'That did not work. Try again.');
  list = r.links;
  closeLinkSheet();
  draw();
  toast(`Linked “${r.link.name}”, ${r.link.count} event${r.link.count === 1 ? '' : 's'}. It refreshes every 5 minutes.`);
}

/* ---------- Google: a code to type on any phone, then pick calendars */
let flow = null, pollTimer = null;
async function startGoogle() {
  const owner = view.owner;
  const r = await api('POST', '/api/links/google/start', { owner });
  if (r.status !== 200) return toast(MSG[r.error] ?? 'That did not work. Try again.');
  flow = { id: r.flowId, owner, until: Date.now() + r.expiresIn * 1000 };
  $('#gCode').textContent = r.userCode;
  $('#gWait').textContent = 'Waiting for you to sign in…';
  $('#gStep1').hidden = false;
  $('#gStep2').hidden = true;
  $('#gAdd').hidden = true;
  $('#app').inert = true;
  $('#gSheet').hidden = false;
  $('#gSheet .sheet').focus();
  pollGoogle();
}
async function pollGoogle() {
  clearTimeout(pollTimer);
  if (!flow) return;
  if (Date.now() > flow.until) { closeGoogle(); return toast(MSG.flow_expired); }
  const r = await api('POST', '/api/links/google/poll', { owner: flow.owner, flowId: flow.id });
  if (!flow) return;
  if (r.error) { closeGoogle(); return toast(MSG[r.error] ?? 'That did not work. Try again.'); }
  if (r.pending) { pollTimer = setTimeout(pollGoogle, 3000); return; }
  $('#gWho').textContent = `Signed in as ${r.email}. Pick the calendars this home should show.`;
  $('#gCals').innerHTML = r.calendars.map((c, i) => `<label><input type="checkbox" value="${i}"${c.primary ? ' checked' : ''}><span>${esc(c.name)}${c.primary ? ' <span class="mute">· main</span>' : ''}</span></label>`).join('');
  flow.calendars = r.calendars;
  $('#gStep1').hidden = true;
  $('#gStep2').hidden = false;
  $('#gAdd').hidden = false;
  $('#gCals input')?.focus();
}
async function finishGoogle(e) {
  e.preventDefault();
  if (!flow?.calendars) return;
  const remoteIds = [...document.querySelectorAll('#gCals input:checked')].map((x) => flow.calendars[Number(x.value)]?.remoteId).filter(Boolean);
  if (!remoteIds.length) return toast(MSG.pick_a_calendar);
  const r = await api('POST', '/api/links/google/finish', { owner: flow.owner, flowId: flow.id, remoteIds });
  if (r.status !== 201) { if (r.error === 'flow_expired') closeGoogle(); return toast(MSG[r.error] ?? 'That did not work. Try again.'); }
  closeGoogle();
  if (view) { list = r.links; draw(); }
  toast(`Linked ${r.added} calendar${r.added === 1 ? '' : 's'} from ${r.account}. They refresh every 5 minutes.`);
}
function closeGoogle() {
  clearTimeout(pollTimer);
  flow = null;
  if ($('#gSheet').hidden) return;
  $('#gSheet').hidden = true;
  $('#app').inert = false;
  view?.box.querySelector('[data-gstart]')?.focus();
}

/* ---------- the home's Google app key (admins, Settings, Integrations) */
async function drawApp() {
  const r = await api('GET', '/api/google/app');
  if (r.status !== 200) return;
  $('#gappTxt').innerHTML = r.saved ? `Saved<small>People can sign in with Google. Saved ${esc(new Date(r.updatedAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }))}.</small>` : 'Not set up<small>Lets people sign in with Google to link their calendars.</small>';
  $('#gappSet').textContent = r.saved ? 'Replace' : 'Set up';
  $('#gappDel').hidden = !r.saved;
}
export function showGoogleApp() { drawApp(); }
function openApp() { $('#gappForm').reset(); $('#app').inert = true; $('#gappSheet').hidden = false; $('#gappId').focus(); }
function closeApp() { if ($('#gappSheet').hidden) return; $('#gappSheet').hidden = true; $('#app').inert = false; $('#gappSet').focus(); }
async function saveApp(e) {
  e.preventDefault();
  const r = await api('PUT', '/api/google/app', { clientId: $('#gappId').value.trim(), clientSecret: $('#gappSecret').value.trim() });
  if (r.status !== 200) return toast(MSG[r.error] ?? 'That did not save. Try again.');
  closeApp();
  await drawApp();
  if (view) load();
  toast('Google app key saved. People can sign in with Google now.');
}
async function removeApp() {
  const r = await api('DELETE', '/api/google/app');
  if (r.status !== 200) return toast(MSG[r.error] ?? 'That did not work. Try again.');
  await drawApp();
  if (view) load();
  toast('Google app key removed. Linked Google calendars stop syncing until it’s set up again.');
}

let started = false;
export function showLinks(next) {
  if (!started) {
    started = true;
    $('#linkForm').addEventListener('submit', save);
    $('#linkCancel').addEventListener('click', closeLinkSheet);
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { closeLinkSheet(); closeGoogle(); closeApp(); } });
    $('#gCancel').addEventListener('click', closeGoogle);
    $('#gStep2').addEventListener('submit', finishGoogle);
    $('#gappSet').addEventListener('click', openApp);
    $('#gappCancel').addEventListener('click', closeApp);
    $('#gappForm').addEventListener('submit', saveApp);
    $('#gappDel').addEventListener('click', removeApp);
  }
  if (view?.box !== next.box) next.box.addEventListener('click', onClick);
  if (view && view.box !== next.box) view.box.removeEventListener('click', onClick);
  view = { ...next, owner: view?.box === next.box && !next.fixed ? view.owner : next.owner };
  load();
}
