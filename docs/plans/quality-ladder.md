# Quality ladder: which check catches what

Status: rung 2 (types), rung 4 (lint) and the rung 5 test runner tightened in the PR that adds this file. The
rest is the plan.

Source: John De Goes's "Foundations of Quality Software" workshop (Effect Days 2026,
<https://degoes.net/foundations-of-quality-software-2026/>, exercises at
<https://github.com/jdegoes/foundations-of-quality-software-2026>). Its core claim, measured on a 4,500-line
TypeScript server with bugs inserted on purpose: an automated check built for a class of defect finds every
inserted bug of that class on every run, in seconds and with no model tokens, while repeated AI reviews of
the same code find different subsets and take 10–100× longer. So each class of defect should move onto the
cheapest machine check built for it, and review (human or agent) should be kept for what no check can state,
such as whether a change is what the product needs.

The working rule for this repo follows from that: **when a mistake can be caught by a check, add the check,
not a line in AGENTS.md.** A rule in prose is read sometimes; a failing check is read every time.

## The ladder, mapped to DocketClock

| #   | Rung           | Catches                                                   | DocketClock today                                                                                                                                   | Next step                                                                                                                                                                                            |
| --- | -------------- | --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Reading        | What no check states (is this the right change?)          | Agent reviews, adversary agent, Copilot                                                                                                             | Keep, but aim it at requirements, not at what the rungs below catch                                                                                                                                  |
| 2   | Types          | Values used where their type doesn't belong               | `strict` + `noUncheckedIndexedAccess`. **Now:** six more flags, and `scripts/` is type-checked for the first time (it had 20 hidden errors)         | **Done:** `OcdId` is branded, with a type test. Next: brand observation ids and FR/Regs document ids; make `HumanReviewVerdict` a discriminated union; `exactOptionalPropertyTypes` (about 20 sites) |
| 3   | Typed errors   | Unhandled expected failures; catch-alls                   | Effect 4 at the HTTP and DB edges (12 files); about 60 plain `catch` blocks elsewhere                                                               | Upgrade to TypeScript 7 + `@effect/tsgo`, then turn on its strict lint preset                                                                                                                        |
| 4   | Lint           | Code that type-checks but misuses the language or library | **Now:** oxlint with type-aware rules, about 1.7 s, in `pnpm lint` and CI                                                                           | Ratchet `no-unsafe-type-assertion` (off; 43 in `src/`)                                                                                                                                               |
| 5   | Tests          | Wrong behaviour for the inputs you wrote down             | **Now:** every `test/**/*.test.ts` runs under `node --test`, one at a time; a failure no longer hides later suites                                  | Add coverage; require a new test to fail on the old code first                                                                                                                                       |
| 6   | Mutants        | Tests that pass when the code is broken on purpose        | **Now:** StrykerJS on the pure core: a PR fails if no test catches a change to a line it touches; weekly in full (`.github/workflows/mutation.yml`) | **Done:** 100%, with a 98% floor                                                                                                                                                                     |
| 7   | Properties     | Violated invariants across generated inputs               | None (order-independence is tested by hand)                                                                                                         | `fast-check` on Eastern-date conversion and reconcile invariants                                                                                                                                     |
| 8   | Attacks        | Chosen inputs that break a documented rule                | Strong: `*-adversary*.test.ts`, the adversary agent                                                                                                 | Keep the norm: each adversary claim lands as a failing test first                                                                                                                                    |
| 9   | Evals          | Agent work that looks done but isn't                      | `eval:chain`, `eval:models`, bench, held-out review                                                                                                 | Keep the held-out tests away from the agent being judged                                                                                                                                             |
| 10  | State machines | Bad transitions and overlapping operations                | None                                                                                                                                                | Model the window lifecycle and the cycle lock / dead-letter ledger                                                                                                                                   |
| 11  | Replay         | Reproducing a reported failure from recorded inputs       | `replay-amendments`, `replay-diff`, accuracy-miss fixtures                                                                                          | Run the accuracy-miss fixtures in CI                                                                                                                                                                 |
| 12  | Telemetry      | Evidence for failures in the running system               | OTLP traces to Grafana Tempo, CF Workers Logs, healthchecks                                                                                         | Already good; add domain attributes where an investigation needed them                                                                                                                               |

