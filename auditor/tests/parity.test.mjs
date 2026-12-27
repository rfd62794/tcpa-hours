// The JavaScript engine must give the same answers as the Python library.
// Fixture: scripts/make_parity_cases.py (answers are tcpa_hours.can_call's).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { checkHours } from '../engine/hours.js';
import { candidatesFor } from '../engine/location.js';
import { localParts, isValidZone } from '../engine/tz.js';

const fixture = JSON.parse(gunzipSync(readFileSync(new URL('./fixtures/parity.json.gz', import.meta.url))).toString('utf8'));
const { cases } = fixture;

// How the Python fixture names the three kinds of violation _evaluate can give.
const pyKind = (v) => (v.fixedZone ? 'fixed' : v.reason.endsWith('bars calls on holidays') ? 'holiday_ban' : 'hours');
const describe = (c) => JSON.stringify({ ts: c.ts, iso: new Date(c.ts).toISOString(), phone: c.phone, zip: c.zip, state: c.state, a: c.a, lh: c.lh });

test('fixture is big enough and varied', () => {
  assert.ok(cases.length >= 20000, `only ${cases.length} cases`);
  assert.equal(fixture.count, cases.length);
  assert.ok(fixture.stats.violating > 5000);
  assert.ok(fixture.stats.no_candidates > 100);
  assert.ok(fixture.stats.holiday_ban > 500);
  assert.ok(fixture.stats.fixed > 10);
  assert.ok(fixture.stats.multi_candidate > 3000);
  assert.ok(cases.some((c) => c.a === 0) && cases.some((c) => c.a === 1));
  assert.ok(cases.some((c) => c.lh === 0) && cases.some((c) => c.lh === 1));
});

test(`candidates match Python for all ${cases.length} cases`, () => {
  let bad = 0;
  for (const c of cases) {
    const got = candidatesFor({ phone: c.phone, zip: c.zip, state: c.state }).map((x) => [x.state, x.timezone, x.source]);
    try {
      assert.deepEqual(got, c.c);
    } catch (e) {
      if (++bad <= 5) console.error('candidate mismatch', describe(c), '\n  js', JSON.stringify(got), '\n  py', JSON.stringify(c.c));
    }
  }
  assert.equal(bad, 0, `${bad} cases differ`);
});

test(`violations match Python for all ${cases.length} cases (candidate, jurisdiction, kind, order)`, () => {
  let bad = 0;
  let compared = 0;
  let reasons = 0;
  for (const c of cases) {
    const res = checkHours(c.ts, { phone: c.phone, zip: c.zip, state: c.state },
      { autodialed: c.a === 1, localHolidays: c.lh === 1 });
    const got = res.perCandidate.map((p) => p.violations.map((v) => [v.jurisdiction, pyKind(v)]));
    const want = c.v.map((p) => p.map((v) => [v[0], v[1]]));
    let ok = res.perCandidate.length === c.c.length;
    try {
      assert.deepEqual(got, want);
      // One case in eight carries Python's reason text: local time, weekday and holiday name.
      res.perCandidate.forEach((p, i) => p.violations.forEach((v, j) => {
        if (c.v[i][j].length > 2) {
          assert.equal(v.reason, c.v[i][j][2]);
          reasons++;
        }
      }));
    } catch (e) {
      ok = false;
      if (bad < 5) console.error('violation mismatch', describe(c), '\n  js', JSON.stringify(got), '\n  py', JSON.stringify(c.v), '\n ', e.message.split('\n')[0]);
    }
    if (!ok) bad++;
    compared += want.reduce((n, p) => n + p.length, 0);
  }
  assert.equal(bad, 0, `${bad} cases differ`);
  assert.ok(compared > 10000, `compared ${compared} violations`);
  assert.ok(reasons > 1000, `compared ${reasons} reason texts`);
});

test('violating (candidate, jurisdiction) sets match Python', () => {
  for (const c of cases) {
    const res = checkHours(c.ts, { phone: c.phone, zip: c.zip, state: c.state },
      { autodialed: c.a === 1, localHolidays: c.lh === 1 });
    const set = (rows) => [...new Set(rows)].sort();
    const got = set(res.perCandidate.flatMap((p) => p.violations.map((v) => `${p.candidate.state}|${p.candidate.timezone}|${v.jurisdiction}`)));
    const want = set(c.v.flatMap((p, i) => p.map((v) => `${c.c[i][0]}|${c.c[i][1]}|${v[0]}`)));
    assert.deepEqual(got, want, describe(c));
  }
});

test(`wall clocks match Python zoneinfo for ${fixture.tz.length} instants in ${fixture.zones.length} zones`, () => {
  const p2 = (n) => String(n).padStart(2, '0');
  for (const z of fixture.zones) assert.ok(isValidZone(z), z);
  for (const [ts, zi, want, weekday] of fixture.tz) {
    const p = localParts(ts, fixture.zones[zi]);
    const got = `${p.y}-${p2(p.m)}-${p2(p.d)}T${p2(p.hh)}:${p2(p.mm)}:${p2(p.ss)}`;
    assert.equal(got, want, `${fixture.zones[zi]} at ${new Date(ts).toISOString()}`);
    assert.equal(p.weekday, weekday);
  }
});
