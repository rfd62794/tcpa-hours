// Made-up sample dialer export for the call-log auditor.
//
// Everything here is invented. Phone numbers use the fictional 555-01XX range, so none
// of them can belong to a real person. The log is deterministic: makeSample() returns the
// same text every time. A handful of each kind of problem is planted on purpose so the
// report has something to show.

const EXPORT_TZ = 'America/New_York';

// area code, state, a ZIP in that state, hours behind Eastern time (Nov-Dec, standard time)
const PLACES = [
  ['305', 'FL', '33101', 0], ['212', 'NY', '10001', 0], ['404', 'GA', '30303', 0],
  ['215', 'PA', '19103', 0], ['401', 'RI', '02903', 0], ['410', 'MD', '21201', 0],
  ['312', 'IL', '60601', 1], ['214', 'TX', '75201', 1], ['205', 'AL', '35203', 1],
  ['504', 'LA', '70112', 1], ['405', 'OK', '73102', 1],
  ['303', 'CO', '80202', 2], ['801', 'UT', '84101', 2], ['602', 'AZ', '85004', 2],
  ['213', 'CA', '90012', 3], ['206', 'WA', '98101', 3], ['503', 'OR', '97204', 3],
];
const PLACE_BY_AREA = Object.fromEntries(PLACES.map((p) => [p[0], p]));

const CAMPAIGNS = [
  { id: 'INS_EAST', list: '1001', areas: ['305', '212', '404', '215', '401', '410'] },
  { id: 'HOME_CENTRAL', list: '1002', areas: ['312', '214', '205', '504', '405'] },
  { id: 'SOLAR_WEST', list: '1003', areas: ['303', '801', '602', '213', '206', '503'] },
];

const AGENTS = ['agent01', 'agent02', 'agent03', 'agent04', 'agent05', 'agent06', 'agent07'];

// Working days in the sample: Mon 9 Nov 2026 to Fri 11 Dec 2026, weekdays only, with the
// floor closed on Veterans Day (11 Nov), Thanksgiving (26 Nov) and the day after.
function workingDays() {
  const days = [];
  const closed = new Set(['2026-11-11', '2026-11-26', '2026-11-27']);
  for (let i = 0; i < 33; i += 1) {
    const d = new Date(Date.UTC(2026, 10, 9 + i));
    const wd = d.getUTCDay();
    const iso = d.toISOString().slice(0, 10);
    if (wd === 0 || wd === 6 || closed.has(iso)) continue;
    days.push(iso);
  }
  return days;
}

// Small seeded generator (mulberry32) so the sample never changes between visits.
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pad = (n, w = 2) => String(n).padStart(w, '0');
const phoneOf = (area, suffix) => `${area}55501${pad(suffix)}`;

function leadIdOf(phone) {
  return String(400000 + PLACES.findIndex((p) => p[0] === phone.slice(0, 3)) * 100 + Number(phone.slice(-2)));
}

