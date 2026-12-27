import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkHours, evaluateCandidate, holidayName, rulesFor, stateRule, FEDERAL_RULE, HOLIDAY_YEARS } from '../engine/hours.js';
import { zonedToUtc } from '../engine/tz.js';
import { DATA } from '../engine/data.js';

const at = (y, m, d, hh, mm, zone, ss = 0) => zonedToUtc(y, m, d, hh, mm, ss, zone).tsMs;
const NY = 'America/New_York';
const kinds = (res) => res.perCandidate.map((p) => p.violations.map((v) => `${v.jurisdiction}:${v.kind}`));
const cand = (state, timezone) => ({ state, timezone, source: 'state' });
const ev = (ts, state, zone, opts) => evaluateCandidate(ts, cand(state, zone), opts).map((v) => `${v.jurisdiction}:${v.kind}`);

test('result shape', () => {
  const res = checkHours(at(2026, 12, 15, 21, 5, NY), { phone: '2125550123' });   // a Tuesday, 9:05 pm
  assert.equal(res.candidates.length, 1);
  assert.equal(res.perCandidate.length, 1);
  assert.equal(res.perCandidate[0].candidate, res.candidates[0]);
  const [v] = res.perCandidate[0].violations;
  assert.equal(v.kind, 'hours');
  assert.equal(v.jurisdiction, 'US');
  assert.equal(v.citation, DATA.federal.citation);
  assert.equal(v.sourceUrl, DATA.federal.source_url);
  assert.equal(v.autodialerOnly, false);
  assert.equal(v.localTime, '2026-12-15T21:05');
  assert.equal(v.holidayName, null);
  assert.equal(v.reason, `Tue 21:05 local time in NY (America/New_York, from area_code) is outside the calling hours of ${DATA.federal.citation}`);
});

test('no location, no answer', () => {
  for (const loc of [{}, { phone: '8005550123' }, { zip: '00000' }, { state: 'XX' }, { phone: 'junk' }]) {
    assert.deepEqual(checkHours(at(2026, 12, 15, 3, 0, NY), loc), { candidates: [], perCandidate: [] });
  }
  assert.deepEqual(checkHours(0), { candidates: [], perCandidate: [] });
});

test('federal window: start inclusive, end exclusive, to the millisecond', () => {
  const loc = { state: 'OH' };      // Ohio has no state hours rule in the data
  assert.deepEqual(kinds(checkHours(at(2026, 12, 15, 8, 0, NY), loc)), [[]]);
  assert.deepEqual(kinds(checkHours(at(2026, 12, 15, 8, 0, NY) - 1, loc)), [['US:hours']]);
  assert.deepEqual(kinds(checkHours(at(2026, 12, 15, 21, 0, NY) - 1, loc)), [[]]);
  assert.deepEqual(kinds(checkHours(at(2026, 12, 15, 21, 0, NY), loc)), [['US:hours']]);
  assert.deepEqual(kinds(checkHours(at(2026, 12, 15, 12, 0, NY), loc)), [[]]);
});

test('the window follows the called party, not the caller', () => {
  // 8:30 am Eastern is 5:30 am Pacific
  const t = at(2026, 12, 15, 8, 30, NY);
  assert.deepEqual(kinds(checkHours(t, { state: 'NY' })), [[]]);
  assert.deepEqual(kinds(checkHours(t, { state: 'CA' })), [['US:hours', 'CA:hours']]);
  // Arizona stays on standard time in summer: 8:30 am in Denver is 7:30 am in Phoenix
  assert.deepEqual(ev(at(2026, 7, 15, 8, 30, 'America/Denver'), 'AZ', 'America/Phoenix'), ['US:hours']);
  assert.deepEqual(ev(at(2026, 1, 15, 8, 30, 'America/Denver'), 'AZ', 'America/Phoenix'), []);
});

test('a stricter state window adds a state violation only', () => {
  // Florida's data window ends before the federal one
  const fl = stateRule('FL');
  assert.ok(fl && fl.windows[1][0][1] < FEDERAL_RULE.windows[1][0][1]);
  const t = at(2026, 12, 15, 20, 30, NY);
  const res = checkHours(t, { zip: '33101' });
  assert.deepEqual(kinds(res), [['FL:hours']]);
  assert.equal(res.perCandidate[0].violations[0].citation, DATA.states.FL.citation);
  assert.deepEqual(kinds(checkHours(at(2026, 12, 15, 21, 30, NY), { zip: '33101' })), [['US:hours', 'FL:hours']]);
});

