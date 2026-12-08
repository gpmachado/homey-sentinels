'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { startOfLocalDay, isValidTimeZone, localDateKey, localTimeText } = require('../lib/time');

test('finds local midnight for a timezone behind UTC (São Paulo, UTC-3)', () => {
  const now = new Date('2026-08-29T14:35:00Z');
  const midnight = startOfLocalDay(now, 'America/Sao_Paulo');
  assert.equal(midnight.toISOString(), '2026-08-29T03:00:00.000Z');
});

test('finds local midnight for a timezone ahead of UTC (Tokyo, UTC+9)', () => {
  const now = new Date('2026-08-29T01:00:00Z'); // 10:00 local in Tokyo, still the 29th there
  const midnight = startOfLocalDay(now, 'Asia/Tokyo');
  assert.equal(midnight.toISOString(), '2026-08-28T15:00:00.000Z');
});

test('a sample taken just after local midnight still belongs to the new day', () => {
  const now = new Date('2026-08-29T03:00:01Z'); // 00:00:01 in São Paulo
  const midnight = startOfLocalDay(now, 'America/Sao_Paulo');
  assert.equal(midnight.getTime(), new Date('2026-08-29T03:00:00.000Z').getTime());
  assert.ok(midnight.getTime() <= now.getTime());
});

test('isValidTimeZone accepts a real IANA zone and rejects garbage', () => {
  assert.equal(isValidTimeZone('America/Sao_Paulo'), true);
  assert.equal(isValidTimeZone('UTC'), true);
  assert.equal(isValidTimeZone('Not/A_Zone'), false);
  assert.equal(isValidTimeZone(''), false);
});

test('recentLocalDayStarts steps back one calendar day at a time across a DST change', () => {
  const { recentLocalDayStarts, localDateKey } = require('../lib/time');
  const tz = 'America/New_York'; // clocks spring forward on 2026-03-08 (a 23h day)
  const starts = recentLocalDayStarts(new Date('2026-03-10T15:00:00Z'), 4, tz);
  assert.deepEqual(starts.map((ms) => localDateKey(new Date(ms), tz)), ['2026-03-07', '2026-03-08', '2026-03-09', '2026-03-10']);
  assert.equal(new Date(starts[1]).toISOString(), '2026-03-08T05:00:00.000Z');
  assert.equal(new Date(starts[2]).toISOString(), '2026-03-09T04:00:00.000Z');
});

test('localTimeText: a readable local time in the given zone, year first', () => {
  const { localTimeText } = require('../lib/time');
  const at = Date.parse('2026-09-23T13:14:14.591Z');
  assert.equal(localTimeText(at, 'America/Sao_Paulo'), '2026-09-23 10:14:14');
  assert.equal(localTimeText(at, 'UTC'), '2026-09-23 13:14:14');
  assert.equal(localTimeText(NaN, 'UTC'), '');
});

// The formatters are made once per zone (a new one per call made consolidating a long history take seconds and native
// memory enough for Homey to stop the app); the text must stay what toLocale*String gave.
test('day keys and local times read the same as toLocaleDateString / toLocaleString, in any zone', () => {
  for (const zone of ['America/Sao_Paulo', 'Europe/Amsterdam', 'UTC', 'Pacific/Chatham', 'Asia/Kolkata']) {
    for (let i = 0; i < 400; i += 1) {
      const date = new Date(Date.UTC(2025, 0, 1) + i * 23.3 * 60 * 60 * 1000);
      assert.equal(localDateKey(date, zone), date.toLocaleDateString('en-CA', { timeZone: zone }));
      assert.equal(localTimeText(date.getTime(), zone), date.toLocaleString('sv-SE', { timeZone: zone }));
    }
  }
  assert.throws(() => localDateKey(new Date(), 'Nowhere/Nothing'), RangeError);
});

test('folding a long history stays fast: 20 000 day keys and midnights in well under a second', () => {
  const startedAt = Date.now();
  for (let i = 0; i < 10000; i += 1) {
    const date = new Date(Date.UTC(2025, 0, 1) + i * 5 * 60 * 1000);
    localDateKey(date, 'America/Sao_Paulo');
    startOfLocalDay(date, 'America/Sao_Paulo');
  }
  assert.ok(Date.now() - startedAt < 1500, `took ${Date.now() - startedAt} ms`);
});