## What this PR changed

**Types.** `tsconfig.base.json` now adds `noImplicitReturns`, `noFallthroughCasesInSwitch`,
`noUnusedLocals`, `noUnusedParameters`, `verbatimModuleSyntax` and `erasableSyntaxOnly` (the last two match
the workshop's base config, and are what Node's built-in type stripping needs if we drop `tsx` later). Each
package's `tsconfig.json` is now the whole project (`src`, `test`, `scripts`) and `tsconfig.build.json` is
the emit config. Before this, `scripts/` was in no project at all: `pnpm typecheck` never looked at it, and
it held 20 type errors, mostly a possibly-undefined id flowing into SQL.

**Lint.** `.oxlintrc.json` follows the workshop's: oxlint's correctness, suspicious and perf categories as
errors, plus the type-aware rules that matter most with agents (`no-floating-promises`,
`no-misused-promises`, `await-thenable`, `switch-exhaustiveness-check`, `restrict-template-expressions`,
`no-base-to-string`, `no-unnecessary-condition`). The first run reported about 1,500 findings. Most were
mechanical (casts and `!` that change nothing) and were auto-fixed in `src/` and `scripts/`. What was left
was fixed by hand. A few worth knowing about:

- `chain.ts`: `pubMsOf[i]!` removed `null` as well as `undefined` from the type, so the very next line's
  `=== null` check looked impossible to the compiler. It now reads `?? null`.
- `sam/sync.ts`: a date column that was neither a `Date` nor a string became `"[object Obj"`; it's now `null`.
- `sam-gov.ts`: a timeout error with no `cause` was stringified as a whole object.
- `prompt.ts`: an if-chain became a `switch`, so the existing `never` guard is checked by the linter too.

Tests get a lighter rule set (see `overrides`). Rules that reason from static types, such as
`no-unnecessary-condition` and `no-unnecessary-boolean-literal-compare`, are off there on purpose: a test that
writes `x === false` is checking the runtime value the types only claim. Auto-fixing those would have
weakened assertions, so they were left alone.

**Test runner.** `pnpm test` in `apps/docketclock` was a hand-written chain of 86 `tsx file && tsx file`
commands, so the first failing suite stopped the run and hid every suite after it. It also let one file drift
out: `adversary-r4-timeline-size.test.ts` was never in the chain. It turned out to be a read-only measurement
against the review database, not a test, so it moved to `scripts/measure-amendment-timelines.ts`. The script
is now `node --import tsx --test --test-concurrency=1 "test/**/*.test.ts"`: every file runs, in its own
process, one at a time (the DB suites share one database), and the run reports each file's result and fails
if any failed. Most suites are still plain scripts that throw on a broken expectation; `node --test` counts a
non-zero exit as a failure, so they need no rewrite. A new test file is picked up without editing
`package.json`.

Per-commit cost now: typecheck about 12 s, lint about 2 s. That fits the workshop's guidance that checks run
on every commit should be fast and token-free, and that slower ones (mutation, long property runs, replay)
run nightly.

## What the workshop's exercises add

The section pages teach each rung; the exercises and their checks add a second lesson that the teach pages
only imply: **check the check.** Every exercise's grader is built to notice a check that passes for the wrong
reason. These are the ideas worth copying, by rung.

- **Types.** The exercise's check holds `@ts-expect-error` lines that must stay errors, so the types
  themselves are tested: if someone loosens a type, a line that should be refused starts compiling and the
  check fails. Its brands also carry an owner type parameter (an option id belongs to one poll, enforced with
  `NoInfer`), which is more than distinct ids. For us: a `test/types.ts` file of refused calls (an `OcdId`
  where a FR document number belongs, a `HumanReviewVerdict` missing a field), compiled by `pnpm typecheck`.
  The teach page also bans `!`, type assertions (`consistent-type-assertions: never`), `any` and
  `@ts-ignore`, and adds `exactOptionalPropertyTypes` and `noPropertyAccessFromIndexSignature`. Values from
  the network are typed `unknown` and decoded with a schema; Zod already does this at our edges.
- **Typed errors.** The exercise annotates a handler as `Effect.Effect<string>`, with no error channel, on
  purpose: an unhandled failure then fails to compile instead of widening the inferred error type. The rule
  for expected versus defect is "can the caller act on it?"; a broken database stays a defect. A catch-all
  `catchCause` in the services layer swallows defects. Convert an error where the context to explain it
  exists, not at the top.
