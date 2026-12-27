// Attempt caps, do-not-call, revocation and drop-rate checks for the call-log auditor.
//
// Pure functions. Every rule value (caps, grace periods, limits) comes from `ctx.extras`,
// which is src/tcpa_hours/data/rules/federal_extras.json verbatim. Nothing here hard-codes
// law; nothing here touches the network or storage. Not legal advice.
//
// Every check takes the canonical calls (docs/AUDITOR_SPEC.md) and a context:
//
//   ctx = {
//     extras,                       // federal_extras.json
//     dialing,                      // 'auto' | 'manual' | 'unknown' (per-row dialMode wins)
//     exportTimezone,               // IANA zone the export's wall-clock times are in
//     candidatesOf(call),           // -> [{ state, timezone, source }]
//     localParts(tsMs, zone),       // -> { y, m, d, hh, mm, ss, weekday } (weekday 0 = Monday)
//     isFederalHoliday(y, m, d),    // -> boolean, used for business days
//     stateName(code),              // optional, 'FL' -> 'Florida'
//     fileToMs }                    // optional, time of the last call in the file (drop rate)
//
// audit.js wires the real modules in; tests pass small stand-ins.

const DAY_MS = 86400000;
const HOUR_MS = 3600000;

// ---------------------------------------------------------------- small helpers

/** Days since 1970-01-01 for a calendar date (no time zone involved). */
export function dayNumber(y, m, d) {
  return Math.round(Date.UTC(y, m - 1, d) / DAY_MS);
}

function dayNumberToYmd(n) {
  const dt = new Date(n * DAY_MS);
  return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate() };
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

export function formatDay(n) {
  const { y, m, d } = dayNumberToYmd(n);
  return `${WEEKDAYS[(n + 3) % 7]} ${MONTHS[m - 1]} ${d}, ${y}`;
}

const pad2 = (n) => (n < 10 ? '0' + n : '' + n);

/** 'YYYY-MM-DDTHH:MM' as the spec's localTime. */
export function localTimeString(p) {
  return `${p.y}-${pad2(p.m)}-${pad2(p.d)}T${pad2(p.hh)}:${pad2(p.mm)}`;
}

/** '9:14 p.m.' */
export function clockString(p) {
  const h12 = p.hh % 12 === 0 ? 12 : p.hh % 12;
  return `${h12}:${pad2(p.mm)} ${p.hh < 12 ? 'a.m.' : 'p.m.'}`;
}

