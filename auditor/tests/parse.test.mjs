// Tests for auditor/engine/parse.js. Every fixture under fixtures/exports is invented
// (555-01xx numbers, made-up names); none comes from a real dialer account.
// Runs against the real ../engine/tz.js.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  parseCsv, guessMapping, normalizeCalls, parseDncList, parseTimestamp, parseTimestampParts,
  normalizePhone, mapDisposition, normalizeDirection, normalizeDialMode, normalizeState, normalizeZip,
  parseDuration, normalizeDncSource, sniffDelimiter, OUTCOMES, ROLES,
} from '../engine/parse.js';
import { zonedToUtc, isValidZone } from '../engine/tz.js';

const fx = (name) => readFileSync(fileURLToPath(new URL(`./fixtures/exports/${name}`, import.meta.url)), 'utf8');
const NY = 'America/New_York';
const utc = (y, m, d, hh = 0, mm = 0, ss = 0) => Date.UTC(y, m - 1, d, hh, mm, ss);
const load = (name, opts = { exportTimezone: NY }) => {
  const parsed = parseCsv(fx(name));
  const mapping = guessMapping(parsed.headers, parsed.rows.slice(0, 200));
  const out = normalizeCalls(parsed, mapping, opts);
  return { parsed, mapping, ...out };
};
const col = (parsed, mapping, role) => (mapping.columns[role] === null ? null : parsed.headers[mapping.columns[role]]);

// ---------------------------------------------------------------- parseCsv

test('parseCsv: quoted fields, doubled quotes, embedded newlines and delimiters', () => {
  const p = parseCsv('a,b,c\r\n1,"x, y","he said ""hi"""\r\n2,"line1\nline2",z\r\n');
  assert.deepEqual(p.headers, ['a', 'b', 'c']);
  assert.deepEqual(p.rows, [['1', 'x, y', 'he said "hi"'], ['2', 'line1\nline2', 'z']]);
  assert.equal(p.delimiter, ',');
  assert.equal(p.hasHeader, true);
  assert.equal(p.rowNumbers, null);
});

test('parseCsv: BOM, CRLF, lone CR, trailing blank lines', () => {
  assert.deepEqual(parseCsv('\ufeffa,b\r\n1,2\r\n\r\n\r\n').headers, ['a', 'b']);
  assert.deepEqual(parseCsv('\ufeffa,b\r\n1,2\r\n\r\n\r\n').rows, [['1', '2']]);
  assert.deepEqual(parseCsv('a,b\r1,2\r3,4').rows, [['1', '2'], ['3', '4']]);
  assert.deepEqual(parseCsv('a,b\n1,2').rows, [['1', '2']]);
  assert.deepEqual(parseCsv('"a","b"\n"1","2"').rows, [['1', '2']]);
});

test('parseCsv: delimiter sniffing', () => {
  assert.equal(parseCsv('a\tb\tc\n1\t2,5\t3\n').delimiter, '\t');
  assert.equal(parseCsv('a;b;c\n1;2,5;3\n').delimiter, ';');
  assert.equal(parseCsv('a|b|c\n1|2|3\n').delimiter, '|');
  assert.equal(parseCsv('a,b,c\n1,2;3,4|5\n').delimiter, ',');
  assert.equal(sniffDelimiter('name;"x,y,z,w";c\n1;"p,q,r,s";3\n'), ';', 'commas inside quotes do not count');
  assert.equal(parseCsv('phone\n3055550101\n').delimiter, ',', 'single column defaults to comma');
});

test('parseCsv: ragged rows are padded, long rows keep extras, trailing delimiter tolerated', () => {
  const p = parseCsv('a,b,c\n1\n1,2,3,4\n1,2\n');
  assert.deepEqual(p.rows, [['1', '', ''], ['1', '2', '3', '4'], ['1', '2', '']]);
  const q = parseCsv('a|b|\n1|2|\n');
  assert.deepEqual(q.headers, ['a', 'b']);
  assert.equal(q.rows[0][0], '1');
});

test('parseCsv: interior blank lines are dropped but row numbers still match the file', () => {
  const p = parseCsv('a,b\n1,2\n\n , \n3,4\n');
  assert.deepEqual(p.rows, [['1', '2'], ['3', '4']]);
  assert.deepEqual(p.rowNumbers, [1, 4]);
});

test('parseCsv: empty input and header-only input', () => {
  assert.deepEqual(parseCsv('').rows, []);
  assert.deepEqual(parseCsv('').headers, []);
  const p = parseCsv('call_date,phone_number\n');
  assert.deepEqual(p.headers, ['call_date', 'phone_number']);
  assert.deepEqual(p.rows, []);
  assert.throws(() => parseCsv(null), TypeError);
});

test('parseCsv: stray quote inside an unquoted field is literal; unterminated quote does not hang', () => {
  assert.deepEqual(parseCsv('a,b\n5\'10",x\n').rows, [['5\'10"', 'x']]);
  const p = parseCsv('a,b\n1,"never closed\n2,3\n');
  assert.equal(p.rows.length, 1);
  assert.equal(p.rows[0][1], 'never closed\n2,3\n');
});

test('parseCsv: a file with no header row is detected', () => {
  const p = parseCsv(fx('headerless_sniff.csv'));
  assert.equal(p.hasHeader, false);
  assert.deepEqual(p.headers, ['col1', 'col2', 'col3', 'col4', 'col5']);
  assert.equal(p.rows.length, 4);
});

test('parseCsv: 200,000 rows parse in linear time', () => {
  const build = (n, quoted) => {
    const lines = ['call_date,phone_number,status,campaign_id,length_in_sec,comments'];
    for (let i = 0; i < n; i++) {
      const sec = String(i % 60).padStart(2, '0');
      const min = String(Math.floor(i / 60) % 60).padStart(2, '0');
      const hr = String(8 + (Math.floor(i / 3600) % 12)).padStart(2, '0');
      const day = String(1 + (Math.floor(i / 43200) % 28)).padStart(2, '0');
      const phone = `305555${String(i % 10000).padStart(4, '0')}`;
      lines.push(`2026-03-${day} ${hr}:${min}:${sec},${phone},NA,CAMP${i % 7},${i % 90},${quoted ? '"made up, row ""' + i + '"""' : 'made up'}`);
    }
    return lines.join('\n') + '\n';
  };
  const time = (text) => {
    const t0 = performance.now();
    const p = parseCsv(text);
    return { ms: performance.now() - t0, p };
  };
  for (const quoted of [false, true]) {
    const small = build(50000, quoted);
    const big = build(200000, quoted);
    time(small); // warm up
    const a = Math.min(time(small).ms, time(small).ms);
    const r = time(big);
    const b = Math.min(r.ms, time(big).ms);
    assert.equal(r.p.rows.length, 200000);
    assert.equal(r.p.rows[199999].length, 6);
    if (quoted) assert.equal(r.p.rows[199999][5], 'made up, row "199999"');
    console.log(`    parseCsv ${quoted ? 'quoted' : 'plain'}: 50k rows ${a.toFixed(0)} ms, 200k rows ${b.toFixed(0)} ms`);
    assert.ok(b < 3000, `200k rows took ${b} ms`);
    assert.ok(b < a * 12 + 50, `not linear: 50k ${a} ms, 200k ${b} ms`);
  }
});