export function makeSample() {
  const rand = rng(20261109);
  const rows = [];
  const days = workingDays();
  const live = { INS_EAST: 0, HOME_CENTRAL: 0, SOLAR_WEST: 0 };

  const add = (date, time, phone, status, campaign, opts = {}) => {
    const place = PLACE_BY_AREA[phone.slice(0, 3)];
    const camp = CAMPAIGNS.find((c) => c.id === campaign);
    let length = 0;
    let user = 'VDAD';
    if (status === 'SALE' || status === 'NI' || status === 'CALLBK' || status === 'DNC') {
      length = opts.length ?? 30 + Math.floor(rand() * 420);
      user = AGENTS[Math.floor(rand() * AGENTS.length)];
    } else if (status === 'A') {
      length = 18 + Math.floor(rand() * 25);
    } else if (status === 'DROP') {
      length = 3;
    }
    rows.push({
      sort: `${date} ${time}`,
      line: [
        `${date} ${time}`, phone, '1', status, campaign, camp.list, String(length), user,
        leadIdOf(phone), opts.state ?? place[1], place[2],
      ].join(','),
    });
  };

  // ---- Ordinary calls: inside every state's calling hours, one attempt a day per number.
  days.forEach((date, dayIndex) => {
    for (const camp of CAMPAIGNS) {
      const deck = [];
      for (const area of camp.areas) for (let s = 0; s < 80; s += 1) deck.push(phoneOf(area, s));
      for (let i = deck.length - 1; i > 0; i -= 1) {
        const j = Math.floor(rand() * (i + 1));
        [deck[i], deck[j]] = [deck[j], deck[i]];
      }
      for (let k = 0; k < 45; k += 1) {
        const phone = deck[k];
        const behind = PLACE_BY_AREA[phone.slice(0, 3)][3];
        // 10:00 to 16:44 at the called place, written in Eastern time
        const localMin = 600 + Math.floor(rand() * 405);
        const exportMin = localMin + behind * 60;
        const time = `${pad(Math.floor(exportMin / 60))}:${pad(exportMin % 60)}:${pad(Math.floor(rand() * 60))}`;
        const r = rand();
        let status;
        if (r < 0.38) status = 'NA';
        else if (r < 0.6) status = 'A';
        else if (r < 0.65) status = 'B';
        else if (r < 0.86) status = 'NI';
        else if (r < 0.95) status = 'CALLBK';
        else status = 'SALE';
        if (status === 'NI' || status === 'CALLBK' || status === 'SALE') {
          live[camp.id] += 1;
          // SOLAR_WEST abandons about 1 answered call in 14; the others about 1 in 70,
          // and none after the first 30 days so their short final period stays quiet.
          if (camp.id === 'SOLAR_WEST' ? live[camp.id] % 14 === 0 : (live[camp.id] % 70 === 0 && dayIndex < 18)) {
            status = 'DROP';
          }
        }
        add(date, time, phone, status, camp.id);
      }
    }
  });

  // ---- Planted problems. Numbers ending 0190-0199 are used only here.

  // Late calls: after 9 p.m. in New York, and after Florida's 8 p.m. state limit.
  add('2026-11-12', '21:12:40', phoneOf('212', 90), 'NA', 'INS_EAST');
  add('2026-11-19', '21:25:03', phoneOf('212', 91), 'A', 'INS_EAST');
  add('2026-12-03', '21:41:17', phoneOf('212', 92), 'NI', 'INS_EAST');
  add('2026-11-17', '20:20:11', phoneOf('305', 90), 'NA', 'INS_EAST');
  add('2026-12-01', '20:36:52', phoneOf('305', 91), 'NI', 'INS_EAST');
  // Pennsylvania's window closes at 7 p.m.
  add('2026-11-20', '19:32:08', phoneOf('215', 90), 'NA', 'INS_EAST');
  // Early calls: mid-morning in the East is before 8 a.m. further west.
  add('2026-11-10', '08:35:20', phoneOf('312', 90), 'NA', 'HOME_CENTRAL');
  add('2026-11-24', '08:41:09', phoneOf('312', 91), 'A', 'HOME_CENTRAL');
  add('2026-11-13', '09:30:45', phoneOf('303', 91), 'NA', 'SOLAR_WEST');
  add('2026-11-16', '10:40:31', phoneOf('213', 90), 'NA', 'SOLAR_WEST');
  add('2026-12-04', '10:44:02', phoneOf('213', 91), 'NI', 'SOLAR_WEST');
  // The state column says New York but the area code is Los Angeles: early in one of the two.
  add('2026-11-18', '09:20:14', phoneOf('213', 92), 'NA', 'SOLAR_WEST', { state: 'NY' });
  add('2026-12-02', '09:26:37', phoneOf('213', 93), 'A', 'SOLAR_WEST', { state: 'NY' });

  // Sunday calls into states that bar Sunday calling.
  add('2026-11-15', '14:02:26', phoneOf('504', 90), 'NA', 'HOME_CENTRAL');
  add('2026-11-15', '14:19:50', phoneOf('504', 91), 'NI', 'HOME_CENTRAL');
  add('2026-11-15', '14:33:12', phoneOf('205', 90), 'A', 'HOME_CENTRAL');

  // Veterans Day (Wednesday 11 November) calls into states that bar holiday calling.
  add('2026-11-11', '11:04:18', phoneOf('215', 91), 'NA', 'INS_EAST');
  add('2026-11-11', '11:21:44', phoneOf('215', 92), 'NI', 'INS_EAST');
  add('2026-11-11', '13:08:05', phoneOf('801', 90), 'NA', 'SOLAR_WEST');
  add('2026-11-11', '12:15:33', phoneOf('205', 91), 'A', 'HOME_CENTRAL');

  // More than three attempts in 24 hours to Florida, Maryland and Oregon numbers.
  for (const t of ['10:05:10', '11:31:42', '13:12:05', '14:47:30', '16:20:56']) {
    add('2026-11-18', t, phoneOf('305', 95), 'NA', 'INS_EAST');
  }
  for (const t of ['10:15:22', '12:02:40', '14:10:09', '15:55:13']) {
    add('2026-12-02', t, phoneOf('305', 96), t === '15:55:13' ? 'NI' : 'NA', 'INS_EAST');
  }
  for (const t of ['10:40:01', '12:20:35', '13:58:47', '15:31:20']) {
    add('2026-11-23', t, phoneOf('410', 95), 'A', 'INS_EAST');
  }
  for (const t of ['13:05:15', '14:30:48', '16:02:27', '18:11:39']) {
    add('2026-12-08', t, phoneOf('503', 95), 'NA', 'SOLAR_WEST');
  }

  // The person asked not to be called (DNC disposition); calls kept coming. One call in
  // the days just after, then more than ten business days later.
  const revoked = [
    ['404', 91, 'INS_EAST', '2026-11-10', '11:14:02'],
    ['214', 92, 'HOME_CENTRAL', '2026-11-12', '13:40:51'],
    ['206', 93, 'SOLAR_WEST', '2026-11-13', '15:22:30'],
    ['212', 94, 'INS_EAST', '2026-11-10', '14:05:44'],
  ];
  revoked.forEach(([area, suffix, camp, date, time], i) => {
    const phone = phoneOf(area, suffix);
    add(date, time, phone, 'DNC', camp, { length: 41 + i * 7 });
    if (i < 2) add('2026-11-17', `1${3 + i}:26:1${i}`, phone, 'NA', camp);
    add('2026-12-08', `1${3 + i}:48:2${i}`, phone, 'NA', camp);
    if (i !== 1) add('2026-12-10', `1${4 + i > 6 ? 6 : 4 + i}:17:0${i}`, phone, 'A', camp);
  });

  // Calls to numbers on the made-up do-not-call list (see dncText below).
  add('2026-11-16', '13:22:19', phoneOf('303', 90), 'NA', 'SOLAR_WEST');
  add('2026-12-07', '14:02:55', phoneOf('303', 90), 'NI', 'SOLAR_WEST');
  add('2026-11-19', '14:31:07', phoneOf('602', 91), 'NA', 'SOLAR_WEST');
  add('2026-11-23', '12:44:36', phoneOf('312', 92), 'A', 'HOME_CENTRAL');
  add('2026-12-01', '13:09:28', phoneOf('405', 93), 'NA', 'HOME_CENTRAL');
  add('2026-11-18', '15:16:43', phoneOf('213', 94), 'NA', 'SOLAR_WEST'); // inside the grace period
  add('2026-12-09', '15:38:21', phoneOf('213', 94), 'NA', 'SOLAR_WEST'); // past it

  rows.sort((a, b) => (a.sort < b.sort ? -1 : a.sort > b.sort ? 1 : 0));
  const header = 'call_date,phone_number,phone_code,status,campaign_id,list_id,length_in_sec,user,lead_id,state,postal_code';
  const csvText = `${header}\n${rows.map((r) => r.line).join('\n')}\n`;

  // ---- Made-up do-not-call list: mostly numbers that were never called.
  const dnc = ['phone_number,date_added,source'];
  dnc.push(`${phoneOf('303', 90)},2026-09-15,internal`);
  dnc.push(`${phoneOf('602', 91)},2026-08-01,national`);
  dnc.push(`${phoneOf('312', 92)},2026-10-01,state`);
  dnc.push(`${phoneOf('405', 93)},,internal`);
  dnc.push(`${phoneOf('213', 94)},2026-11-16,internal`);
  PLACES.forEach(([area], i) => {
    dnc.push(`${phoneOf(area, 80 + (i % 10))},2026-0${1 + (i % 9)}-1${i % 10},${i % 3 === 0 ? 'national' : 'internal'}`);
    dnc.push(`${phoneOf(area, 80 + ((i + 5) % 10))},2025-1${i % 3}-0${1 + (i % 9)},national`);
  });
  const dncText = `${dnc.join('\n')}\n`;

  return { csvText, dncText, exportTimezone: EXPORT_TZ };
}

