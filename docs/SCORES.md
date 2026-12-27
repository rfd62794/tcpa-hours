# Hidden planted-violation scores

Each set was made by an agent barred from this repository, working from its own reading of
official sources, and checked by its own independent verifier. Scorer: `scripts/score_holdout.py`.
The logs are not committed, so builders cannot tune to them. Made-up data: these scores find
bugs and measure misses; they are not a marketing claim.

## First run of each set (engine at 5d89826, nothing tuned to either)

| Set | Planted | Caught likely | Caught possible | Missed | False likely | False possible |
|---|---|---|---|---|---|---|
| A (3 logs, 10,979 rows) | 180 | 174 | 5 | 1 | 14 | 5 |
| B (3 logs, 13,253 rows) | 122 | 121 | 1 | 0 | 0 | 14 |

- A's miss: a Sunday-evening call to South Dakota with unknown dialing mode.
- A's 14 false "likely": the Pennsylvania rule is applied to calls made before it took effect.
- A's other 5 and B's 14 false "possible": calls within 31 days of a number joining the national
  registry (4 and 14), and one Kentucky number that could be in either time zone (1).

Once a fix is made from a set's detail, that set is no longer unseen. A final claim needs a new
set.

## After fixes made from set A's detail (these sets are no longer unseen)

Dated Pennsylvania rule, South Dakota's Sunday and 9-to-9 rule, South Carolina's recorded-message
limit, and disputed readings shown as possible.

| Set | Planted | Caught likely | Caught possible | Missed | False likely | False possible |
|---|---|---|---|---|---|---|
| A | 180 | 177 | 3 | 0 | 0 | 5 |
| B | 122 | 121 | 1 | 0 | 0 | 14 |

## Statute text re-read without the rule table

Two passes of blind readers over all 52 jurisdictions: 37 matched, 9 not confirmed (AR, GA, HI,
IL, MS, NH, NM, PR, TN), 6 differed (CA and ME on time-zone wording only; MI and OK shown as
possible; SC's extra limit added and shown as possible; SD added).

## Set C: unseen, scored once at bdd40ed (2026-12-27)

3 logs, 8,368 rows, made by an agent with no access to this repository.

| Planted | Caught likely | Caught possible | Missed | False likely | False possible |
|---|---|---|---|---|---|
| 168 | 155 | 4 | 9 | 0 | 13 |

All 9 misses: Washington (RCW 80.36.390) and Connecticut (§ 42-288a) bar further calls at once after
a request to stop; the tool applied only the federal 10 business days. False "possible": 8 disputed
Oklahoma and South Carolina readings, 5 national do-not-call calls within 31 days (deliberate).

After adding the two rules (164 likely, 4 possible, 0 missed, 0 false likely, 13 false possible), set C
is no longer unseen. Set B now shows 3 "false likely" Washington calls: its maker labelled them
under the federal 10 business days only. RCW 80.36.390(7)(c) was read on the official page and
bars them, so the label, not the flag, is taken to be wrong.

## Stop-calling rules in other states (2026-12-27)

A blind sweep found more statutes barring a later call after a stop request. Added, as "possible"
because they name no processing time: AZ, AK, DE, FL, KY, MI, MO, OR, SC, VA, WV. Pennsylvania is
left out: the official site refused the re-check. Rescored (sets no longer unseen):

| Set | Planted | Caught likely | Caught possible | Missed | False likely | False possible |
|---|---|---|---|---|---|---|
| A | 180 | 177 | 3 | 0 | 0 | 5 |
| B | 122 | 121 | 1 | 0 | 3 | 22 |
| C | 168 | 164 | 4 | 0 | 0 | 17 |

The new false "possible" flags are calls inside the federal 10 business days that the set makers
labelled under federal law only. Whether these statutes allow that delay is a question for the lawyer.
