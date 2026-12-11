// QR codes for an upkeep item's phone number and link, drawn on the hub as plain SVG: nothing leaves the
// house to make them. The encoder is qrcode-generator 2.0.4 (MIT, Kazuhiko Arase), vendored and pinned by a test.
import qrcode from './vendor/qrcode-generator-2.0.4/qrcode.mjs';

const QUIET = 2; // modules of white around the code, so cameras find its edges

// Only phone numbers (6 to 15 digits) and https links get a code. '' when empty, null when refused.
export function cleanTel(s) {
  if (s === undefined || s === null || s === '') return '';
  if (typeof s !== 'string' || !/^\+?[\d\s().-]{6,24}$/.test(s.trim())) return null;
  const digits = s.replace(/\D/g, '');
  return digits.length >= 6 && digits.length <= 15 ? s.trim().replace(/\s+/g, ' ') : null;
}
export const telUri = (t) => `tel:${t.replace(/[^\d+]/g, '')}`;
// The real host name is shown beside the code (punycode, so a lookalike address can't hide behind it).
export function cleanLink(s) {
  if (s === undefined || s === null || s === '') return '';
  if (typeof s !== 'string' || s.length > 300) return null;
  let v = s.trim();
  if (!/^[a-z][a-z\d+.-]*:/i.test(v)) v = `https://${v}`;
  let u;
  try { u = new URL(v); } catch { return null; }
  if (u.protocol !== 'https:' || u.username || u.password || !u.hostname.includes('.') || u.href.length > 300) return null;
  return u.href;
}

export function qrSvg(text) {
  const q = qrcode(0, 'M');
  q.addData(text);
  q.make();
  const n = q.getModuleCount(), size = n + QUIET * 2;
  let d = '';
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (q.isDark(y, x)) d += `M${x + QUIET} ${y + QUIET}h1v1h-1z`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges"><rect width="${size}" height="${size}" fill="#fff"/><path fill="#000" d="${d}"/></svg>`;
}
