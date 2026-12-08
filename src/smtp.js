// Sending one email through the home's own mail provider, with no library. Encrypted connections only:
// port 465 is TLS from the first byte; any other port must offer STARTTLS, or nothing is sent. The
// provider's certificate is always checked. The password is used for this one connection and never logged.
import net from 'node:net';
import tls from 'node:tls';
import { randomBytes } from 'node:crypto';

const fail = (code, detail) => Object.assign(new Error(detail ?? code), { code });
export const EMAIL = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
export const HOST = /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;

// Reads whole replies ("250-..." lines then "250 ...") from whichever socket is current.
function replies(socket) {
  let buf = '', waiting = null, broken = null;
  const lines = [];
  const pump = () => {
    let i;
    while ((i = buf.indexOf('\r\n')) >= 0) {
      lines.push(buf.slice(0, i)); buf = buf.slice(i + 2);
      const last = lines.at(-1);
      if (/^\d{3} /.test(last) || /^\d{3}$/.test(last)) {
        const all = lines.splice(0);
        const w = waiting; waiting = null;
        w?.resolve({ code: Number(last.slice(0, 3)), lines: all.map((l) => l.slice(4)) });
      }
    }
    if (buf.length > 64_000) { broken = fail('smtp_failed', 'reply too long'); waiting?.reject(broken); }
  };
  const attach = (s) => {
    s.setEncoding('utf8');
    s.on('data', (d) => { buf += d; pump(); });
    s.on('error', (e) => { broken = fail(e.code === 'ERR_TLS_CERT_ALTNAME_INVALID' || /certificate/i.test(e.message) ? 'smtp_bad_certificate' : 'smtp_unreachable', e.message); waiting?.reject(broken); });
    s.on('close', () => { broken ??= fail('smtp_unreachable', 'closed'); waiting?.reject(broken); });
  };
  attach(socket);
  return {
    attach,
    next: () => (broken ? Promise.reject(broken) : new Promise((resolve, reject) => { waiting = { resolve, reject }; pump(); })),
    detach: (s) => { s.removeAllListeners('data'); s.removeAllListeners('close'); s.removeAllListeners('error'); s.on('error', () => {}); },
  };
}

const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
const header = (s) => String(s).replace(/[\r\n]+/g, ' ').slice(0, 300);
// Non-ASCII subjects as RFC 2047 encoded words.
const subjectOf = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${b64(s)}?=`);

export function message({ from, to, subject, text, now = new Date() }) {
  const body = b64(String(text).replace(/\r?\n/g, '\r\n')).replace(/.{1,76}/g, '$&\r\n');
  return [
    `From: ${header(from)}`, `To: ${header(to)}`, `Subject: ${subjectOf(header(subject))}`, `Date: ${now.toUTCString()}`,
    `Message-ID: <${randomBytes(12).toString('hex')}@irori.local>`, 'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', 'Auto-Submitted: auto-generated', '', body,
  ].join('\r\n');
}

// ca is only for tests, which talk to a stand-in server with its own certificate.
export async function sendMail({ host, port, user, pass, from, to, subject, text, timeout = 20_000, ca }) {
  if (!HOST.test(host ?? '') || !Number.isInteger(port) || port < 1 || port > 65535) throw fail('smtp_bad_server');
  if (!EMAIL.test(from ?? '') || !EMAIL.test(to ?? '')) throw fail('bad_email');
  const opts = { host, port, servername: net.isIP(host) ? undefined : host, ca, minVersion: 'TLSv1.2' };
  let socket = port === 465 ? tls.connect(opts) : net.connect({ host, port });
  socket.setTimeout(timeout, () => socket.destroy(fail('smtp_unreachable', 'timed out')));
  const r = replies(socket);
  const say = async (line, ok) => {
    if (line !== null) socket.write(`${line}\r\n`);
    const got = await r.next();
    if (!ok.includes(got.code)) throw fail(got.code === 535 || got.code === 534 ? 'smtp_auth_failed' : got.code >= 550 && got.code < 560 ? 'smtp_refused' : 'smtp_failed', `${got.code}`);
    return got;
  };
  try {
    await say(null, [220]);
    let ehlo = await say('EHLO irori.local', [250]);
    if (port !== 465) {
      if (!ehlo.lines.some((l) => /^STARTTLS\b/i.test(l))) throw fail('smtp_no_tls');
      await say('STARTTLS', [220]);
      r.detach(socket);
      const plain = socket;
      socket = await new Promise((resolve, reject) => {
        const s = tls.connect({ ...opts, socket: plain }, () => resolve(s));
        s.once('error', (e) => reject(fail(/certificate|altname/i.test(e.message) ? 'smtp_bad_certificate' : 'smtp_unreachable', e.message)));
      });
      socket.setTimeout(timeout, () => socket.destroy(fail('smtp_unreachable', 'timed out')));
      r.attach(socket);
      ehlo = await say('EHLO irori.local', [250]);
    }
    if (user) {
      const auth = ehlo.lines.find((l) => /^AUTH\b/i.test(l)) ?? '';
      if (/\bPLAIN\b/i.test(auth)) await say(`AUTH PLAIN ${b64(`\0${user}\0${pass ?? ''}`)}`, [235]);
      else if (/\bLOGIN\b/i.test(auth)) { await say('AUTH LOGIN', [334]); await say(b64(user), [334]); await say(b64(pass ?? ''), [235]); }
      else throw fail('smtp_auth_failed', 'no PLAIN or LOGIN');
    }
    await say(`MAIL FROM:<${from}>`, [250]);
    await say(`RCPT TO:<${to}>`, [250, 251]);
    await say('DATA', [354]);
    // A line that starts with a dot gets a second one, so it can't end the message early.
    await say(`${message({ from, to, subject, text }).replace(/^\./gm, '..')}\r\n.`, [250]);
    socket.write('QUIT\r\n');
  } finally {
    socket.end();
  }
}
