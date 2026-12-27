// Tests for auditor/engine/checks.js. All data is made up (555-01xx numbers).
// Rule values come from the real federal_extras.json via engine/data.js; the candidates
// function, clock and holiday calendar are small stand-ins.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DATA } from '../engine/data.js';
import {
  checkAttempts,
  checkDnc,
  checkRevocation,
  checkDropRate,
  makeBusinessDays,
  dayNumber,
  formatDay,
  ordinal,
  dialModeOf,
  NO_CAMPAIGN,
} from '../engine/checks.js';

// Only WA and CT here, so the federal-allowance tests can use any other state.
const { WA: WA_OPT, CT: CT_OPT, FL: FL_OPT } = DATA.extras.state_opt_out;
const EXTRAS = { ...DATA.extras, state_opt_out: { WA: WA_OPT, CT: CT_OPT } };
const HOUR = 3600000;
const DAY = 86400000;
const FL = { state: 'FL', timezone: 'UTC', source: 'area_code' };
const GA = { state: 'GA', timezone: 'UTC', source: 'state' };
const MD = { state: 'MD', timezone: 'UTC', source: 'zip' };
const ME = { state: 'ME', timezone: 'UTC', source: 'area_code' };

// Stand-in clock: 'UTC' and 'EST5' (a fixed five hours behind UTC).
function localParts(tsMs, zone) {
  const d = new Date(tsMs - (zone === 'EST5' ? 5 * HOUR : 0));
  return {
    y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(),
    hh: d.getUTCHours(), mm: d.getUTCMinutes(), ss: d.getUTCSeconds(), weekday: (d.getUTCDay() + 6) % 7,
  };
}
const PHONE_STATES = { '305': [FL], '404': [GA], '207': [ME], '301': [MD], '800': [] };
function ctx(over = {}) {
  return {
    extras: EXTRAS,
    dialing: 'unknown',
    exportTimezone: 'UTC',
    candidatesOf: (c) => c.cands || PHONE_STATES[c.phone.slice(0, 3)] || [],
    localParts,
    isFederalHoliday: () => false,
    stateName: (s) => ({ FL: 'Florida', ME: 'Maine', MD: 'Maryland', GA: 'Georgia' })[s] || null,
    ...over,
  };
}
let rowSeq = 0;
function call(iso, phone = '3055550101', extra = {}) {
  rowSeq += 1;
  return {
    row: rowSeq, tsMs: typeof iso === 'number' ? iso : Date.parse(iso), phone, state: null, zip: null,
    direction: 'out', outcome: 'no_answer', dispoRaw: 'NA', campaign: null, list: null, leadId: null,
    agent: null, durationSec: null, dialMode: null, ...extra,
  };
}
const T0 = Date.parse('2026-06-01T14:00:00Z'); // a Monday

// ---------------------------------------------------------------- helpers

test('2026-06-01 is a Monday and formatDay says so', () => {
  assert.equal(formatDay(dayNumber(2026, 6, 1)), 'Mon Jun 1, 2026');
  assert.equal(formatDay(dayNumber(2026, 12, 27)), 'Sun Dec 27, 2026');
});

test('ordinal', () => {
  assert.deepEqual([1, 2, 3, 4, 11, 12, 13, 21, 22, 103, 111].map(ordinal),
    ['1st', '2nd', '3rd', '4th', '11th', '12th', '13th', '21st', '22nd', '103rd', '111th']);
});

test('dialModeOf: the row wins over the option', () => {
  assert.equal(dialModeOf({ dialMode: 'manual' }, 'auto'), 'manual');
  assert.equal(dialModeOf({ dialMode: null }, 'auto'), 'auto');
  assert.equal(dialModeOf({ dialMode: null }, 'unknown'), 'unknown');
  assert.equal(dialModeOf({ dialMode: null }, undefined), 'unknown');
});

test('business days: weekends and holidays are skipped, day 0 never counts', () => {
  const plain = makeBusinessDays(() => false);
  const mon1 = dayNumber(2026, 6, 1);
  assert.equal(plain.deadline(mon1, 10), dayNumber(2026, 6, 15));
  assert.equal(plain.deadline(dayNumber(2026, 6, 6), 10), dayNumber(2026, 6, 19)); // Saturday start
  assert.equal(plain.deadline(dayNumber(2026, 6, 5), 1), dayNumber(2026, 6, 8)); // Friday + 1 = Monday
  assert.equal(plain.elapsed(mon1, mon1), 0);
  assert.equal(plain.elapsed(mon1, dayNumber(2026, 6, 15)), 10);
  assert.equal(plain.elapsed(mon1, dayNumber(2026, 6, 14)), 9); // Sunday adds nothing
  const hol = makeBusinessDays((y, m, d) => y === 2026 && m === 6 && d === 19);
  assert.equal(hol.deadline(dayNumber(2026, 6, 8), 10), dayNumber(2026, 6, 23));
  assert.equal(plain.deadline(dayNumber(2026, 6, 8), 10), dayNumber(2026, 6, 22));
  assert.equal(hol.isBusinessDay(dayNumber(2026, 6, 19)), false);
});

