import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { cleanForecast, createWeather, roundCoord, searchPlaces, skyOf, summarize } from '../src/weather.js';

// A forecast for a home at UTC+8 whose answer was made at 16:00 local on 4 Dec 2026.
function fixture({ rainAt = 20, rainPct = 70 } = {}) {
  const days = ['2026-12-04', '2026-12-05', '2026-12-06', '2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10'];
  const hours = days.flatMap((d) => Array.from({ length: 24 }, (_, h) => `${d}T${String(h).padStart(2, '0')}:00`));
  return {
    utc_offset_seconds: 8 * 3600,
    current: { time: '2026-12-04T16:00', temperature_2m: 27.4, apparent_temperature: 30.1, weather_code: 3 },
    hourly: { time: hours, temperature_2m: hours.map(() => 26), precipitation_probability: hours.map((t) => (t === `2026-12-04T${rainAt}:00` ? rainPct : 10)) },
    daily: { time: days, weather_code: [3, 95, 2, 0, 61, 80, 1], temperature_2m_max: days.map(() => 31), temperature_2m_min: days.map(() => 25), precipitation_probability_max: days.map(() => 40) },
  };
}
const at = (iso) => Date.parse(iso); // a UTC instant
const fakeFetch = (body, status = 200) => async () => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });

test('coordinates are rounded to about 1 km', () => {
  assert.equal(roundCoord(1.352083), 1.35);
  assert.equal(roundCoord(-33.86882), -33.87);
});

test('weather codes map to the five skies', () => {
  assert.deepEqual(skyOf(0), { sky: 'clear', label: 'Clear' });
  assert.equal(skyOf(2).sky, 'partly');
  assert.equal(skyOf(45).label, 'Fog');
  assert.equal(skyOf(63).sky, 'rain');
  assert.equal(skyOf(81).label, 'Showers');
  assert.equal(skyOf(96).sky, 'storm');
});

test('summary starts at the current local hour and gives the rain tip', () => {
  const s = summarize(cleanForecast(fixture()), at('2026-12-04T08:30:00Z')); // 16:30 at home
  assert.equal(s.hours[0].time, '2026-12-04T16:00');
  assert.equal(s.hours.length, 6);
  assert.deepEqual(s.tip, { kind: 'rain', at: '2026-12-04T20:00' });
  assert.deepEqual(s.today, { hi: 31, lo: 25, rain: 40 });
  assert.equal(s.now.label, 'Cloudy');
  assert.equal(s.days.length, 5);
  assert.equal(s.days[0].date, '2026-12-05');
  assert.equal(s.days[0].sky, 'storm');
});

test('tip says showers or dry when rain is less likely', () => {
  assert.deepEqual(summarize(cleanForecast(fixture({ rainPct: 35 })), at('2026-12-04T08:00:00Z')).tip, { kind: 'showers' });
  assert.deepEqual(summarize(cleanForecast(fixture({ rainPct: 0 })), at('2026-12-04T08:00:00Z')).tip, { kind: 'dry' });
  assert.deepEqual(summarize(cleanForecast(fixture()), at('2026-12-04T13:00:00Z')).tip, { kind: 'dry' }, 'the 8 PM rain has passed by 9 PM');
});

test('a forecast kept through an outage rolls forward, then runs out', () => {
  const f = cleanForecast(fixture());
  assert.equal(summarize(f, at('2026-12-06T02:00:00Z')).hours[0].time, '2026-12-06T10:00');
  assert.equal(summarize(f, at('2026-12-06T02:00:00Z')).days[0].date, '2026-12-07');
  assert.equal(summarize(f, at('2026-12-12T02:00:00Z')), null);
});

test('bad or partial answers from the internet are refused', () => {
  assert.throws(() => cleanForecast({}));
  assert.throws(() => cleanForecast({ ...fixture(), hourly: { ...fixture().hourly, temperature_2m: ['<script>'] } }));
  assert.throws(() => cleanForecast({ ...fixture(), daily: { ...fixture().daily, time: ['not a date'] } }));
});

test('place search rounds coordinates and keeps only what it needs', async () => {
  const places = await searchPlaces('Singapore', fakeFetch({ results: [{ name: 'Singapore', admin1: 'Central', country: 'Singapore', latitude: 1.28967, longitude: 103.85007, population: 5e6 }, { name: 'broken' }] }));
  assert.deepEqual(places, [{ name: 'Singapore', region: 'Central', country: 'Singapore', lat: 1.29, lon: 103.85 }]);
  assert.deepEqual(await searchPlaces('nowhere', fakeFetch({})), []);
});

test('set, fetch, keep through a failure, and turn off', async () => {
  const db = openDb(':memory:');
  let answer = fakeFetch(fixture());
  const w = createWeather(db, (...a) => answer(...a));
  assert.deepEqual(w.get(), { place: null, units: 'C', fetchedAt: null, failing: false, forecast: null });

  assert.equal(await w.set({ place: { name: 'Bad', lat: 91, lon: 0 } }), 'bad_place');
  assert.equal(await w.set({ units: 'K' }), 'bad_units');
  assert.equal(await w.set({ place: { name: 'Singapore', country: 'Singapore', lat: 1.352083, lon: 103.819836 }, units: 'F' }), null);
  let g = w.get(at('2026-12-04T08:30:00Z'));
  assert.deepEqual(g.place, { name: 'Singapore', region: '', country: 'Singapore', lat: 1.35, lon: 103.82 });
  assert.equal(g.units, 'F');
  assert.equal(g.failing, false);
  assert.equal(g.forecast.now.temp, 27.4);

  answer = async () => { throw new Error('offline'); };
  await w.refresh();
  g = w.get(at('2026-12-04T08:30:00Z'));
  assert.equal(g.failing, true);
  assert.equal(g.forecast.now.temp, 27.4, 'last good forecast is kept');

  await w.set({ place: null });
  assert.equal(w.get().place, null);
  assert.equal(w.get().forecast, null);
});
