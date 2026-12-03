"""Command line: python -m tcpa_hours --phone 208-555-0100 [--zip 83814] [--at 2026-11-04T15:30Z]"""
import argparse
import datetime as dt
import json
import sys

from .check import can_call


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
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args(argv)
    at = None
    if a.at:
        at = dt.datetime.fromisoformat(a.at.replace("Z", "+00:00"))
    r = can_call(at, phone=a.phone, zip_code=a.zip_code, state=a.state, timezone=a.timezone,
                 use_exchange=a.use_exchange, include_unverified=not a.skip_unverified,
                 autodialed=not a.not_autodialed,
                 emergency_states=set(a.emergency))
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
