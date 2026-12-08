import { $, api, esc, toast, MESSAGES } from './ui.js';

/* Linked calendars and lists, drawn in Settings, Integrations for an admin, and in "Just my accounts" for an adult.
   The hub keeps links and tokens sealed; a screen only ever sees names and how the last sync went.
   Each box on the page is one panel, for calendars or for lists. */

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
  no_app_key: 'An admin sets up the home’s app key first, in Settings, Integrations.',
  bad_app_key: 'The service didn’t accept the home’s app key. An admin can set it up again.',
  bad_client_id: 'That isn’t a client ID. Copy it again.',
  bad_client_secret: 'That isn’t a client secret. Copy it again from Google Cloud.',
  google_unreachable: 'Google didn’t answer. Try again in a minute.',
  microsoft_unreachable: 'Microsoft didn’t answer. Try again in a minute.',
  flow_expired: 'That code expired. Start again.',
  signin_declined: 'The sign-in was cancelled.',
  pick_a_calendar: 'Pick at least one calendar.',
  too_many_flows: 'Too many sign-ins at once. Try again in a few minutes.',
  bad_notion_key: 'That isn’t a Notion integration secret. It starts with ntn_. Copy it again.',
  notion_key_refused: 'Notion didn’t accept that key. Copy the secret again.',
  notion_unreachable: 'Notion didn’t answer. Try again in a minute.',
  notion_not_shared: 'That database isn’t shared with the integration any more. Add it under •••, Connections in Notion.',
  wrong_account: 'That was a different account. Sign in with the account it belongs to.',
  pick_a_list: 'Pick at least one list.',
  too_many_lists: 'Up to 12 lists each, counting lists made on the hub.',
  pick_a_section: 'Pick at least one section.',
  too_many_sections: 'Up to 5 sections or pages each.',
  bad_address: 'That isn’t the address Google opened for this sign-in. Copy the whole address of the page that didn’t load.',
  bad_redirect: 'The hub couldn’t work out where Google should send you back. Try again.',
};
const ERR = { signin_expired: 'Sign-in expired. Remove it and sign in again', bad_app_key: 'The home’s app key was refused', no_app_key: 'The home’s app key is gone', google_unreachable: 'Couldn’t reach Google on the last try', microsoft_unreachable: 'Couldn’t reach Microsoft on the last try', link_unreachable: 'Couldn’t reach it on the last try', link_too_large: 'Too large to read', not_a_calendar: 'Not an ICS calendar any more', link_refused: 'Link refused', vault_locked: 'Saved keys are locked', notion_unreachable: 'Couldn’t reach Notion on the last try', notion_not_shared: 'No longer shared with the integration in Notion', notion_not_a_list: 'Its done column is gone in Notion' };
// The sign-in page each service uses. Fixed here, not taken from the hub's reply.
const PROVIDERS = {
  google: { label: 'Google', page: 'https://www.google.com/device', short: 'google.com/device' },
  google_web: { label: 'Google' },
  microsoft: { label: 'Microsoft', page: 'https://microsoft.com/devicelogin', short: 'microsoft.com/devicelogin' },
  notion: { label: 'Notion', key: true }, // a pasted key instead of a code
};
const LIST_SERVICE = { microsoft: 'Microsoft To Do', google: 'Google Tasks', notion: 'Notion' };
// What differs between linked calendars and linked lists.
const KINDS = {
  calendars: {
    api: '/api/links', providers: ['google', 'microsoft'], ics: true,
    service: (k) => PROVIDERS[k].label, signIn: (k) => `Sign in with ${PROVIDERS[k].label}`,
    count: (n) => `${n} event${n === 1 ? '' : 's'}`, empty: 'No linked calendars. The calendar on the hub works without any.',
    note: (who, name) => (who === 'home' ? 'Everyone at home sees these, except guests.' : `${name ? `${esc(name)}’s own` : 'Your own'} calendars. They show when ${name ? esc(name) : 'you'} use${name ? 's' : ''} the screen, and on the household screen only when shared.`),
    write: { label: 'Add events here', on: 'New events can go here', off: 'Let new events go here' },
    pick: 'Pick the calendars this home should show.', pickH: 'Calendars to show', pickError: 'pick_a_calendar',
    allowText: (l) => `Sign in as ${l.account} and allow changes, so the hub can add events to “${l.name}”. The hub adds events only to that calendar.`,
    turnedOn: (l) => `New events can go to “${l.name}” now.`, turnedOff: (l) => `New events stay on the hub. “${l.name}” is read-only again.`,
    linked: (r) => `Linked ${r.added} calendar${r.added === 1 ? '' : 's'} from ${r.account}. They refresh every 5 minutes.`,
    removed: (l) => `Removed “${l.name}”. Its events are gone from this home.`,
  },
  lists: {
    api: '/api/listlinks', providers: ['microsoft', 'google', 'notion'], ics: false,
    service: (k) => LIST_SERVICE[k], signIn: (k) => `Link ${LIST_SERVICE[k]}`,
    count: (n) => `${n} to-do${n === 1 ? '' : 's'}`, empty: 'No linked lists. Lists on the hub work without any.',
    note: (who, name) => (who === 'home' ? 'Everyone at home sees these, except guests. Changes made on the hub go back there too.' : `${name ? `${esc(name)}’s own` : 'Your own'} lists, seen only when ${name ? esc(name) : 'you'} use${name ? 's' : ''} the screen. Changes go back to where they came from.`),
    write: null, // linked lists are always two-way
    pick: 'Pick the lists this home should show.', pickH: 'Lists to show', pickError: 'pick_a_list',
    share: 'database irori should show',
    linked: (r) => `Linked ${r.added} list${r.added === 1 ? '' : 's'} from ${r.account}. They refresh every 5 minutes.`,
    removed: (l) => `Unlinked “${l.name}”. It’s still in ${LIST_SERVICE[l.kind] ?? 'the other app'}.`,
  },
  notes: {
    api: '/api/notelinks', providers: ['microsoft', 'notion'], ics: false,
    service: (k) => (k === 'notion' ? 'Notion' : 'OneNote'), signIn: (k) => (k === 'notion' ? 'Link Notion' : 'Link OneNote'),
    count: (n) => `${n} page${n === 1 ? '' : 's'}`, empty: 'No linked notes. Notes on the hub work without any.',
    note: (who, name) => (who === 'home' ? 'Everyone at home sees these, except guests. The newest 50 pages of each OneNote section, or inside each Notion page, show as notes, and edits go back there.' : `${name ? `${esc(name)}’s own` : 'Your own'} OneNote sections and Notion pages, seen only when ${name ? esc(name) : 'you'} use${name ? 's' : ''} the screen. Edits go back there.`),
    write: null, // always two-way
    pick: 'Pick where the notes are. Pages inside a Notion page each become a note.', pickH: 'Sections and pages', pickError: 'pick_a_section',
    share: 'page that holds the notes', // what to share with the Notion integration
    linked: (r) => `Linked ${r.added === 1 ? 'one place' : `${r.added} places`} with notes from ${r.account}. They refresh every 5 minutes.`,
    removed: (l) => `Unlinked “${l.name}”. It’s still in ${l.kind === 'notion' ? 'Notion' : 'OneNote'}.`,
  },
};
const ICON = {
  sync: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 0 0-14.3-4.9L4 8M4 4v4h4M4 13a8 8 0 0 0 14.3 4.9L20 16M20 20v-4h-4"/></svg>',
  remove: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13"/></svg>',
};

