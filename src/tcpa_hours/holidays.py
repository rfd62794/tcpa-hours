"""US holiday dates used by state rules that ban calls on legal holidays.

States define "legal holiday" in their own codes, and the lists differ. This module
computes the eleven federal holidays (5 U.S.C. 6103) as a conservative common
baseline. Callers can add state-specific days with ``extra_holidays``.

Both the actual date and the weekday it is observed on (Saturday -> Friday,
Sunday -> Monday) are returned, because states differ on which one counts and
blocking both is the cautious choice.
"""
from __future__ import annotations

import datetime as _dt
from functools import lru_cache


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


def is_holiday(d: _dt.date, extra: frozenset[_dt.date] | set[_dt.date] = frozenset()) -> bool:
    return d in federal_holidays(d.year) or d in extra
