# 0020. Add California to the state pilot, starting from a hand-labelled eval set

- Status: Accepted
- Date: 2026-12-15
- Amends: [0013](0013-state-coverage-pilot.md), only its research candidate list and the order of
  Phase 1 work for California

## Context

ADR 0013 allowed research on five candidate states (WA, CT, VA, MA, TN). Phase 1 of
`docs/plans/state-coverage.md` asks for a census of every candidate before choosing pilot states.
None of that work has started.

Since then, a real contact has asked for state comment-period coverage, and the project's goal has
sharpened: DocketClock is a lab for applied AI, and measured extraction from messy state documents
is the skill Lucas wants to build. California's Office of Administrative Law (OAL) publishes the
California Regulatory Notice Register weekly as a PDF with a native text layer, with an online
archive from January 2018 (monthly contents pages link each weekly issue). In November 2026 issues
carried 1 to 7 proposed-action notices, about 4 on average. Deadline wording varies widely
("through", "received by", "60 days beginning ... through", hearing requests due "15 days prior to
the close", county-by-county hearing lists), and issues mix in items that are not comment periods
(CESA consistency determinations, petitions, decisions). That makes it a good first state for an
eval-driven extractor.

## Decision

- **California joins the research candidates.** It counts against ADR 0013's limit of 4
  production-eligible pilot states if it is selected.
- **California runs eval-first.** Its Phase 1 work starts with a hand-labelled set from the register
  instead of waiting for the census of the other candidates:
  - **Development set:** 12 consecutive weekly issues, labelled in full (every notice, including
    items that are not comment periods), so discovery recall is measured as well as field accuracy.
  - **Sealed set:** about 100 notices from a different year, labelled before the extractor is
    tuned and never shown to builders. It serves as the plan's sealed historical acceptance set (a).
  - **Labels per opportunity:** agency, notice file number, title, opportunity type (written comment,
    hearing, hearing request), start and end dates with the literal source wording, hearing date,
    time and place, issue and page, and lifecycle relations (extension, correction, withdrawal).
- **Extraction arms compared on the development set:** a non-model baseline (rules and regex over
  native text), a model over native text, and a vision model over page images. The scoring weights a
  wrong end date as the costliest error; a missing or `unknown` date costs less than a wrong one.
- **Second-source verify step (Lucas, 2026-12-29), planned after the regex baseline.** It runs only
  on notices whose dates fail a sanity check: a close under 45 days after publication (Gov. Code
  11346.4(a)), a weekday that does not match its date, a year before publication, or a hearing
  after the close. It finds the agency's own posted notice, which 11346.4(a)(6) requires on the
  agency's website, and reconciles the two. Both stay as conflicting asserted facts, and the
  resolution records which source won and why, as federal dates already do. Extraction alone and
  extraction plus verify are scored separately; the verify step is also scored on whether it ever
  picks the wrong source. In the dev set about 4 of 79 proposed actions trip a check, and one (SAB,
  Z2026-0915-04, register October 19, agency notice November 9) was settled this way, so the
  sealed set is what measures it.
- **Census completeness for California** comes from the monthly contents pages plus the issue
  PDFs, cross-checked as the plan's Phase 1 manifest requires.

Everything else in ADR 0013 and the plan stands: versioned contract additions with federal
behaviour unchanged, the deny-by-default release boundary, and the live acceptance interval before
any California data reaches a public surface.

**State order (Lucas, 2026-12-15): California, then Washington, then Connecticut.** All three count
against ADR 0013's limit of 4, leaving one slot. WA and CT are already research candidates; each
starts once the previous state holds up against its eval set, and each runs the same eval-first
process so scores compare across states. **The plan's hard-state requirement is waived for this pilot.** DocketClock is a lab for building
AI extraction as much as a coverage product, and the hard candidates (MA, TN) carry access and
completeness problems that are not extraction problems. The pilot proves the eval-driven approach
on CA, WA and CT first. The fourth slot stays open, and a hard state is reconsidered only after
those three pass their gates.

## Consequences

- California work can start without the other four censuses, and the labelled sets are reused as the
  plan's acceptance sets rather than thrown away.
- California data lands in its own observation log first, like SAM.gov's `sam_observations`, and
  projects into participation windows only once the Phase 2 state contract exists.
- Fetching from `oal.ca.gov` needs that host allowed for the cloud environment, or the fetch run on
  Lucas's machine.