// ---------------------------------------------------------------- attempts

test('the rule data has the caps these tests rely on', () => {
  assert.equal(EXTRAS.attempt_caps.FL.max_calls, 3);
  assert.equal(EXTRAS.attempt_caps.FL.window_hours, 24);
  assert.equal(EXTRAS.attempt_caps.ME.autodialed_only, true);
  assert.equal(EXTRAS.attempt_caps.ME.counts, 'completed');
});

test('attempts: 4th call in 24 hours to a Florida number is likely; first three are fine', () => {
  const calls = [0, 1, 2, 3].map((h) => call(T0 + h * HOUR));
  const f = checkAttempts(calls, ctx());
  assert.equal(f.length, 1);
  assert.equal(f[0].row, calls[3].row);
  assert.equal(f[0].category, 'attempts');
  assert.equal(f[0].tier, 'likely');
  assert.equal(f[0].state, 'FL');
  assert.equal(f[0].timezone, 'UTC');
  assert.equal(f[0].localTime, '2026-06-01T17:00');
  assert.equal(f[0].citation, EXTRAS.attempt_caps.FL.citation);
  assert.equal(f[0].sourceUrl, EXTRAS.attempt_caps.FL.source_url);
  assert.match(f[0].message, /^4th call to this number in 24 hours; Florida allows 3/);
});

test('attempts: window excludes a call exactly 24 hours earlier, includes one a millisecond inside', () => {
  const exact = [call(T0), call(T0 + HOUR), call(T0 + 2 * HOUR), call(T0 + 24 * HOUR)];
  assert.equal(checkAttempts(exact, ctx()).length, 0);
  const inside = [call(T0), call(T0 + HOUR), call(T0 + 2 * HOUR), call(T0 + 24 * HOUR - 1)];
  const f = checkAttempts(inside, ctx());
  assert.equal(f.length, 1);
  assert.equal(f[0].row, inside[3].row);
});

test('attempts: flagged calls still count toward later windows', () => {
  const calls = [0, 1, 2, 3, 4, 5].map((h) => call(T0 + h * HOUR));
  const f = checkAttempts(calls, ctx());
  assert.deepEqual(f.map((x) => x.row), calls.slice(3).map((c) => c.row));
  assert.match(f[2].message, /^6th call/);
  // a rolling window, not a calendar day: 3 late one day + 1 early the next
  const roll = [call('2026-06-01T20:00:00Z'), call('2026-06-01T21:00:00Z'), call('2026-06-01T22:00:00Z'), call('2026-06-02T09:00:00Z')];
  assert.equal(checkAttempts(roll, ctx()).length, 1);
});

test('attempts: input order does not matter; same timestamp counts in file order', () => {
  const calls = [3, 1, 0, 2].map((h) => call(T0 + h * HOUR));
  const f = checkAttempts(calls, ctx());
  assert.equal(f.length, 1);
  assert.equal(f[0].row, calls[0].row);
  const same = [call(T0), call(T0), call(T0), call(T0)];
  const g = checkAttempts(same, ctx());
  assert.equal(g.length, 1);
  assert.equal(g[0].row, same[3].row);
});

test('attempts: inbound calls are neither counted nor flagged; other phones are separate', () => {
  const calls = [
    call(T0), call(T0 + HOUR, '3055550101', { direction: 'in' }), call(T0 + 2 * HOUR),
    call(T0 + 3 * HOUR), call(T0 + 3 * HOUR, '3055550102'),
  ];
  assert.equal(checkAttempts(calls, ctx()).length, 0);
  calls.push(call(T0 + 4 * HOUR));
  assert.equal(checkAttempts(calls, ctx()).length, 1);
});

test('attempts: tier follows the candidate locations', () => {
  const mk = (cands) => [0, 1, 2, 3].map((h) => call(T0 + h * HOUR, '3055550103', { cands }));
  const some = checkAttempts(mk([FL, GA]), ctx());
  assert.equal(some.length, 1);
  assert.equal(some[0].tier, 'possible');
  assert.equal(some[0].state, 'FL');
  assert.match(some[0].message, /could also be in GA/);
  const all = checkAttempts(mk([FL, MD]), ctx());
  assert.equal(all[0].tier, 'likely');
  assert.equal(checkAttempts(mk([GA]), ctx()).length, 0);
  assert.equal(checkAttempts(mk([]), ctx()).length, 0);
});

