// Tests for auditor/engine/audit.js. All data is made up (555-01xx numbers).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DATA } from '../engine/data.js';
import { runAudit, auditText, createAudit, ENGINE_VERSION, CATEGORIES } from '../engine/audit.js';
import { localParts } from '../engine/tz.js';
import { candidatesFor } from '../engine/location.js';
import { checkHours } from '../engine/hours.js';

const EXTRAS = DATA.extras;
const HOUR = 3600000;
const DAY = 86400000;
let rowSeq = 0;
function call(iso, phone = '3055550101', extra = {}) {
  rowSeq += 1;
  return {
    row: rowSeq, tsMs: typeof iso === 'number' ? iso : Date.parse(iso), phone, state: null, zip: null,
    direction: 'out', outcome: 'no_answer', dispoRaw: 'NA', campaign: null, list: null, leadId: null,
    agent: null, durationSec: null, dialMode: null, ...extra,
  };
}
const audit = (calls, options = {}, dncList = []) =>
  runAudit({ calls, dncList, options: { exportTimezone: 'America/New_York', dialing: 'auto', ...options } });
// The same engine on fixed damages data, so the arithmetic tests do not move when the rule
// table is re-verified. PLAIN has no category map (the spec's plain rule); MAPPED has one.
const DAMAGES = { per_call_low: 500, per_call_high: 1500, repeat_calls_required: 2, repeat_window_months: 12, citation: 'Test damages', source_url: 'https://example.test/damages', verified: true };
const MAP = {
  calling_hours: { confidence: 'likely' }, national_dnc: { confidence: 'likely' }, internal_dnc: { confidence: 'possible' },
  revocation: { confidence: 'possible' }, abandonment: { confidence: 'possible' }, state_attempt_caps: { confidence: 'n/a' },
};
const engineWith = (extras) => createAudit({ data: { ...DATA, extras: { ...EXTRAS, ...extras } }, localParts, candidatesFor, checkHours });
const PLAIN = engineWith({ damages: DAMAGES });
const MAPPED = engineWith({ damages: { ...DAMAGES, category_map: MAP, subsection: { '227(c)(5)': { amount_wording: 'up to $500 in damages for each such violation' } } } });
const auditWith = (engine, calls, options = {}, dncList = []) =>
  engine.runAudit({ calls, dncList, options: { exportTimezone: 'America/New_York', dialing: 'auto', ...options } });
const cats = (report, row) => report.findings.filter((f) => f.row === row).map((f) => `${f.category}:${f.tier}`);

// ---------------------------------------------------------------- hours and holidays (real modules)

