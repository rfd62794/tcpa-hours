// CSV reading, column guessing, row normalising and do-not-call list reading for the
// call-log auditor. Plain ES module, no dependencies; runs unchanged in Node 22 and browsers.
// Contract: docs/AUDITOR_SPEC.md (Input, Canonical call, Engine API parse.js).
//
// Nothing here is law. This file only turns an export into canonical calls.

import { zonedToUtc, isValidZone } from './tz.js';

export const OUTCOMES = ['human', 'machine', 'no_answer', 'busy', 'drop', 'dnc_request', 'other'];
export const BLANK_DISPOSITION = '(blank)';

// ---------------------------------------------------------------------------------------------
// parseCsv
// ---------------------------------------------------------------------------------------------

const DELIMITERS = [',', '\t', ';', '|'];

/** Split the start of the text into up to `max` records, honouring quotes. Used for sniffing. */
function firstRecords(text, max) {
  const out = [];
  let start = 0;
  let inQuotes = false;
  const n = Math.min(text.length, 200000);
  for (let i = 0; i < n && out.length < max; i++) {
    const c = text.charCodeAt(i);
    if (c === 34) inQuotes = !inQuotes;
    else if (!inQuotes && (c === 10 || c === 13)) {
      if (i > start) out.push(text.slice(start, i));
      if (c === 13 && text.charCodeAt(i + 1) === 10) i++;
      start = i + 1;
    }
  }
  if (out.length < max && start < n) out.push(text.slice(start, n));
  return out;
}

function countOutsideQuotes(line, delim) {
  let count = 0;
  let inQuotes = false;
  const d = delim.charCodeAt(0);
  for (let i = 0; i < line.length; i++) {
    const c = line.charCodeAt(i);
    if (c === 34) inQuotes = !inQuotes;
    else if (c === d && !inQuotes) count++;
  }
  return count;
}

/** Pick the delimiter whose count on the first line repeats on the most following lines. */
export function sniffDelimiter(text) {
  const lines = firstRecords(text, 12).filter((l) => l.trim() !== '');
  if (!lines.length) return ',';
  let best = ',';
  let bestScore = 0;
  for (const delim of DELIMITERS) {
    const head = countOutsideQuotes(lines[0], delim);
    if (head === 0) continue;
    let same = 1;
    for (let i = 1; i < lines.length; i++) {
      const c = countOutsideQuotes(lines[i], delim);
      // VICIdial's pipe layout ends data rows (not the header) with a trailing delimiter.
      if (c === head || c === head + 1) same++;
    }
    const score = (same / lines.length) * 1000 + Math.min(head, 500);
    if (score > bestScore) {
      bestScore = score;
      best = delim;
    }
  }
  return best;
}

function splitRecords(text, delim) {
  const records = [];
  const len = text.length;
  if (text.indexOf('"') === -1) {
    // Fast path: no quoting anywhere.
    let pos = 0;
    while (pos <= len) {
      let nl = text.indexOf('\n', pos);
      let end = nl === -1 ? len : nl;
      let line = text.slice(pos, end);
      if (line.indexOf('\r') !== -1) {
        // lone CR line endings (old Mac) or CRLF
        if (line.charCodeAt(line.length - 1) === 13) line = line.slice(0, -1);
        if (line.indexOf('\r') !== -1) {
          for (const part of line.split('\r')) records.push(part.split(delim));
          if (nl === -1) break;
          pos = nl + 1;
          continue;
        }
      }
      records.push(line.split(delim));
      if (nl === -1) break;
      pos = nl + 1;
    }
    return records;
  }

  const d = delim.charCodeAt(0);
  let row = [];
  let i = 0;
  while (i <= len) {
    // start of a field
    let field;
    if (text.charCodeAt(i) === 34) {
      // quoted field
      let buf = '';
      let j = i + 1;
      for (;;) {
        const q = text.indexOf('"', j);
        if (q === -1) {
          buf += text.slice(j);
          j = len;
          break;
        }
        buf += text.slice(j, q);
        if (text.charCodeAt(q + 1) === 34) {
          buf += '"';
          j = q + 2;
        } else {
          j = q + 1;
          break;
        }
      }
      // anything between the closing quote and the next delimiter is kept literally
      let k = j;
      while (k < len) {
        const c = text.charCodeAt(k);
        if (c === d || c === 10 || c === 13) break;
        k++;
      }
      field = k > j ? buf + text.slice(j, k) : buf;
      i = k;
    } else {
      let k = i;
      while (k < len) {
        const c = text.charCodeAt(k);
        if (c === d || c === 10 || c === 13) break;
        k++;
      }
      field = text.slice(i, k);
      i = k;
    }
    row.push(field);
    if (i >= len) {
      records.push(row);
      break;
    }
    const c = text.charCodeAt(i);
    if (c === d) {
      i++;
      if (i === len) {
        row.push('');
        records.push(row);
        break;
      }
    } else {
      if (c === 13 && text.charCodeAt(i + 1) === 10) i++;
      i++;
      records.push(row);
      row = [];
      if (i === len) break;
    }
  }
  return records;
}

function isBlankRecord(rec) {
  for (let i = 0; i < rec.length; i++) if (rec[i] !== '' && rec[i].trim() !== '') return false;
  return true;
}

/**
 * Read delimited text.
 * Returns { headers, rows, delimiter, hasHeader, rowNumbers }.
 *  - rows are padded to the header width; a longer row keeps its extra cells.
 *  - fully blank lines are dropped. `rowNumbers` is null when none were dropped inside the data;
 *    otherwise rowNumbers[i] is the 1-based data row number of rows[i] counting the blank lines,
 *    so a finding's row still matches what a spreadsheet shows.
 *  - hasHeader is false when the first line is plainly data (a phone number or a timestamp in it);
 *    headers are then 'col1', 'col2', ... and the first line is kept as the first row.
 */
export function parseCsv(text) {
  if (typeof text !== 'string') throw new TypeError('parseCsv: text must be a string');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const delimiter = sniffDelimiter(text);
  const records = splitRecords(text, delimiter);

  // drop trailing and leading blank records
  while (records.length && isBlankRecord(records[records.length - 1])) records.pop();
  let lead = 0;
  while (lead < records.length && isBlankRecord(records[lead])) lead++;
  if (lead) records.splice(0, lead);
  if (!records.length) return { headers: [], rows: [], delimiter, hasHeader: false, rowNumbers: null };

  let headers;
  let hasHeader = !looksLikeDataRow(records[0]);
  let dataStart;
  if (hasHeader) {
    headers = records[0].map((h) => h.trim());
    // a trailing delimiter on the header line makes an empty last header
    while (headers.length > 1 && headers[headers.length - 1] === '') headers.pop();
    dataStart = 1;
  } else {
    let width = 0;
    for (let i = 0; i < Math.min(records.length, 50); i++) width = Math.max(width, records[i].length);
    headers = Array.from({ length: width }, (_, i) => `col${i + 1}`);
    dataStart = 0;
  }
  const width = headers.length;
  const rows = [];
  let rowNumbers = null;
  for (let i = dataStart; i < records.length; i++) {
    const rec = records[i];
    const fileRow = i - dataStart + 1;
    if (rec.length === 1 ? rec[0] === '' || rec[0].trim() === '' : isBlankRecord(rec)) {
      if (!rowNumbers) {
        rowNumbers = [];
        for (let k = 0; k < rows.length; k++) rowNumbers.push(k + 1);
      }
      continue;
    }
    while (rec.length < width) rec.push('');
    rows.push(rec);
    if (rowNumbers) rowNumbers.push(fileRow);
  }
  return { headers, rows, delimiter, hasHeader, rowNumbers };
}

