import { $, api, esc, toast, drawPager, MESSAGES } from './ui.js';

/* Notes: typed, or handwritten on a 4:3 page. Handwriting is sent as strokes, points from 0 to 1000,
   and drawn here in the theme's own colours, so a note looks right in light and dark. */

const MSG = {
  ...MESSAGES,
  bad_text: 'Type something first, up to 2,000 characters.',
  bad_strokes: 'Write something first. That page may also be too full to save.',
  too_many: 'That’s the most notes this can hold. Remove some first.',
  read_only: 'You can read this note, but not change it.',
  not_found: 'That note is gone. It may have been removed on another screen.',
  linked: 'This note comes from another app. Remove it there.',
  too_long_to_edit: 'This page can’t be edited here without losing some of it. Change it where it came from.',
  no_write_access: 'The other app refused the change. Unlink it and link it again in Settings.',
  signin_expired: 'The sign-in for this note expired. Link it again in Settings, Integrations.',
  microsoft_unreachable: 'OneNote didn’t answer, so nothing changed. Try again in a minute.',
  notion_unreachable: 'Notion didn’t answer, so nothing changed. Try again in a minute.',
  notion_not_shared: 'Notion no longer shares this page with irori. Share it again in Notion.',
  notion_refused: 'Notion refused the change. The page may have changed there; it refreshes within 5 minutes.',
  vault_locked: 'Saved keys are locked on the hub. An admin can fix it in Settings, Security.',
};
const WIDTH = { 1: 2.5, 2: 6 }; // at 800 px wide
const ERASER = 22;

let profile = { kind: 'household' };
let mode = 'ink', pen = { c: 'ink', w: 1, e: false }, strokes = [], drawing = null;
let open = null, mine = false, page = 0, saved = { notes: [], page: 0, size: 8, total: 0 };

// The theme's colours, read from the page, because a canvas can't read CSS variables itself.
function colours() {
  const out = {};
  for (const c of ['ink', 'lamp', 'alert']) {
    let el = document.querySelector(`.swatch.c-${c}`);
    if (!el) { el = document.createElement('i'); el.className = `swatch c-${c}`; el.setAttribute('aria-hidden', 'true'); document.body.append(el); }
    out[c] = getComputedStyle(el).color;
  }
  return out;
}

export function paint(canvas, list) {
  const r = canvas.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
  const w = Math.max(1, Math.round(r.width * dpr)), h = Math.max(1, Math.round(r.height * dpr));
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  const ctx = canvas.getContext('2d'), col = colours(), k = w / 800;
  ctx.clearRect(0, 0, w, h);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  for (const s of list) {
    ctx.globalCompositeOperation = s.e ? 'destination-out' : 'source-over';
    ctx.strokeStyle = s.e ? '#000' : col[s.c];
    ctx.fillStyle = ctx.strokeStyle;
    ctx.lineWidth = (s.e ? ERASER * s.w : WIDTH[s.w]) * k;
    const x = (i) => (s.p[i] / 1000) * w, y = (i) => (s.p[i + 1] / 1000) * h;
    if (s.p.length === 2) { ctx.beginPath(); ctx.arc(x(0), y(0), ctx.lineWidth / 2, 0, Math.PI * 2); ctx.fill(); continue; }
    ctx.beginPath();
    ctx.moveTo(x(0), y(0));
    // Smooth through the midpoints, so fast lines don't look jagged.
    for (let i = 2; i < s.p.length - 2; i += 2) ctx.quadraticCurveTo(x(i), y(i), (x(i) + x(i + 2)) / 2, (y(i) + y(i + 2)) / 2);
    ctx.lineTo(x(s.p.length - 2), y(s.p.length - 2));
    ctx.stroke();
  }
  ctx.globalCompositeOperation = 'source-over';
}

/* ---------- the page */
const padEl = () => $('#pad');
const redraw = () => paint(padEl(), strokes);
function point(e) {
  const r = padEl().getBoundingClientRect();
  const clamp = (v) => Math.max(0, Math.min(1000, Math.round(v * 1000)));
  return [clamp((e.clientX - r.left) / r.width), clamp((e.clientY - r.top) / r.height)];
}
function down(e) {
  if (mode !== 'ink' || !canWrite()) return;
  padEl().setPointerCapture(e.pointerId);
  drawing = pen.e ? { e: 1, w: pen.w, p: point(e) } : { c: pen.c, w: pen.w, p: point(e) };
  strokes.push(drawing);
  redraw();
}
function move(e) {
  if (!drawing) return;
  const [x, y] = point(e), n = drawing.p.length;
  if (Math.abs(x - drawing.p[n - 2]) + Math.abs(y - drawing.p[n - 1]) < 3) return; // keep notes small
  drawing.p.push(x, y);
  redraw();
}
function up() { drawing = null; }

