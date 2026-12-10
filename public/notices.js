import { $, api, esc, drawPager } from './ui.js';

/* Notices: the bell on the rail, its unread count, and the list. The hub decides what the person using
   the screen may see; the live stream only says that something changed, and the screen asks again. */

const whenFmt = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
let profile = { kind: 'household' }, page = 0, live = null;

function drawBell(unread) {
  $('#bell').hidden = profile.kind === 'guest';
  $('#bellNum').textContent = unread > 99 ? '99+' : String(unread);
  $('#bellNum').hidden = !unread;
  $('#bell').setAttribute('aria-label', unread ? `Notifications, ${unread} unread` : 'Notifications');
}

async function refresh() {
  if (profile.kind === 'guest') return drawBell(0);
  const r = await api('GET', `/api/notices?page=${$('#inbox').hidden ? 0 : page}`);
  if (r.status !== 200) return;
  drawBell(r.unread);
  if (!$('#inbox').hidden) drawList(r);
}

// Shown means read: the ones on the page just drawn are marked, and the count follows.
async function drawList(r) {
  page = r.page;
  $('#inList').innerHTML = r.notices.map((n) => `<div class="r${n.read ? '' : ' unread'}"><span class="tag num">${esc(whenFmt.format(n.at))}</span>`
    + `<div class="txt">${n.level === 'alert' ? '<span class="bad">Alert</span> · ' : ''}${esc(n.title)}${n.count > 1 ? ` <span class="mute">×${n.count}</span>` : ''}<small>${esc(n.body)}</small></div></div>`).join('')
    || '<p class="empty">Nothing yet. Anything that needs someone at home shows here.</p>';
  drawPager($('#inPager'), r, 'notifications');
  const ids = r.notices.filter((n) => !n.read).map((n) => n.id);
  if (ids.length) { const m = await api('POST', '/api/notices/read', { ids }); if (m.status === 200) drawBell(m.unread); }
}

async function open() {
  page = 0;
  $('#inbox').hidden = false;
  $('#app').inert = true;
  await refresh();
  $('#inbox .sheet').focus();
}
function close() {
  if ($('#inbox').hidden) return;
  $('#inbox').hidden = true;
  $('#app').inert = false;
  $('#bell').focus();
}

export function startNotices() {
  $('#bell').addEventListener('click', open);
  $('#inClose').addEventListener('click', close);
  $('#inbox').addEventListener('click', (e) => { if (e.target.id === 'inbox') close(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
  $('#inPager').addEventListener('click', async (e) => {
    const step = Number(e.target.closest('[data-pg]')?.dataset.pg);
    if (!step) return;
    page = Math.max(0, page + step);
    await refresh();
  });
  // The browser reconnects by itself if the hub restarts.
  live = new EventSource('/api/notices/live');
  live.onmessage = () => { refresh(); health(); };
  health();
  return live;
}

// The health chip: shown once Home Assistant is linked, "All OK" or how many things need someone.
async function health() {
  const r = await api('GET', '/api/health');
  const chip = $('#hchip');
  if (r.status !== 200 || r.ha === 'off') { chip.hidden = true; return; }
  const n = Math.max(0, Math.floor(Number(r.issues) || 0));
  chip.hidden = false;
  chip.classList.toggle('bad', n > 0);
  $('#hchipT').innerHTML = n ? `${n}<span class="w"> need${n === 1 ? 's' : ''} you</span>` : 'All OK'; // n is a number
  chip.setAttribute('aria-label', n ? `Health: ${n} thing${n === 1 ? ' needs' : 's need'} you` : 'Health: everything is OK');
  chip.title = r.ha === 'down' ? 'Home Assistant isn’t connected' : n ? 'Open Health' : 'Home Assistant is connected';
}

export function noticesFor(next) {
  profile = next;
  if ($('#inbox').hidden) refresh(); else close();
}