test('attempts: every attempt counts for an "attempts" cap, answered or not', () => {
  const outcomes = ['no_answer', 'busy', 'other', 'drop'];
  const calls = outcomes.map((o, i) => call(T0 + i * HOUR, '3055550104', { outcome: o }));
  assert.equal(checkAttempts(calls, ctx()).length, 1);
});

test('attempts: Maine cap counts completed autodialed calls only and follows the dial mode', () => {
  const two = (extra = {}) => [
    call(T0, '2075550101', { outcome: 'human', ...extra }),
    call(T0 + 2 * HOUR, '2075550101', { outcome: 'machine', ...extra }),
  ];
  const unknown = checkAttempts(two(), ctx({ dialing: 'unknown' }));
  assert.equal(unknown.length, 1);
  assert.equal(unknown[0].tier, 'possible');
  assert.match(unknown[0].message, /2nd completed call to this number in 8 hours; Maine allows 1 autodialed/);
  assert.match(unknown[0].message, /does not say how the call was dialed/);
  assert.equal(unknown[0].citation, EXTRAS.attempt_caps.ME.citation);

  const auto = checkAttempts(two(), ctx({ dialing: 'auto' }));
  assert.equal(auto[0].tier, 'likely');
  assert.equal(checkAttempts(two(), ctx({ dialing: 'manual' })).length, 0);
  // the row's own dial mode wins over the option
  assert.equal(checkAttempts(two({ dialMode: 'manual' }), ctx({ dialing: 'auto' })).length, 0);
  assert.equal(checkAttempts(two({ dialMode: 'auto' }), ctx({ dialing: 'manual' }))[0].tier, 'likely');
});

test('attempts: unanswered calls do not count toward or break a "completed" cap', () => {
  const calls = [
    call(T0, '2075550102', { outcome: 'human' }),
    call(T0 + HOUR, '2075550102', { outcome: 'no_answer' }),
    call(T0 + 2 * HOUR, '2075550102', { outcome: 'busy' }),
  ];
  assert.equal(checkAttempts(calls, ctx({ dialing: 'auto' })).length, 0);
  const na = [0, 1, 2, 3].map((h) => call(T0 + h * HOUR, '2075550103', { outcome: 'no_answer' }));
  assert.equal(checkAttempts(na, ctx({ dialing: 'auto' })).length, 0);
  // exactly 8 hours later is outside the window
  const edge = [call(T0, '2075550104', { outcome: 'human' }), call(T0 + 8 * HOUR, '2075550104', { outcome: 'human' })];
  assert.equal(checkAttempts(edge, ctx({ dialing: 'auto' })).length, 0);
});

test('attempts: a cap with an effective date cannot be broken before it; an exemption the log cannot show is named', () => {
  const extras = { ...EXTRAS, attempt_caps: { GA: { max_calls: 3, window_hours: 24, autodialed_only: false, counts: 'attempts', citation: 'Test cap', source_url: 'https://example.test/cap', effective: '2026-06-02', ebr_exempt: true } } };
  const c = ctx({ extras });
  const early = [0, 1, 2, 3].map((h) => call(Date.parse('2026-06-01T12:00:00Z') + h * HOUR, '4045550101'));
  assert.equal(checkAttempts(early, c).length, 0);
  // three calls the evening before count toward a 4th placed on the effective date
  const across = [20, 21, 22, 25].map((h) => call(Date.parse('2026-06-01T00:00:00Z') + h * HOUR, '4045550102'));
  const f = checkAttempts(across, c);
  assert.deepEqual(f.map((x) => x.row), [across[3].row]);
  assert.match(f[0].message, /Georgia exempts callers that have an established business relationship/);
  assert.equal(f[0].citation, 'Test cap');
});

test('attempts: no caps in the data means no findings', () => {
  const calls = [0, 1, 2, 3].map((h) => call(T0 + h * HOUR));
  assert.deepEqual(checkAttempts(calls, ctx({ extras: { ...EXTRAS, attempt_caps: {} } })), []);
});

// ---------------------------------------------------------------- do-not-call

const added = (iso) => Date.parse(iso);

