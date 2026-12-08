import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import tls from 'node:tls';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { openDb } from '../src/db.js';
import { createVault } from '../src/vault.js';
import { notify } from '../src/notify.js';
import { createEmail, setContact } from '../src/email.js';
import { message, sendMail } from '../src/smtp.js';

// A stand-in mail server with a test certificate made for "localhost" only (test/fixtures, test use only).
const cert = readFileSync(new URL('./fixtures/smtp-test-cert.pem', import.meta.url));
const key = readFileSync(new URL('./fixtures/smtp-test-key.pem', import.meta.url));

function fakeServer({ starttls = true, password = 'app-pass' } = {}) {
  const got = { lines: [], data: '', tls: false };
  const conns = new Set();
  const server = net.createServer((plain) => {
    let s = plain, buf = '', inData = false, secure = false;
    conns.add(plain);
    const say = (l) => s.write(`${l}\r\n`);
    const onLine = (line) => {
      got.lines.push(line);
      if (inData) { if (line === '.') { inData = false; say('250 queued'); } else got.data += `${line}\n`; return; }
      const cmd = line.split(' ')[0].toUpperCase();
      if (cmd === 'EHLO') { say('250-hello'); if (starttls && !secure) say('250-STARTTLS'); say('250 AUTH PLAIN LOGIN'); }
      else if (cmd === 'STARTTLS') {
        say('220 go');
        plain.removeAllListeners('data');
        s = new tls.TLSSocket(plain, { isServer: true, cert, key });
        got.tls = secure = true;
        s.on('error', () => {});
        s.on('data', feed);
      } else if (cmd === 'AUTH') {
        const [, user, pass] = Buffer.from(line.split(' ')[2], 'base64').toString().split('\0');
        say(user === 'home@example.com' && pass === password ? '235 ok' : '535 no');
      } else if (cmd === 'MAIL' || cmd === 'RCPT') say('250 ok');
      else if (cmd === 'DATA') { inData = true; say('354 go'); }
      else if (cmd === 'QUIT') { say('221 bye'); s.end(); }
      else say('500 what');
    };
    const feed = (d) => { buf += d; let i; while ((i = buf.indexOf('\r\n')) >= 0) { onLine(buf.slice(0, i)); buf = buf.slice(i + 2); } };
    plain.on('data', feed);
    plain.on('error', () => {});
    say('220 fake');
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, got, close: () => { for (const c of conns) c.destroy(); server.close(); } })));
}
const mail = (port, extra = {}) => ({ host: 'localhost', port, user: 'home@example.com', pass: 'app-pass', from: 'home@example.com', to: 'sam@example.com', subject: 'Wrong PIN 5 times', text: 'Every keypad paused.\n.Hidden?', ca: cert, ...extra });

test('mail goes only over STARTTLS, with the server’s certificate checked', async () => {
  const s = await fakeServer();
  await sendMail(mail(s.port));
  assert.ok(s.got.tls);
  const auth = s.got.lines.findIndex((l) => l.startsWith('AUTH'));
  assert.ok(auth > s.got.lines.indexOf('STARTTLS'), 'the password is only sent after TLS starts');
  assert.match(s.got.data, /Content-Transfer-Encoding: base64/);
  const body = Buffer.from(s.got.data.split('\n\n')[1].replace(/\s/g, ''), 'base64').toString();
  assert.equal(body, 'Every keypad paused.\r\n.Hidden?');
  await assert.rejects(sendMail(mail(s.port, { ca: undefined })), { code: 'smtp_bad_certificate' }, 'an unknown certificate is refused');
  await assert.rejects(sendMail(mail(s.port, { pass: 'wrong' })), { code: 'smtp_auth_failed' });
  s.close();
  const bare = await fakeServer({ starttls: false });
  await assert.rejects(sendMail(mail(bare.port)), { code: 'smtp_no_tls' });
  assert.ok(!bare.got.lines.some((l) => l.startsWith('AUTH')), 'no password sent in the clear');
  bare.close();
});

test('headers can’t be broken into, and non-English subjects are encoded', () => {
  const m = message({ from: 'home@example.com', to: 'a@example.com', subject: 'Hi\r\nBcc: evil@example.com', text: 'x' });
  assert.ok(!/^Bcc:/m.test(m));
  assert.match(message({ from: 'home@example.com', to: 'a@example.com', subject: '温度 alert', text: 'x' }), /Subject: =\?UTF-8\?B\?/);
  assert.rejects(sendMail({ ...mail(1), to: 'a@example.com>\r\nRCPT TO:<b@example.com' }), { code: 'bad_email' });
});

test('new notices are emailed to who they’re for, repeats are not, and the password stays sealed', async () => {
  const db = openDb(':memory:');
  const vault = createVault(db, randomBytes(32));
  db.prepare("INSERT INTO members (id, name, role, created_at) VALUES (1, 'Alex', 'admin', 0), (2, 'Sam', 'adult', 0), (3, 'Kit', 'child', 0)").run();
  const sent = [];
  const email = createEmail(db, vault, { send: async (m) => { sent.push(m); }, homeName: () => 'Tan home' });
  assert.equal(email.save({ host: 'smtp.example.com', port: 587, user: 'home@example.com', from: 'not-an-address', password: 'p' }), 'bad_email');
  assert.equal(email.save({ host: 'smtp.example.com', port: 587, user: 'home@example.com', from: 'home@example.com', password: 'app-pass-1234', on: true }), null);
  assert.equal(email.status().passwordEnd, '1234');
  assert.ok(!JSON.stringify(email.status()).includes('app-pass'), 'the password never goes back to a screen');
  assert.equal(email.save({ host: 'smtp.example.com', port: 587, user: 'home@example.com', from: 'home@example.com', on: true }), null);
  assert.equal(vault.get('smtp_password'), 'app-pass-1234', 'left empty, the saved password stays');

  assert.equal(setContact(db, 2, { email: 'bad', notifyEmail: true }), 'bad_email');
  setContact(db, 1, { email: 'alex@example.com', notifyEmail: true });
  setContact(db, 2, { email: 'sam@example.com', notifyEmail: true });
  setContact(db, 3, { email: 'kit@example.com', notifyEmail: false });
  notify(db, { kind: 'lockout', title: 'Wrong PIN 5 times', to: 'admins', level: 'alert', key: 'lockout' });
  notify(db, { kind: 'lockout', title: 'Wrong PIN 5 times', to: 'admins', level: 'alert', key: 'lockout' });
  notify(db, { kind: 't', title: 'Bins out', to: 'everyone' });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(sent.map((m) => [m.to, m.subject]), [
    ['alex@example.com', 'Tan home: Alert: Wrong PIN 5 times'],
    ['alex@example.com', 'Tan home: Bins out'],
    ['sam@example.com', 'Tan home: Bins out'],
  ], 'Kit turned email off; the repeat lockout was merged, not sent');
  assert.equal(sent[0].pass, 'app-pass-1234');
  email.save({ host: 'smtp.example.com', port: 587, user: 'home@example.com', from: 'home@example.com', on: false });
  notify(db, { kind: 't', title: 'Quiet', to: 'everyone' });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(sent.length, 3, 'email off sends nothing');
});