test('a number that could be in two zones is checked in both', () => {
  // 850 spans Central and Eastern Florida: 8:30 pm Eastern is 7:30 pm Central
  const res = checkHours(at(2026, 12, 15, 20, 30, NY), { phone: '8505550123' });
  const byZone = Object.fromEntries(res.perCandidate.map((p) => [p.candidate.timezone, p.violations.map((v) => v.jurisdiction)]));
  assert.deepEqual(byZone['America/New_York'], ['FL']);
  assert.deepEqual(byZone['America/Chicago'], []);
});

test('closed days (empty window) are violations all day', () => {
  // 2026-12-13 is a Sunday; Alabama's data has no Sunday window
  assert.deepEqual(DATA.states.AL.windows.sun, []);
  assert.deepEqual(ev(at(2026, 12, 13, 12, 0, 'America/Chicago'), 'AL', 'America/Chicago'), ['AL:hours']);
  assert.deepEqual(ev(at(2026, 12, 14, 12, 0, 'America/Chicago'), 'AL', 'America/Chicago'), []);
});

test('autodialer-only rules apply only to autodialed calls', () => {
  assert.equal(DATA.states.ME.autodialer_only, true);
  const t = at(2026, 12, 15, 18, 0, NY);      // Tuesday 6 pm, after Maine's autodialer window
  const auto = evaluateCandidate(t, cand('ME', NY), { autodialed: true });
  assert.deepEqual(auto.map((v) => [v.jurisdiction, v.kind, v.autodialerOnly]), [['ME', 'hours', true]]);
  assert.deepEqual(evaluateCandidate(t, cand('ME', NY), { autodialed: false }), []);
  assert.deepEqual(rulesFor('ME', false).map((r) => r.jurisdiction), ['US']);
  assert.deepEqual(rulesFor('ME', true).map((r) => r.jurisdiction), ['US', 'ME']);
  assert.deepEqual(rulesFor('OH').map((r) => r.jurisdiction), ['US']);     // no state hours rule
  assert.deepEqual(rulesFor(null).map((r) => r.jurisdiction), ['US']);
});

test('autodialer windows replace the ordinary ones for autodialed calls', () => {
  // Illinois: live calls from 8, autodialed from 9
  const t = at(2026, 12, 15, 8, 30, 'America/Chicago');
  const auto = evaluateCandidate(t, cand('IL', 'America/Chicago'), { autodialed: true });
  assert.deepEqual(auto.map((v) => [v.jurisdiction, v.kind, v.autodialerOnly]), [['IL', 'hours', true]]);
  assert.deepEqual(evaluateCandidate(t, cand('IL', 'America/Chicago'), { autodialed: false }), []);
  // before both windows: a violation either way, so not marked as resting on the dial mode
  const early = evaluateCandidate(at(2026, 12, 15, 7, 30, 'America/Chicago'), cand('IL', 'America/Chicago'), { autodialed: true });
  assert.deepEqual(early.map((v) => [v.jurisdiction, v.autodialerOnly]), [['US', false], ['IL', false]]);
});

test('holiday ban: a state holiday bars the whole day', () => {
  // 2026-07-24 is Pioneer Day in Utah (a Friday), not a federal holiday
  const t = at(2026, 7, 24, 12, 0, 'America/Denver');
  const res = evaluateCandidate(t, cand('UT', 'America/Denver'));
  assert.equal(res.length, 1);
  assert.deepEqual([res[0].jurisdiction, res[0].kind, res[0].holidayName, res[0].localTime], ['UT', 'holiday', 'Pioneer Day', '2026-07-24T12:00']);
  assert.equal(res[0].reason, `2026-07-24 is a holiday (Pioneer Day) in UT (America/Denver, from state); ${DATA.states.UT.citation} bars calls on holidays`);
  // same instant for a Colorado lead: nothing
  assert.deepEqual(ev(t, 'CO', 'America/Denver'), []);
  // outside hours on a holiday: both the hours violation and the holiday one
  assert.deepEqual(ev(at(2026, 7, 24, 22, 0, 'America/Denver'), 'UT', 'America/Denver'), ['US:hours', 'UT:hours', 'UT:holiday']);
  // the day after
  assert.deepEqual(ev(at(2026, 7, 27, 12, 0, 'America/Denver'), 'UT', 'America/Denver'), []);
});

