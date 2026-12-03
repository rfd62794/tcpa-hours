"""US holiday dates used by state rules that ban or shorten calls on holidays.

Every state's list starts from the eleven federal holidays (5 U.S.C. 6103). For the
states whose calling rules name holidays (AL, LA, NE, PA, RI, UT), the state's own
legal holidays from ``data/holidays.json`` are added on top, each with its citation.
Taking the union is the cautious reading: a day either list calls a holiday is
treated as one.

Both the actual date and the weekday it is observed on are returned, because
states differ on which one counts and blocking both is the cautious choice.
"""
from __future__ import annotations

import datetime as _dt
import json
from functools import lru_cache
from importlib import resources


def _nth_weekday(year: int, month: int, weekday: int, n: int) -> _dt.date:
    """n-th (1-based) given weekday (Mon=0) of a month; n=-1 means the last one."""
    if n > 0:
        d = _dt.date(year, month, 1)
        d += _dt.timedelta(days=(weekday - d.weekday()) % 7)
        return d + _dt.timedelta(weeks=n - 1)
    nxt = _dt.date(year + (month == 12), month % 12 + 1, 1)
    d = nxt - _dt.timedelta(days=1)
    return d - _dt.timedelta(days=(d.weekday() - weekday) % 7)


def _observed(d: _dt.date) -> _dt.date:
    if d.weekday() == 5:
        return d - _dt.timedelta(days=1)
    if d.weekday() == 6:
        return d + _dt.timedelta(days=1)
    return d


def easter(year: int) -> _dt.date:
    """Western (Gregorian) Easter Sunday, by the anonymous Gregorian algorithm."""
    a = year % 19
    b, c = divmod(year, 100)
    d, e = divmod(b, 4)
    f = (b + 8) // 25
    g = (b - f + 1) // 3
    h = (19 * a + b - d - g + 15) % 30
    i, k = divmod(c, 4)
    l = (32 + 2 * e + 2 * i - h - k) % 7
    m = (a + 11 * h + 22 * l) // 451
    month, day = divmod(h + l - 7 * m + 114, 31)
    return _dt.date(year, month, day + 1)


def election_day(year: int) -> _dt.date:
    """First Tuesday after the first Monday in November."""
    return _nth_weekday(year, 11, 0, 1) + _dt.timedelta(days=1)


@lru_cache(maxsize=64)
def federal_holidays(year: int) -> frozenset[_dt.date]:
    """Federal holidays for ``year``, each with its observed weekday too."""
    fixed = [
        _dt.date(year, 1, 1),    # New Year's Day
        _dt.date(year, 6, 19),   # Juneteenth
        _dt.date(year, 7, 4),    # Independence Day
        _dt.date(year, 11, 11),  # Veterans Day
        _dt.date(year, 12, 25),  # Christmas Day
    ]
    floating = [
        _nth_weekday(year, 1, 0, 3),    # Martin Luther King Jr. Day
        _nth_weekday(year, 2, 0, 3),    # Washington's Birthday
        _nth_weekday(year, 5, 0, -1),   # Memorial Day
        _nth_weekday(year, 9, 0, 1),    # Labor Day
        _nth_weekday(year, 10, 0, 2),   # Columbus Day
        _nth_weekday(year, 11, 3, 4),   # Thanksgiving Day
    ]
    days = set(floating)
    for d in fixed:
        days.add(d)
        days.add(_observed(d))
    # New Year's Day of next year observed on Dec 31 of this year.
    nxt = _dt.date(year + 1, 1, 1)
    if _observed(nxt).year == year:
        days.add(_observed(nxt))
    return frozenset(days)


# ---- state lists -----------------------------------------------------------------

@lru_cache(maxsize=1)
def holiday_data() -> dict:
    """The bundled state holiday lists, as parsed JSON."""
    with resources.files("tcpa_hours").joinpath("data", "holidays.json").open("r", encoding="utf-8") as fh:
        return json.load(fh)


