import { $, api, esc, drawPager, toast, photoData, MESSAGES } from './ui.js';
import { UL, SOURCES } from './utilities.js';
import { roomAt, routeTo, segDist } from './route.js';

/* Utilities on the Map: which layers this screen shows, the details of a tapped line or point, and the way
   to the nearest shut-off, walked room to room through the drawn doors. Layer choices stay on this screen
   only (localStorage); the hub stores nothing new. The 3D house and the flat plan draw what state() says. */

const LAYERS = 'irori.layers', FROM = 'irori.from', SIZE = 4;
const BACK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14.5 6l-6 6 6 6"/></svg>';
const ROUTE = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="6" cy="19" r="2"/><circle cx="18" cy="5" r="2"/><path d="M8 19h8a3 3 0 0 0 0-6H8a3 3 0 0 1 0-6h8"/></svg>';
let L = null, tab = 'rooms', sel = null, way = null, pages = { shut: 0, list: 0 }, redraw = () => {};
let item = null, canChange = false, placing = null; // the upkeep item shown, and its pin being placed
let on = new Set();
try { on = new Set(JSON.parse(localStorage.getItem(LAYERS) || '[]').filter((k) => Object.hasOwn(UL, k))); } catch {}
const keep = () => { try { localStorage.setItem(LAYERS, JSON.stringify([...on])); } catch {} };
const fromRoom = () => { try { return localStorage.getItem(FROM) || ''; } catch { return ''; } };

/* ---------- geometry */

const dist = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);
const pts = (u) => u.pts.map(([x, z]) => ({ x, z }));
const runLen = (u) => pts(u).reduce((t, q, i, a) => (i ? t + dist(q, a[i - 1]) : 0), 0);

// The nearest shut-off of the same kind: to the point itself, or to anywhere along the line.
function nearestShut(o) {
  const near = (p) => (o.pts ? Math.min(...pts(o).slice(1).map((q, i) => segDist(p, pts(o)[i], q))) : dist(p, o));
  return L.points.filter((p) => p.L === o.L && p.shut && p !== o).sort((a, b) => near(a) - near(b))[0] ?? null;
}

/* ---------- picking: a tap on the flat plan, in metres */

export function hitAt(p) {
  if (!L) return null;
  const pt = L.points.find((q) => on.has(q.L) && dist(q, p) < 0.3);
  if (pt) return pt.id;
  let best = null;
  for (const u of L.runs) if (on.has(u.L)) {
    const q = pts(u);
    for (let i = 1; i < q.length; i++) { const d = segDist(p, q[i - 1], q[i]); if (d < 0.25 && (!best || d < best.d)) best = { id: u.id, d }; }
  }
  return best?.id ?? null;
}

/* ---------- state for whoever draws */

const find = (id) => L?.runs.find((u) => u.id === id) ?? L?.points.find((p) => p.id === id) ?? null;
export function state() {
  if (tab === 'item' && item) {
    const at = placing?.x !== undefined ? placing : item.spot, r = !placing && at && routeTo(L, fromRoom(), { ...at, name: item.name, where: item.where });
    return { kinds: on, sel: null, way: r ? { pts: r.pts, name: item.name } : null, pin: at ? { x: at.x, z: at.z, name: r ? null : item.name } : null };
  }
  const w = way && find(way), r = w && routeTo(L, fromRoom(), w);
  return { kinds: on, sel, way: r ? { pts: r.pts, name: w.name } : null, pin: null };
}
// A tap on the map: places the pin while placing, else opens the utility line under it.
export function tap({ id, at }) {
  if (tab === 'item' && placing) {
    if (!roomAt(L, at)) return toast('Tap inside a room.');
    placing = { ...placing, x: Math.round(at.x * 100) / 100, z: Math.round(at.z * 100) / 100 };
    return redraw();
  }
  if (id) pick(id);
}

/* ---------- an upkeep item on the Map: its spot, its photo, and the way there */

