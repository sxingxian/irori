// Reads an iCalendar (.ics) feed into the home's own days and times.
// Covers what Google, Outlook and iCloud publish: single and all-day events, time zones by IANA name,
// repeats (daily, weekly, monthly, yearly with the common BY rules), skipped dates and moved occurrences.

const MAX_EVENTS = 5000;
const MAX_STEPS = 20_000; // repeat steps per event, so a hostile feed can't spin the hub

/* ---------- lines and properties */
function properties(text) {
  const lines = text.replace(/\r\n?/g, '\n').replace(/\n[ \t]/g, '').split('\n');
  const out = [];
  for (const line of lines) {
    const colon = findColon(line);
    if (colon < 1) continue;
    const [name, ...rawParams] = splitParams(line.slice(0, colon));
    const params = {};
    for (const p of rawParams) { const eq = p.indexOf('='); if (eq > 0) params[p.slice(0, eq).toUpperCase()] = p.slice(eq + 1).replace(/^"|"$/g, ''); }
    out.push({ name: name.toUpperCase(), params, value: line.slice(colon + 1) });
  }
  return out;
}
// The first colon that isn't inside a quoted parameter value.
function findColon(line) { let q = false; for (let i = 0; i < line.length; i++) { if (line[i] === '"') q = !q; else if (line[i] === ':' && !q) return i; } return -1; }
function splitParams(s) { const out = []; let q = false, cur = ''; for (const ch of s) { if (ch === '"') q = !q; if (ch === ';' && !q) { out.push(cur); cur = ''; } else cur += ch; } out.push(cur); return out; }
const unescape = (v) => v.replace(/\\([\\;,nN])/g, (_, c) => (c === 'n' || c === 'N' ? ' ' : c)).replace(/\s+/g, ' ').trim();

function vevents(text) {
  const events = [];
  let cur = null, depth = 0;
  for (const p of properties(text)) {
    if (p.name === 'BEGIN') { if (p.value.toUpperCase() === 'VEVENT' && !cur) { cur = { exdates: [] }; depth = 0; } else if (cur) depth++; continue; }
    if (p.name === 'END') { if (cur && depth === 0 && p.value.toUpperCase() === 'VEVENT') { events.push(cur); cur = null; } else if (cur) depth--; continue; }
    if (!cur || depth > 0) continue; // skip alarms inside an event
    if (p.name === 'EXDATE') cur.exdates.push(...p.value.split(',').map((v) => ({ value: v, params: p.params })));
    else cur[p.name] = p;
    if (events.length >= MAX_EVENTS) break;
  }
  return events;
}

/* ---------- time: wall-clock fields, time zones and the home's own clock */
const fmtCache = new Map();
function partsIn(tz, ms) {
  let f = fmtCache.get(tz);
  if (!f) { f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }); fmtCache.set(tz, f); }
  const o = {};
  for (const { type, value } of f.formatToParts(new Date(ms))) o[type] = Number(value);
  return o;
}
const zoneOk = (tz) => { try { partsIn(tz, 0); return true; } catch { return false; } };
const offsetAt = (tz, ms) => { const p = partsIn(tz, ms); return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - ms; };
// Wall-clock fields in a zone to the instant they name (two passes settle daylight-saving edges).
function zonedToUtc(f, tz) {
  const guess = Date.UTC(f.y, f.m - 1, f.d, f.h, f.mi, f.s);
  const first = guess - offsetAt(tz, guess);
  return guess - offsetAt(tz, first);
}
const pad = (n) => String(n).padStart(2, '0');
const isoDay = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;

// A DTSTART-like value: { date: true, f } for all day, else { f, tz } where tz is 'UTC', a zone, or null (floating).
function parseWhen(value, params) {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/.exec(value.trim());
  if (!m) return null;
  const f = { y: +m[1], m: +m[2], d: +m[3], h: +(m[4] ?? 0), mi: +(m[5] ?? 0), s: +(m[6] ?? 0) };
  if (!m[4] || params?.VALUE === 'DATE') return { date: true, f };
  const tz = m[7] ? 'UTC' : params?.TZID && zoneOk(params.TZID) ? params.TZID : null;
  // shortcut: a zone Intl doesn't know (Outlook's Windows names) is read as the home's own clock.
  return { f, tz };
}

