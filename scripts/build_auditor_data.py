#!/usr/bin/env python3
"""Generate auditor/engine/data.js from the tcpa_hours package data.

The browser auditor hard-codes no law. Everything it knows comes from this file's
output, which is built only from:

    src/tcpa_hours/data/rules/federal.json
    src/tcpa_hours/data/rules/states.json
    src/tcpa_hours/data/rules/federal_extras.json
    src/tcpa_hours/data/holidays.json        (through tcpa_hours.holidays)
    src/tcpa_hours/data/phone_prefixes.csv   (through tcpa_hours.location)
    src/tcpa_hours/data/zips.csv.gz          (through tcpa_hours.location)

Holiday dates are not recomputed in JavaScript: the Python calculator is run here
for HOLIDAY_YEARS and the resulting dates are written out.

Run:  python scripts/build_auditor_data.py [--check]
The output is deterministic (no timestamps), so --check can compare it in CI.
"""
from __future__ import annotations

import datetime as dt
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "src"))

from tcpa_hours import holidays as hol  # noqa: E402
from tcpa_hours import location as loc  # noqa: E402

RULES = ROOT / "src" / "tcpa_hours" / "data" / "rules"
OUT = ROOT / "auditor" / "engine" / "data.js"

HOLIDAY_YEARS = (2015, 2040)  # inclusive


def _json(name: str):
    return json.loads((RULES / name).read_text(encoding="utf-8"))


def build_holidays() -> dict:
    y0, y1 = HOLIDAY_YEARS
    years = range(y0, y1 + 1)
    # federal_holidays(y) can include Dec 31 of y-1 (Jan 1 observed); is_holiday() looks a date
    # up under its own year, so keep only the dates that belong to the year asked for.
    federal = sorted(d for y in years for d in hol.federal_holidays(y) if d.year == y)
    out = {
        "retrieved": hol.holiday_data().get("retrieved", ""),
        "years": [y0, y1],
        # What holiday_label() calls a day that is a holiday only because it is federal.
        "federalLabel": hol.holiday_label(federal[0], None),
        "federal": [d.isoformat() for d in federal],
        "states": {},
    }
    for st in sorted(hol.holiday_data()["states"]):
        rec = hol.holiday_data()["states"][st]
        names: list[str] = []

        def idx(label: str) -> int:
            if label not in names:
                names.append(label)
            return names.index(label)

        dates = []
        for y in years:
            for d in sorted(x for x in hol.state_holidays(st, y, True) if x.year == y):
                assert hol.is_holiday(d, frozenset(), st, True)
                label = hol.holiday_label(d, st, True)
                if hol.is_holiday(d, frozenset(), st, False):
                    label_nl = hol.holiday_label(d, st, False)
                    row = [d.isoformat(), idx(label), 0]
                    if label_nl != label:
                        row.append(idx(label_nl))
                else:
                    row = [d.isoformat(), idx(label), 1]
                dates.append(row)
        out["states"][st] = {
            "name": rec.get("name", st),
            "citation": rec.get("citation", ""),
            "source_url": rec.get("source_url", ""),
            "verified": bool(rec.get("verified", False)),
            "retrieved": rec.get("retrieved", ""),
            "basis": rec.get("basis", ""),
            "left_out": rec.get("left_out", ""),
            # names[i] is a label; dates rows are [iso date, label index, local flag,
            # label index when local holidays are left out (only if it differs)].
            # local flag 1 = a holiday only when local (county/parish) days are counted.
            "names": names,
            "dates": dates,
        }
    return out


def build_location() -> dict:
    zones: list[str] = []

    def z(name: str) -> int:
        if name not in zones:
            zones.append(name)
        return zones.index(name)

    # Pre-seed in sorted order so indexes are stable and readable.
    all_zone_names = set()
    union = loc._npa_union()
    for npa, (zs, _state) in union.items():
        if npa:
            all_zone_names |= set(zs)
    ziptab = loc._zip_table()
    all_zone_names |= {tz for _s, tz in ziptab.values() if tz}
    for name in sorted(all_zone_names):
        z(name)

    npa = {}
    for code in sorted(union):
        if len(code) != 3:
            continue
        zs, state = union[code]
        npa[code] = [state, [z(n) for n in sorted(zs)]]

    pairs: list[list] = []
    pair_index: dict[tuple[str, str], int] = {}
    runs: list[int] = []
    prev = None  # (zip int, pair idx)
    for code in sorted(ziptab):
        state, tz = ziptab[code]
        key = (state, tz)
        if key not in pair_index:
            pair_index[key] = len(pairs)
            pairs.append([state, z(tz) if tz else -1])
        p = pair_index[key]
        n = int(code)
        if prev is not None and prev[1] == p and prev[0] + 1 == n:
            runs[-2] += 1
        else:
            runs += [n, 1, p]
        prev = (n, p)

    return {
        "nonGeographicNpas": sorted(loc.NON_GEOGRAPHIC_NPAS),
        "usJurisdictions": sorted(loc.US_JURISDICTIONS),
        "military": sorted(loc.MILITARY),
        "zones": zones,
        # area code -> [state ('' when none), [zone indexes, sorted by zone name]]
        "npa": npa,
        # state -> zone indexes (sorted by zone name), every zone seen for the state in the ZIP data
        "stateZones": {s: [z(n) for n in sorted(zs)] for s, zs in sorted(loc.state_zones().items())},
        # zipPairs[i] = [state, zone index or -1 when the ZIP has no zone in the data]
        "zipPairs": pairs,
        # flat triples: first ZIP (as a number), how many consecutive ZIPs, zipPairs index
        "zipRuns": runs,
    }


def build() -> str:
    federal = _json("federal.json")
    states_file = _json("states.json")
    extras = _json("federal_extras.json")
    data = {
        "generatedBy": "scripts/build_auditor_data.py (do not edit by hand)",
        "retrieved": {
            "federal": federal.get("retrieved", ""),
            "states": states_file.get("retrieved", ""),
            "holidays": hol.holiday_data().get("retrieved", ""),
            "extras": extras.get("retrieved", ""),
        },
        "weekdays": ["mon", "tue", "wed", "thu", "fri", "sat", "sun"],
        "federal": federal,
        "states": {obj["jurisdiction"]: obj for obj in states_file["states"]},
        "extras": extras,
        "holidays": build_holidays(),
        "location": build_location(),
    }
    body = json.dumps(data, ensure_ascii=False, separators=(",", ":"))
    # U+2028/2029 are legal in JSON but worth escaping in JS source.
    body = body.replace("\u2028", "\\u2028").replace("\u2029", "\\u2029")
    return ("// GENERATED by scripts/build_auditor_data.py from src/tcpa_hours/data. Do not edit.\n"
            "// Rule values, citations and holiday dates come only from those files.\n"
            f"export const DATA = {body};\n")


def main() -> int:
    text = build()
    if "--check" in sys.argv:
        if not OUT.exists() or OUT.read_text(encoding="utf-8") != text:
            print("auditor/engine/data.js is out of date; run scripts/build_auditor_data.py")
            return 1
        print("auditor/engine/data.js is up to date")
        return 0
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(text, encoding="utf-8")
    print(f"wrote {OUT.relative_to(ROOT)} ({len(text.encode('utf-8')):,} bytes)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