const MSG = { ...MESSAGES, too_many: 'Two receipts is the most an item keeps. Remove one first.', no_storage: 'This hub has no folder for receipts. Check its install.', vault_locked: 'The hub’s key is missing, so receipts can’t be opened. See Settings, Security.', outside: 'Tap inside a room.', bad_text: 'Say where in up to 80 characters.', bad_photo: 'That photo couldn’t be used. Try a JPEG.', not_allowed: 'Only admins and adults can change Upkeep.', not_found: 'That item is gone. It may have been removed on another screen.' };
export async function showItem(id) {
  const r = await api('GET', `/api/upkeep/${Number(id)}`);
  if (r.status !== 200) return toast(MSG[r.error] ?? 'That didn’t open. Try again.');
  item = r.item; canChange = r.canChange; placing = null; sel = null; way = null; tab = 'item';
  if (location.hash === '#map') redraw(); else location.hash = '#map';
}
async function refreshItem() {
  if (!item) return;
  const r = await api('GET', `/api/upkeep/${item.id}`);
  if (r.status === 200) { item = r.item; canChange = r.canChange; } else { item = null; tab = 'rooms'; }
  redraw();
}
const leftText = (n) => (n < 0 ? `${-n} day${n === -1 ? '' : 's'} late` : n === 0 ? 'Due today' : `${n} day${n === 1 ? '' : 's'} left`);
const KIND = { filter: 'Filter', service: 'Service', battery: 'Battery', warranty: 'Warranty' };
const PIN = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 21s7-6.2 7-12a7 7 0 0 0-14 0c0 5.8 7 12 7 12z"/><circle cx="12" cy="9" r="2.5"/></svg>';
const CAMERA = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/></svg>';
const BIN = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13"/></svg>';

function itemView() {
  const x = item, has = !!x.spot, rooms = [...L.rooms].sort((a, b) => a.name.localeCompare(b.name));
  const head = `<div class="uhd"><a class="pill ib" href="#upkeep" aria-label="Back to Upkeep" title="Back to Upkeep">${BACK}</a><h2>${esc(x.name)}</h2></div>`
    + `<p class="meta">${[KIND[x.kind], x.roomName && esc(x.roomName)].filter(Boolean).join(' · ')} · <span class="${x.left <= 7 ? 'late' : ''}">${leftText(x.left)}</span></p>`
    + (x.photo ? `<img class="itemimg" src="/api/upkeep/${x.id}/photo?v=${Number(x.photo)}" alt="Photo of ${esc(x.name)}">` : '');
  if (placing) {
    const at = placing.x !== undefined ? roomAt(L, placing) : null;
    return head + `<h3>Where is it?</h3><p class="meta">${at ? `In the ${esc(at.name)}. Tap again to move the pin.` : 'Tap the map where it is.'}</p>`
      + `<label class="lbl" for="upWhere">Where exactly (helps people find it)</label><input class="f" id="upWhere" maxlength="80" autocomplete="off" placeholder="Under the sink, behind the panel" value="${esc(placing.where)}">`
      + `<div class="acts tight lyall"><button class="pill solid" type="button" data-spot="save"${at ? '' : ' disabled'}>Save spot</button><button class="pill" type="button" data-spot="cancel">Cancel</button></div>`;
  }
  const acts = canChange ? `<div class="acts tight lyall"><button class="pill${has ? '' : ' solid'}" type="button" data-spot="place">${PIN}${has ? 'Move pin' : 'Place on map'}</button>`
    + `<button class="pill" type="button" data-photo="add">${CAMERA}${x.photo ? 'Replace photo' : 'Add photo'}</button>`
    + (x.photo ? `<button class="pill ib" type="button" data-photo="remove" aria-label="Remove photo" title="Remove photo">${BIN}</button>` : '') + '</div>' : '';
  const r = has && routeTo(L, fromRoom(), { ...x.spot, name: x.name, where: x.where });
  return head + (has ? `<div class="r"><div class="txt">Where<small>${esc(x.where || `In the ${x.roomName ?? 'house'}`)}</small></div></div>` : `<div class="r"><div class="txt">No spot yet<small>${canChange ? 'Place it on the map so everyone can find it.' : 'An admin or an adult can place it on the map.'}</small></div></div>`)
    + acts + contactView(x) + receiptsView(x)
    + (has ? `<h3>How to get there</h3><label class="lbl" for="uFrom">Where are you?</label><select class="f" id="uFrom"><option value="">Pick a room</option>${rooms.map((o) => `<option value="${o.id}"${o.id === fromRoom() ? ' selected' : ''}>${esc(o.name)}</option>`).join('')}</select>`
      + (r ? `<ol class="dirs">${r.steps.map((t) => `<li>${esc(t)}</li>`).join('')}</ol><p class="meta num">${r.ok ? `About ${Math.max(1, Math.round(r.m))} m, ${Math.max(5, Math.ceil(r.m / 1.2 / 5) * 5)} seconds’ walk.` : 'No doorway on the map joins these rooms yet, so the line is drawn straight.'}</p>` : '') : '');
}

