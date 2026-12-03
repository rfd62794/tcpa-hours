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
> courts and regulators. Rules marked unverified below came from unofficial copies. Have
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
| `extra_holidays` | Extra `date`s to treat as holidays, for states whose holiday list is wider than the federal one. |

Toll-free and other non-geographic numbers, unknown ZIPs, military mail codes and non-US area
codes yield no candidates, and then the call is never cleared.

### Command line

```bash
python -m tcpa_hours --phone 208-555-0100 --zip 83814 --at 2026-11-04T15:30Z
python -m tcpa_hours --state PA --json
```

Exit code 0 means allowed, 1 means not allowed.

## Rules at a glance

The full table, with the citation, link and retrieval date for every row, is in
[SOURCES.md](SOURCES.md). Rule data lives in `src/tcpa_hours/data/rules/` as plain JSON, so you
can review it or swap it.

- **8 a.m. to 8 p.m.:** FL, MA, MD, OK, OR, WA, WY (FL, MD, OK and OR also cap calls at 3 per 24 hours)
- **Later start:** CT 9 to 8, KY 10 to 9, MI 9 to 9, MN 9 to 9, NM 9 to 9, NV 9 to 8, PR 9 to 9;
  for autodialed calls only, CA 9 to 9, IL 9 to 9, IN 9 to 8
- **Sunday or holiday limits:** AL (no Sundays or holidays, 8 to 8), LA (no Sundays or state
  holidays, 8 to 8), MS (no Sundays, 8 to 8), PA (no Sundays or holidays, 9 to 7, since
  Oct 19, 2026), RI (weekdays 9 to 6, Saturday 10 to 5, no Sundays or holidays), TX (Sunday
  noon to 9, other days 9 to 9), UT (no Sundays or holidays); for autodialed calls only,
  NE (Sundays and holidays 1 to 9), SD (weekdays only, 9 to 9), ME (weekdays 9 to 5)
- **Emergency bans:** LA, NY
- **Same as federal or nothing extra:** the rest

### Unverified rules

These came from unofficial copies (Justia and similar) because the official site would not load
for the research, or are "no rule found" results that could not be confirmed:
**CA, CT, GA, IN, OK, WI** (have rules) and **AK, AR, CO** (no rule found). They are applied by
default. Confirm them before relying on them.

### Readings worth a lawyer's look

- **Mississippi** says "Central Standard Time". The library checks the window in local time
  *and* in fixed UTC-6, so during daylight time the effective window is 9 a.m. to 8 p.m. CDT.
- **Holidays.** States that ban holiday calls rarely list the days. The library blocks the 11
  federal holidays, on both the actual and observed date. Add state-only days (for example
  Alabama's Mardi Gras or Confederate Memorial Day) with `extra_holidays`.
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
- Rules are not versioned by date yet; a rule applies to every `at` you pass.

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

Not chosen yet. Bundled data keeps its own licenses (see THIRD_PARTY_NOTICES.md).