test('normalizeCalls: 200,000 rows in well under a few seconds', () => {
  const lines = ['call_date,phone_number,status,campaign_id,length_in_sec,user,state,postal_code'];
  for (let i = 0; i < 200000; i++) {
    const sec = String(i % 60).padStart(2, '0');
    const min = String(Math.floor(i / 60) % 60).padStart(2, '0');
    const hr = String(8 + (Math.floor(i / 3600) % 12)).padStart(2, '0');
    const day = String(1 + (Math.floor(i / 43200) % 28)).padStart(2, '0');
    lines.push(`2026-03-${day} ${hr}:${min}:${sec},305555${String(i % 10000).padStart(4, '0')},${['NA', 'AA', 'SALE', 'DROP', 'B'][i % 5]},CAMP${i % 7},${i % 90},VDAD,FL,33101`);
  }
  const text = lines.join('\n');
  const t0 = performance.now();
  const parsed = parseCsv(text);
  const mapping = guessMapping(parsed.headers, parsed.rows.slice(0, 200));
  const out = normalizeCalls(parsed, mapping, { exportTimezone: NY });
  const ms = performance.now() - t0;
  console.log(`    parse + guess + normalise 200k rows: ${ms.toFixed(0)} ms`);
  assert.equal(out.calls.length, 200000);
  assert.equal(out.skipped.length, 0);
  assert.equal(out.dispositions.DROP.count, 40000);
  assert.ok(ms < 4000, `took ${ms} ms`);
});

// ---------------------------------------------------------------- timestamps

test('timestamps: every documented format lands on the same instant', () => {
  const want = zonedToUtc(2026, 3, 2, 14, 5, 9, NY).tsMs;
  assert.equal(want, utc(2026, 3, 2, 19, 5, 9));
  const o = { exportTimezone: NY };
  for (const s of [
    '2026-03-02 14:05:09', '2026-03-02T14:05:09', '2026-03-02T14:05:09.250', '2026/03/02 14:05:09',
    '03/02/2026 14:05:09', '03/02/2026 02:05:09 PM', '3/2/2026 2:05:09 pm', '3/2/26 2:05:09 PM', '03-02-2026 14:05:09',
    '3/2/26 2:05:09 p.m.', '20260302140509', 'Mon, 2 Mar 2026 14:05:09', '02 Mar 2026 14:05:09', '2-Mar-2026 14:05:09',
    'Mar 2, 2026 2:05:09 PM', 'March 2, 2026 14:05:09', "'2026-03-02 14:05:09", '  2026-03-02 14:05:09  ',
  ]) {
    const r = parseTimestamp(s, o);
    assert.equal(r.tsMs, want, s);
    assert.equal(r.warning, null, s);
  }
  const wantMin = utc(2026, 3, 2, 19, 5, 0);
  for (const s of ['2026-03-02 14:05', '2026-03-02T14:05', '03/02/2026 14:05', '03/02/2026 2:05 PM', '3/2/26 2:05 pm',
    '3/2/26 2:05 p', '202603021405']) {
    assert.equal(parseTimestamp(s, o).tsMs, wantMin, s);
  }
});

test('timestamps: Z or a numeric offset wins over the export time zone', () => {
  const o = { exportTimezone: 'America/Los_Angeles' };
  assert.equal(parseTimestamp('2026-03-02T14:05:09Z', o).tsMs, utc(2026, 3, 2, 14, 5, 9));
  assert.equal(parseTimestamp('2026-03-02 14:05:09Z', o).tsMs, utc(2026, 3, 2, 14, 5, 9));
  assert.equal(parseTimestamp('2026-03-02T14:05:09-05:00', o).tsMs, utc(2026, 3, 2, 19, 5, 9));
  assert.equal(parseTimestamp('2026-03-02T14:05:09-0500', o).tsMs, utc(2026, 3, 2, 19, 5, 9));
  assert.equal(parseTimestamp('2026-03-02T14:05:09+05:30', o).tsMs, utc(2026, 3, 2, 8, 35, 9));
  assert.equal(parseTimestamp('2026-03-02 14:05:09 +00:00', o).tsMs, utc(2026, 3, 2, 14, 5, 9));
  assert.equal(parseTimestamp('2026-03-02T14:05:09.123Z', o).tsMs, utc(2026, 3, 2, 14, 5, 9));
  // and needs no zone at all
  assert.equal(parseTimestamp('2026-03-02T14:05:09Z', {}).tsMs, utc(2026, 3, 2, 14, 5, 9));
  assert.equal(parseTimestamp('2026-03-02 14:05:09', {}).tsMs, null);
});

test('timestamps: epoch seconds and milliseconds', () => {
  const sec = utc(2026, 3, 2, 14, 0, 0) / 1000;
  assert.equal(parseTimestamp(String(sec), { exportTimezone: NY }).tsMs, sec * 1000);
  assert.equal(parseTimestamp(String(sec * 1000 + 250), { exportTimezone: NY }).tsMs, sec * 1000 + 250);
  assert.equal(parseTimestamp('999999999', { exportTimezone: NY }).tsMs, utc(2001, 9, 9, 1, 46, 39));
  assert.equal(parseTimestamp('9999999999', { exportTimezone: NY }).tsMs, null, 'year 2286 is not a call time');
});

test('timestamps: AM/PM edges', () => {
  const o = { exportTimezone: NY };
  assert.equal(parseTimestamp('03/02/2026 12:00 AM', o).tsMs, zonedToUtc(2026, 3, 2, 0, 0, 0, NY).tsMs);
  assert.equal(parseTimestamp('03/02/2026 12:30 PM', o).tsMs, zonedToUtc(2026, 3, 2, 12, 30, 0, NY).tsMs);
  assert.equal(parseTimestamp('03/02/2026 9 PM', o).tsMs, zonedToUtc(2026, 3, 2, 21, 0, 0, NY).tsMs);
  assert.equal(parseTimestamp('03/02/2026 21:00 PM', o).tsMs, zonedToUtc(2026, 3, 2, 21, 0, 0, NY).tsMs);
});

