// runAudit / auditText: runs every check over a normalised call log and builds the Report
// described in docs/AUDITOR_SPEC.md (findings, summary, exposure, notes).
//
// Everything runs in the caller's process (browser tab or Node). No network, no storage.
// Rule values come from DATA (generated from src/tcpa_hours/data); none are written here.
// Not legal advice.
//
// `createAudit(deps)` holds the logic and takes its collaborators as arguments so tests
// can pass small stand-ins. The exported `runAudit` and `auditText` are that logic wired
// to the real engine modules.

import { DATA } from './data.js';
import { localParts } from './tz.js';
import { candidatesFor } from './location.js';
import { checkHours } from './hours.js';
import { parseCsv, guessMapping, normalizeCalls, parseDncList } from './parse.js';
import {
  checkAttempts,
  checkDnc,
  checkRevocation,
  checkDropRate,
  dialModeOf,
  localTimeString,
  clockString,
  formatDay,
  dayNumber,
} from './checks.js';

/** The one place the engine version lives. Bump when findings could change. */
export const ENGINE_VERSION = '0.1.0';

export const CATEGORIES = ['hours', 'holiday', 'attempts', 'dnc', 'revocation', 'drop_rate'];
const CATEGORY_ORDER = Object.fromEntries(CATEGORIES.map((c, i) => [c, i]));
const DAY_MS = 86400000;

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function addMonthsUtc(tsMs, months) {
  const d = new Date(tsMs);
  d.setUTCMonth(d.getUTCMonth() + months);
  return d.getTime();
}

function normalizeDialing(v) {
  return v === 'auto' || v === 'manual' ? v : 'unknown';
}

/**
 * Build runAudit / auditText around a set of collaborators:
 *
 *   data            DATA from engine/data.js (extras, federal, states, holidays, retrieved)
 *   localParts      tz.js
 *   candidatesFor   location.js
 *   checkHours      hours.js
 *   parseCsv, guessMapping, normalizeCalls, parseDncList   parse.js (auditText only)
 */
