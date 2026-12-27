#!/usr/bin/env python3
"""Write the parity fixture for the JavaScript calling-hours engine.

Seeded random cases, each answered by the Python library (tcpa_hours.can_call), so
auditor/tests/parity.test.mjs can assert that auditor/engine/hours.js gives the same
candidates and the same violations for every one of them.

Instants cover 2024-2028 and are concentrated where mistakes hide: the edges of every
calling window in the rule data, DST changes, holidays (and the days around them), and
midnight. Locations cover every area code in the bundled data, ZIPs, states and mixes
of the three, including signals that disagree.

Run:  python scripts/make_parity_cases.py [--cases N] [--seed S]
Output is deterministic for a given seed: auditor/tests/fixtures/parity.json.gz
"""
from __future__ import annotations

import argparse
import datetime as dt
import gzip
import io
import json
import random
import sys
from pathlib import Path
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "src"))

from tcpa_hours import can_call  # noqa: E402
from tcpa_hours import holidays as hol  # noqa: E402
from tcpa_hours import location as loc  # noqa: E402
from tcpa_hours.rules import federal_rule, state_rules  # noqa: E402

OUT = ROOT / "auditor" / "tests" / "fixtures" / "parity.json.gz"
UTC = dt.timezone.utc
EPOCH = dt.datetime(1970, 1, 1, tzinfo=UTC)
YEARS = range(2024, 2029)


def edge_times() -> list[dt.time]:
    """Every window start and end anywhere in the rule data, plus midnight and the DST hours."""
    out = {dt.time(0, 0), dt.time(1, 0), dt.time(2, 0), dt.time(3, 0), dt.time(12, 0)}
    for rule in [federal_rule(), *state_rules().values()]:
        tables = [rule.windows]
        if rule.autodialer_windows:
            tables.append(rule.autodialer_windows)
        for table in tables:
            for spans in table.values():
                for a, b in spans:
                    out.add(a)
                    out.add(b.replace(microsecond=0) if b != dt.time.max else dt.time(0, 0))
        for a, b in rule.holiday_windows or ():
            out.add(a)
            out.add(b if b != dt.time.max else dt.time(0, 0))
    return sorted(out)


def dst_dates() -> list[dt.date]:
    """Local dates on which US clocks change, found from the zone data itself."""
    out = set()
    for name in ("America/New_York", "America/Chicago", "America/Denver", "America/Los_Angeles",
                 "America/Anchorage", "America/Adak"):
        zone = ZoneInfo(name)
        d = dt.date(YEARS[0], 1, 1)
        prev = dt.datetime(d.year, d.month, d.day, 12, tzinfo=zone).utcoffset()
        while d.year <= YEARS[-1]:
            d += dt.timedelta(days=1)
            cur = dt.datetime(d.year, d.month, d.day, 12, tzinfo=zone).utcoffset()
            if cur != prev:
                out.add(d)
                prev = cur
    return sorted(out)


def holiday_dates() -> list[dt.date]:
    out = set()
    states = sorted(hol.holiday_data()["states"])
    for y in YEARS:
        out |= set(hol.federal_holidays(y))
        for st in states:
            out |= set(hol.state_holidays(st, y, True))
    return sorted(d for d in out if d.year in YEARS)