function ago(t) {
  if (!t) return 'Not synced yet';
  const min = Math.round((Date.now() - t) / 60_000);
  return min < 1 ? 'Synced just now' : min < 60 ? `Synced ${min} min ago` : `Synced ${new Date(t).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}`;
}

// Each box shows one owner's links: { box, kind, owner, members?, fixed?, onRefused, list, ready }.
const views = new Map();
let sheetView = null; // the panel the ICS sheet was opened from

async function load(v) {
  const r = await api('GET', `${KINDS[v.kind].api}?owner=${encodeURIComponent(v.owner)}`);
  if (r.status !== 200) { v.list = []; draw(v); return v.onRefused?.(r); }
  v.list = r.links;
  v.ready = r.ready ?? {};
  draw(v);
}

function draw(v) {
  const { box, owner, members, list, ready } = v;
  const K = KINDS[v.kind];
  const ownerName = owner === 'home' ? null : members?.find((m) => m.id === owner)?.name;
  const tabs = members ? `<div class="tabs" role="group" aria-label="Whose ${v.kind}">`
    + [{ id: 'home', name: 'Household' }, ...members].map((m) => `<button class="pill" type="button" data-lscope="${m.id}" aria-pressed="${m.id === owner}">${esc(m.name)}</button>`).join('') + '</div>' : '';
  const signed = (l) => K.providers.includes(l.kind);
  box.innerHTML = `${tabs}<p class="meta">${K.note(owner, ownerName)}</p>`
    + `<div class="rows lrows">${list.map((l) => `<div class="r"><div class="txt">${esc(l.name)}<small${l.error ? ' class="bad"' : ''}>${signed(l) ? `${K.service(l.kind)} · ${esc(l.account)} · ` : ''}${l.error ? `${ERR[l.error] ?? 'Sync failed'} · ` : ''}${ago(l.syncedAt)} · ${K.count(l.count)}</small></div>`
      + `<div class="acts tight">${signed(l) && K.write ? `<button class="pill" type="button" data-lwrite="${l.id}" aria-pressed="${l.writable}" title="${l.writable ? K.write.on : K.write.off}">${K.write.label}</button>` : ''}<button class="pill ib" type="button" data-lsync="${l.id}" aria-label="Sync ${esc(l.name)} now" title="Sync now">${ICON.sync}</button>`
      + `<button class="pill ib" type="button" data-lrm="${l.id}" aria-label="Remove ${esc(l.name)}" title="Remove">${ICON.remove}</button></div></div>`).join('')
      || `<p class="empty">${K.empty}</p>`}</div>`
    + `<div class="acts">${K.providers.filter((k) => ready[k]).map((k) => `<button class="pill" type="button" data-gstart="${k}">${K.signIn(k)}</button>`).join('')}${K.ics ? '<button class="pill" type="button" data-ladd>Add an ICS link</button>' : ''}</div>`
    + (K.providers.every((k) => ready[k]) ? '' : `<p class="meta">To ${K.ics ? 'sign in with' : 'link'} ${K.providers.filter((k) => !ready[k]).map((k) => (K.ics ? PROVIDERS[k].label : K.service(k))).join(' or ')}${K.ics ? ' instead' : ''}, an admin sets up the home’s ${K.providers.filter((k) => !ready[k]).map((k) => (!K.ics && k === 'google' ? 'Google web' : PROVIDERS[k].label)).join(' and ')} app key in Settings, Integrations.</p>`);
}