const canWrite = () => !open || open.canWrite;
function setMode(m) {
  mode = m;
  $('#v-notes .notes').classList.toggle('typing', m === 'text');
  $('#noteTx').hidden = m !== 'text';
  $('#pad').hidden = m !== 'ink';
  for (const b of document.querySelectorAll('#tools [data-mode]')) b.setAttribute('aria-pressed', b.dataset.mode === m);
  if (m === 'ink') requestAnimationFrame(redraw); else $('#noteTx').focus();
}
// OneNote pages are made again from the text, so formatting goes; Notion pages keep their markdown.
function linkedState(n) {
  if (!n.canWrite) return `From ${n.by}. It can’t be edited here without losing some of it, so change it in ${n.by}.`;
  return n.by === 'Notion' ? 'From Notion. Saving changes the page there too. The first line is its title. Remove it in Notion.'
    : `From ${n.by}. Saving replaces the page there with this text, so pictures and formatting in it are lost. Remove it in ${n.by}.`;
}
function drawState() {
  const child = profile.role === 'child';
  $('#noteMine').hidden = !!open || profile.kind !== 'member' || child;
  $('#noteMine').setAttribute('aria-pressed', mine);
  $('#noteRemove').hidden = !open?.canRemove;
  $('#saveNote').hidden = !canWrite();
  $('#noteTx').readOnly = !canWrite();
  $('#noteState').textContent = !open ? (mine || child ? 'A new note only you will see.' : 'A new note for everyone at home, except guests.')
    : open.linked ? linkedState(open) : !open.canWrite ? 'You can read this note, but not change it.' : open.mine ? 'Only you see this note.' : 'Everyone at home sees this note, except guests.';
}
function startNew() {
  open = null;
  mine = false;
  strokes = [];
  $('#noteTx').value = '';
  drawState();
  redraw();
  drawThumbs();
}

async function save() {
  if (!canWrite()) return;
  const body = mode === 'text' ? { kind: 'text', text: $('#noteTx').value } : { kind: 'ink', strokes };
  const r = open ? await api('PATCH', `/api/notes/${open.id}`, body) : await api('POST', '/api/notes', { ...body, mine: mine || profile.role === 'child' });
  if (r.status !== 200 && r.status !== 201) return toast(MSG[r.error] ?? 'That did not save. Try again.');
  open = r.note;
  page = 0;
  drawState();
  toast('Note saved.');
  await Promise.all([loadSaved(), loadPinned()]);
}
async function remove() {
  if (!open) return;
  const r = await api('DELETE', `/api/notes/${open.id}`);
  if (r.status !== 200) return toast(MSG[r.error] ?? 'That did not work. Try again.');
  toast('Note removed.');
  startNew();
  await Promise.all([loadSaved(), loadPinned()]);
}

/* ---------- saved notes, eight to a page */
async function loadSaved() {
  if (profile.kind === 'guest') { saved = { notes: [], page: 0, size: 8, total: 0 }; return drawThumbs(); }
  const r = await api('GET', `/api/notes?page=${page}`);
  if (r.status === 200) saved = r;
  drawThumbs();
}
const when = (t) => new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
function drawThumbs() {
  $('#thumbs').innerHTML = saved.notes.map((n) => `<div class="nt"><button class="thumb" type="button" data-note="${n.id}" aria-current="${open?.id === n.id}" aria-label="${n.kind === 'text' ? 'Typed' : 'Handwritten'} note by ${esc(n.by)}">`
    + (n.kind === 'text' ? `<span class="tnote">${esc(n.text)}</span>` : '<canvas aria-hidden="true"></canvas>') + '</button>'
    + `<div class="ntf"><span><b>${esc(n.by)}</b>${esc(when(n.updatedAt))}${n.mine ? ' · only you' : ''}</span>`
    + (n.canPin ? `<button class="pill" type="button" data-pin="${n.id}" aria-pressed="${n.pinned}" aria-label="${n.pinned ? 'Unpin from Now' : 'Pin to Now'}">${n.pinned ? 'Pinned' : 'Pin'}</button>` : n.pinned ? '<span>Pinned</span>' : '')
    + '</div></div>').join('') || '<p class="empty">No notes yet.</p>';
  saved.notes.forEach((n) => { if (n.kind === 'ink') paint($(`#thumbs [data-note="${n.id}"] canvas`), n.strokes); });
  $('#notesPager').hidden = saved.total <= saved.size;
  if (!$('#notesPager').hidden) drawPager($('#notesPager'), saved, 'notes');
}
async function onThumbs(e) {
  const pin = e.target.closest('[data-pin]');
  if (pin) {
    const r = await api('PUT', `/api/notes/${pin.dataset.pin}/pin`, { pinned: pin.getAttribute('aria-pressed') !== 'true' });
    if (r.status !== 200) return toast(MSG[r.error] ?? 'That did not work. Try again.');
    toast(r.note.pinned ? (r.note.mine ? 'Pinned to your Now screen.' : 'Pinned to Now for everyone.') : 'Unpinned.');
    return Promise.all([loadSaved(), loadPinned()]);
  }
  const t = e.target.closest('[data-note]');
  if (!t) return;
  open = saved.notes.find((n) => n.id === Number(t.dataset.note));
  if (!open) return;
  if (open.kind === 'text') { $('#noteTx').value = open.text; strokes = []; setMode('text'); }
  else { strokes = open.strokes.map((s) => ({ ...s, p: [...s.p] })); setMode('ink'); }
  drawState();
  drawThumbs();
}

