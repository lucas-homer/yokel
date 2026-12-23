# Quality ladder: which check catches what

Status: rung 2 (types) and rung 4 (lint) tightened in the PR that adds this file. The rest is the plan.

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

| #   | Rung           | Catches                                                   | DocketClock today                                                                                                                           | Next step                                                                                                     |
| --- | -------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| 1   | Reading        | What no check states (is this the right change?)          | Agent reviews, adversary agent, Copilot                                                                                                     | Keep, but aim it at requirements, not at what the rungs below catch                                           |
| 2   | Types          | Values used where their type doesn't belong               | `strict` + `noUncheckedIndexedAccess`. **Now:** six more flags, and `scripts/` is type-checked for the first time (it had 20 hidden errors) | Brand the ids; make `HumanReviewVerdict` a discriminated union; `exactOptionalPropertyTypes` (about 20 sites) |
| 3   | Typed errors   | Unhandled expected failures; catch-alls                   | Effect 4 at the HTTP and DB edges (12 files); about 60 plain `catch` blocks elsewhere                                                       | Upgrade to TypeScript 7 + `@effect/tsgo`, then turn on its strict lint preset                                 |
| 4   | Lint           | Code that type-checks but misuses the language or library | **Now:** oxlint with type-aware rules, about 1.7 s, in `pnpm lint` and CI                                                                   | Ratchet `no-unsafe-type-assertion` (off; 43 in `src/`)                                                        |
| 5   | Tests          | Wrong behaviour for the inputs you wrote down             | 86 suites, run as one `&&` chain                                                                                                            | Move to `node --test` with a glob, so one failure doesn't hide the suites after it; add coverage              |
| 6   | Mutants        | Tests that pass when the code is broken on purpose        | None                                                                                                                                        | StrykerJS on the pure core, nightly                                                                           |
| 7   | Properties     | Violated invariants across generated inputs               | None (order-independence is tested by hand)                                                                                                 | `fast-check` on Eastern-date conversion and reconcile invariants                                              |
| 8   | Attacks        | Chosen inputs that break a documented rule                | Strong: `*-adversary*.test.ts`, the adversary agent                                                                                         | Keep the norm: each adversary claim lands as a failing test first                                             |
| 9   | Evals          | Agent work that looks done but isn't                      | `eval:chain`, `eval:models`, bench, held-out review                                                                                         | Keep the held-out tests away from the agent being judged                                                      |
| 10  | State machines | Bad transitions and overlapping operations                | None                                                                                                                                        | Model the window lifecycle and the cycle lock / dead-letter ledger                                            |
| 11  | Replay         | Reproducing a reported failure from recorded inputs       | `replay-amendments`, `replay-diff`, accuracy-miss fixtures                                                                                  | Run the accuracy-miss fixtures in CI                                                                          |
| 12  | Telemetry      | Evidence for failures in the running system               | OTLP traces to Grafana Tempo, CF Workers Logs, healthchecks                                                                                 | Already good; add domain attributes where an investigation needed them                                        |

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

Per-commit cost now: typecheck about 12 s, lint about 2 s. That fits the workshop's guidance that checks run
on every commit should be fast and token-free, and that slower ones (mutation, long property runs, replay)
run nightly.

## Order of the next steps

1. **Test runner** (rung 5). Switch the `&&` chain to `node --test` (or a glob runner), so every suite runs
   and reports. Today a failure in suite 74 hides suites 75–86. Small, and it unblocks Stryker.
2. **Branded ids** (rung 2). `OcdId` is a plain `string` alias, which is why the linter could delete five
   `as OcdId` casts as no-ops. Brand `OcdId`, FR document numbers, Regs document ids and observation ids in
   `@yokel/contracts`, so swapping two of them is a compile error.
3. **Mutation testing** (rung 6). StrykerJS, nightly, on the pure core: `reconcile/reconcile.ts`,
   `reconcile/extract.ts`, `reconcile/eastern-date.ts`, the amendment parser and `rulebox/`. Report the
   surviving mutants; set the bar after the first run, not before.
4. **Property tests** (rung 7). `fast-check`: Eastern-date conversion round-trips across DST edges;
   `reconcile` is independent of observation order; confidence is never `high` when the sources disagree;
   a pinned close always wins while honored.
5. **TypeScript 7 + `@effect/tsgo`** (rungs 3–4). Its strict preset catches Effect-specific misuse
   (`floating-effect`, `global-error-in-effect-failure`, `try-catch-in-effect-gen`). It needs the TS 7
   compiler, so it's an upgrade on its own.
6. **State-machine model** (rung 10). The window lifecycle (open, extended, closed, reopened, withdrawn) and
   the cycle lock, checked against generated sequences of overlapping operations.
