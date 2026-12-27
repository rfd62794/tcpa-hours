# federal_extras.json: source notes (2026-12-27)

Engineering notes, not legal advice. No entry has been reviewed by a lawyer.
"Verified" means the operative words were read on an official government page on
2026-12-27, not that the reading is legally settled.

## Sources read

| What | URL | Edition |
|---|---|---|
| 47 CFR 64.1200 | `https://www.ecfr.gov/api/versioner/v1/full/<date>/title-47.xml?part=64&section=64.1200` | versions dated 2025-04-10, 2025-04-11, 2026-10-25, 2026-10-26, 2026-11-24, 2026-11-25, 2026-12-18 (latest; title 47 current through 2026-12-22) |
| 16 CFR 310.4 | `https://www.ecfr.gov/api/versioner/v1/full/2026-12-01/title-16.xml?part=310&section=310.4` | title 16 last amended 2026-11-18 |
| 47 U.S.C. 227 | `https://www.govinfo.gov/content/pkg/USCODE-2024-title47/html/USCODE-2024-title47-chap5-subchapII-partI-sec227.htm` | U.S. Code 2024 edition |
| 2026 revocation rule | `https://www.govinfo.gov/content/pkg/FR-2026-10-26/html/2026-21821.htm` | 91 FR 67214-67219, FCC 26-67 |
| Fla. Stat. 501.616 | `https://www.leg.state.fl.us/statutes/index.cfm?App_mode=Display_Statute&URL=0500-0599/0501/Sections/0501.616.html` | "The 2026 Florida Statutes" |
| Md. Com. Law 14-4501, 14-4502 | `https://mgaleg.maryland.gov/mgawebsite/Laws/StatuteText?article=gcl&section=14-4502&enactments=false` | current |
| Okla. HB 3168 (2022) enrolled | `https://oklegislature.gov/cf_pdf/2021-22%20ENR/hB/HB3168%20ENR.PDF` | as enacted, not current code |
| ORS ch. 646, 646A | `https://www.oregonlegislature.gov/bills_laws/ors/ors646.html`, `.../ors646A.html` | 2025 Edition |
| 10 M.R.S. 1498 | www.mainelegislature.org | NOT reachable (proxy refuses host) |

Access notes:

- The eCFR API answers 406 unless the request allows compression
  (`curl --compressed` / `Accept-Encoding: gzip`). `https://www.ecfr.gov/current/...`
  and federalregister.gov full-text URLs redirect to an `unblock.` bot-check host
  that the proxy refuses. `scripts/verify_sources.py` sends no `Accept-Encoding`,
  so it reports the four eCFR-sourced records as `unreachable` (not a failure,
  but they are not re-checked nightly until the fetcher sends that header and
  gunzips). The stored quotes were checked offline against the downloaded text
  with the verifier's own `split_quote`/`squash`: all fragments match.
- law.justia.com answers 403 (bot check). www.oscn.net and
  www.mainelegislature.org are refused by the proxy.

## 1. National do-not-call: 47 CFR 64.1200(c)(2); 16 CFR 310.4(b)(1)(iii)(B), (b)(3)(iv)

`grace_days: 31`, verified.

The prohibition has no grace period. 31 days is an element of the safe harbor
in (c)(2)(i): the caller must show error plus written procedures, training, an
internal list, and "(D) ... employing a version of the national do-not-call
registry obtained from the administrator of the registry no more than 31 days
prior to the date any call is made, and maintains records documenting this
process." The FTC safe harbor (310.4(b)(3)(iv)) uses the same "no more than
thirty-one (31) days prior to the date any call is made".

The 31 days runs from the date the caller obtained its registry copy, which a
dialer log does not show. The field name `grace_days` invites the wrong
reading; the tool's wording should say "safe-harbor registry version age".

"Telephone solicitation" (64.1200(f)(15)) excludes calls with prior express
invitation or permission, calls to a person with an established business
relationship, and tax-exempt nonprofit calls. None of those is visible in a log.

## 2. Company-specific do-not-call: 47 CFR 64.1200(d)(3)

`business_days: 10`, verified. In force since 2025-04-11.

- eCFR 2025-04-10: "This period may not exceed 30 days from the date of such request."
- eCFR 2025-04-11 onward: "This period may not exceed ten (10) business days
  from the receipt of such request."
- eCFR editorial note in the 2025-04-10 version: amendment published 89 FR
  15762, Mar. 5, 2024, "made effective April 11, 2025, at 89 FR 82518, Oct. 11, 2024".