test('hours: a Florida number called at 8:30 p.m. Eastern is a likely finding citing the Florida rule', () => {
  const c = call('2026-06-02T00:30:00Z'); // Mon Jun 1, 8:30 p.m. EDT
  const ok = call('2026-06-01T18:00:00Z', '3055550102');
  const r = audit([c, ok]);
  assert.equal(r.findings.length, 1);
  const f = r.findings[0];
  assert.deepEqual(
    { row: f.row, tsMs: f.tsMs, phone: f.phone, category: f.category, tier: f.tier, state: f.state, timezone: f.timezone, localTime: f.localTime },
    { row: c.row, tsMs: c.tsMs, phone: c.phone, category: 'hours', tier: 'likely', state: 'FL', timezone: 'America/New_York', localTime: '2026-06-01T20:30' },
  );
  assert.equal(f.citation, DATA.states.FL.citation);
  assert.equal(f.sourceUrl, DATA.states.FL.source_url);
  assert.match(f.message, /Called at 8:30 p\.m\. local time on Mon Jun 1, 2026 in Florida \(America\/New_York\), outside Florida's calling hours/);
  assert.equal(r.summary.byCategory.hours.likely, 1);
  assert.deepEqual(r.summary.byState, { FL: { likely: 1, possible: 0 } });
});

test('hours: past 9 p.m. cites the state rule when the state has one, the federal rule otherwise', () => {
  const fl = call('2026-06-02T01:30:00Z'); // 9:30 p.m. EDT: federal and Florida both broken
  const ny = call('2026-06-02T01:30:00Z', '2125550101');
  const r = audit([fl, ny]);
  const byRow = Object.fromEntries(r.findings.map((f) => [f.row, f]));
  assert.equal(r.findings.length, 2); // one per category per call
  assert.equal(byRow[fl.row].citation, DATA.states.FL.citation);
  assert.equal(byRow[ny.row].tier, 'likely');
  assert.equal(byRow[ny.row].state, 'NY');
  if (!DATA.states.NY.has_state_hours) {
    assert.equal(byRow[ny.row].citation, DATA.federal.citation);
    assert.match(byRow[ny.row].message, /outside the federal calling hours/);
  }
});

test('hours: a violation in only some of the places the number could be is possible', () => {
  // Florida area code, lead record says Georgia. 8:30 p.m. Eastern breaks Florida's rule only.
  const c = call('2026-06-02T00:30:00Z', '3055550103', { state: 'GA' });
  const r = audit([c]);
  assert.deepEqual(cats(r, c.row), ['hours:possible']);
  assert.match(r.findings[0].message, /could also be in GA \(America\/New_York\)/);
  assert.equal(r.summary.exposure.flaggedLikelyCalls, 0);
  assert.equal(r.summary.exposure.flaggedPossibleCalls, 1);
  // two time zones: 8:30 a.m. Eastern is 7:30 a.m. Central
  const tz = call('2026-06-01T12:30:00Z', '2125550104', { state: 'IL' });
  const r2 = audit([tz]);
  assert.deepEqual(cats(r2, tz.row), ['hours:possible']);
  assert.equal(r2.findings[0].state, 'IL');
  assert.equal(r2.findings[0].localTime, '2026-06-01T07:30');
});

test('hours: an autodialer-only rule follows the dialing option (Maine, 6 p.m. on a weekday)', () => {
  assert.equal(DATA.states.ME.autodialer_only, true);
  const mk = (extra) => call('2026-06-01T22:00:00Z', '2075550101', extra); // 6 p.m. EDT, inside federal hours
  const unknown = audit([mk()], { dialing: 'unknown' });
  assert.deepEqual(unknown.findings.map((f) => f.tier), ['possible']);
  assert.match(unknown.findings[0].message, /covers autodialed calls only/);
  assert.ok(unknown.notes.some((n) => /Dial mode is unknown for 1 outbound call/.test(n)));
  const auto = audit([mk()], { dialing: 'auto' });
  assert.deepEqual(auto.findings.map((f) => f.tier), ['likely']);
  assert.equal(audit([mk()], { dialing: 'manual' }).findings.length, 0);
  // per-row dial mode overrides the option
  assert.equal(audit([mk({ dialMode: 'manual' })], { dialing: 'auto' }).findings.length, 0);
  assert.deepEqual(audit([mk({ dialMode: 'auto' })], { dialing: 'unknown' }).findings.map((f) => f.tier), ['likely']);
});

test('holiday: an Alabama number called on Christmas Day', () => {
  const c = call('2026-12-25T17:00:00Z', '2055550101'); // 11 a.m. Central
  const r = audit([c]);
  assert.deepEqual(cats(r, c.row), ['holiday:likely']);
  const f = r.findings[0];
  assert.equal(f.state, 'AL');
  assert.equal(f.localTime, '2026-12-25T11:00');
  assert.equal(f.citation, DATA.states.AL.citation);
  assert.match(f.message, /Christmas Day/);
  assert.match(f.message, /Alabama bars or shortens calling on holidays/);
  assert.equal(r.summary.byCategory.holiday.likely, 1);
});

test('a state column that agrees with the ZIP or area code does not add the state\'s other time zones', () => {
  // 8:30 p.m. Eastern is 7:30 p.m. in the Florida panhandle. A Miami number with state FL is
  // judged on Miami time; a toll-free number with only "FL" could be in either zone.
  const miami = call('2026-06-02T00:30:00Z', '3055550107', { state: 'FL' });
  const miamiZip = call('2026-06-02T00:30:00Z', '3055550108', { state: 'FL', zip: '33101' });
  const stateOnly = call('2026-06-02T00:30:00Z', '8005550109', { state: 'FL' });
  const r = audit([miami, miamiZip, stateOnly]);
  assert.deepEqual(cats(r, miami.row), ['hours:likely']);
  assert.deepEqual(cats(r, miamiZip.row), ['hours:likely']);
  assert.deepEqual(cats(r, stateOnly.row), ['hours:possible']);
  assert.ok(!/could also be/.test(r.findings.find((f) => f.row === miami.row).message));
});

test('holiday: a day that is a holiday only in some parishes is possible (Mardi Gras in Louisiana)', () => {
  const row = DATA.holidays.states.LA.dates.find((r) => r[2] === 1 && r[0].startsWith('2026-'));
  assert.ok(row, 'the holiday data has a parish-only day in 2026');
  const c = call(Date.parse(row[0] + 'T18:00:00Z'), '5045550101'); // midday Central
  const r = audit([c]);
  const f = r.findings.filter((x) => x.category === 'holiday');
  assert.equal(f.length, 1);
  assert.equal(f[0].tier, 'possible');
  assert.equal(f[0].state, 'LA');
  assert.match(f[0].message, /only in some counties or parishes/);
  assert.equal(f[0].dollars, null);
  // with local holidays switched off the day is not a holiday at all
  assert.equal(audit([c], { localHolidays: false }).findings.filter((x) => x.category === 'holiday').length, 0);
});

test('inbound calls are never flagged; calls with no location are counted, not checked for hours', () => {
  const inbound = call('2026-06-02T05:30:00Z', '3055550105', { direction: 'in' }); // 1:30 a.m.
  const tollFree = call('2026-06-02T05:30:00Z', '8005550106');
  const r = audit([inbound, tollFree]);
  assert.equal(r.findings.length, 0);
  assert.deepEqual([r.meta.inbound, r.meta.outbound, r.meta.noLocation, r.meta.callsAudited], [1, 1, 1, 2]);
  assert.ok(r.notes.some((n) => /1 outbound call had no usable location/.test(n)));
});

// ---------------------------------------------------------------- tier logic with a stand-in checkHours

function fakeAudit(violationsByState, candidates) {
  const seen = [];
  const a = createAudit({
    data: DATA,
    localParts,
    candidatesFor: () => candidates,
    checkHours: (tsMs, loc, opts) => {
      seen.push(opts);
      return { candidates, perCandidate: candidates.map((c) => ({ candidate: c, violations: violationsByState[c.state] || [] })) };
    },
  });
  return { ...a, seen };
}
const V = (kind, jurisdiction, autodialerOnly = false, extra = {}) => ({
  kind, jurisdiction, citation: `cite ${jurisdiction} ${kind}`, sourceUrl: `https://example.test/${jurisdiction}`,
  autodialerOnly, localTime: '2026-06-01T20:30', holidayName: kind === 'holiday' ? 'Test Day' : null, reason: 'r', ...extra,
});
const A = { state: 'AA', timezone: 'America/New_York', source: 'area_code' };
const B = { state: 'BB', timezone: 'America/Chicago', source: 'zip' };

test('tiers: likely only when every candidate has a violation that does not rest on an assumption', () => {
  const run = (viol, cands, dialing) => fakeAudit(viol, cands).runAudit({ calls: [call('2026-06-02T00:30:00Z')], options: { dialing } }).findings;
  // both candidates violate with ordinary rules
  let f = run({ AA: [V('hours', 'US')], BB: [V('hours', 'BB')] }, [A, B], 'unknown');
  assert.equal(f.length, 1);
  assert.equal(f[0].tier, 'likely');
  assert.equal(f[0].citation, 'cite BB hours'); // state rule preferred over federal
  assert.equal(f[0].state, 'BB');
  assert.equal(f[0].timezone, 'America/Chicago');
  assert.equal(f[0].localTime, '2026-06-01T19:30');
  // one candidate's only violation is autodialer-only and dialing is unknown
  f = run({ AA: [V('hours', 'US')], BB: [V('hours', 'BB', true)] }, [A, B], 'unknown');
  assert.equal(f[0].tier, 'possible');
  assert.equal(f[0].citation, 'cite US hours'); // the one that holds is cited
  assert.equal(run({ AA: [V('hours', 'US')], BB: [V('hours', 'BB', true)] }, [A, B], 'auto')[0].tier, 'likely');
  // autodialer-only plus an ordinary rule on the same candidate: not capped
  f = run({ AA: [V('hours', 'US'), V('hours', 'AA', true)] }, [A], 'unknown');
  assert.equal(f[0].tier, 'likely');
  assert.equal(f[0].citation, 'cite US hours');
  // only autodialer-only violations anywhere
  f = run({ AA: [V('hours', 'AA', true)] }, [A], 'unknown');
  assert.equal(f[0].tier, 'possible');
  // categories are judged separately; at most one finding per category per call
  f = run({ AA: [V('hours', 'US'), V('hours', 'AA'), V('holiday', 'AA')], BB: [V('hours', 'US')] }, [A, B], 'auto');
  assert.deepEqual(f.map((x) => `${x.category}:${x.tier}`), ['hours:likely', 'holiday:possible']);
  assert.match(f[1].message, /Test Day/);
});

test('the dialing option reaches checkHours as autodialed true/false, row dial mode first', () => {
  const a = fakeAudit({}, [A]);
  a.runAudit({ calls: [call(0), call(1, '3055550101', { dialMode: 'manual' })], options: { dialing: 'unknown', localHolidays: false } });
  a.runAudit({ calls: [call(0), call(1, '3055550101', { dialMode: 'auto' })], options: { dialing: 'manual' } });
  assert.deepEqual(a.seen, [
    { autodialed: true, localHolidays: false }, { autodialed: false, localHolidays: false },
    { autodialed: false, localHolidays: true }, { autodialed: true, localHolidays: true },
  ]);
});

// ---------------------------------------------------------------- the other checks through runAudit

test('attempts, dnc and revocation are wired in; dnc and revocation are both reported on one call', () => {
  const p = '3055550110';
  const calls = [
    call('2026-06-01T14:00:00Z', p),
    call('2026-06-01T15:00:00Z', p),
    call('2026-06-01T16:00:00Z', p, { outcome: 'dnc_request', dispoRaw: 'DNC' }),
    call('2026-06-01T17:00:00Z', p), // 4th in 24 h, same day as the opt-out
    call('2026-07-20T16:00:00Z', p), // long after the opt-out, and on the DNC list
  ];
  const dnc = [{ phone: p, addedMs: Date.parse('2026-06-01T16:00:00Z'), source: 'internal' }];
  const verifiedAll = engineWith({
    damages: DAMAGES,
    revocation: { ...EXTRAS.revocation, verified: true },
    dnc: { ...EXTRAS.dnc, internal: { ...EXTRAS.dnc.internal, verified: true } },
    attempt_caps: { ...EXTRAS.attempt_caps, FL: { ...EXTRAS.attempt_caps.FL, verified: true } },
  });
  const r = auditWith(verifiedAll, calls, {}, dnc);
  assert.deepEqual(cats(r, calls[2].row), []);
  assert.deepEqual(cats(r, calls[3].row), ['attempts:likely', 'revocation:possible']); // Florida bars the next call
  assert.deepEqual(cats(r, calls[4].row), ['dnc:likely', 'revocation:likely']);
  const ex = r.summary.exposure;
  assert.equal(ex.likelyCalls, 2); // two distinct calls, though three likely findings
  assert.equal(ex.possibleCalls, 0);
  assert.equal(ex.repeatLikelyCalls, 2);
  assert.equal(r.summary.byCategory.revocation.possible, 1);
  assert.deepEqual(r.summary.byState, { FL: { likely: 3, possible: 1 } });
  for (const f of r.findings) assert.equal(f.verified, true);
  assert.ok(!r.notes.some((n) => /not yet confirmed in an official source/.test(n)));
  // the real rule table gives the same findings, give or take the tier of unverified entries
  const real = audit(calls, {}, dnc);
  assert.deepEqual(real.findings.map((f) => `${f.row} ${f.category}`), r.findings.map((f) => `${f.row} ${f.category}`));
  assert.equal(real.findings.find((f) => f.category === 'attempts').verified, EXTRAS.attempt_caps.FL.verified === true);
});

test('a finding that rests on an unconfirmed rule entry is capped at possible and named in the notes', () => {
  const p = '3055550112';
  const calls = [call('2026-06-01T16:00:00Z', p, { outcome: 'dnc_request' }), call('2026-07-20T16:00:00Z', p)];
  const draft = engineWith({ damages: { ...DAMAGES, verified: false }, revocation: { ...EXTRAS.revocation, verified: false } });
  const r = auditWith(draft, calls);
  assert.deepEqual(r.findings.map((f) => [f.category, f.tier, f.verified]), [['revocation', 'possible', false]]);
  assert.match(r.findings[0].message, /not yet confirmed in an official source/);
  assert.ok(r.notes.some((n) => /rest on rule entries not yet confirmed/.test(n) && n.includes(EXTRAS.revocation.citation)));
  assert.ok(r.notes.some((n) => /per-call dollar range .* is not yet confirmed/.test(n)));
  assert.equal(r.summary.exposure.likelyCalls, 0);
  assert.equal(r.summary.exposure.possibleCalls, 1);
});

test('business days use the real federal holiday calendar (Juneteenth 2026)', () => {
  assert.ok(DATA.holidays.federal.includes('2026-06-19'));
  const p = '3055550111';
  const calls = [
    call('2026-06-08T15:00:00Z', p, { outcome: 'dnc_request' }),
    call('2026-06-23T15:00:00Z', p), // 10th business day because Fri Jun 19 is a holiday
    call('2026-06-24T15:00:00Z', p),
  ];
  const r = audit(calls);
  // inside the federal allowance, but Florida's statute bars the next call: possible
  assert.deepEqual(r.findings.map((f) => f.tier), ['possible', 'likely']);
});

test('drop rate comes back in campaignFindings and the summary, with no dollar figure', () => {
  const calls = [];
  const t0 = Date.parse('2026-06-01T14:00:00Z');
  for (let i = 0; i < 120; i++) {
    calls.push(call(t0 + Math.floor(i / 4) * DAY + (i % 4) * HOUR, String(3055550200 + i), { campaign: 'SOLAR', outcome: i % 10 === 0 ? 'drop' : 'human' }));
  }
  const r = audit(calls);
  assert.equal(r.campaignFindings.length, 1);
  assert.equal(r.campaignFindings[0].campaign, 'SOLAR');
  assert.equal(r.campaignFindings[0].tier, 'likely');
  assert.equal(r.campaignFindings[0].dropped, 12);
  assert.equal(r.summary.byCategory.drop_rate.likely, 1);
  assert.equal(r.findings.length, 0);
  assert.deepEqual([r.summary.exposure.likelyCalls, r.summary.exposure.low, r.summary.exposure.high], [0, 0, 0]);
});

// ---------------------------------------------------------------- exposure arithmetic

test('exposure: distinct calls times the statutory range; repeat figures need 2+ likely calls in 12 months', () => {
  const low = DAMAGES.per_call_low;
  const high = DAMAGES.per_call_high;
  const late = (iso, phone, extra) => call(iso, phone, extra); // all at 9:30 p.m. Eastern or later
  const calls = [
    // phone A: two likely calls 11 months apart -> both repeat
    late('2025-01-10T03:30:00Z', '3055550120'), late('2025-12-09T03:30:00Z', '3055550120'),
    // phone B: two likely calls 13 months apart -> neither
    late('2025-01-10T03:30:00Z', '3055550121'), late('2026-02-11T03:30:00Z', '3055550121'),
    // phone C: one likely call
    late('2025-06-10T02:30:00Z', '3055550122'),
    // phone D: likely, likely (5 months), then one 14 months later -> first two only
    late('2025-01-10T03:30:00Z', '3055550123'), late('2025-06-10T02:30:00Z', '3055550123'), late('2026-08-11T02:30:00Z', '3055550123'),
    // phone E: one likely and one possible -> not a repeat
    late('2025-06-10T02:30:00Z', '3055550124'), late('2025-06-11T00:30:00Z', '3055550124', { state: 'GA' }),
    // phone F: exactly 12 months apart -> both repeat
    late('2025-03-10T02:30:00Z', '3055550125'), late('2026-03-10T02:30:00Z', '3055550125'),
    // fine
    late('2025-06-10T18:00:00Z', '3055550126'),
  ];
  const r = auditWith(PLAIN, calls);
  const ex = r.summary.exposure;
  assert.equal(ex.likelyCalls, 11);
  assert.equal(ex.low, 11 * low);
  assert.equal(ex.high, 11 * high);
  assert.equal(ex.possibleCalls, 1);
  assert.equal(ex.possibleLow, low);
  assert.equal(ex.possibleHigh, high);
  assert.equal(ex.repeatLikelyCalls, 6);
  assert.equal(ex.repeatLow, 6 * low);
  assert.equal(ex.repeatHigh, 6 * high);
  assert.equal(ex.perCallLow, low);
  assert.equal(ex.perCallHigh, high);
  assert.equal(ex.basis[0].citation, DAMAGES.citation);
  assert.equal(ex.basis[0].sourceUrl, DAMAGES.source_url);
  assert.equal(ex.low, 5500);
  assert.equal(ex.high, 16500);
  assert.equal(ex.repeatLow, 3000);
  // the real rule table: same counts of flagged calls, figures still calls x range
  const real = audit(calls).summary.exposure;
  assert.equal(real.flaggedLikelyCalls, 11);
  assert.equal(real.flaggedPossibleCalls, 1);
  assert.equal(real.low, real.likelyCalls * EXTRAS.damages.per_call_low);
  assert.equal(real.high, real.likelyCalls * EXTRAS.damages.per_call_high);
  assert.equal(real.repeatHigh, real.repeatLikelyCalls * EXTRAS.damages.per_call_high);
  assert.equal(real.basis[0].citation, EXTRAS.damages.citation);
});

test('exposure with a category map: state-law findings get no figure, contested categories count as possible', () => {
  const p = '3055550131';
  const calls = [
    call('2026-06-02T00:30:00Z', '3055550132'), // 8:30 p.m.: Florida's window only -> no figure
    call('2026-06-02T01:30:00Z', '3055550133'), // 9:30 p.m.: federal rule too -> likely
    call('2026-06-01T14:00:00Z', p), call('2026-06-01T15:00:00Z', p), call('2026-06-01T16:00:00Z', p),
    call('2026-06-01T17:00:00Z', p), // attempts likely -> no figure
    call('2026-06-01T18:00:00Z', '3055550134', { outcome: 'dnc_request' }),
    call('2026-07-20T18:00:00Z', '3055550134'), // revocation likely -> possible figure
    call('2026-07-20T18:00:00Z', '3055550135'), // national DNC -> likely
    call('2026-07-20T18:00:00Z', '3055550136'), // internal DNC -> possible figure
    call('2026-12-25T17:00:00Z', '2055550137'), // Alabama holiday -> no figure
  ];
  const dnc = [
    { phone: '3055550135', addedMs: Date.parse('2026-01-05T12:00:00Z'), source: 'national' },
    { phone: '3055550136', addedMs: Date.parse('2026-01-05T12:00:00Z'), source: 'internal' },
  ];
  const r = auditWith(MAPPED, calls, {}, dnc);
  const dollars = Object.fromEntries(r.findings.map((f) => [`${f.row}:${f.category}`, f.dollars]));
  assert.deepEqual(dollars, {
    [`${calls[0].row}:hours`]: null,
    [`${calls[1].row}:hours`]: 'likely',
    [`${calls[5].row}:attempts`]: null,
    [`${calls[7].row}:revocation`]: 'possible',
    [`${calls[8].row}:dnc`]: 'likely',
    [`${calls[9].row}:dnc`]: 'possible',
    [`${calls[10].row}:holiday`]: null,
  });
  for (const f of r.findings) if (f.category !== 'revocation' || f.verified) assert.ok(['likely', 'possible'].includes(f.tier));
  const ex = r.summary.exposure;
  assert.deepEqual([ex.likelyCalls, ex.low, ex.high], [2, 1000, 3000]);
  assert.deepEqual([ex.possibleCalls, ex.possibleLow, ex.possibleHigh], [2, 1000, 3000]);
  assert.equal(ex.flaggedLikelyCalls + ex.flaggedPossibleCalls, 7);
  assert.equal(ex.repeatLikelyCalls, 0);
  assert.ok(r.notes.some((n) => /Not every flagged call has a dollar figure/.test(n) && n.includes('up to $500')));
  // without the map every likely call is in the figure
  const plain = auditWith(PLAIN, calls, {}, dnc).summary.exposure;
  assert.equal(plain.likelyCalls, plain.flaggedLikelyCalls);
  assert.equal(plain.possibleCalls, plain.flaggedPossibleCalls);
});

test('exposure: a call with a likely and a possible finding counts once, as likely; notices never count', () => {
  const p = '3055550130';
  const calls = [
    call('2026-06-01T14:00:00Z', p, { outcome: 'dnc_request' }),
    call('2026-06-02T01:30:00Z', p), // hours likely + revocation notice
    call('2026-06-02T14:00:00Z', p), // revocation notice only
  ];
  const r = auditWith(PLAIN, calls, {}, [{ phone: p, addedMs: null, source: null }]); // + dnc possible on all three
  const ex = r.summary.exposure;
  assert.equal(ex.likelyCalls, 1);
  assert.equal(ex.possibleCalls, 2);
  assert.equal(ex.repeatLikelyCalls, 0);
});

// ---------------------------------------------------------------- meta, summary shape, notes

test('report shape: meta, summary keys, engine version from one constant', () => {
  const calls = [call('2026-06-01T14:00:00Z'), call('2026-06-03T14:00:00Z', '4045550101', { direction: 'in' })];
  const r = runAudit({
    calls,
    options: { exportTimezone: 'America/Chicago', dialing: 'bogus', skipped: [{ row: 9, reason: 'no phone' }], timeWarnings: 2, dispositions: { NA: { count: 2, outcome: 'no_answer' } }, rows: 3 },
  });
  assert.deepEqual(Object.keys(r), ['meta', 'findings', 'campaignFindings', 'summary', 'notes']);
  assert.deepEqual(r.meta, {
    rows: 3, callsAudited: 2, outbound: 1, inbound: 1, skipped: [{ row: 9, reason: 'no phone' }],
    dateRange: { fromMs: calls[0].tsMs, toMs: calls[1].tsMs }, exportTimezone: 'America/Chicago', dialing: 'unknown',
    timeWarnings: 2, rulesRetrieved: DATA.retrieved, lawyerReviewed: false, engineVersion: ENGINE_VERSION,
    dispositions: { NA: { count: 2, outcome: 'no_answer' } }, noLocation: 0,
  });
  assert.match(ENGINE_VERSION, /^\d+\.\d+\.\d+$/);
  assert.deepEqual(Object.keys(r.summary.byCategory), CATEGORIES);
  for (const c of CATEGORIES) assert.deepEqual(r.summary.byCategory[c], { likely: 0, possible: 0, notice: 0 });
  assert.deepEqual(Object.keys(r.summary.exposure), [
    'likelyCalls', 'low', 'high', 'possibleCalls', 'possibleLow', 'possibleHigh',
    'repeatLikelyCalls', 'repeatLow', 'repeatHigh', 'perCallLow', 'perCallHigh', 'basis',
    'flaggedLikelyCalls', 'flaggedPossibleCalls', 'byCategoryMap', // additions to the spec shape
  ]);
  JSON.stringify(r); // serialisable
});

test('notes: the caveats that apply to this file, and only those', () => {
  const has = (r, re) => r.notes.some((n) => re.test(n));
  const short = audit([call('2026-06-01T14:00:00Z')], { dialing: 'unknown' });
  assert.ok(has(short, /No do-not-call list was supplied/));
  assert.ok(has(short, /less than the 30-day period/));
  assert.ok(has(short, /Dial mode is unknown/));
  assert.ok(has(short, /Exemptions are not modelled: prior express consent, an established business relationship/));
  assert.ok(has(short, /not been reviewed by a lawyer/));
  assert.ok(has(short, /No row in the file is marked as a do-not-call request/));
  assert.ok(!has(short, /no usable location/));
  assert.ok(!has(short, /not yet confirmed/)); // nothing flagged, so no unverified entry was used
  assert.ok(!has(short, /Dollar exposure/));

  const long = audit(
    [call('2026-06-01T14:00:00Z'), call('2026-07-15T14:00:00Z', '3055550101', { outcome: 'dnc_request' }), call('2026-07-15T15:00:00Z', '3055550101', { dialMode: 'auto' })],
    { dialing: 'auto' },
    [{ phone: '3055550199', addedMs: 0, source: 'national' }],
  );
  assert.ok(!has(long, /No do-not-call list was supplied/));
  assert.ok(!has(long, /less than the 30-day period/));
  assert.ok(!has(long, /Dial mode is unknown/));
  assert.ok(!has(long, /No row in the file is marked/));
  assert.ok(has(long, /Exemptions are not modelled/));

  const manual = audit([call('2026-06-01T14:00:00Z')], { dialing: 'manual' });
  assert.ok(has(manual, /dialed manually/));
  const undated = auditWith(PLAIN, [call('2026-06-01T14:00:00Z')], {}, [{ phone: '3055550101', addedMs: null, source: null }]);
  assert.ok(has(undated, /do-not-call entries have no date/));
  assert.ok(has(undated, /Dollar exposure is arithmetic/));
  const withParse = runAudit({ calls: [call('2026-06-01T14:00:00Z')], options: { timeWarnings: 1, parseNotes: ['1 row(s) have a wall-clock time that does not exist'] } });
  assert.ok(has(withParse, /wall-clock time that does not exist/));
  assert.ok(!has(withParse, /daylight-saving change \(a clock time/));
  assert.ok(has(runAudit({ calls: [call('2026-06-01T14:00:00Z')], options: { timeWarnings: 1 } }), /daylight-saving change \(a clock time/));
  const empty = audit([]);
  assert.ok(has(empty, /No usable calls/));
  assert.deepEqual(empty.meta.dateRange, { fromMs: null, toMs: null });
});

test('findings come back in row order, then category order', () => {
  const p = '3055550140';
  const calls = [3, 2, 1, 0].map((h) => call(Date.parse('2026-06-02T01:30:00Z') + h * HOUR, p)); // file order is newest first
  const r = audit(calls);
  const rows = r.findings.map((f) => f.row);
  assert.deepEqual(rows, [...rows].sort((a, b) => a - b));
  assert.deepEqual(cats(r, calls[0].row), ['hours:likely', 'attempts:likely']);
});

// ---------------------------------------------------------------- end to end from CSV text

const CSV = [
  'call_date,phone_number,status,campaign_id,list_id,length_in_sec,user,lead_id,state,postal_code',
  '2026-06-01 10:00:00,3055550150,NA,SOLAR,101,0,VDAD,1,FL,33101',
  '2026-06-01 11:00:00,3055550150,NA,SOLAR,101,0,VDAD,1,FL,33101',
  '2026-06-01 12:00:00,3055550150,B,SOLAR,101,0,VDAD,1,FL,33101',
  '2026-06-01 13:00:00,3055550150,NA,SOLAR,101,0,VDAD,1,FL,33101', // 4th in 24 h
  '2026-06-01 20:30:00,3055550151,SALE,SOLAR,101,340,agent7,2,FL,33101', // after 8 p.m. in Florida
  '2026-06-01 21:30:00,2125550152,NI,SOLAR,101,40,agent7,3,NY,10001', // after 9 p.m.
  '2026-06-02 10:00:00,2125550153,DNC,SOLAR,101,20,agent7,4,NY,10001', // opt-out
  '2026-06-03 10:00:00,2125550153,NA,SOLAR,101,0,VDAD,4,NY,10001', // inside the allowance
  '2026-06-30 10:00:00,2125550153,NA,SOLAR,101,0,VDAD,4,NY,10001', // over it
  '2026-06-30 10:05:00,2125550154,NA,SOLAR,101,0,VDAD,5,NY,10001', // on the DNC list since January
  '2026-06-30 10:06:00,2125550155,DROP,SOLAR,101,0,VDAD,6,NY,10001',
  '2026-06-30 10:07:00,,NA,SOLAR,101,0,VDAD,7,NY,10001', // no phone
  '',
].join('\n');
const DNC = 'phone,date_added,source\n2125550154,2026-01-05,national\n';

test('auditText: a made-up VICIdial export end to end', () => {
  const r = auditText(CSV, { exportTimezone: 'America/New_York', dncText: DNC, dialing: 'auto' });
  assert.equal(r.meta.error, undefined);
  assert.equal(r.meta.callsAudited, 11);
  assert.equal(r.meta.skipped.length, 1);
  assert.equal(r.meta.rows, 12);
  assert.equal(r.meta.exportTimezone, 'America/New_York');
  assert.equal(r.meta.dncEntries, 1);
  const got = r.findings.map((f) => `${f.row} ${f.category} ${f.tier}`);
  assert.deepEqual(got, [
    '4 attempts likely',
    '5 hours likely',
    '6 hours likely',
    '8 revocation notice',
    '9 revocation likely',
    '10 dnc likely',
  ]);
  assert.equal(r.findings[0].phone, '3055550150');
  assert.equal(r.findings[1].localTime, '2026-06-01T20:30');
  assert.equal(r.campaignFindings.length, 1); // 1 drop of 3 live + dropped: over 3%, tiny sample
  assert.equal(r.campaignFindings[0].tier, 'possible');
  assert.equal(r.campaignFindings[0].answeredLive, 2);
  assert.equal(r.summary.exposure.flaggedLikelyCalls, 5);
  assert.equal(r.summary.exposure.low, r.summary.exposure.likelyCalls * EXTRAS.damages.per_call_low);
  for (const f of r.findings) assert.ok(f.citation && f.sourceUrl && f.message, JSON.stringify(f));
  assert.equal(r.summary.byCategory.revocation.notice, 1);
  assert.deepEqual(r.summary.byState, { FL: { likely: 2, possible: 0 }, NY: { likely: 3, possible: 0 } });
  assert.equal(r.meta.dispositions.NA.outcome, 'no_answer');
});

test('auditText: a column override and the export time zone both matter', () => {
  // read as Pacific time, 20:30 is 11:30 p.m. Eastern: Florida and New York rows are both late
  const r = auditText(CSV, { exportTimezone: 'America/Los_Angeles', dialing: 'auto' });
  assert.ok(r.findings.filter((f) => f.category === 'hours').length >= 2);
  assert.equal(r.findings.find((f) => f.row === 5).localTime, '2026-06-01T23:30');
  assert.ok(r.notes.some((n) => /No do-not-call list was supplied/.test(n)));
  // point "phone" at the lead id column: nothing usable, nothing thrown
  const bad = auditText(CSV, { exportTimezone: 'America/New_York', mapping: { phone: 7 } });
  assert.equal(bad.meta.callsAudited, 0);
  assert.equal(bad.findings.length, 0);
});

test('auditText: a file with no phone or time column gives an empty report with an explanation', () => {
  const r = auditText('name,colour\nA,red\nB,blue\n', { exportTimezone: 'America/New_York' });
  assert.match(r.meta.error, /Could not find a/);
  assert.equal(r.meta.callsAudited, 0);
  assert.equal(r.notes.length, 1);
  assert.match(r.notes[0], /name, colour/);
  const empty = auditText('', { exportTimezone: 'America/New_York' });
  assert.equal(empty.meta.callsAudited, 0);
});

// ---------------------------------------------------------------- scale

test('200,000 calls audit in a few seconds with the real modules', () => {
  // Deterministic made-up log: 40,000 phones x 5 calls over 45 days, 12 area codes.
  const npas = ['305', '212', '404', '207', '312', '213', '205', '405', '503', '301', '702', '800'];
  const states = ['FL', 'NY', 'GA', 'ME', 'IL', 'CA', 'AL', 'OK', 'OR', 'MD', 'NV', null];
  const outcomes = ['no_answer', 'human', 'machine', 'busy', 'human', 'no_answer', 'human', 'other'];
  const t0 = Date.parse('2026-05-01T12:00:00Z');
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const calls = [];
  let row = 0;
  for (let p = 0; p < 40000; p++) {
    const k = p % npas.length;
    const phoneId = npas[k] + '555' + String(Math.floor(p / npas.length)).padStart(4, '0'); // fictional 555 exchange
    const base = t0 + Math.floor(rnd() * 44 * DAY);
    for (let j = 0; j < 5; j++) {
      row += 1;
      const r = rnd();
      calls.push({
        row, tsMs: base + Math.floor(rnd() * 30 * HOUR), phone: phoneId, state: p % 3 === 0 ? states[k] : null, zip: null,
        direction: r < 0.03 ? 'in' : 'out', outcome: r > 0.995 ? 'dnc_request' : r > 0.98 ? 'drop' : outcomes[(p + j) % outcomes.length],
        dispoRaw: 'X', campaign: 'C' + (p % 7), list: null, leadId: null, agent: null, durationSec: null, dialMode: null,
      });
    }
  }
  assert.equal(calls.length, 200000);
  const dnc = [];
  for (let p = 0; p < 40000; p += 40) dnc.push({ phone: calls[p * 5].phone, addedMs: p % 80 ? t0 - 60 * DAY : null, source: p % 120 ? 'national' : null });
  const started = performance.now();
  const r = runAudit({ calls, dncList: dnc, options: { exportTimezone: 'America/New_York', dialing: 'unknown' } });
  const ms = performance.now() - started;
  console.log(`    200,000 calls: ${Math.round(ms)} ms, ${r.findings.length} findings, ${r.campaignFindings.length} campaign findings`);
  assert.equal(r.meta.callsAudited, 200000);
  assert.ok(r.findings.length > 1000);
  for (const c of ['hours', 'attempts', 'dnc', 'revocation']) {
    assert.ok(r.summary.byCategory[c].likely + r.summary.byCategory[c].possible + r.summary.byCategory[c].notice > 0, c);
  }
  assert.ok(r.campaignFindings.length > 0);
  // at most one finding per category per call
  const seen = new Set();
  for (const f of r.findings) {
    const key = f.row + ':' + f.category;
    assert.ok(!seen.has(key), key);
    seen.add(key);
  }
  assert.ok(ms < 8000, `took ${Math.round(ms)} ms`);
});
