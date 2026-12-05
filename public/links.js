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
};
const ERR = { link_unreachable: 'Couldn’t reach it on the last try', link_too_large: 'Too large to read', not_a_calendar: 'Not an ICS calendar any more', link_refused: 'Link refused', vault_locked: 'Saved keys are locked' };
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
let view = null, list = [];

async function load() {
  const r = await api('GET', `/api/links?owner=${encodeURIComponent(view.owner)}`);
  if (r.status !== 200) { list = []; draw(); return view.onRefused?.(r); }
  list = r.links;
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
    + `<div class="rows lrows">${list.map((l) => `<div class="r"><div class="txt">${esc(l.name)}<small${l.error ? ' class="bad"' : ''}>${l.error ? `${ERR[l.error] ?? 'Sync failed'} · ` : ''}${ago(l.syncedAt)} · ${l.count} event${l.count === 1 ? '' : 's'}</small></div>`
      + `<div class="acts tight"><button class="pill ib" type="button" data-lsync="${l.id}" aria-label="Sync ${esc(l.name)} now" title="Sync now">${ICON.sync}</button>`
      + `<button class="pill ib" type="button" data-lrm="${l.id}" aria-label="Remove ${esc(l.name)}" title="Remove">${ICON.remove}</button></div></div>`).join('')
      || '<p class="empty">No linked calendars. The calendar on the hub works without any.</p>'}</div>`
    + '<div class="acts"><button class="pill" type="button" data-ladd>Add an ICS link</button></div>';
}

async function onClick(e) {
  const scope = e.target.closest('[data-lscope]')?.dataset.lscope;
  if (scope) { view.owner = scope === 'home' ? 'home' : Number(scope); return load(); }
  if (e.target.closest('[data-ladd]')) return openSheet();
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

let started = false;
export function showLinks(next) {
  if (!started) {
    started = true;
    $('#linkForm').addEventListener('submit', save);
    $('#linkCancel').addEventListener('click', closeLinkSheet);
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeLinkSheet(); });
  }
  if (view?.box !== next.box) next.box.addEventListener('click', onClick);
  if (view && view.box !== next.box) view.box.removeEventListener('click', onClick);
  view = { ...next, owner: view?.box === next.box && !next.fixed ? view.owner : next.owner };
  load();
}
