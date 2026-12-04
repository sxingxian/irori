import { getSetting, setSetting } from './db.js';

const FORECAST = 'https://api.open-meteo.com/v1/forecast';
const GEOCODE = 'https://geocoding-api.open-meteo.com/v1/search';
const REFRESH_MS = 30 * 60_000;
const TIMEOUT_MS = 10_000;
const MAX_BYTES = 256 * 1024;

// Two decimals is about 1 km: enough for a forecast, too coarse to point at a house.
export const roundCoord = (x) => Math.round(x * 100) / 100;

// WMO weather codes, as Open-Meteo sends them, folded into the five skies the app draws.
export function skyOf(code) {
  if (code <= 1) return { sky: 'clear', label: code === 0 ? 'Clear' : 'Mostly clear' };
  if (code === 2) return { sky: 'partly', label: 'Partly cloudy' };
  if (code === 3) return { sky: 'cloudy', label: 'Cloudy' };
  if (code === 45 || code === 48) return { sky: 'cloudy', label: 'Fog' };
  if (code >= 95) return { sky: 'storm', label: 'Thunderstorm' };
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return { sky: 'rain', label: 'Snow' };
  if (code >= 80) return { sky: 'rain', label: 'Showers' };
  if (code >= 51 && code <= 57) return { sky: 'rain', label: 'Drizzle' };
  if (code >= 61) return { sky: 'rain', label: 'Rain' };
  return { sky: 'cloudy', label: 'Cloudy' };
}