// Phone and link: a code to scan on big screens, Call and Open link everywhere. The hub draws the codes.
const telUri = (t) => `tel:${t.replace(/[^\d+]/g, '')}`;
function contactView(x) {
  const code = (what, label) => `<button class="qrimg" type="button" data-qrbig="${what}" aria-label="${label}"><img src="/api/upkeep/${x.id}/qr/${what}?v=${encodeURIComponent(what === 'tel' ? x.tel : x.link)}" alt=""></button>`;
  const rows = [
    x.tel && `<div class="qr">${code('tel', `Show a larger code to call ${esc(x.who || x.tel)}`)}<div class="txt">Call ${esc(x.who || 'this number')}<small class="num">${esc(x.tel)}</small></div><a class="pill" href="${esc(telUri(x.tel))}">Call</a></div>`,
    x.link && `<div class="qr">${code('link', `Show a larger code for the link to ${esc(x.host)}`)}<div class="txt">Opens ${esc(x.host)}<small>${esc(x.link)}</small></div><a class="pill" href="${esc(x.link)}" target="_blank" rel="noopener noreferrer">Open link</a></div>`,
  ].filter(Boolean);
  if (!rows.length) return canChange ? '<h3>Phone and link</h3><p class="meta">Add a contractor’s number or a manual or warranty link when you edit it in Upkeep. A code appears here for phones to scan.</p>' : '';
  return `<h3>Phone and link</h3><p class="meta qrhint">Scan a code with your phone’s camera. Tap it to make it bigger.</p>${rows.join('')}`;
}
function bigCode(what) {
  const x = item;
  $('#qrBigImg').classList.remove('photo'); $('#qrNote').hidden = false; $('#qrRemove').hidden = true;
  $('#qrT').textContent = what === 'tel' ? `Call ${x.who || x.tel}` : `Open ${x.host}`;
  $('#qrBigImg').src = `/api/upkeep/${x.id}/qr/${what}?v=${encodeURIComponent(what === 'tel' ? x.tel : x.link)}`;
  $('#qrBigImg').alt = what === 'tel' ? `QR code to call ${x.tel}` : `QR code for ${x.link}`;
  $('#app').inert = true;
  $('#qrSheet').hidden = false;
  $('#qrClose').focus();
}
function closeCode() { if ($('#qrSheet').hidden) return; $('#qrSheet').hidden = true; $('#app').inert = false; $('#qrBigImg').removeAttribute('src'); viewing = null; }