function toHome(w, homeTz) {
  if (w.date) return { day: isoDay(w.f.y, w.f.m, w.f.d), time: null, key: isoDay(w.f.y, w.f.m, w.f.d) };
  const ms = w.tz ? zonedToUtc(w.f, w.tz) : zonedToUtc(w.f, homeTz);
  const p = partsIn(homeTz, ms);
  return { day: isoDay(p.year, p.month, p.day), time: `${pad(p.hour)}:${pad(p.minute)}`, key: ms };
}

/* ---------- repeats */
const DAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
const fromUtcDate = (dt, f) => ({ ...f, y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate() });
const daysIn = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();

function parseRule(value) {
  const r = {};
  for (const part of value.split(';')) { const [k, v] = part.split('='); if (k && v) r[k.toUpperCase()] = v.toUpperCase(); }
  return {
    freq: r.FREQ, interval: Math.max(1, Math.min(1000, parseInt(r.INTERVAL ?? '1', 10) || 1)),
    count: r.COUNT ? Math.max(0, parseInt(r.COUNT, 10) || 0) : null, until: r.UNTIL ?? null,
    byday: r.BYDAY ? r.BYDAY.split(',').map((x) => /^([+-]?\d{1,2})?(SU|MO|TU|WE|TH|FR|SA)$/.exec(x)).filter(Boolean).map((x) => ({ n: x[1] ? +x[1] : 0, wd: DAYS.indexOf(x[2]) })) : [],
    bymonthday: r.BYMONTHDAY ? r.BYMONTHDAY.split(',').map(Number).filter((n) => n && Math.abs(n) <= 31) : [],
    bymonth: r.BYMONTH ? r.BYMONTH.split(',').map(Number).filter((n) => n >= 1 && n <= 12) : [],
  };
}

// The days in one month that a monthly or yearly rule picks.
function daysInMonth(y, m, rule, startDay) {
  const n = daysIn(y, m);
  if (rule.byday.length) {
    const out = [];
    for (const { n: nth, wd } of rule.byday) {
      const all = [];
      for (let d = 1; d <= n; d++) if (new Date(Date.UTC(y, m - 1, d)).getUTCDay() === wd) all.push(d);
      if (!nth) out.push(...all); else { const d = nth > 0 ? all[nth - 1] : all[all.length + nth]; if (d) out.push(d); }
    }
    return out.sort((a, b) => a - b);
  }
  if (rule.bymonthday.length) return rule.bymonthday.map((d) => (d > 0 ? d : n + d + 1)).filter((d) => d >= 1 && d <= n).sort((a, b) => a - b);
  return startDay <= n ? [startDay] : [];
}

// Every start of a repeating event, as wall-clock fields in its own zone, in order, until `lastDay`.
function* occurrences(start, rule, lastDay) {
  const f = start.f, base = new Date(Date.UTC(f.y, f.m - 1, f.d));
  let steps = 0;
  const past = (dt) => isoDay(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate()) > lastDay;
  if (rule.freq === 'DAILY') {
    for (let dt = base; !past(dt) && steps++ < MAX_STEPS; dt = new Date(dt.getTime() + rule.interval * 86_400_000)) yield fromUtcDate(dt, f);
  } else if (rule.freq === 'WEEKLY') {
    const wds = rule.byday.length ? rule.byday.map((b) => b.wd) : [base.getUTCDay()];
    const monday = new Date(base.getTime() - ((base.getUTCDay() + 6) % 7) * 86_400_000);
    for (let wk = monday; !past(wk) && steps++ < MAX_STEPS; wk = new Date(wk.getTime() + 7 * rule.interval * 86_400_000)) {
      for (const wd of [...wds].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7))) {
        const dt = new Date(wk.getTime() + ((wd + 6) % 7) * 86_400_000);
        if (dt >= base && !past(dt)) yield fromUtcDate(dt, f);
      }
    }
  } else if (rule.freq === 'MONTHLY' || rule.freq === 'YEARLY') {
    const yearly = rule.freq === 'YEARLY';
    for (let i = 0; steps++ < MAX_STEPS; i += rule.interval) {
      const y0 = yearly ? f.y + i : f.y + Math.floor((f.m - 1 + i) / 12);
      if (isoDay(y0, 1, 1) > lastDay) return;
      const months = yearly ? (rule.bymonth.length ? rule.bymonth : [f.m]) : [((f.m - 1 + i) % 12) + 1];
      for (const m of months) {
        for (const d of daysInMonth(y0, m, rule, f.d)) {
          const dt = new Date(Date.UTC(y0, m - 1, d));
          if (past(dt)) return;
          if (dt >= base) yield { ...f, y: y0, m, d };
        }
      }
    }
  } else {
    yield f; // a rule we don't read: show the first one only
  }
}