Added `previous_days: 30` and `effective: 2025-04-11`. Calls before that date
need the 30-calendar-day limit. "Business days" is not defined in the rule.
"Within a reasonable time" means the outer limit is not a safe period.

## 3. Revocation of consent: 47 CFR 64.1200(a)(10), (a)(11), (a)(12)

`business_days: 10`, verified. The deadline is unchanged since 2025-04-11.

Timeline from the eCFR versions:

- to 2025-04-10: "(10)-(11) [Reserved]".
- 2025-04-11 to 2026-11-24 (2024 rule, FR Doc. 2024-04587): revoke "by using
  any reasonable method"; three listed methods are "a reasonable means per se";
  "that consent is considered definitively revoked and the caller may not send
  additional robocalls and robotexts"; callers "may not designate an exclusive
  means to request revocation of consent"; "honored within a reasonable time not
  to exceed ten business days from receipt of such request".
- 2026-10-26: only an editorial link to the pending amendment was added.
- 2026-11-25 onward (91 FR 67214, FR Doc. 2026-21821, FCC 26-67, adopted
  2026-09-30): the text now in the JSON `quote`.

What changed on 2026-11-25:

1. A caller "may designate" one or more of three methods (key-press/voice
   opt-out on a call; reply text with a standardized word; a designated website
   or phone number) "as the exclusive means to revoke consent", if it "clearly
   and conspicuously disclose[s] the designated method ... on the call or in the
   text". Such a caller "is not required to process revocation requests made by
   any other means". Callers that designate nothing "must process revocation
   requests made by any reasonable means" ((a)(11)).
2. "Revoke all" replaced by category scope: an informational-message revocation
   may be read "as applying only to the specific category of informational
   robocalls and text messages to which the revocation was directed"; but
   "Revocation requests made in response to calls or text messages that contain
   an advertisement or constitute telemarketing revoke consent to all future
   calls or text messages containing an advertisement or constitute
   telemarketing from that caller."
3. (a)(12): confirmation text no longer must be "the only additional message".
4. Unrelated: fraud-alert exemption (a)(9)(iii)(A) widened to numbers "obtained
   from a reliable source".

Coverage: consent "to receive calls or text messages made pursuant to
paragraphs (a)(1) through (3) and (c)(2)". That is autodialed or
artificial/prerecorded calls and texts needing consent, plus written permission
to call registry numbers. It is not all telemarketing. A live, manually dialed
sales call to an unregistered number is governed by (d)(3), not (a)(10); both
have the same 10-business-day outer limit, so for telemarketing logs the test
is the same either way, but the citation and the damages theory differ.

Waivers and pending items:

- The Federal Register document states that the 2026 amendment will "supersede
  the delayed effective date of the relevant portion of that rule that was
  previously extended to January 31, 2027". So the "revoke all" portion of the
  2024 rule was never in effect before being replaced. The bureau waiver orders
  themselves were not read; that sentence is the only official text relied on.
- The FCC declined a request to delay the effective date up to 12 months.
- Pending: a Further Notice (published separately, not read) on whether to
  require "a one-step means to revoke consent to all future robocalls"; and a
  delegated plain-language reorganisation of 64.1200 with no substantive change
  (section numbering may move, which would break stored quotes/citations).

Tool consequences: for marketing calls or texts more than 10 business days
after an opt-out, "likely" is supportable only when the log shows the opt-out
arrived by a method the caller had to honor and the later contact was
marketing. From 2026-11-25 an opt-out by a non-designated channel (email,
voicemail, free-text reply) may lawfully be ignored by a caller that designated
and disclosed an exclusive method: downgrade to "possible". Cross-category
findings (opt-out on a payment reminder, later appointment text) should not be
flagged at all under the current rule, and were under waiver before it.

## 4. Abandoned calls: 47 CFR 64.1200(a)(7); 16 CFR 310.4(b)(1)(iv), (b)(4)

`limit: 0.03`, `period_days: 30`, verified.

FCC: "Abandon more than three percent of all telemarketing calls that are
answered live by a person, as measured over a 30-day period for a single
calling campaign. If a single calling campaign exceeds a 30-day period, the
abandonment rate shall be calculated separately for each successive 30-day
period or portion thereof that such calling campaign continues. A call is
'abandoned' if it is not connected to a live sales representative within two
(2) seconds of the called person's completed greeting."

- Denominator: telemarketing calls answered live by a person. Not dials, not
  machine answers.
- Per single calling campaign; successive 30-day periods (read as anchored at
  campaign start, not rolling; the rule does not say more).
- Each abandoned call also needs the prerecorded identification and opt-out
  message within two seconds ((a)(7)(i)).
