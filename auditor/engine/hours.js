// Calling-hour and holiday checks. Port of tcpa_hours.check._evaluate with the defaults the
// auditor uses (unverified state rules applied, no extra holidays, no declared emergencies).
// It hard-codes no law: windows, citations and holiday dates all come from DATA, which
// scripts/build_auditor_data.py generates from src/tcpa_hours/data.

import { DATA } from './data.js';
import { localParts } from './tz.js';
import { candidatesFor } from './location.js';

const DAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const DAY_MS = 86400000;

// "HH:MM" -> milliseconds since midnight. "24:00" is Python's time.max (23:59:59.999999), with
// the end exclusive; at millisecond precision that is the same as the whole day.
function toMs(s) {
  if (s === '24:00') return DAY_MS;
  const [h, m] = s.split(':');
  return (+h * 60 + +m) * 60000;
}
const spans = (list) => (list || []).map(([a, b]) => [toMs(a), toMs(b)]);
const week = (spec) => DATA.weekdays.map((day) => spans((spec || {})[day]));

function earlier(obj) {
  const { previous, effective, ...base } = obj;
  const { before, ...changes } = previous;
  return { ...base, ...changes };
}

function dateKey(y, m, d) { return y * 10000 + m * 100 + d; }
function isoKey(iso) { return dateKey(+iso.slice(0, 4), +iso.slice(5, 7), +iso.slice(8, 10)); }

function compileRule(obj) {
  return Object.freeze({
    jurisdiction: obj.jurisdiction,
    name: obj.name || obj.jurisdiction,
    citation: obj.citation || '',
    sourceUrl: obj.source_url || '',
    retrieved: obj.retrieved || '',
    verified: !!obj.verified,
    windows: week(obj.windows),
    holidaysBanned: !!obj.holidays_banned,
    holidayWindows: obj.holiday_windows !== null && obj.holiday_windows !== undefined
      ? spans(obj.holiday_windows) : null,
    autodialerOnly: !!obj.autodialer_only,
    // Python: `_week(...) if obj.get("autodialer_windows") else None` (an empty object is None)
    autodialerWindows: obj.autodialer_windows && Object.keys(obj.autodialer_windows).length
      ? week(obj.autodialer_windows) : null,
    alsoCheckTimezone: obj.also_check_timezone || null,
    disputed: obj.disputed || null,
    // The rule as it stood before `previousBefore` (a date key), for calls made earlier.
    previousBefore: obj.previous ? isoKey(obj.previous.before) : 0,
    previous: obj.previous ? compileRule(earlier(obj)) : null,
  });
}

export const FEDERAL_RULE = compileRule(DATA.federal);
const STATE_RULES = new Map();
for (const obj of Object.values(DATA.states)) {
  if (obj.has_state_hours) STATE_RULES.set(obj.jurisdiction, compileRule(obj));
}

/** The compiled state rule (only for states that restrict hours or days), or null. */
export function stateRule(state) {
  return (state && STATE_RULES.get(state)) || null;
}

// Rules that apply to a candidate's state: federal first, then the state's
// (skipped when it only reaches autodialed calls and this call was not autodialed).
const rulesCache = new Map();
export function rulesFor(state, autodialed = true) {
  const key = (state || '') + (autodialed ? '|a' : '|m');
  let rules = rulesCache.get(key);
  if (rules === undefined) {
    rules = [FEDERAL_RULE];
    const r = stateRule(state);
    if (r !== null && (autodialed || !r.autodialerOnly)) rules.push(r);
    Object.freeze(rules);
    rulesCache.set(key, rules);
  }
  return rules;
}

// ---- holidays (dates precomputed by the Python calculator) ------------------------------

const H = DATA.holidays;
export const HOLIDAY_YEARS = Object.freeze([H.years[0], H.years[1]]);
const FEDERAL_DAYS = new Set(H.federal.map(isoKey));
// state -> Map(dateKey -> [label, local-only flag, label when local days are left out])
const STATE_DAYS = new Map();
for (const [st, rec] of Object.entries(H.states)) {
  const map = new Map();
  for (const row of rec.dates) {
    const label = rec.names[row[1]];
    map.set(isoKey(row[0]), [label, row[2] === 1, row.length > 3 ? rec.names[row[3]] : label]);
  }
  STATE_DAYS.set(st, map);
}