function looksLikeDataRow(rec) {
  for (const cell of rec) {
    const v = cell.trim();
    if (!v) continue;
    if (/[a-z]{3,}/i.test(v) && !/\d/.test(v)) continue; // plain words: header-ish
    if (normalizePhone(v).phone) return true;
    if (/\d/.test(v) && parseTimestampParts(v, false).ok) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------------------------
// Timestamps
// ---------------------------------------------------------------------------------------------

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function validDate(y, m, d) {
  if (!(m >= 1 && m <= 12) || d < 1 || y < 1970 || y > 2100) return false;
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  return d <= (m === 2 && leap ? 29 : DAYS_IN_MONTH[m - 1]);
}

function expandYear(y, digits) {
  if (digits > 2) return y;
  return y < 70 ? 2000 + y : 1900 + y;
}

const RE_ISO = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T\s]+(.+))?$/;
const RE_NUMERIC_DATE = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4}|\d{2})(?:,?[T\s]+(.+))?$/;
const RE_TIME = /^(\d{1,2}):(\d{2})(?::(\d{2})(?:[.,]\d+)?)?\s*(?:([AaPp])\.?\s*[Mm]?\.?)?\s*(Z|z|UTC|GMT|[+-]\d{2}(?::?\d{2})?)?$/;
const RE_TIME_COMPACT = /^(\d{1,2})\s*([AaPp])\.?\s*[Mm]\.?$/; // "9 PM"
const RE_DMY_NAME = /^(?:[A-Za-z]{3,9},?\s+)?(\d{1,2})[\s-]+([A-Za-z]{3,9})\.?,?[\s-]+(\d{4}|\d{2})(?:,?\s+(.+))?$/; // Tue, 03 Mar 2026 14:05:22
const RE_MDY_NAME = /^(?:[A-Za-z]{3,9},?\s+)?([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})(?:,?\s+(?:at\s+)?(.+))?$/; // Mar 3, 2026 2:05 PM
const RE_DIGITS = /^\d+$/;
// Epoch values are accepted for 2000-2040 only; a wider window would swallow more 10-digit phones.
const EPOCH_MAX_MS = 2208988800000;
const RE_EXCEL = /^\d{5}(?:\.\d+)?$/;

/** Parse a time of day. Returns { ok, hh, mm, ss, offsetMin (number|null) } or { ok:false, reason }. */
export function parseTimeOfDay(s) {
  s = String(s).trim();
  let m = RE_TIME.exec(s);
  let hh;
  let mm = 0;
  let ss = 0;
  let mer = null;
  let off = null;
  if (m) {
    hh = +m[1];
    mm = +m[2];
    ss = m[3] ? +m[3] : 0;
    mer = m[4] ? m[4].toLowerCase() : null;
    off = m[5] || null;
  } else {
    m = RE_TIME_COMPACT.exec(s);
    if (!m) return { ok: false, reason: 'time not recognised' };
    hh = +m[1];
    mer = m[2].toLowerCase();
  }
  if (mer && hh >= 1 && hh <= 12) {
    if (mer === 'p' && hh !== 12) hh += 12;
    else if (mer === 'a' && hh === 12) hh = 0;
  } else if (mer && hh === 0) {
    return { ok: false, reason: 'time not valid' };
  }
  if (hh > 23 || mm > 59 || ss > 59) return { ok: false, reason: 'time not valid' };
  let offsetMin = null;
  if (off) {
    if (/^(z|utc|gmt)$/i.test(off)) offsetMin = 0;
    else {
      const sign = off[0] === '-' ? -1 : 1;
      const digits = off.slice(1).replace(':', '');
      const oh = +digits.slice(0, 2);
      const om = digits.length > 2 ? +digits.slice(2, 4) : 0;
      if (oh > 14 || om > 59) return { ok: false, reason: 'UTC offset not valid' };
      offsetMin = sign * (oh * 60 + om);
    }
  }
  return { ok: true, hh, mm, ss, offsetMin };
}

/**
 * Parse a timestamp cell into wall-clock parts (no time zone math).
 * dayFirst: read 03/04/2026 as 3 April rather than March 4.
 * Returns one of
 *   { ok:true, y, m, d, hh, mm, ss, offsetMin|null, hasTime }
 *   { ok:true, epochMs }
 *   { ok:false, reason }
 */
export function parseTimestampParts(raw, dayFirst = false) {
  let s = String(raw).trim();
  if (!s) return { ok: false, reason: 'no timestamp' };
  if (s.charCodeAt(0) === 39) s = s.slice(1); // spreadsheet text marker '
  let y;
  let mo;
  let d;
  let rest;
  let m = RE_ISO.exec(s);
  if (m) {
    y = +m[1];
    mo = +m[2];
    d = +m[3];
    rest = m[4];
  } else if ((m = RE_NUMERIC_DATE.exec(s))) {
    const a = +m[1];
    const b = +m[2];
    y = expandYear(+m[3], m[3].length);
    if (dayFirst) {
      d = a;
      mo = b;
    } else {
      mo = a;
      d = b;
    }
    rest = m[4];
  } else if (RE_DIGITS.test(s)) {
    const n = s.length;
    if ((n === 12 || n === 14) && (s.startsWith('19') || s.startsWith('20'))) {
      // YYYYMMDDHHMM[SS]: VICIdial's ALTERNATE_1 export strips the punctuation and the seconds.
      y = +s.slice(0, 4);
      mo = +s.slice(4, 6);
      d = +s.slice(6, 8);
      const hh = +s.slice(8, 10);
      const mm = +s.slice(10, 12);
      const ss = n === 14 ? +s.slice(12, 14) : 0;
      if (!validDate(y, mo, d) || hh > 23 || mm > 59 || ss > 59) return { ok: false, reason: 'timestamp not valid' };
      return { ok: true, y, m: mo, d, hh, mm, ss, offsetMin: null, hasTime: true };
    }
    if (n === 9 || n === 10) {
      const ms = +s * 1000;
      if (ms >= 946684800000 && ms < EPOCH_MAX_MS) return { ok: true, epochMs: ms };
      return { ok: false, reason: 'epoch time outside 2000-2040' };
    }
    if (n === 13) {
      const ms = +s;
      if (ms >= 946684800000 && ms < EPOCH_MAX_MS) return { ok: true, epochMs: ms };
      return { ok: false, reason: 'epoch time outside 2000-2040' };
    }
    if (n === 5) return { ok: false, reason: 'looks like an Excel serial date; export the column as text' };
    if (n === 8 && (s.startsWith('19') || s.startsWith('20'))) {
      y = +s.slice(0, 4);
      mo = +s.slice(4, 6);
      d = +s.slice(6, 8);
      rest = undefined;
    } else return { ok: false, reason: 'timestamp not recognised' };
  } else if (RE_EXCEL.test(s)) {
    return { ok: false, reason: 'looks like an Excel serial date; export the column as text' };
  } else if ((m = RE_DMY_NAME.exec(s)) && MONTHS[m[2].slice(0, 3).toLowerCase()]) {
    d = +m[1];
    mo = MONTHS[m[2].slice(0, 3).toLowerCase()];
    y = expandYear(+m[3], m[3].length);
    rest = m[4];
  } else if ((m = RE_MDY_NAME.exec(s)) && MONTHS[m[1].slice(0, 3).toLowerCase()]) {
    mo = MONTHS[m[1].slice(0, 3).toLowerCase()];
    d = +m[2];
    y = +m[3];
    rest = m[4];
  } else {
    return { ok: false, reason: 'timestamp not recognised' };
  }
  if (!validDate(y, mo, d)) return { ok: false, reason: 'date not valid' };
  if (rest === undefined || rest === '') return { ok: true, y, m: mo, d, hh: 0, mm: 0, ss: 0, offsetMin: null, hasTime: false };
  const t = parseTimeOfDay(rest);
  if (!t.ok) return { ok: false, reason: t.reason };
  return { ok: true, y, m: mo, d, hh: t.hh, mm: t.mm, ss: t.ss, offsetMin: t.offsetMin, hasTime: true };
}

/** True when a numeric date cell proves the file is day-first (first part > 12). */
function provesDayFirst(s) {
  const m = RE_NUMERIC_DATE.exec(s.trim());
  return !!m && +m[1] > 12 && +m[2] <= 12;
}

/**
 * Parse one timestamp to UTC ms. Returns { tsMs, warning } or { tsMs:null, reason }.
 * A value with Z or a numeric offset ignores exportTimezone.
 */
