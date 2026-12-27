import { test } from 'node:test';
import assert from 'node:assert/strict';
import { candidatesFor, normalizePhone, fromPhone, fromZip, fromState } from '../engine/location.js';
import { DATA } from '../engine/data.js';

const flat = (list) => list.map((c) => `${c.state}/${c.timezone}/${c.source}`);

test('normalizePhone', () => {
  assert.equal(normalizePhone('2125550123'), '2125550123');
  assert.equal(normalizePhone('+1 (212) 555-0123'), '2125550123');
  assert.equal(normalizePhone('12125550123'), '2125550123');
  for (const bad of ['', null, undefined, '555-0123', '0125550123', '1125550123', '2120550123', '2121550123', '22125550123', 'abc']) {
    assert.equal(normalizePhone(bad), null, String(bad));
  }
});

test('phone: one-zone area code', () => {
  assert.deepEqual(flat(candidatesFor({ phone: '2125550123' })), ['NY/America/New_York/area_code']);
  assert.deepEqual(flat(candidatesFor({ phone: '8085550123' })), ['HI/Pacific/Honolulu/area_code']);
  assert.deepEqual(flat(candidatesFor({ phone: '7875550123' })), ['PR/America/Puerto_Rico/area_code']);
});

test('phone: an area code spanning zones gives every zone, sorted by name', () => {
  const c = candidatesFor({ phone: '8505550123' });      // Florida panhandle
  assert.ok(c.length >= 2);
  assert.ok(c.every((x) => x.state === 'FL' && x.source === 'area_code'));
  const zones = c.map((x) => x.timezone);
  assert.deepEqual(zones, [...zones].sort());
  assert.ok(zones.includes('America/Chicago') && zones.includes('America/New_York'));
});

test('phone: toll-free, non-geographic, foreign, unknown and malformed numbers give none', () => {
  for (const p of ['8005550123', '8885550123', '9005550123', '5005550123', '4165550123' /* Toronto */,
    '2425550123' /* Bahamas */, '555-0123', 'not a number', '']) {
    assert.deepEqual(candidatesFor({ phone: p }), [], p);
  }
  for (const npa of DATA.location.nonGeographicNpas) assert.equal(fromPhone(`${npa}5550123`).length, 0, npa);
});

test('zip', () => {
  assert.deepEqual(flat(candidatesFor({ zip: '10001' })), ['NY/America/New_York/zip']);
  assert.deepEqual(flat(candidatesFor({ zip: '10001-1234' })), ['NY/America/New_York/zip']);
  assert.deepEqual(flat(candidatesFor({ zip: ' 100011234 ' })), ['NY/America/New_York/zip']);
  assert.deepEqual(flat(candidatesFor({ zip: '85001' })), ['AZ/America/Phoenix/zip']);
  assert.deepEqual(flat(candidatesFor({ zip: '00601' })), ['PR/America/Puerto_Rico/zip']);
  assert.deepEqual(flat(candidatesFor({ zip: '00501' })), ['NY/America/New_York/zip']);   // first row
  for (const z of ['00000', '99999', '1234', 'ABCDE', '123456', '']) assert.deepEqual(candidatesFor({ zip: z }), [], z);
});

test('zip: military mail codes have no place', () => {
  const military = new Set(DATA.location.military);
  const runs = DATA.location.zipRuns;
  let checked = 0;
  for (let i = 0; i < runs.length && checked < 20; i += 3) {
    if (military.has(DATA.location.zipPairs[runs[i + 2]][0])) {
      assert.deepEqual(fromZip(String(runs[i]).padStart(5, '0')), []);
      checked++;
    }
  }
  assert.ok(checked > 0);
});

test('state alone: every zone in the state', () => {
  assert.deepEqual(flat(candidatesFor({ state: 'NY' })), ['NY/America/New_York/state']);
  const fl = candidatesFor({ state: 'fl ' }).map((c) => c.timezone);
  assert.deepEqual(fl, ['America/Chicago', 'America/New_York']);
  const az = candidatesFor({ state: 'AZ' }).map((c) => c.timezone);
  assert.ok(az.includes('America/Phoenix'));
  for (const s of ['XX', 'ON', 'Florida', '']) assert.deepEqual(candidatesFor({ state: s }), [], s);
  for (const s of DATA.location.usJurisdictions) {
    const zones = fromState(s).map((c) => c.timezone);
    assert.deepEqual(zones, [...zones].sort(), s);
  }
});

test('mixed signals: order is phone, ZIP, state; exact repeats dropped, first source kept', () => {
  assert.deepEqual(flat(candidatesFor({ phone: '2125550123', zip: '10001', state: 'NY' })), ['NY/America/New_York/area_code']);
  assert.deepEqual(flat(candidatesFor({ phone: '2125550123', zip: '90210', state: 'TX' }).slice(0, 2)),
    ['NY/America/New_York/area_code', 'CA/America/Los_Angeles/zip']);
  const all = candidatesFor({ phone: '2125550123', zip: '90210', state: 'TX' });
  assert.ok(all.slice(2).every((c) => c.state === 'TX' && c.source === 'state') && all.length >= 4);
  // toll-free number with a ZIP: the ZIP still places the lead
  assert.deepEqual(flat(candidatesFor({ phone: '8005550123', zip: '10001' })), ['NY/America/New_York/zip']);
  // ZIP gives one Florida zone, state adds the other
  assert.deepEqual(flat(candidatesFor({ zip: '33101', state: 'FL' })), ['FL/America/New_York/zip', 'FL/America/Chicago/state']);
  assert.deepEqual(candidatesFor({}), []);
  assert.deepEqual(candidatesFor(), []);
});

test('every area code and every ZIP run decodes to a valid zone name', () => {
  const zones = new Set(DATA.location.zones);
  for (const npa of Object.keys(DATA.location.npa)) for (const c of fromPhone(`${npa}5550123`)) assert.ok(zones.has(c.timezone));
  const runs = DATA.location.zipRuns;
  let zips = 0;
  for (let i = 0; i < runs.length; i += 3) {
    zips += runs[i + 1];
    assert.ok(i === 0 || runs[i] >= runs[i - 3] + runs[i - 2], 'runs sorted and disjoint');
    const first = fromZip(String(runs[i]).padStart(5, '0'));
    const last = fromZip(String(runs[i] + runs[i + 1] - 1).padStart(5, '0'));
    assert.deepEqual(first, last);
  }
  assert.ok(zips > 30000, `${zips} ZIPs`);
});
