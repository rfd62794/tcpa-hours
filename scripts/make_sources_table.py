#!/usr/bin/env python3
"""Regenerate SOURCES.md from the rule data files."""
import json
import os

ROOT = os.path.join(os.path.dirname(__file__), "..")
RULES = os.path.join(ROOT, "src", "tcpa_hours", "data", "rules")
DAYS = ("mon", "tue", "wed", "thu", "fri", "sat", "sun")


def fmt_t(s):
    h, m = map(int, s.split(":"))
    suffix = "am" if h < 12 else "pm"
    h12 = h % 12 or 12
    return f"{h12}{suffix}" if m == 0 else f"{h12}:{m:02d}{suffix}"


def summary(o):
    if not o.get("has_state_hours", True) or not o.get("windows"):
        return "None beyond federal"
    w = o["windows"]
    groups = []
    for d in DAYS:
        spans = w.get(d, [])
        txt = ", ".join(f"{fmt_t(a)}-{fmt_t(b)}" for a, b in spans) or "no calls"
        if groups and groups[-1][1] == txt:
            groups[-1][0].append(d)
        else:
            groups.append(([d], txt))
    parts = []
    for days, txt in groups:
        label = days[0].title() if len(days) == 1 else f"{days[0].title()}-{days[-1].title()}"
        parts.append(f"{label} {txt}")
    out = "; ".join(parts) if len(groups) > 1 else f"Every day {groups[0][1]}"
    extras = []
    if o.get("holidays_banned"):
        extras.append("no holidays")
    if o.get("holiday_windows"):
        extras.append("holidays " + ", ".join(f"{fmt_t(a)}-{fmt_t(b)}" for a, b in o["holiday_windows"]))
    if o.get("emergency_banned"):
        extras.append("no calls in declared emergency")
    if o.get("autodialer_only"):
        extras.append("autodialed/prerecorded calls only")
    if o.get("autodialer_windows"):
        a = o["autodialer_windows"]["mon"][0]
        extras.append(f"autodialed calls {fmt_t(a[0])}-{fmt_t(a[1])}")
    if o.get("also_check_timezone"):
        extras.append("also checked in fixed Central Standard Time")
    if o.get("frequency_cap"):
        extras.append("frequency cap (info only)")
    return out + (" (" + "; ".join(extras) + ")" if extras else "")


def verified_label(o):
    if not o.get("verified"):
        return "**No**"
    return "Yes (agent read)" if o.get("verified_by") == "agent_reading" else "Yes"


def esc(s):
    return (s or "").replace("|", "\\|").replace("\n", " ")


fed = json.load(open(os.path.join(RULES, "federal.json"), encoding="utf-8"))
states = json.load(open(os.path.join(RULES, "states.json"), encoding="utf-8"))["states"]
lines = [
    "# Sources",
    "",
    "Generated from `src/tcpa_hours/data/rules/*.json` by `scripts/make_sources_table.py`.",
    "\"Verified\" means the rule was read in an official source (legislature, official code, agency).",
    "\"Yes (agent read)\" means another AI agent reported reading it and the owner accepted that reading; see the row's notes in states.json.",
    "\"No\" means it came from an unofficial copy or could not be confirmed; treat those rows as leads to check.",
    "Not legal advice. Laws change; recheck before relying on any row.",
    "",
    "| Jurisdiction | Rule in this library | Citation | Source | Verified | Retrieved |",
    "|---|---|---|---|---|---|",
    f"| Federal | Every day 8am-9pm | {esc(fed['citation'])} | [link]({fed['source_url']}) | Yes | {fed['retrieved']} |",
]
for o in states:
    lines.append(
        f"| {o['jurisdiction']} ({esc(o['name'])}) | {esc(summary(o))} | {esc(o.get('citation'))} | "
        f"[link]({o.get('source_url')}) | {verified_label(o)} | {o.get('retrieved', '')} |"
    )
hol = json.load(open(os.path.join(ROOT, "src", "tcpa_hours", "data", "holidays.json"), encoding="utf-8"))
lines += [
    "",
    "## State holiday lists",
    "",
    "Generated from `src/tcpa_hours/data/holidays.json`. Federal holidays are always added on top.",
    "",
    "| State | Holidays beyond the federal list | Citation | Source | Verified | Retrieved |",
    "|---|---|---|---|---|---|",
]
import sys  # noqa: E402
sys.path.insert(0, os.path.join(ROOT, "src"))
from tcpa_hours.holidays import _dates_for, federal_holidays  # noqa: E402


def beyond_federal(h):
    """True if the holiday falls on a non-federal date in any year 2026-2033."""
    for y in range(2026, 2034):
        base = _dates_for(h, y, "none")
        if base and base[0] not in federal_holidays(y):
            return True
    return False


for st, r in sorted(hol["states"].items()):
    extra = [h["name"] + (" (local)" if h.get("local") else "") for h in r["holidays"]
             if beyond_federal(h)]
    lines.append(
        f"| {st} ({esc(r['name'])}) | {esc(', '.join(extra)) or 'none'} | {esc(r['citation'])} | "
        f"[link]({r['source_url']}) | {'Yes' if r.get('verified') else '**No**'} | {r['retrieved']} |"
    )
open(os.path.join(ROOT, "SOURCES.md"), "w", encoding="utf-8").write("\n".join(lines) + "\n")
print(len(states) + 1, "rows")