test('timestamps: separate date and time columns', () => {
  const o = { exportTimezone: NY };
  const want = zonedToUtc(2026, 3, 2, 21, 15, 0, NY).tsMs;
  assert.equal(parseTimestamp('2026-03-02', { ...o, timeRaw: '21:15' }).tsMs, want);
  assert.equal(parseTimestamp('03/02/2026', { ...o, timeRaw: '9:15 PM' }).tsMs, want);
  assert.equal(parseTimestamp('2026/03/02', { ...o, timeRaw: '21:15:00' }).tsMs, want);
  assert.equal(parseTimestamp('20260302', { ...o, timeRaw: '21:15:00' }).tsMs, want);
  assert.equal(parseTimestamp('2026-03-02', { ...o, timeRaw: '2026-03-02 21:15:00' }).tsMs, want, 'time column repeating the date');
  assert.equal(parseTimestamp('2026-03-02', { ...o, timeRaw: 'soon' }).tsMs, null);
  assert.equal(parseTimestamp('2026-03-02', o).tsMs, null);
  assert.match(parseTimestamp('2026-03-02', o).reason, /no time of day/);
});

test('timestamps: Excel serials and junk are refused with a reason, never guessed', () => {
  const o = { exportTimezone: NY };
  for (const s of ['46083.4375', '46083', '46083.0']) {
    const r = parseTimestamp(s, o);
    assert.equal(r.tsMs, null, s);
    assert.match(r.reason, /Excel serial/, s);
  }
  for (const s of ['', 'yesterday', '2026-13-01 10:00:00', '2026-02-30 10:00:00', '02/29/2026 10:00', '2026-03-02 24:00:00',
    '2026-03-02 10:61:00', '13/13/2026 10:00', '1234', '2026-03-02 10:00:00 +25:00']) {
    assert.equal(parseTimestamp(s, o).tsMs, null, s);
    assert.ok(parseTimestamp(s, o).reason, s);
  }
  assert.equal(parseTimestamp('02/29/2028 10:00', o).tsMs, zonedToUtc(2028, 2, 29, 10, 0, 0, NY).tsMs, 'leap day');
});

test('timestamps: day-first flag changes only ambiguous numeric dates', () => {
  assert.deepEqual(
    (({ y, m, d }) => ({ y, m, d }))(parseTimestampParts('03/04/2026 10:00', true)), { y: 2026, m: 4, d: 3 });
  assert.deepEqual(
    (({ y, m, d }) => ({ y, m, d }))(parseTimestampParts('03/04/2026 10:00', false)), { y: 2026, m: 3, d: 4 });
  assert.deepEqual(
    (({ y, m, d }) => ({ y, m, d }))(parseTimestampParts('2026-03-04 10:00', true)), { y: 2026, m: 3, d: 4 });
});

test('timestamps: DST gap and ambiguous hour raise warnings and are counted', () => {
  assert.ok(isValidZone(NY));
  const gap = parseTimestamp('2026-03-08 02:30:00', { exportTimezone: NY });
  assert.equal(gap.warning, 'gap');
  assert.equal(gap.tsMs, zonedToUtc(2026, 3, 8, 2, 30, 0, NY).tsMs);
  const amb = parseTimestamp('11/01/2026 01:30 AM', { exportTimezone: NY });
  assert.equal(amb.warning, 'ambiguous');
  assert.equal(amb.tsMs, utc(2026, 11, 1, 5, 30, 0), 'first (EDT) instant');
  // an explicit offset removes the ambiguity
  assert.equal(parseTimestamp('2026-11-01T01:30:00-05:00', { exportTimezone: NY }).warning, null);
  // Arizona has no DST: same wall time, no warning
  assert.equal(parseTimestamp('2026-03-08 02:30:00', { exportTimezone: 'America/Phoenix' }).warning, null);

  const parsed = parseCsv('timestamp,phone\n2026-03-08 02:30:00,3055550101\n2026-11-01 01:30:00,3055550102\n2026-11-01 01:45:00,3055550103\n2026-06-01 12:00:00,3055550104\n');
  const out = normalizeCalls(parsed, guessMapping(parsed.headers, parsed.rows), { exportTimezone: NY });
  assert.equal(out.calls.length, 4);
  assert.equal(out.timeWarnings, 3);
  assert.deepEqual(out.timeWarningDetail, { gap: 1, ambiguous: 2 });
  assert.ok(out.notes.some((n) => /daylight-saving/.test(n)));
});

test('normalizeCalls: unknown export time zone throws; missing zone skips rows that need it', () => {
  const parsed = parseCsv('timestamp,phone\n2026-03-02 10:00:00,3055550101\n2026-03-02T10:00:00Z,3055550102\n');
  const mapping = guessMapping(parsed.headers, parsed.rows);
  assert.throws(() => normalizeCalls(parsed, mapping, { exportTimezone: 'Mars/Olympus' }), RangeError);
  const out = normalizeCalls(parsed, mapping, {});
  assert.equal(out.calls.length, 1);
  assert.equal(out.calls[0].row, 2);
  assert.match(out.skipped[0].reason, /no export time zone/);
});

// ---------------------------------------------------------------- phones and small fields

test('phones: punctuation, extensions, +1 / 1, and what is refused', () => {
  for (const s of ['3055550101', '(305) 555-0101', '305.555.0101', '305-555-0101', '+1 305 555 0101', '1-305-555-0101',
    '13055550101', '+13055550101', '305-555-0101 x12', '305-555-0101 ext. 12', '(305) 555-0101 Ext 4', '3055550101#22',
    '3055550101.0', ' 305 555 0101 ', 'tel:+13055550101', '0013055550101']) {
    assert.equal(normalizePhone(s).phone, '3055550101', s);
  }
  for (const s of ['', null, undefined, '555-0101', '30555501011', '+44 20 7946 0000', '1055550101', '0055550101',
    '3051550101', '3050550101', '3.06E+09', 'unknown', 'anonymous', '23055550101']) {
    const r = normalizePhone(s);
    assert.equal(r.phone, null, String(s));
    assert.ok(r.reason, String(s));
  }
  assert.match(normalizePhone('3.06E+09').reason, /scientific notation/);
  assert.match(normalizePhone('+44 20 7946 0000').reason, /NANP/);
});