export function parseTimestamp(raw, { exportTimezone, dayFirst = false, timeRaw = null } = {}) {
  let p = parseTimestampParts(raw, dayFirst);
  if (!p.ok) return { tsMs: null, reason: p.reason };
  if (p.epochMs !== undefined) return { tsMs: p.epochMs, warning: null };
  if (timeRaw !== null && timeRaw !== undefined && String(timeRaw).trim() !== '' && !p.hasTime) {
    const t = parseTimeOfDay(timeRaw);
    if (!t.ok) {
      // some exports repeat the whole timestamp in the time column
      const full = parseTimestampParts(timeRaw, dayFirst);
      if (full.ok && full.hasTime) p = { ...p, hh: full.hh, mm: full.mm, ss: full.ss, offsetMin: full.offsetMin, hasTime: true };
      else return { tsMs: null, reason: t.reason };
    } else p = { ...p, hh: t.hh, mm: t.mm, ss: t.ss, offsetMin: t.offsetMin, hasTime: true };
  }
  if (!p.hasTime) return { tsMs: null, reason: 'date has no time of day' };
  if (p.offsetMin !== null) {
    return { tsMs: Date.UTC(p.y, p.m - 1, p.d, p.hh, p.mm, p.ss) - p.offsetMin * 60000, warning: null };
  }
  if (!exportTimezone) return { tsMs: null, reason: 'no export time zone given' };
  const r = zonedToUtc(p.y, p.m, p.d, p.hh, p.mm, p.ss, exportTimezone);
  if (r == null || !Number.isFinite(r.tsMs)) return { tsMs: null, reason: 'time could not be converted' };
  return { tsMs: r.tsMs, warning: r.warning || null };
}

// ---------------------------------------------------------------------------------------------
// Phones, states, ZIPs, durations
// ---------------------------------------------------------------------------------------------

const RE_EXTENSION = /\s*(?:;ext=|ext\.?|extension|x|#)\s*\d+\s*$/i;

/** Returns { phone } (10 digits) or { phone:null, reason }. */
export function normalizePhone(raw) {
  if (raw === null || raw === undefined) return { phone: null, reason: 'no phone number' };
  let s = String(raw).trim();
  if (!s) return { phone: null, reason: 'no phone number' };
  if (/^\d(?:\.\d+)?e\+?\d+$/i.test(s)) {
    return { phone: null, reason: 'phone number is in scientific notation (spreadsheet damage)' };
  }
  s = s.replace(/^(?:tel:|sip:)/i, '').replace(/@.*$/, '');
  s = s.replace(RE_EXTENSION, '');
  s = s.replace(/^(\d{10,11})\.0+$/, '$1'); // 3055550123.0
  if (/[a-z]/i.test(s)) return { phone: null, reason: 'phone number not recognised' };
  let digits = '';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 48 && c <= 57) digits += s[i];
  }
  if (!digits) return { phone: null, reason: 'no phone number' };
  const plus = s[0] === '+';
  if (plus && digits[0] !== '1') return { phone: null, reason: 'not a US/Canada (NANP) number' };
  if (digits.length === 11 && digits[0] === '1') digits = digits.slice(1);
  else if (digits.length === 13 && digits.startsWith('001')) digits = digits.slice(3);
  else if (digits.length === 14 && digits.startsWith('0111')) digits = digits.slice(4);
  if (digits.length !== 10) {
    return { phone: null, reason: digits.length > 10 ? 'not a US/Canada (NANP) number' : 'phone number is not 10 digits' };
  }
  const a = digits.charCodeAt(0);
  const e = digits.charCodeAt(3);
  if (a < 50 || e < 50) return { phone: null, reason: 'not a valid NANP number (area code or exchange starts with 0 or 1)' };
  return { phone: digits };
}

const STATE_NAMES = {
  ALABAMA: 'AL', ALASKA: 'AK', ARIZONA: 'AZ', ARKANSAS: 'AR', CALIFORNIA: 'CA', COLORADO: 'CO', CONNECTICUT: 'CT',
  DELAWARE: 'DE', 'DISTRICT OF COLUMBIA': 'DC', FLORIDA: 'FL', GEORGIA: 'GA', HAWAII: 'HI', IDAHO: 'ID', ILLINOIS: 'IL',
  INDIANA: 'IN', IOWA: 'IA', KANSAS: 'KS', KENTUCKY: 'KY', LOUISIANA: 'LA', MAINE: 'ME', MARYLAND: 'MD',
  MASSACHUSETTS: 'MA', MICHIGAN: 'MI', MINNESOTA: 'MN', MISSISSIPPI: 'MS', MISSOURI: 'MO', MONTANA: 'MT', NEBRASKA: 'NE',
  NEVADA: 'NV', 'NEW HAMPSHIRE': 'NH', 'NEW JERSEY': 'NJ', 'NEW MEXICO': 'NM', 'NEW YORK': 'NY', 'NORTH CAROLINA': 'NC',
  'NORTH DAKOTA': 'ND', OHIO: 'OH', OKLAHOMA: 'OK', OREGON: 'OR', PENNSYLVANIA: 'PA', 'RHODE ISLAND': 'RI',
  'SOUTH CAROLINA': 'SC', 'SOUTH DAKOTA': 'SD', TENNESSEE: 'TN', TEXAS: 'TX', UTAH: 'UT', VERMONT: 'VT', VIRGINIA: 'VA',
  WASHINGTON: 'WA', 'WEST VIRGINIA': 'WV', WISCONSIN: 'WI', WYOMING: 'WY', 'PUERTO RICO': 'PR', GUAM: 'GU',
  'VIRGIN ISLANDS': 'VI', 'AMERICAN SAMOA': 'AS', 'NORTHERN MARIANA ISLANDS': 'MP',
};
const STATE_CODES = new Set(Object.values(STATE_NAMES));

/** Upper-cased 2-letter US state / territory code, or null. */
export function normalizeState(raw) {
  if (!raw) return null;
  const s = String(raw).trim().toUpperCase();
  if (s.length === 2) return STATE_CODES.has(s) ? s : null;
  if (!s) return null;
  return STATE_NAMES[s.replace(/\./g, '').replace(/\s+/g, ' ')] || null;
}

/** 5-digit ZIP or null. ZIP+4 is cut; a 3-4 digit number gets its leading zeros back. */
export function normalizeZip(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  let m = /^(\d{5})(?:[-\s]?\d{4})?$/.exec(s);
  if (m) return m[1] === '00000' ? null : m[1];
  m = /^(\d{3,4})(?:\.0+)?$/.exec(s);
  if (m) return m[1].padStart(5, '0');
  m = /^(\d{5})\.0+$/.exec(s);
  return m ? m[1] : null;
}

/** Seconds from "93", "93.5", "1:33", "0:01:33", "93s", "1m 33s". null when unreadable. */
export function parseDuration(raw) {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (!s) return null;
  if (/^\d+(?:\.\d+)?$/.test(s)) return +s;
  let m = /^(\d+):(\d{1,2})(?::(\d{1,2}))?(?:\.\d+)?$/.exec(s);
  if (m) return m[3] !== undefined ? +m[1] * 3600 + +m[2] * 60 + +m[3] : +m[1] * 60 + +m[2];
  m = /^(?:(\d+)\s*h(?:ours?|rs?)?)?\s*(?:(\d+)\s*m(?:in(?:utes?|s)?)?)?\s*(?:(\d+(?:\.\d+)?)\s*s(?:ec(?:onds?|s)?)?)?$/i.exec(s);
  if (m && (m[1] || m[2] || m[3])) return (+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0);
  return null;
}

// ---------------------------------------------------------------------------------------------
// Direction, dial mode
// ---------------------------------------------------------------------------------------------

/** 'in' | 'out'. Unknown or blank counts as 'out' (spec). */
export function normalizeDirection(raw) {
  if (!raw) return 'out';
  const s = String(raw).trim().toLowerCase();
  if (!s) return 'out';
  if (s === 'in' || s === 'i' || s === 'ib' || s === 'inb' || s === 'closer') return 'in';
  if (/\b(inbound|incoming|received|callback from customer)\b/.test(s)) return 'in';
  if (/^in[\s_-]/.test(s)) return 'in';
  return 'out';
}

/** True when the value says something about direction at all (used by the guesser). */
function isDirectionWord(raw) {
  const s = String(raw).trim().toLowerCase();
  return /^(in|out|i|o|ib|ob|inb|outb|closer)$/.test(s) ||
    /\b(inbound|outbound|incoming|outgoing|manual|predictive|preview|progressive|power|autodial|auto[\s_-]?dial|received|placed)\b/.test(s);
}

/**
 * 'auto' | 'manual' | null. Only words that name a dialing method decide; plain
 * "Outbound" / "Inbound" say nothing about how the call was placed and give null.
 * Preview dialing (an agent sees the record and clicks to place each call) maps to 'manual'.
 */
