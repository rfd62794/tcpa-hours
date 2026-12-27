import { test } from 'node:test';
import assert from 'node:assert/strict';
import { localParts, zonedToUtc, isValidZone, offsetMs } from '../engine/tz.js';

const H = 3600000;
const utc = (y, m, d, hh = 0, mm = 0, ss = 0, ms = 0) => Date.UTC(y, m - 1, d, hh, mm, ss, ms);
const parts = (ts, zone) => {
  const p = localParts(ts, zone);
  const p2 = (n) => String(n).padStart(2, '0');
  return `${p.y}-${p2(p.m)}-${p2(p.d)} ${p2(p.hh)}:${p2(p.mm)}:${p2(p.ss)} wd${p.weekday}`;
};

test('isValidZone', () => {
  for (const z of ['America/New_York', 'America/Phoenix', 'Pacific/Honolulu', 'America/Puerto_Rico', 'Etc/GMT+6', 'UTC', 'America/Indiana/Knox']) {
    assert.equal(isValidZone(z), true, z);
  }
  for (const z of ['Mars/Olympus', '', null, undefined, 42, 'America/Nowhere']) assert.equal(isValidZone(z), false, String(z));
  assert.throws(() => localParts(0, 'Mars/Olympus'), RangeError);
});

test('localParts: weekday is Monday = 0', () => {
  assert.equal(parts(utc(2026, 12, 28, 12), 'UTC'), '2026-12-28 12:00:00 wd0');     // a Monday
  assert.equal(parts(utc(2027, 1, 3, 12), 'UTC'), '2027-01-03 12:00:00 wd6');       // a Sunday
  assert.equal(parts(0, 'UTC'), '1970-01-01 00:00:00 wd3');                          // a Thursday
  assert.equal(parts(-1, 'UTC'), '1969-12-31 23:59:59 wd2');
});

test('localParts across the 2026 spring-forward in New York', () => {
  // 2026-03-08 07:00 UTC is the change: 01:59:59 EST -> 03:00:00 EDT
  assert.equal(parts(utc(2026, 3, 8, 6, 59, 59), 'America/New_York'), '2026-03-08 01:59:59 wd6');
  assert.equal(parts(utc(2026, 3, 8, 7, 0, 0), 'America/New_York'), '2026-03-08 03:00:00 wd6');
  assert.equal(offsetMs(utc(2026, 3, 8, 6, 59, 59, 999), 'America/New_York'), -5 * H);
  assert.equal(offsetMs(utc(2026, 3, 8, 7), 'America/New_York'), -4 * H);
});

test('localParts across the 2026 fall-back in Chicago', () => {
  // 2026-11-01 07:00 UTC: 01:59:59 CDT -> 01:00:00 CST
  assert.equal(parts(utc(2026, 11, 1, 6, 59, 59), 'America/Chicago'), '2026-11-01 01:59:59 wd6');
  assert.equal(parts(utc(2026, 11, 1, 7, 0, 0), 'America/Chicago'), '2026-11-01 01:00:00 wd6');
});

test('zones without DST: Arizona, Hawaii, Puerto Rico, fixed Etc/GMT+6', () => {
  for (const [m, d] of [[1, 15], [7, 15], [3, 8], [11, 1]]) {
    const t = utc(2026, m, d, 20, 30);
    assert.equal(offsetMs(t, 'America/Phoenix'), -7 * H);
    assert.equal(offsetMs(t, 'Pacific/Honolulu'), -10 * H);
    assert.equal(offsetMs(t, 'America/Puerto_Rico'), -4 * H);
    assert.equal(offsetMs(t, 'Etc/GMT+6'), -6 * H);       // POSIX sign: GMT+6 is UTC-6
    assert.equal(offsetMs(t, 'UTC'), 0);
  }
  assert.equal(parts(utc(2026, 7, 15, 20, 30), 'America/Phoenix'), '2026-07-15 13:30:00 wd2');
  assert.equal(parts(utc(2026, 7, 15, 3, 0), 'Pacific/Honolulu'), '2026-07-14 17:00:00 wd1');
});

test('Navajo-style split: Denver moves, Phoenix does not', () => {
  const t = utc(2026, 7, 1, 18);
  assert.equal(localParts(t, 'America/Denver').hh, 12);
  assert.equal(localParts(t, 'America/Phoenix').hh, 11);
});

test('milliseconds and msOfDay', () => {
  const p = localParts(utc(2026, 5, 5, 0, 59, 59, 999), 'America/New_York');   // 20:59:59.999 EDT
  assert.deepEqual([p.d, p.hh, p.mm, p.ss, p.msOfDay], [4, 20, 59, 59, 21 * H - 1]);
});

