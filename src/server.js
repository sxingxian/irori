import { contacts, createEmail, setContact } from './email.js';
import { createTelegram } from './telegram.js';
import { createWebPush } from './webpush.js';
import { createHomeAssistant } from './homeassistant.js';
import { devicesFor, DOMAINS, domainsFor, plan, litAreas } from './devices.js';
import { isSafety, needsFor, sensorsFor } from './sensors.js';
import { createAddDevice } from './adddevice.js';
import { createPresence } from './presence.js';
import { createDisplay, decodeJpeg, PHOTO_MAX } from './display.js';
import { createLayout } from './layout.js';
import { createUpkeep } from './upkeep.js';
import { qrSvg } from './qr.js';
import { createReceipts, RECEIPT_MAX } from './receipts.js';
import { createCameras, mayAsk, canView } from './cameras.js';
import { createAi } from './ai.js';
import { createAsk } from './ask.js';
import { homeClock } from './oauthdevice.js';
import { markRead, noticesFor, notify, onNotice, rules, saveRules, unreadFor } from './notify.js';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { extname, join, resolve, sep } from 'node:path';
import {
  checkPin, createSession, MAX_TRIES, unlockSelf, listScreens, makeKiosk, screenLabel, signOutScreen, deleteSession, forgetMember, getSession, setProfile, setupPending, touch, unlockAdmin, whoIs, SESSION_MS,
} from './auth.js';
import { audit, auditPage } from './audit.js';
import { getSetting, setSetting } from './db.js';
import { listEvents, prepareAdd, prepareRemove, prepareUpdate, saveAdd, saveRemove, saveUpdate, setShared } from './calendar.js';
import { createLinks, HOME_TZ } from './links.js';
import { addNote, listNotes, MAX_NOTE_BYTES, pinNote, pinnedFor, prepareUpdateNote, removeNote, saveUpdateNote } from './notes.js';
import { addList, dueToday, listsFor, listTodos, prepareAddTodo, prepareDone, prepareRemoveTodo, prepareUpdateTodo, removeList, renameList, saveAddTodo, saveDone, saveRemoveTodo, saveUpdateTodo } from './todos.js';
import { createListLinks } from './listlinks.js';
import { createNoteLinks } from './notelinks.js';
import { createPasskeys, listPasskeys, relyingParty, removePasskey } from './passkeys.js';
import { addMember, clearPin, getMember, listMembers, membersWithPin, removeMember, setPin, updateMember, HAS_PIN } from './members.js';

const COOKIE = 'irori_session';
const MAX_BODY = 16 * 1024;
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json', '.txt': 'text/plain; charset=utf-8',
};
const HEADERS = {
  'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; manifest-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
};

// Only names a household actually uses reach the hub. Blocks DNS rebinding, where a web page
// on some other domain points its name at the hub's address and drives the API from a browser.
export function hostAllowed(hostHeader, extra = []) {
  if (!hostHeader) return false;
  const host = hostHeader.toLowerCase().replace(/:\d+$/, '').replace(/^\[(.*)\]$/, '$1');
  return isIP(host) !== 0 || host === 'localhost' || host.endsWith('.local') || host.endsWith('.ts.net') || extra.includes(host);
}

function send(res, status, body, headers = {}) {
  const isJson = body !== undefined && typeof body === 'object' && !Buffer.isBuffer(body);
  res.writeHead(status, {
    ...HEADERS,
    ...(isJson ? { 'content-type': 'application/json', 'cache-control': 'no-store' } : {}),
    ...headers,
  });
  res.end(isJson ? JSON.stringify(body) : body);
}

function readCookie(req) {
  const match = (req.headers.cookie ?? '').match(new RegExp(`(?:^|;\\s*)${COOKIE}=([A-Za-z0-9_-]+)`));
  return match?.[1];
}

function sessionCookie(req, token, maxAgeSeconds) {
  // Secure only when the browser reached us over HTTPS (Tailscale serve), otherwise LAN http would drop it.
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  return `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSeconds}${secure}`;
}

async function readJson(req, max = MAX_BODY) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > max) throw Object.assign(new Error('too large'), { status: 413 });
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    if (body && typeof body === 'object' && !Array.isArray(body)) return body;
  } catch {}
  throw Object.assign(new Error('bad json'), { status: 400 });
}

function pinFailure(res, result) {
  if (result.retryAfter) return send(res, 429, { error: 'locked', retryAfter: result.retryAfter }, { 'retry-after': String(result.retryAfter) });
  return send(res, 401, { error: 'wrong_pin', triesLeft: result.triesLeft });
}

