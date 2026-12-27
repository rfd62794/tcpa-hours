// Browser check of the auditor page against the real engine.
//
//   node auditor/tests/ui.spec.mjs
//
// Serves auditor/ from a throwaway local server, opens it in headless Chromium at 1280px
// and 390px in both colour schemes, and walks the page: sample report, file upload, the
// "check the reading" step, filters, masking, the owner preview, CSV copy and the monthly
// re-check. Exits non-zero if any check fails. Screenshots go to $UI_SHOTS (default: a
// folder in the system temp directory), never into the repository.

import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdirSync, readFileSync, existsSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { makeSample, makeLaterSample } from '../sample.js';

// Playwright is installed outside the repository; require() finds it there, import does not.
const { chromium } = createRequire(import.meta.url)('playwright');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHOTS = process.env.UI_SHOTS || path.join(os.tmpdir(), 'auditor-ui-shots');
mkdirSync(SHOTS, { recursive: true });

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
const server = http.createServer((req, res) => {
  const rel = decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\/+/, '') || 'index.html';
  const file = path.resolve(ROOT, rel);
  if (!file.startsWith(ROOT) || !existsSync(file) || !statSync(file).isFile()) {
    res.writeHead(404).end('not found');
    return;
  }
  res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
  res.end(readFileSync(file));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${server.address().port}/`;

let failed = 0;
const check = (ok, what, detail = '') => {
  if (!ok) failed += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${detail ? ` (${detail})` : ''}`);
};

const sample = makeSample();
const later = makeLaterSample();
const browser = await chromium.launch();

async function openPage({ width, scheme, noWorker = false, noClipboard = false }) {
  const context = await browser.newContext({
    viewport: { width, height: 900 },
    colorScheme: scheme,
    timezoneId: 'America/Chicago',
    permissions: noClipboard ? [] : ['clipboard-read', 'clipboard-write'],
  });
  const page = await context.newPage();
  const errors = [];
  const requests = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('request', (r) => requests.push({ url: r.url(), method: r.method(), body: r.postData() }));
  if (noWorker) await page.addInitScript(() => { window.Worker = function NoWorker() { throw new Error('workers are off'); }; });
  if (noClipboard) await page.addInitScript(() => { Object.defineProperty(navigator, 'clipboard', { value: { writeText: () => Promise.reject(new Error('refused')) } }); });
  // Fonts are cosmetic and may be unreachable where this runs.
  await context.route(/fonts\.(googleapis|gstatic)\.com/, (route) => route.fulfill({ status: 200, contentType: 'text/css', body: '' }));
  await page.goto(BASE);
  await page.waitForSelector('#report:not([hidden])', { timeout: 30000 });
  return { context, page, errors, requests };
}

const noSideScroll = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
const text = (page, sel) => page.locator(sel).innerText();

// ---- 1. Sample report at both widths and both schemes, with screenshots.
for (const width of [1280, 390]) {
  for (const scheme of ['light', 'dark']) {
    const tag = `${width}-${scheme}`;
    const { context, page, errors } = await openPage({ width, scheme });
    check(await page.locator('#sample-flag').isVisible(), `${tag}: sample report is labelled made-up`);
    check(/\$[\d,]+ to \$[\d,]+/.test(await text(page, '#figures')), `${tag}: exposure range shown`);
    check((await page.locator('#category-body tr').count()) === 6, `${tag}: one summary row per check`);
    check((await page.locator('#findings-body tr').count()) > 5, `${tag}: findings listed`);
    check((await page.locator('#notes li').count()) > 0, `${tag}: notes shown`);
    check(await noSideScroll(page), `${tag}: body does not scroll sideways`);
    check(errors.length === 0, `${tag}: no script errors`, errors.join(' | '));
    await page.screenshot({ path: path.join(SHOTS, `sample-${tag}.png`), fullPage: true });
    await page.screenshot({ path: path.join(SHOTS, `top-${tag}.png`) });
    if (width === 1280 && scheme === 'light') {
      const bg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
      check(bg !== 'rgba(0, 0, 0, 0)', 'body has an explicit background', bg);
      check((await page.evaluate(() => document.documentElement.dataset.runner)) === 'worker', 'audit ran in a module worker');
    }
    await context.close();
  }
}