test('holiday ban: federal holidays count in holiday states, and nowhere else', () => {
  const t = at(2026, 12, 25, 12, 0, 'America/Chicago');     // Christmas Day, a Friday
  assert.deepEqual(ev(t, 'AL', 'America/Chicago'), ['AL:holiday']);
  assert.deepEqual(ev(t, 'LA', 'America/Chicago'), ['LA:holiday']);
  assert.deepEqual(ev(t, 'TX', 'America/Chicago'), []);
  assert.deepEqual(ev(at(2026, 12, 25, 12, 0, NY), 'PA', NY), ['PA:holiday']);
  assert.deepEqual(ev(at(2026, 12, 25, 12, 0, NY), 'RI', NY), ['RI:holiday']);
  assert.deepEqual(ev(at(2026, 12, 25, 12, 0, NY), 'NY', NY), []);
});

test('holiday date is the local date at the called party', () => {
  // 11:30 pm Central on July 23 is already Pioneer Day nowhere; 00:30 Mountain on the 24th is
  assert.deepEqual(ev(at(2026, 7, 24, 0, 30, 'America/Denver'), 'UT', 'America/Denver'), ['US:hours', 'UT:hours', 'UT:holiday']);
  assert.deepEqual(ev(at(2026, 7, 23, 23, 30, 'America/Denver'), 'UT', 'America/Denver'), ['US:hours', 'UT:hours']);
});

test('observed dates and Utah Juneteenth before and after the 2027 change', () => {
  assert.equal(holidayName(2026, 6, 15, 'UT'), 'Juneteenth National Freedom Day (observed)');   // Monday before
  assert.equal(holidayName(2026, 6, 19, 'UT'), 'Juneteenth National Freedom Day');
  assert.equal(holidayName(2027, 6, 18, 'UT'), 'Juneteenth National Freedom Day (observed)');   // Friday before a Saturday
  assert.equal(holidayName(2027, 6, 14, 'UT'), null);
  assert.equal(holidayName(2027, 7, 5, 'UT'), 'Independence Day (observed)');
  assert.equal(holidayName(2027, 7, 23, 'UT'), 'Pioneer Day (observed)');
  // federal: Christmas 2021 fell on a Saturday; New Year's Day 2022 observed on Dec 31, 2021
  assert.equal(holidayName(2021, 12, 24, 'TX'), DATA.holidays.federalLabel);
  assert.equal(holidayName(2021, 12, 31, null), DATA.holidays.federalLabel);
  assert.equal(holidayName(2021, 12, 30, null), null);
});

test('local holidays (Mardi Gras) can be left out', () => {
  assert.equal(holidayName(2027, 2, 9, 'LA', true), 'Mardi Gras');
  assert.equal(holidayName(2027, 2, 9, 'LA', false), null);
  assert.equal(holidayName(2027, 2, 9, 'AL', true), 'Mardi Gras');
  assert.equal(holidayName(2027, 2, 9, 'AL', false), null);
  const t = at(2027, 2, 9, 12, 0, 'America/Chicago');
  assert.deepEqual(ev(t, 'LA', 'America/Chicago', { localHolidays: true }), ['LA:holiday']);
  assert.deepEqual(ev(t, 'LA', 'America/Chicago', { localHolidays: false }), []);
  const res = checkHours(t, { state: 'LA' }, { localHolidays: false });
  assert.deepEqual(kinds(res), [[]]);
});

test('holiday windows (Nebraska): shorter hours on holidays, autodialed calls only', () => {
  assert.ok(DATA.states.NE.holiday_windows);
  const z = 'America/Chicago';
  // Christmas 2026 (Friday) at 10 am: inside the weekday window, outside the holiday one
  const res = evaluateCandidate(at(2026, 12, 25, 10, 0, z), cand('NE', z));
  assert.deepEqual(res.map((v) => [v.jurisdiction, v.kind, v.holidayName, v.autodialerOnly]),
    [['NE', 'holiday', DATA.holidays.states.NE.names[DATA.holidays.states.NE.dates.find((r) => r[0] === '2026-12-25')[1]], true]]);
  assert.deepEqual(ev(at(2026, 12, 25, 14, 0, z), 'NE', z), []);
  assert.deepEqual(ev(at(2026, 12, 24, 10, 0, z), 'NE', z), []);
  assert.deepEqual(ev(at(2026, 12, 25, 10, 0, z), 'NE', z, { autodialed: false }), []);
  // 7 am on the holiday is outside the ordinary window too: an hours violation, not a holiday one
  assert.deepEqual(ev(at(2026, 12, 25, 7, 0, z), 'NE', z), ['US:hours', 'NE:hours']);
});

