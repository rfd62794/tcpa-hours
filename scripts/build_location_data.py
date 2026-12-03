#!/usr/bin/env python3
"""Rebuild the bundled location data files from their public upstream sources.

Usage:
    python scripts/build_location_data.py --libphonenumber DIR --zipcodes-json FILE

Inputs (download them yourself; nothing is fetched by this script):
  * libphonenumber (Apache-2.0), files resources/timezones/map_data.txt and
    resources/geocoding/en/1.txt  -> phone prefix to time zones and US state.
  * zipcodes Python package 1.2.0 (MIT), file zipcodes/zips.json.bz2
    -> ZIP code to state and IANA time zone.

Outputs, in src/tcpa_hours/data/:
  * phone_prefixes.csv : prefix,timezones(;-joined),state  (country code 1 only)
  * zips.csv.gz        : zip,state,timezone
"""
import argparse
import bz2
import collections
import csv
import gzip
import io
import json
import os
import re

STATE_NAMES = {
    "Alabama": "AL", "Alaska": "AK", "Arizona": "AZ", "Arkansas": "AR", "California": "CA",
    "Colorado": "CO", "Connecticut": "CT", "Delaware": "DE", "Washington D.C.": "DC",
    "District of Columbia": "DC", "Florida": "FL", "Georgia": "GA", "Hawaii": "HI",
    "Idaho": "ID", "Illinois": "IL", "Indiana": "IN", "Iowa": "IA", "Kansas": "KS",
    "Kentucky": "KY", "Louisiana": "LA", "Maine": "ME", "Maryland": "MD",
    "Massachusetts": "MA", "Michigan": "MI", "Minnesota": "MN", "Mississippi": "MS",
    "Missouri": "MO", "Montana": "MT", "Nebraska": "NE", "Nevada": "NV",
    "New Hampshire": "NH", "New Jersey": "NJ", "New Mexico": "NM", "New York": "NY",
    "North Carolina": "NC", "North Dakota": "ND", "Ohio": "OH", "Oklahoma": "OK",
    "Oregon": "OR", "Pennsylvania": "PA", "Rhode Island": "RI", "South Carolina": "SC",
    "South Dakota": "SD", "Tennessee": "TN", "Texas": "TX", "Utah": "UT", "Vermont": "VT",
    "Virginia": "VA", "Washington State": "WA", "Washington": "WA", "West Virginia": "WV",
    "Wisconsin": "WI", "Wyoming": "WY", "Puerto Rico": "PR",
    "U.S. Virgin Islands": "VI", "Guam": "GU", "Northern Mariana Islands": "MP",
    "American Samoa": "AS",
}
US_CODES = set(STATE_NAMES.values())
TERRITORY_TZ = {
    "America/Puerto_Rico": "PR", "America/St_Thomas": "VI", "Pacific/Guam": "GU",
    "Pacific/Saipan": "MP", "Pacific/Pago_Pago": "AS",
}


def state_of(desc):
    desc = desc.strip()
    if desc in STATE_NAMES:
        return STATE_NAMES[desc]
    m = re.search(r",\s*([A-Z]{2})$", desc)
    if m and m.group(1) in US_CODES:
        return m.group(1)
    return None


def read_pipe(path):
    with open(path, encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if not line or line.startswith("#") or "|" not in line:
                continue
            k, v = line.split("|", 1)
            if k.startswith("1"):
                yield k[1:], v


def build_phone(lpn_dir, out):
    tz = dict(read_pipe(os.path.join(lpn_dir, "resources/timezones/map_data.txt")))
    geo = dict(read_pipe(os.path.join(lpn_dir, "resources/geocoding/en/1.txt")))
    npa_states = collections.defaultdict(collections.Counter)
    for k, v in geo.items():
        s = state_of(v)
        if s:
            npa_states[k[:3]][s] += 1 if len(k) > 3 else 1000
    rows = []
    for prefix, zones in sorted(tz.items()):
        npa = prefix[:3]
        zone_list = zones.split("&")
        state = ""
        if npa_states.get(npa):
            state = npa_states[npa].most_common(1)[0][0]
        elif len(zone_list) == 1 and zone_list[0] in TERRITORY_TZ:
            state = TERRITORY_TZ[zone_list[0]]
        rows.append((prefix, ";".join(zone_list), state))
    with open(out, "w", newline="", encoding="utf-8") as fh:
        w = csv.writer(fh)
        w.writerow(["prefix", "timezones", "state"])
        w.writerows(rows)
    return len(rows)


def build_zips(zip_json_bz2, out):
    data = json.loads(bz2.open(zip_json_bz2).read())
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(["zip", "state", "timezone"])
    n = 0
    for z in sorted(data, key=lambda r: r["zip_code"]):
        tzname = z.get("timezone") or ""
        if "/" not in tzname:  # a few upstream rows hold a city name or nothing
            tzname = ""
        w.writerow([z["zip_code"], z["state"], tzname])
        n += 1
    with gzip.open(out, "wt", encoding="utf-8", newline="") as fh:
        fh.write(buf.getvalue())
    return n


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--libphonenumber", required=True)
    ap.add_argument("--zipcodes-json", required=True)
    ap.add_argument("--out", default=os.path.join(os.path.dirname(__file__), "..", "src", "tcpa_hours", "data"))
    a = ap.parse_args()
    print("phone prefixes:", build_phone(a.libphonenumber, os.path.join(a.out, "phone_prefixes.csv")))
    print("zips:", build_zips(a.zipcodes_json, os.path.join(a.out, "zips.csv.gz")))
