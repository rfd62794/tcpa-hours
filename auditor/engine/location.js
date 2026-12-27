// Phone / ZIP / state -> the (state, time zone) pairs the called party could be in.
// Port of tcpa_hours.location as can_call uses it with use_exchange=False.
// Every signal is evidence, not proof: all candidates are kept and the caller has to satisfy
// the rules of every one of them.
//
// Differences from the Python: inputs that make the Python raise LocationError (a malformed
// phone number, ZIP or state code) simply contribute no candidates here.

import { DATA } from './data.js';

const L = DATA.location;
const ZONES = L.zones;
const NON_GEO = new Set(L.nonGeographicNpas);
const US = new Set(L.usJurisdictions);
const MILITARY = new Set(L.military);
const RUNS = Int32Array.from(L.zipRuns);      // triples: first ZIP, count, zipPairs index
const RUN_COUNT = RUNS.length / 3;

const freeze = (list) => Object.freeze(list.map(Object.freeze));
const EMPTY = Object.freeze([]);

// Prebuilt candidate lists, so a lookup allocates nothing.
const npaCands = new Map();
for (const [npa, [state, zoneIdx]] of Object.entries(L.npa)) {
  if (NON_GEO.has(npa) || !state || !US.has(state)) continue;
  npaCands.set(npa, freeze(zoneIdx.map((i) => ({ state, timezone: ZONES[i], source: 'area_code' }))));
}
const stateCands = new Map();     // source 'state'
const stateZipCands = new Map();  // source 'zip', for a ZIP with no zone of its own
for (const [state, zoneIdx] of Object.entries(L.stateZones)) {
  stateCands.set(state, freeze(zoneIdx.map((i) => ({ state, timezone: ZONES[i], source: 'state' }))));
  stateZipCands.set(state, freeze(zoneIdx.map((i) => ({ state, timezone: ZONES[i], source: 'zip' }))));
}
const pairCands = L.zipPairs.map(([state, zi]) => {
  if (MILITARY.has(state)) return EMPTY;
  if (zi >= 0) return freeze([{ state, timezone: ZONES[zi], source: 'zip' }]);
  return stateZipCands.get(state) || EMPTY;
});

/** The 10-digit NANP number, or null when it is not one (Python: normalize_phone). */
export function normalizePhone(phone) {
  if (phone === null || phone === undefined) return null;
  let digits = String(phone).replace(/\D/g, '');
  if (digits.length === 11 && digits[0] === '1') digits = digits.slice(1);
  if (digits.length !== 10) return null;
  if (digits[0] === '0' || digits[0] === '1' || digits[3] === '0' || digits[3] === '1') return null;
  return digits;
}

/** Candidates from the area code: every zone seen anywhere in it. Toll-free and the like: none. */
export function fromPhone(phone) {
  const digits = normalizePhone(phone);
  if (digits === null) return EMPTY;
  return npaCands.get(digits.slice(0, 3)) || EMPTY;
}

const ZIP_RE = /^\s*(\d{5})(?:-?\d{4})?\s*$/;

/** Candidates from a 5-digit ZIP (ZIP+4 accepted). Unknown or military ZIP: none. */
export function fromZip(zip) {
  if (zip === null || zip === undefined) return EMPTY;
  const m = ZIP_RE.exec(String(zip));
  if (!m) return EMPTY;
  const n = +m[1];
  let lo = 0, hi = RUN_COUNT - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const first = RUNS[mid * 3];
    if (n < first) hi = mid - 1;
    else if (n >= first + RUNS[mid * 3 + 1]) lo = mid + 1;
    else return pairCands[RUNS[mid * 3 + 2]];
  }
  return EMPTY;
}

/** Candidates from a state code alone: every zone in the state. */
export function fromState(state) {
  if (state === null || state === undefined) return EMPTY;
  const st = String(state).trim().toUpperCase();
  if (!US.has(st)) return EMPTY;
  return stateCands.get(st) || EMPTY;
}

/** True for a code tcpa_hours accepts as a US state or territory. */
export function isUsJurisdiction(state) {
  return typeof state === 'string' && US.has(state.trim().toUpperCase());
}

/**
 * Every place the signals point to, in can_call's order (phone, then ZIP, then state), with
 * exact (state, zone) repeats dropped (the first one, and its `source`, is kept).
 * Returns a frozen array of frozen { state, timezone, source }; do not modify it.
 */
export function candidatesFor({ phone = null, zip = null, state = null } = {}) {
  const a = phone ? fromPhone(phone) : EMPTY;
  const b = zip ? fromZip(zip) : EMPTY;
  const c = state ? fromState(state) : EMPTY;
  if (b.length === 0 && c.length === 0) return a;
  if (a.length === 0 && c.length === 0) return b;
  if (a.length === 0 && b.length === 0) return c;
  const out = [];
  for (const list of [a, b, c]) {
    next: for (const cand of list) {
      for (const have of out) {
        if (have.state === cand.state && have.timezone === cand.timezone) continue next;
      }
      out.push(cand);
    }
  }
  return Object.freeze(out);
}
