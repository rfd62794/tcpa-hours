# tcpa-hours

**Can I call this lead right now?** A small Python library (no dependencies) that checks a
telemarketing call against the federal TCPA calling window and state calling-hour rules, using
whatever location signals you have: phone number, ZIP code, state, or time zone.

```python
from datetime import datetime, timezone
from tcpa_hours import can_call

r = can_call(datetime(2026, 11, 4, 13, 30, tzinfo=timezone.utc), phone="850-555-0100")
r.allowed        # False
r.reasons        # ["Wed 07:30 local time in FL (America/Chicago, from area_code) is outside ..."]
r.next_allowed   # datetime(2026, 11, 4, 14, 0, tzinfo=timezone.utc)
r.notes          # ["Florida also caps call frequency: ..."]
```

> **Not legal advice.** This is an engineering aid, not a compliance guarantee. Calling-hour
> laws change, have exemptions this library does not model, and can be read differently by
> courts and regulators. Some rules were checked only through another agent's reading (see
> "How each rule was checked" below). Have
> counsel review the rule data before you rely on it, and keep your own records.

## What it does

- **Federal window.** 8 a.m. to 9 p.m. at the called party's location, every day
  (47 CFR 64.1200(c)(1)). The end is exclusive: 9:00:00 p.m. is not cleared.
- **State rules** for all 50 states, DC and Puerto Rico: stricter hours, Sunday bans or
  shortened Sundays, holiday bans, state-of-emergency bans, and autodialer-only rules.
  The other territories (USVI, Guam, Northern Marianas, American Samoa) get the federal window.
- **Every place the lead might be.** Each signal you pass becomes a candidate location. The
  call is cleared only if it is allowed in all of them. A Florida panhandle number (850) must
  be inside the window in both Central and Eastern time. A 212 number with a California ZIP
  must satisfy New York and California.
- **When you can call next.** `next_allowed` is the earliest UTC time when every candidate
  allows the call, searched up to 10 days ahead.
- **DST-safe.** All math is done on real instants with the IANA time zone database
  (`zoneinfo`), so the spring-forward and fall-back days come out right, and Arizona,
  Hawaii and Puerto Rico stay on standard time.

## Inputs

`can_call(at=None, *, phone=None, zip_code=None, state=None, timezone=None, ...)`

| Argument | Meaning |
|---|---|
| `at` | A timezone-aware `datetime`. Defaults to now. Naive datetimes raise `ValueError`. |
| `phone` | Any 10-digit NANP format. By default every time zone used anywhere in the area code is a candidate, because numbers move with people. |
| `use_exchange=True` | Narrow a phone number to its NPA-NXX prefix where the data has one. Less cautious. |
| `zip_code` | 5-digit or ZIP+4. Gives one state and zone. |
| `state` | Two-letter code. With `timezone`, that exact pair. Alone, every zone in the state. |
| `timezone` | IANA name. Alone, every state that uses that zone (the strictest one wins). |
| `autodialed=True` | Assume an autodialer or prerecorded message, which brings in autodialer-only rules (CA, GA, IN, ME, NE, SD) and Illinois's later 9 a.m. start. Pass `False` for hand-dialed, live-agent calls. |
| `include_unverified=True` | Apply state rules that could not be confirmed in an official source. `False` skips them and says so in `notes`. |
| `emergency_states` | States under a declared emergency right now (LA and NY bar calls then). The library cannot know this by itself. |
| `extra_holidays` | Extra `date`s to treat as holidays on top of the bundled lists (company closures, a day a court adds). |
| `local_holidays=True` | Count holidays that only some counties or parishes keep (Mardi Gras in AL and LA). `False` leaves them out. |

Toll-free and other non-geographic numbers, unknown ZIPs, military mail codes and non-US area
codes yield no candidates, and then the call is never cleared.

### Command line

```bash
python -m tcpa_hours --phone 208-555-0100 --zip 83814 --at 2026-11-04T15:30Z
python -m tcpa_hours --state PA --json
python -m tcpa_hours --list-holidays LA --year 2027   # the days the checker treats as holidays
```

Exit code 0 means allowed, 1 means not allowed.

## Rules at a glance

The full table, with the citation, link and retrieval date for every row, is in
[SOURCES.md](SOURCES.md). Rule data lives in `src/tcpa_hours/data/rules/` as plain JSON, so you
can review it or swap it.

- **8 a.m. to 8 p.m.:** FL, MA, MD, OK, OR, WA, WY (FL, MD, OK and OR also cap calls at 3 per 24 hours;
  Oklahoma autodialed/recorded calls start at 9 a.m., so 9 to 8)
- **Later start:** CT 9 to 8, KY 10 to 9, MI 9 to 9, MN 9 to 9, NM 9 to 9, NV 9 to 8, PR 9 to 9;
  for autodialed calls only, CA 9 to 9, IL 9 to 9, IN 9 to 8, OK 9 to 8
