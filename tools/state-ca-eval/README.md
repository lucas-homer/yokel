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
| regex v1 | 61 (73%) | 11 | 12 (14%) | 71 | 53/61 | 67/83 | 11/31 |

regex v1 had one change tuned on the dev set (take the latest date in the close sentence, which
fixed five "from X through Y" cases and broke one "or at the hearing on" case). No further tuning
was done, so the sealed set should land near these numbers.
