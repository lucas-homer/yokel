/** mutation-report.test.ts — the PR notes and job summary built from a StrykerJS report. */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MAX_NOTES,
  notes,
  summary,
  type Report,
} from "../scripts/mutation-report.js";

const source = ["const a = 1;", "if (x > y) return `${p}%`;", "done();"].join(
  "\n",
);
const at = (line: number, from: number, to: number) => ({
  start: { line, column: from },
  end: { line, column: to },
});
const mutant = (
  status: string,
  location: ReturnType<typeof at>,
  replacement: string,
) => ({ mutatorName: "M", status, location, replacement });

const report: Report = {
  files: {
    "src/a.ts": {
      source,
      mutants: [
        mutant("Killed", at(1, 11, 12), "2"),
        mutant("Timeout", at(1, 11, 12), "3"),
        mutant("Survived", at(2, 5, 10), "x >= y"),
        mutant("Survived", at(2, 19, 26), "``"),
        mutant("NoCoverage", at(3, 1, 8), ""),
        mutant("CompileError", at(3, 1, 8), "nope"),
      ],
    },
  },
};

test("notes: one warning per line with the original text and the change", () => {
  const got = notes(report);
  assert.equal(got.length, 2);
  assert.match(
    got[0]!,
    /^::warning file=apps\/docketclock\/src\/a\.ts,line=2,title=/,
  );
  assert.ok(got[0]!.includes("x > y → x >= y"));
  assert.ok(got[0]!.includes("`${p}%25` → ``"), "percent signs are escaped");
  assert.ok(!got[0]!.includes("\n"), "newlines are escaped");
  assert.match(got[1]!, /line=3,.*done\(\);? → {2}\(no test runs this line\)/);
});

test("notes: caught and invalid mutants produce nothing", () => {
  assert.ok(!notes(report).some((n) => n.includes("line=1,")));
  assert.ok(!notes(report).some((n) => n.includes("nope")));
});

test("notes: capped at GitHub's limit, worst lines first; the summary lists all", () => {
  const many: Report = {
    files: {
      "src/b.ts": {
        source: Array.from({ length: 15 }, () => "x").join("\n"),
        mutants: [
          ...Array.from({ length: 15 }, (_, i) =>
            mutant("Survived", at(i + 1, 1, 2), "y"),
          ),
          ...["p", "q", "r", "s"].map((r) =>
            mutant("Survived", at(15, 1, 2), r),
          ),
        ],
      },
    },
  };
  const got = notes(many);
  assert.equal(got.length, MAX_NOTES);
  assert.match(got[0]!, /line=15,.*and 2 more/);
  assert.equal(summary(many, true).match(/\*\*src\/b\.ts:/g)?.length, 15);
});

test("summary: a timeout counts as caught, an invalid mutant doesn't count", () => {
  assert.ok(
    summary(report, false).includes("| src/a.ts | 40.0% | 2 | 2 | 1 |"),
  );
  assert.ok(!summary(report, false).includes("Changes no test caught"));
});