export function normalizeDialMode(raw) {
  if (!raw) return null;
  const s = String(raw).trim().toLowerCase().replace(/[_-]+/g, ' ');
  if (!s) return null;
  if (/\b(manual|manually|preview|click to (call|dial)|click2call|hand dial(ed)?|agent dial(ed)?|man)\b/.test(s)) return 'manual';
  if (/\b(predictive|progressive|power|auto ?dial(er|ed)?|autodial|auto|automatic|ratio|adapt\w*|robo\w*|broadcast|atds|agentless|ivr|dialer)\b/.test(s)) return 'auto';
  return null;
}

// ---------------------------------------------------------------------------------------------
// Dispositions
// ---------------------------------------------------------------------------------------------

function table(outcome, list, into) {
  for (const k of list) into.set(k, outcome);
}

const DISPO_EXACT = new Map();
// VICIdial default system statuses (extras/MySQL_AST_CREATE_tables.sql, vicidial_statuses),
// by code and by status_name, which the export also carries.
table('drop', ['DROP', 'PDROP', 'DROPPED', 'ABANDON', 'ABANDONED', 'AGENT NOT AVAILABLE', 'OUTBOUND PRE-ROUTING DROP',
  'DROPPED CALL', 'CALL DROPPED', 'DIALER ABANDON', 'DIALER DROP', 'ABANDONED CALL', 'NO AGENT AVAILABLE',
  'NO AGENTS AVAILABLE', 'SYSTEM DROP'], DISPO_EXACT);
table('dnc_request', ['DNC', 'DNCL', 'DNCC', 'DO NOT CALL', 'DO NOT CALL HOPPER SYS MATCH', 'DO NOT CALL HOPPER CAMP MATCH',
  'REMOVE', 'OPT OUT', 'OPT-OUT', 'OPTOUT', 'STOP CALLING', 'DNC REQUEST', 'DNC REQUESTED', 'ADD TO DNC', 'REMOVE FROM LIST',
  'TAKE OFF LIST', 'INTERNAL DNC', 'DNC - INTERNAL', 'STOP', 'UNSUBSCRIBE', 'REVOKED CONSENT', 'CONSENT REVOKED'], DISPO_EXACT);
table('machine', ['A', 'AA', 'AM', 'AL', 'GVM', 'PVM', 'SVYVM', 'ANSWERING MACHINE', 'ANSWERING MACHINE AUTO',
  'ANSWERING MACHINE SENTTOMESG', 'ANSWERING MACHINE MSG PLAYED', 'GENERIC VOICEMAIL MESSAGE',
  'PERSONALIZED VOICEMAIL MESSAGE', 'VOICEMAIL', 'VOICE MAIL', 'VM', 'AMD', 'MACHINE', 'LEFT MESSAGE', 'LEFT VOICEMAIL',
  'LM', 'LVM', 'NO MESSAGE LEFT', 'VOICEMAIL DROP', 'VOICEMAIL DUMP', 'VOICEMAIL PROCESSED', 'SENT TO VOICEMAIL',
  'MACHINE DETECTED'], DISPO_EXACT);
table('no_answer', ['NA', 'N', 'NO ANSWER', 'NO ANSWER AUTODIAL', 'RING NO ANSWER', 'RNA', 'NOANSWER', 'NO-ANSWER',
  'NOT ANSWERED', 'UNANSWERED', 'NO PICKUP', 'RING OUT', 'RINGOUT', 'HARDWARE TIMEOUT', 'TIMEOUT', 'RING TIMEOUT'], DISPO_EXACT);
table('busy', ['B', 'AB', 'BUSY', 'BUSY AUTO', 'LINE BUSY', 'USER BUSY', 'BUSY SIGNAL'], DISPO_EXACT);
table('human', ['SALE', 'NI', 'CALLBK', 'CBHOLD', 'DEC', 'NP', 'XFER', 'RQXFER', 'QCFAIL', 'SALE MADE', 'NOT INTERESTED',
  'CALL BACK', 'CALLBACK', 'CALL BACK HOLD', 'DECLINED SALE', 'DECLINED', 'NO PITCH NO PRICE', 'CALL TRANSFERRED',
  'RE-QUEUE', 'TRANSFERRED', 'TRANSFER', 'TRANSFERRED TO 3RD PARTY', 'WRONG NUMBER', 'WN', 'HUNG UP', 'HANG UP', 'HU',
  'CUSTOMER HUNG UP', 'CALLER DISCONNECTED', 'ANSWERED', 'CONNECTED', 'CONTACT', 'CONTACTED', 'LIVE ANSWER', 'HUMAN',
  'APPOINTMENT', 'APPOINTMENT SET', 'APPT', 'INTERESTED', 'QUALIFIED', 'NOT QUALIFIED', 'UNQUALIFIED', 'LANGUAGE BARRIER',
  'SOLD', 'NO SALE', 'COMPLETED', 'COMPLETE', 'LEAD', 'FOLLOW UP', 'SPOKE TO CUSTOMER', 'SPOKE WITH CUSTOMER'], DISPO_EXACT);
// Not dialed, never connected, inbound-queue endings, or the default table says human_answered = N.
table('other', ['NEW', 'QUEUE', 'INCALL', 'DC', 'ADC', 'ADCT', 'AFAX', 'ERI', 'PU', 'PM', 'DAIR', 'ADAIR', 'FAXHU', 'FASHU',
  'LRERR', 'MLINAT', 'LSMERG', 'IVRXFR', 'SVYEXT', 'SVYHU', 'SVYREC', 'SVYCLM', 'XDROP', 'TIMEOT', 'AFTHRS', 'NANQUE',
  'IQNANQ', 'MAXCAL', 'QVMAIL', 'DISCONNECTED NUMBER', 'DISCONNECTED NUMBER AUTO', 'DISCONNECTED', 'FAX', 'FAX MACHINE',
  'FAX MACHINE AUTO', 'DEAD AIR', 'DEAD AIR AUTO', 'AGENT ERROR', 'DIAL ERROR', 'SYSTEM ERROR', 'OPERATOR INTERCEPT',
  'NO DISPOSITION', 'RECYCLE', 'RESOURCE UNAVAILABLE', 'SYSTEM SHUTDOWN', 'INTERNAL CALL', 'STATION SESSION',
  'UNKNOWN CONNECTION', 'CALL PICKED UP', 'PLAYED MESSAGE', 'INVALID NUMBER', 'BAD NUMBER', 'NOT IN SERVICE', 'CONGESTION',
  'FAILED', 'CANCEL', 'CANCELLED', 'CANCELED', 'AGENT NOT AVAILABLE IN', 'QUEUE CALLBACK TIMEOUT',
  'DUPLICATED CALLBACK REQUEST', 'FORWARD PARTICIPANT ABANDONED', 'QUEUE ABANDON VOICEMAIL LEFT'], DISPO_EXACT);

// VICIdial statuses that only an inbound (closer) call can end in. The export has no direction
// column, so these mark a row as inbound when no direction column is mapped.
const INBOUND_ONLY_STATUSES = new Set(['XDROP', 'TIMEOT', 'AFTHRS', 'NANQUE', 'IQNANQ', 'MAXCAL', 'QVMAIL']);

function dispoKey(raw) {
  return String(raw).trim().toUpperCase().replace(/[_\s]+/g, ' ');
}

/**
 * Default outcome for a raw disposition text. Returns an OUTCOMES member, or null when the
 * text is blank or matches nothing (the caller then applies the duration-with-agent rule).
 */
