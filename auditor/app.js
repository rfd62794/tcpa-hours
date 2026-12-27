// Call log auditor: the page.
//
// This one file runs in two places. In the page it draws the screens. Loaded as a module
// Web Worker (by itself, see makeRunner) it only runs the engine, so a large file does not
// freeze the tab. If the worker cannot start, the same engine code runs in the page in
// stages instead.
//
// The chosen file is read with File.text() and stays in memory in this tab. Nothing here
// makes a network request with file contents, and nothing is written to localStorage,
// IndexedDB or cookies.

import { makeSample, makeLaterSample } from './sample.js';

const IN_WORKER = typeof document === 'undefined';

// ---------------------------------------------------------------- engine jobs (both sides)

let enginePromise = null;
function loadEngine() {
  if (!enginePromise) {
    enginePromise = Promise.all([import('./engine/parse.js'), import('./engine/audit.js')])
      .then(([parse, audit]) => ({ ...parse, ...audit }));
  }
  return enginePromise;
}

const slots = new Map(); // slot name -> { text, parsed }

function requiredMissing(columns) {
  const has = (k) => columns[k] != null;
  const missing = [];
  if (!has('timestamp') && !(has('date') && has('time'))) missing.push('timestamp');
  if (!has('phone')) missing.push('phone');
  return missing;
}

function parsedOf(engine, slot) {
  const s = slots.get(slot);
  if (!s) throw new Error('The file is no longer in memory. Choose it again.');
  if (!s.parsed) s.parsed = engine.parseCsv(s.text);
  return s.parsed;
}

async function exec(op, args, progress, pause) {
  if (op === 'load') {
    slots.set(args.slot, { text: args.text, parsed: null });
    return true;
  }
  if (op === 'drop') {
    slots.delete(args.slot);
    return true;
  }
  const engine = await loadEngine();
  if (op === 'inspect') {
    progress('Reading the file');
    await pause();
    const parsed = parsedOf(engine, args.slot);
    const headers = parsed.headers || [];
    const rows = parsed.rows || [];
    const guess = engine.guessMapping(headers, rows.slice(0, 200));
    const columns = { ...(guess.columns || {}) };
    if (args.columns) for (const k of Object.keys(args.columns)) columns[k] = args.columns[k];
    const missing = requiredMissing(columns);
    const out = {
      format: guess.format || null,
      headers,
      delimiter: parsed.delimiter,
      rowCount: rows.length,
      columns,
      missing,
      dispositions: {},
      usable: null,
      skipped: null,
    };
    if (missing.length === 0 && rows.length > 0 && args.exportTimezone) {
      progress('Reading call results');
      await pause();
      const norm = engine.normalizeCalls(parsed, { ...guess, columns, missing }, { exportTimezone: args.exportTimezone });
      out.dispositions = norm.dispositions || {};
      out.usable = norm.calls.length;
      out.skipped = (norm.skipped || []).length;
    }
    return out;
  }
  if (op === 'audit') {
    progress('Reading the file');
    await pause();
    const parsed = parsedOf(engine, args.slot);
    const rows = parsed.rows || [];
    const guess = engine.guessMapping(parsed.headers || [], rows.slice(0, 200));
    const columns = { ...(guess.columns || {}) };
    if (args.columns) for (const k of Object.keys(args.columns)) columns[k] = args.columns[k];
    const missing = requiredMissing(columns);
    if (missing.length > 0) {
      const err = new Error('missing-columns');
      err.missing = missing;
      err.headers = parsed.headers || [];
      throw err;
    }
    progress(`Reading ${rows.length.toLocaleString('en-US')} rows`);
    await pause();
    const norm = engine.normalizeCalls(parsed, { ...guess, columns, missing }, {
      exportTimezone: args.exportTimezone,
      dispositionOverrides: args.dispositionOverrides || {},
    });
    const dncList = args.dncText ? engine.parseDncList(String(args.dncText), { exportTimezone: args.exportTimezone }) : [];
    progress(`Checking ${norm.calls.length.toLocaleString('en-US')} calls against the rules`);
    await pause();
    const report = engine.runAudit({
      calls: norm.calls,
      dncList,
      options: {
        exportTimezone: args.exportTimezone,
        dialing: args.dialing,
        localHolidays: true,
        rows: rows.length,
        skipped: norm.skipped || [],
        timeWarnings: norm.timeWarnings || 0,
        dispositions: norm.dispositions || {},
      },
    });
    report.meta.dncEntries = dncList.length;
    report.meta.headers = parsed.headers || [];
    for (const n of norm.notes || []) if (!report.notes.includes(n)) report.notes.push(n);
    if (!args.keep) slots.delete(args.slot);
    return report;
  }
  throw new Error(`Unknown job: ${op}`);
}

function plainError(e) {
  return { message: String((e && e.message) || e), missing: (e && e.missing) || null, headers: (e && e.headers) || null };
}

if (IN_WORKER) {
  self.onmessage = async (ev) => {
    const { id, op, args } = ev.data || {};
    if (op === 'ping') {
      self.postMessage({ id, ok: true, result: 'ready' });
      return;
    }
    try {
      const result = await exec(op, args, (text) => self.postMessage({ id, progress: text }), async () => {});
      self.postMessage({ id, ok: true, result });
    } catch (e) {
      self.postMessage({ id, ok: false, error: plainError(e) });
    }
  };
} else {
  startPage();
}

// ---------------------------------------------------------------- page