async function onClick(e) {
  const v = views.get(e.currentTarget);
  if (!v) return;
  const K = KINDS[v.kind];
  const scope = e.target.closest('[data-lscope]')?.dataset.lscope;
  if (scope) { v.owner = scope === 'home' ? 'home' : Number(scope); return load(v); }
  if (e.target.closest('[data-ladd]')) return openSheet(v);
  const signIn = e.target.closest('[data-gstart]')?.dataset.gstart;
  if (K.providers.includes(signIn)) return startSignIn(v, signIn);
  const write = e.target.closest('[data-lwrite]');
  if (write) return toggleWrite(v, v.list.find((l) => l.id === Number(write.dataset.lwrite)));
  const sync = e.target.closest('[data-lsync]');
  if (sync) {
    sync.disabled = true;
    const r = await api('POST', `${K.api}/${sync.dataset.lsync}/sync`, { owner: v.owner });
    if (r.status !== 200) toast(MSG[r.error] ?? 'That did not sync. Try again.');
    if (r.links) { v.list = r.links; draw(v); }
    return;
  }
  const rm = e.target.closest('[data-lrm]');
  if (rm) {
    const r = await api('DELETE', `${K.api}/${rm.dataset.lrm}`, { owner: v.owner });
    if (r.status !== 200) return toast(MSG[r.error] ?? 'That did not work. Try again.');
    v.list = r.links;
    draw(v);
    toast(K.removed(r.link));
  }
}

/* ---------- the add sheet */
function openSheet(v) {
  sheetView = v;
  $('#linkForm').reset();
  $('#linkSave').disabled = false;
  $('#linkSave').textContent = 'Add';
  $('#app').inert = true;
  $('#linkSheet').hidden = false;
  $('#linkName').focus();
}
export function closeLinkSheet() {
  closeSignIn();
  closeApp();
  if ($('#linkSheet').hidden) return;
  $('#linkSheet').hidden = true;
  $('#app').inert = false;
  sheetView?.box.querySelector('[data-ladd]')?.focus();
}
async function save(e) {
  e.preventDefault();
  const v = sheetView;
  if (!v) return closeLinkSheet();
  $('#linkSave').disabled = true;
  $('#linkSave').textContent = 'Checking the link…';
  const r = await api('POST', '/api/links', { owner: v.owner, name: $('#linkName').value.trim(), url: $('#linkUrl').value.trim() });
  $('#linkSave').disabled = false;
  $('#linkSave').textContent = 'Add';
  if (r.status !== 201) return toast(MSG[r.error] ?? 'That did not work. Try again.');
  v.list = r.links;
  closeLinkSheet();
  draw(v);
  toast(`Linked “${r.link.name}”, ${r.link.count} event${r.link.count === 1 ? '' : 's'}. It refreshes every 5 minutes.`);
}