export function mapDisposition(raw) {
  if (raw === null || raw === undefined) return null;
  const key = dispoKey(raw);
  if (!key) return null;
  const exact = DISPO_EXACT.get(key);
  if (exact) return exact;
  const s = key.toLowerCase();
  // order matters: an opt-out beats everything, then the "never reached anyone" families
  if (/\b(do not call|don'?t call|dnc|opt(ed)?[\s-]?out|stop calling|remove( me)?( from)?|take (me )?off|unsubscribe|revok\w*)\b/.test(s)) return 'dnc_request';
  if (/\b(disconnect(ed)? number|not in service|invalid|bad number|fax|sit tone|operator intercept|error|failed|failure|congestion|dead air|no disposition|system|test)\b/.test(s)) return 'other';
  if (/^abandon/.test(s) || /\b(dropped|drop|abandon(ed)?)\b/.test(s)) return 'drop';
  if (/\b(answering machine|voice ?mail|machine|vm|left (a )?message|message left|amd)\b/.test(s)) return 'machine';
  if (/\b(no answer|ring no answer|rna|not answered|unanswered|no pick ?up|ring ?out|no contact|not available)\b/.test(s)) return 'no_answer';
  if (/\bbusy\b/.test(s)) return 'busy';
  if (/\b(sale|sold|not interested|interested|call ?back|appointment|appt|transfer(red)?|xfer|qualified|wrong (number|party|person)|hung up|hang ?up|declined?|answered|connected|contact(ed)?|language|spanish|complete(d)?|quote|follow[\s-]?up|spoke|talked|live|human|lead|enrolled|booked|promise|payment|refused|deceased|already (has|have|a customer)|existing customer)\b/.test(s)) return 'human';
  return null;
}

// ---------------------------------------------------------------------------------------------
// guessMapping
// ---------------------------------------------------------------------------------------------

export const ROLES = ['timestamp', 'date', 'time', 'phone', 'state', 'zip', 'disposition', 'campaign', 'list',
  'direction', 'duration', 'agent', 'leadId', 'dialMode'];

function normHeader(h) {
  return String(h).toLowerCase().replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[^a-z0-9]+/g, ' ').trim();
}

// Ordered best-first. A header matches a role when its normalised text equals one of the names.
const HEADER_NAMES = {
  timestamp: ['call date', 'call datetime', 'call date time', 'timestamp', 'time stamp', 'datetime', 'date time',
    'call start', 'call start time', 'start time', 'start timestamp', 'call time stamp', 'start date time', 'start datetime',
    'call started', 'started at', 'start', 'dial time', 'dialed at', 'call timestamp', 'date and time', 'date/time',
    'created at', 'created', 'call time', 'event time', 'time of call', 'date of call', 'calldate', 'start date',
    'call start date', 'connect time', 'date', 'time'],
  date: ['date', 'call date', 'calldate', 'start date', 'call start date', 'date of call', 'dial date', 'day'],
  time: ['time', 'call time', 'start time', 'call start time', 'time of call', 'dial time', 'local time'],
  // called party for an outbound call
  phone: ['phone number dialed', 'number dialed', 'dialed number', 'called number', 'dnis', 'to', 'to number',
    'customer number', 'customer phone', 'customer phone number', 'destination', 'destination number', 'dst', 'callee',
    'called party', 'called', 'to phone', 'to phone number', 'dialed phone', 'dialed', 'phone number', 'phone', 'number',
    'phonenumber', 'phone num', 'phone no', 'telephone', 'telephone number', 'tel', 'contact number', 'contact phone',
    'lead phone', 'primary phone', 'number1', 'phone1', 'phone 1', 'home phone', 'cell phone', 'cell', 'mobile',
    'mobile phone', 'mobile number', 'msisdn', 'recipient', 'customer', 'consumer phone', 'consumer number'],
  // calling party: the consumer's number on an inbound call
  fromPhone: ['ani', 'from', 'from number', 'caller id', 'callerid', 'caller id number', 'caller number', 'caller',
    'calling number', 'calling party', 'cli', 'source', 'source number', 'src', 'from phone', 'from phone number',
    'origin', 'originating number', 'cid', 'cid number', 'outbound caller id', 'caller id displayed', 'did'],
  state: ['state', 'st', 'customer state', 'lead state', 'state code', 'state abbr', 'state abbreviation', 'province',
    'region', 'contact state', 'address state', 'mailing state'],
  zip: ['postal code', 'zip', 'zip code', 'zipcode', 'postal', 'postalcode', 'post code', 'postcode', 'zip5',
    'customer zip', 'lead zip', 'contact zip', 'mailing zip'],
  disposition: ['disposition', 'status', 'call disposition', 'dispo', 'final disposition', 'last disposition',
    'call status', 'call result', 'result', 'outcome', 'call outcome', 'disposition name', 'status name', 'status code',
    'disposition code', 'term reason', 'hangup cause', 'wrap up code', 'wrapup code', 'wrap up', 'wrapup'],
  campaign: ['campaign id', 'campaign', 'campaign name', 'campaignid', 'skill', 'queue', 'queue name', 'project',
    'program', 'in group', 'ingroup'],
  list: ['list id', 'list', 'list name', 'listid', 'lead list', 'calling list', 'source id', 'lead source'],
  direction: ['direction', 'call direction', 'call type', 'calltype', 'type', 'inbound outbound', 'in out',
    'call origin', 'leg direction'],
  dialMode: ['dial mode', 'dialing mode', 'dial method', 'dialing method', 'dial type', 'dialer mode', 'dialmode',
    'call mode', 'dialing type', 'campaign type', 'campaign mode', 'call method'],
  duration: ['talk time', 'talk sec', 'talk seconds', 'talk duration', 'talktime', 'length in sec', 'length in seconds',
    'duration', 'call duration', 'duration sec', 'duration seconds', 'duration s', 'billsec', 'bill sec', 'call length',
    'length', 'seconds', 'handle time', 'call time', 'total duration', 'duration in seconds', 'call seconds'],
  agent: ['user', 'agent', 'agent name', 'agent id', 'full name', 'agent user', 'user id', 'username', 'user name',
    'rep', 'representative', 'agent email', 'owner', 'handled by', 'extension'],
  leadId: ['lead id', 'leadid', 'lead', 'contact id', 'customer id', 'record id', 'vendor lead code', 'number1 id'],
};

// Phone headers that name the called end of a call (as opposed to "the customer's number").
// Only with one of these does the calling-party column take over on inbound rows.
const DIRECTIONAL_PHONE = new Set(['dnis', 'to', 'to number', 'called number', 'destination', 'destination number', 'dst',
  'callee', 'called party', 'called', 'to phone', 'to phone number']);

function findHeader(norm, names, taken) {
  for (const name of names) {
    for (let i = 0; i < norm.length; i++) {
      if (norm[i] === name && !taken.has(i)) return i;
    }
  }
  return null;
}

function columnSamples(sampleRows, idx, max = 200) {
  const out = [];
  for (let r = 0; r < sampleRows.length && out.length < max; r++) {
    const v = sampleRows[r] && sampleRows[r][idx];
    if (v !== undefined && v !== null && String(v).trim() !== '') out.push(String(v).trim());
  }
  return out;
}

function fraction(samples, test) {
  if (!samples.length) return 0;
  let hit = 0;
  for (const s of samples) if (test(s)) hit++;
  return hit / samples.length;
}

const isFullTs = (s) => {
  const p = parseTimestampParts(s, false);
  if (p.ok) return p.epochMs !== undefined || p.hasTime;
  const q = parseTimestampParts(s, true);
  return q.ok && q.hasTime;
};
const isDateOnly = (s) => {
  let p = parseTimestampParts(s, false);
  if (!p.ok) p = parseTimestampParts(s, true);
  return p.ok && p.epochMs === undefined && !p.hasTime;
};
const isTimeOnly = (s) => parseTimeOfDay(s).ok;
const isPhone = (s) => /^[\s+().\-\d]{10,}$/.test(s.replace(RE_EXTENSION, '')) && !!normalizePhone(s).phone;
const isState = (s) => s.length === 2 && STATE_CODES.has(s.toUpperCase());
const isZip = (s) => /^\d{5}(-\d{4})?$/.test(s);

/**
 * Guess which column plays which role.
 * Returns { format, columns, missing, inboundPhone, phoneCode, notes }.
 *  - columns: every ROLES key, a header index or null (the spec shape).
 *  - inboundPhone: index of the calling-party column (ANI / from / caller id) when the file also
 *    has a direction column; normalizeCalls reads the phone from it on inbound rows, because on
 *    an inbound call the consumer is the caller. null otherwise.
 *  - phoneCode: index of a country-code column (VICIdial phone_code) or null.
 *  - missing: required roles not found: 'timestamp' and/or 'phone'.
 */
export function guessMapping(headers, sampleRows = []) {
  const norm = headers.map(normHeader);
  const has = (name) => norm.indexOf(name) !== -1;
  const columns = {};
  for (const r of ROLES) columns[r] = null;
  const notes = [];
  const taken = new Set();
  const samples = (i) => columnSamples(sampleRows, i);
  const haveSamples = sampleRows.length > 0;

  let format = 'generic';
  if (has('call date') && (has('phone number dialed') || (has('length in sec') && has('campaign id')))) format = 'vicidial';
  else if (has('dnis') && has('ani') && (has('call type') || has('call id') || has('campaign'))) format = 'five9';
  else if ((has('call date') || has('call time')) && has('phone number') &&
    (has('term reason') || has('call length') || has('called count') || has('status name') || has('number dialed') ||
     (has('call type') && has('list id')) || (has('campaign') && has('status') && has('user')))) format = 'convoso';

  const assign = (role, idx) => {
    if (idx === null || idx === undefined) return;
    columns[role] = idx;
    taken.add(idx);
  };

  // ---- time ---------------------------------------------------------------------------------
  // Classify the candidate time columns by what the samples hold; headers like "date" or
  // "call time" mean different things in different exports.
  const kind = (i) => {
    if (!haveSamples) return 'unknown';
    const s = samples(i);
    if (!s.length) return 'empty';
    if (fraction(s, isFullTs) >= 0.8) return 'full';
    if (fraction(s, isDateOnly) >= 0.8) return 'date';
    if (fraction(s, isTimeOnly) >= 0.8) return 'time';
    return 'none';
  };
  const tsCandidates = [];
  for (const name of HEADER_NAMES.timestamp) {
    for (let i = 0; i < norm.length; i++) if (norm[i] === name && !tsCandidates.includes(i)) tsCandidates.push(i);
  }
  const kinds = new Map(tsCandidates.map((i) => [i, kind(i)]));
  let tsIdx = tsCandidates.find((i) => kinds.get(i) === 'full');
  if (tsIdx === undefined && !haveSamples) {
    tsIdx = tsCandidates.find((i) => !['date', 'time', 'day', 'call time'].includes(norm[i]) || !tsCandidates.some((j) => j !== i));
  }
  const tryPair = () => {
    const dateNames = HEADER_NAMES.date;
    const timeNames = HEADER_NAMES.time;
    let dIdx = null;
    let tIdx = null;
    for (const name of dateNames) {
      const i = norm.indexOf(name);
      if (i !== -1 && (kinds.get(i) ?? kind(i)) !== 'time' && (haveSamples ? (kinds.get(i) ?? kind(i)) === 'date' : true)) { dIdx = i; break; }
    }
    for (const name of timeNames) {
      const i = norm.indexOf(name);
      if (i !== -1 && i !== dIdx && (haveSamples ? (kinds.get(i) ?? kind(i)) === 'time' : true)) { tIdx = i; break; }
    }
    if (dIdx !== null && tIdx !== null) {
      assign('date', dIdx);
      assign('time', tIdx);
      return true;
    }
    return false;
  };
  if (tsIdx !== undefined) assign('timestamp', tsIdx);
  else if (!tryPair() && haveSamples) {
    // A header that plainly names a timestamp is trusted even when most sample cells are junk;
    // the rows that cannot be read are then skipped one by one with a reason.
    const loose = tsCandidates.find((i) => !['date', 'time', 'day', 'call time'].includes(norm[i]) &&
      kinds.get(i) !== 'date' && kinds.get(i) !== 'time' && (kinds.get(i) === 'empty' || fraction(samples(i), isFullTs) >= 0.2));
    if (loose !== undefined) assign('timestamp', loose);
  }

  // ---- phone --------------------------------------------------------------------------------
  const phoneOk = (i) => !haveSamples || samples(i).length === 0 || fraction(samples(i), isPhone) >= 0.6;
  let toIdx = null;
  for (const name of HEADER_NAMES.phone) {
    const i = norm.indexOf(name);
    if (i !== -1 && !taken.has(i) && phoneOk(i)) { toIdx = i; break; }
  }
  let fromIdx = null;
  for (const name of HEADER_NAMES.fromPhone) {
    const i = norm.indexOf(name);
    if (i !== -1 && !taken.has(i) && i !== toIdx && phoneOk(i)) { fromIdx = i; break; }
  }
  if (toIdx === null && haveSamples) {
    // same idea for a column plainly named as the phone whose samples are mostly damaged
    for (const name of HEADER_NAMES.phone) {
      const i = norm.indexOf(name);
      if (i !== -1 && !taken.has(i) && i !== fromIdx && fraction(samples(i), isPhone) >= 0.2) { toIdx = i; break; }
    }
  }
  if (toIdx !== null) assign('phone', toIdx);

  // ---- the rest by header -------------------------------------------------------------------
  const stateIdx = (() => {
    for (const name of HEADER_NAMES.state) {
      const i = norm.indexOf(name);
      if (i === -1 || taken.has(i)) continue;
      const s = samples(i);
      if (!haveSamples || !s.length || fraction(s, (v) => !!normalizeState(v)) >= 0.6) return i;
    }
    return null;
  })();
  assign('state', stateIdx);
  const zipIdx = (() => {
    for (const name of HEADER_NAMES.zip) {
      const i = norm.indexOf(name);
      if (i === -1 || taken.has(i)) continue;
      const s = samples(i);
      if (!haveSamples || !s.length || fraction(s, (v) => !!normalizeZip(v)) >= 0.6) return i;
    }
    return null;
  })();
  assign('zip', zipIdx);

  assign('disposition', findHeader(norm, HEADER_NAMES.disposition, taken));
  assign('campaign', findHeader(norm, HEADER_NAMES.campaign, taken));
  assign('list', findHeader(norm, HEADER_NAMES.list, taken));
  assign('leadId', findHeader(norm, HEADER_NAMES.leadId, taken));

  // direction: a "type" column only counts when it holds direction words
  for (const name of HEADER_NAMES.direction) {
    const i = norm.indexOf(name);
    if (i === -1 || taken.has(i)) continue;
    const s = samples(i);
    if (name === 'type' && haveSamples && fraction(s, isDirectionWord) < 0.6) continue;
    if ((name === 'call type' || name === 'calltype') && haveSamples && s.length && fraction(s, isDirectionWord) < 0.5) continue;
    assign('direction', i);
    break;
  }
  const dm = findHeader(norm, HEADER_NAMES.dialMode, taken);
  if (dm !== null) assign('dialMode', dm);
  else if (columns.direction !== null) {
    // Five9 / Convoso "call type" carries both: Inbound, Outbound, Manual, Preview, Autodial ...
    const s = samples(columns.direction);
    if (!haveSamples || s.some((v) => normalizeDialMode(v) !== null) || format === 'five9' || format === 'convoso') {
      columns.dialMode = columns.direction;
    }
  }

  // duration: "call time" is a duration only if it is not already the time of day
  for (const name of HEADER_NAMES.duration) {
    const i = norm.indexOf(name);
    if (i === -1 || taken.has(i)) continue;
    const s = samples(i);
    if (haveSamples && s.length && fraction(s, (v) => parseDuration(v) !== null) < 0.8) continue;
    assign('duration', i);
    break;
  }
  assign('agent', findHeader(norm, HEADER_NAMES.agent, taken));

  // ---- content sniffing for what headers did not give ---------------------------------------
  if (haveSamples) {
    const free = () => headers.map((_, i) => i).filter((i) => !taken.has(i));
    if (columns.timestamp === null && columns.date === null) {
      const full = free().find((i) => { const s = samples(i); return s.length && fraction(s, isFullTs) >= 0.8 && fraction(s, isPhone) < 0.5; });
      if (full !== undefined) {
        assign('timestamp', full);
        notes.push(`Time column guessed from its contents: "${headers[full]}".`);
      } else {
        const dIdx = free().find((i) => { const s = samples(i); return s.length && fraction(s, isDateOnly) >= 0.8 && fraction(s, isZip) < 0.5; });
        const tIdx = free().find((i) => { const s = samples(i); return i !== dIdx && s.length && fraction(s, isTimeOnly) >= 0.8 && /:/.test(s[0]); });
        if (dIdx !== undefined && tIdx !== undefined) {
          assign('date', dIdx);
          assign('time', tIdx);
          notes.push(`Date and time columns guessed from their contents: "${headers[dIdx]}" and "${headers[tIdx]}".`);
        }
      }
    }
    if (columns.phone === null) {
      const cands = free().filter((i) => i !== fromIdx).filter((i) => { const s = samples(i); return s.length && fraction(s, isPhone) >= 0.8; });
      if (cands.length) {
        assign('phone', cands[0]);
        notes.push(`Phone column guessed from its contents: "${headers[cands[0]]}".` +
          (cands.length > 1 ? ' More than one column holds phone numbers; check that this is the number that was called.' : ''));
      }
    }
    if (columns.state === null) {
      const i = free().find((k) => { const s = samples(k); return s.length >= 2 && fraction(s, isState) >= 0.9 && new Set(s).size > 1; });
      if (i !== undefined) assign('state', i);
    }
    if (columns.zip === null) {
      const i = free().find((k) => { const s = samples(k); return s.length >= 2 && fraction(s, isZip) >= 0.9 && new Set(s).size > 1; });
      if (i !== undefined) assign('zip', i);
    }
  }

  // ---- calling-party column -----------------------------------------------------------------
  let inboundPhone = null;
  if (columns.phone === null && fromIdx !== null) {
    // only a caller-ID style column exists: nothing tells us whom was called
    notes.push(`"${headers[fromIdx]}" looks like the calling number, not the number called; no called-number column was found.`);
  } else if (fromIdx !== null) {
    if (columns.direction !== null && DIRECTIONAL_PHONE.has(norm[columns.phone])) {
      inboundPhone = fromIdx;
      notes.push(`Outbound rows use "${headers[columns.phone]}" (the number called); inbound rows use "${headers[fromIdx]}" (the caller).`);
    } else if (columns.direction !== null) {
      notes.push(`Using "${headers[columns.phone]}" as the consumer's number on every row; "${headers[fromIdx]}" is taken to be your caller ID.`);
    } else {
      notes.push(`Using "${headers[columns.phone]}" as the number called; "${headers[fromIdx]}" is taken to be your caller ID. With no direction column every row counts as outbound.`);
    }
  }

  let phoneCode = null;
  const pc = norm.indexOf('phone code');
  if (pc !== -1) phoneCode = pc;
  else {
    const cc = norm.indexOf('country code');
    if (cc !== -1 && haveSamples && fraction(samples(cc), (v) => /^\+?\d{1,3}$/.test(v)) >= 0.8) phoneCode = cc;
  }

  if (format === 'vicidial' && columns.direction === null) {
    notes.push('VICIdial exports carry no direction column. Rows ending in an inbound-only status (XDROP, TIMEOT, AFTHRS, NANQUE, IQNANQ, MAXCAL, QVMAIL) are read as inbound; any other inbound-group rows in the export would be read as outbound, so export outbound campaigns only.');
  }

  const missing = [];
  if (columns.timestamp === null && (columns.date === null || columns.time === null)) missing.push('timestamp');
  if (columns.phone === null) missing.push('phone');
  return { format, columns, missing, inboundPhone, phoneCode, notes };
}

// ---------------------------------------------------------------------------------------------
// normalizeCalls
// ---------------------------------------------------------------------------------------------

const SYSTEM_AGENTS = new Set(['VDAD', 'VDCL', 'VDAC', 'NONE', 'N/A', 'NA', 'NULL', '-', '[NONE]', '[DELETED]', 'SYSTEM', 'SYSTEM USER', 'AUTO']);

function cell(row, idx) {
  if (idx === null || idx === undefined) return null;
  const v = row[idx];
  if (v === undefined || v === null) return null;
  const s = v.trim();
  return s === '' ? null : s;
}

/**
 * Turn parsed rows into canonical calls.
 * Returns { calls, skipped, dispositions, timeWarnings, timeWarningDetail, notes, dayFirst }.
 *  - timeWarnings: number of rows whose wall time fell in a DST gap or overlap.
 *  - dispositions: { RAW: { count, outcome, humanByDuration } }, RAW as written in the file
 *    (trimmed); blank cells are counted under '(blank)'. outcome is the default or overridden
 *    mapping for that text; humanByDuration counts rows the text left as 'other' that became
 *    'human' because an agent was on the call for more than 0 seconds.
 *  - dispositionOverrides: { RAW: outcome }, matched exactly first, then case-insensitively.
 */
export function normalizeCalls(parsed, mapping, { exportTimezone, dispositionOverrides = {} } = {}) {
  if (!parsed || !Array.isArray(parsed.rows)) throw new TypeError('normalizeCalls: parsed must come from parseCsv');
  if (!mapping || !mapping.columns) throw new TypeError('normalizeCalls: mapping must come from guessMapping');
  if (exportTimezone !== undefined && exportTimezone !== null && exportTimezone !== '' && !isValidZone(exportTimezone)) {
    throw new RangeError(`normalizeCalls: unknown time zone "${exportTimezone}"`);
  }
  const c = mapping.columns;
  const rows = parsed.rows;
  const rowNumbers = parsed.rowNumbers || null;
  const calls = [];
  const skipped = [];
  const dispositions = {};
  const notes = [];
  const detail = { gap: 0, ambiguous: 0 };
  let timeWarnings = 0;

  const tsCol = c.timestamp !== null && c.timestamp !== undefined ? c.timestamp : null;
  const dateCol = tsCol === null ? c.date ?? null : null;
  const timeCol = tsCol === null ? c.time ?? null : null;
  const stampCol = tsCol !== null ? tsCol : dateCol;
  const inboundPhone = mapping.inboundPhone ?? null;
  const phoneCode = mapping.phoneCode ?? null;
  const inferInbound = c.direction === null || c.direction === undefined;

  // Day/month order is decided once for the whole file.
  let dayFirst = false;
  if (stampCol !== null) {
    for (let i = 0; i < rows.length; i++) {
      const v = rows[i][stampCol];
      if (v && v.length >= 6 && (v.charCodeAt(2) < 48 || v.charCodeAt(1) < 48 || v.charCodeAt(2) > 57 || v.charCodeAt(1) > 57) && provesDayFirst(v)) {
        dayFirst = true;
        notes.push(`Dates are read day-first (DD/MM/YYYY) because row ${rowNumbers ? rowNumbers[i] : i + 1} has "${v.trim()}", which cannot be month-first.`);
        break;
      }
    }
  }

  // overrides: exact, then case-insensitive
  const overrideExact = new Map();
  const overrideUpper = new Map();
  for (const [k, v] of Object.entries(dispositionOverrides || {})) {
    if (!OUTCOMES.includes(v)) throw new RangeError(`normalizeCalls: override for "${k}" must be one of ${OUTCOMES.join(', ')}`);
    overrideExact.set(k.trim(), v);
    overrideUpper.set(dispoKey(k), v);
  }
  const dispoCache = new Map(); // raw -> { outcome|null, entry }
  const lookupDispo = (raw) => {
    let hit = dispoCache.get(raw);
    if (hit) return hit;
    const label = raw === null ? BLANK_DISPOSITION : raw;
    let outcome = overrideExact.get(label);
    let overridden = outcome !== undefined;
    if (!overridden) {
      outcome = overrideUpper.get(dispoKey(label));
      overridden = outcome !== undefined;
    }
    if (!overridden) outcome = raw === null ? null : mapDisposition(raw);
    const entry = { count: 0, outcome: outcome || 'other', humanByDuration: 0 };
    dispositions[label] = entry;
    hit = { outcome: outcome || null, overridden, entry, inboundOnly: raw !== null && INBOUND_ONLY_STATUSES.has(dispoKey(raw)) };
    dispoCache.set(raw, hit);
    return hit;
  };

  const tsCache = new Map(); // many rows share a second in big files; cache is small and bounded
  const skip = (row, reason) => skipped.push({ row, reason });

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const rowNo = rowNumbers ? rowNumbers[i] : i + 1;

    // direction first: it decides which phone column to read
    const dirRaw = cell(r, c.direction);
    const dispoRaw = cell(r, c.disposition);
    const dispo = lookupDispo(dispoRaw);
    let direction = normalizeDirection(dirRaw);
    if (inferInbound && dispo.inboundOnly) direction = 'in';

    // phone
    let phoneRaw = cell(r, c.phone);
    if (direction === 'in' && inboundPhone !== null) phoneRaw = cell(r, inboundPhone) ?? phoneRaw;
    if (phoneRaw === null) { skip(rowNo, 'no phone number'); continue; }
    if (phoneCode !== null) {
      const code = cell(r, phoneCode);
      if (code !== null) {
        const cd = code.replace(/\D/g, '');
        if (cd !== '' && cd !== '1' && cd !== '01' && cd !== '001') { skip(rowNo, `not a US/Canada (NANP) number (country code ${cd})`); continue; }
      }
    }
    const ph = normalizePhone(phoneRaw);
    if (!ph.phone) { skip(rowNo, ph.reason); continue; }

    // time
    if (stampCol === null) { skip(rowNo, 'no timestamp column mapped'); continue; }
    const stampRaw = r[stampCol] === undefined ? '' : r[stampCol];
    const timeRaw = timeCol !== null ? r[timeCol] : null;
    const cacheKey = timeCol !== null ? stampRaw + '\u0000' + timeRaw : stampRaw;
    let ts = tsCache.get(cacheKey);
    if (ts === undefined) {
      if (stampRaw.trim() === '') ts = { tsMs: null, reason: 'no timestamp' };
      else ts = parseTimestamp(stampRaw, { exportTimezone, dayFirst, timeRaw });
      if (tsCache.size < 500000) tsCache.set(cacheKey, ts);
    }
    if (ts.tsMs === null) { skip(rowNo, `unparseable time: ${ts.reason}`); continue; }
    if (ts.warning) {
      timeWarnings++;
      if (ts.warning === 'gap') detail.gap++;
      else if (ts.warning === 'ambiguous') detail.ambiguous++;
    }

    // the rest
    let agent = cell(r, c.agent);
    if (agent !== null && SYSTEM_AGENTS.has(agent.toUpperCase())) agent = null;
    const durationSec = parseDuration(cell(r, c.duration));
    let outcome = dispo.outcome;
    dispo.entry.count++;
    if (outcome === null) {
      if (durationSec !== null && durationSec > 0 && agent !== null) {
        outcome = 'human';
        dispo.entry.humanByDuration++;
      } else outcome = 'other';
    }
    let dialMode = c.dialMode !== null && c.dialMode !== undefined ? normalizeDialMode(cell(r, c.dialMode)) : null;
    if (dialMode === null && dirRaw !== null && c.dialMode === c.direction) dialMode = normalizeDialMode(dirRaw);

    calls.push({
      row: rowNo,
      tsMs: ts.tsMs,
      phone: ph.phone,
      state: normalizeState(cell(r, c.state)),
      zip: normalizeZip(cell(r, c.zip)),
      direction,
      outcome,
      dispoRaw,
      campaign: cell(r, c.campaign),
      list: cell(r, c.list),
      leadId: cell(r, c.leadId),
      agent,
      durationSec,
      dialMode,
    });
  }

  if (timeWarnings) {
    notes.push(`${timeWarnings} row(s) have a wall-clock time that does not exist or occurs twice at a daylight-saving change in ${exportTimezone}` +
      ` (${detail.gap} skipped-hour, ${detail.ambiguous} repeated-hour).`);
  }
  // rows that never got a call must not be listed with a zero count
  for (const k of Object.keys(dispositions)) if (dispositions[k].count === 0) delete dispositions[k];
  return { calls, skipped, dispositions, timeWarnings, timeWarningDetail: detail, notes, dayFirst };
}