/**
 * The holiday's name when y-m-d is a holiday for `state` (federal holidays everywhere, plus the
 * state's own list for AL, LA, NE, PA, RI, UT), else null. Same days as tcpa_hours.is_holiday,
 * same text as holiday_label. Dates outside HOLIDAY_YEARS are never holidays here.
 */
export function holidayName(y, m, d, state, localHolidays = true) {
  const key = dateKey(y, m, d);
  const map = state ? STATE_DAYS.get(state) : undefined;
  if (map !== undefined) {
    const hit = map.get(key);
    if (hit === undefined || (hit[1] && !localHolidays)) return null;
    return localHolidays ? hit[0] : hit[2];
  }
  return FEDERAL_DAYS.has(key) ? H.federalLabel : null;
}

// A finding rests on a disputed reading when the whole state rule is disputed, or only the
// disputed part of it (the autodialer window, or just its later start) was missed.
function disputeFor(rule, clock, onlyAuto) {
  const d = rule.disputed;
  if (!d) return null;
  if (d.scope === 'all') return d.note;
  if (!onlyAuto) return null;
  if (d.scope === 'autodialer') return d.note;
  const first = rule.autodialerWindows && rule.autodialerWindows[clock.weekday][0];
  return first && clock.msOfDay < first[0] ? d.note : null;
}

// ---- the check --------------------------------------------------------------------------

function spansFor(rule, weekday, holiday, autodialed) {
  if (holiday && rule.holidayWindows !== null) return rule.holidayWindows;
  if (autodialed && rule.autodialerWindows !== null) return rule.autodialerWindows[weekday];
  return rule.windows[weekday];
}

function allows(rule, weekday, msOfDay, holiday, autodialed) {
  const list = spansFor(rule, weekday, holiday, autodialed);
  for (let i = 0; i < list.length; i++) {
    if (list[i][0] <= msOfDay && msOfDay < list[i][1]) return true;
  }
  return false;
}

const p2 = (n) => (n < 10 ? '0' + n : '' + n);
const isoDate = (p) => `${p.y}-${p2(p.m)}-${p2(p.d)}`;
const hhmm = (p) => `${p2(p.hh)}:${p2(p.mm)}`;

function violation(kind, rule, local, name, reason, dependsOnAutodialer, fixedZone) {
  return {
    kind,                                   // 'hours' | 'holiday'
    jurisdiction: rule.jurisdiction,        // 'US' or a state code
    citation: rule.citation,
    sourceUrl: rule.sourceUrl,
    // True when this violation only exists if the call was autodialed/prerecorded: the rule
    // reaches only such calls, or only its stricter autodialer window was missed.
    autodialerOnly: dependsOnAutodialer,
    localTime: `${isoDate(local)}T${hhmm(local)}`,   // in the candidate's zone
    holidayName: name,                      // set when kind is 'holiday'
    reason,
    // extras beyond the spec
    ruleName: rule.name,
    verified: rule.verified,
    fixedZone,                              // set when the miss is in the rule's fixed zone
    disputed: null,                         // why this finding rests on a disputed reading
  };
}

/**
 * Violations for one candidate location, in the order _evaluate gives them: per rule (federal,
 * then state) the hours violation, then the holiday-ban violation. A rule can give both.
 */