test('state, ZIP, duration, direction, dial mode', () => {
  assert.equal(normalizeState('fl'), 'FL');
  assert.equal(normalizeState(' Georgia '), 'GA');
  assert.equal(normalizeState('new york'), 'NY');
  assert.equal(normalizeState('ON'), null);
  assert.equal(normalizeState('XX'), null);
  assert.equal(normalizeState(''), null);
  assert.equal(normalizeZip('33101'), '33101');
  assert.equal(normalizeZip('33101-1234'), '33101');
  assert.equal(normalizeZip('331011234'), '33101');
  assert.equal(normalizeZip('2134'), '02134');
  assert.equal(normalizeZip('K1A 0B1'), null);
  assert.equal(normalizeZip('00000'), null);
  assert.equal(parseDuration('93'), 93);
  assert.equal(parseDuration('1:33'), 93);
  assert.equal(parseDuration('00:01:33'), 93);
  assert.equal(parseDuration('1m 33s'), 93);
  assert.equal(parseDuration('0'), 0);
  assert.equal(parseDuration(''), null);
  assert.equal(parseDuration('n/a'), null);
  for (const s of ['Inbound', 'IN', 'in', 'incoming', 'INBOUND', 'Inbound Voicemail', 'I']) assert.equal(normalizeDirection(s), 'in', s);
  for (const s of ['Outbound', 'OUT', 'out', 'Manual', 'Predictive', 'Preview', 'Autodial', '', null, 'whatever', 'O', 'Internal']) {
    assert.equal(normalizeDirection(s), 'out', String(s));
  }
  for (const s of ['Manual', 'MANUAL', 'Preview', 'Outbound Preview', 'click-to-call', 'manual_dial']) assert.equal(normalizeDialMode(s), 'manual', s);
  for (const s of ['Predictive', 'Progressive', 'Power', 'Autodial', 'AUTO', 'auto_dial', 'Auto-Dial', 'RATIO', 'ADAPT_AVERAGE']) {
    assert.equal(normalizeDialMode(s), 'auto', s);
  }
  for (const s of ['Outbound', 'OUT', 'Inbound', 'IN', '', null, 'Internal']) assert.equal(normalizeDialMode(s), null, String(s));
});

// ---------------------------------------------------------------- dispositions

test('dispositions: the spec table, case-insensitive', () => {
  const cases = {
    drop: ['DROP', 'PDROP', 'drop', 'Abandon', 'ABANDONED', 'Abandoned in queue', 'Dropped'],
    dnc_request: ['DNC', 'DNCL', 'DNCC', 'dnc', 'Do Not Call', 'DO NOT CALL', 'Remove', 'Opt Out', 'opt-out', 'Stop Calling',
      'Customer said stop calling', 'DNC - Not Interested', 'Remove from list'],
    machine: ['A', 'AA', 'AM', 'AL', 'a', 'Answering Machine', 'Voicemail', 'voice mail', 'Left Voicemail'],
    no_answer: ['NA', 'N', 'na', 'No Answer', 'Ring No Answer', 'RNA'],
    busy: ['B', 'AB', 'Busy', 'busy', 'Busy Signal'],
    human: ['SALE', 'NI', 'CALLBK', 'sale', 'Not Interested', 'Call Back', 'Callback Scheduled', 'Transferred',
      'Wrong Number', 'Appointment Set', 'Hung Up'],
  };
  for (const [outcome, raws] of Object.entries(cases)) {
    for (const raw of raws) assert.equal(mapDisposition(raw), outcome, raw);
  }
  for (const raw of ['Disconnected Number', 'Fax', 'DC', 'Dial Error', 'System Error', 'Operator Intercept']) {
    assert.equal(mapDisposition(raw), 'other', raw);
  }
  for (const raw of ['', '   ', null, 'ZZTOP', 'CUSTOM1']) assert.equal(mapDisposition(raw), null, String(raw));
});

test('dispositions: every VICIdial default system status has a deliberate outcome', () => {
  // Codes and human_answered flags read from VICIdial's extras/MySQL_AST_CREATE_tables.sql (vicidial_statuses).
  const want = {
    NEW: 'other', QUEUE: 'other', INCALL: 'other', DROP: 'drop', XDROP: 'other', NA: 'no_answer', CALLBK: 'human',
    CBHOLD: 'human', A: 'machine', AA: 'machine', AM: 'machine', AL: 'machine', AFAX: 'other', AB: 'busy', B: 'busy',
    DC: 'other', ADC: 'other', DEC: 'human', DNC: 'dnc_request', DNCL: 'dnc_request', DNCC: 'dnc_request', SALE: 'human',
    N: 'no_answer', NI: 'human', NP: 'human', PU: 'other', PM: 'other', XFER: 'human', ERI: 'other', SVYEXT: 'other',
    SVYVM: 'machine', SVYHU: 'other', SVYREC: 'other', QVMAIL: 'other', RQXFER: 'human', TIMEOT: 'other', AFTHRS: 'other',
    NANQUE: 'other', IQNANQ: 'other', PDROP: 'drop', IVRXFR: 'other', SVYCLM: 'other', MLINAT: 'other', MAXCAL: 'other',
    LRERR: 'other', QCFAIL: 'human', ADCT: 'other', LSMERG: 'other', DAIR: 'other', GVM: 'machine', PVM: 'machine',
    ADAIR: 'other', FAXHU: 'other', FASHU: 'other',
  };
  for (const [code, outcome] of Object.entries(want)) {
    assert.equal(mapDisposition(code), outcome, code);
    assert.equal(mapDisposition(code.toLowerCase()), outcome, code);
    assert.ok(OUTCOMES.includes(outcome));
  }
  // the status names the export prints next to the code
  assert.equal(mapDisposition('Agent Not Available'), 'drop');
  assert.equal(mapDisposition('Outbound Pre-Routing Drop'), 'drop');
  assert.equal(mapDisposition('No Answer AutoDial'), 'no_answer');
  assert.equal(mapDisposition('Answering Machine Auto'), 'machine');
  assert.equal(mapDisposition('DO NOT CALL Hopper Sys Match'), 'dnc_request');
  assert.equal(mapDisposition('Busy Auto'), 'busy');
  assert.equal(mapDisposition('Sale Made'), 'human');
  assert.equal(mapDisposition('Disconnected Number Auto'), 'other');
});

