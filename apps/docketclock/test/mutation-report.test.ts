/** mutation-report.test.ts — how the mutation gate reads a diff and a StrykerJS report. */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MAX_ANNOTATIONS,
  annotations,
  badExceptions,
  exceptions,
  scoreTable,
  uncaught,
  type Report,
} from "../scripts/mutation-report.js";
import { parseDiff } from "../scripts/mutation-scope.js";

const at = (line: number, from: number, to: number) => ({
  start: { line, column: from },
  end: { line, column: to },
});
const mutant = (
  status: string,
  location: ReturnType<typeof at>,
  replacement: string,
  statusReason?: string,
) => ({
  mutatorName: "M",
  status,
  location,
  replacement,
  ...(statusReason ? { statusReason } : {}),
});
const report: Report = {
  files: {
    "src/a.ts": {
      source: "const a = 1;\nif (x > y) return `${p}%`;\ndone();\nlast();",
      mutants: [
        mutant("Killed", at(1, 11, 12), "2"),
        mutant("Timeout", at(1, 11, 12), "3"),
        mutant("CompileError", at(1, 11, 12), "4"),
        mutant("Survived", at(2, 5, 10), "x >= y"),
        mutant("Survived", at(2, 19, 26), "``"),
        mutant("NoCoverage", at(3, 1, 8), ""),
        mutant("Ignored", at(4, 1, 8), "", "logs only, no behaviour"),
      ],
    },
  },
};

test("uncaught: survivors and uncovered lines, with the original text and the change", () => {
  assert.deepEqual(uncaught(report), [
    {
      file: "src/a.ts",
      line: 2,
      details: ["x > y → x >= y", "`${p}%` → ``"],
    },
    {
      file: "src/a.ts",
      line: 3,
      details: ["done(); → (removed) (no test runs this line)"],
    },
  ]);
});

test("uncaught: a mutant whose tests crashed is not a pass", () => {
  const crashed: Report = {
    files: {
      "src/a.ts": {
        source: "x",
        mutants: [mutant("RuntimeError", at(1, 1, 2), "y")],
      },
    },
  };
  assert.match(uncaught(crashed)[0]!.details[0]!, /RuntimeError/);
});

test("exceptions: listed with their reason, and don't count as uncaught", () => {
  assert.deepEqual(exceptions(report), [
    { file: "src/a.ts", line: 4, details: ["M: logs only, no behaviour"] },
  ]);
});

test("badExceptions: a named mutator and a reason are required", () => {
  const bad = (s: string) => badExceptions("src/a.ts", s).length;
  assert.equal(
    bad(
      "  // Stryker disable next-line Regex: both forms match the same input",
    ),
    0,
  );
  assert.equal(
    bad("// Stryker disable next-line Regex, StringLiteral: only used in logs"),
    0,
  );
  for (const s of [
    "// Stryker disable next-line Regex",
    "// Stryker disable next-line Regex:",
    "// Stryker disable next-line Regex: ok",
    "// Stryker disable next-line all: it makes no difference at all",
    "// Stryker disable next-line Regex, all: it makes no difference",
    "// Stryker disable all: it makes no difference at all",
    "// Stryker disable Regex: it makes no difference at all",
    "/* Stryker disable next-line Regex: it makes no difference */",
    "foo(); // Stryker disable next-line Regex: it makes no difference",
  ])
    assert.equal(bad(s), 1, s);
});

test("annotations: escaped, capped at GitHub's limit, long lists shortened", () => {
  const [first] = annotations("error", "T", uncaught(report), "Fix it.");
  assert.equal(
    first,
    "::error file=apps/docketclock/src/a.ts,line=2,title=T::x > y → x >= y%0A`${p}%25` → ``%0AFix it.",
  );
  const many = Array.from({ length: 15 }, (_, i) => ({
    file: "src/b.ts",
    line: i + 1,
    details: ["a", "b", "c", "d", "e"],
  }));
  const got = annotations("error", "T", many, "");
  assert.equal(got.length, MAX_ANNOTATIONS);
  assert.match(got[0]!, /::a%0Ab%0Ac%0Aand 2 more/);
});

test("scoreTable: a timeout counts as caught; ignored and invalid mutants don't count", () => {
  assert.ok(scoreTable(report).includes("| src/a.ts | 40.0% | 2 | 2 | 1 |"));
});

test("parseDiff: added core lines become ranges; other files and pure deletions don't", () => {
  const diff = (file: string, ...hunks: string[]) =>
    [
      `diff --git a/${file} b/${file}`,
      `--- a/${file}`,
      `+++ b/${file}`,
      ...hunks,
    ].join("\n");
  const globs = ["src/reconcile/extract.ts", "src/rulebox/*.ts"];
  assert.deepEqual(
    parseDiff(
      [
        diff(
          "apps/docketclock/src/reconcile/extract.ts",
          "@@ -4 +4 @@",
          "+++ looks like a header",
          "@@ -9,0 +10,3 @@",
          "@@ -20,2 +22,0 @@",
        ),
        diff("apps/docketclock/src/rulebox/new.ts", "@@ -0,0 +1,2 @@"),
        diff("apps/docketclock/src/rulebox/deep/x.ts", "@@ -1 +1 @@"),
        diff("packages/contracts/src/index.ts", "@@ -1 +1 @@"),
      ].join("\n"),
      globs,
    ),
    {
      ranges: [
        "src/reconcile/extract.ts:4-4",
        "src/reconcile/extract.ts:10-12",
        "src/rulebox/new.ts:1-2",
      ],
      setupChanged: false,
    },
  );
  assert.ok(
    parseDiff(diff(".github/workflows/mutation.yml", "@@ -1 +1 @@"), globs)
      .setupChanged,
  );
});
