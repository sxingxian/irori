// Passkeys (WebAuthn), checked with node:crypto alone. irori asks for no attestation, so a
// registration is trusted because the person proved who they are first (PIN or pairing code),
// not because of who made their authenticator. Every check the spec requires of a relying party
// for that case is here: type, challenge, origin, RP ID hash, user present and verified,
// algorithm, signature and the signature counter.
import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const sha256 = (data) => createHash('sha256').update(data).digest();
const ALGS = [-7, -8, -257]; // ES256, Ed25519, RS256: what phones, laptops and keys use today

// A small CBOR reader: just what attestation objects and COSE keys contain.
// Refuses indefinite lengths, tags and floats, which a valid passkey never sends.
export function decodeCbor(buf) {
  let pos = 0;
  const need = (n) => { if (pos + n > buf.length) throw new Error('cbor: short'); };
  const uint = (info) => {
    if (info < 24) return info;
    const size = { 24: 1, 25: 2, 26: 4, 27: 8 }[info];
    if (!size) throw new Error('cbor: unsupported length');
    need(size);
    const n = size === 8 ? Number(buf.readBigUInt64BE(pos)) : buf.readUIntBE(pos, size);
    pos += size;
    if (!Number.isSafeInteger(n)) throw new Error('cbor: too big');
    return n;
  };
  const item = (depth) => {
    if (depth > 8) throw new Error('cbor: too deep');
    need(1);
    const head = buf[pos++], major = head >> 5, info = head & 31;
    if (major === 7) {
      if (info === 20) return false;
      if (info === 21) return true;
      if (info === 22) return null;
      throw new Error('cbor: unsupported simple');
    }
    const n = uint(info);
    switch (major) {
      case 0: return n;
      case 1: return -1 - n;
      case 2: need(n); pos += n; return buf.subarray(pos - n, pos);
      case 3: need(n); pos += n; return buf.toString('utf8', pos - n, pos);
      case 4: return Array.from({ length: n }, () => item(depth + 1));
      case 5: {
        const map = new Map();
        for (let i = 0; i < n; i++) { const k = item(depth + 1); map.set(k, item(depth + 1)); }
        return map;
      }
      default: throw new Error('cbor: unsupported type');
    }
  };
  const value = item(0);
  return { value, length: pos };
}

// COSE public key → a node KeyObject. Only the three algorithms offered at registration.
function coseToKey(cose) {
  const kty = cose.get(1), alg = cose.get(3);
  if (alg === -7 && kty === 2 && cose.get(-1) === 1) {
    return createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: b64url(cose.get(-2)), y: b64url(cose.get(-3)) }, format: 'jwk' });
  }
  if (alg === -8 && kty === 1 && cose.get(-1) === 6) {
    return createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: b64url(cose.get(-2)) }, format: 'jwk' });
  }
  if (alg === -257 && kty === 3) {
    const key = createPublicKey({ key: { kty: 'RSA', n: b64url(cose.get(-1)), e: b64url(cose.get(-2)) }, format: 'jwk' });
    if (key.asymmetricKeyDetails.modulusLength < 2048) throw new Error('weak RSA key');
    return key;
  }
  throw new Error('unsupported key');
}

function parseAuthData(data, withCredential) {
  if (data.length < 37) throw new Error('short authenticator data');
  const out = { rpIdHash: data.subarray(0, 32), flags: data[32], counter: data.readUInt32BE(33) };
  if (withCredential) {
    if (!(out.flags & 0x40) || data.length < 55) throw new Error('no credential');
    const len = data.readUInt16BE(53);
    if (len < 16 || len > 1023 || data.length < 55 + len) throw new Error('bad credential id');
    out.credentialId = data.subarray(55, 55 + len);
    const cose = decodeCbor(data.subarray(55 + len));
    out.cose = cose.value;
  }
  return out;
}

function checkClient(clientDataJSON, type, challenge, origin) {
  let client;
  try { client = JSON.parse(Buffer.from(clientDataJSON).toString('utf8')); } catch { throw new Error('bad client data'); }
  if (client.type !== type) throw new Error('wrong type');
  if (client.challenge !== challenge) throw new Error('wrong challenge');
  if (client.origin !== origin) throw new Error('wrong origin');
  if (client.crossOrigin === true) throw new Error('cross origin');
}