test('dnc national: possible while a compliant registry copy might lack the number, likely after that', () => {
  const grace = EXTRAS.dnc.national.grace_days;
  assert.equal(grace, 31);
  const list = [{ phone: '3055550110', addedMs: added('2026-06-01T00:00:00Z'), source: 'national' }];
  const calls = [
    call('2026-05-20T15:00:00Z', '3055550110'), // before the entry: nothing
    call('2026-06-01T15:00:00Z', '3055550110'), // the entry's own date: nothing (order unknowable)
    call('2026-06-02T15:00:00Z', '3055550110'), // 1 day after: possible
    call('2026-07-02T23:59:00Z', '3055550110'), // day 31: still possible
    call('2026-07-03T00:01:00Z', '3055550110'), // day 32: likely
  ];
  const f = checkDnc(calls, list, ctx());
  assert.deepEqual(f.map((x) => [x.row, x.tier]), [[calls[2].row, 'possible'], [calls[3].row, 'possible'], [calls[4].row, 'likely']]);
  assert.equal(f[2].category, 'dnc');
  assert.equal(f[2].source, 'national');
  assert.equal(f[2].citation, EXTRAS.dnc.national.citation);
  assert.equal(f[2].sourceUrl, EXTRAS.dnc.national.source_url);
  assert.match(f[2].message, /Called 32 days after this number was added to the National Do Not Call Registry on Mon Jun 1, 2026; a copy of the registry no more than 31 days old/);
  assert.match(f[0].message, /Called 1 day after .* might not have had the number yet/);
  assert.equal(f[2].state, 'FL');
});

test('dnc internal: requests from before the business-day rule took effect use the earlier calendar-day period', () => {
  const extras = { ...EXTRAS, dnc: { ...EXTRAS.dnc, internal: { ...EXTRAS.dnc.internal, business_days: 10, previous_days: 30, effective: '2025-04-11' } } };
  const c = ctx({ extras });
  const p = '3055550119';
  // Request Mon Mar 3, 2025: old deadline Apr 2 (30 days). Calls before the change:
  const before = [call('2025-03-20T15:00:00Z', p), call('2025-04-02T15:00:00Z', p), call('2025-04-03T15:00:00Z', p)];
  const f = checkDnc(before, [{ phone: p, addedMs: added('2025-03-03T12:00:00Z'), source: 'internal' }], c);
  assert.deepEqual(f.map((x) => [x.row, x.tier]), [[before[2].row, 'likely']]);
  assert.match(f[0].message, /Called 31 days after .* allowed 30 days to stop calling/);
  // Request Tue Apr 1, 2025: new deadline Apr 15 (10 business days), old deadline May 1.
  const q = '3055550129';
  const across = [call('2025-04-10T15:00:00Z', q), call('2025-04-15T15:00:00Z', q), call('2025-04-16T15:00:00Z', q), call('2025-05-01T15:00:00Z', q), call('2025-05-02T15:00:00Z', q)];
  const g = checkDnc(across, [{ phone: q, addedMs: added('2025-04-01T12:00:00Z'), source: 'internal' }], c);
  assert.deepEqual(g.map((x) => [x.row, x.tier]), [[across[2].row, 'possible'], [across[3].row, 'possible'], [across[4].row, 'likely']]);
  assert.match(g[0].message, /before the 10 business days limit took effect on Fri Apr 11, 2025/);
  // A request on or after the effective date: business days only.
  const r = '3055550139';
  const after = [call('2025-04-28T15:00:00Z', r), call('2025-04-29T15:00:00Z', r)];
  const h = checkDnc(after, [{ phone: r, addedMs: added('2025-04-14T12:00:00Z'), source: 'internal' }], c);
  assert.deepEqual(h.map((x) => [x.row, x.tier]), [[after[1].row, 'likely']]);
});

test('dnc internal: business-day grace', () => {
  assert.equal(EXTRAS.dnc.internal.business_days, 10);
  const list = [{ phone: '3055550111', addedMs: added('2026-06-01T12:00:00Z'), source: 'internal' }];
  const calls = [
    call('2026-06-15T15:00:00Z', '3055550111'), // 10th business day: allowed
    call('2026-06-16T15:00:00Z', '3055550111'), // 11th: flagged
  ];
  const f = checkDnc(calls, list, ctx());
  assert.deepEqual(f.map((x) => x.row), [calls[1].row]);
  assert.equal(f[0].tier, 'likely');
  assert.equal(f[0].source, 'internal');
  assert.equal(f[0].citation, EXTRAS.dnc.internal.citation);
  assert.match(f[0].message, /Called 11 business days after .* your internal do-not-call list .* allows 10 business days/);
  // a federal holiday in the span pushes the deadline a day
  const hol = ctx({ isFederalHoliday: (y, m, d) => m === 6 && d === 10 });
  assert.equal(checkDnc(calls, list, hol).length, 0);
});

