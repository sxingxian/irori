import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readIcs } from '../src/ics.js';
import { cleanLink, isPublicAddress, fetchText } from '../src/fetchsafe.js';

const cal = (...events) => `BEGIN:VCALENDAR\r\nVERSION:2.0\r\n${events.map((e) => `BEGIN:VEVENT\r\n${e.trim().split('\n').map((l) => l.trimEnd()).join('\r\n')}\r\nEND:VEVENT\r\n`).join('')}END:VCALENDAR\r\n`;
const read = (text, from = '2026-12-01', to = '2026-12-31', homeTz = 'Asia/Singapore') => readIcs(text, { from, to, homeTz });
const brief = (r) => r.events.map((e) => `${e.day} ${e.time ?? 'all'} ${e.name}`);

test('single, all-day and zoned events land on the home clock', () => {
  const r = read(cal(
    'UID:a\nSUMMARY:Dentist\nLOCATION:Clinic\\, level 2\nDTSTART:20261203T020000Z',
    'UID:b\nSUMMARY:Holiday\nDTSTART;VALUE=DATE:20261225',
    'UID:c\nSUMMARY:Call London\nDTSTART;TZID=Europe/London:20261210T090000',
    'UID:d\nSUMMARY:Floating\nDTSTART:20261211T070000',
    'UID:e\nSUMMARY:Outlook zone\nDTSTART;TZID="Singapore Standard Time":20261212T080000',
    'UID:f\nSUMMARY:Cancelled\nSTATUS:CANCELLED\nDTSTART:20261213T020000Z',
    'UID:g\nSUMMARY:Too late\nDTSTART:20270105T020000Z',
  ));
  assert.deepEqual(brief(r), ['2026-12-03 10:00 Dentist', '2026-12-25 all Holiday', '2026-12-10 17:00 Call London', '2026-12-11 07:00 Floating', '2026-12-12 08:00 Outlook zone']);
  assert.equal(r.events[0].place, 'Clinic, level 2');
});

test('folded lines, alarms and odd input', () => {
  const r = read(cal('UID:a\nSUMMARY:Long\n  name\nDTSTART:20261203T020000Z\nBEGIN:VALARM\nSUMMARY:not me\nEND:VALARM'));
  assert.deepEqual(brief(r), ['2026-12-03 10:00 Long name']);
  assert.equal(read('<html>nope</html>').error, 'not_a_calendar');
  assert.deepEqual(read(cal('UID:x\nDTSTART:garbage')).events, []);
  assert.equal(read(cal('UID:y\nDTSTART:20261203T020000Z')).events[0].name, 'Busy');
});

test('repeats: weekly with skips and a moved one, monthly, yearly, count and until', () => {
  const weekly = cal(
    'UID:w\nSUMMARY:Swim\nDTSTART;TZID=Asia/Singapore:20261102T180000\nRRULE:FREQ=WEEKLY;BYDAY=MO,TH\nEXDATE;TZID=Asia/Singapore:20261207T180000',
    'UID:w\nSUMMARY:Swim (moved)\nRECURRENCE-ID;TZID=Asia/Singapore:20261210T180000\nDTSTART;TZID=Asia/Singapore:20261211T190000',
  );
  assert.deepEqual(brief(read(weekly, '2026-12-01', '2026-12-14')), ['2026-12-03 18:00 Swim', '2026-12-14 18:00 Swim', '2026-12-11 19:00 Swim (moved)']);
  assert.deepEqual(brief(read(cal('UID:m\nSUMMARY:Rent\nDTSTART;VALUE=DATE:20260131\nRRULE:FREQ=MONTHLY;BYMONTHDAY=-1'), '2026-11-01', '2026-12-31')), ['2026-11-30 all Rent', '2026-12-31 all Rent']);
  assert.deepEqual(brief(read(cal('UID:t\nSUMMARY:2nd Tue\nDTSTART:20260113T010000Z\nRRULE:FREQ=MONTHLY;BYDAY=2TU'))), ['2026-12-08 09:00 2nd Tue']);
  assert.deepEqual(brief(read(cal('UID:y\nSUMMARY:Birthday\nDTSTART;VALUE=DATE:19900215\nRRULE:FREQ=YEARLY'), '2027-02-01', '2027-02-28')), ['2027-02-15 all Birthday']);
  assert.deepEqual(brief(read(cal('UID:c\nSUMMARY:Course\nDTSTART:20261129T010000Z\nRRULE:FREQ=DAILY;COUNT=4'))), ['2026-12-01 09:00 Course', '2026-12-02 09:00 Course']);
  assert.deepEqual(brief(read(cal('UID:u\nSUMMARY:Until\nDTSTART:20261201T010000Z\nRRULE:FREQ=DAILY;INTERVAL=2;UNTIL=20261205T010000Z'))), ['2026-12-01 09:00 Until', '2026-12-03 09:00 Until', '2026-12-05 09:00 Until']);
});

test('a runaway rule stops', () => {
  const r = read(cal('UID:r\nSUMMARY:Every day forever\nDTSTART:20000101T010000Z\nRRULE:FREQ=DAILY'), '2026-12-01', '2026-12-03');
  assert.ok(r.events.length <= 3);
});

test('links that could reach inside the home are refused', async () => {
  assert.equal(cleanLink('webcal://calendar.google.com/x/basic.ics'), 'https://calendar.google.com/x/basic.ics');
  for (const bad of ['http://example.com/a.ics', 'https://user:pw@example.com/a.ics', 'https://192.168.1.2/a.ics', 'https://127.0.0.1/a.ics', 'https://[::1]/a.ics',
    'https://localhost/a.ics', 'https://hub.local/a.ics', 'https://hub.tail1.ts.net/a.ics', 'https://intranet/a.ics', 'https://example.com:8443/a.ics', 'file:///etc/passwd', 'x'.repeat(3000), 42]) {
    assert.equal(cleanLink(bad), null, String(bad).slice(0, 40));
  }
  for (const ip of ['10.0.0.1', '100.100.1.1', '169.254.169.254', '172.20.0.1', '::ffff:127.0.0.1', '::ffff:7f00:1', 'fd00::1', 'fe80::1', '0.0.0.0']) assert.ok(!isPublicAddress(ip), ip);
  for (const ip of ['8.8.8.8', '1.1.1.1', '2606:4700::1111']) assert.ok(isPublicAddress(ip), ip);
  await assert.rejects(fetchText('https://127.0.0.1/x.ics'), { code: 'BAD_LINK' });
});