def to_ms(t: dt.datetime) -> int:
    delta = t.astimezone(UTC) - EPOCH
    return (delta.days * 86400 + delta.seconds) * 1000 + delta.microseconds // 1000


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--cases", type=int, default=24000)
    ap.add_argument("--seed", type=int, default=20261227)
    args = ap.parse_args()
    rng = random.Random(args.seed)

    npas = sorted(p for p in loc._npa_union() if len(p) == 3)
    us_npas = [n for n in npas if loc._npa_union()[n][1] in loc.US_JURISDICTIONS]
    by_state: dict[str, list[str]] = {}
    for n in us_npas:
        by_state.setdefault(loc._npa_union()[n][1], []).append(n)
    non_geo = sorted(loc.NON_GEOGRAPHIC_NPAS)
    zips = sorted(loc._zip_table())
    zips_by_state: dict[str, list[str]] = {}
    for z in zips:
        zips_by_state.setdefault(loc._zip_table()[z][0], []).append(z)
    states = sorted(loc.US_JURISDICTIONS)
    rule_states = sorted(state_rules())
    holiday_states = sorted(hol.holiday_data()["states"])
    special = sorted({s for s, r in state_rules().items()
                      if r.holidays_banned or r.holiday_windows or r.autodialer_windows
                      or r.autodialer_only or r.also_check_timezone
                      or any(not spans for spans in r.windows.values())})
    edges = edge_times()
    dsts = dst_dates()
    hdays = holiday_dates()
    first_day = dt.date(YEARS[0], 1, 1)
    span_days = (dt.date(YEARS[-1], 12, 31) - first_day).days + 1

    def phone_for(npa: str) -> str:
        return npa + str(rng.randint(2, 9)) + f"{rng.randint(0, 999999):06d}"

    def pick_state() -> str:
        r = rng.random()
        if r < 0.30:
            return rng.choice(special)
        if r < 0.45:
            return rng.choice(holiday_states)
        if r < 0.70:
            return rng.choice(rule_states)
        return rng.choice(states)

    def location(i: int) -> dict:
        """One case's signals. The first len(npas) cases walk every area code once."""
        if i < len(npas):
            return {"phone": phone_for(npas[i])}
        if i < len(npas) + len(non_geo):
            return {"phone": phone_for(non_geo[i - len(npas)])}
        st = pick_state()
        r = rng.random()
        if r < 0.22:      # phone alone
            return {"phone": phone_for(rng.choice(by_state.get(st) or us_npas))}
        if r < 0.36:      # ZIP alone
            return {"zip": rng.choice(zips_by_state.get(st) or zips)}
        if r < 0.50:      # state alone
            return {"state": st}
        if r < 0.72:      # all three, agreeing on the state
            out = {"state": st}
            if by_state.get(st):
                out["phone"] = phone_for(rng.choice(by_state[st]))
            if zips_by_state.get(st):
                out["zip"] = rng.choice(zips_by_state[st])
            return out
        if r < 0.92:      # mixed signals that disagree
            out = {}
            if rng.random() < 0.8:
                out["phone"] = phone_for(rng.choice(by_state.get(pick_state()) or us_npas))
            if rng.random() < 0.6:
                out["zip"] = rng.choice(zips_by_state.get(pick_state()) or zips)
            if rng.random() < 0.6 or not out:
                out["state"] = pick_state()
            return out
        if r < 0.95:      # a ZIP that is not in the data, or a military one
            z = rng.choice(zips_by_state.get(rng.choice(sorted(loc.MILITARY))) or zips) \
                if rng.random() < 0.4 else f"{rng.randint(0, 99999):05d}"
            out = {"zip": z}
            if rng.random() < 0.5:
                out["state"] = st
            return out
        if r < 0.97:      # any area code at all (Canada, Caribbean, toll-free)
            return {"phone": phone_for(rng.choice(npas + non_geo))}
        # formats the Python accepts: +1, punctuation, ZIP+4, lower-case state
        npa = rng.choice(by_state.get(st) or us_npas)
        p = phone_for(npa)
        return {"phone": rng.choice([f"+1 ({p[:3]}) {p[3:6]}-{p[6:]}", f"1{p}", f"{p[:3]}.{p[3:6]}.{p[6:]}"]),
                "zip": rng.choice(zips_by_state.get(st) or zips) + rng.choice(["", "-1234", "1234"]),
                "state": rng.choice([st.lower(), f" {st} "])}

    def instant(zones: list[str], st_hint: str | None) -> int:
        zone = ZoneInfo(rng.choice(zones)) if zones else UTC
        r = rng.random()
        if r < 0.12:      # anywhere at all
            day = first_day + dt.timedelta(days=rng.randrange(span_days))
            secs = rng.randrange(86400)
            local = dt.datetime.combine(day, dt.time(0), tzinfo=zone) + dt.timedelta(
                seconds=secs, milliseconds=rng.randrange(1000))
            return to_ms(local)
        if r < 0.42:      # a holiday, the day before or the day after
            pool = hdays
            if st_hint in holiday_states and rng.random() < 0.7:
                y = rng.choice(YEARS)
                pool = sorted(d for d in hol.state_holidays(st_hint, y, True) if d.year == y)
            day = rng.choice(pool) + dt.timedelta(days=rng.choice([0, 0, 0, 0, -1, 1]))
        elif r < 0.57:    # a DST change day or its neighbours
            day = rng.choice(dsts) + dt.timedelta(days=rng.choice([0, 0, 0, -1, 1]))
        elif r < 0.67:    # weekends, where several states close or shorten
            day = first_day + dt.timedelta(days=rng.randrange(span_days))
            day += dt.timedelta(days=(rng.choice([5, 6]) - day.weekday()) % 7)
        else:
            day = first_day + dt.timedelta(days=rng.randrange(span_days))
        edge = rng.choice(edges)
        r2 = rng.random()
        if r2 < 0.25:
            off_ms = 0
        elif r2 < 0.40:
            off_ms = rng.choice([-1, 1, -999, 999, -1000, 1000])
        elif r2 < 0.75:
            off_ms = rng.randint(-90, 90) * 1000 + rng.choice([0, 0, rng.randrange(1000)])
        else:
            off_ms = rng.randint(-75 * 60, 75 * 60) * 1000
        # Wall-clock arithmetic first, then attach the zone (fold picked at random so both
        # sides of a repeated hour are reached).
        naive = dt.datetime.combine(day, edge) + dt.timedelta(milliseconds=off_ms)
        local = naive.replace(tzinfo=zone, fold=rng.choice([0, 1]))
        return to_ms(local)

    cases = []
    stats = {"no_candidates": 0, "violating": 0, "holiday_ban": 0, "fixed": 0, "multi_candidate": 0}
    for i in range(args.cases):
        sig = location(i)
        autodialed = rng.random() < 0.6
        local_holidays = rng.random() < 0.6
        kwargs = dict(phone=sig.get("phone"), zip_code=sig.get("zip"), state=sig.get("state"),
                      autodialed=autodialed, local_holidays=local_holidays, find_next=False)
        probe = can_call(EPOCH, **kwargs)
        zones = [c.timezone for c in probe.candidates]
        hint = next((c.state for c in probe.candidates), None)
        if any(c.state == "MS" for c in probe.candidates) and rng.random() < 0.5:
            zones = ["Etc/GMT+6", "America/Chicago"]
        ts = instant(zones, hint)
        at = EPOCH + dt.timedelta(milliseconds=ts)
        res = can_call(at, **kwargs)
        cands = [[c.state, c.timezone, c.source] for c in res.candidates]
        per = [[] for _ in res.candidates]
        for v in res.violations:
            if "bars calls on holidays" in v.reason:
                kind = "holiday_ban"
            elif "names a fixed standard time" in v.reason:
                kind = "fixed"
            elif "is outside the calling hours" in v.reason:
                kind = "hours"
            else:
                raise AssertionError(v.reason)
            per[res.candidates.index(v.candidate)].append([v.rule.jurisdiction, kind, v.reason])
        if not cands:
            stats["no_candidates"] += 1
        if res.violations:
            stats["violating"] += 1
        if len(cands) > 1:
            stats["multi_candidate"] += 1
        for p in per:
            for _j, kind, _r in p:
                if kind in stats:
                    stats[kind] += 1
        cases.append({"ts": ts, **sig, "a": int(autodialed), "lh": int(local_holidays),
                      "c": cands, "v": per})

    # Reasons are kept for a sample only (they are long); the rest keep [jurisdiction, kind].
    for n, case in enumerate(cases):
        if n % 8:
            case["v"] = [[[j, k] for j, k, _r in p] for p in case["v"]]
    # Wall-clock answers for the time zone layer on its own: every zone in the location
    # data, instants near DST changes and at random, 2015-2040 (the holiday table's years).
    zone_names = sorted({tz for zs, _st in loc._npa_union().values() for tz in zs}
                        | {tz for _st, tz in loc._zip_table().values() if tz}
                        | {"Etc/GMT+6", "UTC"})
    tz_rows = []
    for _ in range(6000):
        zi = rng.randrange(len(zone_names))
        if rng.random() < 0.5:
            d = rng.choice(dsts)
            base = dt.datetime(d.year, d.month, d.day, tzinfo=UTC) + dt.timedelta(
                seconds=rng.randint(0, 36 * 3600), milliseconds=rng.randrange(1000))
        else:
            base = dt.datetime(2015, 1, 1, tzinfo=UTC) + dt.timedelta(
                seconds=rng.randrange(26 * 365 * 86400), milliseconds=rng.randrange(1000))
        local = base.astimezone(ZoneInfo(zone_names[zi]))
        tz_rows.append([to_ms(base), zi, local.strftime("%Y-%m-%dT%H:%M:%S"), local.weekday()])

    doc = {"seed": args.seed, "zones": zone_names, "tz": tz_rows, "count": len(cases), "years": [YEARS[0], YEARS[-1]],
           "note": "generated by scripts/make_parity_cases.py; answers are tcpa_hours.can_call's",
           "stats": stats, "cases": cases}
    raw = json.dumps(doc, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    buf = io.BytesIO()
    with gzip.GzipFile(filename="", fileobj=buf, mode="wb", compresslevel=9, mtime=0) as gz:
        gz.write(raw)
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_bytes(buf.getvalue())
    print(f"wrote {OUT.relative_to(ROOT)}: {len(cases):,} cases, {len(buf.getvalue()):,} bytes gz "
          f"({len(raw):,} raw); {stats}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
