// Tests for auditor/cli.mjs. All data is made up (555-01xx numbers).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { main, parseArgs, formatSummary, USAGE } from '../cli.mjs';
import { ENGINE_VERSION } from '../engine/audit.js';

const CLI = fileURLToPath(new URL('../cli.mjs', import.meta.url));
const LOG = [
  'Call Date,Phone Number,Status,Campaign,State',
  '2026-06-01 10:00:00,(305) 555-0150,NA,SOLAR,FL',
  '2026-06-01 11:00:00,(305) 555-0150,NA,SOLAR,FL',
  '2026-06-01 12:00:00,(305) 555-0150,NA,SOLAR,FL',
  '2026-06-01 13:00:00,(305) 555-0150,NA,SOLAR,FL',
  '2026-06-01 21:30:00,(212) 555-0152,NI,SOLAR,NY',
  '2026-06-02 21:45:00,(212) 555-0152,NI,SOLAR,NY',
  '2026-06-30 10:05:00,(212) 555-0154,NA,SOLAR,NY',
  '',
].join('\n');
const DNC = 'phone,date_added,source\n2125550154,2026-01-05,national\n';

let dir;
let logPath;
let dncPath;
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'auditor-cli-'));
  logPath = join(dir, 'log.csv');
  dncPath = join(dir, 'dnc.csv');
  writeFileSync(logPath, LOG);
  writeFileSync(dncPath, DNC);
});
after(() => rmSync(dir, { recursive: true, force: true }));

async function run(argv) {
  const out = [];
  const err = [];
  const code = await main(argv, { out: (s) => out.push(s), err: (s) => err.push(s) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

test('parseArgs', () => {
  assert.deepEqual(parseArgs(['log.csv', '--tz', 'America/Chicago', '--dnc', 'd.csv', '--dialing', 'manual', '--json']),
    { file: 'log.csv', tz: 'America/Chicago', dnc: 'd.csv', dialing: 'manual', json: true, help: false, errors: [] });
  assert.deepEqual(parseArgs(['--tz=America/Denver', 'log.csv']),
    { file: 'log.csv', tz: 'America/Denver', dnc: null, dialing: 'unknown', json: false, help: false, errors: [] });
  assert.equal(parseArgs([]).errors.length, 1);
  assert.match(parseArgs(['a.csv', '--dialing', 'robot']).errors[0], /auto, manual or unknown/);
  assert.match(parseArgs(['a.csv', '--tz']).errors[0], /needs a value/);
  assert.match(parseArgs(['a.csv', '--nope']).errors[0], /unknown option/);
  assert.match(parseArgs(['a.csv', 'b.csv']).errors[0], /unexpected argument/);
  assert.equal(parseArgs(['--help']).help, true);
});

test('--json prints the Report', async () => {
  const r = await run([logPath, '--tz', 'America/New_York', '--dnc', dncPath, '--dialing', 'auto', '--json']);
  assert.equal(r.code, 0);
  assert.equal(r.err, '');
  const report = JSON.parse(r.out);
  assert.deepEqual(Object.keys(report), ['meta', 'findings', 'campaignFindings', 'summary', 'notes']);
  assert.equal(report.meta.engineVersion, ENGINE_VERSION);
  assert.equal(report.meta.exportTimezone, 'America/New_York');
  assert.equal(report.meta.dialing, 'auto');
  assert.equal(report.meta.callsAudited, 7);
  assert.equal(report.meta.lawyerReviewed, false);
  assert.deepEqual(report.findings.map((f) => `${f.row} ${f.category} ${f.tier}`),
    ['4 attempts likely', '5 hours likely', '6 hours likely', '7 dnc likely']);
});

test('the text summary names the counts, the exposure and the caveats', async () => {
  const r = await run([logPath, '--tz', 'America/New_York', '--dnc', dncPath]);
  assert.equal(r.code, 0);
  assert.match(r.out, /NOT LEGAL ADVICE/);
  assert.match(r.out, /Rows: 7 {3}audited: 7 \(7 outbound, 0 inbound\)/);
  assert.match(r.out, /Calling hours\s+2\s+0\s+0/);
  assert.match(r.out, /Attempt caps\s+1\s+0\s+0/);
  assert.match(r.out, /Do-not-call list\s+1\s+0\s+0/);
  assert.match(r.out, /By state \(likely\/possible\): NY 3\/0, FL 1\/0/);
  assert.match(r.out, /Exposure \(arithmetic, \$500 to \$1,500 per call/);
  assert.match(r.out, /row 4 {2}3055550150 {2}attempts {2}likely: 4th call to this number in 24 hours; Florida allows 3/);
  assert.match(r.out, /Notes:\n {2}- /);
  assert.match(r.out, /Exemptions are not modelled/);
  assert.match(r.out, /dialing: unknown/);
});

test('exit codes: unreadable file 1, bad arguments 2, help 0, unusable CSV still 0', async () => {
  const missing = await run([join(dir, 'nope.csv'), '--tz', 'America/New_York']);
  assert.equal(missing.code, 1);
  assert.match(missing.err, /cannot read file/);
  const missingDnc = await run([logPath, '--tz', 'America/New_York', '--dnc', join(dir, 'nope.csv')]);
  assert.equal(missingDnc.code, 1);
  const badTz = await run([logPath, '--tz', 'Mars/Olympus']);
  assert.equal(badTz.code, 2);
  assert.match(badTz.err, /not a time zone name/);
  const noArgs = await run([]);
  assert.equal(noArgs.code, 2);
  assert.ok(noArgs.err.includes(USAGE));
  const help = await run(['--help']);
  assert.equal(help.code, 0);
  assert.equal(help.out, USAGE);
  const junk = join(dir, 'junk.csv');
  writeFileSync(junk, 'name,colour\nA,red\n');
  const j = await run([junk, '--tz', 'America/New_York']);
  assert.equal(j.code, 0);
  assert.match(j.out, /Could not find a/);
});

test('no --tz: warns and reads the times as UTC', async () => {
  const r = await run([logPath, '--json']);
  assert.equal(r.code, 0);
  assert.match(r.err, /no --tz given/);
  assert.equal(JSON.parse(r.out).meta.exportTimezone, 'UTC');
});

test('formatSummary copes with an empty report', async () => {
  const empty = join(dir, 'empty.csv');
  writeFileSync(empty, 'call_date,phone_number\n');
  const r = await run([empty, '--tz', 'America/New_York']);
  assert.equal(r.code, 0);
  assert.match(r.out, /Rows: 0 {3}audited: 0/);
  assert.match(r.out, /Dates: \? to \?/);
  assert.equal(typeof formatSummary, 'function');
});

test('runs as a real process', () => {
  const ok = spawnSync(process.execPath, [CLI, logPath, '--tz', 'America/New_York', '--dnc', dncPath, '--json'], { encoding: 'utf8' });
  assert.equal(ok.status, 0);
  assert.equal(JSON.parse(ok.stdout).findings.length, 4);
  const text = spawnSync(process.execPath, [CLI, logPath, '--tz', 'America/New_York'], { encoding: 'utf8' });
  assert.equal(text.status, 0);
  assert.match(text.stdout, /Call-log audit/);
  const bad = spawnSync(process.execPath, [CLI, join(dir, 'nope.csv'), '--tz', 'America/New_York'], { encoding: 'utf8' });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /cannot read file/);
});