// ---------------------------------------------------------------------------------------------
// parseDncList
// ---------------------------------------------------------------------------------------------

/** 'internal' | 'national' | 'state' | null, loosely matched. */
export function normalizeDncSource(raw) {
  if (!raw) return null;
  const s = String(raw).trim().toLowerCase();
  if (!s) return null;
  if (/\b(internal|company|in[\s-]?house|entity|own|ours|opt[\s-]?out|house|customer request|requested|revocation)\b/.test(s)) return 'internal';
  if (/\b(national|federal|ftc|ndnc|fdnc|nat|registry|donotcall\.gov)\b/.test(s)) return 'national';
  if (/\bstate\b/.test(s) || normalizeState(raw)) return 'state';
  if (s === 'i' || s === 'int') return 'internal';
  if (s === 'n' || s === 'fed') return 'national';
  if (s === 's') return 'state';
  return null;
}

const DNC_PHONE_HEADERS = ['phone', 'phone number', 'number', 'phonenumber', 'telephone', 'tel', 'dnc number', 'dnc phone',
  'mobile', 'cell', 'msisdn', 'phone num', 'telephone number', 'dnc', 'ani', 'customer number', 'customer phone'];
const DNC_DATE_HEADERS = ['date added', 'added', 'added date', 'added on', 'added at', 'date', 'dnc date', 'created',
  'created at', 'create date', 'entry date', 'registered', 'registration date', 'date registered', 'timestamp', 'request date',
  'date requested', 'opt out date', 'optout date', 'effective date', 'insert date', 'datetime', 'date time', 'time'];