test('dnc: unknown source is treated as internal and says so', () => {
  const list = [{ phone: '3055550112', addedMs: added('2026-06-01T12:00:00Z'), source: null }];
  const calls = [call('2026-06-16T15:00:00Z', '3055550112'), call('2026-06-12T15:00:00Z', '3055550112')];
  const f = checkDnc(calls, list, ctx());
  assert.equal(f.length, 1);
  assert.equal(f[0].citation, EXTRAS.dnc.internal.citation);
  assert.match(f[0].message, /did not say where the entry came from/);
});

test('dnc: an entry with no date is possible, whatever the call date', () => {
  const list = [{ phone: '3055550113', addedMs: null, source: 'national' }];
  const f = checkDnc([call('2026-06-16T15:00:00Z', '3055550113')], list, ctx());
  assert.equal(f.length, 1);
  assert.equal(f[0].tier, 'possible');
  assert.match(f[0].message, /has no date/);
});

test('dnc: a dated violation beats an undated entry for the same phone', () => {
  const list = [
    { phone: '3055550114', addedMs: null, source: 'internal' },
    { phone: '3055550114', addedMs: added('2026-01-05T00:00:00Z'), source: 'national' },
  ];
  const f = checkDnc([call('2026-06-16T15:00:00Z', '3055550114')], list, ctx());
  assert.equal(f.length, 1);
  assert.equal(f[0].tier, 'likely');
  assert.equal(f[0].citation, EXTRAS.dnc.national.citation);
});

test('dnc: state-list entries use the national period and stay possible', () => {
  const list = [{ phone: '3055550115', addedMs: added('2026-01-05T00:00:00Z'), source: 'state' }];
  const f = checkDnc([call('2026-06-16T15:00:00Z', '3055550115')], list, ctx());
  assert.equal(f[0].tier, 'possible');
  assert.match(f[0].message, /state do-not-call list/);
});

test('dnc: inbound calls, unlisted phones and an empty list give nothing', () => {
  const list = [{ phone: '3055550116', addedMs: added('2026-01-05T00:00:00Z'), source: 'national' }];
  const calls = [call('2026-06-16T15:00:00Z', '3055550116', { direction: 'in' }), call('2026-06-16T15:00:00Z', '3055550117')];
  assert.deepEqual(checkDnc(calls, list, ctx()), []);
  assert.deepEqual(checkDnc(calls, [], ctx()), []);
  assert.deepEqual(checkDnc(calls, undefined, ctx()), []);
});

test('dnc: dates are local dates in the export time zone; no location falls back to that zone', () => {
  // Added 2026-06-02T02:00Z = Jun 1, 9 p.m. in EST5. Call 2026-07-03T03:00Z = Jul 2, 10 p.m. in EST5 (day 31).
  const list = [{ phone: '8005550118', addedMs: added('2026-06-02T02:00:00Z'), source: 'national' }];
  const calls = [call('2026-07-03T03:00:00Z', '8005550118'), call('2026-07-03T06:00:00Z', '8005550118')];
  const f = checkDnc(calls, list, ctx({ exportTimezone: 'EST5' }));
  assert.deepEqual(f.map((x) => x.tier), ['possible', 'likely']);
  assert.equal(f[1].state, null);
  assert.equal(f[1].timezone, 'EST5');
  assert.equal(f[1].localTime, '2026-07-03T01:00');
  // in UTC both calls are on Jul 3 = day 31 after Jun 2: both still inside the 31 days
  assert.deepEqual(checkDnc(calls, list, ctx({ exportTimezone: 'UTC' })).map((x) => x.tier), ['possible', 'possible']);
});

// ---------------------------------------------------------------- revocation

