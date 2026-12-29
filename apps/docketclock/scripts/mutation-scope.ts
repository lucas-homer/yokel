/**
 * Which mutants a pull request's mutation run should test (docs/plans/quality-ladder.md, rung 6).
 *
 *   node --import tsx scripts/mutation-scope.ts <base-ref>
 *
 * Prints one line for the workflow:
 *   - "none"  the PR changes no mutated file and nothing about how mutation testing runs;
 *   - "full"  the PR changes the mutation setup itself, so the whole core is re-run;
 *   - otherwise a comma-separated `--mutate` list of the changed line ranges in the core files,
 *     e.g. `src/reconcile/extract.ts:40-52,src/reconcile/reconcile.ts:310-310`.
 *
 * Mutating only the changed lines keeps the per-PR run to minutes and points the author at the survivors
 * their change introduced; the nightly run covers the whole core.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const APP = join(dirname(fileURLToPath(import.meta.url)), "..");
const REPO = execFileSync("git", ["rev-parse", "--show-toplevel"], {
  cwd: APP,
  encoding: "utf8",
}).trim();
const appPrefix = relative(REPO, APP); // apps/docketclock

// Changes to any of these alter how every mutant is judged, so they trigger a full run.
const SETUP = [
  `${appPrefix}/stryker.config.json`,
  `${appPrefix}/test/support/stryker-worker-db.ts`,
  `${appPrefix}/test/support/stryker-tap-exit.ts`,
  `${appPrefix}/scripts/mutation-scope.ts`,
  ".github/workflows/mutation.yml",
];

const config = JSON.parse(
  readFileSync(join(APP, "stryker.config.json"), "utf8"),
) as { mutate: string[] };

const base = process.argv[2];
if (!base) {
  console.error("usage: mutation-scope.ts <base-ref>");
  process.exit(2);
}

const diff = execFileSync(
  "git",
  ["diff", "--unified=0", "--no-color", `${base}...HEAD`],
  { cwd: REPO, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
);

const changedFiles = new Set<string>();
const ranges: string[] = [];
let file: string | null = null;
for (const line of diff.split("\n")) {
  if (line.startsWith("+++ ")) {
    file = line === "+++ /dev/null" ? null : line.slice(6); // strip "+++ b/"
    if (file) changedFiles.add(file);
    continue;
  }
  const hunk = /^@@ -\S+ \+(\d+)(?:,(\d+))? @@/.exec(line);
  if (!hunk || !file || !file.startsWith(`${appPrefix}/`)) continue;
  const appFile = file.slice(appPrefix.length + 1);
  if (!config.mutate.some((glob) => matches(appFile, glob))) continue;
  const start = Number(hunk[1]);
  const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
  if (count === 0) continue; // a pure deletion leaves no line to mutate
  ranges.push(`${appFile}:${start}-${start + count - 1}`);
}

if (SETUP.some((f) => changedFiles.has(f))) console.log("full");
else if (ranges.length === 0) console.log("none");
else console.log(ranges.join(","));

/** The two glob shapes stryker.config.json uses: an exact path, or `dir/*.ts`. */
function matches(path: string, glob: string): boolean {
  if (!glob.includes("*")) return path === glob;
  const [dir, ext] = glob.split("*") as [string, string];
  return (
    path.startsWith(dir) &&
    path.endsWith(ext) &&
    !path.slice(dir.length).includes("/")
  );
}
