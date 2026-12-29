# California extraction eval (ADR 0020)

Harness for the eval-first California pilot. Gold labels live in
`docs/research/state-coverage-plan/census/ca/labels-dev-v0.jsonl`; register PDFs are listed in
that folder's `manifest.md` (not committed; fetch them from oal.ca.gov by the URLs there).

- `regex_arm.py REGISTER_DIR > predictions.jsonl`: arm 1, the non-model baseline. Standard
  library plus `pdftotext`. Segments notices from each issue's table of contents, then takes the
  headline close from the first sentence that pairs "comment" with a deadline cue (latest date in
  that sentence), and the hearing status from "not scheduled" wording or dates near "hearing".
  It never repairs printed typos.
- `score.py GOLD PREDICTIONS [--detail]`: scores the headline close (correct / abstain / wrong,
  cost wrong x5, abstain x1), close time, hearing status and scheduled hearing dates. Predictions
  match gold by `(issue, register_page)`.

Runs are kept under `docs/research/state-coverage-plan/census/ca/runs/`.

## Results on the dev set (84 scored records)

| Arm | Correct | Abstain | Wrong | Cost | Close time | Hearing status | Hearing dates |
|---|---|---|---|---|---|---|---|
| regex v1 | 65 (77%) | 9 | 10 (12%) | 59 | 58/65 | 67/83 | 11/31 |

regex v1 had two changes made while looking at dev-set errors: take the latest date in the close
sentence (fixed "from X through Y", broke Cal/OSHA's "or at the public hearing on December 3"),
and stop splitting sentences after "a.m."/"p.m." (a plain bug). Nothing else was tuned, so the
sealed set should land near these numbers.

Where the 10 wrong closes come from:
- reading a neighbouring notice because table-of-contents segmentation cut the text wrong (5:
  42-Z 1373, 1376, 1378; 44-Z 1442; 50-Z 1641);
- copying a printed typo or the superseded date in a correction (2: 49-Z 1604, 39-Z 1298);
- Fish and Game's "before 12:00 noon" closes, where another date wins (2: 47-Z 1590, 49-Z 1610);
- taking the hearing date for the close (1: 42-Z 1379).
Most of the 9 abstentions are segmentation misses too (short notices and TOC lines the parser
splits differently). The hearing columns are weak: on-request detection is decent, but
scheduled hearing dates are exactly right only 11 of 31 times.
