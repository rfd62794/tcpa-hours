"""Command line: python -m tcpa_hours --phone 208-555-0100 [--zip 83814] [--at 2026-11-04T15:30Z]"""
import argparse
import datetime as dt
import json
import sys

from .check import can_call
from .holidays import holiday_data, state_holiday_names


def main(argv=None):
    ap = argparse.ArgumentParser(prog="tcpa_hours", description="Is a telephone solicitation to this lead inside calling hours? Not legal advice.")
    ap.add_argument("--phone")
    ap.add_argument("--zip", dest="zip_code")
    ap.add_argument("--state")
    ap.add_argument("--timezone")
    ap.add_argument("--at", help="ISO 8601 time with offset, e.g. 2026-11-04T15:30Z (default: now)")
    ap.add_argument("--use-exchange", action="store_true", help="narrow by NPA-NXX instead of whole area code")
    ap.add_argument("--skip-unverified", action="store_true", help="do not apply unverified state rules")
    ap.add_argument("--not-autodialed", action="store_true", help="call is dialed by hand with a live agent; skip autodialer-only state rules")
    ap.add_argument("--emergency", action="append", default=[], help="state under a declared emergency (repeatable)")
    ap.add_argument("--no-local-holidays", action="store_true", help="skip holidays only some counties or parishes keep")
    ap.add_argument("--list-holidays", metavar="STATE", help="print the state's bundled holiday list for --year and exit")
    ap.add_argument("--year", type=int, help="year for --list-holidays (default: this year)")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args(argv)
    if a.list_holidays:
        st = a.list_holidays.upper()
        rec = holiday_data()["states"].get(st)
        if not rec:
            print(f"{st}: no state holiday list bundled; federal holidays apply where a rule names holidays")
            return 0
        year = a.year or dt.date.today().year
        days = state_holiday_names(st, year, not a.no_local_holidays)
        if a.json:
            print(json.dumps({"state": st, "year": year, "citation": rec["citation"],
                              "holidays": {d.isoformat(): list(n) for d, n in days.items()}}, indent=2))
        else:
            print(f"{rec['name']} {year} ({rec['citation']}), plus federal holidays:")
            for d, names in days.items():
                print(f"  {d:%a %Y-%m-%d}  {'; '.join(names)}")
        return 0
    at = None
    if a.at:
        at = dt.datetime.fromisoformat(a.at.replace("Z", "+00:00"))
    r = can_call(at, phone=a.phone, zip_code=a.zip_code, state=a.state, timezone=a.timezone,
                 use_exchange=a.use_exchange, include_unverified=not a.skip_unverified,
                 autodialed=not a.not_autodialed,
                 emergency_states=set(a.emergency), local_holidays=not a.no_local_holidays)
    out = {
        "allowed": r.allowed,
        "at": r.at.isoformat(),
        "next_allowed": r.next_allowed.isoformat() if r.next_allowed else None,
        "candidates": [{"state": c.state, "timezone": c.timezone, "source": c.source} for c in r.candidates],
        "reasons": r.reasons,
        "rules": [{"name": x.name, "citation": x.citation, "verified": x.verified} for x in r.rules_applied],
        "notes": r.notes,
    }
    if a.json:
        print(json.dumps(out, indent=2))
    else:
        print("ALLOWED" if r.allowed else "NOT ALLOWED", "at", out["at"])
        if not r.allowed and out["next_allowed"]:
            print("next allowed:", out["next_allowed"])
        for x in out["reasons"] + out["notes"]:
            print(" -", x)
    return 0 if r.allowed else 1


if __name__ == "__main__":
    sys.exit(main())