function checkFlags(auth, rpId) {
  if (!sha256(rpId).equals(auth.rpIdHash)) throw new Error('wrong RP ID');
  if (!(auth.flags & 0x01)) throw new Error('user not present');
  if (!(auth.flags & 0x04)) throw new Error('user not verified');
}

const bytes = (s, max = 4096) => {
  if (typeof s !== 'string' || s.length > max || !/^[A-Za-z0-9_-]*$/.test(s)) throw new Error('bad field');
  return Buffer.from(s, 'base64url');
};

// What the browser needs to make a passkey. Discoverable, so signing in needs no user name typed.
export function registrationOptions({ rpId, rpName, userId, userName, challenge, exclude = [] }) {
  return {
    rp: { id: rpId, name: rpName },
    user: { id: userId, name: userName, displayName: userName },
    challenge,
    pubKeyCredParams: ALGS.map((alg) => ({ type: 'public-key', alg })),
    timeout: 120_000,
    attestation: 'none',
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    excludeCredentials: exclude.map((id) => ({ type: 'public-key', id })),
  };
}

export function loginOptions({ rpId, challenge }) {
  return { rpId, challenge, timeout: 120_000, userVerification: 'required', allowCredentials: [] };
}

// Returns { id, publicKey (SPKI, base64), counter } for storage, or throws.
export function verifyRegistration(cred, { challenge, origin, rpId }) {
  const r = cred?.response;
  checkClient(bytes(r?.clientDataJSON), 'webauthn.create', challenge, origin);
  const att = decodeCbor(bytes(r?.attestationObject, 16384)).value;
  if (!(att instanceof Map) || !Buffer.isBuffer(att.get('authData'))) throw new Error('bad attestation');
  const auth = parseAuthData(att.get('authData'), true);
  checkFlags(auth, rpId);
  if (b64url(auth.credentialId) !== cred.id) throw new Error('id mismatch');
  const key = coseToKey(auth.cose);
  return { id: cred.id, publicKey: key.export({ type: 'spki', format: 'der' }).toString('base64'), counter: auth.counter };
}

// Returns the new counter, or throws. A counter that goes backwards means a cloned key.
export function verifyLogin(cred, stored, { challenge, origin, rpId }) {
  const r = cred?.response;
  const clientData = bytes(r?.clientDataJSON);
  checkClient(clientData, 'webauthn.get', challenge, origin);
  const authData = bytes(r?.authenticatorData);
  const auth = parseAuthData(authData, false);
  checkFlags(auth, rpId);
  const key = createPublicKey({ key: Buffer.from(stored.publicKey, 'base64'), format: 'der', type: 'spki' });
  const algo = key.asymmetricKeyType === 'ed25519' ? null : 'sha256';
  if (!verify(algo, Buffer.concat([authData, sha256(clientData)]), key, bytes(r?.signature))) throw new Error('bad signature');
  if ((auth.counter || stored.counter) && auth.counter <= stored.counter) throw new Error('counter went back');
  return auth.counter;
}

// Challenges live in memory for two minutes and work once. A hub restart simply asks again.
export function createChallenges(ttl = 120_000) {
  const live = new Map();
  return {
    issue(data) {
      const now = Date.now();
      for (const [k, v] of live) if (v.until < now) live.delete(k);
      // shortcut: one shared cap; someone on the home network could keep it full for two minutes at a time.
      if (live.size > 500) throw Object.assign(new Error('busy'), { status: 429 });
      const challenge = b64url(randomBytes(32));
      live.set(challenge, { ...data, until: now + ttl });
      return challenge;
    },
    take(challenge) {
      const v = typeof challenge === 'string' ? live.get(challenge) : undefined;
      if (!v) return null;
      live.delete(challenge);
      return v.until >= Date.now() ? v : null;
    },
  };
}

// The challenge the browser signed, read back from its client data so the hub can look it up.
export function challengeOf(cred) {
  try { return JSON.parse(bytes(cred?.response?.clientDataJSON).toString('utf8')).challenge; } catch { return null; }
}