export function ordinal(n) {
  const t = n % 100;
  if (t >= 11 && t <= 13) return n + 'th';
  return n + (['th', 'st', 'nd', 'rd'][n % 10] || 'th');
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function percent(x) {
  const v = Math.round(x * 1000) / 10;
  return (Number.isInteger(v) ? v.toFixed(0) : v.toFixed(1)) + '%';
}

function byTimeThenRow(a, b) {
  return a.tsMs - b.tsMs || a.row - b.row;
}

/** Dial mode that governs a call: the row's own value, else the option. */
export function dialModeOf(call, dialing) {
  if (call.dialMode === 'auto' || call.dialMode === 'manual') return call.dialMode;
  return dialing === 'auto' || dialing === 'manual' ? dialing : 'unknown';
}

function nameOf(ctx, code) {
  if (!code) return 'an unknown state';
  return (ctx.stateName && ctx.stateName(code)) || code;
}

/**
 * Where a finding is pinned when the rule itself is not tied to a state (do-not-call,
 * revocation): the first candidate location, or the export time zone when there is none.
 */
function placeOf(call, ctx, preferState) {
  const cands = ctx.candidatesOf(call) || [];
  let c = null;
  if (preferState) c = cands.find((x) => x.state === preferState) || null;
  if (!c) c = cands[0] || null;
  const timezone = c ? c.timezone : ctx.exportTimezone || 'UTC';
  return {
    state: c ? c.state || null : null,
    timezone,
    localTime: localTimeString(ctx.localParts(call.tsMs, timezone)),
  };
}

function baseFinding(call, category, tier, place, entry, message) {
  return {
    row: call.row,
    tsMs: call.tsMs,
    phone: call.phone,
    category,
    tier,
    state: place.state,
    timezone: place.timezone,
    localTime: place.localTime,
    citation: entry.citation || '',
    sourceUrl: entry.source_url || '',
    message,
  };
}

function groupByPhone(calls, keep) {
  const groups = new Map();
  for (const c of calls) {
    if (keep && !keep(c)) continue;
    let g = groups.get(c.phone);
    if (!g) groups.set(c.phone, (g = []));
    g.push(c);
  }
  return groups;
}

const isOutbound = (c) => c.direction !== 'in';

// ---------------------------------------------------------------- business days

/**
 * Business-day arithmetic on calendar dates (day numbers from `dayNumber`).
 * A business day is Monday to Friday and not a federal holiday.
 *
 * `deadline(startDay, n)` is the n-th business day AFTER startDay. The start day is
 * day 0 and is never counted, whatever kind of day it is. Example with n = 10 and no
 * holidays: a request on Monday the 1st has its 10th business day on Monday the 15th;
 * a request on Saturday the 6th starts counting on Monday the 8th and reaches day 10
 * on Friday the 19th.
 */
export function makeBusinessDays(isFederalHoliday) {
  const holidayCache = new Map();
  const deadlineCache = new Map();

  function isBusinessDay(n) {
    const wd = (n + 3) % 7; // 0 = Monday (1970-01-01 was a Thursday)
    if (wd >= 5) return false;
    let h = holidayCache.get(n);
    if (h === undefined) {
      const { y, m, d } = dayNumberToYmd(n);
      h = !!(isFederalHoliday && isFederalHoliday(y, m, d));
      holidayCache.set(n, h);
    }
    return !h;
  }

  function deadline(startDay, n) {
    const key = startDay * 1000 + n;
    let out = deadlineCache.get(key);
    if (out !== undefined) return out;
    out = startDay;
    let left = n;
    while (left > 0) {
      out += 1;
      if (isBusinessDay(out)) left -= 1;
    }
    deadlineCache.set(key, out);
    return out;
  }

  /** Business days from the day after `startDay` up to and including `endDay`. */
  function elapsed(startDay, endDay) {
    let k = 0;
    for (let n = startDay + 1; n <= endDay; n++) if (isBusinessDay(n)) k += 1;
    return k;
  }

  return { isBusinessDay, deadline, elapsed };
}

function localDay(tsMs, zone, ctx) {
  const p = ctx.localParts(tsMs, zone);
  return dayNumber(p.y, p.m, p.d);
}

// ---------------------------------------------------------------- attempts

/**
 * State attempt caps (extras.attempt_caps).
 *
 * For each phone, outbound calls in time order. For a cap of `max_calls` in
 * `window_hours`, a call at time t is over the cap when at least `max_calls` earlier
 * counted calls to the same phone fall in (t - window, t). The window is exclusive of
 * exactly the window length: a call placed exactly 24 hours after an earlier one does
 * not have that earlier one in its window. Calls with the same timestamp count in file
 * order. Every counted call counts toward later windows, flagged or not.
 *
 * `counts: 'attempts'` counts every outbound attempt. `counts: 'completed'` counts only
 * calls with outcome human or machine, and only a completed call can be the one over
 * the cap.
 *
 * `autodialed_only` caps follow the dial mode like the hours rules: manual calls are
 * neither counted nor flagged, and a break that rests on an unknown dial mode is capped
 * at tier possible.
 *
 * Tier: likely when every candidate location is in a state whose cap this call breaks
 * (and none of those breaks rests on an unknown dial mode); possible when only some are.
 * A call with no candidate location is not checked.
 */
export function checkAttempts(calls, ctx) {
  const caps = (ctx.extras && ctx.extras.attempt_caps) || {};
  const findings = [];
  if (Object.keys(caps).length === 0) return findings;

  for (const group of groupByPhone(calls, isOutbound).values()) {
    // Which cap states could matter for this phone at all?
    const candLists = new Array(group.length);
    const states = new Set();
    for (let i = 0; i < group.length; i++) {
      const cands = ctx.candidatesOf(group[i]) || [];
      candLists[i] = cands;
      for (const c of cands) if (c.state && caps[c.state]) states.add(c.state);
    }
    if (states.size === 0) continue;
    // A phone called fewer times than the smallest cap + 1 cannot break any cap.
    let minCap = Infinity;
    for (const s of states) minCap = Math.min(minCap, caps[s].max_calls);
    if (group.length <= minCap) continue;

    group.sort(byTimeThenRow);
    const modes = group.map((c) => dialModeOf(c, ctx.dialing));

    // broken[i] : Map state -> number of earlier counted calls in the window
    const broken = new Array(group.length).fill(null);
    for (const s of states) {
      const cap = caps[s];
      const windowMs = cap.window_hours * HOUR_MS;
      const completedOnly = cap.counts === 'completed';
      const queue = [];
      let head = 0;
      for (let i = 0; i < group.length; i++) {
        const c = group[i];
        if (completedOnly && c.outcome !== 'human' && c.outcome !== 'machine') continue;
        if (cap.autodialed_only && modes[i] === 'manual') continue;
        const t = c.tsMs;
        while (head < queue.length && queue[head] <= t - windowMs) head += 1;
        const prior = queue.length - head;
        if (prior >= cap.max_calls) {
          if (!broken[i]) broken[i] = new Map();
          broken[i].set(s, prior);
        }
        queue.push(t);
      }
    }

    for (let i = 0; i < group.length; i++) {
      const b = broken[i];
      if (!b) continue;
      const cands = candLists[i];
      if (cands.length === 0) continue;
      const unknownMode = modes[i] === 'unknown';
      let hard = 0;
      let any = 0;
      let pick = null;
      let pickHard = false;
      for (const c of cands) {
        if (!c.state || !b.has(c.state)) continue;
        any += 1;
        const isHard = !(caps[c.state].autodialed_only && unknownMode);
        if (isHard) hard += 1;
        if (!pick || (isHard && !pickHard)) {
          pick = c;
          pickHard = isHard;
        }
      }
      if (!pick) continue;
      const tier = hard === cands.length ? 'likely' : 'possible';
      const cap = caps[pick.state];
      const prior = b.get(pick.state);
      const what = cap.counts === 'completed' ? 'completed call' : 'call';
      let message =
        `${ordinal(prior + 1)} ${what} to this number in ${plural(cap.window_hours, 'hour')}; ` +
        `${nameOf(ctx, pick.state)} allows ${cap.max_calls}` +
        `${cap.autodialed_only ? ' autodialed' : ''} (${cap.citation}).`;
      if (!pickHard) {
        message += ' This cap covers autodialed calls only and the file does not say how the call was dialed.';
      }
      if (any < cands.length) {
        const others = [...new Set(cands.filter((c) => !c.state || !b.has(c.state)).map((c) => c.state || 'unknown'))];
        message += ` The number could also be in ${others.join(', ')}, where this cap does not apply.`;
      }
      const call = group[i];
      findings.push(
        baseFinding(call, 'attempts', tier, {
          state: pick.state,
          timezone: pick.timezone,
          localTime: localTimeString(ctx.localParts(call.tsMs, pick.timezone)),
        }, cap, message),
      );
    }
  }
  return findings;
}

// ---------------------------------------------------------------- do-not-call

/**
 * Do-not-call list (extras.dnc).
 *
 * An outbound call is flagged when its phone is on the supplied list and the call came
 * after the entry's date plus the grace period for the entry's source. Dates are local
 * calendar dates in the export time zone; the entry's date is day 0.
 *
 *   national  grace_days calendar days: flagged when callDate > entryDate + grace_days.
 *   internal  business_days business days: flagged when callDate is after the
 *             business_days-th business day following entryDate (see makeBusinessDays).
 *   unknown source is treated as internal (the spec says so).
 *   state     no state do-not-call grace period is in the rule data, so the national
 *             period is used and the finding is capped at tier possible.
 *
 * An entry with no date gives tier possible. Calls before the entry date or inside the
 * grace period are not flagged. Several entries for one phone: the strongest finding wins.
 */
export function checkDnc(calls, dncList, ctx) {
  const findings = [];
  if (!dncList || dncList.length === 0) return findings;
  const rules = (ctx.extras && ctx.extras.dnc) || {};
  const zone = ctx.exportTimezone || 'UTC';
  const biz = makeBusinessDays(ctx.isFederalHoliday);

  const byPhone = new Map();
  for (const e of dncList) {
    if (!e || !e.phone) continue;
    let list = byPhone.get(e.phone);
    if (!list) byPhone.set(e.phone, (list = []));
    const src = e.source === 'national' || e.source === 'state' ? e.source : 'internal';
    const rule = src === 'internal' ? rules.internal : rules.national;
    const item = { src, rule, statedSource: e.source || null, addedDay: null, deadlineDay: null };
    if (rule && e.addedMs != null && Number.isFinite(e.addedMs)) {
      item.addedDay = localDay(e.addedMs, zone, ctx);
      item.deadlineDay =
        src === 'internal' ? biz.deadline(item.addedDay, rule.business_days) : item.addedDay + rule.grace_days;
    }
    if (rule) list.push(item);
  }

  const rank = { likely: 2, possible: 1 };
  for (const call of calls) {
    if (!isOutbound(call)) continue;
    const entries = byPhone.get(call.phone);
    if (!entries || entries.length === 0) continue;
    let callDay = null;
    let best = null;
    for (const e of entries) {
      let tier;
      if (e.addedDay === null) {
        tier = 'possible';
      } else {
        if (callDay === null) callDay = localDay(call.tsMs, zone, ctx);
        if (callDay <= e.deadlineDay) continue;
        tier = e.src === 'state' ? 'possible' : 'likely';
      }
      if (!best || rank[tier] > rank[best.tier] || (rank[tier] === rank[best.tier] && best.e.addedDay === null && e.addedDay !== null)) {
        best = { tier, e };
      }
    }
    if (!best) continue;
    const e = best.e;
    const listName =
      e.src === 'national' ? 'the National Do Not Call Registry' : e.src === 'state' ? 'a state do-not-call list' : 'your internal do-not-call list';
    const grace = e.src === 'internal' ? plural(e.rule.business_days, 'business day') : plural(e.rule.grace_days, 'day');
    let message;
    if (e.addedDay === null) {
      message =
        `This number is on ${listName} in the file you supplied, but the entry has no date, ` +
        `so the file cannot show whether it was listed before this call. ` +
        `Calls are barred once a number has been listed for ${grace} (${e.rule.citation}).`;
    } else {
      const late = e.src === 'internal' ? biz.elapsed(e.addedDay, callDay) : callDay - e.addedDay;
      const unit = e.src === 'internal' ? 'business day' : 'day';
      message =
        `Called ${plural(late, unit)} after this number was added to ${listName} on ${formatDay(e.addedDay)}; ` +
        `the rule allows ${grace} to stop calling (${e.rule.citation}).`;
      if (e.src === 'state') {
        message += ' State do-not-call rules are not in the rule table; the national period was used.';
      }
    }
    if (e.src === 'internal' && e.statedSource !== 'internal') {
      message += ' The list did not say where the entry came from, so it was treated as an internal request.';
    }
    findings.push(baseFinding(call, 'dnc', best.tier, placeOf(call, ctx), e.rule, message));
  }
  return findings;
}

// ---------------------------------------------------------------- revocation

/**
 * Calls after an opt-out in the log itself (extras.revocation).
 *
 * The clock starts at the earliest row for the phone, inbound or outbound, whose
 * outcome is `dnc_request`. That row is never flagged. Every later outbound call to the
 * phone gets a finding:
 *
 *   Let R be the local calendar date of the request in the export time zone (day 0) and
 *   D the business_days-th business day after R (weekends and federal holidays are
 *   skipped; R itself is never counted). A call whose local date is on or before D is
 *   inside the allowance: tier notice. A call whose local date is after D is over it:
 *   tier likely. Put the other way round: the call is over the allowance exactly when
 *   more than `business_days` business days lie between the request date (exclusive)
 *   and the call date (inclusive).
 *
 * "Later" means a later timestamp, or the same timestamp on a later row.
 */
export function checkRevocation(calls, ctx) {
  const findings = [];
  const rule = ctx.extras && ctx.extras.revocation;
  if (!rule) return findings;
  const zone = ctx.exportTimezone || 'UTC';
  const biz = makeBusinessDays(ctx.isFederalHoliday);

  // Earliest opt-out per phone, in one pass.
  const firstRequest = new Map();
  for (const c of calls) {
    if (c.outcome !== 'dnc_request') continue;
    const cur = firstRequest.get(c.phone);
    if (!cur || byTimeThenRow(c, cur) < 0) firstRequest.set(c.phone, c);
  }
  if (firstRequest.size === 0) return findings;

  const reqInfo = new Map();
  for (const call of calls) {
    if (!isOutbound(call)) continue;
    const req = firstRequest.get(call.phone);
    if (!req || req === call || byTimeThenRow(call, req) <= 0) continue;
    let info = reqInfo.get(call.phone);
    if (!info) {
      const day = localDay(req.tsMs, zone, ctx);
      info = { day, deadline: biz.deadline(day, rule.business_days) };
      reqInfo.set(call.phone, info);
    }
    const callDay = localDay(call.tsMs, zone, ctx);
    const over = callDay > info.deadline;
    const n = biz.elapsed(info.day, callDay);
    const how = req.direction === 'in' ? 'an inbound call' : 'a call';
    const asked = `asked not to be called on ${formatDay(info.day)} (row ${req.row}, ${how} marked "${req.dispoRaw || 'do not call'}")`;
    const message = over
      ? `Called ${plural(n, 'business day')} after this number ${asked}; ` +
        `an opt-out must be honored within ${plural(rule.business_days, 'business day')} (${rule.citation}).`
      : `Called ${n === 0 ? 'the same day' : plural(n, 'business day') + ' after'} this number ${asked}. ` +
        `That is inside the ${plural(rule.business_days, 'business day')} allowed to honor an opt-out ` +
        `(${rule.citation}), which ends ${formatDay(info.deadline)}, but the calls should stop.`;
    findings.push(baseFinding(call, 'revocation', over ? 'likely' : 'notice', placeOf(call, ctx), rule, message));
  }
  return findings;
}

// ---------------------------------------------------------------- drop rate

/**
 * Abandoned-call rate per campaign (extras.abandonment).
 *
 * Outbound calls are grouped by campaign (no campaign = one group, "(no campaign)").
 * Each campaign is cut into consecutive `period_days` blocks starting at its first call.
 * In a block, rate = dropped / (dropped + answered live), where answered live is outcome
 * `human` and dropped is outcome `drop`. A block whose rate is over `limit` is reported.
 *
 * Tier: likely, unless
 *   - the file does not cover the whole block. The file is taken to cover a block when
 *     its last call (any campaign) is no more than one day before the block's end, so a
 *     log that runs from the morning of day 1 to the evening of day 30 counts as a full
 *     30-day period; or
 *   - the block has fewer than 100 live + dropped calls, too few for the rate to mean much.
 * Either gives tier possible.
 */
export const DROP_MIN_SAMPLE = 100; // spec: "Fewer than 100 live+dropped calls in a block: tier possible"
export const NO_CAMPAIGN = '(no campaign)';

export function checkDropRate(calls, ctx) {
  const findings = [];
  const rule = ctx.extras && ctx.extras.abandonment;
  if (!rule) return findings;
  const periodMs = rule.period_days * DAY_MS;
  const zone = ctx.exportTimezone || 'UTC';

  const campaigns = new Map();
  let fileToMs = -Infinity;
  for (const c of calls) {
    if (c.tsMs > fileToMs) fileToMs = c.tsMs;
    if (!isOutbound(c)) continue;
    const key = c.campaign == null || c.campaign === '' ? NO_CAMPAIGN : String(c.campaign);
    let g = campaigns.get(key);
    if (!g) campaigns.set(key, (g = { firstMs: c.tsMs, calls: [] }));
    if (c.tsMs < g.firstMs) g.firstMs = c.tsMs;
    if (c.outcome === 'human' || c.outcome === 'drop') g.calls.push(c);
  }
  if (ctx.fileToMs != null) fileToMs = ctx.fileToMs;

  for (const [campaign, g] of campaigns) {
    const blocks = new Map();
    for (const c of g.calls) {
      const idx = Math.floor((c.tsMs - g.firstMs) / periodMs);
      let b = blocks.get(idx);
      if (!b) blocks.set(idx, (b = { live: 0, dropped: 0 }));
      if (c.outcome === 'drop') b.dropped += 1;
      else b.live += 1;
    }
    for (const idx of [...blocks.keys()].sort((a, b) => a - b)) {
      const b = blocks.get(idx);
      const total = b.live + b.dropped;
      if (total === 0) continue;
      const rate = b.dropped / total;
      if (!(rate > rule.limit)) continue;
      const periodStartMs = g.firstMs + idx * periodMs;
      const periodEndMs = periodStartMs + periodMs;
      const partial = fileToMs < periodEndMs - DAY_MS;
      const small = total < DROP_MIN_SAMPLE;
      const tier = partial || small ? 'possible' : 'likely';
      const from = formatDay(localDay(periodStartMs, zone, ctx));
      const to = formatDay(localDay(periodEndMs - 1, zone, ctx));
      const label = campaign === NO_CAMPAIGN ? 'Calls with no campaign' : `Campaign "${campaign}"`;
      let message =
        `${label}: ${b.dropped} of ${plural(total, 'call')} answered by a person were dropped ` +
        `(${percent(rate)}) in the ${rule.period_days}-day period ${from} to ${to}; ` +
        `the limit is ${percent(rule.limit)} (${rule.citation}).`;
      if (partial) {
        message += ` The file ends before this ${rule.period_days}-day period does, so the full-period rate may differ.`;
      }
      if (small) {
        message += ` Only ${plural(total, 'answered call')} in the period, so the rate rests on a small sample.`;
      }
      findings.push({
        category: 'drop_rate',
        tier,
        campaign,
        periodStartMs,
        periodEndMs,
        answeredLive: b.live,
        dropped: b.dropped,
        rate,
        limit: rule.limit,
        citation: rule.citation || '',
        sourceUrl: rule.source_url || '',
        message,
      });
    }
  }
  return findings;
}
