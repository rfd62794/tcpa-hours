"""Load calling-hour rules from the bundled JSON data files."""
from __future__ import annotations

import datetime as _dt
import json
from dataclasses import dataclass, field
from functools import lru_cache
from importlib import resources

DAYS = ("mon", "tue", "wed", "thu", "fri", "sat", "sun")


def _t(s: str) -> _dt.time:
    if s == "24:00":
        return _dt.time.max
    h, m = s.split(":")
    return _dt.time(int(h), int(m))


@dataclass(frozen=True)
class Rule:
    jurisdiction: str              # "US" for federal, else a state code
    name: str
    citation: str
    source_url: str
    retrieved: str
    verified: bool
    # weekday index (Mon=0) -> list of (start, end) local times; end is exclusive.
    windows: dict[int, tuple[tuple[_dt.time, _dt.time], ...]]
    holidays_banned: bool = False
    # If set, on holidays these spans replace the weekday's windows (e.g. Nebraska 1-9 pm).
    holiday_windows: tuple[tuple[_dt.time, _dt.time], ...] | None = None
    # True when the state rule only reaches calls made with an autodialer or
    # prerecorded message device.
    autodialer_only: bool = False
    # Stricter spans that replace ``windows`` for autodialed/prerecorded calls (e.g. Illinois).
    autodialer_windows: dict[int, tuple[tuple[_dt.time, _dt.time], ...]] | None = None
    # A fixed zone the window must ALSO be met in (e.g. Mississippi's "Central Standard Time").
    also_check_timezone: str | None = None
    effective: str | None = None
    emergency_banned: bool = False
    frequency_cap: str | None = None
    applies_to: str = ""
    notes: str = ""
    # The rule as it stood before ``previous_before``, for calls made earlier than that date.
    previous: "Rule | None" = None
    previous_before: _dt.date | None = None
    extra: dict = field(default_factory=dict, compare=False, hash=False)

    def on(self, day: _dt.date) -> "Rule":
        """The version of this rule in force on ``day``."""
        if self.previous is not None and day < self.previous_before:
            return self.previous
        return self

    def spans(self, weekday: int, holiday: bool = False, autodialed: bool = False):
        if holiday and self.holiday_windows is not None:
            return self.holiday_windows
        if autodialed and self.autodialer_windows is not None:
            return self.autodialer_windows.get(weekday, ())
        return self.windows.get(weekday, ())

    def allows(self, local: _dt.datetime, holiday: bool = False, autodialed: bool = False) -> bool:
        t = local.time().replace(tzinfo=None)
        return any(start <= t < end for start, end in self.spans(local.weekday(), holiday, autodialed))

    def window_starts(self, weekday: int, holiday: bool = False, autodialed: bool = False) -> list[_dt.time]:
        return [start for start, _ in self.spans(weekday, holiday, autodialed)]


def _week(spec: dict | None) -> dict[int, tuple[tuple[_dt.time, _dt.time], ...]]:
    return {i: tuple((_t(a), _t(b)) for a, b in (spec or {}).get(day, [])) for i, day in enumerate(DAYS)}


def _rule_from(obj: dict) -> Rule:
    prior = obj.get("previous")
    previous = previous_before = None
    if prior:
        base = {k: v for k, v in obj.items() if k not in ("previous", "effective")}
        previous = _rule_from({**base, **{k: v for k, v in prior.items() if k != "before"}})
        previous_before = _dt.date.fromisoformat(prior["before"])
    windows = _week(obj.get("windows"))
    return Rule(
        jurisdiction=obj["jurisdiction"],
        name=obj.get("name", obj["jurisdiction"]),
        citation=obj.get("citation", ""),
        source_url=obj.get("source_url", ""),
        retrieved=obj.get("retrieved", ""),
        verified=bool(obj.get("verified", False)),
        windows=windows,
        holidays_banned=bool(obj.get("holidays_banned", False)),
        holiday_windows=(tuple((_t(a), _t(b)) for a, b in obj["holiday_windows"])
                         if obj.get("holiday_windows") is not None else None),
        autodialer_only=bool(obj.get("autodialer_only", False)),
        autodialer_windows=_week(obj["autodialer_windows"]) if obj.get("autodialer_windows") else None,
        also_check_timezone=obj.get("also_check_timezone"),
        effective=obj.get("effective"),
        emergency_banned=bool(obj.get("emergency_banned", False)),
        frequency_cap=obj.get("frequency_cap"),
        applies_to=obj.get("applies_to", ""),
        notes=obj.get("notes", ""),
        previous=previous,
        previous_before=previous_before,
        extra={k: v for k, v in obj.items() if k not in Rule.__dataclass_fields__},
    )


def _load(name: str):
    with resources.files("tcpa_hours").joinpath("data", "rules", name).open("r", encoding="utf-8") as fh:
        return json.load(fh)


@lru_cache(maxsize=1)
def federal_rule() -> Rule:
    return _rule_from(_load("federal.json"))


@lru_cache(maxsize=1)
def state_rules() -> dict[str, Rule]:
    """State rules that restrict hours or days. States with none are absent."""
    out = {}
    for obj in _load("states.json")["states"]:
        if obj.get("has_state_hours"):
            out[obj["jurisdiction"]] = _rule_from(obj)
    return out


@lru_cache(maxsize=1)
def state_records() -> dict[str, dict]:
    """Every researched state record, including ones with no state-specific hours."""
    return {obj["jurisdiction"]: obj for obj in _load("states.json")["states"]}