// A second, later made-up log for the monthly re-check preview: one working week
// (Mon 14 to Fri 18 Dec 2026). Some of the first log's problems come back for the same
// numbers; a few are new.
export function makeLaterSample() {
  const rand = rng(20261214);
  const rows = [];
  const add = (date, time, phone, status, campaign) => {
    const place = PLACE_BY_AREA[phone.slice(0, 3)];
    const camp = CAMPAIGNS.find((c) => c.id === campaign);
    const handled = status === 'SALE' || status === 'NI' || status === 'CALLBK' || status === 'DNC';
    const length = handled ? 30 + Math.floor(rand() * 420) : status === 'A' ? 18 + Math.floor(rand() * 25) : status === 'DROP' ? 3 : 0;
    const user = handled ? AGENTS[Math.floor(rand() * AGENTS.length)] : 'VDAD';
    rows.push({
      sort: `${date} ${time}`,
      line: [`${date} ${time}`, phone, '1', status, campaign, camp.list, String(length), user, leadIdOf(phone), place[1], place[2]].join(','),
    });
  };
  const live = { INS_EAST: 0, HOME_CENTRAL: 0, SOLAR_WEST: 0 };
  for (const date of ['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18']) {
    for (const camp of CAMPAIGNS) {
      const deck = [];
      for (const area of camp.areas) for (let s = 0; s < 80; s += 1) deck.push(phoneOf(area, s));
      for (let i = deck.length - 1; i > 0; i -= 1) {
        const j = Math.floor(rand() * (i + 1));
        [deck[i], deck[j]] = [deck[j], deck[i]];
      }
      for (let k = 0; k < 45; k += 1) {
        const phone = deck[k];
        const behind = PLACE_BY_AREA[phone.slice(0, 3)][3];
        const exportMin = 600 + Math.floor(rand() * 405) + behind * 60;
        const time = `${pad(Math.floor(exportMin / 60))}:${pad(exportMin % 60)}:${pad(Math.floor(rand() * 60))}`;
        const r = rand();
        let status = r < 0.38 ? 'NA' : r < 0.6 ? 'A' : r < 0.65 ? 'B' : r < 0.86 ? 'NI' : r < 0.95 ? 'CALLBK' : 'SALE';
        if (status === 'NI' || status === 'CALLBK' || status === 'SALE') {
          live[camp.id] += 1;
          if (camp.id === 'SOLAR_WEST' && live[camp.id] % 12 === 0) status = 'DROP';
        }
        add(date, time, phone, status, camp.id);
      }
    }
  }
  // Repeated from the first log: same numbers, same kind of problem.
  add('2026-12-15', '21:18:09', phoneOf('212', 90), 'NA', 'INS_EAST');
  add('2026-12-16', '20:27:44', phoneOf('305', 90), 'A', 'INS_EAST');
  for (const t of ['10:12:10', '11:40:42', '13:22:05', '15:01:30']) add('2026-12-16', t, phoneOf('305', 95), 'NA', 'INS_EAST');
  add('2026-12-15', '13:31:20', phoneOf('404', 91), 'NA', 'INS_EAST');
  add('2026-12-17', '14:44:51', phoneOf('206', 93), 'A', 'SOLAR_WEST');
  add('2026-12-14', '13:52:16', phoneOf('303', 90), 'NA', 'SOLAR_WEST');
  add('2026-12-18', '14:09:37', phoneOf('602', 91), 'NA', 'SOLAR_WEST');
  // New in this log.
  add('2026-12-14', '21:33:25', phoneOf('404', 96), 'NA', 'INS_EAST');
  add('2026-12-17', '08:38:02', phoneOf('214', 96), 'NA', 'HOME_CENTRAL');
  add('2026-12-18', '10:36:48', phoneOf('206', 96), 'A', 'SOLAR_WEST');
  for (const t of ['10:20:11', '11:55:40', '13:35:09', '15:12:13']) add('2026-12-17', t, phoneOf('405', 96), 'NA', 'HOME_CENTRAL');
  rows.sort((a, b) => (a.sort < b.sort ? -1 : a.sort > b.sort ? 1 : 0));
  const header = 'call_date,phone_number,phone_code,status,campaign_id,list_id,length_in_sec,user,lead_id,state,postal_code';
  return { csvText: `${header}\n${rows.map((r) => r.line).join('\n')}\n`, exportTimezone: EXPORT_TZ };
}