test('zonedToUtc: plain times', () => {
  assert.deepEqual(zonedToUtc(2026, 6, 15, 9, 0, 0, 'America/New_York'), { tsMs: utc(2026, 6, 15, 13), warning: null });
  assert.deepEqual(zonedToUtc(2026, 1, 15, 9, 0, 0, 'America/New_York'), { tsMs: utc(2026, 1, 15, 14), warning: null });
  assert.deepEqual(zonedToUtc(2026, 3, 8, 2, 30, 0, 'America/Phoenix'), { tsMs: utc(2026, 3, 8, 9, 30), warning: null });
  assert.deepEqual(zonedToUtc(2026, 12, 31, 23, 59, 59, 'Pacific/Honolulu'), { tsMs: utc(2027, 1, 1, 9, 59, 59), warning: null });
  assert.deepEqual(zonedToUtc(2026, 6, 15, 9, 0, 0, 'Etc/GMT+6'), { tsMs: utc(2026, 6, 15, 15), warning: null });
  assert.deepEqual(zonedToUtc(2026, 6, 15, 9, 0, 0, 'UTC'), { tsMs: utc(2026, 6, 15, 9), warning: null });
});

test('zonedToUtc: a time that does not exist resolves to the later instant, with a warning', () => {
  // 02:30 on 2026-03-08 in New York does not exist; read on the old offset it is 03:30 EDT.
  const r = zonedToUtc(2026, 3, 8, 2, 30, 0, 'America/New_York');
  assert.deepEqual(r, { tsMs: utc(2026, 3, 8, 7, 30), warning: 'gap' });
  assert.equal(parts(r.tsMs, 'America/New_York'), '2026-03-08 03:30:00 wd6');
  // edges of the gap
  assert.deepEqual(zonedToUtc(2026, 3, 8, 1, 59, 59, 'America/New_York'), { tsMs: utc(2026, 3, 8, 6, 59, 59), warning: null });
  assert.equal(zonedToUtc(2026, 3, 8, 2, 0, 0, 'America/New_York').warning, 'gap');
  assert.deepEqual(zonedToUtc(2026, 3, 8, 3, 0, 0, 'America/New_York'), { tsMs: utc(2026, 3, 8, 7), warning: null });
});

test('zonedToUtc: a time that happens twice resolves to the first instant, with a warning', () => {
  const r = zonedToUtc(2026, 11, 1, 1, 30, 0, 'America/New_York');
  assert.deepEqual(r, { tsMs: utc(2026, 11, 1, 5, 30), warning: 'ambiguous' });   // the EDT one
  assert.deepEqual(zonedToUtc(2026, 11, 1, 0, 59, 59, 'America/New_York'), { tsMs: utc(2026, 11, 1, 4, 59, 59), warning: null });
  assert.equal(zonedToUtc(2026, 11, 1, 1, 0, 0, 'America/New_York').warning, 'ambiguous');
  assert.equal(zonedToUtc(2026, 11, 1, 1, 59, 59, 'America/New_York').warning, 'ambiguous');
  assert.deepEqual(zonedToUtc(2026, 11, 1, 2, 0, 0, 'America/New_York'), { tsMs: utc(2026, 11, 1, 7), warning: null });
});

test('zonedToUtc and localParts round-trip every 37 minutes through 2024-2028', () => {
  const zones = ['America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles', 'America/Anchorage',
    'America/Adak', 'America/Phoenix', 'Pacific/Honolulu', 'America/Puerto_Rico', 'Pacific/Guam', 'Etc/GMT+6'];
  let warnings = 0;
  for (const zone of zones) {
    for (let t = utc(2024, 1, 1); t < utc(2029, 1, 1); t += 37 * 60000) {
      const p = localParts(t, zone);
      const r = zonedToUtc(p.y, p.m, p.d, p.hh, p.mm, p.ss, zone);
      if (r.warning === 'ambiguous') {
        warnings++;
        assert.ok(r.tsMs === t || r.tsMs === t - H, `${zone} ${t}`);
      } else {
        assert.equal(r.warning, null);
        assert.equal(r.tsMs, t, `${zone} ${new Date(t).toISOString()}`);
      }
    }
  }
  assert.ok(warnings > 30);
});

test('offsets agree with a fresh Intl formatter at random instants', () => {
  let seed = 12345;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  for (const zone of ['America/New_York', 'America/Los_Angeles', 'America/Indiana/Knox', 'America/Adak', 'Pacific/Honolulu', 'America/St_Johns']) {
    const fmt = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
    for (let i = 0; i < 400; i++) {
      const t = Math.floor(utc(1975, 1, 1) + rnd() * (utc(2040, 1, 1) - utc(1975, 1, 1)));
      const o = {};
      for (const p of fmt.formatToParts(t)) o[p.type] = +p.value;
      const p = localParts(t, zone);
      assert.deepEqual([p.y, p.m, p.d, p.hh, p.mm, p.ss], [o.year, o.month, o.day, o.hour % 24, o.minute, o.second], `${zone} ${t}`);
    }
  }
});

test('fast: a million localParts calls', () => {
  const zones = ['America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles'];
  const t0 = performance.now();
  let acc = 0;
  for (let i = 0; i < 1e6; i++) acc += localParts(utc(2026, 1, 1) + i * 31000, zones[i & 3]).hh;
  const ms = performance.now() - t0;
  assert.ok(acc > 0);
  assert.ok(ms < 2000, `took ${ms.toFixed(0)} ms`);
});
