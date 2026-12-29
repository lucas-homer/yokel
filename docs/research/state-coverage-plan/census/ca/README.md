# California development set (v0, agent draft)

This is the development set from [ADR 0020](../../../../decisions/0020-california-eval-first-pilot.md):
twelve consecutive weekly issues of the California Regulatory Notice Register, 39-Z (September 25,
2026) through 50-Z (December 11, 2026), labelled in full. Extractors may be tuned against it. The
sealed set (about 100 notices from another year) is separate and not yet built.

**Status: agent draft; 12-item human spot-check complete (2026-12-29).** Records default to `label_status: "agent_draft"`.
Under the plan, agent reference labels stay distinct from human approvals. A human spot-check
promotes records to `adjudicated`, with an `adjudication` object saying who, when and what was
confirmed. Adjudicated so far: 12 of 110 (Z2026-1124-03, Z2026-1020-10, Z2026-1110-05, Z2026-0915-04, Z2026-1022-01, Z2026-1124-02, Z2026-1002-05, Z2026-1201-05, Z2026-1103-10, Z2026-0929-02, the 39-Z rattlesnake correction, and the 44-Z DPR extension). Every
spot-checked label held or was fixed under a rule now written below; the other 98 stay
`agent_draft`.

## Files

- `manifest.md` and `manifest.sha256`: the 12 issues, their source URLs, page counts and hashes.
- `labels-dev-v0.jsonl`: one record per item in each issue's table of contents (110 records).

## What was labelled

Every item listed in each issue's table of contents is a record, including items that are not
comment periods. This lets discovery recall be scored, not only field accuracy.

| Kind | Count | In v1 scope |
| --- | ---: | --- |
| `proposed_action` | 79 | yes |
| `proposed_action_misfiled` (DDS notice printed under General Public Interest) | 1 | yes |
| `duplicate_listing` (the same DDS notice republished the next week) | 1 | yes, but not a new opportunity |
| `lifecycle_extension`, `lifecycle_correction` | 3 | yes, except the Nipomo meeting-date correction |
| `decision_not_to_proceed` | 5 | yes (withdrawals) |
| `petition_hearing` | 1 | yes, borderline |
| CESA, Prop 65, settlement, meeting notices | 20 | no; kept for discovery accounting |

The cross-check found every "Notice File Number" printed in the 12 issues in the labels.

## Record fields

- `comment`: `start` and `close` (ISO dates), `close_time` (local wall time as printed, such as
  `17:00` or `end of day`), `close_condition` (such as "received or postmarked"), and the literal
  `wording` with its register `page`.
- `comment.deadlines` (Lucas, 2026-12-29): one entry per way to get a comment into the record,
  each with `channel`, `rule`, `date` and `time`. Rules are `received_by`, `postmarked_by` (mail),
  `later_of_close_and_hearing_conclusion`, and `until_adjournment` for written statements handed
  in at a hearing. An at-hearing entry has `certainty: stated` when the notice itself says written
  comments may be submitted at the hearing, and `certainty: may` when it is only inferred from
  Gov. Code 11346.8(a) (Lucas: a hearing *may* accept written statements; an agency can say it
  considers only comments received by the close, as CalSTRS does). Entries that exist only
  if someone requests a hearing carry `applies_if: hearing_requested`. `close` stays the headline:
  the remote written deadline, the earliest one an ordinary commenter must meet, because a late
  headline is the costliest error. A later hearing channel is marked `later_than_headline`.
  Extractors are scored on the headline; capturing the extra channels earns credit, missing them
  costs less than a wrong headline.
- A hearing-request deadline uses the printed date even when it is a day later than the statutory
  15 days before close (agencies sometimes roll a weekend date forward, sometimes not).
- Hearing sessions may carry `time_status: tentative`, a `time_window`, and `confirm_by` (the
  later source and date that fixes the time).
- `hearing.status`: `scheduled` (with `sessions`) or `on_request` (with `request_rule`, plus
  `request_by` when the notice prints a date or `request_by_derived` = close minus 15 days when it
  states only the rule). No label is `unverified` any more.
- `flags`: the hard cases below. `note`: why a label differs from the literal text, if it does.

Times are California local time. No label converts them to UTC. The issues state "Pacific Time"
once or twice, and once "Pacific Standard Time (PST)".

## Hard cases worth keeping in the scoring

- **Typos in printed dates:** a comment close printed as January 18, **2026** in a December 2026
  notice (49-Z, CTC); hearing dates printed with 2026 for February 2027 (47-Z, Fish and Game) and
  January 2027 (49-Z, Energy Commission); "Thursday, December 14, 2026", a Monday (44-Z, CARB). A
  correct extractor either fixes them with a flag or returns `conflicting`. Copying the printed
  value is a wrong end date.
- **How gold resolves a printed conflict:** count from the register publication date. Government
  Code 11346.4(a) requires notice at least 45 days before the comment close, and most agencies set
  exactly 45. For CARB (published October 30), the 14th is exactly day 45; Thursday the 10th would
  be day 41, below the floor; Thursday the 17th would be day 48, legal but unusual. A Draft EIA
  review in the same notice also ends December 14. So gold keeps the date and flags the weekday.
  The floor is evidence, not proof, so where the count and the text still disagree, gold is
  `conflicting`. A second official source (the agency's own posted notice) can overrule the
  register; gold then takes that source's date and cites it, and `conflicting` is an acceptable
  answer for an extractor that sees only the register.
- **Lifecycle notices:** a correction of a close from December 11, 2027 to December 11, 2026
  (39-Z); an extension from November 2 to November 5 that also adds a hearing (44-Z, DPR); partial
  and full decisions not to proceed.
- **Identity:** two notices in 46-Z share the truncated number "Z2026-11"; the DDS notice appears
  twice; one number lacks the "Z" prefix; a CDPH withdrawal cites itself and names two subjects.
- **Deadline shape:** closes before noon (Fish and Game), at midnight, "end of day", "47 days
  after publication", in parentheses, split across a page break, different for mail and email,
  or extended to "the conclusion of the public hearing, if requested". Six hearings fall after
  the comment close, and one SAB close is printed as October 19, below the 45-day minimum; the agency's own posted
  notice says November 9, so gold uses November 9.
- **Multi-session hearings:** a county-by-county hearing table (45-Z, OSFM; 35 sessions itemized in gold)
  and Fish and Game's two-meeting pattern.

## Known gaps in v0

- 15 proposed actions have `hearing.status: "unverified"`: no scheduled hearing was found, but the
  "not scheduled, on request" wording was not confirmed.
- Labels came from native text (`pdftotext`) read by an agent, with page checks. The same text
  layer is one of the extraction arms, so a human check against the PDF pages matters most for
  the flagged records.
