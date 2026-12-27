#!/usr/bin/env python3
"""Score the auditor against labelled hidden logs: misses and false alarms.

A set is a folder with logs/<name>.csv, logs/<name>.meta.json, optional DNC file, and truth.csv
(log,row,category,label,basis; label violation|trap|ambiguous; row is the campaign for drop_rate).
Usage: score_holdout.py SET_DIR [--detail] [--json OUT]
"""
import argparse, collections, csv, json, subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CATS = ["hours", "holiday", "attempts", "dnc", "revocation", "drop_rate"]


def run(set_dir, meta_path):
    name = meta_path.name[: -len(".meta.json")]
    meta = json.loads(meta_path.read_text())
    cmd = ["node", str(ROOT / "auditor/cli.mjs"), str(set_dir / "logs" / f"{name}.csv"),
           "--tz", meta["exportTimezone"], "--dialing", meta.get("dialing", "unknown"), "--json"]
    if meta.get("dnc"):
        cmd += ["--dnc", str(set_dir / "logs" / Path(meta["dnc"]).name)]
    return name, json.loads(subprocess.run(cmd, capture_output=True, text=True, check=True).stdout)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("set_dir", type=Path)
    ap.add_argument("--detail", action="store_true")
    ap.add_argument("--json")
    a = ap.parse_args()
    truth = {}
    with open(a.set_dir / "truth.csv", newline="") as fh:
        for r in csv.DictReader(fh):
            log = Path(r["log"]).name
            log = log[:-4] if log.endswith(".csv") else log
            truth[(log, r["row"].strip(), r["category"])] = (r["label"], r["basis"])
    found = {}
    skipped = {}
    for meta_path in sorted((a.set_dir / "logs").glob("*.meta.json")):
        name, rep = run(a.set_dir, meta_path)
        skipped[name] = len(rep["meta"]["skipped"])
        for f in rep["findings"]:
            if f["tier"] != "notice":
                found[(name, str(f["row"]), f["category"])] = (f["tier"], f["message"])
        for f in rep["campaignFindings"]:
            found[(name, str(f["campaign"]), f["category"])] = (f["tier"], f["message"])

    table = {c: collections.Counter() for c in CATS}
    misses, alarms = [], []
    for key, (label, basis) in truth.items():
        c = table[key[2]]
        if label == "violation":
            c["planted"] += 1
            if key not in found:
                misses.append((key, basis))
                c["missed"] += 1
            else:
                c["caught_" + found[key][0]] += 1
    for key, (tier, msg) in found.items():
        label = truth.get(key, ("clean", ""))[0]
        if label in ("clean", "trap"):
            alarms.append((key, tier, label, msg, truth.get(key, ("", ""))[1]))
            table[key[2]]["false_" + tier] += 1

    cols = ["planted", "caught_likely", "caught_possible", "missed", "false_likely", "false_possible"]
    print("category    " + " ".join(f"{h:>15}" for h in cols))
    total = collections.Counter()
    for cat in CATS:
        total.update(table[cat])
        print(f"{cat:<12}" + " ".join(f"{table[cat][h]:>15}" for h in cols))
    print(f"{'TOTAL':<12}" + " ".join(f"{total[h]:>15}" for h in cols))
    print("skipped rows:", skipped)
    if a.detail:
        for kind, rows in (("MISS", [((k[2]), k, b) for k, b in misses]),
                           ("FALSE", [((k[2], t, l), k, m + " || truth: " + b) for k, t, l, m, b in alarms])):
            groups = collections.defaultdict(list)
            for g, k, text in rows:
                groups[str(g)].append((k, text))
            for g, items in sorted(groups.items()):
                print(f"\n{kind} {g}: {len(items)}")
                for k, text in items[:4]:
                    print("  ", k[:2], text[:330])
    if a.json:
        Path(a.json).write_text(json.dumps({"total": total, "by_category": table}, indent=1))


if __name__ == "__main__":
    main()