// Receipts: admins and adults only (the hub sends none to anyone else). Two per item; photos only.
let viewing = null;
const addedFmt = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: '2-digit' });
function receiptsView(x) {
  if (!x.receipts) return '';
  const full = x.receipts.length >= 2;
  return `<h3>Receipts</h3>${x.receipts.length ? x.receipts.map((r, n) => `<div class="qr"><button class="qrimg rthumb" type="button" data-rview="${r.id}" aria-label="View receipt ${n + 1}"><img src="/api/upkeep/${x.id}/receipts/${r.id}" alt=""></button><div class="txt">Receipt ${n + 1}<small class="num">Added ${addedFmt.format(r.added)}</small></div><button class="pill" type="button" data-rview="${r.id}">View</button></div>`).join('')
    : '<p class="meta">No receipts yet. Add a photo of the receipt for warranty claims.</p>'}`
    + (full ? '' : `<div class="acts tight lyall"><button class="pill" type="button" data-radd="cam">${CAMERA}Take photo</button><button class="pill" type="button" data-radd="file">Choose photo</button></div>`)
    + `<p class="meta">${full ? 'Two receipts is the most an item keeps. Remove one to add another.' : 'JPG, PNG or WebP, up to 2 per item. Big photos are shrunk to fit 5 MB. Only admins and adults see them.'}</p>`;
}
function viewReceipt(rid) {
  const n = item.receipts.findIndex((r) => r.id === rid);
  if (n < 0) return;
  viewing = rid;
  $('#qrT').textContent = `Receipt ${n + 1}: ${item.name}`;
  $('#qrBigImg').src = `/api/upkeep/${item.id}/receipts/${rid}`;
  $('#qrBigImg').alt = `Receipt ${n + 1} for ${item.name}`;
  $('#qrBigImg').classList.add('photo');
  $('#qrNote').hidden = true;
  $('#qrRemove').hidden = false;
  $('#app').inert = true;
  $('#qrSheet').hidden = false;
  $('#qrClose').focus();
}
async function removeReceipt() {
  if (!viewing || !item) return;
  const r = await api('DELETE', `/api/upkeep/${item.id}/receipts/${viewing}`);
  if (r.status !== 200) return toast(MSG[r.error] ?? 'That didn’t work. Try again.');
  item = r.item; closeCode(); toast('Receipt removed.');
  redraw();
}
async function addReceipt(file) {
  if (!file || !item) return;
  if (file.type && !/^image\/(jpeg|png|webp)$/.test(file.type)) return toast('Use a JPG, PNG or WebP photo.');
  const data = await photoData(file, 2000, 5 * 1024 * 1024);
  if (!data) return;
  const r = await api('POST', `/api/upkeep/${item.id}/receipts`, { data });
  if (r.status !== 201) return toast(MSG[r.error] ?? 'That receipt didn’t save. Try again.');
  item = r.item; toast('Receipt added.');
  redraw();
}

async function itemAction(t) {
  const d = t.dataset;
  if (d.spot === 'place') { placing = { where: item.where, ...(item.spot ?? {}) }; return redraw(); }
  if (d.spot === 'cancel') { placing = null; return redraw(); }
  if (d.spot === 'save') {
    t.disabled = true;
    const r = await api('PUT', `/api/upkeep/${item.id}/spot`, { spot: { x: placing.x, z: placing.z }, where: $('#upWhere').value });
    if (r.status !== 200) { t.disabled = false; return toast(MSG[r.error] ?? 'That didn’t save. Try again.'); }
    item = r.item; placing = null; toast('Spot saved.');
    return redraw();
  }
  if (d.photo === 'add') return $('#upPhotoFile').click();
  if (d.photo === 'remove') {
    const r = await api('DELETE', `/api/upkeep/${item.id}/photo`);
    if (r.status !== 200) return toast(MSG[r.error] ?? 'That didn’t work. Try again.');
    item = r.item; toast('Photo removed.');
    return redraw();
  }
}
async function addPhoto(file) {
  if (!file || !item) return;
  const data = await photoData(file, 1600);
  if (!data) return;
  const r = await api('PUT', `/api/upkeep/${item.id}/photo`, { data });
  if (r.status !== 200) return toast(MSG[r.error] ?? 'That photo didn’t save. Try again.');
  item = r.item; toast('Photo added.');
  redraw();
}
export function pick(id) {
  const o = find(id);
  if (!o) return;
  on.add(o.L); keep();
  if (sel !== id) way = null;
  sel = id; tab = 'utils';
  redraw();
}

/* ---------- the side panel */

const has = () => L && (L.runs.length || L.points.length);
const swatch = (k) => `<i class="lyk k-${k}" aria-hidden="true"></i>`;
const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;
function paged(key, list, row, what) {
  const size = SIZE, total = list.length, page = Math.min(pages[key], Math.max(0, Math.ceil(total / size) - 1));
  pages[key] = page;
  const nav = document.createElement('nav');
  drawPager(nav, { page, size, total }, what);
  return list.slice(page * size, page * size + size).map(row).join('') + (total > size ? `<nav class="pager" data-pager="${key}" aria-label="${what} pages">${nav.innerHTML}</nav>` : '');
}
const shutRow = (p) => `<div class="r">${swatch(p.L)}<div class="txt">${esc(p.name)}<small>${esc(roomAt(L, p)?.name ?? 'Outside the drawn rooms')}</small></div>`
  + `<button class="pill ib" type="button" data-ugo="${p.id}" aria-label="Show the way to ${esc(p.name)}" title="Show the way">${ROUTE}</button></div>`;