- **Lint.** The exercise's story: "someone turned four rules off to unblock a release". Line-level
  suppressions are not allowed, and each finding must be tied to what a user would see. The teach page adds
  two practices: run lint as a hook after every agent edit, so the agent sees the finding in the same turn;
  and turn a postmortem's lesson into a lint rule. Keep only rules that catch bugs, because a noisy linter
  teaches people and agents to skim.
- **Tests.** Every test must fail on the original code before the fix, and the exercise's check inserts its
  own bug to see whether the unit test notices. Prefer fakes over mocks (a mock records its author's belief
  about the dependency), and keep a fake honest by running the same contract tests against the fake and the
  real thing. Test at the lowest level where everything that must be real is real.
- **Mutants.** 100% coverage still missed bugs in the exercise. Its check uses three kinds of hidden code:
  bugs StrykerJS can't generate, a second correct implementation the tests must still pass (so tests tied to
  one implementation fail), and a harmless change. A `// Stryker disable` needs a reason and a reviewer. The
  bar is 90%, but "the score is the target, not the evidence": per change, mutate only the changed lines
  (`--incremental`, `mutate` line ranges) and run the whole core nightly. Survivors are precise feedback for
  an agent.
- **Properties.** Generators should be biased so values collide (a rule about duplicates can't fail on
  values that never repeat). Compare against a slow, obviously correct version, or state the rule; never copy
  the code's logic into the property, or it agrees with the bug. Keep the shrunk input and the seed or replay
  token in the failure output. The workshop uses Effect's `Arbitrary` (marked unstable in Effect 4.2, so pin
  the version); `fast-check` fits our Zod contracts just as well.
- **Attacks.** A claim counts only as a test that fails on the current code, and an attack that passes on
  the original is rejected. The attacker and the repairer run as separate agent sessions: the attacker can't
  edit `src/`, the repairer can't edit tests. Some attacks are held out from both, which is how the teach
  page tells a real repair from one fitted to the known inputs. Our `adversary` agent already plays the
  attacker; the missing piece is a held-out set it never sees.
- **Evals.** Grade the outcome, not the text: apply the patch in a clean copy, run hidden tests with the
  grader's own runner, and refuse a patch that edits tests, the runner or config (and read every new file,
  since a setup file can patch the code under test). Score a grader like a classifier, against labelled
  attempts, counting false accepts and false rejects. Check a model grader the same way, more than once. And
  **pass^k**: the poller adjudicates unattended 96 times a day, so a 99% per-run rate still means about one
  bad run a day (0.99^96 ≈ 38% chance of a clean day). The gold-set audit should report that number, not just
  the per-run rate. The debrief adds that model graders found a real race the hidden tests missed: use them
  to find gaps, then write each gap down as a test.
- **State machines.** The Decider pattern: a pure `decide(state, command)` returns a decision, `evolve`
  applies it, `step` does both. With no clock or I/O, a property test can run tens of thousands of command
  sequences a second. The server is then checked for linearizability against that model. In the debrief, a
  reviewer saw a race and dismissed it because no written rule forbade it; telling reviewers that requests can
  overlap made even the small model find all three races.
- **Replay.** Read time, randomness and service replies through interfaces, record the values in order (the
  tape), and replay them on a fresh instance. A report is the tape plus requests, replies and a snapshot to
  start from (snapshot plus log, because a log of everything grows without end). Strip personal data and set
  a retention limit before sharing. For us: record the FR and Regulations.gov replies a poll cycle saw, so a
  bad window can be replayed exactly.
- **Telemetry.** Diagnose from traces before reading the source. Expected refusals are not bugs: the
  Regulations.gov 429s behind our alert flaps are exactly that, and should be recorded as an expected outcome
  rather than an error. Use OpenTelemetry's standard attribute names where one exists and our own
  (`docketclock.ocd_id`, `docketclock.source`) for the rest. Sampling decides whether evidence still exists,
  so keep every trace that ends in an error. Adding a log field after an incident costs a deploy per question.

## Order of the next steps

