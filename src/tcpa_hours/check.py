"""The main check: may a telephone solicitation be placed to this lead right now?"""
from __future__ import annotations

import datetime as _dt
from dataclasses import dataclass, field
from zoneinfo import ZoneInfo

from . import location as loc
from .holidays import holiday_label, is_holiday
from .rules import Rule, federal_rule, state_rules

UTC = _dt.timezone.utc


@dataclass(frozen=True)
class Violation:
    candidate: loc.Candidate
    rule: Rule
    reason: str


@dataclass
class CallCheck:
    """Result of :func:`can_call`.

    ``allowed`` is True only when the call is inside every applicable window for
    every place the lead might be. ``next_allowed`` is the earliest UTC instant at
    or after ``at`` when that becomes true (None if nothing found in the search
    horizon or the location is unknown).
    """

    allowed: bool
    at: _dt.datetime
    candidates: list[loc.Candidate]
    violations: list[Violation] = field(default_factory=list)
    rules_applied: list[Rule] = field(default_factory=list)
    next_allowed: _dt.datetime | None = None
    notes: list[str] = field(default_factory=list)

    @property
    def reasons(self) -> list[str]:
        return [v.reason for v in self.violations]

    @property
    def unverified_rules(self) -> list[Rule]:
        return [r for r in self.rules_applied if not r.verified]

    def __bool__(self) -> bool:
        return self.allowed


def _rules_for(state: str | None, include_unverified: bool, autodialed: bool) -> list[Rule]:
    rules = [federal_rule()]
    r = state_rules().get(state) if state else None
    if r is not None and (r.verified or include_unverified) and (autodialed or not r.autodialer_only):
        rules.append(r)
    return rules


def _evaluate(at: _dt.datetime, cand: loc.Candidate, rules: list[Rule],
              emergency_states: frozenset[str], extra_holidays: frozenset[_dt.date],
              autodialed: bool = True, local_holidays: bool = True) -> list[Violation]:
    local = at.astimezone(ZoneInfo(cand.timezone))
    out = []
    where = f"{cand.state or '??'} ({cand.timezone}, from {cand.source})"
    today_is_holiday = is_holiday(local.date(), extra_holidays, cand.state, local_holidays)
    for rule in rules:
        rule = rule.on(local.date())
        holiday = rule.holiday_windows is not None and today_is_holiday
        if not rule.allows(local, holiday, autodialed):
            out.append(Violation(cand, rule, f"{local:%a %H:%M} local time in {where} is outside "
                                             f"the calling hours of {rule.citation or rule.name}"))
        elif rule.also_check_timezone:
            fixed = at.astimezone(ZoneInfo(rule.also_check_timezone))
            if not rule.allows(fixed, holiday, autodialed):
                out.append(Violation(cand, rule, f"{fixed:%a %H:%M} in {rule.also_check_timezone} is outside "
                                                 f"the calling hours of {rule.citation or rule.name}, "
                                                 f"which names a fixed standard time"))
        if rule.holidays_banned and today_is_holiday:
            label = ("a holiday you listed" if local.date() in extra_holidays
                     else holiday_label(local.date(), cand.state, local_holidays))
            out.append(Violation(cand, rule, f"{local:%Y-%m-%d} is a holiday ({label}) in {where}; "
                                             f"{rule.citation or rule.name} bars calls on holidays"))
        if rule.emergency_banned and cand.state in emergency_states:
            out.append(Violation(cand, rule, f"{cand.state} is under a declared emergency; "
                                             f"{rule.citation or rule.name} bars calls then"))
    return out


def _next_allowed(at, cands, rules_by_cand, emergency_states, extra_holidays, horizon_days, autodialed,
                  local_holidays=True):
    """Earliest instant >= at allowed for all candidates.

    The allowed set is an intersection of local-time windows, so it always opens
    at the start of some candidate's window. Only those instants need testing.
    """
    instants = {at}
    for cand in cands:
        for rule in rules_by_cand[cand]:
            zones = [cand.timezone] + ([rule.also_check_timezone] if rule.also_check_timezone else [])
            for zname in zones:
                zone = ZoneInfo(zname)
                day0 = at.astimezone(zone).date()
                for offset in range(horizon_days + 1):
                    day = day0 + _dt.timedelta(days=offset)
                    version = rule.on(day)
                    holiday = (version.holiday_windows is not None
                               and is_holiday(day, extra_holidays, cand.state, local_holidays))
                    for start in version.window_starts(day.weekday(), holiday, autodialed):
                        instants.add(_dt.datetime.combine(day, start, tzinfo=zone).astimezone(UTC))
    for t in sorted(i for i in instants if i >= at):
        if all(not _evaluate(t, c, rules_by_cand[c], emergency_states, extra_holidays, autodialed,
                             local_holidays)
               for c in cands):
            return t
    return None


