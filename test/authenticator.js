// A software passkey for tests: makes and uses credentials the way a phone would.
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';

const sha256 = (d) => createHash('sha256').update(d).digest();
const b64 = (b) => Buffer.from(b).toString('base64url');

export function cbor(v) {
  const head = (major, n) => {
    if (n < 24) return Buffer.from([(major << 5) | n]);
    if (n < 256) return Buffer.from([(major << 5) | 24, n]);
    const b = Buffer.alloc(3); b[0] = (major << 5) | 25; b.writeUInt16BE(n, 1); return b;
  };
  if (typeof v === 'number') return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (Buffer.isBuffer(v)) return Buffer.concat([head(2, v.length), v]);
  if (typeof v === 'string') { const b = Buffer.from(v); return Buffer.concat([head(3, b.length), b]); }
  if (v instanceof Map) return Buffer.concat([head(5, v.size), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x)])]);
  throw new Error('test cbor: unsupported');
}

export function createAuthenticator({ rpId, origin, kind = 'ec' }) {
  const { privateKey, publicKey } = kind === 'ed' ? generateKeyPairSync('ed25519') : generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const cose = kind === 'ed'
    ? new Map([[1, 1], [3, -8], [-1, 6], [-2, Buffer.from(jwk.x, 'base64url')]])
    : new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, 'base64url')], [-3, Buffer.from(jwk.y, 'base64url')]]);
  const id = randomBytes(32);
  let counter = 0;
  const client = (type, challenge, o = origin) => Buffer.from(JSON.stringify({ type, challenge, origin: o, crossOrigin: false }));
  const authData = (flags, extra = Buffer.alloc(0), rp = rpId) => {
    const c = Buffer.alloc(4); c.writeUInt32BE(counter);
    return Buffer.concat([sha256(rp), Buffer.from([flags]), c, extra]);
  };
  return {
    id: b64(id),
    create(options, { flags = 0x45, origin: o, rpId: rp } = {}) {
      const len = Buffer.alloc(2); len.writeUInt16BE(id.length);
      const data = authData(flags, Buffer.concat([Buffer.alloc(16), len, id, cbor(cose)]), rp);
      const att = cbor(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', data]]));
      return { id: b64(id), rawId: b64(id), type: 'public-key', response: { clientDataJSON: b64(client('webauthn.create', options.challenge, o)), attestationObject: b64(att) } };
    },
    get(options, { flags = 0x05, bump = 1, origin: o, tamper = false } = {}) {
      counter += bump;
      const data = authData(flags);
      const cd = client('webauthn.get', options.challenge, o);
      const sig = sign(kind === 'ed' ? null : 'sha256', Buffer.concat([data, sha256(cd)]), privateKey);
      if (tamper) sig[sig.length - 1] ^= 1;
      return { id: b64(id), rawId: b64(id), type: 'public-key', response: { clientDataJSON: b64(cd), authenticatorData: b64(data), signature: b64(sig), userHandle: '' } };
    },
    setCounter(n) { counter = n; },
  };
}