async function getJson(url, fetchFn) {
  const res = await fetchFn(url, { signal: AbortSignal.timeout(TIMEOUT_MS), headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`weather service answered ${res.status}`);
  const text = await res.text();
  if (text.length > MAX_BYTES) throw new Error('weather answer too large');
  return JSON.parse(text);
}

const str = (v, max = 80) => (typeof v === 'string' ? v.slice(0, max) : '');
const nums = (a, n) => Array.isArray(a) && a.length === n && a.every((v) => v === null || Number.isFinite(v));
const times = (a) => Array.isArray(a) && a.length > 0 && a.length <= 400 && a.every((t) => typeof t === 'string' && /^\d{4}-\d\d-\d\d(T\d\d:\d\d)?$/.test(t));

export async function searchPlaces(name, fetchFn = fetch) {
  const url = `${GEOCODE}?${new URLSearchParams({ name, count: '6', language: 'en', format: 'json' })}`;
  const data = await getJson(url, fetchFn);
  return (Array.isArray(data.results) ? data.results : [])
    .filter((p) => Number.isFinite(p.latitude) && Number.isFinite(p.longitude))
    .map((p) => ({ name: str(p.name), region: str(p.admin1), country: str(p.country), lat: roundCoord(p.latitude), lon: roundCoord(p.longitude) }));
}

// Everything from the internet is checked and cut down to the fields we use before it is stored.
export function cleanForecast(raw) {
  const { current: c, hourly: h, daily: d } = raw ?? {};
  if (!Number.isFinite(raw?.utc_offset_seconds) || !c || !h || !d) throw new Error('weather answer incomplete');
  if (!times(h.time) || !times(d.time) || typeof c.time !== 'string') throw new Error('weather answer incomplete');
  for (const k of ['temperature_2m', 'precipitation_probability']) if (!nums(h[k], h.time.length)) throw new Error('weather answer incomplete');
  for (const k of ['weather_code', 'temperature_2m_max', 'temperature_2m_min', 'precipitation_probability_max']) if (!nums(d[k], d.time.length)) throw new Error('weather answer incomplete');
  if (![c.temperature_2m, c.apparent_temperature, c.weather_code].every(Number.isFinite)) throw new Error('weather answer incomplete');
  return {
    offset: raw.utc_offset_seconds,
    current: { temp: c.temperature_2m, feels: c.apparent_temperature, code: c.weather_code },
    hourly: { time: h.time, temp: h.temperature_2m, rain: h.precipitation_probability },
    daily: { time: d.time, code: d.weather_code, hi: d.temperature_2m_max, lo: d.temperature_2m_min, rain: d.precipitation_probability_max },
  };
}

// Built when asked, from the hub's clock, so a forecast kept through an outage still starts at the current hour.
export function summarize(f, now = Date.now()) {
  const localHour = new Date(now + f.offset * 1000).toISOString().slice(0, 13); // "2026-12-04T20" in the home's time
  const start = f.hourly.time.findIndex((t) => t.slice(0, 13) >= localHour);
  const today = f.daily.time.indexOf(localHour.slice(0, 10));
  if (start < 0 || today < 0) return null; // the kept forecast has run out
  const next12 = f.hourly.time.slice(start, start + 12).map((time, i) => ({ time, temp: f.hourly.temp[start + i], rain: f.hourly.rain[start + i] ?? 0 }));
  const wet = next12.find((h) => h.rain >= 50);
  const tip = wet ? { kind: 'rain', at: wet.time } : next12.some((h) => h.rain >= 30) ? { kind: 'showers' } : { kind: 'dry' };
  return {
    now: { temp: f.current.temp, feels: f.current.feels, ...skyOf(f.current.code) },
    today: { hi: f.daily.hi[today], lo: f.daily.lo[today], rain: f.daily.rain[today] ?? 0 },
    hours: next12.slice(0, 6),
    days: f.daily.time.slice(today + 1, today + 6).map((date, i) => ({ date, hi: f.daily.hi[today + 1 + i], lo: f.daily.lo[today + 1 + i], rain: f.daily.rain[today + 1 + i] ?? 0, ...skyOf(f.daily.code[today + 1 + i]) })),
    tip,
  };
}

export function createWeather(db, fetchFn = fetch) {
  const read = (key) => JSON.parse(getSetting(db, key) ?? 'null');
  let timer = null;

  async function refresh() {
    const place = read('weather_place');
    if (!place) return;
    const url = `${FORECAST}?${new URLSearchParams({
      latitude: place.lat, longitude: place.lon, timezone: 'auto', forecast_days: '7',
      current: 'temperature_2m,apparent_temperature,weather_code',
      hourly: 'temperature_2m,precipitation_probability',
      daily: 'weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max',
    })}`;
    try {
      setSetting(db, 'weather_cache', JSON.stringify({ fetchedAt: Date.now(), forecast: cleanForecast(await getJson(url, fetchFn)) }));
      setSetting(db, 'weather_failed_at', 0);
    } catch (err) {
      // The last good forecast stays; the app shows how old it is.
      setSetting(db, 'weather_failed_at', Date.now());
      console.warn(`weather: ${err.message}`);
    }
  }

  return {
    refresh,
    search: (name) => searchPlaces(name, fetchFn),
    start() {
      refresh();
      timer = setInterval(refresh, REFRESH_MS);
      timer.unref();
    },
    stop: () => clearInterval(timer),
    get(now = Date.now()) {
      const place = read('weather_place');
      const cache = read('weather_cache');
      return {
        place,
        units: getSetting(db, 'weather_units') ?? 'C',
        fetchedAt: cache?.fetchedAt ?? null,
        failing: Number(getSetting(db, 'weather_failed_at') ?? 0) > 0,
        forecast: place && cache ? summarize(cache.forecast, now) : null,
      };
    },
    async set({ place, units }) {
      if (units !== undefined) {
        if (units !== 'C' && units !== 'F') return 'bad_units';
        setSetting(db, 'weather_units', units);
      }
      if (place === undefined) return null;
      if (place === null) {
        for (const key of ['weather_place', 'weather_cache']) setSetting(db, key, 'null');
        setSetting(db, 'weather_failed_at', 0);
        return null;
      }
      const { name, region = '', country = '', lat, lon } = place ?? {};
      if (typeof name !== 'string' || !name.trim() || [name, region, country].some((s) => typeof s !== 'string' || s.length > 80)) return 'bad_place';
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return 'bad_place';
      setSetting(db, 'weather_place', JSON.stringify({ name: name.trim(), region, country, lat: roundCoord(lat), lon: roundCoord(lon) }));
      setSetting(db, 'weather_cache', 'null');
      await refresh();
      return null;
    },
  };
}