export function evaluateCandidate(tsMs, cand, { autodialed = true, localHolidays = true } = {}) {
  const rules = rulesFor(cand.state, autodialed);
  const local = localParts(tsMs, cand.timezone);
  const out = [];
  let holidayKnown = false;
  let holidayLabel = null;
  for (let r = 0; r < rules.length; r++) {
    let rule = rules[r];
    if (rule.previous !== null && dateKey(local.y, local.m, local.d) < rule.previousBefore) rule = rule.previous;
    const needsHoliday = rule.holidayWindows !== null || rule.holidaysBanned;
    if (needsHoliday && !holidayKnown) {
      holidayLabel = holidayName(local.y, local.m, local.d, cand.state, localHolidays);
      holidayKnown = true;
    }
    const todayIsHoliday = needsHoliday && holidayLabel !== null;
    const holiday = rule.holidayWindows !== null && todayIsHoliday;
    const what = rule.citation || rule.name;

    let missed = null;       // the wall clock the window was missed in
    let fixedZone = null;
    if (!allows(rule, local.weekday, local.msOfDay, holiday, autodialed)) {
      missed = local;
    } else if (rule.alsoCheckTimezone !== null) {
      const fixed = localParts(tsMs, rule.alsoCheckTimezone);
      if (!allows(rule, fixed.weekday, fixed.msOfDay, holiday, autodialed)) {
        missed = fixed;
        fixedZone = rule.alsoCheckTimezone;
      }
    }
    if (missed !== null) {
      // Only because of the holiday? Only because it was autodialed?
      const onlyHoliday = holiday && allows(rule, missed.weekday, missed.msOfDay, false, autodialed);
      const onlyAuto = rule.autodialerOnly
        || (autodialed && allows(rule, missed.weekday, missed.msOfDay, holiday, false));
      const where = `${cand.state || '??'} (${cand.timezone}, from ${cand.source})`;
      const reason = fixedZone === null
        ? `${DAY_NAMES[missed.weekday]} ${hhmm(missed)} local time in ${where} is outside the calling hours of ${what}`
        : `${DAY_NAMES[missed.weekday]} ${hhmm(missed)} in ${fixedZone} is outside the calling hours of ${what}, which names a fixed standard time`;
      const found = violation(onlyHoliday ? 'holiday' : 'hours', rule, local,
        onlyHoliday ? holidayLabel : null, reason, onlyAuto, fixedZone);
      found.disputed = disputeFor(rule, missed, onlyAuto);
      out.push(found);
    }
    if (rule.holidaysBanned && todayIsHoliday) {
      const where = `${cand.state || '??'} (${cand.timezone}, from ${cand.source})`;
      out.push(violation('holiday', rule, local, holidayLabel,
        `${isoDate(local)} is a holiday (${holidayLabel}) in ${where}; ${what} bars calls on holidays`,
        rule.autodialerOnly, null));
    }
    // emergency_banned needs a list of declared emergencies, which a call log cannot supply:
    // never flagged.
  }
  return out;
}

const candCache = new Map();
const TEN_DIGITS = /^[2-9]\d{9}$/;
const CAND_CACHE_MAX = 50000;

function cachedCandidates(phone, zip, state) {
  // Only the area code matters for the phone, so the cache stays small on real logs.
  let npa = '';
  if (phone) {
    // The first four digits decide both validity (N11-style exchanges) and the area code.
    const s = String(phone);
    npa = TEN_DIGITS.test(s) ? s.slice(0, 4) : s;
  }
  const key = `${npa}|${zip || ''}|${state || ''}`;
  let c = candCache.get(key);
  if (c === undefined) {
    c = candidatesFor({ phone, zip, state });
    if (candCache.size >= CAND_CACHE_MAX) candCache.clear();
    candCache.set(key, c);
  }
  return c;
}

/**
 * Check one call instant against every place the lead could be.
 * Returns { candidates, perCandidate: [{ candidate, violations }] }; one perCandidate entry per
 * candidate, in order, with an empty violations list when that place is fine.
 * No candidates (toll-free number, unknown ZIP, nothing given): both lists empty.
 */
export function checkHours(tsMs, { phone = null, zip = null, state = null } = {},
  { autodialed = true, localHolidays = true } = {}) {
  const candidates = cachedCandidates(phone, zip, state);
  const perCandidate = new Array(candidates.length);
  const opts = { autodialed, localHolidays };
  for (let i = 0; i < candidates.length; i++) {
    perCandidate[i] = { candidate: candidates[i], violations: evaluateCandidate(tsMs, candidates[i], opts) };
  }
  return { candidates, perCandidate };
}
