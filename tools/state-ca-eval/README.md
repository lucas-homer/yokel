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

| Arm      | Correct  | Abstain | Wrong    | Cost | Close time | Hearing status | Hearing dates |
| -------- | -------- | ------- | -------- | ---- | ---------- | -------------- | ------------- |
| regex v1 | 65 (77%) | 9       | 10 (12%) | 59   | 58/65      | 67/83          | 11/31         |
| regex v2 | 77 (92%) | 5       | 2 (2%)   | 15   | 71/77      | 69/83          | 14/31         |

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
