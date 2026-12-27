// Time zone math on Intl, built for speed: 200,000 calls must not mean 200,000 Intl calls.
//
// Intl.DateTimeFormat is only used to learn a zone's UTC offsets. For each zone the time line
// is cut into blocks of 400 days; the first time a block is touched, its offset changes
// (DST transitions) are located once and kept. After that an offset lookup is two Map reads
// and a short scan, and the calendar fields come from integer arithmetic.
//
// No law in this file.

const DAY_MS = 86400000;
const BLOCK_MS = 400 * DAY_MS;      // a whole number of seconds, a little over a year
const SAMPLE_MS = 7 * DAY_MS;       // offset sampled weekly inside a block, then bisected

const zoneCache = new Map();        // zone name -> ZoneInfo | null (null = invalid)

function makeZone(zone) {
  if (typeof zone !== 'string' || zone === '') return null;
  let fmt;
  try {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: zone, hourCycle: 'h23', era: 'short',
      year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric', second: 'numeric',
    });
  } catch {
    return null;
  }
  return { zone, fmt, blocks: new Map(), lastKey: NaN, lastBlock: null };
}

function getZone(zone) {
  let z = zoneCache.get(zone);
  if (z === undefined) {
    z = makeZone(zone);
    zoneCache.set(zone, z);
  }
  if (z === null) throw new RangeError(`unknown time zone: ${String(zone)}`);
  return z;
}

/** Days since 1970-01-01 for a proleptic Gregorian date (month 1-12). */
export function daysFromCivil(y, m, d) {
  y -= m <= 2 ? 1 : 0;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

// The slow path: ask Intl what the wall clock reads at tsMs and take the difference.
function rawOffset(z, tsMs) {
  const sec = Math.floor(tsMs / 1000) * 1000;
  let y = 0, m = 1, d = 1, hh = 0, mm = 0, ss = 0, bc = false;
  for (const p of z.fmt.formatToParts(sec)) {
    switch (p.type) {
      case 'year': y = +p.value; break;
      case 'month': m = +p.value; break;
      case 'day': d = +p.value; break;
      case 'hour': hh = +p.value % 24; break;
      case 'minute': mm = +p.value; break;
      case 'second': ss = +p.value; break;
      case 'era': bc = p.value.startsWith('B'); break;
      default: break;
    }
  }
  if (bc) y = 1 - y;
  return daysFromCivil(y, m, d) * DAY_MS + hh * 3600000 + mm * 60000 + ss * 1000 - sec;
}

// A block is { starts: [t0, t1, ...], offsets: [o0, o1, ...] }: offsets[i] holds from starts[i]
// (inclusive) to starts[i + 1].
function buildBlock(z, key) {
  const t0 = key * BLOCK_MS;
  const end = t0 + BLOCK_MS - 1000;     // last whole second of the block
  const starts = [t0];
  const offsets = [rawOffset(z, t0)];
  let prevT = t0;
  let prevO = offsets[0];
  while (prevT < end) {
    const tt = Math.min(prevT + SAMPLE_MS, end);
    if (rawOffset(z, tt) === prevO) {
      prevT = tt;
      continue;
    }
    // Bisect to the first whole second whose offset is no longer prevO.
    let lo = prevT, hi = tt;
    while (hi - lo > 1000) {
      const mid = lo + Math.floor((hi - lo) / 2000) * 1000;
      if (rawOffset(z, mid) === prevO) lo = mid;
      else hi = mid;
    }
    prevT = hi;
    prevO = rawOffset(z, hi);
    starts.push(hi);
    offsets.push(prevO);
  }
  return { starts, offsets };
}

function offsetIn(z, tsMs) {
  const key = Math.floor(tsMs / BLOCK_MS);
  let b;
  if (key === z.lastKey) b = z.lastBlock;
  else {
    b = z.blocks.get(key);
    if (b === undefined) {
      b = buildBlock(z, key);
      z.blocks.set(key, b);
    }
    z.lastKey = key;
    z.lastBlock = b;
  }
  const s = b.starts;
  let i = s.length - 1;
  while (i > 0 && tsMs < s[i]) i--;
  return b.offsets[i];
}

let lastZoneName = null;
let lastZone = null;
function zoneOf(zone) {
  if (zone === lastZoneName) return lastZone;
  const z = getZone(zone);
  lastZoneName = zone;
  lastZone = z;
  return z;
}

/** True when the runtime knows this IANA zone name. */
export function isValidZone(zone) {
  let z = zoneCache.get(zone);
  if (z === undefined) {
    z = makeZone(zone);
    zoneCache.set(zone, z);
  }
  return z !== null;
}

/** UTC offset of `zone` at the instant tsMs, in milliseconds (east of UTC is positive). */
export function offsetMs(tsMs, zone) {
  return offsetIn(zoneOf(zone), tsMs);
}

/**
 * The wall clock in `zone` at the instant tsMs.
 * weekday: 0 = Monday ... 6 = Sunday (as Python's date.weekday()).
 * msOfDay: milliseconds since local midnight (not in the spec; handy and free).
 */
export function localParts(tsMs, zone) {
  const local = tsMs + offsetIn(zoneOf(zone), tsMs);
  const days = Math.floor(local / DAY_MS);
  const msOfDay = local - days * DAY_MS;
  // civil from days (Howard Hinnant's algorithm)
  const zd = days + 719468;
  const era = Math.floor(zd / 146097);
  const doe = zd - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp < 10 ? mp + 3 : mp - 9;
  const y = yoe + era * 400 + (m <= 2 ? 1 : 0);
  const secs = Math.floor(msOfDay / 1000);
  return {
    y, m, d,
    hh: Math.floor(secs / 3600),
    mm: Math.floor(secs / 60) % 60,
    ss: secs % 60,
    weekday: (((days + 3) % 7) + 7) % 7,
    msOfDay,
  };
}

/**
 * The instant at which the wall clock in `zone` reads y-m-d hh:mm:ss.
 * A time that does not exist (spring forward) resolves to the later instant, i.e. the clock is
 * read as if it had not yet moved (02:30 becomes 03:30 daylight time): warning 'gap'.
 * A time that happens twice (fall back) resolves to the first instant: warning 'ambiguous'.
 * `ss` may carry a fraction (milliseconds).
 */
export function zonedToUtc(y, m, d, hh, mm, ss, zone) {
  const z = zoneOf(zone);
  const wall = daysFromCivil(y, m, d) * DAY_MS + hh * 3600000 + mm * 60000 + Math.round((ss || 0) * 1000);
  const oA = offsetIn(z, wall - DAY_MS);   // offset in force shortly before
  const oB = offsetIn(z, wall + DAY_MS);   // offset in force shortly after
  const tA = wall - oA;
  if (oA === oB) return { tsMs: tA, warning: null };
  const tB = wall - oB;
  const okA = offsetIn(z, tA) === oA;
  const okB = offsetIn(z, tB) === oB;
  if (okA && okB) return { tsMs: Math.min(tA, tB), warning: 'ambiguous' };
  if (okA) return { tsMs: tA, warning: null };
  if (okB) return { tsMs: tB, warning: null };
  return { tsMs: Math.max(tA, tB), warning: 'gap' };
}