function startPage() {
  const $ = (id) => document.getElementById(id);

  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v == null || v === false) continue;
        if (k === 'class') el.className = v;
        else if (k === 'text') el.textContent = v;
        else el.setAttribute(k, v === true ? '' : String(v));
      }
    }
    for (const kid of kids.flat()) {
      if (kid == null || kid === false) continue;
      el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    }
    return el;
  }

  const fmtInt = (n) => Number(n || 0).toLocaleString('en-US');
  const fmtUsd = (n) => `$${Math.round(Number(n || 0)).toLocaleString('en-US')}`;
  const plural = (n, word, many) => `${fmtInt(n)} ${n === 1 ? word : (many || `${word}s`)}`;

  const CATEGORIES = ['hours', 'holiday', 'attempts', 'dnc', 'revocation', 'drop_rate'];
  const CATEGORY_LABEL = {
    hours: 'Calling hours',
    holiday: 'State holiday',
    attempts: 'Attempt cap',
    dnc: 'Do-not-call list',
    revocation: 'Call after an opt-out',
    drop_rate: 'Abandoned-call rate',
  };
  const TIER_LABEL = { likely: 'Likely', possible: 'Possible', notice: 'Notice' };
  const TIER_RANK = { likely: 0, possible: 1, notice: 2 };
  const OUTCOMES = [
    ['human', 'Answered by a person'],
    ['machine', 'Answering machine or voicemail'],
    ['no_answer', 'No answer'],
    ['busy', 'Busy'],
    ['drop', 'Dropped (abandoned by the dialer)'],
    ['dnc_request', 'Asked not to be called'],
    ['other', 'Other'],
  ];
  const ZONES = [
    ['America/New_York', 'Eastern (New York)'],
    ['America/Chicago', 'Central (Chicago)'],
    ['America/Denver', 'Mountain (Denver)'],
    ['America/Phoenix', 'Arizona, no daylight time (Phoenix)'],
    ['America/Los_Angeles', 'Pacific (Los Angeles)'],
    ['America/Anchorage', 'Alaska (Anchorage)'],
    ['Pacific/Honolulu', 'Hawaii (Honolulu)'],
    ['America/Puerto_Rico', 'Atlantic (Puerto Rico)'],
  ];
  const COLUMN_FIELDS = [
    ['timestamp', 'Date and time, one column'],
    ['date', 'Date, if separate'],
    ['time', 'Time, if separate'],
    ['phone', 'Phone number called'],
    ['state', 'State'],
    ['zip', 'ZIP code'],
    ['disposition', 'Call result / status'],
    ['campaign', 'Campaign'],
    ['direction', 'Direction (inbound / outbound)'],
    ['duration', 'Length in seconds'],
    ['agent', 'Agent / user'],
    ['list', 'List'],
    ['leadId', 'Lead id'],
    ['dialMode', 'Dial mode'],
  ];
  const FORMAT_LABEL = { vicidial: 'VICIdial', convoso: 'Convoso', five9: 'Five9', generic: 'a generic call log' };
  const FREE_PER_CATEGORY = 10;
  const PAGE_SIZE = 50;
  const MAX_BYTES = 400 * 1024 * 1024;

  const state = {
    primary: null,   // { name, isSample, report, settings }
    later: null,     // { name, report }
    pending: null,   // { name, inspect, columns, overrides, dncText, dncName }
    unlocked: false,
    mask: true,
    sort: { key: 'tier', dir: 1 },
    filters: { category: '', tier: '', state: '', phone: '' },
    page: 0,
    rows: [],        // findings available in this view (after the free-sample cut)
    filtered: [],
    busy: false,
  };

  // ------------------------------------------------------------ runner (worker or in-page)

  let runnerPromise = null;
  function makeRunner() {
    const local = {
      kind: 'page',
      call: (op, args, onProgress) => exec(op, args, onProgress || (() => {}), () => new Promise((resolve) => {
        // let the progress text paint before the next heavy stage
        requestAnimationFrame(() => setTimeout(resolve, 0));
        setTimeout(resolve, 120);
      })),
    };
    return new Promise((resolve) => {
      let worker;
      let settled = false;
      const fallback = () => {
        if (settled) return;
        settled = true;
        try { if (worker) worker.terminate(); } catch { /* nothing to stop */ }
        resolve(local);
      };
      try {
        worker = new Worker(new URL('./app.js', import.meta.url), { type: 'module' });
      } catch {
        fallback();
        return;
      }
      const waiting = new Map();
      let seq = 0;
      const timer = setTimeout(fallback, 5000);
      worker.onerror = (ev) => {
        if (ev && ev.preventDefault) ev.preventDefault();
        if (!settled) { clearTimeout(timer); fallback(); return; }
        for (const w of waiting.values()) w.reject(new Error('The background checker stopped unexpectedly. Reload the page and try again.'));
        waiting.clear();
      };
      worker.onmessage = (ev) => {
        const m = ev.data || {};
        if (!settled && m.result === 'ready') {
          settled = true;
          clearTimeout(timer);
          resolve({
            kind: 'worker',
            call: (op, args, onProgress) => new Promise((res, rej) => {
              const id = ++seq;
              waiting.set(id, { resolve: res, reject: rej, onProgress });
              worker.postMessage({ id, op, args });
            }),
          });
          return;
        }
        const w = waiting.get(m.id);
        if (!w) return;
        if (m.progress) { if (w.onProgress) w.onProgress(m.progress); return; }
        waiting.delete(m.id);
        if (m.ok) w.resolve(m.result);
        else {
          const err = new Error(m.error.message);
          err.missing = m.error.missing;
          err.headers = m.error.headers;
          w.reject(err);
        }
      };
      worker.postMessage({ id: 0, op: 'ping' });
    });
  }
  function run(op, args, onProgress) {
    if (!runnerPromise) runnerPromise = makeRunner();
    return runnerPromise.then((r) => {
      document.documentElement.dataset.runner = r.kind;
      return r.call(op, args, onProgress);
    });
  }

  // ------------------------------------------------------------ small screens: alert, progress

  function showAlert(title, body) {
    $('alert-title').textContent = title;
    $('alert-body').textContent = body;
    $('alert').hidden = false;
    $('alert').scrollIntoView({ block: 'nearest' });
  }
  function clearAlert() { $('alert').hidden = true; }
  $('alert-close').addEventListener('click', clearAlert);

  function setBusy(text) {
    state.busy = !!text;
    $('progress').hidden = !text;
    if (text) $('progress-text').textContent = `${text}\u2026`;
    for (const id of ['run-btn', 'sample-btn', 'recheck-sample-btn']) $(id).disabled = !!text;
  }
  const onProgress = (text) => { if (state.busy) $('progress-text').textContent = `${text}\u2026`; };

  function explain(e) {
    if (e && e.message === 'missing-columns') {
      const what = e.missing.map((m) => (m === 'timestamp' ? 'a date and time' : 'a phone number')).join(' or ');
      return [
        'A needed column was not found',
        `The audit needs ${what} column, and none was recognised. The columns in the file are: ${(e.headers || []).join(', ') || '(none found)'}. Choose the file with \u201cChoose a CSV file\u201d and pick the right columns in the \u201cCheck the reading\u201d step.`,
      ];
    }
    const msg = String((e && e.message) || e);
    if (/Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed/i.test(msg)) {
      return ['The checker did not load', 'Part of this page failed to load, so no file can be audited yet. Check your connection and reload the page.'];
    }
    return ['The audit could not finish', `${msg} If the file is a spreadsheet, save it as CSV first and try again.`];
  }

  // ------------------------------------------------------------ dates and numbers for display

  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

  function clock(hh, mm) {
    const h12 = hh % 12 === 0 ? 12 : hh % 12;
    return `${h12}:${String(mm).padStart(2, '0')} ${hh < 12 ? 'a.m.' : 'p.m.'}`;
  }
  // 'YYYY-MM-DDTHH:MM' -> { date: 'Thu, Nov 12, 2026', time: '9:12 p.m.' }
  function splitLocal(localTime) {
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(localTime || '');
    if (!m) return null;
    const [y, mo, d, hh, mm] = m.slice(1).map(Number);
    const wd = new Date(Date.UTC(y, mo - 1, d)).getUTCDay();
    return { date: `${DAYS[wd]}, ${MONTHS[mo - 1]} ${d}, ${y}`, time: clock(hh, mm), iso: `${m[1]}-${m[2]}-${m[3]}`, hm: `${m[4]}:${m[5]}` };
  }
  const dtfCache = new Map();
  function partsIn(tsMs, zone) {
    let f = dtfCache.get(zone);
    if (!f) {
      try {
        f = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', timeZoneName: 'short' });
      } catch {
        f = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', timeZoneName: 'short' });
      }
      dtfCache.set(zone, f);
    }
    const o = {};
    for (const p of f.formatToParts(new Date(tsMs))) o[p.type] = p.value;
    return o;
  }
  function localOf(f, exportTz) {
    const zone = f.timezone || exportTz || 'UTC';
    let parts = null;
    try { parts = partsIn(f.tsMs, zone); } catch { parts = null; }
    let s = splitLocal(f.localTime);
    if (!s && parts) s = splitLocal(`${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`);
    return { ...(s || { date: '', time: '', iso: '', hm: '' }), abbr: parts ? parts.timeZoneName : '', zone };
  }
  function dayIn(tsMs, zone) {
    const p = partsIn(tsMs, zone);
    return `${MONTHS[Number(p.month) - 1]} ${Number(p.day)}, ${p.year}`;
  }
  function plainDate(iso) {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || '');
    return m ? `${MONTHS[Number(m[2]) - 1]} ${Number(m[3])}, ${m[1]}` : '';
  }
  function rulesChecked(meta) {
    const r = meta && meta.rulesRetrieved;
    if (!r) return '';
    if (typeof r === 'string') return r;
    // the table is only as fresh as its least recently checked part
    return Object.values(r).filter((v) => typeof v === 'string').sort()[0] || '';
  }
  function showPhone(phone) {
    const p = String(phone || '');
    if (state.mask) return `\u2022\u2022\u2022-\u2022\u2022\u2022-${p.slice(-4)}`;
    return p.length === 10 ? `${p.slice(0, 3)}-${p.slice(3, 6)}-${p.slice(6)}` : p;
  }
  function citeNode(citation, url, verified) {
    const safe = typeof url === 'string' && /^https?:\/\//i.test(url);
    const node = safe ? h('a', { href: url, rel: 'noopener noreferrer' }, citation || 'source') : h('span', null, citation || '');
    if (verified === false) return [node, h('span', { class: 'cite-more' }, ' (not yet confirmed in an official source)')];
    return [node];
  }

  // The rule has its own column, so the copy of it inside the sentence is dropped on screen.
  function shortMessage(f) {
    const msg = f.message || '';
    return f.citation ? msg.split(` (${f.citation})`).join('') : msg;
  }

  // ------------------------------------------------------------ check-the-reading step

  function fillZones() {
    const sel = $('export-tz');
    let browser = '';
    try { browser = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch { browser = ''; }
    sel.replaceChildren(h('option', { value: '' }, 'Choose the time zone\u2026'));
    for (const [id, label] of ZONES) sel.append(h('option', { value: id }, label));
    const known = ZONES.some(([id]) => id === browser);
    sel.value = known ? browser : '';
    $('export-tz-hint').textContent = known
      ? 'Set from this computer\u2019s clock. Dialer exports print times as the clock read in the account\u2019s time zone, so change this if the dialer account uses another. Every calling-hours check depends on it.'
      : 'Dialer exports print times as the clock read in the account\u2019s time zone. This computer is not set to a US zone, so pick the dialer account\u2019s zone. Every calling-hours check depends on it.';
  }

  function renderMapping() {
    const p = state.pending;
    const box = $('mapping');
    box.replaceChildren();
    for (const [key, label] of COLUMN_FIELDS) {
      const sel = h('select', { id: `map-${key}`, 'data-col': key });
      sel.append(h('option', { value: '' }, 'Not in this file'));
      p.inspect.headers.forEach((name, i) => sel.append(h('option', { value: String(i) }, name || `(column ${i + 1})`)));
      sel.value = p.columns[key] == null ? '' : String(p.columns[key]);
      sel.addEventListener('change', () => {
        p.columns[key] = sel.value === '' ? null : Number(sel.value);
        reinspect();
      });
      const needed = (key === 'phone' && p.columns.phone == null)
        || (key === 'timestamp' && p.columns.timestamp == null && !(p.columns.date != null && p.columns.time != null));
      box.append(h('div', { class: `field${needed ? ' is-needed' : ''}` }, h('label', { for: `map-${key}` }, label), sel));
    }
  }

  function renderDispositions() {
    const p = state.pending;
    const body = $('dispo-body');
    const entries = Object.entries(p.inspect.dispositions || {}).sort((a, b) => b[1].count - a[1].count);
    $('dispo-count').textContent = entries.length ? `(${plural(entries.length, 'status', 'statuses')})` : '';
    body.replaceChildren();
    if (!entries.length) {
      body.append(h('tr', { class: 'empty-row' }, h('td', { colspan: 3 },
        p.columns.disposition == null
          ? 'No call result column is mapped, so the opt-out and abandoned-call checks have nothing to go on.'
          : 'Pick the columns and time zone above to see the statuses in the file.')));
      return;
    }
    entries.slice(0, 300).forEach(([raw, info], i) => {
      const sel = h('select', { id: `dispo-${i}`, 'aria-label': `Treat ${raw} as` });
      for (const [val, label] of OUTCOMES) sel.append(h('option', { value: val }, label));
      sel.value = p.overrides[raw] || info.outcome || 'other';
      sel.addEventListener('change', () => {
        if (sel.value === info.outcome) delete p.overrides[raw];
        else p.overrides[raw] = sel.value;
      });
      body.append(h('tr', null, h('th', { scope: 'row', class: 'mono' }, raw === '' ? '(blank)' : raw), h('td', { class: 'num' }, fmtInt(info.count)), h('td', null, sel)));
    });
    if (entries.length > 300) {
      body.append(h('tr', { class: 'empty-row' }, h('td', { colspan: 3 }, `${fmtInt(entries.length - 300)} rarer statuses are not listed and keep their default reading.`)));
    }
  }

  function checkProblem() {
    const p = state.pending;
    if (!p) return '';
    const missing = requiredMissing(p.columns);
    if (missing.includes('phone')) return 'Pick the column that holds the phone number called.';
    if (missing.includes('timestamp')) return 'Pick the column that holds the date and time of each call, or separate date and time columns.';
    if (!$('export-tz').value) return 'Choose the export time zone. Without it the calling-hours checks cannot be trusted.';
    return '';
  }

  function renderCheck() {
    const p = state.pending;
    const ins = p.inspect;
    $('check-name').textContent = p.name;
    const fmt = FORMAT_LABEL[String(ins.format || '').toLowerCase()] || (ins.format ? String(ins.format) : 'an unrecognised layout');
    const usable = ins.usable == null ? '' : `, ${fmtInt(ins.usable)} usable${ins.skipped ? `, ${fmtInt(ins.skipped)} unreadable` : ''}`;
    $('check-format').textContent = `Read as ${fmt}: ${plural(ins.rowCount, 'row')}${usable}, ${plural(ins.headers.length, 'column')}.`;
    renderMapping();
    renderDispositions();
    $('check-problem').textContent = '';
  }

  let inspectSeq = 0;
  async function reinspect() {
    const p = state.pending;
    if (!p) return;
    const seq = ++inspectSeq;
    try {
      const ins = await run('inspect', { slot: 'main', columns: p.columns, exportTimezone: $('export-tz').value || null });
      if (seq !== inspectSeq || state.pending !== p) return;
      p.inspect = ins;
      p.columns = { ...ins.columns };
      const focused = document.activeElement && document.activeElement.id;
      renderCheck();
      if (focused && $(focused)) $(focused).focus();
    } catch (e) {
      const [title, body] = explain(e);
      showAlert(title, body);
    }
  }

  async function readFile(file) {
    if (!file) throw new Error('No file was chosen.');
    if (file.size === 0) throw new Error(`\u201c${file.name}\u201d is empty.`);
    if (file.size > MAX_BYTES) throw new Error(`\u201c${file.name}\u201d is ${Math.round(file.size / 1048576)} MB, more than a browser tab can hold comfortably. Export a shorter date range and try again.`);
    if (/\.(xlsx|xls|numbers|ods|zip|pdf)$/i.test(file.name)) throw new Error(`\u201c${file.name}\u201d is not a CSV. Open it in your spreadsheet program, save or export it as CSV, and choose that file.`);
    return file.text();
  }

  async function chooseFile(file) {
    if (state.busy) return;
    clearAlert();
    setBusy('Reading the file');
    try {
      const text = await readFile(file);
      await run('load', { slot: 'main', text });
      const ins = await run('inspect', { slot: 'main', columns: null, exportTimezone: $('export-tz').value || null }, onProgress);
      if (ins.rowCount === 0 || ins.headers.length < 2) {
        throw new Error(`\u201c${file.name}\u201d does not look like a call log: ${ins.headers.length < 2 ? 'only one column was found' : 'it has a header row but no calls'}. It needs a header row and one row per call, with columns separated by commas, tabs, semicolons or pipes.`);
      }
      state.pending = { name: file.name, inspect: ins, columns: { ...ins.columns }, overrides: {}, dncText: null, dncName: null };
      $('dnc-file').value = '';
      $('dnc-hint').textContent = 'A CSV of phone numbers, with the date added and source (internal, national, state) if you have them. It is read in this tab like the call log.';
      $('dispo-details').open = false;
      renderCheck();
      setBusy('');
      $('check').hidden = false;
      $('check').scrollIntoView({ block: 'start' });
      $('check-h').focus({ preventScroll: true });
    } catch (e) {
      setBusy('');
      const [, body] = explain(e);
      showAlert('That file could not be read', e && e.message && e.message !== 'missing-columns' && !/import/i.test(e.message) ? e.message : body);
    }
  }

  $('file-input').addEventListener('change', (ev) => {
    const file = ev.target.files && ev.target.files[0];
    ev.target.value = '';
    if (file) chooseFile(file);
  });
  const zone = $('dropzone');
  for (const type of ['dragenter', 'dragover']) {
    zone.addEventListener(type, (ev) => { ev.preventDefault(); zone.classList.add('is-over'); });
  }
  for (const type of ['dragleave', 'dragend']) zone.addEventListener(type, () => zone.classList.remove('is-over'));
  zone.addEventListener('drop', (ev) => {
    ev.preventDefault();
    zone.classList.remove('is-over');
    const file = ev.dataTransfer && ev.dataTransfer.files && ev.dataTransfer.files[0];
    if (file) chooseFile(file);
    else showAlert('Nothing was dropped', 'Drop a CSV file from your computer, or use \u201cChoose a CSV file\u201d.');
  });
  // A file dropped beside the zone should not make the browser navigate to it.
  for (const type of ['dragover', 'drop']) window.addEventListener(type, (ev) => ev.preventDefault());

  $('export-tz').addEventListener('change', () => { if (state.pending) reinspect(); });
  $('dnc-file').addEventListener('change', async (ev) => {
    const p = state.pending;
    const file = ev.target.files && ev.target.files[0];
    if (!p) return;
    if (!file) { p.dncText = null; p.dncName = null; return; }
    try {
      p.dncText = await readFile(file);
      p.dncName = file.name;
      const lines = p.dncText.split(/\r?\n/).filter((l) => l.trim()).length;
      $('dnc-hint').textContent = `${file.name}: about ${plural(lines, 'line')} read in this tab.`;
    } catch (e) {
      p.dncText = null;
      ev.target.value = '';
      $('dnc-hint').textContent = `The do-not-call list could not be read. ${e.message}`;
    }
  });
  $('cancel-btn').addEventListener('click', () => {
    state.pending = null;
    run('drop', { slot: 'main' });
    $('check').hidden = true;
    $('start').scrollIntoView({ block: 'start' });
  });

  $('check-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const p = state.pending;
    if (!p || state.busy) return;
    const problem = checkProblem();
    $('check-problem').textContent = problem;
    if (problem) {
      const missing = requiredMissing(p.columns);
      (missing.includes('phone') ? $('map-phone') : missing.length ? $('map-timestamp') : $('export-tz')).focus();
      return;
    }
    const dialing = (document.querySelector('input[name="dialing"]:checked') || {}).value || 'unknown';
    const settings = {
      exportTimezone: $('export-tz').value,
      dialing,
      dispositionOverrides: { ...p.overrides },
      dncText: p.dncText,
    };
    clearAlert();
    setBusy('Starting the audit');
    try {
      const report = await run('audit', { slot: 'main', columns: p.columns, ...settings }, onProgress);
      setBusy('');
      if (!report.meta.callsAudited) {
        showAlert('No usable calls were found', `All ${plural(report.meta.rows, 'row')} were left out because the phone number or the time could not be read. Check that the right columns are picked above; the first reason given was: ${(report.meta.skipped[0] && report.meta.skipped[0].reason) || 'none'}.`);
        await run('load', { slot: 'main', text: '' }).catch(() => {});
        return;
      }
      state.pending = null;
      $('check').hidden = true;
      showReport({ name: p.name, isSample: false, report, settings });
    } catch (e) {
      setBusy('');
      const [title, body] = explain(e);
      showAlert(title, body);
    }
  });

  // ------------------------------------------------------------ sample

  async function loadSample(scroll) {
    if (state.busy) return;
    clearAlert();
    state.pending = null;
    $('check').hidden = true;
    setBusy('Checking the made-up sample log');
    try {
      const sample = makeSample();
      const settings = { exportTimezone: sample.exportTimezone, dialing: 'auto', dispositionOverrides: {}, dncText: sample.dncText };
      await run('load', { slot: 'sample', text: sample.csvText });
      const report = await run('audit', { slot: 'sample', columns: null, ...settings }, onProgress);
      setBusy('');
      showReport({ name: 'Made-up sample log', isSample: true, report, settings }, scroll);
    } catch (e) {
      setBusy('');
      const [title, body] = explain(e);
      showAlert(title, body);
    }
  }
  $('sample-btn').addEventListener('click', () => loadSample(true));

  // ------------------------------------------------------------ report

  function orderedForCut(findings) {
    return findings.slice().sort((a, b) => (TIER_RANK[a.tier] - TIER_RANK[b.tier]) || (a.tsMs - b.tsMs) || (a.row - b.row));
  }

  function computeRows() {
    const all = state.primary.report.findings || [];
    if (state.unlocked) { state.rows = all; return; }
    const taken = {};
    const out = [];
    for (const f of orderedForCut(all)) {
      const n = taken[f.category] || 0;
      if (n >= FREE_PER_CATEGORY) continue;
      taken[f.category] = n + 1;
      out.push(f);
    }
    state.rows = out;
  }

  function applyFilters() {
    const { category, tier, state: st, phone } = state.filters;
    const digits = phone.replace(/\D/g, '');
    let rows = state.rows;
    if (category || tier || st || digits) {
      rows = rows.filter((f) => (!category || f.category === category)
        && (!tier || f.tier === tier)
        && (!st || f.state === st)
        && (!digits || String(f.phone).includes(digits)));
    } else rows = rows.slice();
    const { key, dir } = state.sort;
    const cmp = {
      time: (a, b) => a.tsMs - b.tsMs,
      phone: (a, b) => (a.phone < b.phone ? -1 : a.phone > b.phone ? 1 : a.tsMs - b.tsMs),
      state: (a, b) => ((a.state || '~') < (b.state || '~') ? -1 : (a.state || '~') > (b.state || '~') ? 1 : a.tsMs - b.tsMs),
      tier: (a, b) => (TIER_RANK[a.tier] - TIER_RANK[b.tier]) || (a.tsMs - b.tsMs),
      category: (a, b) => (CATEGORIES.indexOf(a.category) - CATEGORIES.indexOf(b.category)) || (a.tsMs - b.tsMs),
    }[key];
    rows.sort((a, b) => dir * cmp(a, b) || a.row - b.row);
    state.filtered = rows;
  }

  function renderFindings() {
    const report = state.primary.report;
    const total = (report.findings || []).length;
    const rows = state.filtered;
    const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
    if (state.page >= pages) state.page = pages - 1;
    const from = state.page * PAGE_SIZE;
    const slice = rows.slice(from, from + PAGE_SIZE);
    const body = $('findings-body');
    const frag = document.createDocumentFragment();
    for (const f of slice) {
      const lt = localOf(f, report.meta.exportTimezone);
      frag.append(h('tr', null,
        h('td', { class: 'mono when' }, h('span', { class: 'when-date' }, lt.date), h('span', { class: 'when-time' }, lt.time, h('span', { class: 'tz' }, lt.abbr))),
        h('td', { class: 'mono' }, showPhone(f.phone)),
        h('td', null, f.state || '\u2014'),
        h('td', null, h('span', { class: `tier tier-${f.tier}` }, TIER_LABEL[f.tier] || f.tier)),
        h('td', { class: 'what' }, h('span', { class: 'what-cat' }, CATEGORY_LABEL[f.category] || f.category), h('span', { class: 'what-msg' }, shortMessage(f))),
        h('td', { class: 'cite' }, citeNode(f.citation, f.sourceUrl, f.verified)),
      ));
    }
    if (!slice.length) {
      frag.append(h('tr', { class: 'empty-row' }, h('td', { colspan: 6 },
        total === 0 ? 'No calls were flagged in this file. That is not a finding that the calls were lawful: see what is not checked, below.'
          : 'No flagged calls match these filters. Clear a filter to see more.')));
    }
    body.replaceChildren(frag);

    const shown = rows.length ? `${fmtInt(from + 1)}\u2013${fmtInt(from + slice.length)} of ${fmtInt(rows.length)}` : '0';
    const filtered = rows.length !== state.rows.length;
    $('findings-status').textContent = total === 0 ? 'No flagged calls.'
      : `Showing ${shown}${filtered ? ' matching' : ''} flagged calls${state.unlocked ? '' : ` in the free sample (${fmtInt(state.rows.length)} of ${fmtInt(total)} in the file)`}. Times are local to the called place.`;
    $('pager').hidden = pages <= 1;
    $('page-label').textContent = `Page ${fmtInt(state.page + 1)} of ${fmtInt(pages)}`;
    $('page-prev').disabled = state.page === 0;
    $('page-next').disabled = state.page >= pages - 1;

    for (const th of document.querySelectorAll('#findings-table thead th')) {
      const btn = th.querySelector('.sort');
      if (!btn) continue;
      th.setAttribute('aria-sort', btn.dataset.sort === state.sort.key ? (state.sort.dir === 1 ? 'ascending' : 'descending') : 'none');
    }

    const locked = total - state.rows.length;
    $('locked-line').hidden = state.unlocked || locked <= 0;
    if (locked > 0) {
      const perCat = {};
      for (const f of report.findings) perCat[f.category] = (perCat[f.category] || 0) + 1;
      const parts = CATEGORIES.filter((c) => (perCat[c] || 0) > FREE_PER_CATEGORY)
        .map((c) => `${fmtInt(perCat[c] - FREE_PER_CATEGORY)} under ${CATEGORY_LABEL[c].toLowerCase()}`);
      $('locked-line').textContent = `${plural(locked, 'more flagged call')} ${locked === 1 ? 'is' : 'are'} counted in the summary but not listed here: ${parts.join(', ')}. The full list is part of the full report, described below.`;
    }
    $('copy-row').hidden = !state.unlocked || total === 0;
    if (!state.unlocked) { $('copy-fallback').hidden = true; $('copy-status').textContent = ''; }
  }

  function refreshTable(resetPage) {
    if (!state.primary) return;
    if (resetPage) state.page = 0;
    applyFilters();
    renderFindings();
  }

  function renderSummary() {
    const { report } = state.primary;
    const { meta, summary } = report;
    const ex = summary.exposure || {};
    // The engine counts flagged calls and dollar-bearing calls separately: state-law-only
    // findings and contested claims carry no likely dollar figure.
    const flagLikely = ex.flaggedLikelyCalls != null ? ex.flaggedLikelyCalls : (ex.likelyCalls || 0);
    const flagPossible = ex.flaggedPossibleCalls != null ? ex.flaggedPossibleCalls : (ex.possibleCalls || 0);
    const flagged = flagLikely + flagPossible;
    const perCall = `${fmtUsd(ex.perCallLow)} to ${fmtUsd(ex.perCallHigh)}`;
    const range = meta.dateRange && meta.dateRange.fromMs != null
      ? (() => {
        const a = dayIn(meta.dateRange.fromMs, meta.exportTimezone);
        const b = dayIn(meta.dateRange.toMs, meta.exportTimezone);
        if (a === b) return a;
        return a.slice(-4) === b.slice(-4) ? `${a.slice(0, -6)} to ${b}` : `${a} to ${b}`;
      })()
      : 'No dates';
    const figure = (label, value, sub) => h('div', { class: 'figure' }, h('p', { class: 'figure-label' }, label), h('p', { class: 'figure-value' }, value), h('p', { class: 'figure-sub' }, sub));
    $('figures').replaceChildren(
      figure('Exposure, likely violations', ex.likelyCalls ? `${fmtUsd(ex.low)} to ${fmtUsd(ex.high)}` : '$0',
        ex.likelyCalls
          ? (ex.likelyCalls === flagLikely
            ? `${plural(ex.likelyCalls, 'call')} flagged likely, at ${perCall} a call`
            : `${fmtInt(ex.likelyCalls)} of the ${plural(flagLikely, 'call')} flagged likely carry a per-call figure, at ${perCall} a call`)
          : (flagLikely ? `None of the ${plural(flagLikely, 'call')} flagged likely carries a per-call figure in the rule table` : 'No call was flagged as a likely violation')),
      figure('Flagged calls', fmtInt(flagged), `${fmtInt(flagLikely)} likely, ${fmtInt(flagPossible)} possible only`),
      figure('Calls checked', fmtInt(meta.callsAudited), `${fmtInt(meta.outbound)} outbound, ${fmtInt(meta.inbound)} inbound${meta.skipped && meta.skipped.length ? `, ${plural(meta.skipped.length, 'row')} left out` : ''}`),
      figure('Dates of calls', range, `Times read as ${String(meta.exportTimezone || '').replace(/_/g, ' ')}`),
    );

    const note = $('exposure-note');
    note.replaceChildren('Exposure if every flagged call were found to be a violation: ');
    const basis = (ex.basis || []).filter((b) => b && b.citation);
    note.append(`${ex.likelyCalls === flagLikely ? 'calls flagged likely' : 'the flagged calls that carry a per-call figure'}, times the statutory range of ${perCall} a call`);
    if (basis.length) {
      note.append(' (');
      basis.forEach((b, i) => { if (i) note.append('; '); note.append(...citeNode(b.citation, b.sourceUrl)); });
      note.append(')');
    }
    note.append('. ');
    if (ex.possibleCalls) note.append(`${plural(ex.possibleCalls, 'more flagged call')} ${ex.possibleCalls === 1 ? 'rests' : 'rest'} on a less certain footing (a possible finding, or a claim that is contested); on the same arithmetic ${ex.possibleCalls === 1 ? 'it' : 'they'} would add ${fmtUsd(ex.possibleLow)} to ${fmtUsd(ex.possibleHigh)}. `);
    if (ex.repeatLikelyCalls) note.append(`${plural(ex.repeatLikelyCalls, 'likely call')} went to numbers flagged more than once within 12 months (${fmtUsd(ex.repeatLow)} to ${fmtUsd(ex.repeatHigh)} of the total). `);
    note.append('This is arithmetic, not a prediction of any outcome, and not legal advice. Abandoned-call findings carry no per-call figure; the notes below say which others do not.');

    // one row per check, with the rules actually cited by its findings
    const cites = {};
    const addCite = (f) => {
      if (!f.citation) return;
      const m = cites[f.category] || (cites[f.category] = new Map());
      if (!m.has(f.citation)) m.set(f.citation, { url: f.sourceUrl, verified: f.verified, n: 0 });
      m.get(f.citation).n += 1;
    };
    (report.findings || []).forEach(addCite);
    (report.campaignFindings || []).forEach(addCite);
    const body = $('category-body');
    body.replaceChildren();
    for (const cat of CATEGORIES) {
      const c = (summary.byCategory && summary.byCategory[cat]) || { likely: 0, possible: 0, notice: 0 };
      const cell = (n, cls) => h('td', { class: `num ${n ? cls : 'zero'}` }, fmtInt(n));
      const citeCell = h('td', { class: 'cite' });
      const list = cites[cat] ? [...cites[cat].entries()].sort((a, b) => b[1].n - a[1].n) : [];
      if (!list.length) citeCell.append(h('span', { class: 'cite-more' }, 'Nothing flagged'));
      list.slice(0, 3).forEach(([citation, info], i) => {
        if (i) citeCell.append('; ');
        citeCell.append(...citeNode(citation, info.url, info.verified));
      });
      if (list.length > 3) citeCell.append(h('span', { class: 'cite-more' }, `; and ${plural(list.length - 3, 'other rule')}`));
      body.append(h('tr', null, h('th', { scope: 'row' }, CATEGORY_LABEL[cat]), cell(c.likely, 'n-likely'), cell(c.possible, 'n-possible'), cell(c.notice, ''), citeCell));
    }
  }

  function renderNotes() {
    const { report } = state.primary;
    const notes = (report.notes || []).slice();
    if (!notes.length) notes.push('The rule table has not yet been reviewed by a lawyer. This report is a screening aid, not legal advice.');
    $('notes').replaceChildren(...notes.map((n) => h('li', null, n)));
    const skipped = report.meta.skipped || [];
    $('skipped').hidden = skipped.length === 0;
    if (skipped.length) {
      const byReason = new Map();
      for (const s of skipped) {
        const e = byReason.get(s.reason) || { n: 0, rows: [] };
        e.n += 1;
        if (e.rows.length < 8) e.rows.push(s.row);
        byReason.set(s.reason, e);
      }
      $('skipped-summary').textContent = `${plural(skipped.length, 'row')} left out, and why`;
      $('skipped-list').replaceChildren(...[...byReason.entries()].sort((a, b) => b[1].n - a[1].n)
        .map(([reason, e]) => h('li', null, `${reason}: ${plural(e.n, 'row')} (row${e.rows.length === 1 ? '' : 's'} ${e.rows.join(', ')}${e.n > e.rows.length ? ', and more' : ''})`)));
    }
  }

  function renderCampaigns() {
    const { report } = state.primary;
    const list = report.campaignFindings || [];
    $('campaign-empty').hidden = list.length > 0;
    $('campaign-scroll').hidden = list.length === 0;
    const pct = (x) => `${(Number(x) * 100).toFixed(1)}%`;
    $('campaign-body').replaceChildren(...list.map((f) => h('tr', null,
      h('th', { scope: 'row' }, f.campaign || '(no campaign)'),
      h('td', { class: 'mono' }, `${dayIn(f.periodStartMs, report.meta.exportTimezone)} to ${dayIn(f.periodEndMs - 1, report.meta.exportTimezone)}`),
      h('td', { class: 'num' }, fmtInt(f.answeredLive)),
      h('td', { class: 'num' }, fmtInt(f.dropped)),
      h('td', { class: `num n-${f.tier}` }, pct(f.rate)),
      h('td', { class: 'num' }, pct(f.limit)),
      h('td', null, h('span', { class: `tier tier-${f.tier}` }, TIER_LABEL[f.tier] || f.tier)),
      h('td', { class: 'cite' }, citeNode(f.citation, f.sourceUrl, f.verified), f.message ? h('div', { class: 'what-msg' }, shortMessage(f)) : null),
    )));
  }

  function renderStates() {
    const { report } = state.primary;
    const entries = Object.entries(report.summary.byState || {})
      .map(([st, c]) => [st, c.likely || 0, c.possible || 0])
      .filter((e) => e[1] + e[2] > 0)
      .sort((a, b) => (b[1] - a[1]) || (b[2] - a[2]) || (a[0] < b[0] ? -1 : 1));
    $('state-empty').hidden = entries.length > 0;
    $('state-table').hidden = entries.length === 0;
    const max = Math.max(1, ...entries.map((e) => e[1] + e[2]));
    $('state-body').replaceChildren(...entries.map(([st, likely, possible]) => h('tr', null,
      h('th', { scope: 'row' }, st),
      h('td', { class: `num ${likely ? 'n-likely' : 'zero'}` }, fmtInt(likely)),
      h('td', { class: `num ${possible ? 'n-possible' : 'zero'}` }, fmtInt(possible)),
      h('td', { class: 'bar-col' }, h('div', { class: 'bar', 'aria-hidden': 'true' },
        likely ? h('i', { class: 'b-likely', style: `width:${(likely / max) * 100}%` }) : null,
        possible ? h('i', { class: 'b-possible', style: `width:${(possible / max) * 100}%` }) : null)),
    )));
  }

  function renderFilters() {
    const { report } = state.primary;
    const cat = $('filter-category');
    cat.replaceChildren(h('option', { value: '' }, 'All checks'));
    for (const c of CATEGORIES) if (c !== 'drop_rate') cat.append(h('option', { value: c }, CATEGORY_LABEL[c]));
    const st = $('filter-state');
    st.replaceChildren(h('option', { value: '' }, 'All states'));
    const states = new Set();
    for (const f of report.findings || []) if (f.state) states.add(f.state);
    for (const s of [...states].sort()) st.append(h('option', { value: s }, s));
    $('filter-tier').value = '';
    $('filter-phone').value = '';
    state.filters = { category: '', tier: '', state: '', phone: '' };
    state.sort = { key: 'tier', dir: 1 };
    state.page = 0;
  }

  function renderFullPanel() {
    const total = state.primary ? (state.primary.report.findings || []).length : 0;
    $('full-text').textContent = state.unlocked
      ? `Owner preview is on: all ${plural(total, 'flagged call')} are listed above and can be copied as CSV.`
      : `This free view shows the whole summary and the first ${FREE_PER_CATEGORY} flagged calls for each check. A full report lists every flagged call (${fmtInt(total)} in this file) with its rule, ready to copy as CSV.`;
  }

  function showReport(primary, scroll = true) {
    state.primary = primary;
    state.later = null;
    const { report } = primary;
    const checked = rulesChecked(report.meta);
    $('rules-date').textContent = plainDate(checked) || checked || 'date not recorded';
    $('report-kind').textContent = primary.isSample ? 'Audit report, made-up sample' : 'Audit report';
    $('report-h').textContent = primary.name;
    $('sample-flag').hidden = !primary.isSample;
    const dialText = { auto: 'calls treated as autodialed', manual: 'calls treated as hand-dialed', unknown: 'dial mode not stated' }[report.meta.dialing] || '';
    $('report-sub').textContent = [
      `${plural(report.meta.rows, 'row')} read in this tab`,
      dialText,
      report.meta.dncEntries ? `do-not-call list of ${plural(report.meta.dncEntries, 'number')}` : 'no do-not-call list',
      `rule table last checked ${plainDate(checked) || 'date not recorded'}`,
      report.meta.lawyerReviewed === true ? '' : 'not yet reviewed by a lawyer',
    ].filter(Boolean).join(' \u00b7 ');
    renderSummary();
    renderNotes();
    renderFilters();
    computeRows();
    refreshTable(true);
    renderCampaigns();
    renderStates();
    renderFullPanel();
    $('recheck-result').hidden = true;
    $('recheck-problem').textContent = '';
    $('recheck-sample-btn').hidden = !primary.isSample;
    $('copy-fallback').hidden = true;
    $('copy-status').textContent = '';
    $('report').hidden = false;
    $('after').hidden = false;
    if (scroll) {
      $('report').scrollIntoView({ block: 'start' });
      $('report-h').focus({ preventScroll: true });
    }
  }

  // table controls
  for (const [id, key] of [['filter-category', 'category'], ['filter-tier', 'tier'], ['filter-state', 'state']]) {
    $(id).addEventListener('change', (ev) => { state.filters[key] = ev.target.value; refreshTable(true); });
  }
  let phoneTimer = 0;
  $('filter-phone').addEventListener('input', (ev) => {
    clearTimeout(phoneTimer);
    const value = ev.target.value;
    phoneTimer = setTimeout(() => { state.filters.phone = value; refreshTable(true); }, 140);
  });
  for (const btn of document.querySelectorAll('#findings-table .sort')) {
    btn.addEventListener('click', () => {
      const key = btn.dataset.sort;
      state.sort = state.sort.key === key ? { key, dir: -state.sort.dir } : { key, dir: 1 };
      refreshTable(true);
    });
  }
  $('page-prev').addEventListener('click', () => { state.page = Math.max(0, state.page - 1); renderFindings(); $('findings-scroll').scrollIntoView({ block: 'nearest' }); });
  $('page-next').addEventListener('click', () => { state.page += 1; renderFindings(); $('findings-scroll').scrollIntoView({ block: 'nearest' }); });
  $('mask-toggle').addEventListener('change', (ev) => { state.mask = ev.target.checked; if (state.primary) renderFindings(); });
  $('owner-toggle')?.addEventListener('change', (ev) => {
    state.unlocked = ev.target.checked;
    if (!state.primary) return;
    computeRows();
    refreshTable(true);
    renderFullPanel();
  });

  // ------------------------------------------------------------ copy as CSV

  function csvCell(v) {
    let s = v == null ? '' : String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // so a spreadsheet does not run it as a formula
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }
  function findingsCsv() {
    const { report } = state.primary;
    const lines = ['local_date,local_time,time_zone,phone,state,check,tier,rule_cited,source_url,what_happened,row'];
    for (const f of state.filtered) {
      const lt = localOf(f, report.meta.exportTimezone);
      const phone = state.mask ? `xxx-xxx-${String(f.phone).slice(-4)}` : f.phone;
      lines.push([lt.iso, lt.hm, lt.zone, phone, f.state || '', CATEGORY_LABEL[f.category] || f.category,
        f.tier === 'likely' ? 'likely violation' : f.tier, f.citation || '', f.sourceUrl || '', f.message || '', f.row].map(csvCell).join(','));
    }
    return `${lines.join('\r\n')}\r\n`;
  }
  $('copy-btn').addEventListener('click', () => {
    if (!state.primary || !state.unlocked) return;
    const text = findingsCsv();
    const n = state.filtered.length;
    const done = () => {
      $('copy-fallback').hidden = true;
      $('copy-status').textContent = `${plural(n, 'flagged call')} copied${state.mask ? ', numbers masked (turn off \u201cMask numbers\u201d to copy them in full)' : ''}. Paste into a spreadsheet.`;
    };
    const refuse = () => {
      $('copy-text').value = text;
      $('copy-fallback').hidden = false;
      $('copy-status').textContent = '';
      $('copy-text').focus();
      $('copy-text').select();
    };
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, refuse);
      else refuse();
    } catch {
      refuse();
    }
  });

  // ------------------------------------------------------------ monthly re-check (preview)

  function violationKeys(report) {
    const keys = new Set();
    for (const f of report.findings || []) if (f.tier !== 'notice') keys.add(`${f.category}|${f.phone}`);
    for (const f of report.campaignFindings || []) if (f.tier !== 'notice') keys.add(`drop_rate|${f.campaign}`);
    return keys;
  }
  function renderRecheck() {
    const first = state.primary.report;
    const later = state.later.report;
    const seen = violationKeys(first);
    const tally = {};
    for (const c of CATEGORIES) tally[c] = { first: 0, later: 0, repeated: 0, fresh: 0 };
    for (const f of first.findings || []) if (f.tier !== 'notice' && tally[f.category]) tally[f.category].first += 1;
    for (const f of first.campaignFindings || []) if (f.tier !== 'notice') tally.drop_rate.first += 1;
    const count = (cat, key) => {
      const t = tally[cat];
      if (!t) return;
      t.later += 1;
      if (seen.has(key)) t.repeated += 1; else t.fresh += 1;
    };
    for (const f of later.findings || []) if (f.tier !== 'notice') count(f.category, `${f.category}|${f.phone}`);
    for (const f of later.campaignFindings || []) if (f.tier !== 'notice') count('drop_rate', `drop_rate|${f.campaign}`);
    const cell = (n, cls) => h('td', { class: `num ${n ? cls : 'zero'}` }, fmtInt(n));
    const sum = { first: 0, later: 0, repeated: 0, fresh: 0 };
    const rows = CATEGORIES.map((c) => {
      const t = tally[c];
      for (const k of Object.keys(sum)) sum[k] += t[k];
      return h('tr', null, h('th', { scope: 'row' }, CATEGORY_LABEL[c]), cell(t.first, ''), cell(t.later, ''), cell(t.repeated, 'n-likely'), cell(t.fresh, 'n-possible'));
    });
    rows.push(h('tr', null, h('th', { scope: 'row' }, 'All checks'), cell(sum.first, ''), cell(sum.later, ''), cell(sum.repeated, 'n-likely'), cell(sum.fresh, 'n-possible')));
    $('recheck-body').replaceChildren(...rows);
    const m = later.meta;
    const range = m.dateRange && m.dateRange.fromMs != null ? `${dayIn(m.dateRange.fromMs, m.exportTimezone)} to ${dayIn(m.dateRange.toMs, m.exportTimezone)}` : 'no dates';
    $('recheck-sub').textContent = `${state.later.name}: ${plural(m.callsAudited, 'call')} checked, ${range}, compared with ${state.primary.name}.${state.later.isSample ? ' Made-up sample data.' : ''}`;
    $('recheck-result').hidden = false;
  }
  async function runRecheck(name, text, isSample) {
    if (!state.primary || state.busy) return;
    $('recheck-problem').textContent = '';
    const s = state.primary.settings;
    setBusy('Checking the later file');
    $('progress').scrollIntoView({ block: 'nearest' });
    try {
      await run('load', { slot: 'later', text });
      const report = await run('audit', { slot: 'later', columns: null, ...s }, onProgress);
      setBusy('');
      if (!report.meta.callsAudited) throw new Error(`No usable calls were found in \u201c${name}\u201d. It should be an export from the same dialer, with the same kind of columns as the first file.`);
      state.later = { name, report, isSample };
      renderRecheck();
    } catch (e) {
      setBusy('');
      $('recheck-result').hidden = true;
      $('recheck-problem').textContent = e && e.message === 'missing-columns'
        ? `The later file\u2019s columns were not recognised (found: ${(e.headers || []).join(', ') || 'none'}). Use an export from the same dialer as the first file, with a date and time column and a phone number column.`
        : explain(e)[1];
    }
  }
  $('recheck-file').addEventListener('change', async (ev) => {
    const file = ev.target.files && ev.target.files[0];
    ev.target.value = '';
    if (!file) return;
    try {
      runRecheck(file.name, await readFile(file), false);
    } catch (e) {
      $('recheck-problem').textContent = e.message;
    }
  });
  $('recheck-sample-btn').addEventListener('click', () => runRecheck('Made-up later log', makeLaterSample().csvText, true));

  // ------------------------------------------------------------ go

  fillZones();
  loadSample(false);
}
