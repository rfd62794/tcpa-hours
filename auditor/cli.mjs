#!/usr/bin/env node
// Command line for the call-log auditor.
//
//   node auditor/cli.mjs log.csv --tz America/New_York [--dnc dnc.csv]
//                                [--dialing auto|manual|unknown] [--json]
//
// --json prints the Report (docs/AUDITOR_SPEC.md). Without it, a short text summary.
// Exit code 0 unless the file cannot be read (1) or the arguments are wrong (2).
// The file is read locally and goes nowhere. Not legal advice.

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const USAGE =
  'Usage: node auditor/cli.mjs <log.csv> --tz <IANA time zone> [--dnc <dnc.csv>] [--dialing auto|manual|unknown] [--json]';

export function parseArgs(argv) {
  const out = { file: null, tz: null, dnc: null, dialing: 'unknown', json: false, help: false, errors: [] };
  for (let i = 0; i < argv.length; i++) {
    let a = argv[i];
    let inline = null;
    if (a.startsWith('--') && a.includes('=')) {
      inline = a.slice(a.indexOf('=') + 1);
      a = a.slice(0, a.indexOf('='));
    }
    const value = () => {
      if (inline !== null) return inline;
      i += 1;
      if (i >= argv.length) {
        out.errors.push(`${a} needs a value`);
        return null;
      }
      return argv[i];
    };
    if (a === '--json') out.json = true;
    else if (a === '-h' || a === '--help') out.help = true;
    else if (a === '--tz' || a === '--timezone') out.tz = value();
    else if (a === '--dnc') out.dnc = value();
    else if (a === '--dialing') {
      const v = value();
      if (v !== null && !['auto', 'manual', 'unknown'].includes(v)) out.errors.push(`--dialing must be auto, manual or unknown (got "${v}")`);
      else if (v !== null) out.dialing = v;
    } else if (a.startsWith('--')) out.errors.push(`unknown option ${a}`);
    else if (out.file === null) out.file = a;
    else out.errors.push(`unexpected argument "${a}"`);
  }
  if (!out.help && out.file === null) out.errors.push('no log file given');
  return out;
}

const money = (n) => '$' + Math.round(n).toLocaleString('en-US');
const CATEGORY_LABELS = {
  hours: 'Calling hours',
  holiday: 'Holidays',
  attempts: 'Attempt caps',
  dnc: 'Do-not-call list',
  revocation: 'Calls after an opt-out',
  drop_rate: 'Dropped-call rate',
};

function day(ms) {
  return ms == null ? '?' : new Date(ms).toISOString().slice(0, 10);
}

