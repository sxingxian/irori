// Google Calendar, signed in with the home's own Google app key (an OAuth client of the
// "TV and Limited Input devices" type that the household creates in its own Google Cloud project).
import { createDeviceSignIn, homeClock } from './oauthdevice.js';

const API = 'https://www.googleapis.com/calendar/v3';

export const googleProvider = {
  name: 'google',
  label: 'Google account',
  appKey: 'google_app',
  deviceUrl: 'https://oauth2.googleapis.com/device/code',
  tokenUrl: 'https://oauth2.googleapis.com/token',
  revokeUrl: 'https://oauth2.googleapis.com/revoke',
  verificationUrl: 'https://www.google.com/device',
  apiOrigin: 'https://www.googleapis.com',
  scopes: 'openid email https://www.googleapis.com/auth/calendar.readonly',
  refreshScopes: false,
  // The client ID ends in .apps.googleusercontent.com; the secret starts with GOCSPX- for new clients.
  checkApp({ clientId, clientSecret }) {
    if (typeof clientId !== 'string' || !/^[\w.-]{10,200}\.apps\.googleusercontent\.com$/.test(clientId.trim())) return { error: 'bad_client_id' };
    if (typeof clientSecret !== 'string' || !/^[\w-]{10,200}$/.test(clientSecret.trim())) return { error: 'bad_client_secret' };
    return { value: { clientId: clientId.trim(), clientSecret: clientSecret.trim() } };
  },
  async calendars(get) {
    const list = await get(`${API}/users/me/calendarList?minAccessRole=reader&maxResults=250`);
    return (list.items ?? []).map((c) => ({ remoteId: String(c.id), name: String(c.summaryOverride || c.summary || 'Calendar').slice(0, 40), primary: !!c.primary }));
  },
  // Google expands repeats itself (singleEvents), so each item is one occurrence.
  async events(get, remoteId, { from, to }, tz) {
    const out = [];
    let page = '';
    for (let i = 0; i < 4; i++) {
      const q = new URLSearchParams({ timeMin: `${from}T00:00:00Z`, timeMax: `${to}T23:59:59Z`, singleEvents: 'true', orderBy: 'startTime', maxResults: '2500', ...(page ? { pageToken: page } : {}) });
      const data = await get(`${API}/calendars/${encodeURIComponent(remoteId)}/events?${q}`);
      for (const e of data.items ?? []) {
        if (e.status === 'cancelled' || !e.start) continue;
        const at = googleStart(e, tz);
        if (at) out.push({ ...at, name: e.summary, place: e.location });
      }
      page = data.nextPageToken;
      if (!page || out.length >= 5000) break;
    }
    return out;
  },
};

export const createGoogle = (vault, opts) => createDeviceSignIn(vault, googleProvider, opts);

// A Google event's start on the home's own clock.
export function googleStart(e, homeTz) {
  if (e.start.date) return /^\d{4}-\d\d-\d\d$/.test(e.start.date) ? { day: e.start.date, time: null } : null;
  const ms = Date.parse(e.start.dateTime);
  return Number.isNaN(ms) ? null : homeClock(ms, homeTz);
}
