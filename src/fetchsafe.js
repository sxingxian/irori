// Fetching a link someone pasted, without letting that link reach inside the home.
// A pasted URL could point at the router, Home Assistant or the hub itself (SSRF). So: https only,
// no passwords in the link, and every address the name resolves to must be on the public internet,
// checked at connect time so a DNS answer can't change between the check and the request.
import { request } from 'node:https';
import { lookup } from 'node:dns';
import { BlockList, isIP } from 'node:net';

const blocked = new BlockList();
for (const [net, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]]) blocked.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [['::', 127], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001::', 32], ['2001:db8::', 32], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]]) blocked.addSubnet(net, bits, 'ipv6');

// IPv4 written as IPv6 (::ffff:10.0.0.1) is judged as the IPv4 address it is.
export function isPublicAddress(ip) {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip ?? '');
  if (mapped) return isPublicAddress(mapped[1]);
  if (/^::ffff:/i.test(ip ?? '')) return false;
  const v = isIP(ip);
  return v !== 0 && !blocked.check(ip, v === 6 ? 'ipv6' : 'ipv4');
}

// Turns what people paste (webcal://, https://) into a URL we are willing to fetch, or null.
export function cleanLink(raw) {
  if (typeof raw !== 'string' || raw.length > 2000) return null;
  const text = raw.trim().replace(/^webcals?:\/\//i, 'https://');
  if (!URL.canParse(text)) return null;
  const url = new URL(text);
  if (url.protocol !== 'https:' || url.username || url.password || !url.hostname) return null;
  if (url.port && url.port !== '443') return null;
  const host = url.hostname.replace(/^\[(.*)\]$/, '$1');
  if (isIP(host) && !isPublicAddress(host)) return null;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.ts.net') || !host.includes('.')) return null;
  return url.href;
}

function publicLookup(hostname, options, done) {
  lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return done(err);
    const ok = addresses.filter((a) => isPublicAddress(a.address));
    if (!ok.length) return done(Object.assign(new Error('private address'), { code: 'PRIVATE_ADDRESS' }));
    if (options.all) return done(null, ok);
    done(null, ok[0].address, ok[0].family);
  });
}

function once(href, { etag, maxBytes, timeoutMs, accept }) {
  return new Promise((resolve, reject) => {
    const req = request(href, {
      lookup: publicLookup,
      headers: { accept, 'user-agent': 'irori-hub', ...(etag ? { 'if-none-match': etag } : {}) },
      timeout: timeoutMs,
    }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode)) { res.resume(); return resolve({ redirect: res.headers.location }); }
      if (res.statusCode === 304) { res.resume(); return resolve({ notModified: true, etag }); }
      if (res.statusCode !== 200) { res.resume(); return reject(Object.assign(new Error(`status ${res.statusCode}`), { code: 'BAD_STATUS', status: res.statusCode })); }
      if (Number(res.headers['content-length']) > maxBytes) { res.destroy(); return reject(Object.assign(new Error('too large'), { code: 'TOO_LARGE' })); }
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > maxBytes) { res.destroy(); reject(Object.assign(new Error('too large'), { code: 'TOO_LARGE' })); } else chunks.push(c);
      });
      res.on('end', () => resolve({ text: Buffer.concat(chunks).toString('utf8'), etag: res.headers.etag ?? null }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })));
    req.on('error', reject);
    req.end();
  });
}

// Follows up to 3 redirects, each one checked like the first link.
export async function fetchText(link, { etag = null, maxBytes = 2 * 1024 * 1024, timeoutMs = 10_000, accept = 'text/calendar, text/plain;q=0.5' } = {}) {
  let href = cleanLink(link);
  for (let hop = 0; hop < 4; hop++) {
    if (!href) throw Object.assign(new Error('link not allowed'), { code: 'BAD_LINK' });
    const r = await once(href, { etag, maxBytes, timeoutMs, accept });
    if (!r.redirect) return r;
    href = URL.canParse(r.redirect, href) ? cleanLink(new URL(r.redirect, href).href) : null;
  }
  throw Object.assign(new Error('too many redirects'), { code: 'REDIRECTS' });
}