test('dispositions: overrides map RAW to an outcome, exact or case-insensitive; counts are returned', () => {
  const parsed = parseCsv('timestamp,phone,status,agent,duration\n' +
    '2026-03-02 10:00:00,3055550101,XYZ,pat,30\n' +
    '2026-03-02 10:01:00,3055550102,xyz,,0\n' +
    '2026-03-02 10:02:00,3055550103,NA,,0\n' +
    '2026-03-02 10:03:00,3055550104,,pat,12\n' +
    '2026-03-02 10:04:00,3055550105,,,0\n' +
    '2026-03-02 10:05:00,3055550106,QQQ,pat,9\n' +
    '2026-03-02 10:06:00,3055550107,QQQ,,9\n' +
    '2026-03-02 10:07:00,3055550108,QQQ,pat,0\n');
  const mapping = guessMapping(parsed.headers, parsed.rows);
  const plain = normalizeCalls(parsed, mapping, { exportTimezone: NY });
  assert.deepEqual(plain.calls.map((c) => c.outcome), ['human', 'other', 'no_answer', 'human', 'other', 'human', 'other', 'other']);
  assert.deepEqual(plain.dispositions.XYZ, { count: 1, outcome: 'other', humanByDuration: 1 });
  assert.deepEqual(plain.dispositions.xyz, { count: 1, outcome: 'other', humanByDuration: 0 });
  assert.deepEqual(plain.dispositions.NA, { count: 1, outcome: 'no_answer', humanByDuration: 0 });
  assert.deepEqual(plain.dispositions['(blank)'], { count: 2, outcome: 'other', humanByDuration: 1 });
  assert.deepEqual(plain.dispositions.QQQ, { count: 3, outcome: 'other', humanByDuration: 1 });
  assert.equal(plain.calls[3].dispoRaw, null);

  const over = normalizeCalls(parsed, mapping, { exportTimezone: NY, dispositionOverrides: { XYZ: 'drop', NA: 'machine', QQQ: 'other' } });
  assert.deepEqual(over.calls.map((c) => c.outcome), ['drop', 'drop', 'machine', 'human', 'other', 'other', 'other', 'other']);
  assert.equal(over.dispositions.XYZ.outcome, 'drop');
  assert.equal(over.dispositions.xyz.outcome, 'drop');
  assert.equal(over.dispositions.QQQ.humanByDuration, 0, 'an explicit override is final');
  assert.throws(() => normalizeCalls(parsed, mapping, { exportTimezone: NY, dispositionOverrides: { XYZ: 'nonsense' } }), RangeError);
});

// ---------------------------------------------------------------- layouts

test('layout: VICIdial export calls report, standard tab layout', () => {
  const { parsed, mapping, calls, skipped, dispositions } = load('vicidial_standard.tsv');
  assert.equal(parsed.delimiter, '\t');
  assert.equal(parsed.headers.length, 39);
  assert.equal(mapping.format, 'vicidial');
  assert.deepEqual(mapping.missing, []);
  assert.equal(col(parsed, mapping, 'timestamp'), 'call_date');
  assert.equal(col(parsed, mapping, 'phone'), 'phone_number_dialed', 'the number dialed, not the lead primary number');
  assert.equal(col(parsed, mapping, 'disposition'), 'status');
  assert.equal(col(parsed, mapping, 'campaign'), 'campaign_id');
  assert.equal(col(parsed, mapping, 'list'), 'list_id');
  assert.equal(col(parsed, mapping, 'duration'), 'length_in_sec');
  assert.equal(col(parsed, mapping, 'agent'), 'user');
  assert.equal(col(parsed, mapping, 'leadId'), 'lead_id');
  assert.equal(col(parsed, mapping, 'state'), 'state');
  assert.equal(col(parsed, mapping, 'zip'), 'postal_code');
  assert.equal(mapping.columns.direction, null);
  assert.equal(mapping.columns.dialMode, null);
  assert.equal(parsed.headers[mapping.phoneCode], 'phone_code');
  assert.equal(mapping.inboundPhone, null);
  assert.ok(mapping.notes.some((n) => /no direction column/.test(n)));
  assert.deepEqual(Object.keys(mapping.columns).sort(), [...ROLES].sort());

  assert.equal(calls.length, 10);
  assert.deepEqual(skipped, [{ row: 10, reason: 'not a US/Canada (NANP) number (country code 44)' }]);
  assert.deepEqual(calls[0], {
    row: 1, tsMs: utc(2026, 3, 2, 13, 15, 0), phone: '3055550101', state: 'FL', zip: '33101', direction: 'out',
    outcome: 'no_answer', dispoRaw: 'NA', campaign: 'TESTCAMP', list: '1001', leadId: '501', agent: null,
    durationSec: 0, dialMode: null,
  });
  assert.equal(calls[1].agent, '6001');
  assert.equal(calls[1].outcome, 'human');
  assert.equal(calls[1].durationSec, 184);
  assert.deepEqual(calls.map((c) => c.outcome),
    ['no_answer', 'human', 'drop', 'dnc_request', 'machine', 'busy', 'drop', 'other', 'human', 'human']);
  assert.equal(calls[7].direction, 'in', 'TIMEOT is an inbound-only status');
  assert.equal(calls.filter((c) => c.direction === 'in').length, 1);
  assert.equal(calls[8].outcome, 'human', 'custom status with an agent and talk time');
  assert.equal(calls[8].state, null);
  assert.equal(calls[8].zip, null);
  assert.equal(calls[9].phone, '3055550111', 'dialed number wins over phone_number');
  assert.equal(calls[9].zip, '33101');
  assert.equal(dispositions.NA.count, 1, 'the skipped row is not counted');
  assert.deepEqual(dispositions.CUSTOM1, { count: 1, outcome: 'other', humanByDuration: 1 });
});

test('layout: VICIdial ALTERNATE_1 pipe layout with compact timestamps', () => {
  const { parsed, mapping, calls, skipped } = load('vicidial_alternate_1.txt');
  assert.equal(parsed.delimiter, '|');
  assert.equal(mapping.format, 'vicidial');
  assert.deepEqual(mapping.missing, []);
  assert.equal(col(parsed, mapping, 'timestamp'), 'call_date');
  assert.equal(col(parsed, mapping, 'phone'), 'phone_number_dialed');
  assert.equal(skipped.length, 0);
  assert.equal(calls.length, 4);
  assert.equal(calls[2].tsMs, zonedToUtc(2026, 3, 2, 21, 45, 0, NY).tsMs);
  assert.equal(calls[2].outcome, 'drop');
  assert.equal(calls[3].outcome, 'dnc_request');
  assert.equal(calls[1].durationSec, 184);
});