test('a rule that names a fixed standard time is checked there too (Mississippi)', () => {
  const fixed = DATA.states.MS.also_check_timezone;
  assert.ok(fixed);
  const z = 'America/Chicago';
  // In summer 8:30 am CDT is 7:30 am in the fixed zone
  const res = evaluateCandidate(at(2026, 7, 15, 8, 30, z), cand('MS', z));
  assert.equal(res.length, 1);
  assert.deepEqual([res[0].jurisdiction, res[0].kind, res[0].fixedZone, res[0].localTime], ['MS', 'hours', fixed, '2026-07-15T08:30']);
  assert.equal(res[0].reason, `Wed 07:30 in ${fixed} is outside the calling hours of ${DATA.states.MS.citation}, which names a fixed standard time`);
  // in winter the two clocks agree
  assert.deepEqual(ev(at(2026, 1, 15, 8, 30, z), 'MS', z), []);
  // summer evening: 7:30 pm CDT is fine on both clocks, 8:30 pm CDT fails the local one
  assert.deepEqual(ev(at(2026, 7, 15, 19, 30, z), 'MS', z), []);
  assert.deepEqual(ev(at(2026, 7, 15, 20, 30, z), 'MS', z), ['MS:hours']);
});

test('emergency bans are never flagged', () => {
  const states = Object.values(DATA.states).filter((s) => s.emergency_banned && s.has_state_hours);
  assert.ok(states.length > 0);
  for (const s of states) {
    const [c] = checkHours(0, { state: s.jurisdiction }).candidates;
    const res = evaluateCandidate(at(2026, 12, 15, 13, 0, c.timezone), c);
    assert.deepEqual(res, [], s.jurisdiction);
  }
});

test('DST days: the window is on the wall clock', () => {
  // 2026-03-08, New York: 8:00 am EDT exists once; 7:59 is early
  assert.deepEqual(ev(at(2026, 3, 8, 8, 0, NY), 'OH', NY), []);
  assert.deepEqual(ev(at(2026, 3, 8, 8, 0, NY) - 60000, 'OH', NY), ['US:hours']);
  assert.deepEqual(ev(at(2026, 11, 1, 21, 0, NY) - 1, 'OH', NY), []);
  assert.deepEqual(ev(at(2026, 11, 1, 21, 0, NY), 'OH', NY), ['US:hours']);
});

test('every state rule in the data compiles and carries a citation', () => {
  let n = 0;
  for (const s of Object.values(DATA.states)) {
    const r = stateRule(s.jurisdiction);
    if (!s.has_state_hours) { assert.equal(r, null); continue; }
    n++;
    assert.equal(r.windows.length, 7);
    assert.ok(r.citation.length > 0, s.jurisdiction);
    assert.ok(r.sourceUrl.startsWith('http'), s.jurisdiction);
    for (const day of r.windows) for (const [a, b] of day) assert.ok(a >= 0 && a < b && b <= 86400000);
  }
  assert.ok(n >= 20);
  assert.deepEqual(HOLIDAY_YEARS, [2015, 2040]);
});

test('dates outside the precomputed holiday years are not holidays', () => {
  assert.equal(holidayName(2041, 12, 25, 'UT'), null);
  assert.equal(holidayName(2014, 12, 25, null), null);
  assert.equal(holidayName(2040, 12, 25, 'UT') !== null, true);
});

test('timing: 200,000 checkHours calls', () => {
  // A made-up log: numbers across every US area code, some with ZIP and state, 2026.
  const npas = Object.keys(DATA.location.npa);
  const states = DATA.location.usJurisdictions;
  let seed = 7;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const N = 200000;
  const calls = new Array(N);
  const start = Date.UTC(2026, 0, 1);
  for (let i = 0; i < N; i++) {
    const npa = npas[Math.floor(rnd() * npas.length)];
    const r = rnd();
    calls[i] = {
      ts: start + Math.floor(rnd() * 365 * 86400000),
      loc: {
        phone: npa + String(2000000 + Math.floor(rnd() * 7999999)),
        zip: r < 0.3 ? String(10001 + Math.floor(rnd() * 80000)).padStart(5, '0') : null,
        state: r > 0.6 ? states[Math.floor(rnd() * states.length)] : null,
      },
    };
  }
  checkHours(calls[0].ts, calls[0].loc);
  const t0 = performance.now();
  let violations = 0, cands = 0;
  for (let i = 0; i < N; i++) {
    const res = checkHours(calls[i].ts, calls[i].loc, { autodialed: (i & 1) === 0 });
    cands += res.candidates.length;
    for (const p of res.perCandidate) violations += p.violations.length;
  }
  const ms = performance.now() - t0;
  console.log(`# 200,000 checkHours calls: ${ms.toFixed(0)} ms (${cands} candidates checked, ${violations} violations)`);
  assert.ok(violations > 10000);
  assert.ok(ms < 3000, `took ${ms.toFixed(0)} ms`);
});