test('revocation: inside the allowance is a notice, after it is likely, the opt-out row is not flagged', () => {
  assert.equal(EXTRAS.revocation.business_days, 10);
  const p = '3055550120';
  const calls = [
    call('2026-05-29T15:00:00Z', p), // before the request: nothing
    call('2026-06-01T15:00:00Z', p, { outcome: 'dnc_request', dispoRaw: 'DNC' }), // Monday, day 0
    call('2026-06-01T18:00:00Z', p), // same day
    call('2026-06-15T23:59:00Z', p), // 10th business day: still inside
    call('2026-06-16T00:01:00Z', p), // 11th business day: over
    call('2026-07-20T15:00:00Z', p),
  ];
  const f = checkRevocation(calls, ctx());
  assert.deepEqual(f.map((x) => [x.row, x.tier]), [
    [calls[2].row, 'notice'], [calls[3].row, 'notice'], [calls[4].row, 'likely'], [calls[5].row, 'likely'],
  ]);
  assert.equal(f[0].category, 'revocation');
  assert.equal(f[0].citation, EXTRAS.revocation.citation);
  assert.equal(f[0].sourceUrl, EXTRAS.revocation.source_url);
  assert.match(f[0].message, /Called the same day this number asked not to be called on Mon Jun 1, 2026 \(row \d+, a call marked "DNC"\)/);
  assert.match(f[1].message, /Called 10 business days after .* ends Mon Jun 15, 2026/);
  assert.match(f[2].message, /Called 11 business days after .* must be honored within 10 business days/);
});

test('revocation: federal holidays and weekends stretch the allowance', () => {
  const p = '3055550121';
  const calls = [
    call('2026-06-08T15:00:00Z', p, { outcome: 'dnc_request' }),
    call('2026-06-22T15:00:00Z', p),
    call('2026-06-23T15:00:00Z', p),
    call('2026-06-24T15:00:00Z', p),
  ];
  const juneteenth = ctx({ isFederalHoliday: (y, m, d) => y === 2026 && m === 6 && d === 19 });
  assert.deepEqual(checkRevocation(calls, juneteenth).map((x) => x.tier), ['notice', 'notice', 'likely']);
  assert.deepEqual(checkRevocation(calls, ctx()).map((x) => x.tier), ['notice', 'likely', 'likely']);
  // request on a Saturday: counting starts Monday; the 10th business day is Fri Jun 19
  const q = '3055550122';
  const sat = [
    call('2026-06-06T15:00:00Z', q, { outcome: 'dnc_request' }),
    call('2026-06-19T15:00:00Z', q),
    call('2026-06-20T15:00:00Z', q), // a Saturday after the deadline is still after it
  ];
  assert.deepEqual(checkRevocation(sat, ctx()).map((x) => x.tier), ['notice', 'likely']);
});

test('revocation: an inbound opt-out starts the clock; inbound calls are never flagged', () => {
  const p = '3055550123';
  const calls = [
    call('2026-06-01T15:00:00Z', p, { direction: 'in', outcome: 'dnc_request', dispoRaw: 'Stop Calling' }),
    call('2026-06-02T15:00:00Z', p, { direction: 'in' }),
    call('2026-06-30T15:00:00Z', p),
  ];
  const f = checkRevocation(calls, ctx());
  assert.equal(f.length, 1);
  assert.equal(f[0].row, calls[2].row);
  assert.equal(f[0].tier, 'likely');
  assert.match(f[0].message, /an inbound call marked "Stop Calling"/);
});

test('revocation: the earliest request sets the clock; a second opt-out row is flagged like any later call', () => {
  const p = '3055550124';
  const calls = [
    call('2026-06-30T15:00:00Z', p, { outcome: 'dnc_request' }),
    call('2026-06-01T15:00:00Z', p, { outcome: 'dnc_request' }),
    call('2026-06-02T15:00:00Z', '3055550125'),
  ];
  const f = checkRevocation(calls, ctx());
  assert.equal(f.length, 1);
  assert.equal(f[0].row, calls[0].row);
  assert.equal(f[0].tier, 'likely');
});

test('revocation: same timestamp is ordered by row', () => {
  const p = '3055550126';
  const a = call('2026-06-01T15:00:00Z', p);
  const b = call('2026-06-01T15:00:00Z', p, { outcome: 'dnc_request' });
  const c = call('2026-06-01T15:00:00Z', p);
  const f = checkRevocation([a, b, c], ctx());
  assert.deepEqual(f.map((x) => x.row), [c.row]);
});

test('revocation: day 0 is the local date in the export time zone', () => {
  const p = '3055550127';
  // Request at 2026-06-02T02:00Z: Tue Jun 2 in UTC, Mon Jun 1 (9 p.m.) in EST5.
  // Call at 2026-06-16T12:00Z: Jun 16 in both. Deadline Jun 16 (UTC) or Jun 15 (EST5).
  const calls = [call('2026-06-02T02:00:00Z', p, { outcome: 'dnc_request' }), call('2026-06-16T12:00:00Z', p)];
  assert.equal(checkRevocation(calls, ctx({ exportTimezone: 'UTC' }))[0].tier, 'notice');
  assert.equal(checkRevocation(calls, ctx({ exportTimezone: 'EST5' }))[0].tier, 'likely');
});