/* ---------- "Add events here": one picked calendar per owner. The first time, the account signs in again to allow changes. */
async function toggleWrite(v, l) {
  if (!l) return;
  const K = KINDS[v.kind];
  if (!l.writable && !l.canWrite) return startSignIn(v, l.kind, l); // the account hasn't allowed changes yet
  const r = await api('POST', `${K.api}/${l.id}/write`, { owner: v.owner, on: !l.writable });
  if (r.error === 'needs_write_signin') return startSignIn(v, l.kind, l);
  if (r.status !== 200) return toast(MSG[r.error] ?? 'That did not work. Try again.');
  v.list = r.links;
  draw(v);
  toast(l.writable ? K.turnedOff(l) : K.turnedOn(l));
}

/* ---------- Google or Microsoft: a code to type on any phone, then pick calendars or lists (or, for writing, allow changes) */
let flow = null, pollTimer = null;
async function startSignIn(v, provider, writeTo = null) {
  const K = KINDS[v.kind];
  if (PROVIDERS[provider].key) return askKey(v, provider);
  const owner = v.owner;
  const r = await api('POST', `${K.api}/${provider}/start`, { owner, write: !!writeTo });
  if (r.status !== 200) return toast(MSG[r.error] ?? 'That did not work. Try again.');
  flow = { v, provider, id: r.flowId, owner, until: Date.now() + r.expiresIn * 1000, writeTo };
  if (r.authUrl) return showWeb(r);
  const p = PROVIDERS[provider];
  $('#gT').textContent = K.signIn(provider);
  $('#gLink').href = p.page;
  $('#gLink').textContent = p.short;
  $('#gCode').textContent = r.userCode;
  $('#gWait').textContent = writeTo ? K.allowText(writeTo) : 'Waiting for you to sign in…';
  $('#gStep1').hidden = false;
  for (const id of ['gKeyStep', 'gKeyGo', 'gWebStep', 'gPasteGo']) $(`#${id}`).hidden = true;
  $('#gStep2').hidden = true;
  $('#gAdd').hidden = true;
  $('#app').inert = true;
  $('#gSheet').hidden = false;
  $('#gSheet .sheet').focus();
  pollSignIn();
}
async function pollSignIn() {
  clearTimeout(pollTimer);
  if (!flow) return;
  if (Date.now() > flow.until) { closeSignIn(); return toast(MSG.flow_expired); }
  const r = await api('POST', `${KINDS[flow.v.kind].api}/${flow.provider}/poll`, { owner: flow.owner, flowId: flow.id });
  if (!flow) return;
  if (r.error) { closeSignIn(); return toast(MSG[r.error] ?? 'That did not work. Try again.'); }
  if (r.pending) { pollTimer = setTimeout(pollSignIn, 3000); return; }
  if (flow.writeTo) return allowWrite();
  showPick(r);
}
// Picking what to link, after a sign-in or a pasted key.
function showPick(r) {
  $('#gWho').textContent = `Signed in as ${r.email}. ${KINDS[flow.v.kind].pick}`;
  $('#gPickH').textContent = KINDS[flow.v.kind].pickH;
  $('#gCals').innerHTML = r.calendars.map((c, i) => `<label><input type="checkbox" value="${i}"${c.primary ? ' checked' : ''}><span>${esc(c.name)}${c.primary ? ' <span class="mute">· main</span>' : ''}</span></label>`).join('');
  flow.calendars = r.calendars;
  for (const id of ['gStep1', 'gKeyStep', 'gKeyGo', 'gWebStep', 'gPasteGo']) $(`#${id}`).hidden = true;
  $('#gStep2').hidden = false;
  $('#gAdd').hidden = false;
  if (!r.calendars.length) $('#gCals').innerHTML = '<p class="empty">Nothing is shared with this key yet. In Notion, add the integration to a database under •••, Connections, then try again.</p>';
  $('#gCals input')?.focus();
}
async function finishSignIn(e) {
  e.preventDefault();
  if (!flow?.calendars) return;
  const remoteIds = [...document.querySelectorAll('#gCals input:checked')].map((x) => flow.calendars[Number(x.value)]?.remoteId).filter(Boolean);
  const { v } = flow, K = KINDS[v.kind];
  if (!remoteIds.length) return toast(MSG[K.pickError]);
  const r = await api('POST', `${K.api}/${flow.provider}/finish`, { owner: flow.owner, flowId: flow.id, remoteIds });
  if (r.status !== 201) { if (r.error === 'flow_expired') closeSignIn(); return toast(MSG[r.error] ?? 'That did not work. Try again.'); }
  closeSignIn();
  const cur = views.get(v.box);
  if (cur) load(cur);
  toast(K.linked(r));
}
async function allowWrite() {
  const { v, writeTo } = flow, K = KINDS[v.kind];
  const r = await api('POST', `${K.api}/${flow.provider}/allow`, { owner: flow.owner, flowId: flow.id, calendarId: writeTo.id });
  closeSignIn();
  if (r.status !== 200) return toast(MSG[r.error] ?? 'That did not work. Try again.');
  const cur = views.get(v.box);
  if (cur) load(cur);
  toast(K.turnedOn(writeTo));
}
/* ---------- Google Tasks: a sign-in in the browser. It comes back to the hub by itself on its Tailscale
   address; anywhere else the person pastes the address of the page that didn't load. */
