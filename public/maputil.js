import { $, esc, drawPager } from './ui.js';
import { UL, SOURCES } from './utilities.js';
import { roomAt, routeTo, segDist } from './route.js';

/* Utilities on the Map: which layers this screen shows, the details of a tapped line or point, and the way
   to the nearest shut-off, walked room to room through the drawn doors. Layer choices stay on this screen
   only (localStorage); the hub stores nothing new. The 3D house and the flat plan draw what state() says. */

const LAYERS = 'irori.layers', FROM = 'irori.from', SIZE = 4;
const BACK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14.5 6l-6 6 6 6"/></svg>';
const ROUTE = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="6" cy="19" r="2"/><circle cx="18" cy="5" r="2"/><path d="M8 19h8a3 3 0 0 0 0-6H8a3 3 0 0 1 0-6h8"/></svg>';
let L = null, tab = 'rooms', sel = null, way = null, pages = { shut: 0, list: 0 }, redraw = () => {};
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
  const w = way && find(way), r = w && routeTo(L, fromRoom(), w);
  return { kinds: on, sel, way: r ? { pts: r.pts, name: w.name } : null };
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
  if (!has()) tab = 'rooms';
  const o = sel && find(sel);
  const tabs = has() ? `<div class="tabs" role="group" aria-label="Show"><button class="pill" type="button" data-mt="rooms" aria-pressed="${tab === 'rooms'}">Rooms</button><button class="pill" type="button" data-mt="utils" aria-pressed="${tab === 'utils'}">Utilities</button></div>` : '';
  const body = tab === 'utils' ? (o ? detailView(o) : listView()) : roomsHtml;
  $('#mapRooms').innerHTML = tabs + body;
  $('#mapRooms').hidden = !(tabs || body);
}

export function startMapUtils(onChange) {
  redraw = onChange;
  const box = $('#mapRooms');
  box.addEventListener('click', (e) => {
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