/** The short text summary printed without --json. */
export function formatSummary(report, { maxFindings = 10 } = {}) {
  const { meta, summary, findings, campaignFindings, notes } = report;
  const L = [];
  L.push(`Call-log audit (engine ${meta.engineVersion}; rules retrieved ${ruleDates(meta.rulesRetrieved)})`);
  L.push(meta.lawyerReviewed ? 'Rule table reviewed by counsel.' : 'NOT LEGAL ADVICE. The rule table has not been reviewed by a lawyer.');
  L.push('');
  if (meta.error) {
    L.push(meta.error);
    L.push('');
  }
  L.push(
    `Rows: ${meta.rows}   audited: ${meta.callsAudited} (${meta.outbound} outbound, ${meta.inbound} inbound)   ` +
      `skipped: ${meta.skipped.length}   no location: ${meta.noLocation}`,
  );
  L.push(
    `Dates: ${day(meta.dateRange.fromMs)} to ${day(meta.dateRange.toMs)} (UTC)   export time zone: ${meta.exportTimezone}   dialing: ${meta.dialing}`,
  );
  L.push('');
  L.push('Findings                  likely  possible  notice');
  for (const cat of Object.keys(CATEGORY_LABELS)) {
    const c = summary.byCategory[cat] || { likely: 0, possible: 0, notice: 0 };
    L.push(`  ${CATEGORY_LABELS[cat].padEnd(24)}${String(c.likely).padStart(6)}${String(c.possible).padStart(10)}${String(c.notice).padStart(8)}`);
  }
  const states = Object.entries(summary.byState).sort((a, b) => b[1].likely - a[1].likely || b[1].possible - a[1].possible || (a[0] < b[0] ? -1 : 1));
  if (states.length) {
    L.push('');
    L.push('By state (likely/possible): ' + states.slice(0, 12).map(([s, c]) => `${s} ${c.likely}/${c.possible}`).join(', ') + (states.length > 12 ? ', ...' : ''));
  }
  const ex = summary.exposure;
  L.push('');
  L.push(`Exposure (arithmetic, ${money(ex.perCallLow)} to ${money(ex.perCallHigh)} per call${ex.basis.length ? ', ' + ex.basis[0].citation : ''}):`);
  L.push(`  Likely:   ${ex.likelyCalls} calls  ${money(ex.low)} to ${money(ex.high)}`);
  L.push(`  Possible: ${ex.possibleCalls} calls  ${money(ex.possibleLow)} to ${money(ex.possibleHigh)}`);
  L.push(`  Repeat (numbers with 2+ likely calls in 12 months): ${ex.repeatLikelyCalls} calls  ${money(ex.repeatLow)} to ${money(ex.repeatHigh)}`);

  const top = findings.filter((f) => f.tier === 'likely').concat(findings.filter((f) => f.tier === 'possible')).slice(0, maxFindings);
  if (top.length) {
    L.push('');
    L.push(`First ${top.length} of ${findings.length} call findings (use --json for all):`);
    for (const f of top) L.push(`  row ${f.row}  ${f.phone}  ${f.category}  ${f.tier}: ${f.message}`);
  }
  if (campaignFindings.length) {
    L.push('');
    L.push('Campaign findings:');
    for (const f of campaignFindings) L.push(`  ${f.tier}: ${f.message}`);
  }
  if (notes.length) {
    L.push('');
    L.push('Notes:');
    for (const n of notes) L.push(`  - ${n}`);
  }
  return L.join('\n');
}

function ruleDates(r) {
  if (!r) return 'unknown';
  if (typeof r === 'string') return r;
  return Object.entries(r).map(([k, v]) => `${k} ${v}`).join(', ');
}

/** Run the CLI. `io` lets tests capture output. Returns the exit code. */
export async function main(argv, io = {}) {
  const out = io.out || ((s) => process.stdout.write(s + '\n'));
  const err = io.err || ((s) => process.stderr.write(s + '\n'));
  const args = parseArgs(argv);
  if (args.help) {
    out(USAGE);
    return 0;
  }
  if (args.errors.length) {
    for (const e of args.errors) err('Error: ' + e);
    err(USAGE);
    return 2;
  }
  let text;
  let dncText = null;
  try {
    text = readFileSync(args.file, 'utf8');
    if (args.dnc) dncText = readFileSync(args.dnc, 'utf8');
  } catch (e) {
    err(`Error: cannot read file: ${e.message}`);
    return 1;
  }
  const engine = io.engine || (await import('./engine/audit.js'));
  let tz = args.tz;
  if (!tz) {
    tz = 'UTC';
    err('Warning: no --tz given; timestamps are read as UTC. Dialer exports are usually in the account time zone, e.g. --tz America/New_York.');
  } else {
    const isValidZone = io.isValidZone || (await import('./engine/tz.js')).isValidZone;
    if (!isValidZone(tz)) {
      err(`Error: "${tz}" is not a time zone name this system knows (expected an IANA name such as America/Chicago).`);
      err(USAGE);
      return 2;
    }
  }
  const report = engine.auditText(text, { exportTimezone: tz, dncText, dialing: args.dialing });
  out(args.json ? JSON.stringify(report, null, 2) : formatSummary(report));
  return 0;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (e) => {
      process.stderr.write(`Error: ${e && e.stack ? e.stack : e}\n`);
      process.exitCode = 1;
    },
  );
}
