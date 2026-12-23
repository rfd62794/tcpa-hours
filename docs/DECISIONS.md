# Decisions

Judgment calls made while building this library, each with how to undo it. The rule data in
`src/tcpa_hours/data/` holds the citations; this file holds the reasoning that the data can't.
Not legal advice: these are engineering choices about how to read the law cautiously.

## How the checker reads the law

| Date | Decision | Why | How to reverse |
|---|---|---|---|
| Nov 4, 2026 | A call is cleared only if every candidate location allows it. | Area codes and ZIPs don't prove where someone is. | Change `can_call` to use one candidate. |
| Nov 4, 2026 | `autodialed=True` by default, so autodialer-only rules (CA, GA, IN, ME, NE, SD, OK's 9 a.m. start) apply when the call type is unknown. | A missing input should give the stricter answer. | Change the `autodialed` default in `can_call`. |
| Nov 4, 2026 | Unverified rules apply by default (`include_unverified=True`). | Same reason. No bundled rule is unverified now. | Change the default in `can_call`. |
| Nov 4, 2026 | Frequency caps (FL, MD, OK, OR) are reported in `notes`, not enforced. | They depend on the caller's call log, which the library doesn't have. | Add a call-log input and enforce the cap. |
| Nov 4, 2026 | Exemptions (consent, existing business relationship, nonprofits, debt collection) are not modeled. | Every call is treated as a covered solicitation. | Add exemption inputs per state. |
| Dec 3, 2026 | A day counts as a holiday if it is on the federal list or the state's list. | The calling statutes say "holiday" without a list; the union is the cautious reading. | Use only the state list in `state_holidays`. |
| Dec 3, 2026 | Both a holiday's actual date and its observed weekday are blocked. | States differ on which counts. | Drop the observed dates in `_dates_for`. |
| Dec 3, 2026 | County- or parish-only days (Mardi Gras in AL and LA) count by default. | Cautious; `local_holidays=False` leaves them out. | Change the `local_holidays` default. |

## State readings

| Date | Decision | Why | How to reverse |
|---|---|---|---|
| Dec 3, 2026 | Alabama's holiday list comes from the State Personnel Department's calendar. | Ala. Code § 1-3-8 would not load. | Replace the AL list in `holidays.json` once the code is read. |
| Dec 3, 2026 | Nebraska's holiday list is the courts' nonjudicial-day list (Neb. Rev. Stat. § 25-2221). | Nebraska has no single general holiday statute. | Replace the NE list. |
| Dec 3, 2026 | Pennsylvania's Saturday-afternoon half-holiday is not treated as a holiday. | Treating every Saturday afternoon as a holiday would block calls the law plainly allows. | Add a Saturday-afternoon entry for PA. |
| Dec 3, 2026 | Georgia marked verified from the Georgia PSC's own consumer handbook (ADAD calls barred 9 p.m. to 8 a.m. under Rule 515-12-1-.32). | The rule's own page refused automated reads. | Set GA `verified` to false in `states.json`. |
| Dec 3, 2026 | Colorado and Indiana marked verified on another agent's reading, later re-read in official sources (PR 4). | The owner accepted the agent reading; the official re-read agreed. | Set `verified` to false for each. |
| Dec 3, 2026 | Oklahoma stays marked verified on an agent's reading ("Yes (agent read)" in SOURCES.md). | The official OSCN page for § 775C.4 was blocked by a bot check; Justia's text matches the official statutes on Westlaw. | Set OK `verified` to false, or read OSCN and drop `verified_by`. |
| Dec 3, 2026 | Oklahoma autodialed calls get 9 a.m. to 8 p.m. (PR 4). | 15 O.S. § 755.1 bars ADAD calls before 9 a.m.; § 775C.4 bars solicitations after 8 p.m. The library applies both. | Remove `autodialer_windows` from the OK record. |
| Dec 23, 2026 | Utah's Juneteenth switches to the Saturday-Friday / Sunday-Monday rule from Jan 1, 2027. | H.B. 309 (2026), effective Jan 1, 2027, moves Juneteenth to the fixed-date list. | Remove the 2027 Juneteenth entry and the `until` date in the UT list. |

## Repository

| Date | Decision | Why | How to reverse |
|---|---|---|---|
| Dec 3, 2026 | MIT license, copyright "Robert Floyd Dugger (RFD IT Services)". | The owner's pick; matches his other repos. Bundled data keeps its own licenses. | Replace LICENSE. |
| Dec 3, 2026 | The repo stays private. Before it goes public it gets an audit, including a fresh look at the OK row and the employer-safety check. | Owner's rule: private first, audit before anything goes public. | Owner's call. |