// Events between `from` and `to` (home days, inclusive), as { uid, day, time, name, place }.
export function readIcs(text, { from, to, homeTz }) {
  if (typeof text !== 'string' || !/BEGIN:VCALENDAR/i.test(text)) return { error: 'not_a_calendar' };
  const all = vevents(text);
  const moved = new Map(); // uid -> keys of occurrences replaced by their own VEVENT
  for (const e of all) {
    if (!e['RECURRENCE-ID'] || !e.UID) continue;
    const w = parseWhen(e['RECURRENCE-ID'].value, e['RECURRENCE-ID'].params);
    if (w) { const set = moved.get(e.UID.value) ?? new Set(); set.add(toHome(w, homeTz).key); moved.set(e.UID.value, set); }
  }
  const out = [];
  const lastSourceDay = addDay(to, 1); // the feed's own zone can be a day ahead of the home's
  for (const e of all) {
    if (out.length >= MAX_EVENTS) break;
    if (!e.DTSTART || (e.STATUS && e.STATUS.value.toUpperCase() === 'CANCELLED')) continue;
    const start = parseWhen(e.DTSTART.value, e.DTSTART.params);
    if (!start) continue;
    const name = unescape(e.SUMMARY?.value ?? '').slice(0, 80) || 'Busy';
    const place = unescape(e.LOCATION?.value ?? '').slice(0, 60);
    const uid = e.UID?.value ?? '';
    const push = (w) => { const h = toHome(w, homeTz); if (h.day >= from && h.day <= to) out.push({ uid, day: h.day, time: h.time, name, place }); return h; };
    if (!e.RRULE || e['RECURRENCE-ID']) { push(start); continue; }
    const rule = parseRule(e.RRULE.value);
    const until = rule.until ? parseWhen(rule.until, {}) : null;
    const untilKey = until ? (until.date || start.date ? isoDay(until.f.y, until.f.m, until.f.d) : zonedToUtc(until.f, until.tz ?? start.tz ?? homeTz)) : null;
    const skip = new Set([...(moved.get(uid) ?? [])]);
    for (const x of e.exdates) { const w = parseWhen(x.value, { ...x.params, TZID: x.params.TZID ?? start.tz }); if (w) skip.add(toHome(start.date ? { date: true, f: w.f } : w, homeTz).key); }
    let n = 0;
    for (const f of occurrences(start, rule, lastSourceDay)) {
      const w = { ...start, f };
      const h = toHome(w, homeTz);
      if (untilKey !== null && (start.date ? h.key > untilKey : (w.tz ? zonedToUtc(f, w.tz) : zonedToUtc(f, homeTz)) > untilKey)) break;
      if (rule.count !== null && n >= rule.count) break;
      n++;
      if (skip.has(h.key)) continue;
      if (h.day > to) break;
      if (h.day >= from) out.push({ uid, day: h.day, time: h.time, name, place });
      if (out.length >= MAX_EVENTS) break;
    }
  }
  return { events: out };
}

function addDay(day, n) { const d = new Date(`${day}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