function listView() {
  const kinds = Object.keys(UL).filter((k) => L.runs.some((u) => u.L === k) || L.points.some((p) => p.L === k));
  const shown = [...L.runs.filter((u) => on.has(u.L)), ...L.points.filter((p) => on.has(p.L) && !p.shut)];
  return `<h2>Utilities</h2>${kinds.map((k) => {
    const n = L.runs.filter((u) => u.L === k).length, s = L.points.filter((p) => p.L === k && p.shut).length;
    return `<div class="r">${swatch(k)}<div class="txt">${UL[k].n}<small>${[n && count(n, 'line', 'lines'), s && count(s, 'shut-off', 'shut-offs')].filter(Boolean).join(' · ')}</small></div>`
      + `<button class="switch" type="button" role="switch" aria-checked="${on.has(k)}" aria-label="Show ${UL[k].n.toLowerCase()}" data-ly="${k}"></button></div>`;
  }).join('')}${kinds.length > 1 ? `<div class="acts tight lyall"><button class="pill" type="button" data-lyall="1">Show all</button><button class="pill" type="button" data-lyall="0">Hide all</button></div>` : ''}`
  + (L.points.some((p) => p.shut) ? `<h3>Shut-offs</h3>${paged('shut', L.points.filter((p) => p.shut), shutRow, 'shut-off')}` : '')
  + (shown.length ? `<h3>On the map</h3>${paged('list', shown, (o) => `<button class="r pick" type="button" data-usel="${o.id}">${swatch(o.L)}<span class="txt">${esc(o.name)}<small>${o.pts ? SOURCES[o.src] : 'Point'}</small></span></button>`, 'line')}` : '')
  + `<p class="meta">Tap a line on the map for what it is and where to shut it off. Faint lines are estimates.</p>`;
}

function detailView(o) {
  const sh = o.shut ? null : nearestShut(o), w = way && find(way);
  const r = w && routeTo(L, fromRoom(), w);
  const rows = o.pts
    ? `<div class="r"><div class="txt">What it is<small>${esc(o.spec || 'Not recorded yet')}</small></div></div>${o.feeds ? `<div class="r"><div class="txt">Feeds<small>${esc(o.feeds)}</small></div></div>` : ''}`
      + `<div class="r"><div class="txt">Length on the map<small class="num">About ${runLen(o).toFixed(1)} m</small></div></div>`
    : `<div class="r"><div class="txt">Where<small>${esc(o.where || roomAt(L, o)?.name || 'Not recorded yet')}</small></div><button class="pill ib" type="button" data-ugo="${o.id}" aria-label="Show the way to ${esc(o.name)}" title="Show the way">${ROUTE}</button></div>`;
  const rooms = [...L.rooms].sort((a, b) => a.name.localeCompare(b.name));
  return `<div class="uhd"><button class="pill ib" type="button" data-uback aria-label="All utilities" title="All utilities">${BACK}</button><h2>${esc(o.name)}</h2></div>`
    + `<p class="meta">${swatch(o.L)}${UL[o.L].n}${o.pts ? ` · ${SOURCES[o.src]}` : o.shut ? ' · Shut-off' : ''}</p>${rows}`
    + (sh ? `<h3>To shut it off</h3>${shutRow(sh)}` : o.pts && !o.shut ? '<p class="meta">No shut-off for this kind is on the map yet.</p>' : '')
    + (w ? `<h3>The way to ${esc(w.name)}</h3><label class="lbl" for="uFrom">Where are you?</label><select class="f" id="uFrom"><option value="">Pick a room</option>${rooms.map((x) => `<option value="${x.id}"${x.id === fromRoom() ? ' selected' : ''}>${esc(x.name)}</option>`).join('')}</select>`
      + (r ? `<ol class="dirs">${r.steps.map((s) => `<li>${esc(s)}</li>`).join('')}</ol><p class="meta num">${r.ok ? `About ${Math.max(1, Math.round(r.m))} m.` : 'No doorway on the map joins these rooms yet, so the line is drawn straight.'}</p>` : '') : '')
    + (o.pts && o.L !== 'air' ? `<p class="meta">Before you drill or nail near this line, check the wall with a detector. The map is only as exact as ${o.src === 'checked' ? 'the check on site' : 'the drawing it came from'}.</p>` : '');
}

