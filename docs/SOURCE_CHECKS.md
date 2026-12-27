# Source checks

`scripts/verify_sources.py` re-reads every source that the rule data cites and checks that the
quoted words are still there. It runs every night once `.github/workflows/verify-sources.yml` is
on the default branch. It never edits the rule data: it raises a flag, and a person (or a
reviewing agent) reads the source and corrects the rule.

Not legal advice. A found quote means the words are still on the page. It does not mean the rule
in this library reads them correctly, or that no other law applies.

## What it checks

Every object with a `source_url` in these four files:

- `src/tcpa_hours/data/rules/federal.json`
- `src/tcpa_hours/data/rules/states.json`
- `src/tcpa_hours/data/rules/federal_extras.json`
- `src/tcpa_hours/data/holidays.json`

Each record gets an id made of the file and the path inside it, such as
`rules/states.json#states/FL` or `rules/federal_extras.json#attempt_caps/OK`.

## Statuses

| Status | Meaning | What to do |
|---|---|---|
| `quote_found` | First successful check: every part of the stored quote is on the page. | Nothing. |
| `unchanged` | Quote found, and the page text is the same as last time. | Nothing. |
| `changed` | Quote found, but the page text differs from the last snapshot. | Skim the page: something near the rule may have been amended. |
| `quote_missing` | The page loaded and at least one part of the quote is not on it. **This is the alarm.** | Read the source. Either the law changed, the page moved, or the stored quote was never exact. Fix the rule data by hand. |
| `unreachable` | The page could not be read: HTTP error, timeout, bot check, an empty page that needs JavaScript. The reason is recorded. | Never a pass. If it lasts (see `unreachable_streak`), read the source in a browser or find another official URL. |
| `no_quote` | The record has no quote to look for. Only the page hash is tracked. | Add a quote to the record so the check means something. |
| `pdf_unparsed` | A PDF whose text could not be extracted (scanned, encrypted, unusual fonts). Only its byte hash is tracked. | Read the PDF by hand, or cite an HTML source. |

Exit code: `1` if any record is `quote_missing`, otherwise `0`. `unreachable` records are counted
and listed in the summary but do not fail the run, because a site being down for a night is not
a change in the law.

## How a quote is matched

The stored quote is split into parts, and every part must be found:

- at `|` (two provisions),
- at an ellipsis, `...` or `…` (words skipped),
- at `[...]` (words the researcher added; they are not looked for),
- and a part written as `label: "text"` contributes only the text inside the double quotes, so
  `§ 5-61-2(2): "Hours of operation means ..."` looks for the statute's words, not the label.

Before comparing, both sides are normalised: curly quotes become straight, all dashes become `-`,
`§§` becomes `§`, non-breaking and zero-width spaces are handled, whitespace is collapsed.
Each part is then tried at four levels, and the weakest level used is reported as `match_level`:

| Level | Tolerates |
|---|---|
| `exact` | Case only. |
| `tolerant` | Any whitespace and punctuation differences. |
| `loose` | Also list markers such as `(1)`, `(a)`, `3.` being present on one side only. |
| `gapped` | Also bracketed text on the page between the quote's words (a bill's struck-out words, an editor's note) and, in PDFs only, stray one- or two-digit line numbers. |

Every word and number of the quote must appear, in order, at every level. A page that says
`9 p.m.` never matches a quote that says `8 p.m.`.

For a missing part, the report gives a `similar` score: the share of the part's four-word runs
that do appear on the page. A high score (say 90%) means a small wording difference; a score near
zero means the passage is not on that page at all.

### Quotes that span two pages

Some quotes join two sections that live at different URLs. The script searches the record's
`source_url`, any URLs in the record's `sources` list, and any extra URLs listed for that record
in `verification/extra_sources.json`:

```json
{ "rules/states.json#states/RI": ["https://webserver.rilegislature.gov/Statutes/TITLE5/5-61/5-61-3.6.htm"] }
```

If part of a quote is not found and one of those pages could not be read, the record is
`unreachable` (the reason says how many parts were found), not `quote_missing`.
This file is the only hand-edited file in `verification/`.

## Text extraction

- **HTML and XML**: tags, scripts, styles and the page head are dropped; the visible text is kept.
- **JSON** (API responses): every string value is read, with any HTML inside it stripped.
- **PDF**: a small built-in reader handles ordinary text PDFs (Flate-compressed streams, literal
  and hex strings, ToUnicode maps). If the `pdftotext` program happens to be installed, its output
  is used when the built-in reader fails, and otherwise as a second reading the quote may also be
  found in. The hash always comes from the built-in text when there is one, so it is the same on
  every machine. A PDF neither can read is `pdf_unparsed`.