/* ---------- Pinned note on Now */
async function loadPinned() {
  if (profile.kind === 'guest') { $('#pinCard').hidden = true; return; }
  const r = await api('GET', '/api/notes/pinned');
  if (r.status !== 200) return;
  const n = r.note;
  $('#pinCard').hidden = false;
  $('#pinBox').innerHTML = !n ? '' : n.kind === 'text' ? `<span class="tnote">${esc(n.text)}</span>` : '<canvas aria-label="Pinned handwritten note"></canvas>';
  $('#pinBox').hidden = !n;
  if (n?.kind === 'ink') requestAnimationFrame(() => paint($('#pinBox canvas'), n.strokes));
  $('#pinT').textContent = n ? 'Pinned note' : 'No pinned note';
  $('#pinMeta').textContent = n ? `${n.by} · ${when(n.updatedAt)}` : 'Pin a note to show it here.';
  $('#pinGo').textContent = n ? 'Open notes' : 'Write one';
}

export function startNotes() {
  const pad = padEl();
  pad.addEventListener('pointerdown', down);
  pad.addEventListener('pointermove', move);
  pad.addEventListener('pointerup', up);
  pad.addEventListener('pointercancel', up);
  new ResizeObserver(() => { if (mode === 'ink') redraw(); }).observe($('#board'));
  // Handwriting takes the theme's colours, so it's drawn again when the theme changes.
  const recolour = () => { redraw(); drawThumbs(); loadPinned(); };
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', recolour);
  new MutationObserver(recolour).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  $('#tools').addEventListener('click', (e) => {
    const m = e.target.closest('[data-mode]')?.dataset.mode;
    if (m && m !== mode) { startNew(); return setMode(m); }
    const c = e.target.closest('[data-c]')?.dataset.c;
    if (c) { pen.c = c; pen.e = false; }
    const w = Number(e.target.closest('[data-w]')?.dataset.w);
    if (w) pen.w = w;
    if (e.target.closest('#eraser')) pen.e = !pen.e;
    if (e.target.closest('#undo') && canWrite()) { strokes.pop(); redraw(); }
    if (e.target.closest('#clearPad') && canWrite()) { strokes = []; redraw(); }
    for (const b of document.querySelectorAll('#pen [data-c]')) b.setAttribute('aria-pressed', !pen.e && b.dataset.c === pen.c);
    for (const b of document.querySelectorAll('#pen [data-w]')) b.setAttribute('aria-pressed', Number(b.dataset.w) === pen.w);
    $('#eraser').setAttribute('aria-pressed', pen.e);
  });
  $('#saveNote').addEventListener('click', save);
  $('#noteRemove').addEventListener('click', remove);
  $('#newNote').addEventListener('click', startNew);
  $('#noteMine').addEventListener('click', () => { mine = !mine; drawState(); });
  $('#thumbs').addEventListener('click', onThumbs);
  $('#notesPager').addEventListener('click', (e) => { const d = Number(e.target.closest('[data-pg]')?.dataset.pg); if (d) { page = saved.page + d; loadSaved(); } });
}

// Whoever uses the screen decides which notes it shows, so a profile change starts over.
export async function notesFor(next) {
  if (next.kind === profile.kind && next.id === profile.id && next.role === profile.role) return;
  profile = next;
  page = 0;
  startNew();
  await Promise.all([loadSaved(), loadPinned()]);
}
// Opening the screen reloads the saved notes, and sizes the page to the screen.
export function showNotes() {
  if (profile.kind === 'guest') return;
  loadSaved();
  requestAnimationFrame(redraw);
}
