# California extraction eval (ADR 0020)

Harness for the eval-first California pilot. Gold labels live in
`docs/research/state-coverage-plan/census/ca/labels-dev-v0.jsonl`; register PDFs are listed in
that folder's `manifest.md` (not committed; fetch them from oal.ca.gov by the URLs there).

- `segment.py`: the shared step. Splits each issue into notices from its table of contents, reading
  the two columns separately. Every arm gets the same segments, so scores compare extraction alone.
- `regex_arm.py REGISTER_DIR > predictions.jsonl`: arm 1, the non-model baseline. Standard library
  plus `pdftotext`. Takes the first date that closely follows a deadline cue near "comment", and the
  hearing status from "not scheduled" wording or dates near "hearing". It never repairs typos.
- `export_segments.py REGISTER_DIR | gzip -n > segments.jsonl.gz`: the fixed input for model arms.
- `model_arm.py SEGMENTS OUT --model MODEL`: arm 2, one tool-less `claude -p` call per notice. It
  resumes where it stopped.
- `score.py GOLD PREDICTIONS [--detail]`: scores the headline close (correct / abstain / wrong,
  cost wrong x5, abstain x1), close time, hearing status and scheduled hearing dates. Predictions
  match gold by Notice File Number, else by first register page.

Runs are kept under `docs/research/state-coverage-plan/census/ca/runs/`.

## Results on the dev set (84 scored records)

| Arm                     | Correct  | Abstain | Wrong    | Cost | Close time | Hearing status | Hearing dates |
| ----------------------- | -------- | ------- | -------- | ---- | ---------- | -------------- | ------------- |
| regex v1                | 65 (77%) | 9       | 10 (12%) | 59   | 58/65      | 67/83          | 11/31         |
| regex v2                | 77 (92%) | 5       | 2 (2%)   | 15   | 73/77      | 69/83          | 14/31         |
| regex v3                | 77 (92%) | 5       | 2 (2%)   | 15   | 73/77      | 70/83          | 15/31         |
| Haiku 5.5 on text       | 82 (98%) | 1       | 1 (1%)   | 6    | 81/82      | 76/83          | 24/31         |
| Sonnet 5.6 on text      | 83 (99%) | 0       | 1 (1%)   | 5    | 82/83      | 81/83          | 27/31         |
| Haiku 5.5, v2 segments  | 83 (99%) | 0       | 1 (1%)   | 5    | 82/83      | 82/83          | 28/31         |
| Sonnet 5.6, v2 segments | 83 (99%) | 0       | 1 (1%)   | 5    | 83/83      | 83/83          | 31/31         |

v2 is v1 with segmentation moved to the shared step and fixed (columns, wrapped headings, page
headers), and with cue-then-date matching in place of "latest date in the sentence". That old rule
caused at least three v1 errors by itself: the FPPC notices (42-Z 1373, 1376, 1378), where it took
the hearing date.

**These are development scores.** v2 was fixed while reading its dev-set errors, so expect it to do
worse on the sealed set.

What v2 still gets wrong:

- Both wrong closes copy a printed date that is itself wrong (39-Z 1274 SAB, 49-Z 1604 CTC). Each
  falls less than 45 days after publication, so a date check would catch them.
- Of the 5 abstentions, 39-Z 1292 and 41-Z 1348 tie the close to a hearing date, and 42-Z 1388 has
  a stray comma ("November, 30, 2026").
- Hearing dates are the weak spot: exactly right for 14 of 31 scheduled hearings.

### Model arm (2026-12-29)

One run per model over 99 segments, no failures. CLI-reported cost: Haiku $0.17, Sonnet $3.17.

- The one wrong close, for both, is 39-Z 1274 (SAB), where the register prints October 19 and the
  agency's own notice says November 9. Sonnet noted that October 19 is only 24 days out but still
  returned it. Both models corrected the CTC year typo (49-Z 1604).
- Three scheduled hearings missed by both models (40-Z 1310, 44-Z 1434, 47-Z 1595) are not
  extraction errors: `segment.py` had put the hearing paragraph in the neighbouring notice. See
  "Column fix" below. This section describes the first run, on those faulty
  segments; the "v2 segments" rows are the re-run.
- Haiku also returned no hearing for the three FPPC notices worded "on or after November 19".
- The prompt was written after the dev labels were known, so these are development scores too.

The scorer treats "before 12:00" as 12:00 and 24:00 as "end of day" for every arm. That was changed
after the model run, when both models lost points only for spelling the same time differently.

### Column fix (regex v3)

The gap between the two columns sits further right on odd pages than on even ones. `segment.py` cut
every page at one fixed position, which sliced through words on most even pages, so about 300 of
417 pages fell back to pdftotext's own reading order. That order can put the right column first,
which moves text across a notice boundary. It now tries both positions and keeps the better one; 8
pages, contents pages and full-width tables, still stay whole. All three hearing paragraphs above
now land in the right notice.

Close dates did not move, and regex gained one hearing status and one hearing date. The new
segments are `runs/segments-dev-v2.jsonl.gz`; the first model run used `runs/segments-dev.jsonl.gz`.

### Model re-run on the fixed segments (2026-12-29)

Same prompt, one run per model, 99 of 99 answered. CLI-reported cost: Haiku $0.17, Sonnet $3.22.

- Sonnet matches gold on every scored field except the SAB close (39-Z 1274). Haiku misses the same
  close.
- Both now say in `date_problem` that SAB's October 19 is too early, and both still return it. The
  verify step in ADR 0020 is meant for exactly this case.
- Haiku's other misses: no date for two FPPC hearings held "on or after November 19" (42-Z 1373 and
  1378), the continuation days added to a Fish and Game hearing (47-Z 1590), and one midnight
  cut-off left blank (46-Z 1539).
- Each model ran once per input, so part of the change from the first run may be ordinary variation.

## Sealed set

Labelled 2026-12-29 in a separate thread that does not use this harness: 114 in-scope notices (148
contents entries) from 15 issues of 2024 (2, 4, 6, 10, 14, 18, 20, 22, 26, 30, 34, 38, 42, 46 and
50-Z). The labels are kept out of git until the first scoring. Label file sha256, before Lucas's
check of the hard ones:
`7565108aca6fe07764fbeeea085811c94a023cbc8cc0bc1030211931c85ceb3b`.

Rule: `segment.py`, `regex_arm.py`, the `model_arm.py` prompt and `score.py` are frozen at a named
commit before anything is scored on this set, and any later change is a new version.

The sealed run reports the same columns for regex v3, Haiku 5.5 and Sonnet 5.6, plus one more: how
many wrong closes carry a `date_problem`, since those are the ones a verify step could catch.