const DNC_SOURCE_HEADERS = ['source', 'type', 'list', 'list type', 'dnc type', 'dnc source', 'registry', 'origin', 'category',
  'list name', 'scope', 'reason'];

/**
 * Read a do-not-call list. Header optional (without one the first column is the phone).
 * Returns [{ phone, addedMs|null, source|null }], one entry per phone + source with the
 * earliest date seen. A date with no time of day counts from 00:00 in exportTimezone.
 * The returned array also has `.skipped` ([{ row, reason }]) for lines that held no usable phone.
 */
export function parseDncList(text, { exportTimezone } = {}) {
  const parsed = parseCsv(text || '');
  const out = [];
  out.skipped = [];
  if (!parsed.rows.length) return out;
  const { headers, rows, hasHeader } = parsed;
  const norm = headers.map(normHeader);
  let phoneIdx = null;
  let dateIdx = null;
  let sourceIdx = null;
  if (hasHeader) {
    const none = new Set();
    phoneIdx = findHeader(norm, DNC_PHONE_HEADERS, none);
    if (phoneIdx !== null) none.add(phoneIdx);
    dateIdx = findHeader(norm, DNC_DATE_HEADERS, none);
    if (dateIdx !== null) none.add(dateIdx);
    sourceIdx = findHeader(norm, DNC_SOURCE_HEADERS, none);
  }
  const sample = rows.slice(0, 200);
  const colFrac = (i, test) => fraction(columnSamples(sample, i), test);
  const isDateish = (s) => isFullTs(s) || isDateOnly(s);
  if (phoneIdx === null) {
    for (let i = 0; i < headers.length; i++) if (colFrac(i, isPhone) >= 0.6) { phoneIdx = i; break; }
    if (phoneIdx === null) phoneIdx = 0;
  }
  if (dateIdx === null) {
    for (let i = 0; i < headers.length; i++) if (i !== phoneIdx && colFrac(i, isPhone) < 0.5 && colFrac(i, isDateish) >= 0.6) { dateIdx = i; break; }
  }
  if (sourceIdx === null) {
    for (let i = 0; i < headers.length; i++) {
      if (i !== phoneIdx && i !== dateIdx && colFrac(i, (v) => normalizeDncSource(v) !== null) >= 0.6) { sourceIdx = i; break; }
    }
  }

  let dayFirst = false;
  if (dateIdx !== null) {
    for (const r of rows) if (r[dateIdx] && provesDayFirst(r[dateIdx])) { dayFirst = true; break; }
  }
  const zone = exportTimezone && isValidZone(exportTimezone) ? exportTimezone : null;
  const byKey = new Map();
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const rowNo = parsed.rowNumbers ? parsed.rowNumbers[i] : i + 1;
    const ph = normalizePhone(r[phoneIdx]);
    if (!ph.phone) { out.skipped.push({ row: rowNo, reason: ph.reason }); continue; }
    let addedMs = null;
    if (dateIdx !== null && r[dateIdx] && r[dateIdx].trim()) {
      const p = parseTimestampParts(r[dateIdx], dayFirst);
      if (p.ok && p.epochMs !== undefined) addedMs = p.epochMs;
      else if (p.ok && p.offsetMin !== null) addedMs = Date.UTC(p.y, p.m - 1, p.d, p.hh, p.mm, p.ss) - p.offsetMin * 60000;
      else if (p.ok && zone) addedMs = zonedToUtc(p.y, p.m, p.d, p.hh, p.mm, p.ss, zone).tsMs;
      else if (p.ok) addedMs = Date.UTC(p.y, p.m - 1, p.d, p.hh, p.mm, p.ss); // no zone given: read as UTC
    }
    const source = sourceIdx !== null ? normalizeDncSource(r[sourceIdx]) : null;
    const key = ph.phone + '|' + source;
    const prev = byKey.get(key);
    if (!prev) {
      const entry = { phone: ph.phone, addedMs, source };
      byKey.set(key, entry);
      out.push(entry);
    } else if (addedMs !== null && (prev.addedMs === null || addedMs < prev.addedMs)) prev.addedMs = addedMs;
  }
  return out;
}