def _shift(d: _dt.date, mode: str) -> list[_dt.date]:
    """Dates a holiday is observed on besides ``d`` itself, under a state's rule."""
    wd = d.weekday()
    if mode == "sat_fri_sun_mon":
        return [_observed(d)] if wd >= 5 else []
    if mode == "sun_mon":
        return [d + _dt.timedelta(days=1)] if wd == 6 else []
    if mode == "weekend_mon":
        return [d + _dt.timedelta(days=7 - wd)] if wd >= 5 else []
    if mode == "juneteenth_ut":
        # Utah Code 63G-1-301(2)(c)-(d): Tue-Fri -> preceding Monday; Sat/Sun -> following Monday.
        if 1 <= wd <= 4:
            return [d - _dt.timedelta(days=wd)]
        if wd >= 5:
            return [d + _dt.timedelta(days=7 - wd)]
        return []
    if mode in ("none", ""):
        return []
    raise ValueError(f"unknown observance rule {mode!r}")


def _dates_for(h: dict, year: int, default_observed: str) -> list[_dt.date]:
    if "fixed" in h:
        m, day = h["fixed"]
        base = _dt.date(year, m, day)
    elif "nth" in h:
        month, weekday, n, *rest = h["nth"]
        base = _nth_weekday(year, month, weekday, n) + _dt.timedelta(days=rest[0] if rest else 0)
    elif "easter" in h:
        base = easter(year) + _dt.timedelta(days=h["easter"])
    elif "election" in h:
        if h["election"] == "even" and year % 2:
            return []
        base = election_day(year)
    else:
        raise ValueError(f"holiday {h.get('name')!r} has no date rule")
    if h.get("from") and base < _dt.date.fromisoformat(h["from"]):
        return []
    if h.get("until") and base > _dt.date.fromisoformat(h["until"]):
        return []
    return [base] + _shift(base, h.get("observed", default_observed))


@lru_cache(maxsize=512)
def state_holiday_names(state: str, year: int, local: bool = True) -> dict[_dt.date, tuple[str, ...]]:
    """The state's own legal holidays for ``year`` (actual and observed dates), by name.

    Empty for states without a bundled list. ``local=False`` leaves out days that
    only some counties or parishes observe. A holiday's observed date can fall in
    the neighboring year (Jan 1 on a Saturday is observed Dec 31), so the lists for
    ``year - 1`` and ``year + 1`` are consulted too.
    """
    rec = holiday_data()["states"].get(state.upper()) if state else None
    if not rec:
        return {}
    out: dict[_dt.date, list[str]] = {}
    for y in (year - 1, year, year + 1):
        for h in rec["holidays"]:
            if h.get("local") and not local:
                continue
            for d in _dates_for(h, y, rec.get("observed", "none")):
                if d.year == year:
                    label = h["name"] if d == _dates_for(h, y, "none")[0] else f"{h['name']} (observed)"
                    out.setdefault(d, []).append(label)
    return {d: tuple(v) for d, v in sorted(out.items())}


def state_holidays(state: str | None, year: int, local: bool = True) -> frozenset[_dt.date]:
    """Federal holidays plus the state's own list (if bundled) for ``year``."""
    days = set(federal_holidays(year))
    if state:
        days |= set(state_holiday_names(state, year, local))
    return frozenset(days)


def is_holiday(d: _dt.date, extra: frozenset[_dt.date] | set[_dt.date] = frozenset(),
               state: str | None = None, local: bool = True) -> bool:
    """True if ``d`` is a federal holiday, one of ``state``'s holidays, or in ``extra``."""
    return d in extra or d in state_holidays(state, d.year, local)


def holiday_label(d: _dt.date, state: str | None = None, local: bool = True) -> str:
    """A short name for why ``d`` counts as a holiday, for messages."""
    names = list(state_holiday_names(state, d.year, local).get(d, ())) if state else []
    if d in federal_holidays(d.year) and not names:
        names.append("a federal holiday")
    return " / ".join(names) or "a holiday"