function showWeb(r) {
  // Only Google's own sign-in page is ever opened from here.
  if (!/^https:\/\/accounts\.google\.com\//.test(r.authUrl)) { flow = null; return toast('That did not work. Try again.'); }
  $('#gT').textContent = KINDS[flow.v.kind].signIn(flow.provider);
  $('#gWebStep').reset();
  $('#gWebGo').href = r.authUrl;
  $('#gPaste').hidden = !r.paste;
  $('#gPasteIn').required = !!r.paste;
  $('#gWebWait').hidden = !!r.paste;
  for (const [id, show] of [['gWebStep', 1], ['gPasteGo', r.paste], ['gKeyStep', 0], ['gKeyGo', 0], ['gStep1', 0], ['gStep2', 0], ['gAdd', 0]]) $(`#${id}`).hidden = !show;
  $('#app').inert = true;
  $('#gSheet').hidden = false;
  $('#gWebGo').focus();
  pollSignIn(); // also notices a sign-in that came back by itself
}
async function sendPaste(e) {
  e.preventDefault();
  if (!flow) return;
  $('#gPasteGo').disabled = true;
  const r = await api('POST', `${KINDS[flow.v.kind].api}/${flow.provider}/paste`, { owner: flow.owner, flowId: flow.id, address: $('#gPasteIn').value });
  $('#gPasteGo').disabled = false;
  if (!flow) return;
  if (r.error === 'bad_address') return toast(MSG.bad_address);
  if (r.error) { closeSignIn(); return toast(MSG[r.error] ?? 'That did not work. Try again.'); }
  if (r.pending) return;
  clearTimeout(pollTimer);
  showPick(r);
}
/* ---------- Notion: a pasted key from the home's own integration, checked by the hub, then the same picking step */
function askKey(v, provider) {
  flow = { v, provider, owner: v.owner, until: Date.now() + 10 * 60_000 };
  $('#gT').textContent = KINDS[v.kind].signIn(provider);
  $('#gKeyStep').reset();
  $('#gShare').textContent = KINDS[v.kind].share;
  for (const [id, show] of [['gKeyStep', 1], ['gKeyGo', 1], ['gWebStep', 0], ['gPasteGo', 0], ['gStep1', 0], ['gStep2', 0], ['gAdd', 0]]) $(`#${id}`).hidden = !show;
  $('#app').inert = true;
  $('#gSheet').hidden = false;
  $('#gKey').focus();
}
async function sendKey(e) {
  e.preventDefault();
  if (!flow) return;
  $('#gKeyGo').disabled = true;
  const r = await api('POST', `${KINDS[flow.v.kind].api}/${flow.provider}/start`, { owner: flow.owner, token: $('#gKey').value });
  $('#gKeyGo').disabled = false;
  $('#gKey').value = ''; // the key isn't kept on the page
  if (!flow) return;
  if (r.status !== 200) return toast(MSG[r.error] ?? 'That did not work. Try again.');
  flow.id = r.flowId;
  showPick(r);
}
function closeSignIn() {
  clearTimeout(pollTimer);
  const v = flow?.v;
  flow = null;
  if ($('#gSheet').hidden) return;
  $('#gSheet').hidden = true;
  $('#app').inert = false;
  v?.box.querySelector('[data-gstart]')?.focus();
}

/* ---------- the home's app keys (admins, Settings, Integrations): #gapp… for Google, #mapp… for Microsoft */
const APPS = {
  google: { el: 'gapp', fields: () => ({ clientId: $('#gappId').value.trim(), clientSecret: $('#gappSecret').value.trim() }) },
  google_web: { el: 'gwapp', fields: () => ({ clientId: $('#gwappId').value.trim(), clientSecret: $('#gwappSecret').value.trim() }) },
  microsoft: { el: 'mapp', fields: () => ({ clientId: $('#mappId').value.trim() }) },
};
const APP_NAME = { google: 'Google', google_web: 'Google web', microsoft: 'Microsoft' };
const APP_FOR = { google: 'their calendars', google_web: 'Google Tasks', microsoft: 'calendars, To Do lists and OneNote' };
const day = (t) => new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
async function drawApp(k) {
  const r = await api('GET', `/api/apps/${k}`);
  if (r.status !== 200) return;
  const { el } = APPS[k], label = PROVIDERS[k].label;
  $(`#${el}Txt`).innerHTML = r.saved ? `Saved<small>People can sign in with ${label}. Saved ${esc(day(r.updatedAt))}.</small>` : `Not set up<small>Lets people sign in with ${label} to link ${APP_FOR[k]}.</small>`;
  $(`#${el}Set`).textContent = r.saved ? 'Replace' : 'Set up';
  $(`#${el}Del`).hidden = !r.saved;
}
export function showAppKeys() { for (const k of Object.keys(APPS)) drawApp(k); }
function openApp(k) {
  const { el } = APPS[k];
  // On the hub's Tailscale address, the way back for Google Tasks is known exactly.
  if (k === 'google_web' && location.hostname.endsWith('.ts.net')) { $('#gwBack').textContent = `https://${location.host}/oauth/google`; $('#gwBackNote').hidden = true; }
  $(`#${el}Form`).reset();
  $('#app').inert = true;
  $(`#${el}Sheet`).hidden = false;
  $(`#${el}Id`).focus();
}
function closeApp() {
  for (const { el } of Object.values(APPS)) {
    if ($(`#${el}Sheet`).hidden) continue;
    $(`#${el}Sheet`).hidden = true;
    $('#app').inert = false;
    $(`#${el}Set`).focus();
  }
}
async function saveApp(k, e) {
  e.preventDefault();
  const r = await api('PUT', `/api/apps/${k}`, APPS[k].fields());
  if (r.status !== 200) return toast(MSG[r.error] ?? 'That did not save. Try again.');
  closeApp();
  await drawApp(k);
  for (const v of views.values()) load(v);
  toast(`${APP_NAME[k]} app key saved. People can sign in with ${PROVIDERS[k].label} now.`);
}
async function removeApp(k) {
  const r = await api('DELETE', `/api/apps/${k}`);
  if (r.status !== 200) return toast(MSG[r.error] ?? 'That did not work. Try again.');
  await drawApp(k);
  for (const v of views.values()) load(v);
  toast(`${APP_NAME[k]} app key removed. What was linked with it stops syncing until it’s set up again.`);
}

let started = false;
export function showLinks(next) {
  if (!started) {
    started = true;
    $('#linkForm').addEventListener('submit', save);
    $('#linkCancel').addEventListener('click', closeLinkSheet);
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { closeLinkSheet(); closeSignIn(); closeApp(); } });
    $('#gCancel').addEventListener('click', closeSignIn);
    $('#gStep2').addEventListener('submit', finishSignIn);
    $('#gKeyStep').addEventListener('submit', sendKey);
    $('#gWebStep').addEventListener('submit', sendPaste);
    for (const [k, { el }] of Object.entries(APPS)) {
      $(`#${el}Set`).addEventListener('click', () => openApp(k));
      $(`#${el}Cancel`).addEventListener('click', closeApp);
      $(`#${el}Form`).addEventListener('submit', (e) => saveApp(k, e));
      $(`#${el}Del`).addEventListener('click', () => removeApp(k));
    }
  }
  const old = views.get(next.box);
  if (!old) next.box.addEventListener('click', onClick);
  const v = { kind: 'calendars', list: [], ready: {}, ...next, owner: old && !next.fixed ? old.owner : next.owner };
  views.set(next.box, v);
  load(v);
}