test('revocation: a call over the allowance but before the limit began is possible', () => {
  const extras = { ...EXTRAS, revocation: { ...EXTRAS.revocation, business_days: 10, history: [{ from: '2025-04-11' }, { from: '2026-11-25' }] } };
  const p = '3055550128';
  const calls = [
    call('2025-03-03T15:00:00Z', p, { outcome: 'dnc_request' }),
    call('2025-03-10T15:00:00Z', p), // inside
    call('2025-04-01T15:00:00Z', p), // over, before the limit began
    call('2025-04-11T15:00:00Z', p), // over, on the day it began
  ];
  const f = checkRevocation(calls, ctx({ extras }));
  assert.deepEqual(f.map((x) => x.tier), ['notice', 'possible', 'likely']);
  assert.match(f[1].message, /took effect on Fri Apr 11, 2025, after this call/);
});

test('revocation: no opt-outs, no findings', () => {
  assert.deepEqual(checkRevocation([call(T0), call(T0 + HOUR)], ctx()), []);
});

// ---------------------------------------------------------------- drop rate

function campaignCalls(campaign, startMs, days, live, dropped, phoneBase = 3055550130) {
  const out = [];
  const total = live + dropped;
  for (let i = 0; i < total; i++) {
    const ts = startMs + Math.floor((i * (days * DAY - HOUR)) / Math.max(1, total - 1));
    out.push(call(ts, String(phoneBase + (i % 60)), { campaign, outcome: i % Math.ceil(total / Math.max(dropped, 1)) === 0 && out.filter((c) => c.outcome === 'drop').length < dropped ? 'drop' : 'human' }));
  }
  // top up drops deterministically if rounding left some out
  let d = out.filter((c) => c.outcome === 'drop').length;
  for (let i = out.length - 1; i >= 0 && d < dropped; i--) if (out[i].outcome === 'human') { out[i].outcome = 'drop'; d += 1; }
  return out;
}

test('drop rate: over the limit across a full, large block is likely', () => {
  assert.equal(EXTRAS.abandonment.limit, 0.03);
  assert.equal(EXTRAS.abandonment.period_days, 30);
  const calls = campaignCalls('SOLAR', T0, 30, 100, 4);
  assert.equal(calls.filter((c) => c.outcome === 'drop').length, 4);
  const f = checkDropRate(calls, ctx());
  assert.equal(f.length, 1);
  const x = f[0];
  assert.equal(x.category, 'drop_rate');
  assert.equal(x.tier, 'likely');
  assert.equal(x.campaign, 'SOLAR');
  assert.equal(x.periodStartMs, T0);
  assert.equal(x.periodEndMs, T0 + 30 * DAY);
  assert.equal(x.answeredLive, 100);
  assert.equal(x.dropped, 4);
  assert.equal(x.rate, 4 / 104);
  assert.equal(x.limit, 0.03);
  assert.equal(x.citation, EXTRAS.abandonment.citation);
  assert.equal(x.sourceUrl, EXTRAS.abandonment.source_url);
  assert.match(x.message, /Campaign "SOLAR": 4 of 104 calls answered by a person were dropped \(3\.8%\) in the 30-day period Mon Jun 1, 2026 to Wed Jul 1, 2026; the limit is 3%/);
});

test('drop rate: exactly at the limit is not flagged', () => {
  const calls = campaignCalls('EDGE', T0, 30, 97, 3);
  assert.deepEqual(checkDropRate(calls, ctx()), []);
});

test('drop rate: machines, no-answers and inbound calls are not in the rate', () => {
  const calls = campaignCalls('MIX', T0, 30, 100, 3); // 3/103 = 2.9%
  for (let i = 0; i < 50; i++) calls.push(call(T0 + i * HOUR, '3055550190', { campaign: 'MIX', outcome: i % 2 ? 'machine' : 'no_answer' }));
  for (let i = 0; i < 20; i++) calls.push(call(T0 + i * HOUR, '3055550191', { campaign: 'MIX', outcome: 'drop', direction: 'in' }));
  assert.deepEqual(checkDropRate(calls, ctx()), []);
});

test('drop rate: fewer than 100 live + dropped calls is possible', () => {
  const f = checkDropRate(campaignCalls('SMALL', T0, 30, 95, 4), ctx());
  assert.equal(f.length, 1);
  assert.equal(f[0].tier, 'possible');
  assert.match(f[0].message, /small sample/);
  const g = checkDropRate(campaignCalls('JUST', T0, 30, 96, 4), ctx()); // exactly 100
  assert.equal(g[0].tier, 'likely');
});