- Nonprofit calls excluded ((a)(7)(iv)); consented prerecorded telemarketing
  messages that start within two seconds are not abandoned ((a)(7)(ii)).

FTC: abandoning any call is the violation ((b)(1)(iv)); 3 percent is one of
four cumulative safe-harbor conditions in (b)(4): "no more than three (3)
percent of all calls answered by a person, measured over the duration of a
single calling campaign, if less than 30 days, or separately over each
successive 30-day period or portion thereof"; ring "at least fifteen (15)
seconds or four (4) rings"; recorded message with seller name and number;
records. Added `ftc_min_ring_seconds: 15`, `ftc_min_rings: 4`,
`transfer_seconds: 2`.

## 5. Damages: 47 U.S.C. 227(b)(3), 227(c)(5)

Verified in the statute. One draft error: 227(c)(5) says "up to $500", not $500.

| | 227(b)(3) | 227(c)(5) |
|---|---|---|
| amount | "$500 in damages for each such violation" (or actual loss if greater) | "up to $500 in damages for each such violation" (or actual loss if greater) |
| trebling | willfully or knowingly; "the court may, in its discretion", "not more than 3 times" | same words |
| precondition | none | "more than one telephone call within any 12-month period by or on behalf of the same entity in violation of the regulations prescribed under this subsection" |
| defence | none in text | affirmative defense: reasonable practices and procedures, with due care |

Category mapping (engineering reading; court opinions were not read):

- Calling hours, 64.1200(c)(1): 227(c)(5). Likely.
- National DNC, 64.1200(c)(2): 227(c)(5). Likely.
- Internal DNC, 64.1200(d): contested. Courts have split on whether (d) was
  issued under 227(c) (private action) or 227(d) (none). Possible.
- Revocation, (a)(10): no remedy of its own. The later call is a call without
  consent: 227(b)(3) if autodialed (as narrowed by Facebook v. Duguid) or
  prerecorded/artificial voice; 227(c)(5) if the consent was registry
  permission. A log seldom proves the equipment. Possible, unless the log shows
  prerecorded voice.
- Abandonment, (a)(7): unclear whether privately actionable, and it is a rate,
  not a per-call wrong. Do not multiply abandoned calls by $500.
- State attempt caps: federal amounts do not apply; state remedies not read.

Open questions for the lawyer: first-call vs second-call damages under (c)(5);
stacking two rule violations on one call; (b) and (c) awards for the same call;
weight of FCC rules after McLaughlin Chiropractic v. McKesson (2025).

## 6. State attempt caps

| State | Cap | Window | Counts | Autodialed only | Scope words | Verified |
|---|---|---|---|---|---|---|
| FL 501.616(6)(b) | more than 3 | "over a 24-hour period" | calls made (attempts, by reading) | no ("including calls made through automated dialing or recorded messages") | "on the same subject matter or issue, regardless of the phone number used" | yes |
| MD Com. Law 14-4502(c)(2) | more than 3 | "during a 24-hour period" | solicitations made or caused to be made | no | "on the same subject matter or issue, regardless of the telephone numbers used" | yes |
| OK 15 O.S. 775C.4(A)(2) | more than 3 | "over a twenty-four-hour period" | calls made | no | same as FL | yes, as enacted in 2022 only |
| OR ORS 646.563(1)(b) | more than 3 "separate times" | "within a 24-hour period" | solicitations initiated; calls and texts | no | none; exempt if established business relationship | yes |
| OR ORS 646A.372(5)(a) | more than 3 | "in 24 hours" | "an attempt made to contact or a contact made" (646A.370(2)); calls and texts | yes (automatic dialing and announcing device) | exemptions in (5)(b) | yes |
| ME 10 M.R.S. 1498(3) | 1 completed | each 8-hour period | completed calls | yes | per telephone number | NO: host unreachable |

Draft errors: Maryland citation was "§ 14-4603", which is an unrelated section
(Forensic Nurse Examiner Training Grant Program); correct is § 14-4502(c)(2).
Florida URL scheme changed to https (http does not resolve through the proxy).

Reading notes:

- FL, MD, OK do not define whether an unanswered attempt is a "call". The file
  says `attempts`; that is a conservative reading, not statutory text.
- "Same subject matter or issue" cannot be read from a log.
- MD: the exemption list in 14-4502(a)(1) opens "This subsection does not apply
  to", so on its face it limits only subsection (a), not the cap in (c).
- OK: text read in the enrolled bill; later amendments not checked.
- OR: effective date 2026-01-01 taken from the existing states.json record.
- Exemption sections (Fla. 501.604; Md. PUA 8-205; Okla. Act definitions) not read.
