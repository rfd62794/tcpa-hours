"""Turn the location signals a dialer has (phone number, ZIP code, state, time zone)
into the set of (state, time zone) pairs the called party could be in.

Every signal is treated as evidence, not proof: area codes are kept when people
move, and ZIP data ages. When signals disagree, all candidates are kept and the
caller must satisfy the rules of every one of them.
"""
from __future__ import annotations

import csv
import gzip
import re
from dataclasses import dataclass
from functools import lru_cache
from importlib import resources

# Area codes that are not tied to a place (toll-free, personal, premium, etc.).
NON_GEOGRAPHIC_NPAS = frozenset(
    {"500", "521", "522", "523", "524", "525", "526", "527", "528", "529", "533",
     "544", "566", "577", "588", "600", "622", "700", "710", "800", "822", "833",
     "844", "855", "866", "877", "880", "881", "882", "888", "900"}
)

US_JURISDICTIONS = frozenset(
    "AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT "
    "NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY "
    "PR VI GU MP AS".split()
)

# Newer area codes laid over an older one, so they cover the same places. The phone data lists
# too few zones for these (or the wrong one, for 689), so each takes its zones from the older code.
OVERLAYS = {
    "364": "270",  # Kentucky, west
    "448": "850",  # Florida panhandle
    "458": "541",  # Oregon outside the Portland and Salem area
    "689": "407",  # Florida, Orlando
    "930": "812",  # Indiana, south
    "986": "208",  # Idaho
}

# Military mail codes in the ZIP data: no fixed place, so no time zone.
MILITARY = frozenset({"AA", "AE", "AP"})


@dataclass(frozen=True)
class Candidate:
    """One place the called party might be."""

    state: str | None  # two-letter code, or None when unknown
    timezone: str      # IANA zone name
    source: str        # which signal produced it: "area_code", "zip", "state", "timezone"


class LocationError(ValueError):
    """A location input could not be read."""


def _data(name: str):
    return resources.files("tcpa_hours").joinpath("data", name)


@lru_cache(maxsize=1)
def _phone_table() -> dict[str, tuple[tuple[str, ...], str]]:
    table = {}
    with _data("phone_prefixes.csv").open("r", encoding="utf-8", newline="") as fh:
        for row in csv.DictReader(fh):
            table[row["prefix"]] = (tuple(row["timezones"].split(";")), row["state"])
    return table


@lru_cache(maxsize=1)
def _npa_union() -> dict[str, tuple[frozenset[str], str]]:
    """All zones seen anywhere under each area code, with the area code's state."""
    zones: dict[str, set[str]] = {}
    states: dict[str, str] = {}
    for prefix, (tzs, state) in _phone_table().items():
        npa = prefix[:3]
        zones.setdefault(npa, set()).update(tzs)
        if state:
            states.setdefault(npa, state)
    for new, old in OVERLAYS.items():
        zones[new] = zones[old]
    return {npa: (frozenset(z), states.get(npa, "")) for npa, z in zones.items()}


@lru_cache(maxsize=1)
def _zip_table() -> dict[str, tuple[str, str]]:
    out = {}
    with _data("zips.csv.gz").open("rb") as raw, \
            gzip.open(raw, "rt", encoding="utf-8", newline="") as fh:
        for row in csv.DictReader(fh):
            out[row["zip"]] = (row["state"], row["timezone"])
    return out


@lru_cache(maxsize=1)
def state_zones() -> dict[str, frozenset[str]]:
    """Every time zone that appears for each state in the ZIP data."""
    acc: dict[str, set[str]] = {}
    for state, tz in _zip_table().values():
        if tz:
            acc.setdefault(state, set()).add(tz)
    return {s: frozenset(z) for s, z in acc.items()}


def normalize_phone(phone: str) -> str:
    """Return the 10-digit NANP number, or raise LocationError."""
    digits = re.sub(r"\D", "", phone or "")
    if len(digits) == 11 and digits.startswith("1"):
        digits = digits[1:]
    if len(digits) != 10 or digits[0] in "01" or digits[3] in "01":
        raise LocationError(f"not a valid 10-digit North American number: {phone!r}")
    return digits


def from_phone(phone: str, use_exchange: bool = False) -> tuple[list[Candidate], list[str]]:
    """Candidates from a phone number's area code.

    By default every zone that occurs anywhere in the area code is returned,
    because numbers are ported and moved. With ``use_exchange=True`` the longest
    matching NPA-NXX prefix is used instead (falling back to the whole area code).
    """
    digits = normalize_phone(phone)
    npa = digits[:3]
    notes: list[str] = []
    if npa in NON_GEOGRAPHIC_NPAS:
        return [], [f"area code {npa} is not tied to a location"]
    union = _npa_union().get(npa)
    if union is None:
        return [], [f"area code {npa} is not in the bundled data"]
    zones, state = union
    if not state or state not in US_JURISDICTIONS:
        return [], [f"area code {npa} is outside the United States; not supported"]
    if use_exchange:
        table = _phone_table()
        for n in range(10, 3, -1):
            hit = table.get(digits[:n])
            if hit:
                zones = frozenset(hit[0])
                break
    return [Candidate(state, tz, "area_code") for tz in sorted(zones)], notes


def from_zip(zip_code: str) -> tuple[list[Candidate], list[str]]:
    m = re.fullmatch(r"\s*(\d{5})(?:-?\d{4})?\s*", zip_code or "")
    if not m:
        raise LocationError(f"not a valid ZIP code: {zip_code!r}")
    hit = _zip_table().get(m.group(1))
    if hit is None:
        return [], [f"ZIP {m.group(1)} is not in the bundled data"]
    state, tz = hit
    if state in MILITARY:
        return [], [f"ZIP {m.group(1)} is a military mail code with no fixed time zone"]
    if tz:
        return [Candidate(state, tz, "zip")], []
    zones = state_zones().get(state, frozenset())
    return ([Candidate(state, z, "zip") for z in sorted(zones)],
            [f"ZIP {m.group(1)} has no time zone in the data; using every zone in {state}"])


def from_state(state: str, timezone: str | None = None) -> tuple[list[Candidate], list[str]]:
    st = (state or "").strip().upper()
    if st not in US_JURISDICTIONS:
        raise LocationError(f"unknown US state or territory code: {state!r}")
    if timezone:
        return [Candidate(st, timezone, "state")], []
    zones = state_zones().get(st, frozenset())
    return [Candidate(st, z, "state") for z in sorted(zones)], []


def from_timezone(timezone: str) -> tuple[list[Candidate], list[str]]:
    """A zone with no state: every state that has that zone is a candidate."""
    states = sorted(s for s, z in state_zones().items() if timezone in z and s in US_JURISDICTIONS)
    if not states:
        return [Candidate(None, timezone, "timezone")], [
            f"no US state uses {timezone}; only federal rules can apply"]
    return ([Candidate(s, timezone, "timezone") for s in states],
            ["time zone given without a state; checking every state that uses it"])