1. **Branded ids** (rung 2). **`OcdId` done** (contracts 0.12.1): it is a Zod-branded string, so a plain
   string only becomes one through `makeOcdId` or `OcdId.parse`. Window-id parameters and DB row types in
   `src/` and `scripts/` now say `OcdId`; the API's `/v1/conflicts?ocd_id=` filter and the review CLI parse
   their input (a malformed id is a 400 or a usage error, as `GET /v1/windows/*` already was).
   `test/branded-ids.types.ts` holds `@ts-expect-error` lines that must stay refused, so loosening the brand
   fails `pnpm typecheck`. **Observation ids and FR / Regs document ids done** (contracts 0.12.2):
   `ObservationId`, `FrDocumentNumber` and `RegsDocumentId` are branded with no format rule. The FR and
   Regulations.gov adapters parse them where a payload enters, and the type test covers swaps between them.
2. **Mutation testing** (rung 6). **Set up:** StrykerJS runs on the pure core (`reconcile/reconcile.ts`,
   `reconcile/extract.ts`, `reconcile/eastern-date.ts`, `reconcile/amendment.ts`, `rulebox/`, about 1,300 mutants)
   with every test file, database suites included: each Stryker worker gets its own database
   (`test/support/stryker-worker-db.ts`), and script-style suites report their exit code as TAP
   (`test/support/stryker-tap-exit.ts`). `.github/workflows/mutation.yml` has two
   jobs. **`mutants`** is the gate on each PR (`scripts/mutation-gate.ts`, `pnpm mutate:changed`
   locally): it tests only the changed lines of core files and fails if any change goes uncaught, with an
   error on the line. The one way past it without a test is
   `// Stryker disable next-line <Mutator>: <reason>`, which the PR shows as a notice. **`full`** runs the
   whole core weekly, and on a PR that changes the mutation setup. What the gate can't see: a PR that only
   weakens tests, or a change that deletes core lines; the weekly run catches those if the score falls
   below the floor. First score (2026-12-29, 30 s timeout): 71.9% overall (rulebox 100%, `reconcile.ts`
   83.5%, `eastern-date.ts` 82.2%, `extract.ts` 75.9%, `amendment.ts` 62.2%). On 2026-12-31 every gap in
   `amendment.ts` was closed (`test/amendment-wording.test.ts`, `test/amendment-outcomes.test.ts`), and on
   2027-01-01 every gap in the other three files (`test/reconcile-fields.test.ts`,
   `test/reconcile-rulebook.test.ts`), so the whole core scores 100%. The bar is a 98% floor
   (`thresholds.break`): the full run fails below it.
   Keep `timeoutMS` at 30 s: with Stryker's 5 s default, the same commit scored 75.6% and 82.9%
   on two runs, because a busy runner turns survivors into timeouts, which Stryker scores as caught.
3. **Property tests** (rung 7). `fast-check`: Eastern-date conversion round-trips across DST edges;
   `reconcile` is independent of observation order; confidence is never `high` when the sources disagree;
   a pinned close always wins while honored.
4. **TypeScript 7 + `@effect/tsgo`** (rungs 3–4). Its strict preset catches Effect-specific misuse
   (`floating-effect`, `global-error-in-effect-failure`, `try-catch-in-effect-gen`). It needs the TS 7
   compiler, so it's an upgrade on its own.
5. **State-machine model** (rung 10). The window lifecycle (open, extended, closed, reopened, withdrawn) and
   the cycle lock, checked against generated sequences of overlapping operations.
6. **Agent loop guardrails** (rungs 4, 8, 9). **Hooks done:** `.claude/settings.json` runs
   `.claude/hooks/check-file.mjs` after every edit (prettier, then oxlint `--type-aware --type-check` on that
   file, about 1 s; findings go back to the agent) and `.claude/hooks/check-all.mjs` before the agent stops
   (`pnpm typecheck` and `pnpm lint`, about 13 s, so a changed signature that breaks other files is fixed
   before the work is called done). Still to do: a held-out attack set the `adversary` agent never sees, and
   pass^k in the gold-set audit.
7. **Stricter type rules** (rung 2). Ratchet `!`, type assertions and `@ts-expect-error` without a reason
   to zero, add `exactOptionalPropertyTypes` and `noPropertyAccessFromIndexSignature`, and add a
   `test/types.ts` of refused calls.
