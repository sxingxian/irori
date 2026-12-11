import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { cleanLink, cleanTel, qrSvg, telUri } from '../src/qr.js';

test('the vendored QR encoder is the release it claims to be', () => {
  // From the npm tarball qrcode-generator@2.0.4 (sha512 integrity checked when vendored), dist/qrcode.mjs.
  const sum = createHash('sha256').update(readFileSync(new URL('../src/vendor/qrcode-generator-2.0.4/qrcode.mjs', import.meta.url))).digest('hex');
  assert.equal(sum, 'ea91d7118a5395289170da848b7c6758b996163bfbccf312591ab65a4911b7c0');
});

test('only phone numbers and https links get a code', () => {
  assert.equal(cleanTel(''), '');
  assert.equal(cleanTel(' +65 6123  4567 '), '+65 6123 4567');
  assert.equal(telUri('+65 (6123) 45-67'), 'tel:+6561234567');
  for (const bad of ['12345', '1'.repeat(16), 'call me', '+65 6123 4567;x', 42]) assert.equal(cleanTel(bad), null, String(bad));
  assert.equal(cleanLink('example.com/manual'), 'https://example.com/manual');
  assert.equal(cleanLink('https://exаmple.com'), 'https://xn--exmple-4nf.com/', 'a lookalike shows as punycode');
  for (const bad of ['http://example.com', 'javascript:alert(1)', 'https://user:pw@example.com', 'https://localhost', 'data:text/html,x', `https://a.com/${'x'.repeat(300)}`]) assert.equal(cleanLink(bad), null, bad);
});

test('a code is plain SVG with a white margin and the three finder squares', () => {
  const svg = qrSvg('tel:+6561234567');
  const size = Number(svg.match(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 (\d+) \1"/)?.[1]), n = size - 4;
  assert.ok(n >= 21 && (n - 21) % 4 === 0, 'a whole QR version, plus a margin of 2 each side');
  assert.ok(!/script|on\w+=|href/i.test(svg));
  const end = n + 1; // the last module, counting the margin
  for (const [x, y] of [[2, 2], [8, 2], [2, 8], [end - 6, 2], [end, 2], [2, end - 6], [2, end]]) assert.ok(svg.includes(`M${x} ${y}h1v1h-1z`), `${x},${y}`);
});