async function serveStatic(req, res, publicDir) {
  let path;
  try { path = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { return send(res, 400, { error: 'bad_path' }); }
  const file = resolve(publicDir, '.' + (path === '/' ? '/index.html' : path));
  if (path.includes('\0') || !file.startsWith(publicDir + sep)) return send(res, 404, { error: 'not_found' });
  try {
    const data = await readFile(file);
    // shortcut: no-cache on our own files (browser revalidates); add hashed file names if the Pi gets slow.
    // Vendored libraries sit in folders named by version, so they never change and can be kept for good.
    const cache = path.startsWith('/vendor/') ? 'public, max-age=31536000, immutable' : 'no-cache';
    send(res, 200, data, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': cache });
  } catch {
    send(res, 404, { error: 'not_found' });
  }
}

// Tailscale is the only way in from outside, so its name stands for "away from home".
// shortcut: a phone at home using the Tailscale name counts as outside too; that only means a passkey for Settings.
export const fromOutside = (req) => /\.ts\.net(:\d+)?$/i.test(req.headers.host ?? '');

// 1 to 6 characters as people count them (an emoji or accented letter is one), no control characters.
const seg = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
export function homeNameProblem(name) {
  if (typeof name !== 'string') return { error: 'bad_home_name' };
  const value = name.trim();
  const count = [...seg.segment(value)].length;
  if (!count || count > 6 || /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(value)) return { error: 'bad_home_name' };
  return { value };
}

const ROLE_WORD = { admin: 'an Admin', adult: 'an Adult', child: 'a Child' };
const PROVIDER_NAME = { google: 'Google', microsoft: 'Microsoft', microsoft_todo: 'Microsoft To Do', microsoft_notes: 'OneNote', notion_todo: 'Notion', notion_notes: 'Notion', google_todo: 'Google Tasks', google_web: 'Google web' };
const actorOf = (w) => w.admin?.name ?? (w.profile.kind === 'member' ? w.profile.name : w.profile.kind === 'guest' ? 'Guest' : 'Household');

// Where a browser sign-in comes back to: the hub's own Tailscale address when the screen is on it.
// Anywhere else the hub has no address the service would accept, so the person pastes the way back in.
const backTo = (req) => (fromOutside(req) ? `https://${req.headers.host}/oauth/google` : 'http://localhost/oauth/google');

// The page a browser sign-in comes back to. Only state finds the sign-in; nothing here needs a session.
async function signedInPage(res, provider, q) {
  const r = provider?.complete ? await provider.complete({ state: q.get('state'), code: q.get('code'), error: q.get('error') }) : { error: 'not_found' };
  const [title, line] = r.ok ? ['Signed in', 'Go back to irori to pick what to show. You can close this tab.']
    : r.error === 'signin_declined' ? ['Sign-in cancelled', 'Nothing was linked. You can close this tab.']
    : ['Not signed in', 'That sign-in didn’t finish. Go back to irori and start again. You can close this tab.'];
  send(res, r.ok ? 200 : 400, `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title} · irori</title><link rel="stylesheet" href="/app.css"></head><body class="back"><div class="sheet gl"><h1>${title}</h1><p class="meta">${line}</p></div></body></html>`,
    { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
}

const MAX_STREAMS = 50; // open notice streams across all screens

export function createHub({ db, weather, vault, ai, links = createLinks(db, vault), listLinks = createListLinks(db, vault), noteLinks = createNoteLinks(db, vault), email, telegram, push, ha, publicDir, allowedHosts = [], receiptsDir = null }) {
  publicDir = resolve(publicDir);
  const passkeys = createPasskeys(db);
  const homeName = () => getSetting(db, 'home_name') ?? 'irori';
  const streams = new Set();
  email ??= createEmail(db, vault, { homeName });
  push ??= createWebPush(db, vault, { homeName });
  ha ??= createHomeAssistant(db, vault);
  ha.start();
  const adder = createAddDevice(ha);
  const presence = createPresence(db, ha);
  ai ??= createAi(db, vault);
  const asker = createAsk({ ha, ai, presence });
  const askTimes = new Map(); // session -> recent ask times, to keep one screen from running up the AI bill
  const display = createDisplay(db);
  const layout = createLayout(db);
  const liveFns = new Set(); // open screens, told by name when something they show changes (people, display)
  const tell = (event) => { for (const fn of liveFns) fn(event); };
  const receipts = createReceipts(db, vault, receiptsDir);
  receipts.sweep();
  const upkeep = createUpkeep(db, { rooms: () => layout.read().layout.rooms, today: () => homeClock(Date.now(), HOME_TZ).day, tell: () => tell('upkeep'), receipts });
  // Upkeep reminders: checked every hour, and a little after the hub starts.
  const reminders = [setTimeout(() => upkeep.remind(), 5000).unref(), setInterval(() => upkeep.remind(), 3600_000).unref()];
  ha.onChange((id) => { if (id && presence.changed(id)) tell('people'); });
  // Cameras: views end when the viewer's unlock lapses or a privacy camera should pause (someone came home).
  const cameras = createCameras(db, ha, presence, { onChange: () => tell('cameras') });
  ha.onChange((id) => { if (id.startsWith('person.') || id.startsWith('sensor.') || id.startsWith('camera.')) cameras.sweep(); });
  reminders.push(setInterval(() => cameras.sweep(), 10_000).unref());
  // Smoke, gas or water: everyone hears, quiet hours or not. Only a change to "on" counts, not the
  // first reading after the hub connects; the Needs you card shows those.
  ha.onChange((id, was, now) => {
    if (!id.startsWith('binary_sensor.') || now !== 'on' || was === undefined || was === 'on') return;
    const e = ha.entities().find((x) => x.id === id);
    if (!e || !isSafety(e)) return;
    const name = String(e.attributes.friendly_name ?? id).slice(0, 80);
    notify(db, { kind: 'safety', level: 'alert', to: 'everyone', key: `safety:${id}`, title: `${name}: ${{ smoke: 'smoke', gas: 'gas', carbon_monoxide: 'carbon monoxide', moisture: 'water' }[e.attributes.device_class]} found`, body: e.room ? `In the ${e.room}.` : '' });
  });
  telegram ??= createTelegram(db, vault, { homeName, onLinked: (m, name) => audit(db, m.name, `Linked their Telegram${name ? ` (${name})` : ''}`) });

  async function api(req, res, path, query) {
    const token = readCookie(req);
    const session = getSession(db, token);
    const route = `${req.method} ${path}`;
    const signIn = (member, how = 'pin') => ({ 'set-cookie': sessionCookie(req, createSession(db, member, { label: screenLabel(req.headers['user-agent']), how }), SESSION_MS / 1000) });
    if (session?.slid) res.setHeader('set-cookie', sessionCookie(req, token, SESSION_MS / 1000));
    // A pause is worth a line in the log; single wrong tries are not.
    const failed = (result) => {
      if (result.justLocked) {
        audit(db, 'Someone', `Wrong PIN ${MAX_TRIES} times. Every keypad paused for ${result.retryAfter} s`);
        notify(db, { kind: 'lockout', level: 'alert', to: 'admins', key: 'lockout', title: `Wrong PIN ${MAX_TRIES} times`, body: `Every keypad paused for ${result.retryAfter} s. If that wasn’t someone at home, check Settings, Security.` });
      }
      return pinFailure(res, result);
    };

    if (route === 'GET /api/me') {
      if (!session) return send(res, 200, { signedIn: false, passkeysHere: !!relyingParty(req), homeName: homeName() });
      const { profile, admin, self } = whoIs(db, session);
      const setup = setupPending(db) ? db.prepare('SELECT id FROM members WHERE pin_is_default = 1 ORDER BY id LIMIT 1').get().id : null;
      const mine = profile.kind === 'member' && HAS_PIN(profile.role) ? listPasskeys(db, profile.id) : null;
      return send(res, 200, {
        signedIn: true, mustChangePin: setup !== null, setupMemberId: setup, profile, admin: !!admin, self: !!self, members: listMembers(db),
        passkeysHere: !!relyingParty(req), myPasskeys: mine, outside: fromOutside(req), homeName: homeName(),
      });
    }

    // Any admin's or adult's PIN signs a screen in. Children and guests switch on a screen already signed in.
    if (route === 'POST /api/session') {
      const result = await checkPin(db, (await readJson(req)).pin, membersWithPin(db));
      if (!result.ok) return failed(result);
      audit(db, result.member.name, 'Signed in a screen');
      return send(res, 200, { mustChangePin: setupPending(db) }, signIn(result.member));
    }

    if (route === 'DELETE /api/session') {
      if (session) audit(db, actorOf(whoIs(db, session)), 'Signed out a screen');
      deleteSession(db, token);
      return send(res, 204, '', { 'set-cookie': sessionCookie(req, '', 0) });
    }

    // Signing a screen in with a passkey. The options carry a fresh challenge and nothing about the home.
    if (route === 'POST /api/passkeys/options') {
      const rp = relyingParty(req);
      if (!rp) return send(res, 422, { error: 'passkeys_unavailable' });
      return send(res, 200, passkeys.startLogin(rp).options);
    }

    if (route === 'POST /api/passkeys/signin') {
      const rp = relyingParty(req);
      if (!rp) return send(res, 422, { error: 'passkeys_unavailable' });
      const { member, error } = passkeys.finishLogin(rp, (await readJson(req)).credential);
      if (error || !HAS_PIN(member.role)) return send(res, 401, { error: error ?? 'passkey_refused' });
      audit(db, member.name, 'Signed in a screen with a passkey');
      return send(res, 200, { mustChangePin: setupPending(db) }, signIn(member, 'passkey'));
    }

    if (!session) return send(res, 401, { error: 'signed_out' });

    // Changing your own PIN proves itself with the current one, so it works from any profile.
    // It signs out the other screens that PIN signed in.
    if (route === 'PUT /api/pin') {
      const { memberId, current, next } = await readJson(req);
      const member = getMember(db, memberId);
      if (!member || !HAS_PIN(member.role) || !member.pin_hash) return send(res, 422, { error: 'no_pin' });
      const result = await checkPin(db, current, [member]);
      if (!result.ok) return failed(result);
      const wasSetup = member.pin_is_default === 1;
      const problem = await setPin(db, member.id, next, { replace: true });
      if (problem) return send(res, 422, { error: problem });
      audit(db, member.name, wasSetup ? 'Changed the setup PIN 8888' : 'Changed their PIN');
      forgetMember(db, member.id, token);
      return send(res, 200, { mustChangePin: setupPending(db) });
    }

    // Every route added below this line is closed until the setup PIN has been changed.
    if (setupPending(db)) return send(res, 403, { error: 'pin_change_required' });

    const who = whoIs(db, session);
    const currentId = () => db.prepare('SELECT rowid AS id FROM sessions WHERE token_hash = ?').get(session.token_hash)?.id;
    if (req.method !== 'GET') touch(db, session);

    if (route === 'POST /api/touch') return send(res, 204, '');

    if (route === 'POST /api/profile') {
      const { to, pin } = await readJson(req);
      if (to === 'household' || to === 'guest') {
        setProfile(db, session, { guest: to === 'guest' });
        return send(res, 200, { profile: whoIs(db, getSession(db, token)).profile });
      }
      const member = getMember(db, to);
      if (!member) return send(res, 404, { error: 'not_found' });
      if (HAS_PIN(member.role)) {
        if (!member.pin_hash) return send(res, 422, { error: 'no_pin' });
        const result = await checkPin(db, pin, [member]);
        if (!result.ok) return failed(result);
      }
      setProfile(db, session, { memberId: member.id });
      return send(res, 200, { profile: whoIs(db, getSession(db, token)).profile });
    }

    // Settings need an admin's PIN on top of whoever is using the screen, and close with the profile.
    // A passkey instead of a PIN, to switch to yourself or to open Settings.
    if (route === 'POST /api/passkeys/use') {
      const rp = relyingParty(req);
      if (!rp) return send(res, 422, { error: 'passkeys_unavailable' });
      const { credential, purpose } = await readJson(req);
      if (!['profile', 'admin', 'self', 'cameras'].includes(purpose)) return send(res, 422, { error: 'bad_purpose' });
      const { member, error } = passkeys.finishLogin(rp, credential);
      if (error) return send(res, 401, { error });
      if (purpose === 'admin') {
        if (member.role !== 'admin') return send(res, 403, { error: 'not_admin' });
        unlockAdmin(db, session, member);
        audit(db, member.name, 'Opened admin settings with a passkey');
        return send(res, 200, { admin: true });
      }
      if (purpose === 'cameras') {
        if (!mayAsk(who.profile) || !canView(member.role) || (who.profile.kind === 'member' && who.profile.id !== member.id)) return send(res, 403, { error: 'not_allowed' });
        cameras.unlock(session.token_hash, who.profile, member);
        return send(res, 200, { cameras: true });
      }
      if (purpose === 'self') {
        if (who.profile.kind !== 'member' || who.profile.id !== member.id) return send(res, 403, { error: 'not_yours' });
        unlockSelf(db, session, member);
        audit(db, member.name, 'Opened their own accounts with a passkey');
        return send(res, 200, { self: true });
      }
      setProfile(db, session, { memberId: member.id });
      return send(res, 200, { profile: whoIs(db, getSession(db, token)).profile });
    }

    // Your own passkeys, while the screen is yours: add one, or remove one.
    if (path.startsWith('/api/passkeys/mine')) {
      const me = who.profile.kind === 'member' && HAS_PIN(who.profile.role) ? getMember(db, who.profile.id) : null;
      if (!me) return send(res, 403, { error: 'not_yours' });
      const rp = relyingParty(req);
      if (route === 'POST /api/passkeys/mine/options') {
        if (!rp) return send(res, 422, { error: 'passkeys_unavailable' });
        const { options, error } = passkeys.startRegistration(rp, me);
        return error ? send(res, 422, { error }) : send(res, 200, options);
      }
      if (route === 'POST /api/passkeys/mine') {
        if (!rp) return send(res, 422, { error: 'passkeys_unavailable' });
        const { error } = passkeys.finishRegistration(rp, me, (await readJson(req)).credential);
        if (error) return send(res, 422, { error });
        audit(db, me.name, 'Added a passkey');
        return send(res, 200, { myPasskeys: listPasskeys(db, me.id) });
      }
      const del = path.match(/^\/api\/passkeys\/mine\/([A-Za-z0-9_-]{16,1400})$/);
      if (del && req.method === 'DELETE') {
        if (!removePasskey(db, me.id, del[1])) return send(res, 404, { error: 'not_found' });
        audit(db, me.name, 'Removed one of their passkeys');
        return send(res, 200, { myPasskeys: listPasskeys(db, me.id) });
      }
      return send(res, 404, { error: 'not_found' });
    }

    // From outside the home (the hub's Tailscale name), Settings open with an admin's passkey only.
    // A PIN can be watched or guessed; a passkey can't be phished or reused.
    if (route === 'POST /api/admin') {
      if (fromOutside(req)) return send(res, 403, { error: 'passkey_required' });
      const result = await checkPin(db, (await readJson(req)).pin, membersWithPin(db, ['admin']));
      if (!result.ok) return failed(result);
      unlockAdmin(db, session, result.member);
      audit(db, result.member.name, 'Opened admin settings');
      return send(res, 200, { admin: true });
    }

    if (route === 'GET /api/weather') return send(res, 200, weather.get());
    // Health for the chip on every screen: only whether things are up, never addresses or keys.
    if (route === 'GET /api/health') {
      const h = ha.health();
      return send(res, 200, { ha: h, issues: (h === 'down' ? 1 : 0) + (h === 'off' ? 0 : sensorsFor(ha).filter((x) => x.needs).length) });
    }
    // Sensors and Health are for admins and adults: motion sensors say where people are.
    if (route === 'GET /api/sensors') {
      if (!['admin', 'adult'].includes(who.profile.role)) return send(res, 403, { error: 'not_allowed' });
      const { state, version } = ha.status();
      return send(res, 200, { ha: { health: ha.health(), state, version }, sensors: sensorsFor(ha) });
    }
    // Presence: who is home and where (src/presence.js decides who sees rooms).
    if (route === 'GET /api/people') {
      const people = presence.people(who.profile.role);
      return people ? send(res, 200, { people, rooms: ['admin', 'adult'].includes(who.profile.role) }) : send(res, 403, { error: 'not_allowed' });
    }
    // Movement today: rooms, so admins and adults only. ?since=<id> returns only newer moves.
    if (route === 'GET /api/presence/moves') {
      const since = Number(query.get('since') ?? 0);
      const moves = presence.moves(who.profile.role, Number.isSafeInteger(since) && since > 0 ? since : 0);
      return moves ? send(res, 200, { moves }) : send(res, 403, { error: 'not_allowed' });
    }
    if (path === '/api/presence/mine') {
      if (who.profile.kind !== 'member') return send(res, 403, { error: 'member_only' });
      if (req.method === 'PUT') {
        const on = (await readJson(req)).share === true;
        presence.share(who.profile.id, on);
        audit(db, who.profile.name, on ? 'Started sharing where they are' : 'Stopped sharing where they are');
      }
      const m = db.prepare('SELECT ha_person, ha_room_sensor, share_presence FROM members WHERE id = ?').get(who.profile.id);
      return send(res, 200, { linked: !!(m.ha_person || m.ha_room_sensor), share: !!m.share_presence });
    }
    // Backgrounds: what this screen shows for whoever is using it; a member may pick their own.
    if (route === 'GET /api/display') return send(res, 200, display.forProfile(who.profile));
    if (route === 'PUT /api/display/mine') {
      if (who.profile.kind !== 'member') return send(res, 403, { error: 'member_only' });
      const problem = display.setOwn(who.profile.id, await readJson(req));
      if (problem) return send(res, 422, { error: problem });
      return send(res, 200, display.forProfile(who.profile));
    }
    if (route === 'GET /api/display/photo') {
      const data = display.photo();
      if (!data) return send(res, 404, { error: 'not_found' });
      return send(res, 200, Buffer.from(data), { 'content-type': 'image/jpeg', 'cache-control': 'private, max-age=31536000, immutable' });
    }
    // The floor plan, for every screen but a guest's: where the house's walls and rooms are is no visitor's business.
    if (route === 'GET /api/layout') {
      if (who.profile.kind === 'guest') return send(res, 403, { error: 'not_for_guests' });
      return send(res, 200, layout.read());
    }
    // Which rooms have a light on, for the house to glow: as public as the plan, so every screen but a guest's.
    if (route === 'GET /api/house/lit') {
      if (who.profile.kind === 'guest') return send(res, 403, { error: 'not_for_guests' });
      return send(res, 200, { lit: ha ? litAreas(ha) : [] });
    }
    // The kiosk, on Household, switches to the one person who just walked into its room. Never to Settings.
    if (route === 'POST /api/profile/nearby') {
      if (session.kind !== 'kiosk' || who.profile.kind !== 'household' || who.admin) return send(res, 200, { profile: null });
      const m = presence.nearby();
      if (!m) return send(res, 200, { profile: null });
      setProfile(db, session, { memberId: m.id });
      return send(res, 200, { profile: whoIs(db, getSession(db, token)).profile });
    }
    // Needs you: what Home Assistant reports first, then upkeep due within a week or late.
    if (route === 'GET /api/needs') {
      const role = who.profile.role;
      if (!['admin', 'adult', 'household'].includes(role)) return send(res, 403, { error: 'not_allowed' });
      const haOn = ha.health() !== 'off';
      return send(res, 200, { needs: [...(haOn ? needsFor(ha, domainsFor(role).includes('lock')) : []), ...upkeep.needs(who.profile)], watching: haOn || upkeep.count() > 0 });
    }

    // Upkeep: everyone but guests sees it; admins and adults change it (src/upkeep.js). Changes are logged.
    const upMatch = path.match(/^\/api\/upkeep(?:\/(\d{1,12})(\/done|\/spot|\/photo|\/qr\/tel|\/qr\/link|\/receipts(?:\/[0-9a-f]{32})?)?)?$/);
    if (upMatch) {
      const UP_STATUS = { not_allowed: 403, not_found: 404, too_many: 409, needs_day: 422, no_storage: 503, vault_locked: 503 };
      const sub = upMatch[2];
      const upReply = (r, ok = 200) => (r.error ? send(res, UP_STATUS[r.error] ?? 422, { error: r.error }) : send(res, ok, r));
      const id = upMatch[1] ? Number(upMatch[1]) : null, actor = who.profile.name;
      if (!id && req.method === 'GET') return upReply(upkeep.list(who.profile, Number(query.get('page'))));
      if (!id && req.method === 'POST') { const r = upkeep.add(who.profile, await readJson(req)); if (!r.error) audit(db, actor, `Added “${r.name}” to Upkeep`); return upReply(r, 201); }
      if (id && !sub && req.method === 'GET') return upReply(upkeep.one(who.profile, id));
      if (sub === '/spot' && req.method === 'PUT') { const r = upkeep.setSpot(who.profile, id, await readJson(req)); if (!r.error) audit(db, actor, `${r.item.spot ? 'Placed' : 'Took the spot off'} “${r.item.name}” on the map`); return upReply(r); }
      const rid = sub?.startsWith('/receipts/') ? sub.slice(10) : null;
      if (sub === '/receipts' && req.method === 'POST') { const r = upkeep.addReceipt(who.profile, id, decodeJpeg((await readJson(req, Math.ceil(RECEIPT_MAX / 3) * 4 + 1024)).data, RECEIPT_MAX)); if (!r.error) audit(db, actor, `Added a receipt to “${r.item.name}”`); return upReply(r, 201); }
      if (rid && req.method === 'GET') {
        const data = upkeep.receipt(who.profile, id, rid);
        if (!data) return send(res, 404, { error: 'not_found' });
        return send(res, 200, data, { 'content-type': 'image/jpeg', 'cache-control': 'private, no-store' });
      }
      if (rid && req.method === 'DELETE') { const r = upkeep.removeReceipt(who.profile, id, rid); if (!r.error) audit(db, actor, `Removed a receipt from “${r.item.name}”`); return upReply(r); }
      if (sub?.startsWith('/qr/') && req.method === 'GET') {
        const text = upkeep.qrText(who.profile, id, sub.slice(4));
        if (!text) return send(res, 404, { error: 'not_found' });
        return send(res, 200, qrSvg(text), { 'content-type': 'image/svg+xml', 'cache-control': 'private, no-cache' });
      }
      if (sub === '/photo' && req.method === 'GET') {
        const data = upkeep.photo(who.profile, id);
        if (!data) return send(res, 404, { error: 'not_found' });
        return send(res, 200, Buffer.from(data), { 'content-type': 'image/jpeg', 'cache-control': 'private, max-age=31536000, immutable' });
      }
      if (sub === '/photo' && req.method === 'PUT') { const r = upkeep.setPhoto(who.profile, id, decodeJpeg((await readJson(req, Math.ceil(PHOTO_MAX / 3) * 4 + 1024)).data)); if (!r.error) audit(db, actor, `Added a photo of “${r.item.name}”`); return upReply(r); }
      if (sub === '/photo' && req.method === 'DELETE') { const r = upkeep.removePhoto(who.profile, id); if (!r.error) audit(db, actor, `Removed the photo of “${r.item.name}”`); return upReply(r); }
      if (id && !upMatch[2] && req.method === 'PATCH') { const r = upkeep.update(who.profile, id, await readJson(req)); if (!r.error) audit(db, actor, `Changed “${r.name}” in Upkeep`); return upReply(r); }
      if (id && !upMatch[2] && req.method === 'DELETE') { const r = upkeep.remove(who.profile, id); if (!r.error) audit(db, actor, `Removed “${r.name}” from Upkeep`); return upReply(r); }
      if (sub === '/done' && req.method === 'PUT') { const r = upkeep.done(who.profile, id, await readJson(req)); if (!r.error) audit(db, actor, `Marked “${r.name}” done; next due ${r.due}`); return upReply(r); }
      return send(res, 405, { error: 'method_not_allowed' });
    }

    // Devices: each role sees and controls only its own kinds of device (src/devices.js).
    // Unlocking, and opening a garage door or gate, ask the person's own PIN again, and are logged.
    if (path === '/api/devices' || path.startsWith('/api/devices/')) {
      const role = who.profile.role;
      if (!domainsFor(role).length) return send(res, 403, { error: 'not_allowed' });
      const mine = devicesFor(ha, role);
      if (route === 'GET /api/devices') return send(res, 200, { ha: ha.health(), devices: mine });
      const HA_STATUS = { ha_down: 503, ha_timeout: 504, ha_refused: 502 };
      const run = async (domain, service, data, ids) => {
        try { await ha.call(domain, service, data, ids); return null; } catch (err) { return err.code ?? 'ha_refused'; }
      };
      if (route === 'POST /api/devices/lights-off') {
        const on = mine.filter((d) => d.kind === 'light' && d.state === 'on').map((d) => d.id);
        const problem = on.length ? await run('light', 'turn_off', {}, on) : null;
        return problem ? send(res, HA_STATUS[problem] ?? 502, { error: problem }) : send(res, 200, { off: on.length });
      }
      const one = path.match(/^\/api\/devices\/([a-z_]{1,40}\.[a-z0-9_]{1,200})$/);
      const t = one && req.method === 'POST' ? mine.find((d) => d.id === one[1]) : null;
      if (!t) return send(res, 404, { error: 'not_found' });
      const body = await readJson(req);
      const p = plan(t, body.do, body.value);
      if (p.error) return send(res, 422, { error: p.error });
      const said = { unlock: 'Unlocked', lock: 'Locked', open: 'Opened', close: 'Closed' }[body.do];
      const logged = t.kind === 'lock' || (t.kind === 'cover' && t.bigDoor && said);
      if (p.pin) {
        const me = who.profile.kind === 'member' && HAS_PIN(who.profile.role) ? getMember(db, who.profile.id) : null;
        if (!me?.pin_hash) return send(res, 403, { error: 'not_allowed' });
        const result = await checkPin(db, body.pin, [me]);
        if (!result.ok) return failed(result);
      }
      const problem = await run(p.domain, p.service, p.data, [t.id]);
      if (problem) return send(res, HA_STATUS[problem] ?? 502, { error: problem });
      if (logged) audit(db, who.profile.name, `${said} ${t.name}`);
      return send(res, 200, {});
    }

    // Cameras: admins and adults, with their own PIN or passkey each time the screen opens them;
    // a Household screen takes any admin's or adult's. Every live view is logged as the person who unlocked.
    if (path.startsWith('/api/cameras')) {
      if (!mayAsk(who.profile)) return send(res, 403, { error: 'not_allowed' });
      const hash = session.token_hash, camErr = (r, ok = 200) => send(res, r.error ? ({ locked: 403, not_found: 404, camera_private: 423, too_many_views: 429, ha_down: 503, camera_timeout: 504, camera_failed: 502 }[r.error] ?? 422) : ok, r);
      if (route === 'GET /api/cameras') return send(res, 200, { ha: ha.health(), ...(await cameras.list(hash, who.profile)) });
      if (route === 'POST /api/cameras/unlock') {
        const me = who.profile.kind === 'member' ? getMember(db, who.profile.id) : null;
        const result = await checkPin(db, (await readJson(req)).pin, me ? [me] : membersWithPin(db));
        if (!result.ok) return failed(result);
        cameras.unlock(hash, who.profile, result.member);
        return send(res, 200, { cameras: true });
      }
      if (route === 'DELETE /api/cameras/unlock') { cameras.lock(hash); return send(res, 204, ''); }
      const v = path.match(/^\/api\/cameras\/views\/([0-9a-f]{32})(\/poll|\/candidate)?$/);
      if (v) {
        if (v[2] === '/poll' && req.method === 'POST') return send(res, 200, cameras.poll(hash, who.profile, v[1]));
        if (v[2] === '/candidate' && req.method === 'POST') return camErr(await cameras.candidate(hash, who.profile, v[1], (await readJson(req)).candidate));
        if (!v[2] && req.method === 'DELETE') return send(res, 200, cameras.stop(hash, v[1]));
        return send(res, 404, { error: 'not_found' });
      }
      const c = path.match(/^\/api\/cameras\/(camera\.[a-z0-9_]{1,200})\/(config|still|live|private)$/);
      if (!c) return send(res, 404, { error: 'not_found' });
      const [, id, what] = c;
      if (what === 'config' && req.method === 'GET') return camErr(await cameras.config(hash, who.profile, id));
      if (what === 'still' && req.method === 'GET') {
        const r = await cameras.still(hash, who.profile, id);
        return r.error ? camErr(r) : send(res, 200, r.jpeg, { 'content-type': 'image/jpeg', 'cache-control': 'private, no-store' });
      }
      if (what === 'live' && req.method === 'POST') {
        const r = await cameras.start(hash, who.profile, id, (await readJson(req, 24 * 1024)).offer);
        if (!r.error) audit(db, r.by, `Viewed the ${r.name} camera`);
        return camErr(r);
      }
      if (what === 'private' && req.method === 'PUT') {
        const on = (await readJson(req)).on === true;
        const r = cameras.setPrivate(hash, who.profile, id, on);
        if (!r.error) audit(db, r.by, `Turned ${on ? 'on' : 'off'} privacy for the ${r.name} camera`);
        return camErr(r);
      }
      return send(res, 404, { error: 'not_found' });
    }

    // The Ask box: fixed answers about the house first, with this person's rights; the AI only talks.
    if (route === 'POST /api/ask') {
      const t = Date.now(), recent = (askTimes.get(session.token_hash) ?? []).filter((x) => t - x < 60_000);
      if (recent.length >= 20) return send(res, 429, { error: 'too_many' });
      askTimes.set(session.token_hash, [...recent, t]);
      if (askTimes.size > 500) askTimes.delete(askTimes.keys().next().value);
      const r = await asker.answer(who.profile, (await readJson(req)).text);
      if (r.error) return send(res, r.error === 'not_allowed' ? 403 : 422, { error: r.error });
      if (r.act) {
        for (const d of r.act.ids) {
          const p = plan(d, r.act.do);
          try { await ha.call(p.domain, p.service, p.data, [d.id]); } catch { return send(res, 200, { say: 'Home Assistant didn’t take that. Try again in a moment.', by: 'rules' }); }
          if (d.kind === 'lock' || (d.kind === 'cover' && d.bigDoor)) audit(db, who.profile.name ?? 'Household', `${{ lock: 'Locked', close: 'Closed', open: 'Opened' }[r.act.do] ?? r.act.do} ${d.name} by asking`);
        }
      }
      return send(res, 200, { say: r.say, by: r.by });
    }

    // Notices for whoever is using this screen. The live stream only says "something changed";
    // the screen then asks, as itself, so a stream never carries a notice to the wrong person.
    if (route === 'GET /api/notices') return send(res, 200, noticesFor(db, who.profile, Number(query.get('page'))));
    if (route === 'POST /api/notices/read') {
      markRead(db, who.profile, (await readJson(req)).ids);
      return send(res, 200, { unread: unreadFor(db, who.profile) });
    }
    // Phone notifications on this device, for the member using the screen. The device's subscription
    // is its own; knowing its endpoint is enough to check or remove it.
    if (route === 'POST /api/push/check') {
      const body = await readJson(req);
      try { return send(res, 200, { key: push.publicKey(), for: push.owner(body.endpoint) }); } catch (err) { return send(res, 503, { error: err.code ?? 'failed' }); }
    }
    if (route === 'PUT /api/push') {
      if (who.profile.kind !== 'member') return send(res, 403, { error: 'member_only' });
      const problem = push.add(who.profile.id, await readJson(req));
      if (problem) return send(res, 422, { error: problem });
      audit(db, who.profile.name, 'Turned on phone notifications on a device');
      return send(res, 200, { for: who.profile.name });
    }
    if (route === 'DELETE /api/push') {
      push.remove((await readJson(req)).endpoint);
      return send(res, 200, { for: null });
    }
    if (route === 'GET /api/notices/live') {
      if (streams.size >= MAX_STREAMS) return send(res, 503, { error: 'busy' });
      res.writeHead(200, { ...HEADERS, 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      res.write('retry: 5000\n\n');
      const ping = () => res.write('data: changed\n\n');
      const beat = setInterval(() => res.write(': still here\n\n'), 25_000);
      const stop = onNotice(ping);
      // Device changes get their own event, at most once a second: controllable kinds, and binary sensors for Needs you.
      let soon = null;
      const stopDevices = ha.onChange((id) => {
        if (soon || (id && !DOMAINS.includes(id.slice(0, id.indexOf('.'))) && !id.startsWith('binary_sensor.'))) return;
        soon = setTimeout(() => { soon = null; res.write('event: devices\ndata: changed\n\n'); }, 1000);
      });
      const live = (event) => res.write(`event: ${event}\ndata: changed\n\n`);
      liveFns.add(live);
      streams.add(res);
      req.on('close', () => { clearInterval(beat); clearTimeout(soon); stop(); stopDevices(); liveFns.delete(live); streams.delete(res); });
      return;
    }

    // Own-accounts mode: an adult opens their own linked calendars with their own PIN, without being an admin.
    if (route === 'POST /api/self') {
      const me = who.profile.kind === 'member' && HAS_PIN(who.profile.role) ? getMember(db, who.profile.id) : null;
      if (!me?.pin_hash) return send(res, 403, { error: 'not_yours' });
      const result = await checkPin(db, (await readJson(req)).pin, [me]);
      if (!result.ok) return failed(result);
      unlockSelf(db, session, me);
      audit(db, me.name, 'Opened their own accounts');
      return send(res, 200, { self: true });
    }

    if (route === 'DELETE /api/self') {
      db.prepare('UPDATE sessions SET self_id = NULL WHERE token_hash = ?').run(session.token_hash);
      return send(res, 200, { self: false });
    }

    // Linked calendars, lists and notes: the household's are an admin's to manage; a member's are theirs, or an admin's.
    // Only calendars have ICS links and "Add events here"; lists are always two-way and notes read-only.
    const LINKED = { '/api/links': [links, 'calendar', ''], '/api/listlinks': [listLinks, 'list', '_todo'], '/api/notelinks': [noteLinks, 'section', '_notes'] };
    const linkBase = Object.keys(LINKED).find((b) => path === b || path.startsWith(`${b}/`));
    if (linkBase) {
      const [L, thing, suffix] = LINKED[linkBase];
      const notCalendars = linkBase !== '/api/links';
      const raw = req.method === 'GET' ? query.get('owner') : null;
      const body = req.method === 'GET' ? {} : await readJson(req);
      const ownerIn = raw ?? body.owner;
      const owner = ownerIn === 'home' ? 'home' : getMember(db, Number(ownerIn))?.id;
      if (owner === undefined) return send(res, 404, { error: 'not_found' });
      if (!(who.admin || (owner !== 'home' && who.self?.id === owner))) return send(res, 403, { error: owner === 'home' ? 'admin_required' : 'not_yours' });
      const ownerName = owner === 'home' ? 'the household' : getMember(db, owner).name;
      const by = who.admin?.name ?? who.self.name;
      const LINK_STATUS = { not_found: 404, vault_locked: 503, google_unreachable: 502, microsoft_unreachable: 502, notion_unreachable: 502, flow_expired: 410, needs_write_signin: 409 };
      const linkReply = (r, ok = 200) => (r.error ? send(res, LINK_STATUS[r.error] ?? 422, { error: r.error }) : send(res, ok, { ...r, links: L.list(owner) }));
      const rest = path.slice(linkBase.length);
      if (rest === '' && req.method === 'GET') return send(res, 200, { links: L.list(owner), ready: Object.fromEntries(Object.entries(L.providers).map(([k, p]) => [k, p.appStatus().saved])) });
      // Signing in at Google or Microsoft with a code: start, ask how it's going, then keep what was picked.
      const signIn = rest.match(/^\/([a-z]{1,20})\/(start|poll|finish|allow|paste)$/);
      if (signIn && req.method === 'POST' && Object.hasOwn(L.providers, signIn[1]) && !(notCalendars && signIn[2] === 'allow') && (signIn[2] !== 'paste' || L.providers[signIn[1]].redirect)) {
        const [, name, step] = signIn;
        const p = L.providers[name];
        let r;
        try {
          r = step === 'start' ? await p.start(owner, { write: body.write === true && !notCalendars, token: body.token, redirectUri: backTo(req) })
            : step === 'poll' ? await p.poll(String(body.flowId ?? ''), owner)
            : step === 'paste' ? await p.paste(String(body.flowId ?? ''), owner, body.address)
            : step === 'allow' ? await links.allowWrite({ provider: name, owner, flowId: body.flowId, calendarId: body.calendarId })
            : await L.addAccount({ provider: name, owner, flowId: body.flowId, remoteIds: body.remoteIds });
        } catch (err) { r = { error: err.code && /^[a-z_]+$/.test(err.code) ? err.code : `${name}_unreachable` }; }
        if (step === 'start' && r.authUrl) r.paste = !fromOutside(req); // no address of its own to come back to
        const service = PROVIDER_NAME[`${name}${suffix}`];
        if (step === 'allow' && !r.error) audit(db, by, `Let the hub add events to ${r.link.name} (${service}, ${r.account}) for ${ownerName}`);
        if (step === 'finish' && !r.error) audit(db, by, `Signed in the ${service} account ${r.account} for ${ownerName}, ${r.added} ${thing}${r.added === 1 ? '' : 's'}`);
        return linkReply(r, step === 'finish' ? 201 : 200);
      }
      if (rest === '' && req.method === 'POST' && !notCalendars) {
        const r = await links.add({ owner, name: body.name, url: body.url });
        if (!r.error) audit(db, by, `Linked the calendar ${r.link.name} for ${ownerName}`);
        return linkReply(r, 201);
      }
      const one = rest.match(/^\/(\d{1,9})(\/sync|\/write)?$/);
      if (one?.[2] === '/write' && req.method === 'POST' && !notCalendars) {
        const on = body.on === true;
        const r = links.setWritable(owner, Number(one[1]), on);
        if (!r.error) audit(db, by, on ? `Picked ${r.link.name} for new events for ${ownerName}` : `Stopped adding events to ${r.link.name} for ${ownerName}`);
        return linkReply(r);
      }
      if (one && !one[2] && req.method === 'DELETE') {
        const r = await L.remove(owner, Number(one[1]));
        if (!r.error) audit(db, by, `Removed the linked ${thing} ${r.link.name} from ${ownerName}`);
        return linkReply(r);
      }
      if (one?.[2] === '/sync' && req.method === 'POST') return linkReply(await L.sync(owner, Number(one[1])));
      return send(res, 404, { error: 'not_found' });
    }

    // The calendar follows whoever is using the screen; the hub decides what they see and change.
    const CAL_STATUS = { not_found: 404, read_only: 403, not_yours: 403, no_write_access: 403, vault_locked: 503, google_unreachable: 502, microsoft_unreachable: 502 };
    const calReply = (result, ok = 200) => (result.error ? send(res, CAL_STATUS[result.error] ?? 422, { error: result.error }) : send(res, ok, result));

    if (route === 'GET /api/calendar') return calReply(listEvents(db, who.profile, query.get('from'), query.get('to')));
    // Events in the picked linked calendar are written at its service first, then kept here.
    const outside = async (ready, action, eventId) => (ready.cal?.linked ? links.writeEvent(ready.cal.id, action, eventId, ready.value) : { remoteId: null });
    if (route === 'POST /api/events') {
      const ready = prepareAdd(db, who.profile, await readJson(req));
      if (ready.error) return calReply(ready);
      const at = await outside(ready, 'add');
      return calReply(at.error ? at : saveAdd(db, who.profile, ready, at.remoteId), 201);
    }

    const ev = path.match(/^\/api\/events\/(\d{1,12})$/);
    if (ev && req.method === 'PATCH') {
      const ready = prepareUpdate(db, who.profile, Number(ev[1]), await readJson(req));
      if (ready.error) return calReply(ready);
      const at = await outside(ready, 'update', ready.event.remote_id);
      return calReply(at.error ? at : saveUpdate(db, ready, at.remoteId ?? ready.event.remote_id));
    }
    if (ev && req.method === 'DELETE') {
      const ready = prepareRemove(db, who.profile, Number(ev[1]));
      if (ready.error) return calReply(ready);
      const at = await outside(ready, 'remove', ready.event.remote_id);
      return calReply(at.error ? at : saveRemove(db, ready));
    }

    const cal = path.match(/^\/api\/calendars\/(\d{1,9})$/);
    if (cal && req.method === 'PUT') {
      const { shared } = await readJson(req);
      const result = setShared(db, who.profile, Number(cal[1]), shared);
      if (!result.error) audit(db, who.profile.name, shared ? 'Shared their calendar with the household' : 'Stopped sharing their calendar');
      return calReply(result);
    }

    // To-do lists follow whoever uses the screen, like the calendar. The hub decides what they see and change.
    const TODO_STATUS = { not_found: 404, read_only: 403, linked: 403, too_long_to_edit: 409, no_write_access: 403, notion_no_date: 409, notion_not_shared: 404, notion_not_a_list: 409, notion_refused: 409, notion_unreachable: 502, name_taken: 409, vault_locked: 503, microsoft_unreachable: 502 };
    const todoReply = (result, ok = 200) => (result.error ? send(res, TODO_STATUS[result.error] ?? 422, { error: result.error }) : send(res, ok, result));
    if (route === 'GET /api/lists') return todoReply({ lists: listsFor(db, who.profile) });
    if (route === 'POST /api/lists') return todoReply(addList(db, who.profile, await readJson(req)), 201);
    if (route === 'GET /api/today') {
      const today = new Intl.DateTimeFormat('en-CA', { timeZone: HOME_TZ }).format(new Date());
      return todoReply({ today, ...dueToday(db, who.profile, today) });
    }
    // A to-do in a linked list is changed at its service first; if that fails, nothing changes here.
    const todoChange = async (ready, action, save) => {
      if (ready.error) return todoReply(ready);
      const at = ready.list.linked ? await listLinks.writeTodo(ready.list.id, action, ready.todo.remote_id, ready.value) : {};
      return todoReply(at.error ? at : save(db, ready));
    };
    const lst = path.match(/^\/api\/lists\/(\d{1,9})(\/todos)?$/);
    if (lst && !lst[2] && req.method === 'PATCH') return todoReply(renameList(db, who.profile, Number(lst[1]), await readJson(req)));
    if (lst && !lst[2] && req.method === 'DELETE') return todoReply(removeList(db, who.profile, Number(lst[1])));
    if (lst && lst[2] && req.method === 'GET') return todoReply(listTodos(db, who.profile, Number(lst[1]), { openPage: Number(query.get('open')), donePage: Number(query.get('done')) }));
    if (lst && lst[2] && req.method === 'POST') {
      const ready = prepareAddTodo(db, who.profile, Number(lst[1]), await readJson(req));
      if (ready.error) return todoReply(ready);
      const at = ready.list.linked ? await listLinks.writeTodo(ready.list.id, 'add', null, { text: ready.value.text, ...(ready.value.due ? { due: ready.value.due } : {}) }) : { remoteId: null };
      return todoReply(at.error ? at : saveAddTodo(db, who.profile, ready, at.remoteId), 201);
    }
    const td = path.match(/^\/api\/todos\/(\d{1,12})(\/done)?$/);
    if (td && !td[2] && req.method === 'PATCH') return todoChange(prepareUpdateTodo(db, who.profile, Number(td[1]), await readJson(req)), 'update', saveUpdateTodo);
    if (td && !td[2] && req.method === 'DELETE') return todoChange(prepareRemoveTodo(db, who.profile, Number(td[1])), 'remove', saveRemoveTodo);
    if (td && td[2] && req.method === 'PUT') return todoChange(prepareDone(db, who.profile, Number(td[1]), (await readJson(req)).done), 'done', saveDone);

    // Notes, the same way. Handwriting is bigger than other requests, so note bodies may be up to 256 KB.
    if (route === 'GET /api/notes') return todoReply(listNotes(db, who.profile, Number(query.get('page'))));
    if (route === 'GET /api/notes/pinned') return todoReply(pinnedFor(db, who.profile));
    if (route === 'POST /api/notes') return todoReply(addNote(db, who.profile, await readJson(req, MAX_NOTE_BYTES)), 201);
    const nt = path.match(/^\/api\/notes\/(\d{1,12})(\/pin)?$/);
    if (nt && !nt[2] && req.method === 'PATCH') {
      // A linked note is made again at its service first; if that fails, nothing changes here.
      const ready = prepareUpdateNote(db, who.profile, Number(nt[1]), await readJson(req, MAX_NOTE_BYTES));
      if (ready.error) return todoReply(ready);
      const at = ready.note.source_id ? await noteLinks.writeNote(ready.note.source_id, ready.note.remote_id, ready.body) : { remoteId: ready.note.remote_id };
      return todoReply(at.error ? at : saveUpdateNote(db, who.profile, ready, at.remoteId));
    }
    if (nt && !nt[2] && req.method === 'DELETE') return todoReply(removeNote(db, who.profile, Number(nt[1])));
    if (nt && nt[2] && req.method === 'PUT') return todoReply(pinNote(db, who.profile, Number(nt[1]), (await readJson(req)).pinned));

    if (!who.admin) return send(res, 403, { error: 'admin_required' });
    const by = who.admin.name;

    if (route === 'GET /api/screens') return send(res, 200, { screens: listScreens(db), current: currentId() });

    if (route === 'PUT /api/screens/kiosk') {
      const { on } = await readJson(req);
      if (typeof on !== 'boolean') return send(res, 422, { error: 'bad_value' });
      makeKiosk(db, session, on);
      audit(db, by, on ? 'Made a screen the kiosk' : 'Made the kiosk an ordinary screen');
      return send(res, 200, { screens: listScreens(db), current: currentId() });
    }

    const scr = path.match(/^\/api\/screens\/(\d{1,12})$/);
    if (scr && req.method === 'DELETE') {
      const target = db.prepare('SELECT rowid AS id, label, kind FROM sessions WHERE rowid = ?').get(Number(scr[1]));
      if (!target) return send(res, 404, { error: 'not_found' });
      signOutScreen(db, target.id);
      audit(db, by, `Signed out ${target.kind === 'kiosk' ? 'the kiosk' : target.label}`);
      return send(res, 200, { screens: listScreens(db), current: currentId() });
    }

    // The name at the top of every screen. Short, so it fits the menu on a phone.
    if (route === 'PUT /api/home') {
      const name = homeNameProblem((await readJson(req)).name);
      if (name.error) return send(res, 422, { error: name.error });
      setSetting(db, 'home_name', name.value);
      audit(db, by, `Named the home ${name.value}`);
      return send(res, 200, { homeName: name.value });
    }

    // The household's background, and its photo. The photo comes as JSON (base64) so the CSRF checks hold.
    if (route === 'PUT /api/display') {
      const body = await readJson(req);
      const problem = display.setHousehold(body);
      if (problem) return send(res, 422, { error: problem });
      audit(db, by, `Changed the household background to ${body.bg === 'gradient' ? `the ${body.grad} gradient` : { house: 'the live house', still: 'the still house' }[body.bg] ?? body.bg}`);
      tell('display');
      return send(res, 200, display.forProfile(who.profile));
    }
    if (route === 'PUT /api/display/photo') {
      const problem = display.savePhoto((await readJson(req, Math.ceil(PHOTO_MAX / 3) * 4 + 1024)).data);
      if (problem) return send(res, 422, { error: problem });
      audit(db, by, 'Changed the household background to a photo');
      tell('display');
      return send(res, 200, display.forProfile(who.profile));
    }
    if (route === 'DELETE /api/display/photo') {
      display.removePhoto();
      audit(db, by, 'Removed the background photo');
      tell('display');
      return send(res, 200, display.forProfile(who.profile));
    }

    // The layout editor. Saved whole, with the version it started from.
    if (route === 'PUT /api/layout') {
      const body = await readJson(req, 256 * 1024);
      const problem = layout.save(body.layout, body.version);
      if (problem) return send(res, problem === 'changed' ? 409 : 422, { error: problem });
      audit(db, by, 'Changed the layout');
      tell('layout');
      return send(res, 200, layout.read());
    }
    if (route === 'GET /api/layout/image') {
      const data = layout.image();
      if (!data) return send(res, 404, { error: 'not_found' });
      return send(res, 200, Buffer.from(data), { 'content-type': 'image/jpeg', 'cache-control': 'private, max-age=31536000, immutable' });
    }
    if (route === 'PUT /api/layout/image') {
      const jpeg = decodeJpeg((await readJson(req, Math.ceil(PHOTO_MAX / 3) * 4 + 1024)).data);
      if (!jpeg) return send(res, 422, { error: 'bad_photo' });
      layout.saveImage(jpeg);
      audit(db, by, 'Added a floor plan picture');
      return send(res, 200, layout.read());
    }
    if (route === 'DELETE /api/layout/image') {
      layout.removeImage();
      audit(db, by, 'Removed the floor plan picture');
      return send(res, 200, layout.read());
    }

    if (route === 'GET /api/vault') return send(res, 200, { locked: vault.locked });

    // The home's own app keys for Google and Microsoft. Saved sealed; only whether one is saved comes back.
    // google_web is the second Google key, a "Web application" client, for Google Tasks.
    const appRoute = path.match(/^\/api\/apps\/(google|microsoft|google_web)$/);
    if (appRoute) {
      const p = appRoute[1] === 'google_web' ? listLinks.providers.google : links.providers[appRoute[1]];
      const label = PROVIDER_NAME[appRoute[1]];
      if (req.method === 'GET') return send(res, 200, p.appStatus());
      if (req.method === 'PUT') {
        const problem = p.setApp(await readJson(req));
        if (problem) return send(res, problem === 'vault_locked' ? 503 : 422, { error: problem });
        audit(db, by, `Saved the ${label} app key`);
        return send(res, 200, p.appStatus());
      }
      if (req.method === 'DELETE') {
        p.removeApp();
        audit(db, by, `Removed the ${label} app key`);
        return send(res, 200, p.appStatus());
      }
    }

    // The recovery key restores saved keys after a disk dies. Shown only to an admin, on request, and logged.
    if (route === 'POST /api/vault/recovery') {
      if (vault.locked) return send(res, 503, { error: 'vault_locked' });
      audit(db, by, 'Viewed the recovery key');
      return send(res, 200, { recoveryKey: vault.recoveryKey() });
    }

    if (route === 'GET /api/audit') return send(res, 200, auditPage(db, Number(query.get('page'))));

    if (route === 'GET /api/weather/places') {
      const q = (query.get('q') ?? '').trim();
      if (q.length < 2 || q.length > 60) return send(res, 422, { error: 'bad_query' });
      try {
        return send(res, 200, { places: await weather.search(q) });
      } catch {
        return send(res, 502, { error: 'weather_unreachable' });
      }
    }

    if (route === 'PUT /api/weather') {
      const problem = await weather.set(await readJson(req));
      if (problem) return send(res, 422, { error: problem });
      audit(db, by, 'Changed the weather settings');
      return send(res, 200, weather.get());
    }

    if (route === 'POST /api/members') {
      const { error, member } = addMember(db, await readJson(req));
      if (error) return send(res, 422, { error });
      audit(db, by, `Added ${member.name} as ${ROLE_WORD[member.role]}`);
      return send(res, 201, { member, members: listMembers(db) });
    }

    // Adding devices (src/adddevice.js). Setup codes go to Home Assistant once and are never logged.
    if (path.startsWith('/api/adddevice')) {
      const ADD_STATUS = { not_found: 404, ha_down: 503, ha_timeout: 504, ha_refused: 502, ha_gone: 404, ha_not_admin: 403, matter_failed: 502 };
      const reply = (r, ok = 200) => (r.error ? send(res, ADD_STATUS[r.error] ?? 422, { error: r.error }) : send(res, ok, r));
      const flow = path.match(/^\/api\/adddevice\/flow\/([0-9a-f]{32})$/);
      const dev = path.match(/^\/api\/adddevice\/device\/([0-9a-f]{8,64})$/);
      try {
        if (route === 'GET /api/adddevice') return reply(await adder.ways());
        if (route === 'POST /api/adddevice/matter') {
          const r = await adder.matter((await readJson(req)).code);
          if (!r.error) audit(db, by, 'Added a Matter device');
          return reply(r);
        }
        if (route === 'POST /api/adddevice/zigbee') {
          const r = await adder.zigbee();
          if (!r.error) audit(db, by, 'Let new Zigbee devices join for 2 minutes');
          return reply(r);
        }
        if (flow) {
          const r = await adder.step(flow[1], req.method === 'POST' ? (await readJson(req)).answers : undefined);
          if (r.done) audit(db, by, `Added ${r.title || 'a device'} (${r.brand})`);
          return reply(r);
        }
        if (route === 'GET /api/adddevice/new') return reply(await adder.added());
        if (dev && req.method === 'PUT') {
          const r = await adder.place(dev[1], await readJson(req));
          if (!r.error) audit(db, by, `Named a new device ${r.name}`);
          return reply(r);
        }
      } catch (e) { return reply({ error: ADD_STATUS[e.code] ? e.code : 'ha_refused' }); }
      return send(res, 404, { error: 'not_found' });
    }

    // Presence links: a member's Home Assistant person and room tracker, and the kiosk's room.
    if (route === 'GET /api/presence/choices') return send(res, 200, presence.choices());
    const plink = path.match(/^\/api\/members\/(\d{1,9})\/presence$/);
    if (plink && req.method === 'PUT') {
      const m = getMember(db, Number(plink[1]));
      if (!m) return send(res, 404, { error: 'not_found' });
      const body = await readJson(req);
      const problem = presence.link(m.id, { person: body.person ?? null, roomSensor: body.roomSensor ?? null });
      if (problem) return send(res, 422, { error: problem });
      audit(db, by, body.person || body.roomSensor ? `Linked ${m.name} to Home Assistant for presence` : `Unlinked ${m.name} from presence`);
      return send(res, 200, {});
    }
    if (route === 'PUT /api/presence/kiosk') {
      const area = (await readJson(req)).area ?? null;
      const problem = presence.setKioskArea(area);
      if (problem) return send(res, 422, { error: problem });
      audit(db, by, area ? 'Set which room the kiosk is in' : 'Stopped the kiosk switching by itself');
      return send(res, 200, presence.choices());
    }

    // AI providers: the ordered list, keys (write-only), what the AI may see and use, the monthly limit.
    if (route === 'GET /api/ai') return send(res, 200, { ai: ai.status() });
    if (route === 'PUT /api/ai') {
      const r = ai.save(await readJson(req));
      if (r.error) return send(res, r.error === 'vault_locked' ? 503 : 422, { error: r.error });
      audit(db, by, 'Changed the AI settings');
      return send(res, 200, { ai: ai.status() });
    }
    const aiTest = path.match(/^\/api\/ai\/([0-9a-f]{12})\/test$/);
    if (aiTest && req.method === 'POST') {
      const r = await ai.test(aiTest[1]);
      return send(res, r.error ? (r.error === 'not_found' ? 404 : 422) : 200, { ...r, ai: ai.status() });
    }

    // Home Assistant: the address and token. The token is write-only.
    if (route === 'GET /api/ha') return send(res, 200, { ha: ha.status() });
    if (route === 'PUT /api/ha') {
      const body = await readJson(req);
      const r = await ha.save(body);
      if (r.error) return send(res, r.error === 'vault_locked' ? 503 : 422, { error: r.error });
      audit(db, by, `Linked Home Assistant at ${ha.status().url}${typeof body.token === 'string' && body.token.trim() ? ' with a new token' : ''}`);
      return send(res, 200, { ha: ha.status() });
    }
    if (route === 'DELETE /api/ha') {
      ha.remove();
      audit(db, by, 'Unlinked Home Assistant');
      return send(res, 200, { ha: ha.status() });
    }

    // Notices by email and Telegram: the home's mail server and bot, a test to yourself, and each member's
    // address and linked Telegram.
    if (route === 'GET /api/notify') return send(res, 200, { email: email.status(), telegram: telegram.status(), rules: rules(db), contacts: contacts(db) });
    if (route === 'PUT /api/notify/rules') {
      const problem = saveRules(db, await readJson(req));
      if (problem) return send(res, 422, { error: problem });
      const q = rules(db).quiet;
      audit(db, by, `Changed what goes where${q.on ? ` (quiet ${q.from}–${q.to})` : ''}`);
      return send(res, 200, { rules: rules(db) });
    }
    if (route === 'PUT /api/notify/telegram') {
      const body = await readJson(req);
      const r = await telegram.save(body);
      if (r.error) return send(res, r.error === 'vault_locked' ? 503 : 422, { error: r.error });
      audit(db, by, typeof body.token === 'string' && body.token.trim() ? `Set the Telegram bot @${telegram.status().bot}` : `Turned Telegram notices ${telegram.status().on ? 'on' : 'off'}`);
      return send(res, 200, { telegram: telegram.status(), contacts: contacts(db) });
    }
    if (route === 'DELETE /api/notify/telegram') {
      telegram.remove();
      audit(db, by, 'Removed the Telegram bot');
      return send(res, 200, { telegram: telegram.status(), contacts: contacts(db) });
    }
    if (route === 'POST /api/notify/telegram/test') {
      const r = await telegram.test(who.admin.id);
      if (!r.error) audit(db, by, 'Sent a test Telegram message to themselves');
      return send(res, r.error ? 422 : 200, { ...(r.error ? { error: r.error } : {}), telegram: telegram.status() });
    }
    const pushes = path.match(/^\/api\/members\/(\d{1,9})\/push$/);
    if (pushes && req.method === 'DELETE') {
      const target = getMember(db, Number(pushes[1]));
      if (!target) return send(res, 404, { error: 'not_found' });
      push.removeAll(target.id);
      audit(db, by, `Turned off phone notifications on all of ${target.name}’s devices`);
      return send(res, 200, { contacts: contacts(db) });
    }
    const tg = path.match(/^\/api\/members\/(\d{1,9})\/telegram$/);
    if (tg && (req.method === 'POST' || req.method === 'DELETE')) {
      const target = getMember(db, Number(tg[1]));
      if (!target) return send(res, 404, { error: 'not_found' });
      if (req.method === 'DELETE') {
        telegram.unlink(target.id);
        audit(db, by, `Unlinked ${target.name}’s Telegram`);
        return send(res, 200, { contacts: contacts(db) });
      }
      const r = telegram.startLink(target.id);
      if (r.error) return send(res, 422, { error: r.error });
      audit(db, by, `Made a Telegram link code for ${target.name}`);
      return send(res, 200, { link: r });
    }
    if (route === 'PUT /api/notify/email') {
      const problem = email.save(await readJson(req));
      if (problem) return send(res, problem === 'vault_locked' ? 503 : 422, { error: problem });
      audit(db, by, `Changed the email settings${email.status().on ? '' : ' (email off)'}`);
      return send(res, 200, { email: email.status() });
    }
    if (route === 'POST /api/notify/email/test') {
      const r = await email.test(db.prepare('SELECT email FROM members WHERE id = ?').get(who.admin.id)?.email);
      if (!r.error) audit(db, by, 'Sent a test email to themselves');
      return send(res, r.error ? 422 : 200, r.error ? { error: r.error, email: email.status() } : { email: email.status() });
    }
    const contact = path.match(/^\/api\/members\/(\d{1,9})\/contact$/);
    if (contact && req.method === 'PUT') {
      const target = getMember(db, Number(contact[1]));
      if (!target) return send(res, 404, { error: 'not_found' });
      const body = await readJson(req);
      const problem = setContact(db, target.id, body);
      if (problem) return send(res, problem === 'not_found' ? 404 : 422, { error: problem });
      audit(db, by, `Changed ${target.name}’s email for notices`);
      return send(res, 200, { contacts: contacts(db) });
    }

    const m = path.match(/^\/api\/members\/(\d{1,9})(?:(\/pin)|(\/passkeys))?$/);
    if (m) {
      const id = Number(m[1]);
      const before = getMember(db, id);
      if (!before) return send(res, 404, { error: 'not_found' });
      let error, line;
      if (!m[2] && !m[3] && req.method === 'PATCH') {
        const body = await readJson(req);
        const result = updateMember(db, id, { name: body.name, role: body.role });
        error = result.error;
        if (result.pinDropped) forgetMember(db, id);
        if (!error) {
          const after = result.member;
          line = [after.name !== before.name && `Renamed ${before.name} to ${after.name}`,
            after.role !== before.role && `Made ${after.name} ${ROLE_WORD[after.role]}`].filter(Boolean).join('. ');
        }
      } else if (!m[2] && !m[3] && req.method === 'DELETE') {
        error = removeMember(db, id, who.admin.id).error;
        line = `Removed ${before.name}`;
      } else if (m[3] && req.method === 'DELETE') {
        // Lost phone: an admin removes every passkey the member has, and the screens they signed in.
        db.prepare('DELETE FROM passkeys WHERE member_id = ?').run(id);
        forgetMember(db, id, token);
        line = `Removed all of ${before.name}’s passkeys`;
      } else if (m[2] && req.method === 'PUT') {
        // The member types their own new PIN on this screen; only allowed while they have none.
        error = await setPin(db, id, (await readJson(req)).next);
        line = `Set ${before.name}’s PIN`;
      } else if (m[2] && req.method === 'DELETE') {
        error = clearPin(db, id);
        if (!error) forgetMember(db, id, token);
        line = `Cleared ${before.name}’s PIN`;
      } else {
        return send(res, 405, { error: 'method_not_allowed' });
      }
      if (error) return send(res, error === 'not_found' ? 404 : 422, { error });
      if (line) audit(db, by, line);
      return send(res, 200, { members: listMembers(db) });
    }

    return send(res, 404, { error: 'not_found' });
  }

  const server = createServer(async (req, res) => {
    try {
      if (!hostAllowed(req.headers.host, allowedHosts)) return send(res, 421, { error: 'unknown_host' });
      const { pathname: path, searchParams } = new URL(req.url, 'http://x');
      if (path === '/oauth/google' && req.method === 'GET') return await signedInPage(res, listLinks.providers.google, searchParams);
      if (!path.startsWith('/api/')) {
        if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'method_not_allowed' });
        return await serveStatic(req, res, publicDir);
      }
      // Cross-site requests can't send a JSON content type without a preflight we never answer,
      // and a browser always names its origin, so these two checks stop CSRF alongside SameSite.
      if (req.method !== 'GET') {
        const origin = req.headers.origin;
        if (origin && (!URL.canParse(origin) || new URL(origin).host !== req.headers.host)) return send(res, 403, { error: 'bad_origin' });
        if (!(req.headers['content-type'] ?? '').startsWith('application/json')) return send(res, 415, { error: 'json_only' });
      }
      await api(req, res, path, searchParams);
    } catch (err) {
      if (!err.status) console.error(err);
      if (!res.headersSent) send(res, err.status ?? 500, { error: err.status ? err.message.replace(' ', '_') : 'server_error' });
    }
  });
  server.on('close', () => { ha.stop(); reminders.forEach(clearInterval); });
  return server;
}