// ---- 2. Full walk at 1280 light.
{
  const { context, page, errors, requests } = await openPage({ width: 1280, scheme: 'light' });
  const all = await text(page, 'body');
  check(!/\b(compliant|guaranteed|certified)\b/i.test(all), 'no "compliant", "guaranteed" or "certified" on the page');
  for (const phrase of ['likely violation', 'Possible', 'Exposure if every flagged call were found to be a violation', 'ot legal advice', 'Rule table last checked', 'ot yet reviewed by a lawyer', 'never uploaded']) {
    check(all.toLowerCase().includes(phrase.toLowerCase()), `wording present: "${phrase}"`);
  }
  check(/Rule table last checked [A-Z][a-z]{2} \d{1,2}, \d{4}/.test(await text(page, '.standing')), 'rule table date comes from the report', await text(page, '.standing'));

  // masking, on by default
  const firstPhone = () => page.locator('#findings-body tr >> nth=0').locator('td >> nth=1').innerText();
  check(/^•••-•••-\d{4}$/.test(await firstPhone()), 'numbers masked by default', await firstPhone());
  await page.uncheck('#mask-toggle');
  check(/^\d{3}-555-01\d{2}$/.test(await firstPhone()), 'unmasked numbers are fictional 555-01xx', await firstPhone());
  await page.check('#mask-toggle');

  // free sample: at most 10 per check, rest locked
  const status = await text(page, '#findings-status');
  check(/free sample/.test(status), 'free sample stated', status);
  check(await page.locator('#locked-line').isVisible(), 'locked remainder is counted');
  check(!(await page.locator('#copy-btn').isVisible()), 'CSV copy hidden in the free sample');
  await page.selectOption('#filter-category', 'hours');
  check((await page.locator('#findings-body tr').count()) <= 10, 'free sample shows at most 10 per check');
  await page.selectOption('#filter-category', '');

  // every category the sample plants shows up in the summary
  const counts = await page.evaluate(() => [...document.querySelectorAll('#category-body tr')].map((tr) => [tr.cells[0].innerText, Number(tr.cells[1].innerText) + Number(tr.cells[2].innerText)]));
  for (const [name, n] of counts) check(n > 0, `sample has findings under "${name}"`, String(n));
  check((await page.locator('#campaign-body tr').count()) >= 1, 'drop-rate campaign table has a row');
  check((await page.locator('#state-body tr').count()) >= 3, 'by-state breakdown has rows');
  const link = page.locator('#findings-body td.cite a').first();
  check(/^https?:\/\//.test(await link.getAttribute('href')), 'citation links to its source');

  // owner preview unlocks everything and the copy button
  await page.check('#owner-toggle');
  const unlocked = await text(page, '#findings-status');
  check(!/free sample/.test(unlocked) && !(await page.locator('#locked-line').isVisible()), 'owner preview unlocks the list', unlocked);
  await page.click('#copy-btn');
  await page.waitForFunction(() => document.getElementById('copy-status').textContent.includes('copied'));
  const clip = await page.evaluate(() => navigator.clipboard.readText());
  check(clip.startsWith('local_date,local_time') && clip.split('\r\n').length > 20, 'findings copied to the clipboard as CSV');
  check(!/\d{3}55501\d{2}/.test(clip), 'copied CSV respects the mask');

  // filters, search, sort, paging
  await page.selectOption('#filter-tier', 'likely');
  check(await page.evaluate(() => [...document.querySelectorAll('#findings-body .tier')].every((t) => t.textContent === 'Likely')), 'tier filter works');
  await page.selectOption('#filter-tier', '');
  await page.selectOption('#filter-state', 'FL');
  check(await page.evaluate(() => [...document.querySelectorAll('#findings-body tr')].every((tr) => tr.cells[2].innerText === 'FL')), 'state filter works');
  await page.selectOption('#filter-state', '');
  await page.fill('#filter-phone', '0195');
  await page.waitForTimeout(300);
  check(await page.evaluate(() => { const r = [...document.querySelectorAll('#findings-body tr')]; return r.length > 0 && r.every((tr) => tr.cells[1].innerText.endsWith('0195')); }), 'phone search works');
  await page.fill('#filter-phone', '');
  await page.waitForTimeout(300);
  await page.click('#sort-time');
  const times = await page.evaluate(() => [...document.querySelectorAll('#findings-body tr')].map((tr) => Date.parse((tr.cells[0].children[0].textContent + ' ' + tr.cells[0].children[1].childNodes[0].textContent).replace(/a\.m\./, 'AM').replace(/p\.m\./, 'PM'))));
  check(times.every((t, i) => i === 0 || t >= times[i - 1] - 4 * 3600e3), 'sorting by time orders the rows');
  check((await page.locator('#findings-table th[aria-sort="ascending"]').count()) === 1, 'sorted column is announced');

  // monthly re-check with the made-up later log
  await page.click('#recheck-sample-btn');
  await page.waitForSelector('#recheck-result:not([hidden])', { timeout: 30000 });
  const re = await page.evaluate(() => [...document.querySelectorAll('#recheck-body tr')].map((tr) => [...tr.cells].map((c) => c.innerText)));
  const totalRow = re[re.length - 1];
  check(Number(totalRow[3]) > 0 && Number(totalRow[4]) > 0, 're-check shows repeated and new counts', totalRow.join(' / '));
  check(Number(totalRow[3]) + Number(totalRow[4]) === Number(totalRow[2]), 're-check repeated + new = later total');
  await page.locator('#after').screenshot({ path: path.join(SHOTS, 'after-1280-light.png') });

  // upload a file: the check step, then the audit
  await page.setInputFiles('#file-input', { name: 'october-export.csv', mimeType: 'text/csv', buffer: Buffer.from(sample.csvText) });
  await page.waitForSelector('#check:not([hidden])');
  check(/VICIdial/.test(await text(page, '#check-format')), 'format detected', await text(page, '#check-format'));
  check((await page.inputValue('#export-tz')) === 'America/Chicago', 'export time zone defaults from the browser');
  check((await page.locator('#map-phone').evaluate((s) => s.options[s.selectedIndex].text)) === 'phone_number', 'phone column guessed');
  check((await page.locator('#map-timestamp').evaluate((s) => s.options[s.selectedIndex].text)) === 'call_date', 'timestamp column guessed');
  check(!(await page.locator('#dispo-table').isVisible()), 'disposition mapping collapsed by default');
  await page.click('#dispo-details > summary');
  check((await page.locator('#dispo-body select').count()) >= 5, 'disposition rows have outcome selects');
  await page.locator('#check').screenshot({ path: path.join(SHOTS, 'check-1280-light.png') });

  // required fields: unmap the phone column, then no time zone
  await page.selectOption('#map-phone', '');
  await page.click('#run-btn');
  check(/phone number/.test(await text(page, '#check-problem')), 'missing phone column is explained', await text(page, '#check-problem'));
  await page.selectOption('#map-phone', { label: 'phone_number' });
  await page.waitForTimeout(300);
  await page.selectOption('#export-tz', '');
  await page.click('#run-btn');
  check(/time zone/.test(await text(page, '#check-problem')), 'missing time zone is explained');
  await page.selectOption('#export-tz', 'America/New_York');
  await page.waitForTimeout(300);
  await page.setInputFiles('#dnc-file', { name: 'dnc.csv', mimeType: 'text/csv', buffer: Buffer.from(sample.dncText) });
  await page.check('#dial-auto');
  await page.click('#run-btn');
  await page.waitForFunction(() => document.getElementById('report-h').textContent === 'october-export.csv', null, { timeout: 30000 });
  check(!(await page.locator('#sample-flag').isVisible()), 'uploaded report is not labelled as the sample');
  check(/do-not-call list of \d+ numbers/.test(await text(page, '#report-sub')), 'DNC list was used', await text(page, '#report-sub'));
  const uploaded = await page.evaluate(() => [...document.querySelectorAll('#category-body tr')].map((tr) => Number(tr.cells[1].innerText) + Number(tr.cells[2].innerText)));
  check(uploaded.every((n) => n > 0), 'uploaded file reproduces every check', uploaded.join(','));

  // re-check with an uploaded later file
  await page.setInputFiles('#recheck-file', { name: 'december.csv', mimeType: 'text/csv', buffer: Buffer.from(later.csvText) });
  await page.waitForSelector('#recheck-result:not([hidden])', { timeout: 30000 });
  check(/december\.csv/.test(await text(page, '#recheck-sub')), 're-check accepts an uploaded later file');

  // bad files say what is wrong
  await page.setInputFiles('#file-input', { name: 'calls.xlsx', mimeType: 'application/octet-stream', buffer: Buffer.from('PK\u0003\u0004') });
  await page.waitForSelector('#alert:not([hidden])');
  check(/not a CSV/.test(await text(page, '#alert')), 'spreadsheet file is refused with a fix', await text(page, '#alert-body'));
  await page.setInputFiles('#file-input', { name: 'notes.csv', mimeType: 'text/csv', buffer: Buffer.from('just one line of text\nand another\n') });
  await page.waitForFunction(() => /call log/.test(document.getElementById('alert-body').textContent));
  check(true, 'non-log file is refused with a reason', await text(page, '#alert-body'));
  await page.setInputFiles('#file-input', { name: 'odd.csv', mimeType: 'text/csv', buffer: Buffer.from('alpha,beta,gamma\n1,2,3\n4,5,6\n') });
  await page.waitForSelector('#check:not([hidden])');
  await page.click('#run-btn');
  check((await text(page, '#check-problem')).length > 10, 'unrecognised columns ask for a mapping', await text(page, '#check-problem'));

  // privacy: nothing but GETs for the page's own files, and nothing stored
  const sent = requests.filter((r) => r.method !== 'GET' || r.body || !(r.url.startsWith(BASE) || /fonts\.(googleapis|gstatic)\.com/.test(r.url)));
  check(sent.length === 0, 'no request carried data or left the page\'s own files', sent.map((r) => `${r.method} ${r.url}`).join(' | '));
  check(requests.every((r) => !r.url.includes('555')), 'no file content in any URL');
  const stored = await page.evaluate(async () => ({ ls: localStorage.length, ss: sessionStorage.length, idb: (await indexedDB.databases()).length, cookie: document.cookie }));
  check(stored.ls === 0 && stored.ss === 0 && stored.idb === 0 && stored.cookie === '', 'nothing stored in the browser', JSON.stringify(stored));
  check(errors.length === 0, 'no script errors during the walk', errors.join(' | '));
  await context.close();
}

// ---- 3. No worker: the same audit in the page.
{
  const { context, page, errors } = await openPage({ width: 1280, scheme: 'light', noWorker: true });
  check((await page.evaluate(() => document.documentElement.dataset.runner)) === 'page', 'falls back to in-page checking without a worker');
  check((await page.locator('#findings-body tr').count()) > 5, 'fallback still produces the report');
  check(errors.length === 0, 'no script errors in the fallback', errors.join(' | '));
  await context.close();
}

// ---- 4. Clipboard refused: the visible textarea.
{
  const { context, page } = await openPage({ width: 390, scheme: 'light', noClipboard: true });
  await page.check('#owner-toggle');
  await page.click('#copy-btn');
  await page.waitForSelector('#copy-fallback:not([hidden])');
  check((await page.inputValue('#copy-text')).startsWith('local_date,'), 'clipboard refusal shows the CSV in a text box');
  check(await noSideScroll(page), '390: still no sideways scroll with everything unlocked');
  await context.close();
}

// ---- 5. A large file does not freeze the tab (200,000 rows).
{
  const lines = sample.csvText.trimEnd().split('\n');
  const head = lines.shift();
  const big = [head];
  for (let i = 0; big.length <= 200000; i += 1) {
    // shift the area-code-preserving middle digits so repeats are different numbers
    const block = String(200 + (i % 700));
    for (const line of lines) {
      if (big.length > 200000) break;
      const cells = line.split(',');
      cells[1] = `${cells[1].slice(0, 3)}${block}${cells[1].slice(6)}`;
      big.push(cells.join(','));
    }
  }
  const { context, page, errors } = await openPage({ width: 1280, scheme: 'light' });
  await page.setInputFiles('#file-input', { name: 'big.csv', mimeType: 'text/csv', buffer: Buffer.from(`${big.join('\n')}\n`) });
  await page.waitForSelector('#check:not([hidden])', { timeout: 60000 });
  await page.selectOption('#export-tz', 'America/New_York');
  await page.waitForTimeout(200);
  await page.evaluate(() => {
    window.__longest = 0;
    let last = performance.now();
    const tick = () => { const now = performance.now(); window.__longest = Math.max(window.__longest, now - last); last = now; window.__raf = requestAnimationFrame(tick); };
    tick();
  });
  const t0 = Date.now();
  await page.click('#run-btn');
  await page.waitForFunction(() => document.getElementById('report-h').textContent === 'big.csv', null, { timeout: 120000 });
  const took = Date.now() - t0;
  const longest = await page.evaluate(() => window.__longest);
  check(took < 60000, '200,000 rows audited', `${took} ms`);
  check(longest < 1500, 'the tab stayed responsive during the audit', `longest frame gap ${Math.round(longest)} ms`);
  await page.check('#owner-toggle');
  const s0 = Date.now();
  await page.click('#sort-phone');
  await page.selectOption('#filter-tier', 'likely');
  check(Date.now() - s0 < 3000, 'sorting and filtering the full list is quick', `${Date.now() - s0} ms for ${await text(page, '#findings-status')}`);
  check((await page.locator('#findings-body tr').count()) <= 50, 'table is paginated');
  check(errors.length === 0, 'no script errors on the large file', errors.join(' | '));
  await context.close();
}

await browser.close();
server.close();
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
console.log(`screenshots: ${SHOTS}`);
process.exit(failed ? 1 : 0);
