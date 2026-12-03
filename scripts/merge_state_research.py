#!/usr/bin/env python3
"""Merge research JSON files (one object per state, field "state") into
src/tcpa_hours/data/rules/states.json. Usage: merge_state_research.py OUT IN [IN ...]"""
import json
import sys

NAMES = {"AL":"Alabama","AK":"Alaska","AZ":"Arizona","AR":"Arkansas","CA":"California","CO":"Colorado","CT":"Connecticut","DE":"Delaware","DC":"District of Columbia","FL":"Florida","GA":"Georgia","HI":"Hawaii","ID":"Idaho","IL":"Illinois","IN":"Indiana","IA":"Iowa","KS":"Kansas","KY":"Kentucky","LA":"Louisiana","ME":"Maine","MD":"Maryland","MA":"Massachusetts","MI":"Michigan","MN":"Minnesota","MS":"Mississippi","MO":"Missouri","MT":"Montana","NE":"Nebraska","NV":"Nevada","NH":"New Hampshire","NJ":"New Jersey","NM":"New Mexico","NY":"New York","NC":"North Carolina","ND":"North Dakota","OH":"Ohio","OK":"Oklahoma","OR":"Oregon","PA":"Pennsylvania","RI":"Rhode Island","SC":"South Carolina","SD":"South Dakota","TN":"Tennessee","TX":"Texas","UT":"Utah","VT":"Vermont","VA":"Virginia","WA":"Washington","WV":"West Virginia","WI":"Wisconsin","WY":"Wyoming","PR":"Puerto Rico"}

out, *ins = sys.argv[1:]
states = []
for p in ins:
    for o in json.load(open(p, encoding="utf-8")):
        o = dict(o)
        o["jurisdiction"] = o.pop("state")
        o["name"] = NAMES.get(o["jurisdiction"], o["jurisdiction"])
        o.setdefault("retrieved", "2026-11-04")
        states.append(o)
states.sort(key=lambda o: o["jurisdiction"])
json.dump({"retrieved": "2026-11-04", "states": states}, open(out, "w", encoding="utf-8"), indent=2, ensure_ascii=False)
print(len(states), "states written")