test('drop rate: a block the file does not cover is possible', () => {
  const calls = campaignCalls('SHORT', T0, 10, 200, 20);
  const f = checkDropRate(calls, ctx());
  assert.equal(f.length, 1);
  assert.equal(f[0].tier, 'possible');
  assert.match(f[0].message, /file ends before/);
  // the same calls in a file that runs on (other campaign) to the end of the block: likely
  const longer = calls.concat([call(T0 + 29.5 * DAY, '3055550192', { campaign: 'OTHER', outcome: 'human' })]);
  const g = checkDropRate(longer, ctx()).filter((x) => x.campaign === 'SHORT');
  assert.equal(g[0].tier, 'likely');
  // ctx.fileToMs overrides what the calls show
  assert.equal(checkDropRate(calls, ctx({ fileToMs: T0 + 30 * DAY }))[0].tier, 'likely');
});

test('drop rate: blocks are consecutive 30-day periods from the campaign\'s first call, each judged alone', () => {
  const first = campaignCalls('TWO', T0, 30, 200, 2); // 1%: fine
  const second = campaignCalls('TWO', T0 + 30 * DAY, 30, 150, 15); // 9%
  const f = checkDropRate(first.concat(second), ctx());
  assert.equal(f.length, 1);
  assert.equal(f[0].periodStartMs, T0 + 30 * DAY);
  assert.equal(f[0].periodEndMs, T0 + 60 * DAY);
  assert.equal(f[0].dropped, 15);
  assert.equal(f[0].answeredLive, 150);
  assert.equal(f[0].tier, 'likely');
});

test('drop rate: campaigns are separate and a missing campaign is "(no campaign)"', () => {
  const a = campaignCalls('GOOD', T0, 30, 300, 1);
  const b = campaignCalls(null, T0, 30, 100, 10);
  const c = campaignCalls('', T0, 30, 20, 5);
  const f = checkDropRate(a.concat(b, c), ctx());
  assert.equal(f.length, 1);
  assert.equal(f[0].campaign, NO_CAMPAIGN);
  assert.equal(f[0].campaign, '(no campaign)');
  assert.equal(f[0].dropped, 15);
  assert.equal(f[0].answeredLive, 120);
  assert.match(f[0].message, /^Calls with no campaign:/);
});

test('drop rate: the period starts at the first call of the campaign, answered or not', () => {
  const lead = [call(T0 - 5 * DAY, '3055550193', { campaign: 'LATE', outcome: 'no_answer' })];
  const f = checkDropRate(lead.concat(campaignCalls('LATE', T0, 20, 100, 10)), ctx());
  assert.equal(f[0].periodStartMs, T0 - 5 * DAY);
});

test('every finding has a citation, a source URL and a message', () => {
  const p = '3055550140';
  const calls = [0, 1, 2, 3].map((h) => call(T0 + h * HOUR, p));
  calls.push(call(T0 + 4 * HOUR, p, { outcome: 'dnc_request' }), call(T0 + 40 * DAY, p));
  const all = [
    ...checkAttempts(calls, ctx()),
    ...checkDnc(calls, [{ phone: p, addedMs: null, source: null }], ctx()),
    ...checkRevocation(calls, ctx()),
    ...checkDropRate(campaignCalls('X', T0, 30, 100, 9), ctx()),
  ];
  assert.ok(all.length >= 8);
  for (const f of all) {
    assert.ok(f.citation && f.sourceUrl.startsWith('http') && f.message.length > 20, JSON.stringify(f));
    assert.ok(['likely', 'possible', 'notice'].includes(f.tier));
  }
});

test('revocation: a state that bars further calls at once makes a same-week call likely', () => {
  const WA = { state: 'WA', timezone: 'UTC', source: 'zip' };
  const calls = (cands, direction = 'out') => [
    call('2026-06-01T15:00:00Z', '3605550125', { outcome: 'dnc_request', direction, cands }),
    call('2026-06-02T15:00:00Z', '3605550125', { cands }),
  ];
  const tiers = (cands, direction) => checkRevocation(calls(cands, direction), ctx()).map((f) => f.tier);
  assert.deepEqual(tiers([WA]), ['likely']);
  assert.deepEqual(tiers([WA, GA]), ['possible']);
  assert.deepEqual(tiers([WA], 'in'), ['possible']);
  assert.deepEqual(tiers([GA]), ['notice']);
  // a statute that names no processing time is only ever possible
  const fl = checkRevocation(calls([FL]), ctx({ extras: { ...EXTRAS, state_opt_out: { FL: FL_OPT } } }));
  assert.deepEqual(fl.map((f) => f.tier), ['possible']);
});
