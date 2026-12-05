import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { extname, join, resolve, sep } from 'node:path';
import { checkPin, changePin, createSession, deleteSession, hasSession, isDefaultPin, SESSION_MS } from './auth.js';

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

async function readJson(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw Object.assign(new Error('too large'), { status: 413 });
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
    // shortcut: no-cache on everything (browser revalidates); add hashed file names if the Pi gets slow.
    send(res, 200, data, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-cache' });
  } catch {
    send(res, 404, { error: 'not_found' });
  }
}

export function createHub({ db, weather, publicDir, allowedHosts = [] }) {
  publicDir = resolve(publicDir);

  async function api(req, res, path, query) {
    const token = readCookie(req);
    const signedIn = hasSession(db, token);
    const route = `${req.method} ${path}`;

    if (route === 'GET /api/me') return send(res, 200, { signedIn, mustChangePin: signedIn && isDefaultPin(db) });

    if (route === 'POST /api/session') {
      const result = await checkPin(db, (await readJson(req)).pin);
      if (!result.ok) return pinFailure(res, result);
      return send(res, 200, { mustChangePin: isDefaultPin(db) }, { 'set-cookie': sessionCookie(req, createSession(db), SESSION_MS / 1000) });
    }

    if (route === 'DELETE /api/session') {
      deleteSession(db, token);
      return send(res, 204, '', { 'set-cookie': sessionCookie(req, '', 0) });
    }

    if (!signedIn) return send(res, 401, { error: 'signed_out' });

    if (route === 'PUT /api/pin') {
      const { current, next } = await readJson(req);
      const result = await checkPin(db, current);
      if (!result.ok) return pinFailure(res, result);
      const problem = await changePin(db, next);
      if (problem) return send(res, 422, { error: problem });
      return send(res, 200, { mustChangePin: false }, { 'set-cookie': sessionCookie(req, createSession(db), SESSION_MS / 1000) });
    }

    // Every route added below this line is closed until the setup PIN has been changed.
    if (isDefaultPin(db)) return send(res, 403, { error: 'pin_change_required' });

    if (route === 'GET /api/weather') return send(res, 200, weather.get());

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
      return send(res, 200, weather.get());
    }

    return send(res, 404, { error: 'not_found' });
  }

  return createServer(async (req, res) => {
    try {
      if (!hostAllowed(req.headers.host, allowedHosts)) return send(res, 421, { error: 'unknown_host' });
      const { pathname: path, searchParams } = new URL(req.url, 'http://x');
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
}
