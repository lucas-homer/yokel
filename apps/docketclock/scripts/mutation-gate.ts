/**
 * The mutation gate: fails if the tests miss any small change to a core line this branch touches
 * (docs/plans/quality-ladder.md, rung 6). CI and `pnpm mutate:changed` run this same script.
 *
 *   node --import tsx scripts/mutation-gate.ts [base-ref]      (default origin/main; needs DATABASE_URL)
 *
 * It works like a lint error. The ways to pass are to add a test that fails on the change, to simplify the
 * code, or, when the change truly makes no difference, to say so on the line above:
 *   // Stryker disable next-line EqualityOperator: equal dates were already returned above
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import {
  REPORT_FILE,
  annotations,
  badExceptions,
  exceptions,
  findingList,
  readReport,
  scoreTable,
  uncaught,
  writeSummary,
  type Finding,
} from "./mutation-report.js";
import { APP, changedSince, coreFiles } from "./mutation-scope.js";

const ADVICE =
  "Add a test that fails on this change, or simplify the code. If the change makes no difference, put " +
  "`// Stryker disable next-line <Mutator>: <reason>` above the line.";

const { ranges, setupChanged } = changedSince(process.argv[2] ?? "origin/main");
const outputs = process.env["GITHUB_OUTPUT"];
if (outputs) appendFileSync(outputs, `setup_changed=${setupChanged}\n`);

const bad = coreFiles().flatMap((f) =>
  badExceptions(f, readFileSync(join(APP, f), "utf8")),
);
show(
  "error",
  "Mutation exception needs a mutator name and a reason",
  bad,
  "Write `// Stryker disable next-line <Mutator>: <reason>`, with a reason of 10 characters or more. " +
    "`all` and block or whole-file disables aren't allowed.",
);
if (bad.length > 0) process.exit(1);

if (ranges.length === 0) {
  console.log("Mutation gate: no core lines changed, nothing to test.");
  writeSummary("No core lines changed, nothing to test.");
  process.exit(0);
}

console.log(`Mutation gate: testing ${ranges.join(", ")}`);
rmSync(REPORT_FILE, { force: true }); // so a run that crashes can't pass on an old report
const core = createRequire(import.meta.url).resolve("@stryker-mutator/core");
spawnSync(
  process.execPath,
  [
    join(dirname(core), "../../bin/stryker.js"),
    "run",
    "--mutate",
    ranges.join(","),
  ],
  { cwd: APP, stdio: "inherit" },
);
// Stryker also exits 1 below the full run's 70% floor. The gate is stricter, so only the report counts.
if (!existsSync(REPORT_FILE)) {
  console.error("Mutation gate: StrykerJS wrote no report; see its output.");
  process.exit(1);
}

const report = readReport();
const missed = uncaught(report);
const excepted = exceptions(report);
writeSummary(scoreTable(report));
show("error", "No test catches a change here", missed, ADVICE);
show("notice", "Mutation exception, please review", excepted, "");
if (missed.length > 0) {
  console.error(
    `Mutation gate: FAILED. Tests miss changes on ${missed.length} line(s).`,
  );
  process.exit(1);
}
console.log("Mutation gate: passed.");

function show(
  level: "error" | "notice",
  title: string,
  findings: Finding[],
  advice: string,
): void {
  if (findings.length === 0) return;
  console.log(findingList(title, findings));
  if (advice) console.log(advice);
  writeSummary(findingList(title, findings));
  if (process.env["GITHUB_ACTIONS"])
    for (const a of annotations(level, title, findings, advice)) console.log(a);
}