- A short page that looks like a bot check ("Just a moment...", "Access Denied", a CAPTCHA) or
  has almost no text is `unreachable`, with the reason.

## Fetching

One request per host at a time, a 2-second pause between requests to the same host, at most 4
hosts at once, a 30-second timeout and 2 retries (on timeouts, connection errors and HTTP 408,
425, 429, 5xx; not on 403 or 404). The User-Agent is generic and carries no name, address or
project URL. Proxy and certificate settings come from the environment; certificate checks are
never turned off. A plain `http://` URL that cannot be reached at all is tried once over
`https://` on the same host. Redirects are followed, and the final address is recorded as
`final_url` when it differs, including when the redirect target is what failed.

## State files (`verification/`)

| File | Contents |
|---|---|
| `latest.json` | The last run: counts, then one entry per record (status, reason, HTTP status, hash, match level, parts found, missing parts with similarity, previous status, unreachable streak). After a partial run it has a `note` starting with `PARTIAL`. |
| `snapshots.json` | Per URL: current text hash, first seen, last checked, last changed, the last 20 distinct hashes, last error. Per record: last status, when it was last good, when a quote went missing. |
| `CHANGELOG.md` | Dated entries, newest at the bottom. |
| `extra_sources.json` | Hand-edited: extra URLs to search for a record (see above). |

`CHANGELOG.md` gets an entry only when something happened:

- a record's status changed (moves between `quote_found`, `unchanged` and `changed` do not count
  on their own; they are the same good state),
- a quote is missing (logged on the night it goes missing and on every night it stays missing),
- a page's text hash changed,
- records were checked for the first time (one summary line).

A quiet night adds nothing. A page whose text changes on 3 of its last 5 checks (a visitor
counter, a date stamp) is marked volatile: one line says so, and its later hash-only changes are
not logged, though its status is still `changed`. If a page's hash was made by a different
extractor than last time, it is re-baselined with a note instead of being reported as changed.

## Running it

```
python3 scripts/verify_sources.py                      # full check, writes verification/
python3 scripts/verify_sources.py --only FL,TX         # some jurisdictions (US = federal)
python3 scripts/verify_sources.py --only-hosts www.ecfr.gov,le.utah.gov
python3 scripts/verify_sources.py --json               # full report as JSON
python3 scripts/verify_sources.py --max-age-days 180   # also list records retrieved long ago
python3 scripts/verify_sources.py --max-age-days 180 --no-fetch   # the age list alone
python3 scripts/verify_sources.py --offline-fixtures DIR --state-dir /tmp/state   # no network
python3 scripts/verify_sources.py --no-write           # look, but leave verification/ alone
```

`--only` and `--only-hosts` runs are partial: they refresh the records they checked in
`latest.json` and keep the rest.

`--offline-fixtures DIR` reads pages from `DIR` instead of the network. `DIR/index.json` maps
each URL to a file name, or to an object with any of `file`, `status`, `content_type`, `error`.
A URL that is not listed is `unreachable`.

Tests: `PYTHONPATH=src python3 -m unittest discover -s tests` (all offline, invented pages).

## The nightly workflow

`.github/workflows/verify-sources.yml` runs at 09:17 UTC and on manual dispatch, and only once it
is on the default branch. It restores the state from the `verification-log` branch, runs the
check with `--max-age-days 180`, and commits `latest.json`, `snapshots.json` and `CHANGELOG.md`
back to `verification-log`, so the default branch gets no nightly commits. When the script exits
1 it opens one issue titled "Rule source check: action needed", or adds a comment to it if it is
already open; when a later run is clean it closes that issue with a comment. It uses only `git`,
`gh` and the built-in token, with `contents: write` and `issues: write`.

The copies of the state files on the default branch are a starting point for the first nightly
run. After that, the current state is on `verification-log`.

## Limits

- A found quote proves the words are on the page, not that the page is the current law. Several
  sources are enrolled bills or dated code PDFs; an amendment published elsewhere will not show.
- A `no_quote` record is only watched for page changes. A changed page with no quote says
  nothing about whether the rule still holds.
- Sites that block automated readers stay `unreachable` from GitHub's runners. Those records need
  a person with a browser, or a different official URL.
- The built-in PDF reader does not handle scanned pages, encrypted files or fonts without a
  Unicode map.
