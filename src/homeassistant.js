// The hub's one live link to Home Assistant. An admin gives the address and a long-lived access token
// (made in Home Assistant under the user's Security tab); the token is sealed in the vault and never
// goes to a screen. The hub holds a single WebSocket, keeps every entity's state in memory, and
// reconnects by itself. Screens only ever talk to the hub.
import { getSetting, setSetting } from './db.js';
import { notify, touch } from './notify.js';

const TOKEN = 'ha_token';
const PING_MS = 30_000;
const PONG_MS = 10_000;
const DOWN_TELL_MS = 5 * 60_000; // admins hear about a link that has been down this long
const MAX_ENTITIES = 5000;
const GRACE_MS = 60_000;
const REGISTRY_EVENTS = ['area_registry_updated', 'device_registry_updated', 'entity_registry_updated'];

// An origin only: scheme, host, optional port. No user name, password, path or query.
export function cleanUrl(raw) {
  let u;
  try { u = new URL(String(raw ?? '').trim()); } catch { return null; }
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || (u.pathname !== '/' && u.pathname !== '') || u.search || u.hash) return null;
  return u.origin;
}

export function createHomeAssistant(db, vault, { WebSocket = globalThis.WebSocket, now = () => Date.now(), timers = globalThis } = {}) {
  const config = () => JSON.parse(getSetting(db, 'ha') ?? '{}');
  const states = new Map(); // entity_id -> { state, attributes, changed }
  let areas = new Map(), placed = new Map(); // area_id -> name; entity_id -> { area, hidden }
  const changeFns = new Set(); // told (entity id, old state, new state) of every change; '' when rooms change
  let regTimer = null;
  let ws = null, state = 'off', error = null, version = null, admin = false, nextId = 1, retry = 1000, downSince = null, told = false;
  let pingTimer = null, pongTimer = null, retryTimer = null;
  const waiting = new Map(); // id -> resolve
  const subs = new Map(); // id -> told each event of a subscription (camera video sessions)
  let firstAuth = null; // resolves once the next connection is in or refused

  const set = (s, e = null) => {
    if (state === s && error === e) return;
    state = s; error = e;
    if (s === 'connected') { downSince = null; told = false; } else downSince ??= now();
    touch(); // screens re-ask for health
    if (firstAuth && (s === 'connected' || s === 'bad_token' || s === 'unreachable')) { firstAuth(); firstAuth = null; }
  };

  function status() {
    const c = config();
    return { url: c.url ?? null, tokenSaved: vault.peek(TOKEN).saved, state, error, version, admin, entities: states.size, downSince };
  }
  // What every screen may know: only whether the link is up. A minute's grace covers restarts.
  const health = () => {
    if (!config().url) return 'off';
    if (state === 'connected') return 'ok';
    return state === 'bad_token' || (downSince && now() - downSince > GRACE_MS) ? 'down' : 'ok';
  };

  function send(msg, ms = 15_000) {
    if (ws?.readyState !== 1) return Promise.reject(Object.assign(new Error('ha_down'), { code: 'ha_down' }));
    const id = nextId++;
    ws.send(JSON.stringify({ ...msg, id }));
    return new Promise((resolve, reject) => {
      const t = timers.setTimeout(() => { waiting.delete(id); reject(Object.assign(new Error('ha_timeout'), { code: 'ha_timeout' })); }, ms);
      waiting.set(id, (m) => { timers.clearTimeout(t); waiting.delete(id); m.success === false ? reject(Object.assign(new Error('ha_refused'), { code: 'ha_refused' })) : resolve(m.result); });
    });
  }

  function onState(e) {
    const id = e?.entity_id, s = e?.new_state;
    if (typeof id !== 'string') return;
    const was = states.get(id)?.state;
    if (!s) states.delete(id);
    else if (states.has(id) || states.size < MAX_ENTITIES) states.set(id, { state: String(s.state ?? ''), attributes: s.attributes ?? {}, changed: Date.parse(s.last_changed) || now() });
    else return;
    changed(id, was, states.get(id)?.state);
  }
  const changed = (id, was, now) => { for (const fn of changeFns) { try { fn(id, was, now); } catch {} } };

  // Rooms come from Home Assistant's areas. A device's own area wins over the hub it hangs off;
  // an entity's own area wins over its device's. Reading the registries needs no admin token;
  // if they are refused anyway, every device still shows, just without a room.
  async function loadRooms() {
    try {
      const [a, d, e] = await Promise.all(['area', 'device', 'entity'].map((r) => send({ type: `config/${r}_registry/list` })));
      const devs = new Map((Array.isArray(d) ? d : []).map((x) => [x.id, x]));
      const areaOf = (dev) => dev?.area_id ?? devs.get(dev?.via_device_id)?.area_id ?? null;
      areas = new Map((Array.isArray(a) ? a : []).map((x) => [x.area_id, String(x.name ?? '').slice(0, 60)]));
      placed = new Map((Array.isArray(e) ? e : []).map((x) => [x.entity_id, {
        area: x.area_id ?? areaOf(devs.get(x.device_id)),
        device: x.device_id ?? null,
        hidden: !!(x.hidden_by || x.disabled_by || x.entity_category),
      }]));
    } catch { areas = new Map(); placed = new Map(); }
    changed('');
  }

  // What the hub shows: every entity Home Assistant hasn't hidden, with its room's name.
  function entities() {
    const out = [];
    for (const [id, s] of states) {
      const p = placed.get(id);
      if (p?.hidden) continue;
      out.push({ id, state: s.state, attributes: s.attributes, changed: s.changed, device: p?.device ?? null, area: p?.area ?? null, room: (p?.area && areas.get(p.area)) || null });
    }
    return out;
  }
  // Home Assistant's REST API, for the few things its WebSocket doesn't offer (config flow steps).
  async function rest(method, path, body) {
    const url = config().url, token = vault.locked ? null : vault.get(TOKEN);
    if (!url || !token || state !== 'connected') throw Object.assign(new Error('ha_down'), { code: 'ha_down' });
    let r;
    try {
      r = await fetch(url + path, { method, redirect: 'error', signal: AbortSignal.timeout(60_000), headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    } catch { throw Object.assign(new Error('ha_timeout'), { code: 'ha_timeout' }); }
    const out = await r.json().catch(() => null);
    if (r.status === 401 || r.status === 403) throw Object.assign(new Error('ha_not_admin'), { code: 'ha_not_admin' });
    if (!r.ok) throw Object.assign(new Error('ha_refused'), { code: r.status === 404 ? 'ha_gone' : 'ha_refused', ha: out?.message });
    return out;
  }
  // A subscription: Home Assistant answers once, then sends events under the same id until stopped.
  // stop() is safe to call twice; a dropped link tells every open one { type: 'error', code: 'ha_down' }.
  function subscribe(msg, onEvent) {
    if (ws?.readyState !== 1) return { ready: Promise.reject(Object.assign(new Error('ha_down'), { code: 'ha_down' })), stop() {} };
    const id = nextId;
    subs.set(id, onEvent);
    const stop = () => { if (subs.delete(id)) send({ type: 'unsubscribe_events', subscription: id }).catch(() => {}); };
    const ready = send(msg).catch((err) => { subs.delete(id); throw err; });
    return { ready, stop };
  }
  // A camera's still picture, through Home Assistant's camera proxy. JPEG only, at most 4 MB.
  async function image(entityId) {
    const url = config().url, token = vault.locked ? null : vault.get(TOKEN);
    if (!url || !token || state !== 'connected') throw Object.assign(new Error('ha_down'), { code: 'ha_down' });
    let r;
    try {
      r = await fetch(`${url}/api/camera_proxy/${encodeURIComponent(entityId)}`, { redirect: 'error', signal: AbortSignal.timeout(10_000), headers: { authorization: `Bearer ${token}` } });
    } catch { throw Object.assign(new Error('ha_timeout'), { code: 'ha_timeout' }); }
    if (!r.ok) throw Object.assign(new Error('ha_refused'), { code: 'ha_refused' });
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > 4 * 1024 * 1024 || buf[0] !== 0xff || buf[1] !== 0xd8) throw Object.assign(new Error('ha_refused'), { code: 'ha_refused' });
    return buf;
  }
  const call = (domain, service, data = {}, entityIds = []) =>
    send({ type: 'call_service', domain, service, service_data: data, target: { entity_id: entityIds } });

  function stopTimers() {
    timers.clearInterval(pingTimer); timers.clearTimeout(pongTimer); timers.clearTimeout(retryTimer); timers.clearTimeout(regTimer);
    pingTimer = pongTimer = retryTimer = regTimer = null;
  }

  function close() {
    stopTimers();
    if (ws) { ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null; try { ws.close(); } catch {} }
    ws = null;
    for (const fn of waiting.values()) fn({ success: false });
    for (const fn of subs.values()) { try { fn({ type: 'error', code: 'ha_down' }); } catch {} }
    subs.clear();
  }

  function later() {
    close();
    if (state === 'bad_token' || !config().url) return;
    if (downSince && !told && now() - downSince >= DOWN_TELL_MS) {
      told = true;
      notify(db, { kind: 'ha', level: 'alert', to: 'admins', key: 'ha:down', title: 'Home Assistant is not connected', body: 'The hub keeps trying. Check that Home Assistant is running, or its address in Settings, Integrations.' });
    }
    touch(); // the health chip turns once the grace minute is over
    retryTimer = timers.setTimeout(connect, retry);
    retry = Math.min(retry * 2, 60_000);
  }

  function connect() {
    close();
    const url = config().url, token = vault.locked ? null : vault.get(TOKEN);
    if (!url || !token) { set(vault.locked ? 'unreachable' : 'off', vault.locked ? 'vault_locked' : null); return; }
    set('connecting', error);
    try { ws = new WebSocket(`${url.replace(/^http/, 'ws')}/api/websocket`); } catch { set('unreachable', 'ha_unreachable'); return later(); }
    ws.onmessage = async (ev) => {
      let m;
      try { m = JSON.parse(String(ev.data)); } catch { return; }
      if (m.type === 'auth_required') ws.send(JSON.stringify({ type: 'auth', access_token: token }));
      else if (m.type === 'auth_invalid') {
        close();
        set('bad_token', 'ha_bad_token');
        notify(db, { kind: 'ha', level: 'alert', to: 'admins', key: 'ha:token', title: 'Home Assistant refused the hub’s token', body: 'Make a new long-lived access token in Home Assistant and paste it in Settings, Integrations.' });
      } else if (m.type === 'auth_ok') {
        version = typeof m.ha_version === 'string' ? m.ha_version.slice(0, 20) : null;
        retry = 1000;
        try {
          await send({ type: 'subscribe_events', event_type: 'state_changed' }); // first, so no change is missed
          const all = await send({ type: 'get_states' });
          states.clear();
          for (const s of Array.isArray(all) ? all.slice(0, MAX_ENTITIES) : []) onState({ entity_id: s.entity_id, new_state: s });
          for (const t of REGISTRY_EVENTS) send({ type: 'subscribe_events', event_type: t }).catch(() => {});
          await loadRooms();
          admin = await send({ type: 'auth/current_user' }).then((u) => u?.is_admin === true, () => false);
          set('connected');
          pingTimer = timers.setInterval(() => {
            pongTimer = timers.setTimeout(() => { set('unreachable', 'ha_timeout'); later(); }, PONG_MS);
            send({ type: 'ping' }).then(() => timers.clearTimeout(pongTimer), () => {});
          }, PING_MS);
        } catch { set('unreachable', 'ha_failed'); later(); }
      } else if (m.type === 'event' && m.event?.event_type === 'state_changed') onState(m.event.data);
      else if (m.type === 'event' && subs.has(m.id)) subs.get(m.id)(m.event ?? {});
      else if ((m.type === 'result' || m.type === 'pong') && waiting.has(m.id)) waiting.get(m.id)(m.type === 'pong' ? { success: true } : m);
    };
    ws.onclose = () => { if (state !== 'bad_token') { set('unreachable', error === 'ha_bad_token' ? null : 'ha_unreachable'); later(); } };
    ws.onerror = () => {};
  }

  // Saves the address and (if given) a new token, then waits up to 10 s to say whether it worked.
  async function save(body = {}) {
    const url = cleanUrl(body.url);
    if (!url) return { error: 'ha_bad_url' };
    const token = typeof body.token === 'string' ? body.token.trim() : '';
    if (token && (token.length > 1000 || !/^[\x21-\x7e]+$/.test(token))) return { error: 'ha_bad_token' };
    if (!token && !vault.peek(TOKEN).saved) return { error: 'ha_no_token' };
    if (vault.locked) return { error: 'vault_locked' };
    if (token) vault.set(TOKEN, token);
    setSetting(db, 'ha', JSON.stringify({ url }));
    retry = 1000; downSince = null; told = false; state = 'off';
    const done = new Promise((r) => { firstAuth = r; });
    connect();
    await Promise.race([done, new Promise((r) => timers.setTimeout(r, 10_000))]);
    return {};
  }

  function remove() {
    close();
    vault.remove(TOKEN);
    setSetting(db, 'ha', '{}');
    states.clear(); areas = new Map(); placed = new Map();
    version = null; downSince = null;
    set('off');
  }

  return {
    start: () => { if (config().url) connect(); },
    stop: close,
    status, health, save, remove, entities, call, send, rest, subscribe, image,
    areas: () => areas,
    onChange: (fn) => { changeFns.add(fn); return () => changeFns.delete(fn); },
  };
}