def can_call(
    at: _dt.datetime | None = None,
    *,
    phone: str | None = None,
    zip_code: str | None = None,
    state: str | None = None,
    timezone: str | None = None,
    use_exchange: bool = False,
    include_unverified: bool = True,
    autodialed: bool = True,
    emergency_states: set[str] | frozenset[str] = frozenset(),
    extra_holidays: set[_dt.date] | frozenset[_dt.date] = frozenset(),
    local_holidays: bool = True,
    find_next: bool = True,
    horizon_days: int = 10,
) -> CallCheck:
    """Check whether a telephone solicitation may be placed at ``at``.

    Give any mix of ``phone``, ``zip_code``, ``state`` and ``timezone``. Every
    place they point to becomes a candidate, and the call is allowed only if it
    is allowed for all of them (the cautious reading when signals disagree).

    ``at`` must be timezone-aware; it defaults to now. ``include_unverified``
    applies state rules the bundled research could not confirm (default True,
    the cautious choice). ``autodialed=False`` skips state rules that only reach
    autodialed or prerecorded calls; the default assumes they apply. ``emergency_states`` lists states currently under a
    declared emergency, since this library cannot know that by itself.
    Holidays are the federal ones plus the bundled list for states whose rules name
    holidays (AL, LA, NE, PA, RI, UT); ``extra_holidays`` adds more dates.
    ``local_holidays=False`` leaves out days only some counties or parishes keep
    (Mardi Gras in Alabama and Louisiana).
    """
    if at is None:
        at = _dt.datetime.now(UTC)
    if at.tzinfo is None or at.utcoffset() is None:
        raise ValueError("'at' must be timezone-aware, e.g. datetime.now(timezone.utc)")
    at = at.astimezone(UTC)

    cands: list[loc.Candidate] = []
    notes: list[str] = []
    if phone:
        c, n = loc.from_phone(phone, use_exchange=use_exchange)
        cands += c
        notes += n
    if zip_code:
        c, n = loc.from_zip(zip_code)
        cands += c
        notes += n
    if state:
        c, n = loc.from_state(state, timezone)
        cands += c
        notes += n
    elif timezone:
        ZoneInfo(timezone)  # raises if the zone name is unknown
        c, n = loc.from_timezone(timezone)
        cands += c
        notes += n
    for c in cands:
        ZoneInfo(c.timezone)

    # Drop exact duplicates (same state and zone from different signals), keep order.
    seen, unique = set(), []
    for c in cands:
        key = (c.state, c.timezone)
        if key not in seen:
            seen.add(key)
            unique.append(c)
    cands = unique

    if not cands:
        return CallCheck(False, at, [], notes=notes + [
            "the lead's location could not be determined, so the call is not cleared"])

    emergency = frozenset(s.upper() for s in emergency_states)
    holidays = frozenset(extra_holidays)
    rules_by_cand = {c: _rules_for(c.state, include_unverified, autodialed) for c in cands}
    violations = []
    for c in cands:
        violations += _evaluate(at, c, rules_by_cand[c], emergency, holidays, autodialed, local_holidays)

    applied: list[Rule] = []
    for rules in rules_by_cand.values():
        for r in rules:
            if r not in applied:
                applied.append(r)
    for r in applied:
        if r.frequency_cap:
            notes.append(f"{r.name} also caps call frequency: {r.frequency_cap}")
        if not r.verified:
            notes.append(f"{r.name} rule is unverified; check {r.citation or 'the statute'} yourself")
    if not include_unverified:
        for c in cands:
            r = state_rules().get(c.state) if c.state else None
            if r is not None and not r.verified:
                notes.append(f"{r.name} has an unverified rule that was skipped")

    result = CallCheck(not violations, at, cands, violations, applied, notes=notes)
    if result.allowed:
        result.next_allowed = at
    elif find_next and not (emergency & {c.state for c in cands
                                          if any(r.emergency_banned for r in rules_by_cand[c])}):
        result.next_allowed = _next_allowed(at, cands, rules_by_cand, emergency, holidays,
                                            horizon_days, autodialed, local_holidays)
    return result
