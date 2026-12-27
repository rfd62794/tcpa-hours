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
