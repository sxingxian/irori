import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeCbor, verifyLogin, verifyRegistration } from '../src/webauthn.js';
import { cbor, createAuthenticator } from './authenticator.js';

const rp = { rpId: 'hub.tail1.ts.net', origin: 'https://hub.tail1.ts.net' };
const challenge = 'c2FtcGxlLWNoYWxsZW5nZS0xMjM0NTY3ODkwMTIzNDU2';

for (const kind of ['ec', 'ed']) {
  test(`a ${kind} passkey registers and signs in`, () => {
    const a = createAuthenticator({ ...rp, kind });
    const stored = verifyRegistration(a.create({ challenge }), { ...rp, challenge });
    assert.equal(stored.id, a.id);
    const counter = verifyLogin(a.get({ challenge }), stored, { ...rp, challenge });
    assert.equal(counter, 1);
  });
}

test('registration refuses the wrong challenge, origin, RP or no user verification', () => {
  const a = createAuthenticator(rp);
  assert.throws(() => verifyRegistration(a.create({ challenge: 'other' }), { ...rp, challenge }), /challenge/);
  assert.throws(() => verifyRegistration(a.create({ challenge }, { origin: 'https://evil.example' }), { ...rp, challenge }), /origin/);
  assert.throws(() => verifyRegistration(a.create({ challenge }, { rpId: 'evil.example' }), { ...rp, challenge }), /RP ID/);
  assert.throws(() => verifyRegistration(a.create({ challenge }, { flags: 0x41 }), { ...rp, challenge }), /not verified/);
  assert.throws(() => verifyRegistration({ id: 'x', response: { clientDataJSON: '!!' } }, { ...rp, challenge }), /bad field/);
});

test('sign-in refuses a bad signature, a phishing origin and a counter that goes back', () => {
  const a = createAuthenticator(rp);
  const stored = verifyRegistration(a.create({ challenge }), { ...rp, challenge });
  assert.throws(() => verifyLogin(a.get({ challenge }, { tamper: true }), stored, { ...rp, challenge }), /signature/);
  assert.throws(() => verifyLogin(a.get({ challenge }, { origin: 'https://hub.tail1.ts.net.evil.example' }), stored, { ...rp, challenge }), /origin/);
  assert.throws(() => verifyLogin(a.get({ challenge }, { flags: 0x01 }), stored, { ...rp, challenge }), /not verified/);
  stored.counter = verifyLogin(a.get({ challenge }), stored, { ...rp, challenge });
  a.setCounter(0);
  assert.throws(() => verifyLogin(a.get({ challenge }, { bump: 0 }), stored, { ...rp, challenge }), /counter/, 'a clone replays an old counter');
});

test('the CBOR reader refuses what a passkey never sends', () => {
  assert.deepEqual(decodeCbor(cbor(new Map([[1, 'a'], [-2, Buffer.from([1])]]))).value, new Map([[1, 'a'], [-2, Buffer.from([1])]]));
  for (const bad of [[0x9f], [0xc0, 0], [0xf9, 0, 0], [0x5a, 0xff, 0xff, 0xff, 0xff], [0x18]]) {
    assert.throws(() => decodeCbor(Buffer.from(bad)), /cbor/, Buffer.from(bad).toString('hex'));
  }
  let deep = Buffer.from([0]);
  for (let i = 0; i < 20; i++) deep = Buffer.concat([Buffer.from([0x81]), deep]);
  assert.throws(() => decodeCbor(deep), /too deep/);
});