test('layout: Five9 call log mixing inbound and outbound rows', () => {
  const { parsed, mapping, calls, skipped } = load('five9_call_log.csv');
  assert.equal(mapping.format, 'five9');
  assert.deepEqual(mapping.missing, []);
  assert.equal(col(parsed, mapping, 'timestamp'), 'TIMESTAMP');
  assert.equal(col(parsed, mapping, 'phone'), 'DNIS');
  assert.equal(parsed.headers[mapping.inboundPhone], 'ANI');
  assert.equal(col(parsed, mapping, 'direction'), 'CALL TYPE');
  assert.equal(col(parsed, mapping, 'dialMode'), 'CALL TYPE');
  assert.equal(col(parsed, mapping, 'disposition'), 'DISPOSITION');
  assert.equal(col(parsed, mapping, 'campaign'), 'CAMPAIGN');
  assert.equal(col(parsed, mapping, 'duration'), 'TALK TIME');
  assert.equal(col(parsed, mapping, 'agent'), 'AGENT');
  assert.equal(skipped.length, 0);
  assert.equal(calls.length, 6);
  assert.equal(calls[0].tsMs, zonedToUtc(2026, 3, 2, 9, 15, 2, NY).tsMs);
  // outbound rows: the consumer is the DNIS; the inbound row: the consumer is the ANI
  assert.deepEqual(calls.map((c) => c.phone),
    ['3055550121', '2125550122', '4045550123', '7135550124', '6025550125', '2065550126']);
  assert.deepEqual(calls.map((c) => c.direction), ['out', 'out', 'in', 'out', 'out', 'out']);
  assert.deepEqual(calls.map((c) => c.dialMode), [null, null, null, 'manual', 'auto', 'manual']);
  assert.deepEqual(calls.map((c) => c.outcome), ['human', 'drop', 'dnc_request', 'machine', 'no_answer', 'busy']);
  assert.equal(calls[0].durationSec, 58);
  assert.equal(calls[1].agent, null, '[None] is not an agent');
  assert.ok(mapping.notes.some((n) => /inbound rows use "ANI"/.test(n)));
});

test('layout: Five9 report with separate DATE and TIME columns', () => {
  const { parsed, mapping, calls } = load('five9_date_time.csv');
  assert.equal(mapping.format, 'five9');
  assert.equal(mapping.columns.timestamp, null);
  assert.equal(col(parsed, mapping, 'date'), 'DATE');
  assert.equal(col(parsed, mapping, 'time'), 'TIME');
  assert.deepEqual(mapping.missing, []);
  assert.equal(calls.length, 3);
  assert.equal(calls[1].tsMs, zonedToUtc(2026, 3, 2, 20, 59, 59, NY).tsMs);
  assert.equal(calls[2].direction, 'in');
  assert.equal(calls[2].phone, '4045550133');
  assert.equal(calls[2].outcome, 'human');
  assert.equal(calls[0].durationSec, 200);
  assert.equal(calls[0].state, 'FL');
});

test('layout: Convoso-style call log', () => {
  const { parsed, mapping, calls, skipped } = load('convoso_call_log.csv');
  assert.equal(mapping.format, 'convoso');
  assert.deepEqual(mapping.missing, []);
  assert.equal(col(parsed, mapping, 'timestamp'), 'Call Date');
  assert.equal(col(parsed, mapping, 'phone'), 'Phone Number');
  assert.equal(col(parsed, mapping, 'disposition'), 'Status');
  assert.equal(col(parsed, mapping, 'campaign'), 'Campaign');
  assert.equal(col(parsed, mapping, 'list'), 'List ID');
  assert.equal(col(parsed, mapping, 'direction'), 'Call Type');
  assert.equal(col(parsed, mapping, 'dialMode'), 'Call Type');
  assert.equal(col(parsed, mapping, 'duration'), 'Call Length');
  assert.equal(col(parsed, mapping, 'agent'), 'User');
  assert.equal(col(parsed, mapping, 'leadId'), 'Lead ID');
  assert.equal(col(parsed, mapping, 'state'), 'State');
  assert.equal(col(parsed, mapping, 'zip'), 'Postal Code');
  assert.equal(mapping.inboundPhone, null, '"Phone Number" is the lead on every row; caller ID is not a consumer');
  assert.equal(skipped.length, 0);
  assert.deepEqual(calls.map((c) => c.outcome), ['no_answer', 'machine', 'human', 'dnc_request', 'drop', 'human']);
  assert.deepEqual(calls.map((c) => c.direction), ['out', 'out', 'out', 'out', 'out', 'in']);
  assert.deepEqual(calls.map((c) => c.dialMode), [null, null, null, 'manual', null, null]);
  assert.equal(calls[5].phone, '2065550146');
});

test('layout: generic semicolon file, BOM, date + time, day-first dates, to/from', () => {
  const { parsed, mapping, calls, skipped, notes, dayFirst } = load('generic_semicolon_dayfirst.csv');
  assert.equal(parsed.delimiter, ';');
  assert.equal(parsed.headers[0], 'Date', 'BOM stripped');
  assert.equal(mapping.format, 'generic');
  assert.equal(col(parsed, mapping, 'date'), 'Date');
  assert.equal(col(parsed, mapping, 'time'), 'Time');
  assert.equal(col(parsed, mapping, 'phone'), 'To');
  assert.equal(mapping.inboundPhone, null, 'no direction column, so "From" is never used');
  assert.equal(col(parsed, mapping, 'disposition'), 'Result');
  assert.equal(col(parsed, mapping, 'duration'), 'Duration');
  assert.equal(col(parsed, mapping, 'zip'), 'Zip');
  assert.equal(skipped.length, 0);
  assert.equal(dayFirst, true);
  assert.ok(notes.some((n) => /day-first/.test(n) && /row 2/.test(n)));
  assert.equal(calls[0].tsMs, zonedToUtc(2026, 4, 3, 9, 0, 0, NY).tsMs, '03/04 is 3 April in a day-first file');
  assert.equal(calls[1].tsMs, zonedToUtc(2026, 4, 13, 21, 15, 0, NY).tsMs);
  assert.equal(calls[2].tsMs, zonedToUtc(2026, 4, 14, 10, 0, 30, NY).tsMs);
  assert.deepEqual(calls.map((c) => c.phone), ['3055550151', '2125550152', '4045550153']);
  assert.deepEqual(calls.map((c) => c.outcome), ['human', 'machine', 'dnc_request']);
  assert.equal(calls[2].dispoRaw, 'Stop calling; remove me');
  assert.equal(calls[0].durationSec, 65);
});