- **Sunday or holiday limits:** AL (no Sundays or holidays, 8 to 8), LA (no Sundays or state
  holidays, 8 to 8), MS (no Sundays, 8 to 8), PA (no Sundays or holidays, 9 to 7, since
  Oct 19, 2026), RI (weekdays 9 to 6, Saturday 10 to 5, no Sundays or holidays), TX (Sunday
  noon to 9, other days 9 to 9), UT (no Sundays or holidays); for autodialed calls only,
  NE (Sundays and holidays 1 to 9), SD (weekdays only, 9 to 9), ME (weekdays 9 to 5)
- **Emergency bans:** LA, NY
- **Same as federal or nothing extra:** the rest

### State holidays

Six states ban or shorten holiday calls: AL, LA, PA, RI and UT (no calls) and NE (autodialed
calls 1 to 9 p.m.). For each one the library carries the state's own legal holiday list in
`src/tcpa_hours/data/holidays.json`, with the statute or state page it came from. A day counts
as a holiday if it is on the federal list or the state's list, on both its actual and observed
date. Examples beyond the federal days: Mardi Gras and Confederate Memorial Day (AL), Good
Friday and All Saints' Day (LA), Arbor Day (NE), Flag Day and Election Day (PA), Victory Day
(RI), Pioneer Day (UT). `--list-holidays` prints any year's list.

### How each rule was checked

Every state rule is now marked verified, but not all the same way. CA, CT, GA, WI, AK and AR
were read in state agency sources during this library's own research (Dec 3, 2026). **Colorado**
(official 2024 CRS Title 6 PDF: no state hours, so federal 8 a.m.-9 p.m. governs) and
**Indiana** (official 2026 Indiana Code § 24-5-14-8: ADAD commercial solicitation 9 a.m.-8 p.m.;
live calls federal only) were re-read in official sources on Dec 3 and agree with Nova's
earlier reading. **Oklahoma's** 8 a.m.-8 p.m. window and 3-call cap in 15 O.S. § 775C.4 remain
marked verified on Nova's reading (Justia 2025 text, which matches the Official Oklahoma
Statutes on Westlaw; the OSCN page was blocked this pass). The 9 a.m.-8 p.m. ADAD intersection
comes from official OSCN text of 15 O.S. § 755.1, read this pass. SOURCES.md shows Oklahoma as
"Yes (agent read)". Read that row yourself before relying on it.

### Readings worth a lawyer's look

- **Mississippi** says "Central Standard Time". The library checks the window in local time
  *and* in fixed UTC-6, so during daylight time the effective window is 9 a.m. to 8 p.m. CDT.
- **Holidays.** The calling statutes say "holiday" without a list, so the library uses each
  state's general legal holiday list plus the federal one. Points to check: Alabama's list comes
  from the State Personnel Department's calendar (the code section was not read); Nebraska's is
  the courts' nonjudicial-day list; Pennsylvania's Saturday-afternoon half-holiday is not treated
  as a holiday; Utah's Juneteenth moves to the federal-style weekend rule on Jan 1, 2027
  (H.B. 309), and the library switches rules on that date.
- **Louisiana's** emergency ban is not limited to the affected parishes in its text, so the
  library treats it as statewide. **New York's** ban is by county or town; pass `NY` only if
  you want the cautious statewide reading.
- **Michigan's** 9 a.m. rule sits in a statute about harassing calls; it is applied anyway.
- **Pennsylvania** changed on Oct 19, 2026. The library always applies the current rule,
  including to dates before that.
- **Exemptions** (prior express consent, existing business relationship, nonprofits, debt
  collection) are not modeled. The library assumes every call is a covered solicitation.

## What it does not do

- Frequency caps are reported in `notes` but not enforced, because they depend on your call log.
- Do Not Call lists, consent records, reassigned numbers and caller ID rules are out of scope.
- Debt collection calls follow different rules (FDCPA / Reg F) and are not covered.
- Calling-hour rules are not versioned by date yet; a rule applies to every `at` you pass.
  (Holiday entries do carry start dates, such as Utah's Good Friday from May 2026.)

## Location data

Phone prefixes come from Google's libphonenumber (Apache 2.0) and ZIP codes from the `zipcodes`
package's data (MIT, last updated Oct 2021). Both are bundled; see
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Area codes do not prove where someone lives,
and ZIP data ages, which is why every signal is treated as a candidate rather than an answer.
Rebuild the files with `scripts/build_location_data.py`.

## Development

```bash
PYTHONPATH=src python -m unittest discover -s tests
python scripts/make_sources_table.py   # after editing rule JSON
```

Python 3.9+. On Windows, install `tzdata` so `zoneinfo` has a time zone database.

## License

MIT (see [LICENSE](LICENSE)). The bundled phone and ZIP data keep their own licenses,
Apache 2.0 and MIT; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