// Fills the Map's side panel: rooms, and utilities when any are drawn.
export function panel(layout, roomsHtml) {
  L = layout;
  if (sel && !find(sel)) sel = null;
  if (way && !find(way)) way = null;
  if (tab === 'item' && item) { $('#mapRooms').innerHTML = itemView(); $('#mapRooms').hidden = false; return; }
  if (tab === 'item' || !has()) tab = 'rooms';
  const o = sel && find(sel);
  const tabs = has() ? `<div class="tabs" role="group" aria-label="Show"><button class="pill" type="button" data-mt="rooms" aria-pressed="${tab === 'rooms'}">Rooms</button><button class="pill" type="button" data-mt="utils" aria-pressed="${tab === 'utils'}">Utilities</button></div>` : '';
  const body = tab === 'utils' ? (o ? detailView(o) : listView()) : roomsHtml;
  $('#mapRooms').innerHTML = tabs + body;
  $('#mapRooms').hidden = !(tabs || body);
}

export function startMapUtils(onChange, live) {
  redraw = onChange;
  const box = $('#mapRooms');
  live.addEventListener('upkeep', () => { if (tab === 'item' && !placing && !document.hidden) refreshItem(); });
  const file = Object.assign(document.createElement('input'), { type: 'file', accept: 'image/*', id: 'upPhotoFile', hidden: true });
  file.addEventListener('change', () => { const f = file.files[0]; file.value = ''; addPhoto(f); });
  document.body.append(file);
  for (const [id, accept, capture] of [['upReceiptCam', 'image/*', 'environment'], ['upReceiptFile', 'image/jpeg,image/png,image/webp', null]]) {
    const input = Object.assign(document.createElement('input'), { type: 'file', accept, id, hidden: true });
    if (capture) input.setAttribute('capture', capture);
    input.addEventListener('change', () => { const f = input.files[0]; input.value = ''; addReceipt(f); });
    document.body.append(input);
  }
  $('#qrRemove').addEventListener('click', removeReceipt);
  $('#qrClose').addEventListener('click', closeCode);
  $('#qrSheet').addEventListener('click', (e) => { if (e.target.id === 'qrSheet') closeCode(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeCode(); });
  addEventListener('hashchange', () => { if (location.hash !== '#map' && tab === 'item') { tab = 'rooms'; item = null; placing = null; } });
  box.addEventListener('input', (e) => { if (e.target.id === 'upWhere' && placing) placing.where = e.target.value; });
  box.addEventListener('click', (e) => {
    const it = e.target.closest('[data-spot],[data-photo]');
    if (it) return itemAction(it);
    const big = e.target.closest('[data-qrbig]');
    if (big) return bigCode(big.dataset.qrbig);
    const rv = e.target.closest('[data-rview]');
    if (rv) return viewReceipt(rv.dataset.rview);
    const ra = e.target.closest('[data-radd]');
    if (ra) return $(ra.dataset.radd === 'cam' ? '#upReceiptCam' : '#upReceiptFile').click();
    const t = e.target.closest('[data-mt],[data-ly],[data-lyall],[data-uback],[data-usel],[data-ugo],[data-pg]');
    if (!t) return;
    const d = t.dataset;
    if (d.mt) { tab = d.mt; if (tab === 'rooms') { sel = null; way = null; } }
    if (d.ly) { if (on.has(d.ly)) on.delete(d.ly); else on.add(d.ly); keep(); }
    if (d.lyall) { on = d.lyall === '1' ? new Set(Object.keys(UL)) : new Set(); keep(); }
    if ('uback' in d) { sel = null; way = null; }
    if (d.usel) return pick(d.usel);
    if (d.ugo) { const p = find(d.ugo); if (!p) return; on.add(p.L); keep(); if (!sel) sel = p.id; way = p.id; }
    if (d.pg) { const k = t.closest('[data-pager]').dataset.pager; pages[k] += Number(d.pg); }
    if (sel && !on.has(find(sel)?.L)) { sel = null; way = null; } // its layer was just hidden
    redraw();
    if (d.ugo && !fromRoom()) $('#uFrom')?.focus();
  });
  box.addEventListener('change', (e) => {
    if (e.target.id !== 'uFrom') return;
    try { localStorage.setItem(FROM, e.target.value); } catch {}
    redraw();
  });
}