test('layout: generic US file with AM/PM, direction and dial mode columns, quoted newline', () => {
  const { parsed, mapping, calls, skipped, dayFirst } = load('generic_us_ampm.csv');
  assert.equal(mapping.format, 'generic');
  assert.equal(col(parsed, mapping, 'timestamp'), 'Start Time');
  assert.equal(col(parsed, mapping, 'phone'), 'Customer Number');
  assert.equal(mapping.inboundPhone, null, '"Customer Number" is the consumer in both directions');
  assert.equal(col(parsed, mapping, 'direction'), 'Direction');
  assert.equal(col(parsed, mapping, 'dialMode'), 'Dial Mode');
  assert.equal(col(parsed, mapping, 'disposition'), 'Outcome');
  assert.equal(col(parsed, mapping, 'duration'), 'Duration (s)');
  assert.equal(col(parsed, mapping, 'state'), 'ST');
  assert.equal(col(parsed, mapping, 'agent'), 'Agent');
  assert.equal(parsed.rows.length, 4);
  assert.equal(skipped.length, 0);
  assert.equal(dayFirst, false);
  assert.equal(calls[0].tsMs, zonedToUtc(2026, 3, 2, 8, 5, 0, NY).tsMs);
  assert.equal(calls[1].tsMs, zonedToUtc(2026, 3, 2, 21, 10, 0, NY).tsMs);
  assert.equal(calls[2].tsMs, zonedToUtc(2026, 3, 2, 0, 0, 5, NY).tsMs);
  assert.equal(calls[3].tsMs, zonedToUtc(2026, 3, 2, 12, 30, 0, NY).tsMs);
  assert.deepEqual(calls.map((c) => c.direction), ['out', 'out', 'in', 'out']);
  assert.deepEqual(calls.map((c) => c.dialMode), ['auto', 'manual', null, 'manual']);
  assert.deepEqual(calls.map((c) => c.state), ['FL', 'NY', 'GA', 'TX']);
  assert.deepEqual(calls.map((c) => c.outcome), ['no_answer', 'human', 'dnc_request', 'human']);
  assert.equal(calls[1].dispoRaw, 'Sale, upgraded "Gold" plan');
  assert.equal(calls[3].dispoRaw, 'Left note:\nline two');
});

test('layout: to/from file with a direction column switches the phone on inbound rows', () => {
  const parsed = parseCsv('datetime,from,to,direction\n2026-03-02 10:00:00,8005550170,3055550101,outbound\n2026-03-02 10:05:00,2125550102,8005550170,inbound\n');
  const mapping = guessMapping(parsed.headers, parsed.rows);
  assert.equal(parsed.headers[mapping.columns.phone], 'to');
  assert.equal(parsed.headers[mapping.inboundPhone], 'from');
  const out = normalizeCalls(parsed, mapping, { exportTimezone: NY });
  assert.deepEqual(out.calls.map((c) => [c.direction, c.phone]), [['out', '3055550101'], ['in', '2125550102']]);
});

test('guessMapping: content sniffing when headers say nothing, and when there is no header', () => {
  const a = load('odd_headers_sniff.csv');
  assert.equal(col(a.parsed, a.mapping, 'timestamp'), 'When');
  assert.equal(col(a.parsed, a.mapping, 'phone'), 'Who');
  assert.equal(col(a.parsed, a.mapping, 'state'), 'Where');
  assert.equal(col(a.parsed, a.mapping, 'zip'), 'Code');
  assert.deepEqual(a.mapping.missing, []);
  assert.equal(a.calls.length, 3);
  assert.ok(a.mapping.notes.some((n) => /guessed from its contents/.test(n)));

  const b = load('headerless_sniff.csv', { exportTimezone: 'America/Chicago' });
  assert.deepEqual(b.mapping.missing, []);
  assert.equal(b.mapping.columns.timestamp, 0);
  assert.equal(b.mapping.columns.phone, 1);
  assert.equal(b.mapping.columns.state, 2);
  assert.equal(b.mapping.columns.zip, 3);
  assert.equal(b.calls.length, 4);
  const t = utc(2026, 3, 2, 14, 0, 0);
  assert.deepEqual(b.calls.map((c) => c.tsMs), [t, t, t, t], 'Z, offset, epoch s and epoch ms all agree; zone unused');
  assert.equal(b.calls[0].row, 1);
});

test('guessMapping: missing roles are reported', () => {
  assert.deepEqual(guessMapping(['name', 'notes'], [['Ann', 'hello'], ['Bob', 'hi']]).missing, ['timestamp', 'phone']);
  assert.deepEqual(guessMapping(['phone', 'notes'], [['3055550101', 'x']]).missing, ['timestamp']);
  assert.deepEqual(guessMapping(['timestamp', 'notes'], [['2026-03-02 10:00:00', 'x']]).missing, ['phone']);
  // a date with no time anywhere is not enough
  const m = guessMapping(['date', 'phone'], [['2026-03-02', '3055550101'], ['2026-03-03', '3055550102']]);
  assert.deepEqual(m.missing, ['timestamp']);
  // only a caller-ID column: we do not pretend it is the number called
  const c = guessMapping(['timestamp', 'caller id'], [['2026-03-02 10:00:00', '8005550170']]);
  assert.deepEqual(c.missing, ['phone']);
  assert.ok(c.notes.some((n) => /calling number/.test(n)));
});

test('guessMapping: headers alone (no sample rows) and generic synonyms', () => {
  const m = guessMapping(['Timestamp', 'Called Number', 'Caller ID', 'Disposition', 'Campaign Name', 'List Name', 'Call Direction',
    'Talk Time', 'Agent Name', 'LeadID', 'ZIP Code', 'State', 'Dial Method']);
  assert.deepEqual(m.missing, []);
  assert.deepEqual(m.columns, { timestamp: 0, date: null, time: null, phone: 1, state: 11, zip: 10, disposition: 3, campaign: 4,
    list: 5, direction: 6, duration: 7, agent: 8, leadId: 9, dialMode: 12 });
  assert.equal(m.inboundPhone, 2);
  const g = (h) => guessMapping([h, 'x'], []).columns;
  for (const h of ['date', 'time', 'datetime', 'timestamp', 'Call Date', 'call_date', 'TIMESTAMP', 'Start Time']) assert.equal(g(h).timestamp, 0, h);
  for (const h of ['phone', 'number', 'to', 'called number', 'dnis', 'customer number', 'Phone Number', 'phone_number', 'DNIS', 'PhoneNumber']) assert.equal(g(h).phone, 0, h);
  for (const h of ['zip', 'postal', 'postal_code', 'Zip Code']) assert.equal(g(h).zip, 0, h);
  for (const h of ['status', 'disposition', 'result', 'DISPOSITION']) assert.equal(g(h).disposition, 0, h);
  for (const h of ['campaign', 'campaign_id', 'CAMPAIGN']) assert.equal(g(h).campaign, 0, h);
  for (const h of ['list', 'list_id']) assert.equal(g(h).list, 0, h);
  for (const h of ['direction', 'call type', 'CALL TYPE']) assert.equal(g(h).direction, 0, h);
  for (const h of ['duration', 'length', 'talk time', 'length_in_sec']) assert.equal(g(h).duration, 0, h);
  for (const h of ['agent', 'user']) assert.equal(g(h).agent, 0, h);
  for (const h of ['lead id', 'lead_id', 'leadId']) assert.equal(g(h).leadId, 0, h);
  assert.equal(g('state').state, 0);
  // date + time headers with no samples become a date/time pair
  const dt = guessMapping(['date', 'time', 'phone'], []);
  assert.deepEqual([dt.columns.timestamp, dt.columns.date, dt.columns.time], [null, 0, 1]);
});