export function createAudit(deps) {
  const data = deps.data;
  const extras = data.extras || {};
  const federalHolidays = new Set((data.holidays && data.holidays.federal) || []);
  const pad2 = (n) => (n < 10 ? '0' + n : '' + n);
  const isFederalHoliday = (y, m, d) => federalHolidays.has(`${y}-${pad2(m)}-${pad2(d)}`);
  const stateName = (code) => (data.states && data.states[code] && data.states[code].name) || null;

  /**
   * A candidate that comes only from the row's state column says nothing more than "this
   * state", in every time zone the state has. When the ZIP code or area code already puts
   * the number in that same state, they pin the time zone and the state-only candidates
   * are dropped. Without this, a Florida row with a Miami ZIP would be judged against
   * Pensacola time as well. Candidates in other states are always kept.
   */
  function isRedundant(cand, all) {
    if (cand.source !== 'state') return false;
    for (const o of all) if (o !== cand && o.source !== 'state' && o.state === cand.state) return true;
    return false;
  }
  function refineCandidates(cands) {
    if (cands.length < 2) return cands;
    const out = cands.filter((c) => !isRedundant(c, cands));
    return out.length === cands.length ? cands : out;
  }

  // Holidays that are a legal holiday only in some counties or parishes of the state
  // (third field of a date row in the generated holiday data is 1): 'ST|YYYY-MM-DD'.
  const localOnlyDays = new Set();
  for (const [st, rec] of Object.entries((data.holidays && data.holidays.states) || {})) {
    for (const row of rec.dates || []) if (row[2] === 1) localOnlyDays.add(`${st}|${row[0]}`);
  }

  /** Is the hours rule of a jurisdiction confirmed in an official source? */
  function hoursRuleVerified(v) {
    if (typeof v.verified === 'boolean') return v.verified;
    const rule = v.jurisdiction === 'US' ? data.federal : data.states && data.states[v.jurisdiction];
    return rule ? rule.verified !== false : true;
  }

  // ------------------------------------------------------------ hours and holidays

  /**
   * Turn checkHours' per-candidate violations into at most one `hours` and one `holiday`
   * finding for a call.
   *
   * A candidate "holds" a category when it has a violation of that kind that does not
   * rest on an assumption. A violation rests on an assumption when its rule covers
   * autodialed calls only and the dial mode is unknown, or when it is a holiday violation
   * on a day that is a holiday only in some counties or parishes of the state (the file
   * cannot show which one the number is in). Tier likely: every candidate
   * holds. Otherwise possible. The finding cites the most specific rule violated: one
   * that holds before one that rests on an assumption, a state rule before the federal
   * rule, then the first candidate.
   */
  function hoursFindings(call, result, mode, out) {
    let per = result.perCandidate || [];
    if (per.length > 1) {
      const all = per.map((pc) => pc.candidate);
      per = per.filter((pc) => !isRedundant(pc.candidate, all));
    }
    if (per.length === 0) return;
    for (const kind of ['hours', 'holiday']) {
      let holding = 0;
      let federalHolding = 0;
      let touched = 0;
      let best = null;
      let bestScore = -1;
      const clear = [];
      for (const pc of per) {
        let candHolds = false;
        let candFederal = false;
        let candTouched = false;
        for (const v of pc.violations) {
          if (v.kind !== kind) continue;
          candTouched = true;
          const localOnly = kind === 'holiday' && localOnlyDays.has(`${v.jurisdiction}|${String(v.localTime || '').slice(0, 10)}`);
          const dialAssumed = v.autodialerOnly && mode === 'unknown';
          const holds = !dialAssumed && !localOnly && !v.disputed;
          if (holds) candHolds = true;
          if (holds && v.jurisdiction === 'US') candFederal = true;
          const score = (holds ? 2 : 0) + (v.jurisdiction !== 'US' ? 1 : 0);
          if (score > bestScore) {
            bestScore = score;
            best = { v, candidate: pc.candidate, holds, localOnly, dialAssumed };
          }
        }
        if (candHolds) holding += 1;
        if (candFederal) federalHolding += 1;
        if (candTouched) touched += 1;
        else clear.push(pc.candidate);
      }
      if (!best) continue;
      const tier = holding === per.length ? 'likely' : 'possible';
      const { v, candidate } = best;
      const zone = candidate.timezone;
      const p = deps.localParts(call.tsMs, zone);
      const place = candidate.state ? stateName(candidate.state) || candidate.state : 'an unknown state';
      const day = formatDay(dayNumber(p.y, p.m, p.d));
      const whose = v.jurisdiction === 'US' ? 'the federal calling hours' : `${stateName(v.jurisdiction) || v.jurisdiction}'s calling hours`;
      let message;
      if (kind === 'hours') {
        message = `Called at ${clockString(p)} local time on ${day} in ${place} (${zone}), outside ${whose} (${v.citation}).`;
      } else {
        const hol = v.holidayName ? `${v.holidayName}, ${day}` : `${day}, a holiday`;
        message =
          `Called at ${clockString(p)} local time on ${hol}, in ${place} (${zone}); ` +
          `${stateName(v.jurisdiction) || v.jurisdiction} bars or shortens calling on holidays (${v.citation}).`;
      }
      if (v.fixedZone) {
        message += ` The rule names a fixed time zone (${v.fixedZone}), where the clock read ${String(v.localTime || '').slice(11) || 'a barred time'}.`;
      }
      if (best.localOnly) {
        message += ' This day is a legal holiday only in some counties or parishes of the state, and the file cannot show which one the number is in.';
      }
      if (v.disputed) message += ` ${v.disputed}`;
      if (best.dialAssumed) {
        message += ' This rule covers autodialed calls only and the file does not say how the call was dialed.';
      }
      if (clear.length > 0) {
        const others = [...new Set(clear.map((c) => `${c.state || 'unknown'} (${c.timezone})`))];
        message += ` The number could also be in ${others.join(', ')}, where this call was inside the allowed time.`;
      } else if (touched === per.length && holding < per.length && best.holds) {
        message += ' For some places the number could be, the only rule broken covers autodialed calls and the dial mode is unknown.';
      }
      out.push({
        row: call.row,
        tsMs: call.tsMs,
        phone: call.phone,
        category: kind,
        tier,
        state: candidate.state || null,
        timezone: zone,
        localTime: localTimeString(p),
        citation: v.citation || '',
        sourceUrl: v.sourceUrl || '',
        message,
        verified: hoursRuleVerified(v),
        // Was the federal rule itself broken? (all candidates / some / none)
        federal: kind !== 'hours' || federalHolding === 0 ? null : federalHolding === per.length ? 'likely' : 'possible',
      });
    }
  }

  // ------------------------------------------------------------ summary

  function summarize(findings, campaignFindings) {
    const byCategory = {};
    for (const c of CATEGORIES) byCategory[c] = { likely: 0, possible: 0, notice: 0 };
    const byState = {};
    for (const f of findings) {
      const cat = byCategory[f.category] || (byCategory[f.category] = { likely: 0, possible: 0, notice: 0 });
      cat[f.tier] += 1;
      if (f.state && f.tier !== 'notice') {
        const s = byState[f.state] || (byState[f.state] = { likely: 0, possible: 0 });
        s[f.tier] += 1;
      }
    }
    for (const f of campaignFindings) byCategory.drop_rate[f.tier] += 1;
    return { byCategory, byState };
  }

  /**
   * Which dollar column, if any, a finding belongs in: 'likely', 'possible' or null.
   *
   * With no `damages.category_map` in the rule data this is simply the finding's tier
   * (notices excluded), which is the spec's plain rule. When the data has the map, each
   * category's `confidence` there caps the finding, and categories the federal per-call
   * amounts do not reach get no dollar figure:
   *
   *   hours       calling_hours, but only as far as the federal rule itself was broken.
   *               A call that breaks only a stricter state window is a state-law finding.
   *   holiday     state law: no figure.
   *   attempts    state_attempt_caps.
   *   dnc         national_dnc or internal_dnc by the entry's source; state lists: no figure.
   *   revocation  revocation.
   */
  const TIER_RANK = { likely: 2, possible: 1 };
  const weaker = (a, b) => (!a || !b ? null : TIER_RANK[a] <= TIER_RANK[b] ? a : b);
  const categoryMap = extras.damages && extras.damages.category_map ? extras.damages.category_map : null;
  const confidence = (key) => {
    const c = categoryMap[key] && categoryMap[key].confidence;
    return c === 'likely' || c === 'possible' ? c : null;
  };
  function dollarTier(f) {
    const tier = f.tier === 'likely' || f.tier === 'possible' ? f.tier : null;
    if (!tier || !extras.damages) return null;
    if (!categoryMap) return tier;
    switch (f.category) {
      case 'hours':
        return weaker(weaker(tier, f.federal), confidence('calling_hours'));
      case 'attempts':
        return weaker(tier, confidence('state_attempt_caps'));
      case 'dnc':
        return f.source === 'state' ? null : weaker(tier, confidence(f.source === 'national' ? 'national_dnc' : 'internal_dnc'));
      case 'revocation':
        return weaker(tier, confidence('revocation'));
      default:
        return null;
    }
  }

  /**
   * Exposure is arithmetic on the statutory per-call range (extras.damages):
   *
   *   likelyCalls        distinct calls (rows) with at least one finding whose dollar
   *                      column (see dollarTier) is likely
   *   possibleCalls      distinct calls with a possible-dollar finding and no likely one
   *   repeatLikelyCalls  likelyCalls restricted to phones that got `repeat_calls_required`
   *                      or more of them inside some `repeat_window_months` span; every
   *                      call that sits in such a span is counted
   *   flaggedLikelyCalls / flaggedPossibleCalls   distinct calls by finding tier alone,
   *                      whether or not a dollar figure attaches
   *
   * Notices and drop-rate findings are never counted.
   */
  function exposure(findings) {
    const dmg = extras.damages || {};
    const low = dmg.per_call_low || 0;
    const high = dmg.per_call_high || 0;
    const need = dmg.repeat_calls_required || 2;
    const months = dmg.repeat_window_months || 12;

    const likely = new Map(); // row -> finding (first likely-dollar one)
    const possible = new Set();
    const flaggedLikely = new Set();
    const flaggedPossible = new Set();
    for (const f of findings) {
      if (f.tier === 'likely') flaggedLikely.add(f.row);
      else if (f.tier === 'possible') flaggedPossible.add(f.row);
      if (f.dollars === 'likely') {
        if (!likely.has(f.row)) likely.set(f.row, f);
      } else if (f.dollars === 'possible') possible.add(f.row);
    }
    let possibleCalls = 0;
    for (const row of possible) if (!likely.has(row)) possibleCalls += 1;
    let flaggedPossibleCalls = 0;
    for (const row of flaggedPossible) if (!flaggedLikely.has(row)) flaggedPossibleCalls += 1;

    const byPhone = new Map();
    for (const f of likely.values()) {
      let list = byPhone.get(f.phone);
      if (!list) byPhone.set(f.phone, (list = []));
      list.push(f.tsMs);
    }
    let repeat = 0;
    for (const times of byPhone.values()) {
      if (times.length < need) continue;
      times.sort((a, b) => a - b);
      let countedTo = -1; // index of the last call already counted
      for (let j = 0; j + need - 1 < times.length; j++) {
        const last = j + need - 1;
        if (times[last] <= addMonthsUtc(times[j], months)) {
          repeat += last - Math.max(countedTo, j - 1);
          countedTo = last;
        }
      }
    }

    const likelyCalls = likely.size;
    return {
      likelyCalls,
      low: likelyCalls * low,
      high: likelyCalls * high,
      possibleCalls,
      possibleLow: possibleCalls * low,
      possibleHigh: possibleCalls * high,
      repeatLikelyCalls: repeat,
      repeatLow: repeat * low,
      repeatHigh: repeat * high,
      perCallLow: low,
      perCallHigh: high,
      basis: dmg.citation ? [{ citation: dmg.citation, sourceUrl: dmg.source_url || '', verified: dmg.verified === true }] : [],
      flaggedLikelyCalls: flaggedLikely.size,
      flaggedPossibleCalls,
      byCategoryMap: !!categoryMap,
    };
  }

  // ------------------------------------------------------------ runAudit

  /**
   * options: { exportTimezone, dialing = 'unknown', localHolidays = true,
   *            rows, skipped, timeWarnings, dispositions,    (from normalizeCalls, passed
   *            parseNotes }                                   through to meta and notes)
   */
  function runAudit({ calls = [], dncList = [], options = {} } = {}) {
    const exportTimezone = options.exportTimezone || 'UTC';
    const dialing = normalizeDialing(options.dialing);
    const localHolidays = options.localHolidays !== false;
    const skipped = options.skipped || [];

    // Candidate locations, worked out once per distinct (phone, zip, state).
    const candByKey = new Map();
    const candByCall = new Map();
    const lookup = (call) => {
      const key = `${call.phone}|${call.zip || ''}|${call.state || ''}`;
      let c = candByKey.get(key);
      if (c === undefined) {
        c = refineCandidates(deps.candidatesFor({ phone: call.phone, zip: call.zip || null, state: call.state || null }) || []);
        candByKey.set(key, c);
      }
      return c;
    };
    const candidatesOf = (call) => {
      let c = candByCall.get(call);
      if (c === undefined) candByCall.set(call, (c = lookup(call)));
      return c;
    };

    const findings = [];
    let outbound = 0;
    let inbound = 0;
    let noLocation = 0;
    let fromMs = Infinity;
    let toMs = -Infinity;
    let unknownMode = 0;
    let optOutRows = 0;

    const unconfirmedStates = new Set();
    for (const call of calls) {
      if (call.tsMs < fromMs) fromMs = call.tsMs;
      if (call.tsMs > toMs) toMs = call.tsMs;
      if (call.outcome === 'dnc_request') optOutRows += 1;
      if (call.direction === 'in') {
        inbound += 1;
        continue;
      }
      outbound += 1;
      const mode = dialModeOf(call, dialing);
      if (mode === 'unknown') unknownMode += 1;
      const cands = candidatesOf(call);
      if (cands.length === 0) {
        noLocation += 1;
        continue;
      }
      for (const c of cands) {
        const rec = c.state && data.states && data.states[c.state];
        if (rec && rec.independently_confirmed === false) unconfirmedStates.add(c.state);
      }
      const result = deps.checkHours(
        call.tsMs,
        { phone: call.phone, zip: call.zip || null, state: call.state || null },
        { autodialed: mode !== 'manual', localHolidays },
      );
      hoursFindings(call, result, mode, findings);
    }

    const ctx = {
      extras,
      dialing,
      exportTimezone,
      candidatesOf,
      localParts: deps.localParts,
      isFederalHoliday,
      stateName,
      fileToMs: calls.length ? toMs : null,
    };
    const tag = (list, entryOf) => {
      for (const f of list) {
        f.verified = entryOf(f);
        findings.push(f);
      }
    };
    const caps = extras.attempt_caps || {};
    tag(checkAttempts(calls, ctx), (f) => !!(caps[f.state] && caps[f.state].verified === true));
    const dncVerified = new Map();
    for (const k of Object.keys(extras.dnc || {})) dncVerified.set(extras.dnc[k].citation, extras.dnc[k].verified === true);
    tag(checkDnc(calls, dncList, ctx), (f) => dncVerified.get(f.citation) === true);
    tag(checkRevocation(calls, ctx), () => !!(extras.revocation && extras.revocation.verified === true));
    const campaignFindings = checkDropRate(calls, ctx);
    for (const f of campaignFindings) f.verified = !!(extras.abandonment && extras.abandonment.verified === true);

    findings.sort((a, b) => a.row - b.row || CATEGORY_ORDER[a.category] - CATEGORY_ORDER[b.category]);

    // A finding that rests on a rule entry nobody has confirmed in an official source rests
    // on an assumption: it is capped at possible.
    for (const f of findings.concat(campaignFindings)) {
      if (f.verified === false && f.tier === 'likely') {
        f.tier = 'possible';
        f.message += ' The rule entry behind this finding is not yet confirmed in an official source.';
      }
    }
    for (const f of findings) {
      f.dollars = dollarTier(f);
      delete f.federal;
    }

    const summary = summarize(findings, campaignFindings);
    summary.exposure = exposure(findings);

    const meta = {
      rows: options.rows != null ? options.rows : calls.length + skipped.length,
      callsAudited: calls.length,
      outbound,
      inbound,
      skipped,
      dateRange: calls.length ? { fromMs, toMs } : { fromMs: null, toMs: null },
      exportTimezone,
      dialing,
      timeWarnings: options.timeWarnings || 0,
      rulesRetrieved: data.retrieved || null,
      lawyerReviewed: extras.lawyer_reviewed === true,
      engineVersion: ENGINE_VERSION,
      dispositions: options.dispositions || {},
      noLocation,
    };

    const parseNotes = Array.isArray(options.parseNotes) ? options.parseNotes : null;
    const notes = buildNotes({ meta, findings, campaignFindings, summary, dncList, unknownMode, optOutRows, calls, parseNotes, unconfirmedStates });
    return { meta, findings, campaignFindings, summary, notes };
  }

  // ------------------------------------------------------------ notes

  function buildNotes({ meta, findings, campaignFindings, summary, dncList, unknownMode, optOutRows, calls, parseNotes, unconfirmedStates }) {
    const notes = [];
    if (calls.length === 0) {
      notes.push('No usable calls were found in the file, so nothing was checked.');
    }

    if (unconfirmedStates.size > 0) {
      const names = [...unconfirmedStates].sort().map((s) => stateName(s) || s).join(', ');
      notes.push(`This file has calls to states whose rule has not been confirmed by a second, independent reading of the law: ${names}. A clean result there is less certain.`);
    }
    // Unverified rule entries that findings (or the dollar figures) rest on.
    const unverified = new Map();
    for (const f of findings) if (f.verified === false) unverified.set(f.citation, (unverified.get(f.citation) || 0) + 1);
    for (const f of campaignFindings) if (f.verified === false) unverified.set(f.citation, (unverified.get(f.citation) || 0) + 1);
    if (unverified.size > 0) {
      const list = [...unverified].map(([c, n]) => `${c} (${plural(n, 'finding')})`).join('; ');
      notes.push(`Some findings rest on rule entries not yet confirmed in an official source: ${list}. Treat them as leads to check, not conclusions.`);
    }
    const ex = summary.exposure;
    if ((ex.likelyCalls > 0 || ex.possibleCalls > 0) && ex.basis.length && ex.basis[0].verified === false) {
      notes.push(`The per-call dollar range ($${ex.perCallLow} to $${ex.perCallHigh}, ${ex.basis[0].citation}) is not yet confirmed in an official source.`);
    }
    if (ex.likelyCalls > 0 || ex.possibleCalls > 0) {
      notes.push('Dollar exposure is arithmetic, flagged calls times the statutory per-call range. It is not a prediction of what a court or regulator would award.');
    }
    const noDollar = ex.flaggedLikelyCalls + ex.flaggedPossibleCalls - ex.likelyCalls - ex.possibleCalls;
    if (ex.byCategoryMap && (noDollar > 0 || ex.flaggedLikelyCalls !== ex.likelyCalls)) {
      const sub = (extras.damages && extras.damages.subsection) || {};
      const wording = Object.keys(sub).filter((k) => sub[k] && sub[k].amount_wording).map((k) => `${k}: "${sub[k].amount_wording}"`).join('; ');
      notes.push(
        `Not every flagged call has a dollar figure. The per-call range is the federal one (${ex.basis.length ? ex.basis[0].citation : 'see the rule table'}` +
          `${wording ? '; ' + wording : ''}). Findings under state law only (a state calling window stricter than the federal one, state holidays, ` +
          'state attempt caps) carry no figure because state remedies are not in the rule table, and categories where a private claim is contested ' +
          `(internal do-not-call requests, calls after an opt-out) are counted as possible, not likely. ` +
          `${ex.flaggedLikelyCalls} calls have a likely finding; ${ex.likelyCalls} of them are in the likely dollar figure.`,
      );
    }

    if (meta.dialing === 'unknown' && unknownMode > 0) {
      notes.push(
        `Dial mode is unknown for ${plural(unknownMode, 'outbound call')}. Rules that cover autodialed calls only were applied, ` +
          'but findings that rest on them are marked possible. Say whether the calls were autodialed or manual to settle them.',
      );
    } else if (meta.dialing === 'manual') {
      notes.push('You said the calls were dialed manually, so rules that cover autodialed calls only were skipped (except on rows the file marks as autodialed).');
    }

    if (!dncList || dncList.length === 0) {
      notes.push('No do-not-call list was supplied, so calls were not checked against the national registry or your internal list.');
    } else if (dncList.some((e) => e && e.addedMs == null)) {
      notes.push('Some do-not-call entries have no date. Calls to those numbers are marked possible because the file cannot show the number was listed before the call.');
    }

    const ab = extras.abandonment;
    if (calls.length && ab && meta.dateRange.toMs - meta.dateRange.fromMs < (ab.period_days - 1) * DAY_MS) {
      const days = Math.max(1, Math.ceil((meta.dateRange.toMs - meta.dateRange.fromMs) / DAY_MS));
      notes.push(
        `The file covers about ${plural(days, 'day')}, less than the ${ab.period_days}-day period the dropped-call limit is measured over, ` +
          'so any drop-rate finding is marked possible. Opt-outs and do-not-call entries from before the file starts cannot be seen either.',
      );
    }

    if (meta.noLocation > 0) {
      notes.push(
        `${plural(meta.noLocation, 'outbound call')} had no usable location (no state or ZIP, and an area code that does not map to a place). ` +
          'Calling hours, holidays and attempt caps were not checked for those calls.',
      );
    }
    if (meta.timeWarnings > 0 && !parseNotes) {
      notes.push(`${plural(meta.timeWarnings, 'timestamp')} fell in a daylight-saving change (a clock time that did not exist or happened twice) and were resolved by rule; check those rows by hand.`);
    }
    if (meta.skipped.length > 0) {
      notes.push(`${plural(meta.skipped.length, 'row')} could not be read (no phone, a time that could not be parsed, or a number outside the US numbering plan) and were left out.`);
    }
    if (calls.length && optOutRows === 0) {
      notes.push('No row in the file is marked as a do-not-call request, so calls after an opt-out could not be checked. If your dialer uses its own status for opt-outs, map it to "do-not-call request".');
    }
    if (calls.length) {
      notes.push(
        'Location is inferred from the state, ZIP code and area code in the file. A mobile number may be used somewhere else; where the places disagree, findings that hold in only some of them are marked possible.',
      );
      notes.push(
        'Exemptions are not modelled: prior express consent, an established business relationship, non-solicitation calls (collections, surveys, informational), ' +
          'business-to-business calls and nonprofit calls can make a flagged call lawful. Every outbound row is treated as a telephone solicitation to a consumer.',
      );
      notes.push('Attempt caps are counted per phone number across the whole file, whatever the campaign or subject of the call.');
    }
    // What the file reader had to say about this file (column guesses, odd timestamps).
    if (parseNotes) for (const n of parseNotes) if (n && !notes.includes(n)) notes.push(String(n));
    if (!meta.lawyerReviewed) {
      notes.push('The rule table has not been reviewed by a lawyer. This report is a screening aid, not legal advice.');
    }
    return notes;
  }

  // ------------------------------------------------------------ auditText

  /**
   * Parse a CSV export and audit it.
   *
   * `mapping` may be a full guessMapping result ({ columns: {...} }) or just a partial
   * `columns` object ({ phone: 2 }); either way it is laid over the guess. If no
   * timestamp or phone column can be found the Report comes back empty with a note and
   * `meta.error` set; nothing is thrown.
   */
  function auditText(csvText, opts = {}) {
    const {
      exportTimezone = 'UTC',
      dncText = null,
      mapping = null,
      dialing = 'unknown',
      dispositionOverrides = {},
      localHolidays = true,
    } = opts;
    const parsed = deps.parseCsv(String(csvText == null ? '' : csvText));
    const guess = deps.guessMapping(parsed.headers || [], (parsed.rows || []).slice(0, 200));
    const over = mapping ? (mapping.columns ? mapping.columns : mapping) : {};
    const columns = { ...(guess.columns || {}) };
    for (const k of Object.keys(over)) if (over[k] !== undefined) columns[k] = over[k];
    const has = (k) => columns[k] != null;
    const missing = [];
    if (!has('timestamp') && !(has('date') && has('time'))) missing.push('timestamp');
    if (!has('phone')) missing.push('phone');
    const finalMapping = { ...guess, ...(mapping && mapping.columns ? mapping : {}), columns, missing };

    const rowCount = (parsed.rows || []).length;
    if (missing.length > 0) {
      const report = runAudit({ calls: [], dncList: [], options: { exportTimezone, dialing, localHolidays, rows: rowCount } });
      report.meta.error = `Could not find a ${missing.join(' or a ')} column in the file.`;
      report.meta.mapping = finalMapping;
      report.meta.headers = parsed.headers || [];
      report.notes = [
        `${report.meta.error} The columns found were: ${(parsed.headers || []).join(', ') || '(none)'}. Pick the right columns and run it again.`,
      ];
      return report;
    }

    const norm = deps.normalizeCalls(parsed, finalMapping, { exportTimezone, dispositionOverrides });
    const dncList = dncText ? deps.parseDncList(String(dncText), { exportTimezone }) : [];
    const report = runAudit({
      calls: norm.calls,
      dncList,
      options: {
        exportTimezone,
        dialing,
        localHolidays,
        rows: rowCount,
        skipped: norm.skipped || [],
        timeWarnings: norm.timeWarnings || 0,
        dispositions: norm.dispositions || {},
        parseNotes: [...(guess.notes || []), ...(norm.notes || [])],
      },
    });
    report.meta.mapping = finalMapping;
    report.meta.headers = parsed.headers || [];
    report.meta.dncEntries = dncList.length;
    return report;
  }

  return { runAudit, auditText };
}

const real = createAudit({ data: DATA, localParts, candidatesFor, checkHours, parseCsv, guessMapping, normalizeCalls, parseDncList });

/** runAudit({ calls, dncList = [], options }) -> Report */
export const runAudit = real.runAudit;
/** auditText(csvText, { exportTimezone, dncText, mapping, dialing, dispositionOverrides, localHolidays }) -> Report */
export const auditText = real.auditText;