test('guessMapping: samples overrule a misleading header', () => {
  // "state" holding call states, "type" holding lead types, "time" holding the whole timestamp
  const headers = ['time', 'phone', 'state', 'type'];
  const rows = [['2026-03-02 10:00:00', '3055550101', 'ANSWERED', 'warm'], ['2026-03-02 10:01:00', '3055550102', 'FAILED', 'cold']];
  const m = guessMapping(headers, rows);
  assert.equal(m.columns.timestamp, 0);
  assert.equal(m.columns.state, null);
  assert.equal(m.columns.direction, null);
  // "call time" as a time of day next to a date column
  const m2 = guessMapping(['call date', 'call time', 'phone'], [['03/02/2026', '14:05:00', '3055550101'], ['03/02/2026', '14:06:00', '3055550102']]);
  assert.deepEqual([m2.columns.timestamp, m2.columns.date, m2.columns.time, m2.columns.duration], [null, 0, 1, null]);
});

// ---------------------------------------------------------------- bad rows

test('bad rows go to skipped with a reason and the right file row number', () => {
  const { calls, skipped } = load('bad_rows.csv');
  assert.deepEqual(calls.map((c) => c.row), [1, 14]);
  const reasons = Object.fromEntries(skipped.map((s) => [s.row, s.reason]));
  assert.deepEqual(Object.keys(reasons).map(Number), [2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 13]);
  assert.match(reasons[2], /no phone/);
  assert.match(reasons[3], /unparseable time/);
  assert.match(reasons[4], /NANP/);
  assert.match(reasons[5], /area code or exchange/);
  assert.match(reasons[6], /area code or exchange/);
  assert.match(reasons[7], /not 10 digits/);
  assert.match(reasons[8], /Excel serial/);
  assert.match(reasons[9], /date not valid/);
  assert.match(reasons[10], /no time of day/);
  assert.match(reasons[12], /time not valid/);
  assert.match(reasons[13], /scientific notation/);
  for (const s of skipped) assert.equal(typeof s.reason, 'string');
});

test('normalizeCalls: no mapped columns means every row is skipped, not thrown', () => {
  const parsed = parseCsv('a,b\nx,y\n');
  const mapping = guessMapping(parsed.headers, parsed.rows);
  const out = normalizeCalls(parsed, mapping, { exportTimezone: NY });
  assert.equal(out.calls.length, 0);
  assert.deepEqual(out.skipped, [{ row: 1, reason: 'no phone number' }]);
  assert.throws(() => normalizeCalls(null, mapping, {}), TypeError);
  assert.throws(() => normalizeCalls(parsed, null, {}), TypeError);
});

test('normalizeCalls: a user-corrected mapping (plain columns object) works', () => {
  const parsed = parseCsv('x,y,z\n3055550101,2026-03-02 10:00:00,Busy\n');
  const columns = Object.fromEntries(ROLES.map((r) => [r, null]));
  columns.phone = 0;
  columns.timestamp = 1;
  columns.disposition = 2;
  const out = normalizeCalls(parsed, { columns }, { exportTimezone: NY });
  assert.equal(out.calls.length, 1);
  assert.equal(out.calls[0].outcome, 'busy');
  assert.equal(out.calls[0].tsMs, utc(2026, 3, 2, 15, 0, 0));
});

// ---------------------------------------------------------------- do-not-call list

test('parseDncList: header, dates, loose sources, dedup with earliest date', () => {
  const list = parseDncList(fx('dnc_with_header.csv'), { exportTimezone: NY });
  const plain = list.map((e) => ({ ...e }));
  assert.deepEqual(plain, [
    { phone: '3055550101', addedMs: zonedToUtc(2025, 12, 1, 0, 0, 0, NY).tsMs, source: 'internal' },
    { phone: '2125550102', addedMs: zonedToUtc(2026, 1, 20, 14, 30, 0, NY).tsMs, source: 'national' },
    { phone: '4045550103', addedMs: null, source: 'state' },
    { phone: '4045550103', addedMs: zonedToUtc(2026, 2, 1, 0, 0, 0, NY).tsMs, source: 'internal' },
    { phone: '7135550104', addedMs: utc(2026, 2, 10, 8, 0, 0), source: null },
  ]);
  assert.deepEqual(list.skipped, [{ row: 7, reason: 'phone number not recognised' }]);
  assert.ok(Array.isArray(list));
});

test('parseDncList: no header, one column, duplicates and blanks', () => {
  const list = parseDncList(fx('dnc_no_header.txt'), { exportTimezone: NY });
  assert.deepEqual(list.map((e) => ({ ...e })), [
    { phone: '3055550101', addedMs: null, source: null },
    { phone: '2125550102', addedMs: null, source: null },
    { phone: '4045550103', addedMs: null, source: null },
  ]);
  assert.deepEqual(parseDncList('', {}).length, 0);
  assert.deepEqual(parseDncList(undefined).length, 0);
});

test('parseDncList: headerless with date and source columns in any order; day-first dates', () => {
  const list = parseDncList('national,15/01/2026,3055550101\ninternal,02/01/2026,3055550102\n', { exportTimezone: NY });
  assert.deepEqual(list.map((e) => ({ ...e })), [
    { phone: '3055550101', addedMs: zonedToUtc(2026, 1, 15, 0, 0, 0, NY).tsMs, source: 'national' },
    { phone: '3055550102', addedMs: zonedToUtc(2026, 1, 2, 0, 0, 0, NY).tsMs, source: 'internal' },
  ]);
  for (const [raw, want] of [['Internal', 'internal'], ['company DNC', 'internal'], ['In-House', 'internal'], ['National', 'national'],
    ['Federal DNC', 'national'], ['FTC', 'national'], ['NDNC', 'national'], ['State', 'state'], ['FL', 'state'], ['state - TX', 'state'],
    ['', null], ['misc', null]]) {
    assert.equal(normalizeDncSource(raw), want, raw);
  }
});
